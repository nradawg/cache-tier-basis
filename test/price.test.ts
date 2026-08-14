import { describe, expect, it } from 'vitest';
import {
  UsageBasisError,
  auditRateCard,
  defineRateCard,
  formatUsd,
  normalizeUsage,
  priceRaw,
  priceUsage,
} from '../src/index.js';

function catchError(run: () => unknown): UsageBasisError {
  try {
    run();
  } catch (error) {
    if (error instanceof UsageBasisError) return error;
    throw error;
  }
  throw new Error('expected a UsageBasisError, and nothing was thrown');
}

const CARD = defineRateCard({
  id: 'prices-2026-01',
  usdPerMillionTokens: {
    input_uncached: 2.5,
    cache_read: 0.25,
    cache_write_5m: 3.125,
    cache_write_1h: 5,
    output_text: 10,
  },
});

const ANTHROPIC = {
  input_tokens: 2_000,
  cache_read_input_tokens: 8_000,
  cache_creation_input_tokens: 0,
  output_tokens: 500,
};

describe('rate card validation', () => {
  it('rejects a negative rate', () => {
    const error = catchError(() =>
      defineRateCard({ id: 'bad', usdPerMillionTokens: { input_uncached: -1 } }),
    );
    expect(error.code).toBe('badRate');
    expect(error.message).toContain('negative');
  });

  it('rejects a non-finite rate', () => {
    expect(
      catchError(() =>
        defineRateCard({ id: 'bad', usdPerMillionTokens: { input_uncached: Number.NaN } }),
      ).code,
    ).toBe('badRate');
    expect(
      catchError(() =>
        defineRateCard({
          id: 'bad',
          usdPerMillionTokens: { input_uncached: Number.POSITIVE_INFINITY },
        }),
      ).code,
    ).toBe('badRate');
  });

  it('rejects a rate finer than one nanodollar per million tokens', () => {
    const error = catchError(() =>
      defineRateCard({ id: 'bad', usdPerMillionTokens: { cache_read: 0.0000000001 } }),
    );
    expect(error.code).toBe('badRate');
    expect(error.message).toContain('nanodollar');
  });

  it('rejects an empty card id', () => {
    expect(
      catchError(() => defineRateCard({ id: '', usdPerMillionTokens: {} })).code,
    ).toBe('badRate');
  });

  it('accepts rates that are exact to nine decimal places', () => {
    const card = defineRateCard({
      id: 'fine',
      usdPerMillionTokens: { input_uncached: 1.234567891, cache_read: 0.075 },
    });
    expect(card.id).toBe('fine');
  });

  it('accepts a zero rate, since a free tier is a real thing', () => {
    const priced = priceRaw(ANTHROPIC, {
      id: 'free-cache',
      usdPerMillionTokens: { input_uncached: 2.5, cache_read: 0, output_text: 10 },
    });
    expect(priced.nanodollars).toBe(10_000_000n);
  });
});

