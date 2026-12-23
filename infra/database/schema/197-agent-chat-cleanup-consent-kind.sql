-- Migration 197: consent links for /cleanup.
--
-- Adds the 'chat_cleanup' consent kind. A person who uses /cleanup to delete
-- old Google Chat sessions approves one extra Google permission. This table
-- supplies the nonce and the replay protection, like the other kinds. The token
-- is stored at psd-agent-creds/{env}/chat-cleanup/{email}, not in the database.
--
-- Rollback:
-- DELETE FROM psd_agent_workspace_consent_nonces WHERE token_kind = 'chat_cleanup';
-- ALTER TABLE psd_agent_workspace_consent_nonces
--   DROP CONSTRAINT IF EXISTS psd_agent_workspace_consent_nonces_token_kind_check;
-- ALTER TABLE psd_agent_workspace_consent_nonces
--   ADD CONSTRAINT psd_agent_workspace_consent_nonces_token_kind_check
--   CHECK (token_kind IN (
--     'agent_account', 'user_account', 'cognito_data', 'plaud', 'canva',
--     'aistudio', 'credential_entry'
--   ));

UPDATE migration_log SET status = 'completed'
WHERE description = '197-agent-chat-cleanup-consent-kind.sql' AND status = 'failed';

ALTER TABLE psd_agent_workspace_consent_nonces
  DROP CONSTRAINT IF EXISTS psd_agent_workspace_consent_nonces_token_kind_check;

ALTER TABLE psd_agent_workspace_consent_nonces
  ADD CONSTRAINT psd_agent_workspace_consent_nonces_token_kind_check
  CHECK (token_kind IN (
    'agent_account',
    'user_account',
    'cognito_data',
    'plaud',
    'canva',
    'aistudio',
    'credential_entry',
    'chat_cleanup'
  ));
