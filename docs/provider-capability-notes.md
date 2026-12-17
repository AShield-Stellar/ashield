# Provider capability notes (SOW 1, week 1)

Status on 2026-12-14. Paths are in `stellar/anchor-platform` at tag `5.0.1` unless noted. Findings marked "run" were also seen on the reference image `stellar/anchor-platform:5.0.1` in `docs/evidence/sep31-testnet-run.json`.

## 1. Anchor Platform 5.0.1

| Finding | Source |
|---|---|
| Latest release is 5.0.1 (2026-11-23); the approach doc's 4.9.0 is stale. | `scripts/day1-checks.mjs` |
| SEP-12 `PUT /customer` drops every SEP-9 `organization.*` field. Both the SEP-12 DTO and the business-server callback DTO are fixed field lists with no `organization.*`; the callback body is `gson.toJson(PutCustomerRequest)`. | `api-schema/src/main/java/org/stellar/anchor/api/sep/sep12/Sep12PutCustomerRequest.java`, `api-schema/src/main/java/org/stellar/anchor/api/callback/PutCustomerRequest.java`, `platform/src/main/java/org/stellar/anchor/platform/callback/RestCustomerIntegration.java` |
| `notify_transaction_on_hold` does not accept SEP-31. | `platform/src/main/java/org/stellar/anchor/platform/rpc/NotifyTransactionOnHoldHandler.java` |
| SEP-31 RPCs the gate uses: `notify_offchain_funds_sent` (`pending_receiver`/`pending_external` → `completed`); `notify_transaction_error` (any non-final → `error`); `notify_customer_info_updated` with `customer_id`/`customer_type` (from `pending_receiver`/`pending_customer_info_update`; the platform re-reads our `GET /customer`: `NEEDS_INFO` → `pending_customer_info_update`, `ACCEPTED`/`PROCESSING` → `pending_receiver`, `REJECTED` → `error`). There is no `request_customer_info_update` in 5.0.1. | `platform/src/main/java/org/stellar/anchor/platform/rpc/NotifyOffchainFundsSentHandler.java`, `NotifyTransactionErrorHandler.java`, `NotifyCustomerInfoUpdatedHandler.java` |
| Events reach the business server as `POST {callback_api.base_url}/event` with `{id, timestamp, type, payload: {transaction \| quote \| customer}}`; `type` is the lower-cased enum (`transaction_created`, `transaction_status_changed`, `quote_created`, `customer_updated`). Delivery needs `event_processor.callback_api_request.enabled` and a `kafka \| sqs \| msk` queue; a failed delivery is retried, so the business server must dedupe by event `id`. | `core/src/main/java/org/stellar/anchor/apiclient/CallbackApiClient.java`, `api-schema/src/main/java/org/stellar/anchor/api/callback/SendEventRequest.java`, `SendEventRequestPayload.java`, `platform/src/main/java/org/stellar/anchor/platform/event/CallbackApiEventHandler.java`, `platform/src/main/resources/config/anchor-config-default-values.yaml` |
| Callback auth is `none`, `api_key` (header `X-Api-Key`) or `jwt` (`Authorization: Bearer`, 30 s expiry), one shared secret per platform. | `anchor-config-default-values.yaml`, `core/src/main/java/org/stellar/anchor/auth/AuthHelper.java` |
| SEP-31 `POST /transactions` checks `sender_id`/`receiver_id` through our `GET /customer`: `NEEDS_INFO` → `customer_info_needed`, `REJECTED` → refused, `PROCESSING`/`ACCEPTED` → the transaction is created. A business still in `REVIEW`/`UNAVAILABLE` (SEP-12 `PROCESSING`) can therefore be paid to, and the payout gate is the enforcement point. | `core/src/main/java/org/stellar/anchor/sep31/Sep31Service.java` (`verifyCustomerOwnershipAndKyc`, `enforceKycStatus`) |

### Seen when running 5.0.1 (2026-12-14, `scripts/sep31-testnet.ts`)

