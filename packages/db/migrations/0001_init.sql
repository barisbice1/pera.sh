-- pera.sh schema, version 1 (plan 5.9).
-- No column holds key material: pera keeps no Stellar key (SOW D1.3) and stores agent tokens as SHA-256.
-- Timestamps come from the API clock with millisecond precision (timestamptz(3)), so keyset cursors built
-- from JavaScript Dates match stored values exactly. Amounts are integer stroops; numeric(39, 0) covers i128.
-- Child tables reference operations by (id, user_id), so a row can never point at another user's operation.
-- Keep this file Postgres 16 compatible (production and CI); PGlite runs a newer Postgres.

create table users (
  id            text primary key,
  privy_user_id text not null unique check (privy_user_id <> ''),
  created_at    timestamptz(3) not null default now()
);

-- One Stellar wallet per user; its key lives only in Privy (D1.2).
create table wallets (
  user_id         text primary key references users (id),
  address         text not null unique check (address ~ '^G[A-Z2-7]{55}$'),
  privy_wallet_id text not null unique check (privy_wallet_id <> ''),
  created_at      timestamptz(3) not null default now()
);

-- Versioned owner policy (plan 5.2); the highest version is in force.
create table policies (
  user_id    text not null references users (id),
  version    integer not null check (version >= 1),
  rules      jsonb not null check (jsonb_typeof(rules) = 'object'),
  created_at timestamptz(3) not null default now(),
  primary key (user_id, version)
);

-- EVM addresses the owner registered for bridging: a SEP-53 signature over a pera:-prefixed message (D2.5).
create table bridge_destinations (
  id           text primary key,
  user_id      text not null references users (id),
  evm_address  text not null check (evm_address ~ '^0x[0-9a-f]{40}$'),
  message      text not null check (message like 'pera:%'),
  signature    text check (signature <> ''),
  created_at   timestamptz(3) not null default now(),
  confirmed_at timestamptz(3),
  check ((signature is null) = (confirmed_at is null))
);
create index bridge_destinations_user on bridge_destinations (user_id, created_at desc);

-- Auto grants (plan 5.6): draft -> recorded -> active -> ended(reason).
create table grants (
  id             text primary key,
  user_id        text not null references users (id),
  rules          jsonb not null check (jsonb_typeof(rules) = 'object'),
  rules_hash     text not null check (rules_hash ~ '^[0-9a-f]{64}$'),
  signer_id      text not null check (signer_id <> ''),
  expires_at     timestamptz(3) not null,
  manage_data_tx text check (manage_data_tx ~ '^[0-9a-f]{64}$'),
  status         text not null default 'draft' check (status in ('draft', 'recorded', 'active', 'ended')),
  end_reason     text check (end_reason in ('expired', 'removed_by_owner', 'kill_switch', 'signer_missing',
                                            'record_removed', 'replaced', 'abandoned')),
  created_at     timestamptz(3) not null default now(),
  recorded_at    timestamptz(3),
  activated_at   timestamptz(3),
  ended_at       timestamptz(3),
  check ((status = 'ended') = (end_reason is not null)),
  check ((status = 'ended') = (ended_at is not null)),
  check (status not in ('recorded', 'active') or (manage_data_tx is not null and recorded_at is not null)),
  check (status <> 'active' or activated_at is not null)
);
-- The owner's account holds a single pera.grant value: at most one recorded-or-active grant per user,
-- which also means at most one active grant.
create unique index grants_one_live_per_user on grants (user_id) where status in ('recorded', 'active');
create index grants_user_created on grants (user_id, created_at desc);
create index grants_rules_hash on grants (rules_hash);
create index grants_open on grants (status) where status <> 'ended';

-- pat_ agent tokens (plan 5.8): only the SHA-256 of the token is stored.
create table agent_tokens (
  id           text primary key,
  user_id      text not null references users (id),
  name         text not null check (char_length(name) between 1 and 100),
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz(3) not null default now(),
  expires_at   timestamptz(3),
  last_used_at timestamptz(3),
  revoked_at   timestamptz(3),
  unique (id, user_id)
);
create index agent_tokens_user on agent_tokens (user_id, created_at desc);

-- Every tool call, deny included (plan 5.3 step 2).
create table operations (
  id                text primary key,
  user_id           text not null references users (id),
  token_id          text,
  client_request_id text check (char_length(client_request_id) between 1 and 200),
  tool              text not null check (tool in ('sign', 'write', 'swap', 'bridge', 'pay')),
  request           jsonb not null check (jsonb_typeof(request) = 'object'),
  reason            text not null check (char_length(reason) between 1 and 280),
  verdict           text check (verdict in ('ask', 'allow', 'deny')),
  rule              text,
  mode              text check (mode in ('ask', 'auto')),
  status            text not null default 'received'
                    check (status in ('received', 'pending_approval', 'running', 'submitted', 'succeeded',
                                      'failed', 'unknown', 'denied', 'rejected', 'expired')),
  effects           jsonb,
  result            jsonb,
  created_at        timestamptz(3) not null default now(),
  updated_at        timestamptz(3) not null default now(),
  unique (id, user_id),
  foreign key (token_id, user_id) references agent_tokens (id, user_id),
  check (client_request_id is null or token_id is not null)
);
create unique index operations_client_request on operations (token_id, client_request_id)
  where client_request_id is not null;
