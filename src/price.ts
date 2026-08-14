import { UsageBasisError } from './errors.js';
import { resolveShape, shapeTiers, type TierKind, type UsageShape } from './shapes.js';
import { normalizeUsage, type NormalizeOptions, type NormalizedUsage } from './normalize.js';

/**
 * Rates in US dollars per million tokens, keyed by tier.
 *
 * Keyed by tier rather than by provider field name on purpose. A rate card that
 * says `cache_read: 0.25` is a statement about a quantity this module knows how
 * to isolate. A rate card keyed by `cached_tokens` would be a statement about a
 * field whose meaning changes between providers, which is the whole problem.
 */
export interface RateCard {
  readonly id: string;
  readonly usdPerMillionTokens: Readonly<Partial<Record<TierKind, number>>>;
}

export interface PricedTier {
  readonly tier: TierKind;
  readonly group: 'input' | 'output';
  readonly tokens: number;
  readonly from: string;
  readonly usdPerMillionTokens: number;
  /** Exact cost in units of 1e-15 US dollars. No rounding has happened yet. */
  readonly femtodollars: bigint;
}

export interface PricedUsage {
  readonly shapeId: string;
  readonly rateCardId: string;
  readonly lines: readonly PricedTier[];
  /** The exact total, in units of 1e-15 US dollars. */
  readonly femtodollars: bigint;
  /** The total rounded once, half up, to whole nanodollars. */
  readonly nanodollars: bigint;
  /** True when the exact total needed no rounding at all. */
  readonly exact: boolean;
  /** A lossy convenience for logging. Compare and store nanodollars instead. */
  readonly usd: number;
}

const NANO_PER_USD = 1_000_000_000;
const FEMTO_PER_NANO = 1_000_000n;

/**
 * Convert a dollars-per-million rate into whole nanodollars per million tokens.
 *
 * Rates arrive as decimal literals like 2.50 and 0.075, which no binary float
 * represents exactly, so the product is rounded to the nearest nanodollar and
 * then checked. Anything that lands more than half a nanodollar away was never
 * expressible in the first place and is refused rather than quietly rounded,
 * because a rate is multiplied by millions of tokens a day and a silent round
 * at the rate is a systematic drift rather than a one time error.
 */
function nanoPerMillion(tier: TierKind, usdPerMillion: number, cardId: string): bigint {
  if (typeof usdPerMillion !== 'number' || !Number.isFinite(usdPerMillion)) {
    throw new UsageBasisError(
      `The rate card "${cardId}" gives the tier "${tier}" a rate of ${String(usdPerMillion)}, which is not a finite number. Every rate is multiplied by a token count, so a non-finite rate produces a non-finite charge that no comparison against a budget will ever reject. Give the tier a real dollars-per-million-tokens figure, or leave it out if the tier never occurs on your account.`,
      'badRate',
    );
  }
  if (usdPerMillion < 0) {
    throw new UsageBasisError(
      `The rate card "${cardId}" gives the tier "${tier}" a negative rate of ${usdPerMillion}. A negative rate turns usage into a credit and lets one tier cancel out another inside a total, which hides the very quantities this module exists to keep apart. If you are modelling a discount, apply it to the total after pricing rather than as a negative rate.`,
      'badRate',
    );
  }
  const scaled = usdPerMillion * NANO_PER_USD;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 0.5e-3) {
    throw new UsageBasisError(
      `The rate card "${cardId}" gives the tier "${tier}" a rate of ${usdPerMillion} dollars per million tokens, which is finer than one nanodollar per million and cannot be held exactly. Rates are stored as whole nanodollars so that a month of charges adds up without drift. Round the rate to at most nine decimal places yourself, so the rounding is a decision you made rather than one this module made for you.`,
      'badRate',
    );
  }
  if (!Number.isSafeInteger(rounded)) {
    throw new UsageBasisError(
      `The rate card "${cardId}" gives the tier "${tier}" a rate of ${usdPerMillion} dollars per million tokens, which is too large to convert to nanodollars without losing precision. A rate that big is almost certainly a units mistake: rates are given per million tokens, not per token.`,
      'badRate',
    );
  }
  return BigInt(rounded);
}

