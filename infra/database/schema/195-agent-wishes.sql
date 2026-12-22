-- Migration 195: What staff wish the agent could do.
--
-- `/wish` in Google Chat saves one row per wish, through the agent broker
-- (app/api/agent/wishes). Administrators read and sort them on the Wishes tab
-- of /admin/agents.
--
-- Rollback:
-- DROP TABLE IF EXISTS agent_wishes;

CREATE TABLE IF NOT EXISTS agent_wishes (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id           VARCHAR(255) NOT NULL,
    session_id        VARCHAR(512),
    wish              TEXT NOT NULL,
    already_possible  BOOLEAN NOT NULL DEFAULT false,
    agent_note        TEXT,
    status            VARCHAR(16) NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'planned', 'done', 'declined')),
    admin_notes       TEXT,
    updated_by        VARCHAR(255)
);

CREATE INDEX IF NOT EXISTS idx_agent_wishes_status
    ON agent_wishes (status, created_at DESC);

DROP TRIGGER IF EXISTS update_agent_wishes_updated_at ON agent_wishes;
CREATE TRIGGER update_agent_wishes_updated_at
  BEFORE UPDATE ON agent_wishes
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

UPDATE migration_log SET status = 'completed'
WHERE description = '195-agent-wishes.sql' AND status = 'failed';
