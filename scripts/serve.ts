// AShield business server for the Anchor Platform callbacks, events and the dashboard.
// Run: node --env-file-if-exists=.env.local scripts/serve.ts
import pg from 'pg';
import { ingestOnce, migrate as migrateLedger, stellarRpc, type WatchConfig } from '@revrecon/evidence-core';
import { migrate } from '../src/db.ts';
import { ensureFreshList, type LoadedList } from '../src/sanctions.ts';
import { gleif } from '../src/gleif.ts';
import { sumsub, sumsubProvider } from '../src/sumsub.ts';
import { createApp, type AppDeps, type Tenant } from '../src/server.ts';
import { sweepCustomers } from '../src/customers.ts';
import { evidenceLedger, regateOpenPayouts } from '../src/payouts.ts';

const JOB_INTERVAL_MS = 60_000;
const LIST_REFRESH_HOURS = 12;
// ponytail: one stream, so at most 5 receiving accounts and 5 asset contracts in total; one stream per tenant when that is not enough
const LEDGER_STREAM = 'ashield';
const LEDGER_MAX_LAG_MS = 5 * 60_000;

function tenantsFromEnv(): Tenant[] {
  const tenants = JSON.parse(process.env.ASHIELD_TENANTS ?? '[]') as Tenant[];
  const valid = (t: Tenant) => t.id && t.callbackApiKey?.length >= 16 && URL.canParse(t.platformUrl) && t.platformApiKey;
  if (!Array.isArray(tenants) || tenants.length === 0 || !tenants.every(valid)) {
    throw new Error('ASHIELD_TENANTS must be a JSON array of {id, callbackApiKey (16+ chars), platformUrl, platformApiKey}');
  }
  return tenants;
}

function ledgerFromEnv(): { rpc: ReturnType<typeof stellarRpc>; watch: WatchConfig } | null {
  const url = process.env.STELLAR_RPC_URL;
  const watch = JSON.parse(process.env.ASHIELD_LEDGER_WATCH || 'null') as WatchConfig | null;
  if (!url && !watch) return null;
  if (!url || !watch?.contractIds?.length || !watch.addresses?.length) {
    throw new Error('STELLAR_RPC_URL and ASHIELD_LEDGER_WATCH {"contractIds": [...], "addresses": [...]} must be set together, with at least one of each');
  }
  return { rpc: stellarRpc(url), watch };
}

const tenants = tenantsFromEnv();
const ledger = ledgerFromEnv();
const client = sumsub({ appToken: process.env.SUMSUB_APP_TOKEN ?? '', secretKey: process.env.SUMSUB_SECRET_KEY ?? '', allowProduction: process.env.SUMSUB_ALLOW_PRODUCTION === '1' });
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migrate(db);
await migrateLedger(db);

let list: LoadedList | null = null;
const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const deps: AppDeps = {
  db,
  tenants,
  kyb: {
    gleif: gleif(),
    provider: sumsubProvider(client, { levelName: process.env.SUMSUB_LEVEL || 'basic-kyb-level' }),
    sanctions: async () => list,
  },
  gate: ledger ? { ledger: evidenceLedger(db, LEDGER_STREAM, LEDGER_MAX_LAG_MS) } : {},
  log,
};

async function ingestLedger(l: NonNullable<typeof ledger>): Promise<void> {
  try {
    const r = await ingestOnce({ db, rpc: l.rpc, stream: LEDGER_STREAM, watch: l.watch, startLedger: (await l.rpc.getHealth()).latestLedger });
    if (r.inserted || r.issues || r.gaps.length) log(`ledger: ${r.inserted} transfers, ${r.issues} issues, ${r.gaps.length} gaps, through ledger ${r.lastLedger}`);
  } catch (e) {
    log(`ledger ingestion failed, payouts hold once the checkpoint is ${LEDGER_MAX_LAG_MS / 1000} s old: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function jobs(): Promise<void> {
  if (ledger) await ingestLedger(ledger);
  try {
    list = await ensureFreshList(db, { now: new Date(), maxAgeHours: LIST_REFRESH_HOURS });
    if (list?.refreshError) log(`sanctions list refresh failed, keeping ${list.list.version}: ${list.refreshError}`);
    const swept = await sweepCustomers(deps);
    const regated = await regateOpenPayouts(deps);
    if (swept || regated) log(`re-ran ${swept} KYB cases, re-gated ${regated} payouts`);
  } catch (e) {
    log(`background job failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  setTimeout(jobs, JOB_INTERVAL_MS).unref();
}

await jobs();
const app = createApp(deps);
const port = Number(process.env.PORT ?? 8081);
const host = process.env.HOST ?? '127.0.0.1';
app.server.listen(port, host, () => log(`AShield listening on http://${host}:${port} for ${tenants.length} tenant(s), provider mode ${client.mode}, list ${list?.list.version ?? 'none'}, ledger ${ledger ? 'evidence core' : 'not configured (every payout holds)'}`));

process.once('SIGTERM', () => app.server.close(async () => { await app.idle(); await db.end(); }));