/** Validate every rate up front and return the card. */
export function defineRateCard(card: RateCard): RateCard {
  if (card.id.length === 0) {
    throw new UsageBasisError(
      'A rate card needs a non-empty id, because priced results carry the id so that a charge can be traced back to the prices that produced it. Give the card an id such as "acme-2026-01".',
      'badRate',
    );
  }
  for (const [tier, rate] of Object.entries(card.usdPerMillionTokens)) {
    if (rate === undefined) continue;
    nanoPerMillion(tier as TierKind, rate, card.id);
  }
  return card;
}

/**
 * Price a normalized usage record.
 *
 * Each line is computed exactly and the single rounding happens on the total.
 * Rounding each line to the cent and adding them is off by up to half a cent
 * per line, which on a per-call charge of a fraction of a cent is not a rounding
 * error but the entire number.
 */
export function priceUsage(usage: NormalizedUsage, card: RateCard): PricedUsage {
  const lines: PricedTier[] = [];
  let femtodollars = 0n;
  for (const quantity of usage.tiers) {
    const rate = card.usdPerMillionTokens[quantity.tier];
    if (rate === undefined) {
      // A zero quantity costs nothing at any rate, so demanding a rate for it
      // would force every card to carry entries for tiers the account never
      // touches. Use auditRateCard to find the gaps before they carry tokens.
      if (quantity.tokens === 0) continue;
      const known = Object.keys(card.usdPerMillionTokens).join(', ') || 'none';
      throw new UsageBasisError(
        `The rate card "${card.id}" has no rate for the tier "${quantity.tier}", and this payload puts ${quantity.tokens} tokens on it from "${quantity.from}". Skipping the tier would drop those tokens from the charge and pricing them at the full input rate would overcharge them, so neither default is safe. Add a rate for "${quantity.tier}". The card currently prices: ${known}.`,
        'missingRate',
      );
    }
    const perMillion = nanoPerMillion(quantity.tier, rate, card.id);
    const cost = BigInt(quantity.tokens) * perMillion;
    femtodollars += cost;
    lines.push({
      tier: quantity.tier,
      group: quantity.group,
      tokens: quantity.tokens,
      from: quantity.from,
      usdPerMillionTokens: rate,
      femtodollars: cost,
    });
  }
  const remainder = femtodollars % FEMTO_PER_NANO;
  const nanodollars = (femtodollars + FEMTO_PER_NANO / 2n) / FEMTO_PER_NANO;
  return {
    shapeId: usage.shapeId,
    rateCardId: card.id,
    lines,
    femtodollars,
    nanodollars,
    exact: remainder === 0n,
    usd: Number(nanodollars) / NANO_PER_USD,
  };
}

/** Normalize and price in one step, for callers holding a raw provider payload. */
export function priceRaw(
  payload: unknown,
  card: RateCard,
  options: NormalizeOptions = {},
): PricedUsage {
  return priceUsage(normalizeUsage(payload, options), card);
}

/**
 * Tiers a shape can emit that the card has no rate for.
 *
 * Meant to run at startup. Pricing refuses a missing rate only when tokens land
 * on it, which means the first call that uses a new cache lifetime is the one
 * that fails, in production, at the moment the feature ships.
 */
export function auditRateCard(shape: string | UsageShape, card: RateCard): TierKind[] {
  const resolved = resolveShape(shape);
  const missing: TierKind[] = [];
  for (const tier of shapeTiers(resolved)) {
    if (card.usdPerMillionTokens[tier] === undefined && !missing.includes(tier)) {
      missing.push(tier);
    }
  }
  return missing;
}

/**
 * Render whole nanodollars as a decimal dollar string.
 *
 * String arithmetic rather than division into a float, because a charge of
 * 6_875_000 nanodollars printed through a double is the kind of thing that
 * shows up as 0.006874999999999999 in an invoice.
 */
export function formatUsd(nanodollars: bigint, decimals = 6): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new UsageBasisError(
      `formatUsd was asked for ${decimals} decimal places, and it can render between 0 and 9. Amounts are held as whole nanodollars, which is nine decimal places, so anything finer would be invented precision.`,
      'badRate',
    );
  }
  const negative = nanodollars < 0n;
  const magnitude = negative ? -nanodollars : nanodollars;
  const scale = 10n ** BigInt(9 - decimals);
  const rounded = (magnitude + scale / 2n) / scale;
  const text = rounded.toString().padStart(decimals + 1, '0');
  const whole = text.slice(0, text.length - decimals) || '0';
  const fraction = decimals === 0 ? '' : `.${text.slice(text.length - decimals)}`;
  return `${negative ? '-' : ''}$${whole}${fraction}`;
}
