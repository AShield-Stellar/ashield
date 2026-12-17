# AShield SOW 1, Week 1: test scenarios

Scope: the KYB decision engine (the four decision states and their reason codes), evidence from GLEIF, the OFAC SDN list and the Sumsub sandbox, the case store, and the day-5 gate (one real KYB result). The SEP-12 callbacks (week 2), the payout gate (week 3) and the dashboard (week 4) get their own matrices.

Feature type: **payment**. The rubric for payments sets the strictest error, security and concurrency counts, and these decisions decide whether fiat leaves the anchor. Coverage check: `test_scenario_generator.py` on 2026-12-07 found 0 failures, 1 warning and 2 info items:
- **a11y (warning): none in week 1, on purpose.** Week 1 has no UI. The decision dashboard arrives in week 4, and its a11y scenarios go in that week's matrix.
- **Edge (info): 11 instead of at most 10.** I kept them all: each one is a distinct input class.
- **Cross-platform (info): not applicable.** This is a Node 24 server only.

Assumptions: Sumsub sandbox (a defaulted choice: the user must confirm it); GLEIF public API with no key; OFAC SDN XML. No design partner yet, so week 1 runs against the reference Anchor Platform 5.0.1 facts below.

Facts verified at kickoff (2026-12-07) with `scripts/day1-checks.mjs`:
- **Anchor Platform:** the latest release is **5.0.1** (2026-11-23). The evaluation and the approach doc cite 4.9.0.
- **SEP-12 drops organization fields:** in AP 5.0.1, `PUT /customer` deserializes into a fixed DTO with 46 SEP-9 natural-person and bank fields. **Every SEP-9 `organization.*` field is dropped before the business-server callback.** A wallet or sending anchor can't deliver company data through the platform's SEP-12 as shipped.
- **No on-hold for SEP-31:** `notify_transaction_on_hold` supports SEP-6/24 only. For SEP-31, a hold has to mean *not* calling `notify_offchain_funds_sent` (the tx stays `pending_receiver`). Missing data uses `notify_customer_info_updated` with `NEEDS_INFO`, which moves the tx to `pending_customer_info_update` (SEP-31 is supported). Rejection uses `notify_transaction_error`.
- **Event delivery:** events flow platform → queue (`kafka | sqs | msk`) → event processor → **`POST /event` to the business server** when `event_processor.callback_api_request.enabled`. So the business server sees HTTP, but the deployment needs a queue. SEP-31 in the platform is the receiving side only.
- **GLEIF:** no key needed. `lei-records/{lei}` returns the legal name, entity status, jurisdiction, `registeredAt` (registration authority id) and `registeredAs` (registry number). `meta.goldenCopy.publishDate` dates the data. `direct-parent` returns the parent record, or a 404 alongside a `direct-parent-reporting-exception` (for example `NO_KNOWN_PERSON`). An unknown LEI returns 404.
- **OFAC SDN:** `SDN.XML` was published 12/02/2026: 19,630 entries, 29,659,526 bytes, sha256 `9f16afc9…87274`. The version comes from `Publish_Date` and `Record_Count` in the header plus the file hash. **It contains 0 XLM / Stellar addresses** (its digital-currency ids cover XBT, TRX, ETH, USDT and 16 other types). Free-list screening of Stellar counterparty *addresses* will therefore find nothing; it is name screening that does the work.

Fixtures (`test/fixtures/`): `gleif-lei-506700GE1G29325QX363.json` (GLEIF itself: active, no parent), `gleif-506700GE1G29325QX363-direct-parent-exception.json`, `gleif-lei-7ZW8QJWVPR4P1J1KQY45.json` (Google LLC), `gleif-7ZW8QJWVPR4P1J1KQY45-direct-parent.json` (Alphabet Inc.), `gleif-lei-529900ZZZZZZZZZZZZ46-404.json` (a checksum-valid LEI that does not exist), `ofac-sdn-excerpt.xml` (uids 36, 2674 and 43377: an entity, an individual with akas, and a USDC address entry), `ofac-sdn-meta.json`. Sumsub fixtures are captured in Task 5 once sandbox credentials exist.

