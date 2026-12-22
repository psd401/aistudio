-- Migration 194: Claude Opus 5.6 pricing for the agent's learning-simulation skill
--
-- The psd-learning-simulation skill calls `us.anthropic.claude-opus-5-6` through
-- the agent model proxy. The agent's chat model is unchanged (Sonnet 5.6). A turn
-- that builds a simulation records the Opus id on agent_messages.model, and
-- without a matching ai_models row it silently prices at $0 (bug #1083).
--
-- Input and output are Anthropic's list prices for Opus 5.6, checked 2026-12-22:
-- https://platform.claude.com/docs/en/release-notes/overview
--   Input:       $4.00 / 1M tokens = 0.004000 / 1k
--   Output:      $20.00 / 1M tokens = 0.020000 / 1k
-- Cache prices are derived with the multipliers migration 193 uses:
--   Cache read:  0.1x input        = 0.000400 / 1k
--   Cache write: 2x input (1h)     = 0.008000 / 1k
-- AWS bills this model through AWS Marketplace. Compare with the first bill.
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
  'Claude Opus 5.6 (Bedrock, US inference profile)',
  'amazon-bedrock',
  'us.anthropic.claude-opus-5-6',
  'Claude Opus 5.6 via the Bedrock US cross-region inference profile -- writes learning simulations for the Google Chat agents (psd-learning-simulation). Registered for cost attribution only; not exposed in user-facing model pickers.',
  32768,
  false,
  false,
  false,
  0.004000,
  0.020000,
  0.000400,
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
  'Claude Opus 5.6 (Bedrock)',
  'amazon-bedrock',
  'anthropic.claude-opus-5-6',
  'Claude Opus 5.6 on Bedrock, bare foundation-model id -- cost-attribution alias for us.anthropic.claude-opus-5-6. Not exposed in user-facing model pickers.',
  32768,
  false,
  false,
  false,
  0.004000,
  0.020000,
  0.000400,
  0.008000,
  CURRENT_TIMESTAMP
)
ON CONFLICT (model_id) DO UPDATE SET
  input_cost_per_1k_tokens = COALESCE(ai_models.input_cost_per_1k_tokens, EXCLUDED.input_cost_per_1k_tokens),
  output_cost_per_1k_tokens = COALESCE(ai_models.output_cost_per_1k_tokens, EXCLUDED.output_cost_per_1k_tokens),
  cached_input_cost_per_1k_tokens = COALESCE(ai_models.cached_input_cost_per_1k_tokens, EXCLUDED.cached_input_cost_per_1k_tokens),
  cache_write_cost_per_1k_tokens = COALESCE(ai_models.cache_write_cost_per_1k_tokens, EXCLUDED.cache_write_cost_per_1k_tokens);
