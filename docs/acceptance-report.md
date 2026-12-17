# AShield SOW 1 — acceptance report (draft, 2026-12-14)

**Scope:** SOW 1, "Anchor Platform compliance module: KYB callback and payout gate (testnet)".

**Sources:** the evidence comes from four runs and one set of notes:
- `npm test`;
- `npm run demo` (`docs/evidence/demo-run.json`);
- `npm run testnet:ledger` (`docs/evidence/ledger-check-testnet.json`);
- `npm run testnet:sep31` (`docs/evidence/sep31-testnet-run.json`, summary in `sep31-testnet-run.md`);
- `docs/provider-capability-notes.md`.

**Not yet run:** a design-partner flow and the live Sumsub sandbox. Both are held (see "Held"). Every run above uses a stand-in for the KYB provider.

## Deliverables

| # | Deliverable | Status | Evidence |
|---|---|---|---|
| D1 | SEP-12 KYB callback: registry, LEI, ownership, sanctions/PEP, reason codes, < 60 s, exceptions queued | **Partial.** Built and tested, and the callbacks ran behind the reference Anchor Platform 5.0.1. Live Sumsub and the company-data intake path are open. | `src/decision.ts`, `src/cases.ts`, `src/customers.ts`, `src/gleif.ts`, `src/sanctions.ts`, `src/sumsub.ts`; `test/{decision,cases,customers,gleif,sanctions,sumsub}.test.ts`; `docs/evidence/sep31-testnet-run.json` (`customers`) |
| D2 | Payout gate: HOLD / RELEASE / REVIEW / REJECT before completion; a stale or unavailable provider never releases | **Done on testnet, on the reference platform.** All four outcomes were recorded for real USDC payments, and `RELEASE` and `REJECT` were applied through the Platform API of the reference Anchor Platform 5.0.1. The ledger check uses the RevRecon evidence core. The KYB standing behind each decision came from a provider double. | `src/gate.ts`, `src/payouts.ts`; `test/gate.test.ts`, `test/payouts.test.ts`; `docs/evidence/ledger-check-testnet.json`, `docs/evidence/sep31-testnet-run.json` |
| D3 | Dashboard with reason codes and an audit snapshot per decision; demo; Apache-2.0 source; setup guide; acceptance report | **Partial.** The dashboard, the demo on the reference platform, the licence, the setup guide and this report exist. There is no design-partner demo, no recording and no published repository. | `src/dashboard.ts`, `test/dashboard.test.ts`, `scripts/demo.ts`, `scripts/sep31-testnet.ts`, `docs/evidence/`, `README.md`, `LICENSE` |

## "Done when" criteria

| Criterion | Result |
|---|---|
| Decisions in under 60 s with reason codes | **Met with a provider double.** KYB decisions took 334–1,408 ms in the demo (five cases) and 675–1,225 ms behind the reference platform (three cases), using live GLEIF and the live SDN list. Real Sumsub latency is unmeasured: a provider review still pending gives SEP-12 `PROCESSING` and is re-run by the sweep. |
| Every payout has a gate decision | **Met.** Every gateable SEP-31 event records a decision with reasons, the platform calls made, any call error, the policy version, the latency and a snapshot. Gate latency was 6–17 ms in the demo, 5–188 ms in the testnet ledger check, 9–51 ms behind the reference platform, and under 2 s against a 20,000-entry list (test). |
| Outage gives HOLD or REVIEW | **Met.** Demo drills covered a KYB provider outage, a sanctions list older than 24 h, an evidence-core outage and a platform outage at release. On testnet, ingestion against an unreachable RPC failed and the payout held until ingestion ran again. Tests also cover a missing list, an analytics-provider outage, a JSON-RPC error, and an evidence core that has ingested nothing or is more than 5 minutes behind. No drill produced a `RELEASE` with any reason present. The lagging-core case ran in tests only, not on testnet. |
| Full path runs on a real anchor flow | **Met on the reference Anchor Platform 5.0.1, which is the SOW fallback. Not run with a design partner.** Two SEP-31 payments ran end to end on Stellar testnet: SEP-10, SEP-12, `POST /sep31/transactions`, a real USDC payment, the platform event, the gate decision through the Platform API. One was released and completed; the other was stopped and ended in `error`. Three parts were stand-ins (see "What the reference run did not prove"). |
| Gate-bypass detection | **Met in the demo and tests.** A `completed` event with no applied `RELEASE` is flagged and shown as a dashboard alert. On the reference platform the released payout was correctly not flagged; a bypass was not staged there. |

## Testnet evidence

