-- Restricted login role for apps/relayer (plan 5.7, SOW D2.6). Documentation only: migrate() never runs it.
-- The relayer reads bridge_transfers and updates only the columns it owns. It cannot read users, wallets,
-- policies, grants, agent tokens, operations or events, and it cannot change amount, mint_recipient,
-- dest_domain, burn_tx or notified_at (the API writes those).
--
-- Run once as the owner of the schema, after migrations (psql substitutes the password variable):
--   psql "$DATABASE_URL" -v relayer_password='<long random password>' -f packages/db/sql/relayer-role.sql
-- then configure the relayer with RELAYER_DATABASE_URL=postgres://pera_relayer:<password>@<host>/<database>.
-- To rotate the password: alter role pera_relayer password '<new password>';
-- A role created before migration 0002 cannot record the mints it sends (mint_txs_sent); add the column:
--   grant update (mint_txs_sent) on bridge_transfers to pera_relayer;

create role pera_relayer login password :'relayer_password';
revoke all on all tables in schema public from pera_relayer;
grant usage on schema public to pera_relayer;
grant select on bridge_transfers to pera_relayer;
grant update (status, nonce, message, attestation, mint_tx, mint_txs_sent, attempts, last_error, updated_at)
  on bridge_transfers to pera_relayer;
