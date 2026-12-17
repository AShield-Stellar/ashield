# SEP-31 on the reference Anchor Platform 5.0.1, Stellar testnet

Generated 2026-12-14T11:17:36.823Z by `scripts/sep31-testnet.ts`. Full data: `sep31-testnet-run.json`.

## Setup

- Platform: `stellar/anchor-platform:5.0.1` in Docker on localhost, with `postgres:15.2-alpine` and `confluentinc/cp-kafka:7.4.3`.
- AShield: SEP-12 callbacks, events and the payout gate, with the RevRecon evidence core as the ledger check.
- KYB provider: recorded provider double, not a live provider: no Sumsub sandbox account exists, so every review answers GREEN with one resolved owner.
- AShield is not a whole business server. Two things 5.0.1 needs for SEP-31 are done by this script, standing in for the anchor: GET /rate on the callback URL (answered price 1, no fee) and the request_onchain_funds RPC after transaction_created.
- Company data: out-of-band: 5.0.1 drops SEP-9 organization.* on SEP-12 PUT /customer, so each business was registered through the platform (id, account, memo, type) and its organization.* fields were then sent to AShield PUT /customer directly.

## Payouts

### approved businesses, clean screening, transfer confirmed on testnet

- Platform transaction: `fa8f5c95-1d2f-4494-8643-24934eb0e19d`
- Payment: 1 USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5, [64daf4f455cd17eeb8665bb4f4493fe986b887cfc1b1830ea7718acf47875926](https://stellar.expert/explorer/testnet/tx/64daf4f455cd17eeb8665bb4f4493fe986b887cfc1b1830ea7718acf47875926)
- Platform statuses: pending_receiver → pending_sender → pending_receiver → completed
- Gate decisions: HOLD (LEDGER_UNCONFIRMED) → RELEASE via notify_offchain_funds_sent

### receiver under KYB review for an SDN name match

- Platform transaction: `3292c4f5-195d-4973-960f-e473ae419ec3`
- Payment: 1 USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5, [1e827b18f4280d328d64078cba02a7803f016b36ade4a2acb4c7cac41a1e3924](https://stellar.expert/explorer/testnet/tx/1e827b18f4280d328d64078cba02a7803f016b36ade4a2acb4c7cac41a1e3924)
- Platform statuses: pending_receiver → pending_sender → pending_receiver → error
- Gate decisions: HOLD (LEDGER_UNCONFIRMED, KYB_REVIEW, SANCTIONS_POSSIBLE_MATCH) → REVIEW (KYB_REVIEW, SANCTIONS_POSSIBLE_MATCH) → REJECT (KYB_REJECTED, SANCTIONS_POSSIBLE_MATCH) via notify_transaction_error

## Checks

- PASS: SEP-10 token issued by the platform for the sending account
- PASS: 5.0.1 drops organization.* on SEP-12 PUT: every business was NEEDS_INFO at AShield until the out-of-band intake
- PASS: sending and clean receiving business ACCEPTED through the platform SEP-12
- PASS: SDN-listed business in review (SEP-12 PROCESSING) with SANCTIONS_POSSIBLE_MATCH
- PASS: release path: pending_receiver, pending_sender, pending_receiver, completed
- PASS: release path: gate HOLD (no transfer yet) then RELEASE with a confirmed transfer, applied by notify_offchain_funds_sent
- PASS: release path: the confirmed transfer is the real payment
- PASS: release path: not flagged as a gate bypass
- PASS: the evidence core ingested exactly the two payments
- PASS: stopped path: never completed, ends in error
- PASS: stopped path: gate HOLD, REVIEW, then REJECT applied by notify_transaction_error
- PASS: no release carries a reason