| ID | Category | Pri | Scenario | Owner |
|---|---|---|---|---|
| H1 | happy | P0 | Complete supported company → `APPROVED`, no reasons, provider timestamps kept | Task 2, Task 6 |
| H2 | happy | P0 | Day-5 gate: one Sumsub sandbox KYB case end to end → decision, reason codes, evidence ids, latency | Task 7 |
| H3 | happy | P0 | SDN list loaded and versioned (publish date, count, sha256); the name screen explains its match | Task 3 |
| E1 | edge | P0 | No LEI and no GLEIF name hit → registry `NOT_APPLICABLE`, not `REGISTRY_NOT_FOUND` | Task 2, Task 4 |
| E2 | edge | P0 | LEI supplied but GLEIF returns 404 → `REVIEW` + `REGISTRY_NOT_FOUND` | Task 2, Task 4 |
| E3 | edge | P1 | Entity `INACTIVE` → `REVIEW` + `REGISTRY_INACTIVE` | Task 2, Task 4 |
| E4 | edge | P1 | Parent reporting exception `NO_KNOWN_PERSON` doesn't resolve UBO on its own | Task 4 |
| E5 | edge | P0 | Name normalization: case, diacritics, punctuation, legal suffixes | Task 3 |
| E6 | edge | P0 | A match on an SDN aka cites the aka and the uid | Task 3 |
| E7 | edge | P1 | Single-token names match only exactly; the subset rule needs 2+ tokens | Task 3 |
| E8 | edge | P1 | A name with no Latin letters can't be screened → sanctions `UNAVAILABLE` | Task 3 |
| E9 | edge | P0 | Missing required fields → SEP-12 `NEEDS_INFO` with the field list, no decision | Task 2 |
| E10 | edge | P1 | Several review reasons accumulate in a fixed order | Task 2 |
| E11 | edge | P1 | Provider review pending → no decision yet, SEP-12 `PROCESSING` | Task 2 |
| R1 | error | P0 | GLEIF 5xx or timeout → `UNAVAILABLE` + `PROVIDER_UNAVAILABLE` | Task 4, Task 6 |
| R2 | error | P0 | Sumsub 5xx or timeout → `UNAVAILABLE` + `PROVIDER_UNAVAILABLE` | Task 5, Task 6 |
| R3 | error | P0 | Sumsub 401 → configuration error, case left open, secret not logged | Task 5 |
| R4 | error | P0 | Sanctions list not refreshed within `maxListAgeHours` → `UNAVAILABLE`, never `APPROVED` | Task 2 |
| R5 | error | P0 | Truncated SDN XML (`Record_Count` ≠ entries) rejected; previous version kept | Task 3 |
| R6 | error | P0 | Provider RED+FINAL → `REJECTED` + `PROVIDER_REJECTED`; RED+RETRY → `NEEDS_INFO` | Task 2, Task 5 |
| R7 | error | P1 | Unexpected GLEIF JSON → evidence `UNAVAILABLE` with the parse error | Task 4 |
| R8 | error | P0 | Any exception in the pipeline → `UNAVAILABLE` recorded, never `APPROVED` | Task 6 |
| M1 | empty | P0 | No sanctions list loaded → screening `UNAVAILABLE` | Task 2, Task 3 |
| M2 | empty | P1 | Fresh DB: first case, first list load | Task 1, Task 6 |
| C1 | concurrent | P0 | Same tenant and customer submitted twice concurrently → one case | Task 1, Task 6 |
| C2 | concurrent | P0 | Same provider review fetched twice → one evidence row | Task 6 |
| C3 | concurrent | P1 | List reload during screening → each screen records the version it used | Task 3 |
| C4 | concurrent | P0 | Same evidence and policy → identical decision snapshot | Task 2 |
| X1 | security | P0 | Sumsub token and secret from env only; never in DB, logs or evidence | Task 5, Task 7 |
| X2 | security | P0 | The evidence pack is redacted: no raw provider payloads, no UBO personal names | Task 7 |
| X3 | security | P0 | HMAC-SHA256 over ts+METHOD+path+body; any body change changes the signature | Task 5 |
| X4 | security | P0 | Names with SQL or HTML characters stored verbatim | Task 1 |
| X5 | security | P0 | LEI validated (ISO 17442 mod 97) before any GLEIF URL is built | Task 1, Task 4 |
| X6 | security | P1 | Two tenants with the same customer id → separate cases | Task 1, Task 6 |
| X7 | security | P0 | A possible sanctions match → `REVIEW` only: never auto-reject, never auto-approve | Task 2 |
| X8 | security | P1 | A non-sandbox Sumsub token is refused unless `SUMSUB_ALLOW_PRODUCTION=1` | Task 5 |
| P1 | performance | P1 | Per-case decision latency measured against the 60 s target | Task 6, Task 7 |
| P2 | performance | P2 | Full SDN load time and memory measured | Task 3 |