create index operations_user_created on operations (user_id, created_at desc, id desc);
-- Startup reconciliation and jobs look only at operations that have not finished.
create index operations_open on operations (updated_at)
  where status in ('received', 'pending_approval', 'running', 'submitted', 'unknown');

-- Owner approvals (plan 5.5); id is the random handle the assistant receives.
create table approvals (
  id                 text primary key,
  user_id            text not null references users (id),
  operation_id       text not null unique,
  status             text not null default 'pending'
                     check (status in ('pending', 'preparing', 'awaiting_signature', 'submitting', 'succeeded',
                                       'failed', 'unknown', 'denied', 'rejected', 'expired')),
  step               integer not null default 0 check (step >= 0),
  card               jsonb not null check (jsonb_typeof(card) = 'object'),
  signing            jsonb,
  signature_deadline timestamptz(3),
  expires_at         timestamptz(3) not null,
  decided_at         timestamptz(3),
  created_at         timestamptz(3) not null default now(),
  updated_at         timestamptz(3) not null default now(),
  foreign key (operation_id, user_id) references operations (id, user_id)
);
create index approvals_user_status on approvals (user_id, status);
create index approvals_user_created on approvals (user_id, created_at desc);
create index approvals_open on approvals (expires_at)
  where status in ('pending', 'preparing', 'awaiting_signature', 'submitting');

-- Transactions of an operation: Stellar testnet hashes, and Base Sepolia hashes for CCTP mints.
create table chain_txs (
  id           text primary key,
  user_id      text not null references users (id),
  operation_id text not null,
  network      text not null check (network in ('stellar:testnet', 'eip155:84532')),
  hash         text not null,
  kind         text not null check (char_length(kind) between 1 and 40),
  status       text not null check (status in ('pending', 'submitted', 'succeeded', 'failed', 'unknown')),
  created_at   timestamptz(3) not null default now(),
  updated_at   timestamptz(3) not null default now(),
  unique (network, hash),
  foreign key (operation_id, user_id) references operations (id, user_id),
  check ((network = 'stellar:testnet' and hash ~ '^[0-9a-f]{64}$')
      or (network = 'eip155:84532' and hash ~ '^0x[0-9a-f]{64}$'))
);
create index chain_txs_operation on chain_txs (operation_id);

-- Daily-cap ledger (plan 5.2): reserved -> settled | released | unknown. Rolling 24 h usage counts
-- reserved + settled + unknown; usage reads and inserts run under a per-user advisory lock.
create table spend_ledger (
  id             text primary key,
  user_id        text not null references users (id),
  operation_id   text not null,
  asset          text not null check (asset ~ '^C[A-Z2-7]{55}$'),
  amount_stroops numeric(39, 0) not null check (amount_stroops >= 0),
  state          text not null default 'reserved' check (state in ('reserved', 'settled', 'released', 'unknown')),
  valid_until    timestamptz(3),
  created_at     timestamptz(3) not null default now(),
  updated_at     timestamptz(3) not null default now(),
  foreign key (operation_id, user_id) references operations (id, user_id)
);
create index spend_ledger_user_created on spend_ledger (user_id, created_at);
create index spend_ledger_operation on spend_ledger (operation_id);
create index spend_ledger_unknown on spend_ledger (valid_until) where state = 'unknown';

-- CCTP V2 transfers (plan 5.4 bridge, 5.7). The relayer's role reads this table and updates only the
-- columns it owns (sql/relayer-role.sql); mint_recipient and dest_domain come from the decoded burn.
create table bridge_transfers (
  operation_id   text primary key,
  user_id        text not null references users (id),
  amount         numeric(39, 0) not null check (amount > 0),
  mint_recipient text check (mint_recipient ~ '^0x[0-9a-f]{64}$'),
  dest_domain    integer check (dest_domain >= 0),
  approve_tx     text not null check (approve_tx ~ '^[0-9a-f]{64}$'),
  burn_tx        text check (burn_tx ~ '^[0-9a-f]{64}$'),
  nonce          text,
  message        text,
  attestation    text,
  status         text not null default 'approved_only'
                 check (status in ('approved_only', 'burned', 'minted', 'failed')),
  mint_tx        text check (mint_tx ~ '^0x[0-9a-f]{64}$'),
  attempts       integer not null default 0 check (attempts >= 0),
  last_error     text,
  notified_at    timestamptz(3),
  created_at     timestamptz(3) not null default now(),
  updated_at     timestamptz(3) not null default now(),
  foreign key (operation_id, user_id) references operations (id, user_id),
  check (status = 'approved_only' or (burn_tx is not null and mint_recipient is not null and dest_domain is not null)),
  check (status <> 'minted' or mint_tx is not null)
);
create index bridge_transfers_burned on bridge_transfers (created_at) where status = 'burned';
create index bridge_transfers_to_notify on bridge_transfers (updated_at)
  where status in ('minted', 'failed') and notified_at is null;

-- Owner-facing events for the dashboard and SSE. Deny decisions are never written here (D1.11).
create table events (
  id      text primary key,
  user_id text not null references users (id),
  ts      timestamptz(3) not null default now(),
  type    text not null check (char_length(type) between 1 and 64),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object')
);
create index events_user_ts on events (user_id, ts desc);

-- Deployment-wide values created at runtime (plan 4, ported from the hackathon).
create table settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz(3) not null default now()
);
