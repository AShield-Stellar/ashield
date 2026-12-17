import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gleif, isValidLei } from '../src/gleif.ts';

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const BASE = 'https://gleif.test/api/v1';
type Reply = { status: number; body: unknown } | Error;

function fakeFetch(routes: Record<string, Reply>) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const r = routes[url.slice(BASE.length)];
    if (!r) return new Response('{"errors":[{"status":"404"}]}', { status: 404 });
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { f, calls };
}
const client = (routes: Record<string, Reply>) => {
  const { f, calls } = fakeFetch(routes);
  return { g: gleif({ baseUrl: BASE, fetch: f }), calls };
};

const GLEIF_LEI = '506700GE1G29325QX363';
const GOOGLE_LEI = '7ZW8QJWVPR4P1J1KQY45';
const UNKNOWN_LEI = '529900ZZZZZZZZZZZZ46';

test('active LEI gives FOUND_ACTIVE with registry ids and the golden-copy timestamp', async () => {
  const { g } = client({ [`/lei-records/${GLEIF_LEI}`]: { status: 200, body: fx(`gleif-lei-${GLEIF_LEI}.json`) } });
  const r = await g.lookupLei(GLEIF_LEI);
  assert.equal(r.status, 'FOUND_ACTIVE');
  assert.equal(r.lei, GLEIF_LEI);
  assert.equal(r.legalName, 'Global Legal Entity Identifier Foundation');
  assert.equal(r.jurisdiction, 'CH');
  assert.equal(r.registeredAt, 'RA000548');
  assert.equal(r.registeredAs, 'CHE200595965');
  assert.equal(r.providerTimestamp?.toISOString(), '2026-12-07T08:00:00.000Z');
  assert.equal(r.error, null);
});

test('valid but unknown LEI is NOT_FOUND after one request', async () => {
  const { g, calls } = client({ [`/lei-records/${UNKNOWN_LEI}`]: { status: 404, body: fx(`gleif-lei-${UNKNOWN_LEI}-404.json`) } });
  const r = await g.lookupLei(UNKNOWN_LEI);
  assert.equal(r.status, 'NOT_FOUND');
  assert.equal(calls.length, 1);
});

test('invalid LEI is NOT_FOUND without any request', async () => {
  const { g, calls } = client({});
  for (const lei of ['506700GE1G29325QX364', '../../etc/passwd']) {
    const r = await g.lookupLei(lei);
    assert.equal(r.status, 'NOT_FOUND');
    assert.equal(r.error, 'invalid LEI');
  }
  assert.equal((await g.directParent('../../etc/passwd')).kind, 'none');
  assert.equal(calls.length, 0);
});

test('inactive entity gives FOUND_INACTIVE', async () => {
  const body = fx(`gleif-lei-${GLEIF_LEI}.json`);
  body.data.attributes.entity.status = 'INACTIVE';
  const { g } = client({ [`/lei-records/${GLEIF_LEI}`]: { status: 200, body } });
  assert.equal((await g.lookupLei(GLEIF_LEI)).status, 'FOUND_INACTIVE');
});

test('direct parent is read', async () => {
  const { g } = client({ [`/lei-records/${GOOGLE_LEI}/direct-parent`]: { status: 200, body: fx(`gleif-${GOOGLE_LEI}-direct-parent.json`) } });
  const p = await g.directParent(GOOGLE_LEI);
  assert.equal(p.kind, 'parent');
  assert.equal(p.parentLei, '5493006MHB84DD0ZWV18');
  assert.equal(p.parentName, 'ALPHABET INC.');
  assert.equal(p.providerTimestamp?.toISOString(), '2026-12-07T08:00:00.000Z');
});

test('reporting exception NO_KNOWN_PERSON is not a parent', async () => {
  const { g, calls } = client({
    [`/lei-records/${GLEIF_LEI}/direct-parent-reporting-exception`]: { status: 200, body: fx(`gleif-${GLEIF_LEI}-direct-parent-exception.json`) },
  });
  const p = await g.directParent(GLEIF_LEI);
  assert.equal(p.kind, 'exception');
  assert.equal(p.exceptionReason, 'NO_KNOWN_PERSON');
  assert.equal(p.parentLei, null);
  assert.equal(calls.length, 2);
});

