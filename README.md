# AShield

AShield is an open-source compliance module for Stellar Anchor Platform business servers. It decides SEP-12 KYB for business customers and gates every SEP-31 payout before it completes. Licensed under Apache-2.0.

- **KYB callback (SEP-12):** each business is decided `APPROVED`, `REVIEW`, `REJECTED` or `UNAVAILABLE`, with reason codes. The decision draws on:
  - GLEIF registry and LEI data;
  - a KYB provider (Sumsub) for ownership and its review;
  - name screening against a versioned OFAC SDN list.

  Every decision stores its evidence, the provider timestamps, any match explanations and an audit snapshot.
- **Payout gate (SEP-31):** each payout gets `HOLD`, `RELEASE`, `REVIEW` or `REJECT`, applied through the Platform JSON-RPC API. A payout is released only when its on-chain transfer is confirmed in a closed ledger by the RevRecon evidence core. A stale or unavailable provider or ledger source gives `HOLD` or `REVIEW`, never `RELEASE`.
- **Dashboard:** a read-only page per tenant. It shows reason codes, the review queue, gate-bypass alerts and the audit snapshot of every decision.

## Requirements

- Node 24.13 or later, which runs the TypeScript directly with no build step.
- PostgreSQL 15 or later.
- Network access to `api.gleif.org` and `sanctionslistservice.ofac.treas.gov`. Both are public and need no key.
- A Stellar RPC endpoint for the ledger check. The vendored evidence core (`vendor/revrecon-evidence-core-0.1.0.tgz`, installed by `npm install`) reads testnet only in version 0.1.0.
- Docker, only for `npm run testnet:sep31`.

## Setup

```sh
npm install
createdb ashield_dev
cp .env.example .env.local      # set DATABASE_URL; never commit .env.local
npm test && npm run typecheck && npm run lint
```

Tests create and drop their own schema in `DATABASE_URL`. Two live tests are skipped unless `LIVE=1` is set: `test/gleif.live.test.ts` and `test/sanctions.live.test.ts`. The sanctions test downloads the full SDN list, about 30 MB in about 60 s.

## Run the day-5 gate (one real KYB case)

```sh
node --env-file-if-exists=.env.local scripts/kyb-case.ts cases/day5-company.json
```

This runs one company through the GLEIF API, the OFAC SDN list and the Sumsub sandbox. It writes `docs/evidence/day5-kyb-case.json` and exits 0 only if it reached a decision with timestamped evidence.

It needs a Sumsub sandbox account. Set these in `.env.local`:
- `SUMSUB_APP_TOKEN` (must start `sbx:`);
- `SUMSUB_SECRET_KEY`;
- `SUMSUB_LEVEL`, set to a KYB level.

Production tokens are refused unless `SUMSUB_ALLOW_PRODUCTION=1`. Without credentials the script stops before it writes anything.

## Run the end-to-end demo

```sh
npm run demo
```

The demo runs on one machine, with no Anchor Platform and no Sumsub. It uses:
- live GLEIF data;
- the live OFAC SDN list, cached in the database for 24 h;
- a **stub** KYB provider, clearly labelled as one;
- a mock Platform API that records the JSON-RPC calls;
- a stub ledger standing in for the RevRecon evidence core. The two testnet runs below use the real one.

It walks through this sequence:
1. SEP-12 onboarding and the KYB decision.
2. A SEP-31 event.
3. Screening, the gate decision, and the platform call that applies it.

It then runs these drills:
- a KYB provider outage;
- a stale sanctions list;
- an evidence-core outage;
- a platform outage at release;
- a gate bypass.

It writes `docs/evidence/demo-run.json`, `demo-dashboard.html` and `demo-gate-decision.html`, and exits 0 only if every check passes. Its data goes in the `ashield_demo` schema.

## Run the ledger check on testnet

```sh
npm run testnet:ledger
```

This proves the gate's ledger check with real Stellar testnet transactions. It refuses any network but testnet. It creates throwaway accounts through Friendbot (their keys go in `.env.local`), buys testnet USDC, and sends five payments. The evidence core ingests them from the testnet RPC, and the gate decides one payout per payment:

| Payment | Gate |
|---|---|
| 1 USDC to the anchor account | `RELEASE` |
| 0.5 USDC for a payout that expects 1 USDC | `HOLD` |
| 1 USDC to another account | `HOLD` |
| A transaction with no USDC transfer | `HOLD` |
| 1 USDC gated before it is ingested, with the RPC unreachable | `HOLD`, then `RELEASE` after ingestion |

