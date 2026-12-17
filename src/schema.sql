CREATE TABLE IF NOT EXISTS kyb_cases (
  id                    bigserial PRIMARY KEY,
  tenant_id             text NOT NULL,
  customer_id           text NOT NULL,
  legal_name            text NOT NULL,
  country               text NOT NULL CHECK (country ~ '^[A-Z]{3}$'),
  registration_number   text,
  lei                   text CHECK (lei ~ '^[A-Z0-9]{18}[0-9]{2}$'),
  provider_applicant_id text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, customer_id)
);
CREATE TABLE IF NOT EXISTS evidence (
  id                 bigserial PRIMARY KEY,
  case_id            bigint NOT NULL REFERENCES kyb_cases(id),
  source             text NOT NULL CHECK (source IN ('gleif','ofac_sdn','sumsub')),
  kind               text NOT NULL CHECK (kind IN ('registry','parent','sanctions','provider_review','ownership')),
  status             text NOT NULL,
  provider_ref       text,
  provider_timestamp timestamptz,
  observed_at        timestamptz NOT NULL DEFAULT now(),
  explanation        jsonb NOT NULL DEFAULT '[]',
  error              text,
  raw                jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS evidence_once ON evidence (case_id, source, kind, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS decisions (
  id             bigserial PRIMARY KEY,
  case_id        bigint NOT NULL REFERENCES kyb_cases(id),
  state          text NOT NULL CHECK (state IN ('APPROVED','REVIEW','REJECTED','UNAVAILABLE')),
  reasons        text[] NOT NULL,
  policy_version text NOT NULL,
  evidence_ids   bigint[] NOT NULL,
  snapshot       jsonb NOT NULL,
  latency_ms     integer NOT NULL,
  decided_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sanctions_lists (
  version      text PRIMARY KEY,
  source       text NOT NULL,
  publish_date date NOT NULL,
  record_count integer NOT NULL,
  sha256       text NOT NULL,
  checked_at   timestamptz NOT NULL,
  entries      jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS customers (
  id               text PRIMARY KEY,
  tenant_id        text NOT NULL,
  account          text,
  memo             text,
  memo_type        text,
  type             text NOT NULL DEFAULT '',
  fields           jsonb NOT NULL DEFAULT '{}',
  status           text NOT NULL CHECK (status IN ('ACCEPTED','PROCESSING','NEEDS_INFO','REJECTED')),
  message          text,
  decision_id      bigint REFERENCES decisions(id),
  run_requested_at timestamptz,
  outcome_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS customers_account ON customers (tenant_id, account, (coalesce(memo, '')), type) WHERE account IS NOT NULL;
CREATE TABLE IF NOT EXISTS events (
  tenant_id   text NOT NULL,
  id          text NOT NULL,
  type        text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS payouts (
  tenant_id           text NOT NULL,
  transaction_id      text NOT NULL,
  status              text NOT NULL,
  sender_id           text,
  receiver_id         text,
  platform_updated_at timestamptz,
  transaction         jsonb NOT NULL,
  bypass_detected_at  timestamptz,
  PRIMARY KEY (tenant_id, transaction_id)
);
CREATE TABLE IF NOT EXISTS gate_decisions (
  id             bigserial PRIMARY KEY,
  tenant_id      text NOT NULL,
  transaction_id text NOT NULL,
  gate           text NOT NULL CHECK (gate IN ('HOLD','RELEASE','REVIEW','REJECT')),
  reasons        text[] NOT NULL,
  policy_version text NOT NULL,
  snapshot       jsonb NOT NULL,
  actions        text[] NOT NULL,
  action_error   text,
  latency_ms     integer NOT NULL,
  decided_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, transaction_id) REFERENCES payouts (tenant_id, transaction_id)
);
