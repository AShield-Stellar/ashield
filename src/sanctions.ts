import { createHash } from 'node:crypto';
import type { Queryable } from './db.ts';

export type SdnEntry = {
  uid: number;
  type: string;
  names: { name: string; kind: 'primary' | 'aka' }[];
  programs: string[];
  addresses: { currency: string; address: string }[];
};
export type SanctionsList = {
  version: string;
  source: 'ofac_sdn';
  publishDate: string;
  recordCount: number;
  sha256: string;
  entries: SdnEntry[];
};
export type SanctionsMatch = {
  screenedName: string;
  uid: number;
  sdnName: string;
  kind: 'primary' | 'aka';
  rule: 'exact' | 'subset';
  programs: string[];
};
export type ScreenResult = {
  status: 'CLEAR' | 'POSSIBLE_MATCH' | 'UNAVAILABLE';
  listVersion: string | null;
  matches: SanctionsMatch[];
  unscreenable: string[];
};

const SDN_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const SUFFIXES = new Set(
  'LLC LTD LIMITED INC INCORPORATED CORP CORPORATION CO COMPANY SA AG GMBH PLC LLP LP BV NV SRL SAS SPA JSC OJSC PJSC OOO ZAO FZE FZCO PTE PTY KG'.split(' '),
);

const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, k: string) => ENTITIES[k]);
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  return m ? decode(m[1]).trim() : null;
};
const fullName = (xml: string) => [tag(xml, 'firstName'), tag(xml, 'lastName')].filter(Boolean).join(' ');
const withoutLists = (xml: string) => xml.replace(/<(\w+List)>[\s\S]*?<\/\1>/g, '');

function parseEntry(xml: string): SdnEntry {
  const top = withoutLists(xml);
  const names: SdnEntry['names'] = [{ name: fullName(top), kind: 'primary' }];
  for (const [, aka] of xml.matchAll(/<aka>([\s\S]*?)<\/aka>/g)) names.push({ name: fullName(aka), kind: 'aka' });
  const programs = [...xml.matchAll(/<program>([^<]*)<\/program>/g)].map(m => decode(m[1]).trim());
  const addresses = [...xml.matchAll(/<id>([\s\S]*?)<\/id>/g)].flatMap(([, id]) => {
    const currency = tag(id, 'idType')?.match(/^Digital Currency Address - (\S+)$/)?.[1];
    const address = tag(id, 'idNumber');
    return currency && address ? [{ currency, address }] : [];
  });
  return { uid: Number(tag(xml, 'uid')), type: tag(top, 'sdnType') ?? '', names, programs, addresses };
}

// ponytail: regex over OFAC's fixed export schema, guarded by the Record_Count check; swap in an XML parser if OFAC changes format
export function parseSdn(xml: Buffer): SanctionsList {
  const text = xml.toString('utf8');
  const date = tag(text, 'Publish_Date')?.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const count = tag(text, 'Record_Count');
  if (!date || !count) throw new Error('SDN header missing Publish_Date or Record_Count');
  const entries = [...text.matchAll(/<sdnEntry>([\s\S]*?)<\/sdnEntry>/g)].map(m => parseEntry(m[1]));
  const recordCount = Number(count);
  if (entries.length !== recordCount) throw new Error(`SDN record count mismatch: header ${recordCount}, entries ${entries.length}`);
  const publishDate = `${date[3]}-${date[1]}-${date[2]}`;
  const sha256 = createHash('sha256').update(xml).digest('hex');
  return { version: `${publishDate}:${sha256.slice(0, 16)}`, source: 'ofac_sdn', publishDate, recordCount, sha256, entries };
}

export function normalizeName(s: string): string {
  const tokens = s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/\./g, '')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ');
  while (tokens.length > 1 && SUFFIXES.has(tokens.at(-1)!)) tokens.pop();
  return tokens.join(' ');
}

type IndexedName = { entry: SdnEntry; name: string; kind: 'primary' | 'aka'; norm: string; tokens: Set<string> };
const indexes = new WeakMap<SanctionsList, IndexedName[]>();

function indexOf(list: SanctionsList): IndexedName[] {
  let idx = indexes.get(list);
  if (idx) return idx;
  idx = list.entries.flatMap(entry =>
    entry.names.map(n => {
      const norm = normalizeName(n.name);
      return { entry, name: n.name, kind: n.kind, norm, tokens: new Set(norm.split(' ')) };
    }),
  );
  indexes.set(list, idx);
  return idx;
}