Network: Stellar testnet (`Test SDF Network ; September 2015`). Asset: `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. All accounts are throwaway accounts funded by Friendbot.

Ledger check (`npm run testnet:ledger`, 11 of 11 checks pass):

| Case | Transaction | Gate | Ledger status |
|---|---|---|---|
| 1 USDC to the anchor account | [`cf57970a…49f5`](https://stellar.expert/explorer/testnet/tx/cf57970a9bb7420c9550f4c98e9a182448f1dc7f7c9ca2eba2b7dd3904d149f5) | `RELEASE` | `CONFIRMED` |
| 0.5 USDC for a payout that expects 1 USDC | [`96d077c9…31d8`](https://stellar.expert/explorer/testnet/tx/96d077c9f003f14be90e3af378a8eb8b8951405f27d0d4fac30fe22988eb31d8) | `HOLD` | `MISMATCH` |
| 1 USDC to another account | [`e9376b1b…e5f4`](https://stellar.expert/explorer/testnet/tx/e9376b1ba9d7e4c7c5990ceb886bdfb704a827448cd3004c9a734c1db5fde5f4) | `HOLD` | `MISMATCH` |
| 1 XLM, so no USDC transfer | [`e8229b72…37ae`](https://stellar.expert/explorer/testnet/tx/e8229b72a656b71ed59c301b0903cea20856a28efa993078e1b6f1f63e9a37ae) | `HOLD` | `NOT_FOUND` |
| 1 USDC, gated before ingestion and with the RPC unreachable | [`c14d72eb…2148`](https://stellar.expert/explorer/testnet/tx/c14d72ebdfa0dc9a29d7e50cf646873b8c85004e5301e095e7842dae679b2148) | `HOLD`, still `HOLD` after the failed ingestion, then `RELEASE` once ingested | `NOT_FOUND`, then `CONFIRMED` |

SEP-31 on the reference Anchor Platform 5.0.1 (`npm run testnet:sep31`, 12 of 12 checks pass):

| Payout | Platform transaction | Payment | Platform statuses | Gate decisions |
|---|---|---|---|---|
| Approved businesses, clean screening | `fa8f5c95-1d2f-4494-8643-24934eb0e19d` | [`64daf4f4…5926`](https://stellar.expert/explorer/testnet/tx/64daf4f455cd17eeb8665bb4f4493fe986b887cfc1b1830ea7718acf47875926) | `pending_receiver`, `pending_sender`, `pending_receiver`, `completed` | `HOLD` (no transfer yet), then `RELEASE` through `notify_offchain_funds_sent` |
| Receiver in KYB review for an SDN name match | `3292c4f5-195d-4973-960f-e473ae419ec3` | [`1e827b18…3924`](https://stellar.expert/explorer/testnet/tx/1e827b18f4280d328d64078cba02a7803f016b36ade4a2acb4c7cac41a1e3924) | `pending_receiver`, `pending_sender`, `pending_receiver`, `error` | `HOLD`, `REVIEW`, then `REJECT` through `notify_transaction_error` after a reviewer rejected the KYB case |

### What the reference run did not prove

- **KYB provider.** It is a recorded provider double that answers GREEN with one resolved owner. GLEIF and the SDN list were live.
- **Company data intake.** 5.0.1 drops `organization.*` on SEP-12 `PUT /customer`. The run confirmed this live: each `PUT` returned 202 and AShield still reported `NEEDS_INFO` with every organization field missing. The script then sent the company fields to AShield directly.
- **The anchor's own business server.** 5.0.1 calls `GET /rate` on the callback URL for each SEP-31 transaction without a quote, and something must call `request_onchain_funds`. AShield does neither, so the script did both. A real deployment needs the anchor's server, or a router in front of both, to do them.
- **A design partner.** The platform is the reference image on localhost, with one asset and one corridor.

## Tests

| Check | Command | Result |
|---|---|---|
| Unit and integration tests | `npm test` | 150 tests: 148 pass, 0 fail, 2 live tests skipped |
| Live tests | `LIVE=1 node --env-file-if-exists=.env.local --test test/gleif.live.test.ts test/sanctions.live.test.ts` | Pass on the earlier run; not re-run for this version. SDN `2026-12-10:741826d2ddc3ec60`, 19,635 entries, parsed in 121 ms. |
| Type check | `npm run typecheck` | Clean |
| Lint | `npm run lint` (`tsc --noUnusedLocals --noUnusedParameters`) | Clean |
| End-to-end demo | `npm run demo` | 14 of 14 checks pass |
| Ledger check on testnet | `npm run testnet:ledger` | 11 of 11 checks pass |
| SEP-31 on the reference platform | `npm run testnet:sep31` | 12 of 12 checks pass |

The scenario matrices are `docs/sow1-w1-test-scenarios.md` and `docs/sow1-w2-4-test-scenarios.md`. The validator was re-run on the weeks 2–4 matrix (63 scenarios, in `docs/sow1-w2-4-test-scenarios.json`): 0 fail, 0 warn and 7 info. The info items are six categories above the suggested maximum and the cross-platform check, which does not apply. The week 1 matrix did not change.

## Provider terms

| Provider | Terms |
|---|---|
| GLEIF API | Public, with no key. LEI data is open data (CC0). |
| OFAC SDN list | A public US government publication. AShield downloads it unauthenticated and versions it as `publishDate:sha256-prefix`. The list has no Stellar addresses (0 on the 2026-12-02 and 2026-12-10 lists), so screening is mainly by name. Address screening covers any `Digital Currency Address - XLM` entries that appear later. |
| Sumsub | A commercial KYB provider. Sandbox terms, pricing and data residency have not been reviewed because there is no account yet. The adapter follows the documented API, and its fixtures were built from the docs, not captured. |
| RevRecon evidence core | `@revrecon/evidence-core` 0.1.0, Apache-2.0, vendored as `vendor/revrecon-evidence-core-0.1.0.tgz` because it is not published to a registry. It reads closed ledgers from a Stellar RPC endpoint. |
| Anchor Platform | `stellar/anchor-platform:5.0.1` from Docker Hub, with `postgres:15.2-alpine` and `confluentinc/cp-kafka:7.4.3`, the tags its own quick-run compose file pins. Used for the testnet run only. |

## Coverage gaps (known, not hidden)

- **Sumsub not run live.** Field paths, the review flow and latency have not been verified against the sandbox. PEP screening depends on the provider, so PEP is untested end to end.
- **Sanctions scope.** Only the OFAC SDN list is screened; the EU, UN and UK lists are not. Name matching is exact or token-subset after normalisation; there is no fuzzy matching or transliteration. A name with no Latin letters is treated as unscreenable (`UNAVAILABLE`, so the case holds).
- **Ledger check.**
  - The memo is not compared. A transfer is tied to a payout by transaction hash, destination account, asset and amount. If the platform reported the same hash on two payouts, one transfer would confirm both. In the reference run the platform memo, the on-chain memo and the evidence-core memo were equal, so a memo check can be added.
  - Ingestion starts at the ledger that is current when the stream is first created. Payments before that are never seen.
  - `scripts/serve.ts` runs one stream, so at most five receiving accounts and five asset contracts in total.
  - Evidence core 0.1.0 parses transactions with the testnet passphrase only.
  - The lagging-core rule (hold when the last ingestion is over 5 minutes old) ran in tests, not on testnet.
- **Not a whole business server.** AShield does not answer `GET /rate` and does not call `request_onchain_funds`. On 5.0.1 both are needed for SEP-31.
- **Intake.** As shipped, AP 5.0.1 drops `organization.*` fields. The upstream PR and the provider-hosted fallback are both undecided, and both would plug into `intakeCompany`.
- **Callbacks.** JWT callback auth and multipart `PUT /customer` (document uploads) are not supported, and natural-person KYC is out of scope.
- **Dashboard.** It is read-only and uses one Basic-auth credential per tenant. There are no per-user accounts and no in-page review forms; reviews go through `POST /reviews/*`.
- **Payout release timing.** `RELEASE` calls `notify_offchain_funds_sent` immediately. An anchor with an asynchronous fiat rail would need `notify_offchain_funds_pending` first.
- **`npm run serve` not run with a live provider.** It needs Sumsub credentials. It was started once with a placeholder sandbox token to check that it listens and that ledger ingestion creates its checkpoint; no KYB case went through it.
- **Database version.** Validation ran on a private PostgreSQL 15.12 cluster, not on the shared PostgreSQL 17 server on port 5432.

## Held

| Item | Unblocks with |
|---|---|
| Live Sumsub sandbox, the day-5 gate (`scripts/kyb-case.ts`), `scripts/capture-sumsub.ts` and a full `npm run serve` | The user creates a Sumsub sandbox account and puts the keys in `.env.local` |
| Design-partner demo | A named design-partner anchor |
| Recording of the demo | The user's go-ahead; `npm run testnet:sep31` can now be recorded |
| Upstream Anchor Platform issue for `organization.*` (drafted in `docs/provider-capability-notes.md`), and the two smaller 5.0.1 findings noted there | The user's approval to file them |
| Commit and publish | The user's approval. The changes for this version are uncommitted on top of the baseline commit. |

## Entry criteria for SOW 2

1. The day-5 gate passes against the Sumsub sandbox, and the decision latency is recorded. **Open.**
2. The intake path is decided and running end to end, with company fields reaching `PUT /customer`. **Open.**
3. The RevRecon evidence core is wired in as the `LedgerLookup`. **Done**, with the limits listed under "Ledger check".
4. One full SEP-31 flow runs on the design partner's platform or on the reference 5.0.1 deploy, and the recording is captured. **Flow done on the reference 5.0.1 deploy; recording open.**
5. The reason codes and gate actions in `README.md` are confirmed by the user. **Open.**