| Finding | Source |
|---|---|
| The `organization.*` drop is confirmed live. SEP-12 `PUT /customer` with organization fields returned 202, and the callback body AShield received had none of them. | run (`customers[].viaPlatformSep12`) |
| Every SEP-31 `POST /transactions` without a quote calls `GET {callback_api.base_url}/rate?type=indicative…` on the business server. AShield has no `/rate`, so the anchor's own server must answer it. | run (`callbacksReceived`, `rateRequestsAnsweredByStandIn`); `core/src/main/java/org/stellar/anchor/sep31/Sep31Service.java` |
| A new SEP-31 transaction starts in `pending_receiver` and emits `transaction_created`. The business server must call `request_onchain_funds` to move it to `pending_sender`. When the observer sees the payment it returns to `pending_receiver` with `stellar_transactions` filled, which is the event AShield gates. | run (`payouts[].platformStatuses`); `platform/src/main/java/org/stellar/anchor/platform/rpc/RequestOnchainFundsHandler.java` |
| With the default `sep31.deposit_info_generator_type: none`, `request_onchain_funds` must carry `destination_account`, `memo` and `memo_type`. With `self`, the SEP-31 response had a memo but no `stellar_account_id`, and the transaction could not be paid. | run with `none`; an earlier attempt with `self` |
| The payment memo (type `id`) is the same in the platform transaction, on chain and in the evidence core, and the platform reports `destination_account` as the distribution account. | run (`ingestedTransfers`, `payouts[].platformTransaction`) |
| `get_transactions` without `order_by` answered JSON-RPC error -32603. `GET /health` on the Platform API port is a safer readiness probe. | an earlier attempt |
| Secret variable names that worked: `SECRET_CALLBACK_API_AUTH_SECRET`, `SECRET_PLATFORM_API_AUTH_SECRET`, `SECRET_SEP10_SIGNING_SEED`, `SECRET_SEP10_JWT_SECRET`, `SECRET_DATA_USERNAME`, `SECRET_DATA_PASSWORD`. | run; `docker/compose.yaml` |
| The asset needs `sep31.sep12.sender` and `sep31.sep12.receiver` for the platform to check customers through `GET /customer`. | run; `docker/compose.yaml` |

The `self` generator behaviour and the `get_transactions` error may be worth reporting upstream. Neither has been filed.

### Draft upstream issue (not filed; filing is outward-facing and needs the user's yes)

**Title:** SEP-12 `PUT /customer` drops SEP-9 `organization.*` fields before the business-server callback

**Repro:** `Sep12PutCustomerRequest` and the callback `PutCustomerRequest` declare a fixed set of SEP-9 natural-person and bank fields. A wallet or sending anchor that sends `organization.name`, `organization.registration_number`, `organization.address_country_code`, … gets 200 from the platform, but `RestCustomerIntegration.putCustomer` serializes only the declared fields, so the business server never sees them. KYB for business customers cannot be done through the platform's SEP-12 as shipped.

**Proposal:** add the SEP-9 organization fields (`organization.name`, `organization.VAT_number`, `organization.registration_number`, `organization.registration_date`, `organization.registered_address`, `organization.number_of_shareholders`, `organization.shareholder_name`, `organization.address_country_code`, `organization.state_or_province`, `organization.city`, `organization.postal_code`, `organization.director_name`, `organization.website`, `organization.email`, `organization.phone`, and the two photo fields) to both DTOs with `@SerializedName("organization.…")`, and pass them through unchanged.

## 2. GLEIF

- `GET https://api.gleif.org/api/v1/lei-records/{lei}`, no key. Used: `entity.legalName.name`, `entity.status`, `entity.jurisdiction`, `entity.registeredAt.id`, `entity.registeredAs`. `meta.goldenCopy.publishDate` is the provider timestamp.
- Level 2: `…/direct-parent` (200 = parent record), else `…/direct-parent-reporting-exception` (e.g. `NO_KNOWN_PERSON`). Stored for reviewers; it never resolves UBO, because GLEIF parents are consolidating entities, not natural-person owners.
- Name search `lei-records?filter[entity.legalName]=…&page[size]=10` resolves only when exactly one record has the same normalized name.
- LEIs are checked with ISO 17442 mod 97 before any URL is built. Live test passed 2026-12-14 (`LIVE=1 node --test test/gleif.live.test.ts`).

## 3. OFAC SDN

- `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML` redirects to S3. 2026-12-14: published 12/10/2026, 19,635 entries, 29.7 MB, download ~60 s, parse 121 ms, heap 55 MB.
- Version = `Publish_Date` + first 16 hex of the file's sha256. A file whose `Record_Count` doesn't match its entries is rejected and the previous version kept. Staleness is measured from our last successful check (`checked_at`), never from `Publish_Date`.
- **0 Stellar addresses** (12/02/2026 list, day-1 check). Screening is by name/entity; on-chain address screening against this list finds nothing for Stellar.

