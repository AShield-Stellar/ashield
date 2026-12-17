import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import type { CaseDeps } from './cases.ts';
import { customerResponse, deleteCustomer, findCustomer, intakeCompany, parseKybFields, type CustomerRef } from './customers.ts';
import { dashboard } from './dashboard.ts';
import { handleEvent, resolveKyb, resolvePayout, type AddressScreen, type LedgerLookup } from './payouts.ts';

export type Tenant = { id: string; callbackApiKey: string; platformUrl: string; platformApiKey: string };
export type GateDeps = { platformFetch?: typeof fetch; ledger?: LedgerLookup; analytics?: AddressScreen };
export type AppDeps = {
  db: pg.Pool;
  tenants: Tenant[];
  kyb: Omit<CaseDeps, 'db'>;
  gate: GateDeps;
  log?: (msg: string) => void;
  now?: () => Date;
};

const MAX_BODY = 1_000_000;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export function tenantForKey(key: unknown, tenants: Tenant[]): Tenant | null {
  if (typeof key !== 'string' || !key) return null;
  const k = digest(key);
  return tenants.find(t => timingSafeEqual(k, digest(t.callbackApiKey))) ?? null;
}

export function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    req.resume();
    return Promise.reject(new HttpError(415, 'content-type must be application/json'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      else if (size > MAX_BODY * 10) req.destroy();
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new HttpError(413, 'request body too large'));
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new HttpError(400, 'body must be a JSON object'));
        resolve(v);
      } catch {
        reject(new HttpError(400, 'malformed JSON'));
      }
    });
  });
}

export function send(res: http.ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  if (body === undefined) {
    res.writeHead(status, headers).end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(body));
}

const optionalString = (v: unknown, name: string): string | null => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 256) throw new HttpError(400, `${name} must be a string of at most 256 characters`);
  return v;
};

function customerRef(q: { id?: unknown; account?: unknown; memo?: unknown; memo_type?: unknown; type?: unknown }): CustomerRef | null {
  const id = optionalString(q.id, 'id');
  if (id) return { id };
  const account = optionalString(q.account, 'account');
  if (!account) return null;
  return { account, memo: optionalString(q.memo, 'memo'), memoType: optionalString(q.memo_type, 'memo_type'), type: optionalString(q.type, 'type') ?? '' };
}

async function getCustomer(d: AppDeps, t: Tenant, url: URL, res: http.ServerResponse) {
  const ref = customerRef(Object.fromEntries(url.searchParams));
  if (!ref) throw new HttpError(400, 'id or account is required');
  const row = await findCustomer(d.db, t.id, ref);
  if (!row && 'id' in ref) throw new HttpError(404, 'customer not found');
  send(res, 200, customerResponse(row));
}

async function putCustomer(d: AppDeps, t: Tenant, req: http.IncomingMessage, res: http.ServerResponse, track: (p: Promise<void>) => void) {
  const body = await readJson(req);
  const parsed = parseKybFields(body);
  if ('error' in parsed) throw new HttpError(400, parsed.error);
  const ref = customerRef(body);
  if (!ref) throw new HttpError(400, 'id or account is required');
  const r = await intakeCompany(d, t.id, ref, parsed.fields);
  if (!r) throw new HttpError(404, 'customer not found');
  track(r.run);
  send(res, 200, { id: r.id });
}

async function route(d: AppDeps, req: http.IncomingMessage, res: http.ServerResponse, track: (p: Promise<void>) => void) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/dashboard' || url.pathname.startsWith('/dashboard/')) return dashboard(d, req, url, res);
  const t = tenantForKey(req.headers['x-api-key'], d.tenants);
  if (!t) throw new HttpError(401, 'unauthorized');
  if (url.pathname === '/customer' && req.method === 'GET') return getCustomer(d, t, url, res);
  if (url.pathname === '/customer' && req.method === 'PUT') return putCustomer(d, t, req, res, track);
  if (url.pathname === '/event' && req.method === 'POST') return send(res, 200, { result: await handleEvent(d, t, await readJson(req)) });
  const del = url.pathname.match(/^\/customer\/([^/]+)$/);
  if (del && req.method === 'DELETE') {
    if (!(await deleteCustomer(d.db, t.id, decodeURIComponent(del[1])))) throw new HttpError(404, 'customer not found');
    return send(res, 204);
  }
  const rev = url.pathname.match(/^\/reviews\/(kyb|payout)\/([^/]+)$/);
  if (rev && req.method === 'POST') {
    const resolve = rev[1] === 'kyb' ? resolveKyb : resolvePayout;
    return send(res, 200, await resolve(d, t, decodeURIComponent(rev[2]), await readJson(req)));
  }
  throw new HttpError(404, 'not found');
}

export function createApp(d: AppDeps) {
  const inflight = new Set<Promise<void>>();
  const track = (p: Promise<void>) => {
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  };
  const server = http.createServer((req, res) => {
    route(d, req, res, track).catch((e: unknown) => {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      (d.log ?? console.error)(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      send(res, 500, { error: 'internal error' });
    });
  });
  return {
    server,
    async idle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
  };
}
