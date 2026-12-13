/**
 * cache-tier-basis
 *
 * Normalize a provider usage payload into disjoint priceable tiers, check that
 * the tiers close against what the provider itself reported, and only then
 * apply rates.
 *
 * The order matters. Every way of getting the cached-token basis wrong produces
 * a well typed number rather than an exception, so the split has to be checkable
 * on its own, before a rate turns it into a charge nobody can see is wrong.
 */
export { UsageBasisError, pathText, type UsageErrorCode } from './errors.js';

export {
  defineShape,
  explainShape,
  resolveShape,
  shapeTiers,
  claimedPaths,
  fieldOwner,
  BUILTIN_SHAPES,
  OPENAI_CHAT_V1,
  OPENAI_RESPONSES_V1,
  ANTHROPIC_MESSAGES_V1,
  type Basis,
  type Group,
  type TierKind,
  type Subdivision,
  type ComponentSpec,
  type GroupSpec,
  type IgnoredField,
  type UsageShape,
} from './shapes.js';

export {
  normalizeUsage,
  detectShape,
  tokensForTier,
  type NormalizeOptions,
  type NormalizedUsage,
  type GroupBreakdown,
  type TierQuantity,
  type ConservationReport,
} from './normalize.js';

export {
  defineRateCard,
  priceUsage,
  priceRaw,
  auditRateCard,
  formatUsd,
  type RateCard,
  type PricedTier,
  type PricedUsage,
} from './price.js';

export {
  runCli,
  extractUsage,
  parseRecords,
  NODE_IO,
  HELP,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type CliIo,
} from './cli.js';
