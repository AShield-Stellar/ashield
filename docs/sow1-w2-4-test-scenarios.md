# AShield SOW 1, weeks 2–4: test scenarios

Scope: the business-server endpoints the Anchor Platform 5.0.1 calls (`GET/PUT/DELETE /customer`, `POST /event`), the KYB review queue, the SEP-31 payout gate (`HOLD / RELEASE / REVIEW / REJECT` applied through the Platform JSON-RPC), counterparty screening, and the decision dashboard. Week 1 is in `docs/sow1-w1-test-scenarios.md`.

Feature type: **payment**. Coverage check: `test_scenario_generator.py --input docs/sow1-w2-4-test-scenarios.json` on 2026-12-14, re-run after the ledger-check scenarios were added (WH4, WE11–WE13, WR13, WR14, WM3, WC8, WX14, WP3; 63 scenarios), found 0 failures, 0 warnings, 7 info items:
- **Cross-platform (info): not applicable.** The dashboard is server-rendered HTML with no script; the rest is a Node 24 server.
- **Happy path (4), edge (13), error (14), empty (3), concurrent (8) and security (14) above the rubric's suggested maximum (info): kept.** Payment flows need the extra amount, outage, idempotency and authorization cases.

Assumptions (no design partner, Sumsub held):
- Platform calls are tested at the HTTP level against a fake Platform JSON-RPC and event bodies built from the 5.0.1 DTOs (`docs/provider-capability-notes.md` §1). The same calls ran against the reference Anchor Platform 5.0.1 in `scripts/sep31-testnet.ts`, which is a script with its own checks, not part of `npm test`.
- The KYB provider in HTTP tests is a fake `KybProvider`; the Sumsub adapter itself is covered in week 1.
- The ledger check uses `@revrecon/evidence-core` 0.1.0, vendored. Tests that own a ledger scenario write transfers and checkpoints into its real tables with its own `writePage`; the other tests use a fake `ledger(txHash)`. Scenarios owned by "testnet run" are checked by `scripts/ledger-check-testnet.ts` on Stellar testnet. With no ledger configured the gate holds (`LEDGER_UNCONFIRMED`).
- All customers registered through AShield are treated as business customers (KYB). Natural-person KYC is out of SOW 1 scope.

Gate reason codes (new, to confirm with the user): `KYB_REJECTED`, `KYB_NEEDS_INFO`, `KYB_PENDING`, `KYB_UNAVAILABLE`, `PROVIDER_UNAVAILABLE`, `LEDGER_UNCONFIRMED`, `KYB_REVIEW`, `SANCTIONS_POSSIBLE_MATCH`. Any KYB rejection → `REJECT`; else any of the next five → `HOLD`; else either of the last two → `REVIEW`; else `RELEASE`.

