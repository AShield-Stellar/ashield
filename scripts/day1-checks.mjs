// Day-1 checks for AShield SOW 1 (no credentials needed). Exits 1 if any source cannot be read.
import { createHash } from 'node:crypto';

const get = async (url, headers = {}) => {
  const r = await fetch(url, { headers: { 'user-agent': 'ashield-day1-check', ...headers } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
};
const text = async (url, h) => (await get(url, h)).text();

const release = JSON.parse(await text('https://api.github.com/repos/stellar/anchor-platform/releases/latest'));
const raw = (p) => text(`https://raw.githubusercontent.com/stellar/anchor-platform/${release.tag_name}/${p}`);
const sep12Put = await raw('api-schema/src/main/java/org/stellar/anchor/api/sep/sep12/Sep12PutCustomerRequest.java');
const onHold = await raw('platform/src/main/java/org/stellar/anchor/platform/rpc/NotifyTransactionOnHoldHandler.java');
const defaults = await raw('platform/src/main/resources/config/anchor-config-default-values.yaml');
console.log(`anchor-platform latest: ${release.tag_name} (${release.published_at})`);
console.log(`  SEP-12 PUT /customer organization.* fields carried: ${/organization/i.test(sep12Put) ? 'yes' : 'NO (dropped before the callback)'}`);
console.log(`  notify_transaction_on_hold supports SEP-31: ${/SEP_31/.test(onHold) ? 'yes' : 'NO (SEP-6/24 only)'}`);
console.log(`  event queue types: ${defaults.match(/`type` can be one of: (kafka[a-z, ]*)/)?.[1]}; business-server delivery: event_processor.callback_api_request (POST /event)`);

const lei = JSON.parse(await text('https://api.gleif.org/api/v1/lei-records/506700GE1G29325QX363', { accept: 'application/vnd.api+json' }));
const ent = lei.data.attributes.entity;
console.log(`GLEIF: ${lei.data.id} ${ent.legalName.name} status=${ent.status} registeredAt=${ent.registeredAt?.id} registeredAs=${ent.registeredAs}`);
if (ent.status !== 'ACTIVE') process.exitCode = 1;

const sdnBuf = Buffer.from(await (await get('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML')).arrayBuffer());
const sdn = sdnBuf.toString('utf8');
console.log(`OFAC SDN: published ${sdn.match(/<Publish_Date>([^<]+)/)?.[1]}, ${sdn.match(/<Record_Count>(\d+)/)?.[1]} records, ${sdnBuf.length} bytes, sha256 ${createHash('sha256').update(sdnBuf).digest('hex')}`);
console.log(`  XLM digital-currency addresses: ${(sdn.match(/Digital Currency Address - XLM/g) ?? []).length}; Stellar-format addresses anywhere: ${(sdn.match(/\b[GC][A-Z2-7]{55}\b/g) ?? []).length}`);