test('no parent and no exception is none', async () => {
  const { g } = client({});
  assert.equal((await g.directParent(GLEIF_LEI)).kind, 'none');
});

test('5xx and timeouts give UNAVAILABLE', async () => {
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  for (const reply of [{ status: 503, body: {} }, timeout]) {
    const { g } = client({
      [`/lei-records/${GLEIF_LEI}`]: reply,
      [`/lei-records/${GLEIF_LEI}/direct-parent`]: reply,
      [`/lei-records?filter[entity.legalName]=Acme&page[size]=10`]: reply,
    });
    const r = await g.lookupLei(GLEIF_LEI);
    assert.equal(r.status, 'UNAVAILABLE');
    assert.ok(r.error);
    assert.equal((await g.directParent(GLEIF_LEI)).kind, 'unavailable');
    assert.equal((await g.findByName('Acme')).status, 'UNAVAILABLE');
  }
});

test('a request that hangs past timeoutMs gives UNAVAILABLE', async () => {
  const hang = ((_: unknown, init?: RequestInit) => new Promise((_r, reject) =>
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
  const r = await gleif({ baseUrl: BASE, fetch: hang, timeoutMs: 20 }).lookupLei(GLEIF_LEI);
  assert.equal(r.status, 'UNAVAILABLE');
});

test('an unexpected JSON shape gives UNAVAILABLE with the parse error', async () => {
  const { g } = client({ [`/lei-records/${GLEIF_LEI}`]: { status: 200, body: { data: {} } } });
  const r = await g.lookupLei(GLEIF_LEI);
  assert.equal(r.status, 'UNAVAILABLE');
  assert.match(r.error ?? '', /entity/);
});

const record = (lei: string, name: string, country: string) => ({
  type: 'lei-records', id: lei,
  attributes: { lei, entity: { legalName: { name }, status: 'ACTIVE', jurisdiction: country, registeredAt: { id: 'RA000001' }, registeredAs: '1' } },
});
const search = (name: string) => `/lei-records?filter[entity.legalName]=${encodeURIComponent(name)}&page[size]=10`;
const meta = { goldenCopy: { publishDate: '2026-12-07T08:00:00Z' } };

test('ambiguous exact-name hits give NOT_APPLICABLE', async () => {
  const { g } = client({ [search('Acme Ltd')]: { status: 200, body: { meta, data: [record(GLEIF_LEI, 'ACME LTD', 'GB'), record(GOOGLE_LEI, 'ACME LTD', 'IE')] } } });
  const r = await g.findByName('Acme Ltd');
  assert.equal(r.status, 'NOT_APPLICABLE');
  assert.equal(r.lei, null);
});

test('one exact-name hit resolves that record', async () => {
  const { g } = client({ [search('Acme Ltd')]: { status: 200, body: { meta, data: [record(GLEIF_LEI, 'ACME LTD', 'GB'), record(GOOGLE_LEI, 'ACME HOLDINGS LTD', 'GB')] } } });
  const r = await g.findByName('Acme Ltd');
  assert.equal(r.status, 'FOUND_ACTIVE');
  assert.equal(r.lei, GLEIF_LEI);
});

test('no name hit gives NOT_APPLICABLE', async () => {
  const { g } = client({ [search('Nobody Ltd')]: { status: 200, body: { meta, data: [] } } });
  assert.equal((await g.findByName('Nobody Ltd')).status, 'NOT_APPLICABLE');
});

test('isValidLei accepts the three real LEIs and rejects a changed digit', () => {
  for (const lei of [GLEIF_LEI, GOOGLE_LEI, '5493006MHB84DD0ZWV18', UNKNOWN_LEI]) assert.equal(isValidLei(lei), true, lei);
  assert.equal(isValidLei('506700GE1G29325QX364'), false);
  assert.equal(isValidLei('506700ge1g29325qx363'), false);
});

test('a name with no Latin letters never resolves by name', async () => {
  const { g } = client({ [search('Аэрокарибиан')]: { status: 200, body: { meta, data: [record(GLEIF_LEI, 'Другая компания', 'RU')] } } });
  assert.equal((await g.findByName('Аэрокарибиан')).status, 'NOT_APPLICABLE');
});