| ID | Category | Pri | Scenario | Owner (test file) |
|---|---|---|---|---|
| WH1 | happy | P0 | Business onboarding via PUT /customer decided ACCEPTED under 60 s with audit snapshot | customers |
| WH2 | happy | P0 | Approved business, clear screening, confirmed ledger transfer -> RELEASE -> notify_offchain_funds_sent once | gate, payouts |
| WH3 | happy | P0 | Dashboard lists KYB and gate decisions with reason codes and per-decision audit snapshot | dashboard |
| WH4 | happy | P0 | Transfer ingested by the evidence core (its real tables) to destination_account for amount_expected -> CONFIRMED -> RELEASE | payouts |
| WE1 | edge | P0 | PUT without organization name/country -> NEEDS_INFO with missing fields, no case | customers |
| WE2 | edge | P1 | GET by account+memo for unknown customer -> NEEDS_INFO with fields, no id | customers |
| WE3 | edge | P0 | GET by unknown id -> 404 | customers |
| WE4 | edge | P1 | PUT by id merges fields and re-runs KYB | customers |
| WE5 | edge | P0 | Receiver NEEDS_INFO while pending_receiver -> HOLD + notify_customer_info_updated | gate, payouts |
| WE6 | edge | P0 | Receiver KYB REVIEW -> gate REVIEW, no RPC; reviewer approves case -> re-gate RELEASE | gate, payouts |
| WE7 | edge | P0 | Sender name possible SDN match -> REVIEW + explanation; reviewer releases | gate, payouts |
| WE8 | edge | P1 | Sender address on SDN digital-currency list -> REVIEW | gate, payouts |
| WE9 | edge | P1 | Receiver KYB REJECTED -> REJECT + notify_transaction_error | gate, payouts |
| WE10 | edge | P1 | Non-SEP-31 or non-gateable status events acknowledged without a gate decision | gate, payouts |
| WE11 | edge | P0 | Transfer short of amount_expected -> HOLD LEDGER_UNCONFIRMED; snapshot shows expected and received | payouts |
| WE12 | edge | P1 | Amount boundary: exactly amount_expected confirms, one stroop less holds, decimal amounts compared exactly, two transfers add up | payouts |
| WE13 | edge | P1 | Transfer in another asset, or a transaction with no usable amount_expected / destination_account -> HOLD | payouts |
| WR1 | error | P0 | GLEIF down at onboarding -> UNAVAILABLE, PROCESSING; gate HOLD; sweep decides after recovery | customers |
| WR2 | error | P0 | KYB provider down -> never ACCEPTED; gate HOLD | customers |
| WR3 | error | P0 | Sanctions list stale at gate time -> HOLD PROVIDER_UNAVAILABLE | gate, payouts |
| WR4 | error | P0 | No sanctions list loaded -> HOLD | gate, payouts |
| WR5 | error | P0 | Evidence core unavailable or not configured -> HOLD LEDGER_UNCONFIRMED | gate, payouts |
| WR6 | error | P0 | No closed-ledger transfer for the Stellar hash -> HOLD LEDGER_UNCONFIRMED | gate, payouts |
| WR7 | error | P0 | Pluggable analytics provider throws -> HOLD PROVIDER_UNAVAILABLE | gate, payouts |
| WR8 | error | P0 | Platform RPC 5xx/network on RELEASE -> decision recorded with action error; retried on re-gate | gate, payouts |
| WR9 | error | P1 | Platform JSON-RPC error result recorded, no crash | gate, payouts |
| WR10 | error | P0 | Event processing error -> 500, event not marked seen, redelivery processed | gate, payouts |
| WR11 | error | P1 | Malformed JSON body -> 400 | customers |
| WR12 | error | P1 | KYB run interrupted -> sweep re-runs stuck customer | customers |
| WR13 | error | P0 | Evidence core lagging (checkpoint missing or older than the allowed lag) -> HOLD LEDGER_UNCONFIRMED even when the transfer row exists | payouts |
| WR14 | error | P1 | Stellar RPC unreachable during ingestion -> ingestion fails, nothing is confirmed, payout holds | testnet run |
| WM1 | empty | P1 | Fresh DB dashboard renders empty states | dashboard |
| WM2 | empty | P1 | Empty review queue shows no-exceptions state | dashboard |
| WM3 | empty | P1 | Payout with no Stellar transaction attached, or an evidence core that has ingested nothing -> HOLD LEDGER_UNCONFIRMED | payouts |
| WC1 | concurrent | P0 | Same event delivered twice -> processed once, one RPC | gate, payouts |
| WC2 | concurrent | P0 | Two events for one tx concurrently -> one RELEASE RPC | gate, payouts |
| WC3 | concurrent | P0 | Older status event after newer -> payout state not regressed | gate, payouts |
| WC4 | concurrent | P0 | Racing PUT /customer for one customer -> one row; newest run start wins | customers |
| WC5 | concurrent | P1 | KYB flips to REVIEW after a failed RELEASE -> re-gate uses current state | gate, payouts |
| WC6 | concurrent | P1 | Two reviewers resolve the same REVIEW payout -> one applied, second 409 | gate, payouts |
| WC7 | concurrent | P1 | Re-gate job does not re-send an applied REJECT or an unchanged info request (found by the demo) | gate, payouts |
| WC8 | concurrent | P1 | Payout gated before its ledger is ingested holds; the re-gate job releases it once after ingestion | payouts |
| WA1 | a11y | P1 | Dashboard tables have caption and th scope; lang and per-view title | dashboard |
| WA2 | a11y | P1 | States and gate outcomes conveyed in text, not color only | dashboard |
| WA3 | a11y | P2 | Skip link to main; links reachable by keyboard in DOM order | dashboard |
| WA4 | a11y | P2 | No motion, no script; readable at 200% zoom | manual |
| WX1 | security | P0 | Missing/wrong X-Api-Key -> 401 (timing-safe compare) | customers |
| WX2 | security | P0 | Tenant B cannot read/update/delete tenant A customers or see A on the dashboard | customers, dashboard |
| WX3 | security | P0 | Event sent with tenant B key never touches tenant A payout or platform | gate, payouts |
| WX4 | security | P0 | Payout completed without RELEASE -> bypass flagged on dashboard | gate, payouts |
| WX5 | security | P0 | Reviewer cannot release a HOLD; resolutions record reviewer | gate, payouts |
| WX6 | security | P0 | Dashboard escapes HTML; CSP, frame-ancestors none, no-store | dashboard |
| WX7 | security | P0 | Dashboard requires Basic auth; 401 with WWW-Authenticate | dashboard |
| WX8 | security | P0 | Body over 1 MB -> 413; non-JSON -> 415 | customers |
| WX9 | security | P0 | Only KYB-relevant SEP-9 fields stored (bank and ID numbers dropped) | customers |
| WX10 | security | P0 | Secrets never in DB, logs, responses or evidence; evidence pack redacted | customers, demo |
| WX11 | security | P1 | Field validation at trust boundary: non-string, >512 chars, bad country -> 400 | customers |
| WX12 | security | P1 | RPC goes only to the tenant's platform URL with the tenant's platform key | gate, payouts |
| WX13 | security | P0 | Payout reviewer cannot release past an open KYB review | gate, payouts |
| WX14 | security | P0 | A real transfer that pays another account cannot release a payout | payouts, testnet run |
| WP1 | performance | P0 | KYB decision latency measured and under 60 s on supported cases | customers + demo |
| WP2 | performance | P1 | Gate decision latency measured against the full SDN list | gate, payouts |
| WP3 | performance | P1 | Gate latency with the real evidence-core lookup measured on testnet and under 2 s | testnet run |
