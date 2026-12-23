-- Migration 198: Record what a consent link was asked for.
--
-- A scheduled job whose sign-in to a service has expired is paused until its
-- owner signs in again. This table already says which service a link is for
-- (token_kind), when it was asked for (created_at) and when it was used
-- (consumed_at), which is all that agent-cron needs, except in two cases:
--
--   - 'credential_entry' covers every saved key, and the key's name travelled
--     only in the signed link;
--   - a Google link can restore lost access or only add one permission, and a
--     job must stop for the first but not for the second.
--
-- Nullable and additive. Older rows, and a web app from before this column,
-- leave it NULL. It holds a key's NAME, never its value.
--
-- Rollback:
-- DROP INDEX IF EXISTS idx_agent_workspace_nonces_owner;
-- ALTER TABLE psd_agent_workspace_consent_nonces DROP COLUMN IF EXISTS request_detail;

ALTER TABLE psd_agent_workspace_consent_nonces
    ADD COLUMN IF NOT EXISTS request_detail VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_agent_workspace_nonces_owner
    ON psd_agent_workspace_consent_nonces (owner_email, created_at);

UPDATE migration_log SET status = 'completed'
WHERE description = '198-agent-consent-request-detail.sql' AND status = 'failed';