describe('pricing', () => {
  it('prices each tier at its own rate', () => {
    const priced = priceRaw(ANTHROPIC, CARD);
    const byTier = Object.fromEntries(priced.lines.map((line) => [line.tier, line.femtodollars]));
    expect(byTier['input_uncached']).toBe(5_000_000_000_000n);
    expect(byTier['cache_read']).toBe(2_000_000_000_000n);
    expect(byTier['output_text']).toBe(5_000_000_000_000n);
    expect(priced.nanodollars).toBe(12_000_000n);
    expect(formatUsd(priced.nanodollars)).toBe('$0.012000');
  });

  it('carries the shape id and the rate card id onto the charge', () => {
    const priced = priceRaw(ANTHROPIC, CARD);
    expect(priced.shapeId).toBe('anthropic.messages.v1');
    expect(priced.rateCardId).toBe('prices-2026-01');
  });

  it('rounds once on the total rather than once per line', () => {
    const card = defineRateCard({
      id: 'tiny',
      usdPerMillionTokens: { input_uncached: 0.0000005, cache_read: 0.0000005, output_text: 0 },
    });
    const priced = priceRaw(ANTHROPIC, card);
    // 10 000 tokens at 500 nanodollars per million is 5 000 000 femtodollars,
    // which is five nanodollars. Rounding each line to the nanodollar first
    // would have thrown away most of it.
    expect(priced.femtodollars).toBe(5_000_000n);
    expect(priced.nanodollars).toBe(5n);
    expect(priced.exact).toBe(true);
  });

  it('reports when the exact total needed rounding', () => {
    const card = defineRateCard({
      id: 'tiny',
      usdPerMillionTokens: { input_uncached: 0.0000005, cache_read: 0, output_text: 0 },
    });
    const priced = priceRaw({ ...ANTHROPIC, input_tokens: 999 }, card);
    expect(priced.femtodollars).toBe(499_500n);
    expect(priced.exact).toBe(false);
    expect(priced.nanodollars).toBe(0n);
  });

  it('rounds half up', () => {
    const card = defineRateCard({
      id: 'tiny',
      usdPerMillionTokens: { input_uncached: 0.0000005, cache_read: 0, output_text: 0 },
    });
    const priced = priceRaw({ ...ANTHROPIC, input_tokens: 1_000 }, card);
    expect(priced.femtodollars).toBe(500_000n);
    expect(priced.nanodollars).toBe(1n);
  });

  it('drops a tier with no rate only when it carries no tokens', () => {
    const priced = priceRaw(ANTHROPIC, CARD);
    expect(priced.lines.some((line) => line.tier === 'cache_write_5m' && line.tokens === 0)).toBe(
      true,
    );
    const usage = normalizeUsage(ANTHROPIC);
    const partial = priceUsage(usage, {
      id: 'partial',
      usdPerMillionTokens: { input_uncached: 2.5, cache_read: 0.25, output_text: 10 },
    });
    expect(partial.nanodollars).toBe(12_000_000n);
  });

  it('refuses to price tokens on a tier the card does not cover', () => {
    const error = catchError(() =>
      priceRaw(
        {
          input_tokens: 2_000,
          cache_creation_input_tokens: 3_000,
          cache_creation: { ephemeral_1h_input_tokens: 3_000 },
          output_tokens: 100,
        },
        { id: 'partial', usdPerMillionTokens: { input_uncached: 2.5, output_text: 10 } },
      ),
    );
    expect(error.code).toBe('missingRate');
    expect(error.message).toContain('cache_write_1h');
    expect(error.message).toContain('3000 tokens');
  });

  it('validates rates lazily as well, so a bad rate cannot slip in unvalidated', () => {
    const error = catchError(() =>
      priceRaw(ANTHROPIC, {
        id: 'unchecked',
        usdPerMillionTokens: { input_uncached: -2.5, cache_read: 0.25, output_text: 10 },
      }),
    );
    expect(error.code).toBe('badRate');
  });

  it('keeps a month of calls exact, where a float total would drift', () => {
    const usage = normalizeUsage(ANTHROPIC);
    let total = 0n;
    for (let call = 0; call < 100_000; call += 1) {
      total += priceUsage(usage, CARD).femtodollars;
    }
    expect(total).toBe(1_200_000_000_000_000_000n);
    expect(formatUsd(total / 1_000_000n, 2)).toBe('$1200.00');
  });
});

describe('auditRateCard', () => {
  it('lists the tiers a shape can emit that the card does not price', () => {
    const missing = auditRateCard('anthropic.messages.v1', {
      id: 'thin',
      usdPerMillionTokens: { input_uncached: 2.5 },
    });
    expect(missing).toEqual(['cache_read', 'cache_write_5m', 'cache_write_1h', 'output_text']);
  });

  it('returns nothing when the card covers the shape', () => {
    expect(auditRateCard('anthropic.messages.v1', CARD)).toEqual([]);
  });

  it('covers the audio tiers of the chat shape', () => {
    expect(auditRateCard('openai.chat.v1', CARD)).toContain('input_audio');
    expect(auditRateCard('openai.chat.v1', CARD)).toContain('output_audio');
  });
});

describe('formatUsd', () => {
  it('renders six decimal places by default', () => {
    expect(formatUsd(7_000_000n)).toBe('$0.007000');
    expect(formatUsd(27_000_000n)).toBe('$0.027000');
  });

  it('renders whole dollars and cents', () => {
    expect(formatUsd(1_500_000_000n, 2)).toBe('$1.50');
    expect(formatUsd(0n, 2)).toBe('$0.00');
    expect(formatUsd(12_345_000_000_000n, 2)).toBe('$12345.00');
  });

  it('renders full nanodollar precision', () => {
    expect(formatUsd(1_234_567_890n, 9)).toBe('$1.234567890');
  });

  it('refuses a precision it does not have', () => {
    expect(catchError(() => formatUsd(1n, 12)).code).toBe('badRate');
  });
});
