-- Migration 195: Claude Opus 5.5 pricing for the agent's learning-simulation skill
--
-- psd-learning-simulation moves from Opus 5.6 (migration 194) to Opus 5.5, which
-- Bedrock serves under the account's zero data retention. Without a matching
-- ai_models row those turns silently price at $0 (bug #1083).
--
-- Anthropic list prices, checked 2026-12-22 (Opus 5.5 and 5.6 are identical):
-- https://platform.claude.com/docs/en/about-claude/pricing
--   Input:       $4.00 / 1M tokens = 0.004000 / 1k
--   Output:      $20.00 / 1M tokens = 0.020000 / 1k
--   Cache read:  $0.20 / 1M        = 0.000200 / 1k
--   Cache write: $8.00 / 1M (1h)   = 0.008000 / 1k
--
-- Two id forms are seeded, and rows are inactive, for the reasons in 193: an
-- admin's existing row keeps its flags, name and prices.
--
-- ADDITIVE and idempotent. No DO $$ blocks (see migration 079).

INSERT INTO ai_models (
  name,
  provider,
  model_id,
  description,
  max_tokens,
  active,
  nexus_enabled,
  architect_enabled,
  input_cost_per_1k_tokens,
  output_cost_per_1k_tokens,
  cached_input_cost_per_1k_tokens,
  cache_write_cost_per_1k_tokens,
  pricing_updated_at
) VALUES (
  'Claude Opus 5.5 (Bedrock, US inference profile)',
  'amazon-bedrock',
  'us.anthropic.claude-opus-5-5',
  'Claude Opus 5.5 via the Bedrock US cross-region inference profile -- writes learning simulations for the Google Chat agents (psd-learning-simulation). Registered for cost attribution only; not exposed in user-facing model pickers.',
  32768,
  false,
  false,
  false,
  0.004000,
  0.020000,
  0.000200,
  0.008000,
  CURRENT_TIMESTAMP
)
ON CONFLICT (model_id) DO UPDATE SET
  input_cost_per_1k_tokens = COALESCE(ai_models.input_cost_per_1k_tokens, EXCLUDED.input_cost_per_1k_tokens),
  output_cost_per_1k_tokens = COALESCE(ai_models.output_cost_per_1k_tokens, EXCLUDED.output_cost_per_1k_tokens),
  cached_input_cost_per_1k_tokens = COALESCE(ai_models.cached_input_cost_per_1k_tokens, EXCLUDED.cached_input_cost_per_1k_tokens),
  cache_write_cost_per_1k_tokens = COALESCE(ai_models.cache_write_cost_per_1k_tokens, EXCLUDED.cache_write_cost_per_1k_tokens);

INSERT INTO ai_models (
  name,
  provider,
  model_id,
  description,
  max_tokens,
  active,
  nexus_enabled,
  architect_enabled,
  input_cost_per_1k_tokens,
  output_cost_per_1k_tokens,
  cached_input_cost_per_1k_tokens,
  cache_write_cost_per_1k_tokens,
  pricing_updated_at
) VALUES (
  'Claude Opus 5.5 (Bedrock)',
  'amazon-bedrock',
  'anthropic.claude-opus-5-5',
  'Claude Opus 5.5 on Bedrock, bare foundation-model id -- cost-attribution alias for us.anthropic.claude-opus-5-5. Not exposed in user-facing model pickers.',
  32768,
  false,
  false,
  false,
  0.004000,
  0.020000,
  0.000200,
  0.008000,
  CURRENT_TIMESTAMP
)
ON CONFLICT (model_id) DO UPDATE SET
  input_cost_per_1k_tokens = COALESCE(ai_models.input_cost_per_1k_tokens, EXCLUDED.input_cost_per_1k_tokens),
  output_cost_per_1k_tokens = COALESCE(ai_models.output_cost_per_1k_tokens, EXCLUDED.output_cost_per_1k_tokens),
  cached_input_cost_per_1k_tokens = COALESCE(ai_models.cached_input_cost_per_1k_tokens, EXCLUDED.cached_input_cost_per_1k_tokens),
  cache_write_cost_per_1k_tokens = COALESCE(ai_models.cache_write_cost_per_1k_tokens, EXCLUDED.cache_write_cost_per_1k_tokens);

-- Migration 194 derived the Opus 5.6 cache-read price as 0.1x input. The published
-- price is half that. Only the value 194 wrote is corrected, never an admin's.
UPDATE ai_models
SET cached_input_cost_per_1k_tokens = 0.000200
WHERE model_id IN ('us.anthropic.claude-opus-5-6', 'anthropic.claude-opus-5-6')
  AND cached_input_cost_per_1k_tokens = 0.000400;
