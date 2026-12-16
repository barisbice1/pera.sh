-- pera.sh schema, version 2 (plan 5.7): the receiveMessage hashes the relayer sent for a transfer.
-- The relayer appends a hash as soon as the mint is broadcast, before it waits for the receipt, so a
-- restarted relayer still knows a mint that is pending: it sends no second copy and does not give the
-- transfer up while that mint may land. Oldest first; the API does not read it.
-- Keep this file Postgres 16 compatible (production and CI); PGlite runs a newer Postgres.

-- Same format as mint_tx; a NULL element becomes '?' and fails the check.
alter table bridge_transfers
  add column mint_txs_sent text[] not null default '{}'
    check (array_to_string(mint_txs_sent, ',', '?') ~ '^(0x[0-9a-f]{64}(,0x[0-9a-f]{64})*)?$');