const subsetOf = (a: Set<string>, b: Set<string>) => a.size >= 2 && [...a].every(t => b.has(t));

// ponytail: token-subset heuristic; add a fuzzy score (Jaro-Winkler) once false negatives are measured in week 2
function matchName(screenedName: string, list: SanctionsList): SanctionsMatch[] {
  const q = normalizeName(screenedName);
  const tq = new Set(q.split(' '));
  return indexOf(list).flatMap(n => {
    const rule = n.norm === q ? 'exact' : subsetOf(n.tokens, tq) || subsetOf(tq, n.tokens) ? 'subset' : null;
    if (!rule) return [];
    return [{ screenedName, uid: n.entry.uid, sdnName: n.name, kind: n.kind, rule, programs: n.entry.programs }];
  });
}

export function screenNames(names: string[], list: SanctionsList | null): ScreenResult {
  if (!list) return { status: 'UNAVAILABLE', listVersion: null, matches: [], unscreenable: [] };
  const unscreenable = names.filter(n => !/[A-Z]/.test(normalizeName(n)));
  const matches = names.filter(n => !unscreenable.includes(n)).flatMap(n => matchName(n, list));
  const status = unscreenable.length > 0 ? 'UNAVAILABLE' : matches.length > 0 ? 'POSSIBLE_MATCH' : 'CLEAR';
  return { status, listVersion: list.version, matches, unscreenable };
}

export type AddressMatch = { address: string; uid: number; currencies: string[]; programs: string[] };
export type AddressScreenResult = { status: 'CLEAR' | 'POSSIBLE_MATCH' | 'UNAVAILABLE'; listVersion: string | null; matches: AddressMatch[] };

export function screenAddresses(addresses: string[], list: SanctionsList | null): AddressScreenResult {
  if (!list) return { status: 'UNAVAILABLE', listVersion: null, matches: [] };
  const wanted = new Set(addresses);
  const matches = list.entries.flatMap(e => {
    const hits = e.addresses.filter(a => wanted.has(a.address));
    return [...new Set(hits.map(h => h.address))].map(address => ({
      address, uid: e.uid, currencies: hits.filter(h => h.address === address).map(h => h.currency), programs: e.programs,
    }));
  });
  return { status: matches.length > 0 ? 'POSSIBLE_MATCH' : 'CLEAR', listVersion: list.version, matches };
}

export async function saveList(c: Queryable, list: SanctionsList, checkedAt: Date): Promise<void> {
  await c.query(
    `insert into sanctions_lists (version, source, publish_date, record_count, sha256, checked_at, entries)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (version) do update set checked_at = greatest(sanctions_lists.checked_at, excluded.checked_at)`,
    [list.version, list.source, list.publishDate, list.recordCount, list.sha256, checkedAt, JSON.stringify(list.entries)],
  );
}

export async function loadLatestList(c: Queryable): Promise<{ list: SanctionsList; checkedAt: Date } | null> {
  const { rows } = await c.query(
    `select version, source, to_char(publish_date, 'YYYY-MM-DD') as publish_date, record_count, sha256, checked_at, entries
     from sanctions_lists order by publish_date desc, checked_at desc limit 1`,
  );
  const r = rows[0];
  if (!r) return null;
  return {
    list: { version: r.version, source: r.source, publishDate: r.publish_date, recordCount: r.record_count, sha256: r.sha256, entries: r.entries },
    checkedAt: r.checked_at,
  };
}

export async function fetchSdn(fetchFn: typeof fetch = fetch): Promise<Buffer> {
  const r = await fetchFn(SDN_URL, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`SDN download failed: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

export type LoadedList = { list: SanctionsList; checkedAt: Date; refreshError?: string };

export async function ensureFreshList(
  c: Queryable,
  o: { now: Date; maxAgeHours: number; fetch?: typeof fetch },
): Promise<LoadedList | null> {
  const current = await loadLatestList(c);
  if (current && o.now.getTime() - current.checkedAt.getTime() <= o.maxAgeHours * 3600_000) return current;
  try {
    const list = parseSdn(await fetchSdn(o.fetch));
    await saveList(c, list, o.now);
    return await loadLatestList(c);
  } catch (e) {
    return current && { ...current, refreshError: e instanceof Error ? e.message : String(e) };
  }
}
