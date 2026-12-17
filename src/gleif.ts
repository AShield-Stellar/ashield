import { normalizeName } from './sanctions.ts';

export type RegistryEvidence = {
  source: 'gleif';
  status: 'FOUND_ACTIVE' | 'FOUND_INACTIVE' | 'NOT_FOUND' | 'NOT_APPLICABLE' | 'UNAVAILABLE';
  lei: string | null;
  legalName: string | null;
  jurisdiction: string | null;
  registeredAt: string | null;
  registeredAs: string | null;
  providerTimestamp: Date | null;
  error: string | null;
  raw: unknown;
};
export type ParentEvidence = {
  source: 'gleif';
  kind: 'parent' | 'exception' | 'none' | 'unavailable';
  parentLei: string | null;
  parentName: string | null;
  exceptionReason: string | null;
  providerTimestamp: Date | null;
  error: string | null;
  raw: unknown;
};

type Json = Record<string, any>;

export function isValidLei(lei: string): boolean {
  if (!/^[A-Z0-9]{18}[0-9]{2}$/.test(lei)) return false;
  let rem = 0;
  for (const ch of lei) {
    const v = parseInt(ch, 36);
    rem = (rem * (v > 9 ? 100 : 10) + v) % 97;
  }
  return rem === 1;
}

const registry = (status: RegistryEvidence['status'], o: Partial<RegistryEvidence> = {}): RegistryEvidence => ({
  source: 'gleif', status, lei: null, legalName: null, jurisdiction: null, registeredAt: null, registeredAs: null,
  providerTimestamp: null, error: null, raw: null, ...o,
});
const parent = (kind: ParentEvidence['kind'], o: Partial<ParentEvidence> = {}): ParentEvidence => ({
  source: 'gleif', kind, parentLei: null, parentName: null, exceptionReason: null, providerTimestamp: null, error: null, raw: null, ...o,
});
const goldenCopy = (body: Json) => (body.meta?.goldenCopy?.publishDate ? new Date(body.meta.goldenCopy.publishDate) : null);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function fromRecord(rec: Json | undefined, body: Json): RegistryEvidence {
  const entity = rec?.attributes?.entity;
  if (!entity) return registry('UNAVAILABLE', { error: 'unexpected GLEIF response: no data.attributes.entity', raw: body });
  const status = entity.status === 'ACTIVE' ? 'FOUND_ACTIVE' : entity.status === 'INACTIVE' ? 'FOUND_INACTIVE' : null;
  if (!status) return registry('UNAVAILABLE', { error: `unexpected GLEIF entity status: ${entity.status}`, raw: body });
  return registry(status, {
    lei: rec?.attributes?.lei ?? null,
    legalName: entity.legalName?.name ?? null,
    jurisdiction: entity.jurisdiction ?? null,
    registeredAt: entity.registeredAt?.id ?? null,
    registeredAs: entity.registeredAs ?? null,
    providerTimestamp: goldenCopy(body),
    raw: body,
  });
}

export function gleif(o: { baseUrl?: string; fetch?: typeof fetch; timeoutMs?: number } = {}) {
  const base = o.baseUrl ?? 'https://api.gleif.org/api/v1';
  const f = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 10_000;

  async function get(path: string): Promise<{ status: number; body: Json }> {
    const r = await f(base + path, { headers: { Accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.status !== 200 && r.status !== 404) throw new Error(`GLEIF HTTP ${r.status}`);
    return { status: r.status, body: await r.json() };
  }

  async function lookupLei(lei: string): Promise<RegistryEvidence> {
    if (!isValidLei(lei)) return registry('NOT_FOUND', { error: 'invalid LEI' });
    try {
      const r = await get(`/lei-records/${lei}`);
      if (r.status === 404) return registry('NOT_FOUND', { lei, raw: r.body });
      return fromRecord(r.body.data, r.body);
    } catch (e) {
      return registry('UNAVAILABLE', { lei, error: message(e) });
    }
  }

  async function directParent(lei: string): Promise<ParentEvidence> {
    if (!isValidLei(lei)) return parent('none', { error: 'invalid LEI' });
    try {
      const p = await get(`/lei-records/${lei}/direct-parent`);
      if (p.status === 200) {
        return parent('parent', {
          parentLei: p.body.data?.attributes?.lei ?? null,
          parentName: p.body.data?.attributes?.entity?.legalName?.name ?? null,
          providerTimestamp: goldenCopy(p.body),
          raw: p.body,
        });
      }
      const x = await get(`/lei-records/${lei}/direct-parent-reporting-exception`);
      if (x.status === 404) return parent('none', { raw: x.body });
      return parent('exception', { exceptionReason: x.body.data?.attributes?.reason ?? null, providerTimestamp: goldenCopy(x.body), raw: x.body });
    } catch (e) {
      return parent('unavailable', { error: message(e) });
    }
  }

  async function findByName(name: string): Promise<RegistryEvidence> {
    try {
      const r = await get(`/lei-records?filter[entity.legalName]=${encodeURIComponent(name)}&page[size]=10`);
      if (r.status === 404) return registry('NOT_APPLICABLE', { raw: r.body });
      if (!Array.isArray(r.body.data)) return registry('UNAVAILABLE', { error: 'unexpected GLEIF response: data is not a list', raw: r.body });
      const q = normalizeName(name);
      if (!/[A-Z]/.test(q)) return registry('NOT_APPLICABLE', { raw: r.body });
      const exact = r.body.data.filter((x: Json) => normalizeName(x?.attributes?.entity?.legalName?.name ?? '') === q);
      if (exact.length !== 1) return registry('NOT_APPLICABLE', { raw: r.body });
      return fromRecord(exact[0], r.body);
    } catch (e) {
      return registry('UNAVAILABLE', { error: message(e) });
    }
  }

  return { lookupLei, directParent, findByName };
}