The Anchor Platform is a call recorder here, and the KYB provider is a recorded provider double. It writes `docs/evidence/ledger-check-testnet.json`, with a stellar.expert link per transaction, and exits 0 only if every check passes. Its data goes in the `ashield_testnet` schema.

## Run a SEP-31 flow on the reference Anchor Platform

```sh
npm run testnet:sep31
```

This starts the reference Anchor Platform 5.0.1 in Docker (`docker/compose.yaml`) with AShield as its callback server, and sends two real USDC payments on Stellar testnet through it:
1. SEP-10 login, SEP-12 customers and `POST /sep31/transactions` on the platform.
2. A USDC payment to the platform's distribution account, which the platform's observer matches by memo.
3. The platform event reaches AShield, which gates the payout and applies the decision through the Platform API.

One payout is released and completes. The other has a receiver in KYB review for an SDN name match; a reviewer rejects it and the platform transaction ends in `error`.

It pulls three images, about 3.1 GB in total: `stellar/anchor-platform:5.0.1`, `postgres:15.2-alpine` and `confluentinc/cp-kafka:7.4.3`. Only ports 8080 and 8085 are published, on `127.0.0.1`. The script uses port 8081 for AShield. Secrets are generated into `.env.local` and passed to the containers in the environment.

The run has three stand-ins, each labelled in the evidence:
- The KYB provider is a recorded provider double, because there is no Sumsub sandbox account.
- The script answers `GET /rate` and calls `request_onchain_funds`, as the anchor's own business server would. AShield does neither.
- Company data is sent to AShield directly, because 5.0.1 drops `organization.*` (see below).

It writes `docs/evidence/sep31-testnet-run.json` and `sep31-testnet-run.md`, and exits 0 only if every check passes. Its data goes in the `ashield_sep31` schema. The containers and their volumes are removed at the end; pass `--keep` to leave them running. If a run fails part-way, remove them with:

```sh
docker compose -f docker/compose.yaml down -v
```

## Run the business server

```sh
npm run serve
```

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `ASHIELD_TENANTS` | JSON array of `{"id", "callbackApiKey", "platformUrl", "platformApiKey"}`, one entry per Anchor Platform. `callbackApiKey` must be 16 or more characters. |
| `SUMSUB_APP_TOKEN`, `SUMSUB_SECRET_KEY`, `SUMSUB_LEVEL`, `SUMSUB_ALLOW_PRODUCTION` | KYB provider. The server will not start without them. |
| `STELLAR_RPC_URL` | Stellar RPC endpoint the evidence core reads closed ledgers from. |
| `ASHIELD_LEDGER_WATCH` | JSON `{"contractIds": [...], "addresses": [...]}`: the Stellar Asset Contract id of each accepted asset, and each account that receives payments. At most five of each. Set it together with `STELLAR_RPC_URL`. |
| `PORT`, `HOST` | Listen address. The default is `127.0.0.1:8081`. |

Every 60 s, a background job does four things:
- ingests newly closed ledgers into the evidence core's tables, which live in the same database;
- refreshes the SDN list when it is more than 12 h old (the gate holds once it passes 24 h);
- re-runs KYB cases that were interrupted or hit an unavailable provider;
- re-gates open payouts, which also retries failed platform calls.

The ledger check releases a payout only when the transfers in its Stellar transactions pay at least `amount_expected` of the expected asset to the payout's `destination_account`. It has these limits:
- Without `STELLAR_RPC_URL` and `ASHIELD_LEDGER_WATCH`, every payout holds with `LEDGER_UNCONFIRMED`.
- Ingestion starts at the ledger that is current when the server first runs. Earlier payments are never seen.
- When the last successful ingestion is more than 5 minutes old, every payout holds until ingestion catches up.
- The memo is not compared. The platform's observer matches the payment to the transaction by memo before AShield sees it.

### Anchor Platform 5.0.1 settings

| Setting | Value |
|---|---|
These settings were run against the reference platform; `docker/compose.yaml` has them as environment variables.

