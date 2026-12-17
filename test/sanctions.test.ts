import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { parseSdn, normalizeName, screenNames, screenAddresses, saveList, loadLatestList, ensureFreshList } from '../src/sanctions.ts';
import { migrate } from '../src/db.ts';
import { testDb } from './helpers.ts';

const fixture = readFileSync(new URL('./fixtures/ofac-sdn-excerpt.xml', import.meta.url));
const edited = (from: string, to: string) => Buffer.from(fixture.toString('utf8').replace(from, to));

test('parseSdn reads the header, version and entries', () => {
  const l = parseSdn(fixture);
  assert.equal(l.publishDate, '2026-12-02');
  assert.equal(l.recordCount, 3);
  assert.equal(l.entries.length, 3);
  assert.equal(l.source, 'ofac_sdn');
  assert.match(l.version, /^2026-12-02:[0-9a-f]{16}$/);
  assert.equal(l.version.slice(11), l.sha256.slice(0, 16));
});

test('the entry uid and primary name ignore nested list uids', () => {
  const e = parseSdn(fixture).entries.find(x => x.uid === 2674)!;
  assert.deepEqual(e.names, [{ name: 'Abu ABBAS', kind: 'primary' }, { name: 'Muhammad ZAYDAN', kind: 'aka' }]);
  assert.deepEqual(e.programs, ['SDGT']);
  assert.equal(e.type, 'Individual');
});

test('a record count mismatch is rejected', () =>
  assert.throws(() => parseSdn(edited('<Record_Count>3<', '<Record_Count>4<')), /record count mismatch/));

test('a missing header is rejected', () =>
  assert.throws(() => parseSdn(edited('<Publish_Date>12/02/2026</Publish_Date>', '')), /header/));

test('normalizeName strips case, diacritics, punctuation and legal suffixes', () => {
  assert.equal(normalizeName('Aérocaribbean Airlines, S.A.'), 'AEROCARIBBEAN AIRLINES');
  assert.equal(normalizeName('Acme Co. Ltd.'), 'ACME');
});

test('legal-name match explains itself', () => {
  const r = screenNames(['Aerocaribbean Airlines S.A.'], parseSdn(fixture));
  assert.equal(r.status, 'POSSIBLE_MATCH');
  assert.deepEqual(r.matches[0], {
    screenedName: 'Aerocaribbean Airlines S.A.', uid: 36, sdnName: 'AEROCARIBBEAN AIRLINES', kind: 'primary', rule: 'exact', programs: ['CUBA'],
  });
});

test('a match on an aka cites the aka', () => {
  const r = screenNames(['Aero Caribbean'], parseSdn(fixture));
  assert.equal(r.status, 'POSSIBLE_MATCH');
  assert.deepEqual(r.matches.map(m => [m.uid, m.sdnName, m.kind, m.rule]), [[36, 'AERO-CARIBBEAN', 'aka', 'exact']]);
});

test('single-token names match only exactly', () => {
  const list = parseSdn(fixture);
  assert.equal(screenNames(['Airlines'], list).status, 'CLEAR');
  const r = screenNames(['Kim Sang Man Trading'], list);
  assert.deepEqual(r.matches.map(m => [m.uid, m.sdnName, m.rule]), [[43377, 'Sang Man KIM', 'subset']]);
});

test('a name with no Latin letters is unscreenable', () => {
  const r = screenNames(['Аэрокарибиан'], parseSdn(fixture));
  assert.equal(r.status, 'UNAVAILABLE');
  assert.deepEqual(r.unscreenable, ['Аэрокарибиан']);
});

test('no list means UNAVAILABLE', () =>
  assert.deepEqual(screenNames(['Acme'], null), { status: 'UNAVAILABLE', listVersion: null, matches: [], unscreenable: [] }));

test('each screen records the list version it used', () => {
  const a = parseSdn(fixture);
  const b = parseSdn(edited('12/02/2026', '12/09/2026'));
  assert.notEqual(a.version, b.version);
  assert.equal(screenNames(['Acme'], a).listVersion, a.version);
  assert.equal(screenNames(['Acme'], b).listVersion, b.version);
});

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); });
after(() => drop());

