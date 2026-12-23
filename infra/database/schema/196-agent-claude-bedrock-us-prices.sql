-- Migration 196: what AWS really charges for the agent's Claude models
--
-- Migrations 186, 193 and 194 seeded planning rates. The district's AWS bill
-- for Claude Sonnet 5.5 (Cost Explorer, 2026-12-09 to 12-21) works out lower:
--   Input $2.20, output $11.00, cache read $0.11, 1-hour cache write $4.40
--   per 1M tokens.
-- That is Anthropic's list price ($2 / $10 / $0.10 / $4) plus the 10% that a
-- `us.` inference profile costs.
--
-- Claude Sonnet 5.6 has the same list price as Sonnet 5.5, and Claude Opus 5.6
-- lists at $4 / $20 / $0.20 / $8. Neither was on the bill yet on 2026-12-23, so
-- their rows are the list price plus the same 10%. Compare with the first bill.
--
-- The admin pages price stored token counts with these rows when they load, so
-- this also corrects the cost shown for past turns.
--
-- Only rows that still hold every seeded price change. A price an admin set
-- stays, and running this twice does nothing.

UPDATE ai_models SET
  input_cost_per_1k_tokens = 0.002200,
  output_cost_per_1k_tokens = 0.011000,
  cached_input_cost_per_1k_tokens = 0.000110,
  cache_write_cost_per_1k_tokens = 0.004400,
  pricing_updated_at = CURRENT_TIMESTAMP
WHERE model_id IN (
    'us.anthropic.claude-sonnet-5-5',
    'anthropic.claude-sonnet-5-5',
    'us.anthropic.claude-sonnet-5-6',
    'anthropic.claude-sonnet-5-6'
  )
  AND input_cost_per_1k_tokens = 0.003000
  AND output_cost_per_1k_tokens = 0.015000
  AND cached_input_cost_per_1k_tokens = 0.000300
  AND cache_write_cost_per_1k_tokens = 0.006000;

UPDATE ai_models SET
  input_cost_per_1k_tokens = 0.004400,
  output_cost_per_1k_tokens = 0.022000,
  cached_input_cost_per_1k_tokens = 0.000220,
  cache_write_cost_per_1k_tokens = 0.008800,
  pricing_updated_at = CURRENT_TIMESTAMP
WHERE model_id IN (
    'us.anthropic.claude-opus-5-6',
    'anthropic.claude-opus-5-6'
  )
  AND input_cost_per_1k_tokens = 0.004000
  AND output_cost_per_1k_tokens = 0.020000
  AND cached_input_cost_per_1k_tokens = 0.000400
  AND cache_write_cost_per_1k_tokens = 0.008000;