## 4. Sumsub (HELD: no sandbox account)

Built from docs.sumsub.com (read 2026-12-14); **no live call has been made**. Fixtures `test/fixtures/sumsub-docs-*.json` are constructed from the documented shapes, not captured.

- Auth: `X-App-Token`, `X-App-Access-Ts` (seconds), `X-App-Access-Sig` = hex HMAC-SHA256 over `ts + METHOD + path?query + body`. Tokens not starting with `sbx:` are refused unless `SUMSUB_ALLOW_PRODUCTION=1` (prefix to confirm on the first sandbox token).
- Endpoints: `POST /resources/applicants?levelName=basic-kyb-level` with `{externalUserId, type: "company", fixedInfo: {companyInfo: {companyName, registrationNumber, country}}}` (country alpha-3); `GET /resources/applicants/{id}/one`; `GET /resources/applicants/{id}/status`; sandbox only `POST /resources/applicants/{id}/status/testCompleted` with `{reviewAnswer, rejectLabels, reviewRejectType}` (labels required for `RED`).
- Dates: `YYYY-MM-DD HH:mm:ss+0000` (UTC).
- UBOs: `info.companyInfo.beneficiaries[]`, marked `type: "ubo"` (KYB 1.0) or `types: ["ubo", …]` (KYB 2.0). Both are counted.
- `reviewStatus` other than `completed` (`init`, `pending`, `prechecked`, `queued`, `onHold`, `awaitingService`, `awaitingUser`) is treated as pending: SEP-12 `PROCESSING`, payout gate `HOLD`. Sumsub surfaces its own AML/PEP hits as `onHold` or as `RED` with labels; the labels are stored as the match explanation.
- What the sandbox does not do: real registry, AML and PEP checks are paid production features; the sandbox review answer is simulated.
- To unblock: the user creates a Sumsub account, switches to Sandbox, generates an app token and secret, confirms a company level `basic-kyb-level`, and puts `SUMSUB_APP_TOKEN`, `SUMSUB_SECRET_KEY`, `SUMSUB_LEVEL` in `.env.local`. Then `node --env-file-if-exists=.env.local scripts/capture-sumsub.ts` and `scripts/kyb-case.ts cases/day5-company.json`.

## 5. Design-partner intake checklist

**No design partner yet — the SEP-31 run used the reference Anchor Platform 5.0.1 (SOW fallback, `npm run testnet:sep31`).** This is the week-1 blocker. Questions for the partner:

1. Anchor Platform version, and whether they run a fork.
2. SEP-31 receive flow and the SEP-12 customer types they use for business senders and receivers.
3. Callback auth: `none | api_key | jwt`.
4. Event queue: `kafka | sqs | msk`.
5. How they collect company data today, given the `organization.*` gap.
6. Whether they verify business bank accounts by hand, and how long it takes (feeds SOW 2/3).

## 6. Decisions

| # | Decision | Status |
|---|---|---|
| D1 | KYB provider = Sumsub sandbox, `basic-kyb-level` | Defaulted; awaiting user confirmation and sandbox credentials |
| D2 | Reason codes: the SOW's four plus `PROVIDER_REJECTED`, `REGISTRY_INACTIVE`; gate codes `KYB_REJECTED`, `KYB_NEEDS_INFO`, `KYB_PENDING`, `KYB_UNAVAILABLE`, `PROVIDER_UNAVAILABLE`, `LEDGER_UNCONFIRMED`, `KYB_REVIEW`, `SANCTIONS_POSSIBLE_MATCH` | Implemented; awaiting user confirmation |
| D3 | Company-data intake path | **Open — user to decide.** Code keeps intake behind one function (`intakeCompany`) so either the upstream PR or a provider-hosted fallback fits |
| D4 | SEP-31 gate mechanics | Confirmed against 5.0.1 source and on the running reference image (section 1) |
| D5 | Counterparty screening by name; address source pluggable | Implemented: names vs SDN, ledger `from` addresses vs SDN digital-currency addresses, optional paid `AddressScreen`; RevRecon evidence core 0.1.0 wired in as the `LedgerLookup` (vendored tarball). A payout is released only on a transfer to its `destination_account` for at least `amount_expected`, in a closed ledger; the memo is not compared yet |