| Setting | Value |
|---|---|
| `callback_api.base_url` | The address that serves the callbacks, e.g. `http://host.docker.internal:8081` |
| `callback_api.auth.type` | `api_key`, with `SECRET_CALLBACK_API_AUTH_SECRET` set to the tenant's `callbackApiKey`. It is sent as `X-Api-Key`. JWT callback auth is not supported yet. |
| `platform_api.auth.type` | `api_key`, with `SECRET_PLATFORM_API_AUTH_SECRET` set to the tenant's `platformApiKey`. |
| `events.enabled`, `event_processor.callback_api_request.enabled` | `true`. Events need a configured `events.queue` (Kafka, SQS or MSK). |
| The asset's `sep31.sep12.sender` and `sep31.sep12.receiver` | Set both, so that the platform checks each customer through `GET /customer`. |
| The tenant's `platformUrl` | The Platform API root, e.g. `http://platform:8085/` |

AShield is not a whole business server. On 5.0.1 the anchor's own server still has to do two things for SEP-31, and the callback URL has to route to it:
- answer `GET /rate`, which the platform calls on every `POST /sep31/transactions` that has no quote;
- call `request_onchain_funds` after `transaction_created`, with `destination_account`, `memo` and `memo_type`. The default `sep31.deposit_info_generator_type` (`none`) expects them; `self` returned a memo but no account in our run.

As shipped, 5.0.1 drops SEP-9 `organization.*` fields on `PUT /customer`. See `docs/provider-capability-notes.md`. How company data reaches AShield is still an open decision. All intake goes through one function, `intakeCompany` in `src/customers.ts`.

## Endpoints

These routes are called by the Anchor Platform and take `X-Api-Key`:

| Route | Purpose |
|---|---|
| `GET /customer`, `PUT /customer`, `DELETE /customer/:id` | SEP-12 business-server callbacks. `PUT` answers at once, and the KYB decision follows asynchronously. |
| `POST /event` | Platform events. Duplicates are dropped by event id. SEP-31 `pending_receiver` and `pending_customer_info_update` payouts are gated. |

These are review routes for people, and also take `X-Api-Key`:

| Route | Purpose |
|---|---|
| `POST /reviews/kyb/:customerId` | Body `{"state": "APPROVED" \| "REJECTED", "reviewer", "note"}`. Resolves a KYB case in `REVIEW`. |
| `POST /reviews/payout/:transactionId` | Body `{"gate": "RELEASE" \| "REJECT", "reviewer", "note"}`. Resolves a payout in `REVIEW`. An open KYB review must be resolved first. |

The dashboard uses HTTP Basic auth, with the tenant's `callbackApiKey` as the password:

| Route | Purpose |
|---|---|
| `GET /dashboard`, `/dashboard/kyb/:id`, `/dashboard/gate/:id` | The overview and the per-decision pages. |

## Reason codes

KYB reason codes:

| Code | Effect |
|---|---|
| `PROVIDER_UNAVAILABLE` | `UNAVAILABLE` (also when the list is over 24 h old) |
| `PROVIDER_REJECTED` | `REJECTED` |
| `SANCTIONS_POSSIBLE_MATCH`, `REGISTRY_NOT_FOUND`, `REGISTRY_INACTIVE`, `UBO_UNRESOLVED` | `REVIEW` |

Payout gate reason codes:

| Code | Effect |
|---|---|
| `KYB_REJECTED` | `REJECT` |
| `KYB_NEEDS_INFO`, `KYB_PENDING`, `KYB_UNAVAILABLE`, `PROVIDER_UNAVAILABLE`, `LEDGER_UNCONFIRMED` | `HOLD` |
| `KYB_REVIEW`, `SANCTIONS_POSSIBLE_MATCH` | `REVIEW` |

`REJECT` takes precedence over `HOLD`, `HOLD` over `REVIEW`, and `REVIEW` over `RELEASE`.

`LEDGER_UNCONFIRMED` covers every ledger status except `CONFIRMED`. The audit snapshot records which one:

| Ledger status | Meaning |
|---|---|
| `NOT_FOUND` | The payout has no Stellar transaction yet, or one of its transactions has no ingested transfer. |
| `MISMATCH` | The transfers pay too little, another asset or another account, or the payout has no usable `amount_expected` or `destination_account`. |
| `UNAVAILABLE` | No ledger source is configured, the lookup failed, or ingestion is more than 5 minutes behind. |

The gate applies its decision through these Platform calls:

| Gate | Platform call |
|---|---|
| `RELEASE` | `notify_offchain_funds_sent` |
| `REJECT` | `notify_transaction_error` |
| Missing KYB data | `notify_customer_info_updated` |
| `HOLD` (other reasons), `REVIEW` | None. Version 5.0.1 has no on-hold call for SEP-31. |

## License

Apache-2.0. See `LICENSE`.
