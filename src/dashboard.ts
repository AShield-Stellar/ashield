import type http from 'node:http';
import { HttpError, tenantForKey, type AppDeps, type Tenant } from './server.ts';

type Row = Record<string, any>;
type Column = [label: string, cell: (r: Row) => string];

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:72rem;padding:1rem;color:#111;background:#fff}
.skip{position:absolute;left:-999px}.skip:focus{left:1rem;top:1rem;background:#ff0;padding:.5rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}caption{text-align:left;font-weight:600;padding:.25rem 0}
th,td{border:1px solid #888;padding:.25rem .5rem;text-align:left;vertical-align:top}th{background:#eee}
pre{background:#f4f4f4;border:1px solid #888;padding:1rem;overflow:auto;white-space:pre-wrap}
a{color:#0645ad}a:focus{outline:3px solid #000}[role=alert]{border:3px solid #000;padding:.5rem 1rem}
.gate{font-weight:700}`;
const LIMIT = 200; // ponytail: newest 200 rows per table, no paging; add paging when a tenant outgrows it

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ENTITIES[c]);
const when = (d: unknown) => (d instanceof Date ? d.toISOString().replace('.000Z', 'Z') : esc(d));
const codes = (r: unknown) => (Array.isArray(r) && r.length ? r.map(esc).join(', ') : 'none');
const link = (href: string, text: string) => `<a href="${esc(href)}">${esc(text)}</a>`;

function table(caption: string, cols: Column[], rows: Row[], empty: string): string {
  if (rows.length === 0) return `<p>${esc(empty)}</p>`;
  const head = cols.map(([l]) => `<th scope="col">${esc(l)}</th>`).join('');
  const body = rows.map(r => `<tr>${cols.map(([, cell]) => `<td>${cell(r)}</td>`).join('')}</tr>`).join('\n');
  return `<table><caption>${esc(caption)}</caption><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

function fields(caption: string, pairs: [string, string][]): string {
  const rows = pairs.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${v}</td></tr>`).join('\n');
  return `<table><caption>${esc(caption)}</caption><tbody>\n${rows}\n</tbody></table>`;
}

function layout(t: Tenant, title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} — AShield</title><style>${STYLE}</style></head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header><p><a href="/dashboard">AShield decisions</a> · tenant ${esc(t.id)}</p></header>
<main id="main">
<h1>${esc(title)}</h1>
${body}
</main>
</body>
</html>`;
}

function authenticate(d: AppDeps, req: http.IncomingMessage): Tenant | null {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(req.headers.authorization ?? '');
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon < 0 ? null : tenantForKey(decoded.slice(colon + 1), d.tenants);
}

const q = async (d: AppDeps, sql: string, params: unknown[]) => (await d.db.query(sql, params)).rows;

async function overview(d: AppDeps, t: Tenant): Promise<string> {
  const [bypass, kybQueue, gateQueue, kyb, gate] = await Promise.all([
    q(d, `select transaction_id, bypass_detected_at from payouts where tenant_id = $1 and bypass_detected_at is not null order by bypass_detected_at desc limit ${LIMIT}`, [t.id]),
    q(d, `select c.id, c.fields->>'organization.name' as name, dd.id as decision_id, dd.reasons, dd.decided_at
          from customers c join decisions dd on dd.id = c.decision_id
          where c.tenant_id = $1 and c.status = 'PROCESSING' and dd.state = 'REVIEW' order by dd.decided_at limit ${LIMIT}`, [t.id]),
    q(d, `select g.* from payouts p join lateral (select * from gate_decisions g where g.tenant_id = p.tenant_id and g.transaction_id = p.transaction_id order by g.id desc limit 1) g on true
          where p.tenant_id = $1 and p.status in ('pending_receiver', 'pending_customer_info_update') and g.gate = 'REVIEW' and g.policy_version <> 'manual-review'
          order by g.decided_at limit ${LIMIT}`, [t.id]),
    q(d, `select dd.id, k.customer_id, k.legal_name, dd.state, dd.reasons, dd.policy_version, dd.latency_ms, dd.decided_at
          from decisions dd join kyb_cases k on k.id = dd.case_id where k.tenant_id = $1 order by dd.id desc limit ${LIMIT}`, [t.id]),
    q(d, `select id, transaction_id, gate, reasons, actions, action_error, policy_version, latency_ms, decided_at
          from gate_decisions where tenant_id = $1 order by id desc limit ${LIMIT}`, [t.id]),
  ]);
  const alerts = bypass.length === 0
    ? '<p>No gate bypasses detected.</p>'
    : `<div role="alert"><p>Payouts completed without an AShield RELEASE:</p><ul>${bypass.map(b => `<li>${esc(b.transaction_id)} (detected ${when(b.bypass_detected_at)})</li>`).join('')}</ul></div>`;
  const queue = kybQueue.length + gateQueue.length === 0
    ? '<p>No exceptions waiting for review.</p>'
    : table('KYB cases in review', [
      ['Customer', r => esc(r.id)], ['Organization', r => esc(r.name)], ['Reason codes', r => codes(r.reasons)],
      ['Since', r => when(r.decided_at)], ['Decision', r => link(`/dashboard/kyb/${r.decision_id}`, `KYB decision ${r.decision_id}`)],
    ], kybQueue, 'No KYB cases waiting for review.')
      + table('Payouts in review', [
        ['Transaction', r => esc(r.transaction_id)], ['Reason codes', r => codes(r.reasons)],
        ['Since', r => when(r.decided_at)], ['Decision', r => link(`/dashboard/gate/${r.id}`, `Payout decision ${r.id}`)],
      ], gateQueue, 'No payouts waiting for review.');
  return `<section id="alerts" aria-labelledby="h-alerts"><h2 id="h-alerts">Gate bypass alerts</h2>${alerts}</section>
<section id="queue" aria-labelledby="h-queue"><h2 id="h-queue">Review queue</h2>${queue}</section>
<section id="kyb" aria-labelledby="h-kyb"><h2 id="h-kyb">KYB decisions</h2>${table('KYB decisions, newest first', [
    ['Decision', r => link(`/dashboard/kyb/${r.id}`, `#${r.id}`)], ['Customer', r => esc(r.customer_id)], ['Organization', r => esc(r.legal_name)],
    ['State', r => `<span class="gate">${esc(r.state)}</span>`], ['Reason codes', r => codes(r.reasons)], ['Policy', r => esc(r.policy_version)],
    ['Latency (ms)', r => esc(r.latency_ms)], ['Decided', r => when(r.decided_at)],
  ], kyb, 'No KYB decisions yet.')}</section>
<section id="gate" aria-labelledby="h-gate"><h2 id="h-gate">Payout gate decisions</h2>${table('Payout gate decisions, newest first', [
    ['Decision', r => link(`/dashboard/gate/${r.id}`, `#${r.id}`)], ['Transaction', r => esc(r.transaction_id)],
    ['Gate', r => `<span class="gate">${esc(r.gate)}</span>`], ['Reason codes', r => codes(r.reasons)], ['Platform calls', r => codes(r.actions)],
    ['Call error', r => esc(r.action_error ?? 'none')], ['Policy', r => esc(r.policy_version)], ['Latency (ms)', r => esc(r.latency_ms)], ['Decided', r => when(r.decided_at)],
  ], gate, 'No payout decisions yet.')}</section>`;
}

const snapshotBlock = (s: unknown) => `<h2>Audit snapshot</h2>\n<pre>${esc(JSON.stringify(s, null, 2))}</pre>`;

async function kybDetail(d: AppDeps, t: Tenant, id: string): Promise<string | null> {
  const [r] = await q(d, `select dd.*, k.customer_id, k.legal_name, k.country, k.lei from decisions dd join kyb_cases k on k.id = dd.case_id
    where dd.id = $1 and k.tenant_id = $2`, [id, t.id]);
  if (!r) return null;
  const evidence = await q(d, `select source, kind, status, provider_ref, provider_timestamp, explanation, error from evidence where id = any($1) order by id`, [r.evidence_ids]);
  return fields('Decision', [
    ['State', `<span class="gate">${esc(r.state)}</span>`], ['Reason codes', codes(r.reasons)], ['Customer', esc(r.customer_id)],
    ['Organization', esc(r.legal_name)], ['Country', esc(r.country)], ['LEI', esc(r.lei ?? 'none')], ['Policy', esc(r.policy_version)],
    ['Latency (ms)', esc(r.latency_ms)], ['Decided', when(r.decided_at)],
  ]) + table('Evidence used', [
    ['Source', e => esc(e.source)], ['Kind', e => esc(e.kind)], ['Status', e => esc(e.status)], ['Reference', e => esc(e.provider_ref ?? 'none')],
    ['Provider time', e => when(e.provider_timestamp)], ['Explanation', e => esc(JSON.stringify(e.explanation))], ['Error', e => esc(e.error ?? 'none')],
  ], evidence, 'No evidence rows linked to this decision.') + snapshotBlock(r.snapshot);
}

async function gateDetail(d: AppDeps, t: Tenant, id: string): Promise<string | null> {
  const [r] = await q(d, 'select * from gate_decisions where id = $1 and tenant_id = $2', [id, t.id]);
  if (!r) return null;
  return fields('Decision', [
    ['Gate', `<span class="gate">${esc(r.gate)}</span>`], ['Reason codes', codes(r.reasons)], ['Transaction', esc(r.transaction_id)],
    ['Platform calls', codes(r.actions)], ['Call error', esc(r.action_error ?? 'none')], ['Policy', esc(r.policy_version)],
    ['Latency (ms)', esc(r.latency_ms)], ['Decided', when(r.decided_at)],
  ]) + snapshotBlock(r.snapshot);
}

export async function dashboard(d: AppDeps, req: http.IncomingMessage, url: URL, res: http.ServerResponse): Promise<void> {
  const t = authenticate(d, req);
  if (!t) {
    res.writeHead(401, { ...HEADERS, 'WWW-Authenticate': 'Basic realm="AShield", charset="UTF-8"' }).end(layout({ id: '-' } as Tenant, 'Sign in required', '<p>Sign in with your tenant key.</p>'));
    return;
  }
  if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
  if (url.pathname === '/dashboard') {
    res.writeHead(200, HEADERS).end(layout(t, 'Decisions', await overview(d, t)));
    return;
  }
  const m = url.pathname.match(/^\/dashboard\/(kyb|gate)\/(\d{1,18})$/);
  const body = m && (m[1] === 'kyb' ? await kybDetail(d, t, m[2]) : await gateDetail(d, t, m[2]));
  if (!m || !body) throw new HttpError(404, 'not found');
  res.writeHead(200, HEADERS).end(layout(t, `${m[1] === 'kyb' ? 'KYB' : 'Payout'} decision ${m[2]}`, body));
}