test('saveList then loadLatestList round-trips and keeps the newest checkedAt', async () => {
  assert.equal(await loadLatestList(db), null);
  const list = parseSdn(fixture);
  const t1 = new Date('2026-12-07T10:00:00Z');
  const t2 = new Date('2026-12-07T11:00:00Z');
  await saveList(db, list, t2);
  await saveList(db, list, t1);
  const loaded = await loadLatestList(db);
  assert.deepEqual(loaded?.list, list);
  assert.equal(loaded?.checkedAt.toISOString(), t2.toISOString());
  const newer = parseSdn(edited('12/02/2026', '12/09/2026'));
  await saveList(db, newer, t1);
  assert.equal((await loadLatestList(db))?.list.version, newer.version);
});

test('ensureFreshList downloads when empty, reuses a fresh list and refreshes a stale one', async () => {
  await db.query('truncate sanctions_lists');
  let calls = 0;
  const f = (async () => { calls++; return new Response(fixture); }) as unknown as typeof fetch;
  const t0 = new Date('2026-12-08T00:00:00Z');
  const a = await ensureFreshList(db, { now: t0, maxAgeHours: 24, fetch: f });
  assert.equal(a?.list.recordCount, 3);
  assert.equal(calls, 1);
  await ensureFreshList(db, { now: new Date(t0.getTime() + 3600_000), maxAgeHours: 24, fetch: f });
  assert.equal(calls, 1);
  const later = new Date(t0.getTime() + 25 * 3600_000);
  const c = await ensureFreshList(db, { now: later, maxAgeHours: 24, fetch: f });
  assert.equal(calls, 2);
  assert.equal(c?.checkedAt.toISOString(), later.toISOString());
});

test('a failed or truncated download keeps the previous version and its checkedAt', async () => {
  await db.query('truncate sanctions_lists');
  const t0 = new Date('2026-12-08T00:00:00Z');
  await saveList(db, parseSdn(fixture), t0);
  const later = new Date(t0.getTime() + 25 * 3600_000);
  const truncated = (async () => new Response(edited('<Record_Count>3<', '<Record_Count>4<'))) as unknown as typeof fetch;
  const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  for (const f of [truncated, down]) {
    const r = await ensureFreshList(db, { now: later, maxAgeHours: 24, fetch: f });
    assert.equal(r?.checkedAt.toISOString(), t0.toISOString());
    assert.ok(r?.refreshError);
  }
  assert.equal(await ensureFreshList(db, { now: later, maxAgeHours: 24, fetch: down }).then(r => r?.list.version), parseSdn(fixture).version);
});

test('no list and a failed download gives null', async () => {
  await db.query('truncate sanctions_lists');
  const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  assert.equal(await ensureFreshList(db, { now: new Date(), maxAgeHours: 24, fetch: down }), null);
});

test('digital-currency addresses are read from the id list', () => {
  const e = parseSdn(fixture).entries.find(x => x.uid === 43377)!;
  assert.ok(e.addresses.some(a => a.currency === 'XBT' && a.address === '1D6gG9iKEhPitTcWRJiniuj1jYM2hNeAfJ'));
  assert.deepEqual(parseSdn(fixture).entries.find(x => x.uid === 36)!.addresses, []);
});

test('address screening matches exactly and cites every currency and the uid', () => {
  const list = parseSdn(fixture);
  const hit = screenAddresses(['0xb6f5ec1a0a9cd1526536d3f0426c429529471f40'], list);
  assert.equal(hit.status, 'POSSIBLE_MATCH');
  assert.deepEqual(hit.matches, [{ address: '0xb6f5ec1a0a9cd1526536d3f0426c429529471f40', uid: 43377, currencies: ['USDT', 'USDC', 'ETH'], programs: ['DPRK4'] }]);
  assert.equal(hit.listVersion, list.version);
  const stellar = 'GBXFOLMTGPKPW2BSGJXFX2VRRS3GPP4WUSIXHZDG4SKCU6TTMQRDFUOR';
  assert.equal(screenAddresses([stellar], list).status, 'CLEAR');
  assert.equal(screenAddresses([], list).status, 'CLEAR');
  assert.equal(screenAddresses([stellar], null).status, 'UNAVAILABLE');
});
