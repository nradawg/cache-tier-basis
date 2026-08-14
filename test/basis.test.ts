import { describe, expect, it } from 'vitest';
import {
  UsageBasisError,
  defineRateCard,
  defineShape,
  normalizeUsage,
  priceRaw,
  priceUsage,
  tokensForTier,
  formatUsd,
} from '../src/index.js';

/**
 * The same call, reported by three providers.
 *
 * 2000 fresh input tokens and 8000 served from cache. Every payload below
 * describes exactly that, and the field names do not agree about it.
 */
const OPENAI_CHAT = {
  prompt_tokens: 10_000,
  prompt_tokens_details: { cached_tokens: 8_000 },
  completion_tokens: 500,
  total_tokens: 10_500,
};

const OPENAI_RESPONSES = {
  input_tokens: 10_000,
  input_tokens_details: { cached_tokens: 8_000 },
  output_tokens: 500,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 10_500,
};

const ANTHROPIC = {
  input_tokens: 2_000,
  cache_read_input_tokens: 8_000,
  cache_creation_input_tokens: 0,
  output_tokens: 500,
};

const CARD = defineRateCard({
  id: 'test-card',
  usdPerMillionTokens: {
    input_uncached: 2.5,
    cache_read: 0.25,
    cache_write_5m: 3.125,
    cache_write_1h: 5,
    input_audio: 40,
    output_text: 10,
    output_reasoning: 10,
    output_audio: 80,
  },
});

describe('the basis is per payload shape, not per field name', () => {
  it('treats the cached count as inside prompt_tokens for the chat payload', () => {
    const usage = normalizeUsage(OPENAI_CHAT);
    expect(usage.shapeId).toBe('openai.chat.v1');
    expect(tokensForTier(usage, 'input_uncached')).toBe(2_000);
    expect(tokensForTier(usage, 'cache_read')).toBe(8_000);
    expect(usage.input.billableTokens).toBe(10_000);
  });

  it('treats the cached count as outside input_tokens for the Anthropic payload', () => {
    const usage = normalizeUsage(ANTHROPIC);
    expect(usage.shapeId).toBe('anthropic.messages.v1');
    expect(tokensForTier(usage, 'input_uncached')).toBe(2_000);
    expect(tokensForTier(usage, 'cache_read')).toBe(8_000);
    expect(usage.input.billableTokens).toBe(10_000);
  });

  it('reads a field literally named input_tokens both ways, depending on the shape', () => {
    const responses = normalizeUsage(OPENAI_RESPONSES);
    const anthropic = normalizeUsage(ANTHROPIC);
    expect(responses.input.anchorPath).toBe('input_tokens');
    expect(anthropic.input.anchorPath).toBe('input_tokens');
    expect(responses.input.anchorTokens).toBe(10_000);
    expect(anthropic.input.anchorTokens).toBe(2_000);
    expect(responses.input.basis).toBe('inclusive');
    expect(anthropic.input.basis).toBe('exclusive');
    expect(responses.input.billableTokens).toBe(anthropic.input.billableTokens);
  });

  it('prices all three payloads of the same call identically', () => {
    const chat = priceRaw(OPENAI_CHAT, CARD);
    const responses = priceRaw(OPENAI_RESPONSES, CARD);
    const anthropic = priceRaw(ANTHROPIC, CARD);
    expect(chat.nanodollars).toBe(responses.nanodollars);
    expect(chat.nanodollars).toBe(anthropic.nanodollars);
  });

  it('charges 0.007 rather than the 0.027 a single adapter would produce', () => {
    const priced = priceRaw(OPENAI_CHAT, CARD);
    // 2000 full at 2.50/M plus 8000 cached at 0.25/M plus 500 output at 10/M.
    expect(priced.nanodollars).toBe(12_000_000n);
    const inputOnly = priced.lines
      .filter((line) => line.group === 'input')
      .reduce((total, line) => total + line.femtodollars, 0n);
    expect(inputOnly).toBe(7_000_000_000_000n);
    expect(formatUsd(inputOnly / 1_000_000n)).toBe('$0.007000');

    // The naive adapter: input times the full rate plus cached times the cache
    // rate, with prompt_tokens used whole because the field is named "input".
    const naive = 10_000n * 2_500_000_000n + 8_000n * 250_000_000n;
    expect(naive / 1_000_000n).toBe(27_000_000n);
    expect(formatUsd(naive / 1_000_000n)).toBe('$0.027000');
    expect(Number(naive) / Number(inputOnly)).toBeCloseTo(3.857, 3);
  });

  it('leaves the input tiers disjoint, so they sum to the billable input exactly', () => {
    for (const payload of [OPENAI_CHAT, OPENAI_RESPONSES, ANTHROPIC]) {
      const usage = normalizeUsage(payload);
      const summed = usage.input.tiers.reduce((total, tier) => total + tier.tokens, 0);
      expect(summed).toBe(usage.input.billableTokens);
      expect(summed).toBe(10_000);
    }
  });
});

describe('a basis declared the wrong way round is refused', () => {
  it('rejects an exclusive payload read as inclusive when the residual goes negative', () => {
    const misread = {
      prompt_tokens: 2_000,
      prompt_tokens_details: { cached_tokens: 8_000 },
      completion_tokens: 500,
      total_tokens: 10_500,
    };
    try {
      normalizeUsage(misread);
      expect.unreachable('a negative residual has no price');
    } catch (error) {
      expect(error).toBeInstanceOf(UsageBasisError);
      expect((error as UsageBasisError).code).toBe('basisContradiction');
      expect((error as UsageBasisError).message).toContain('-6000');
      expect((error as UsageBasisError).message).toContain('exclusive');
    }
  });

  it('names the field that drove the residual negative', () => {
    const misread = {
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 900 },
      completion_tokens: 1,
      total_tokens: 101,
    };
    const error = catchError(() => normalizeUsage(misread));
    expect(error.message).toContain('prompt_tokens_details.cached_tokens = 900');
  });

  /**
   * The mirror image, and the harder one. Reading an inclusive payload as
   * exclusive produces no negative number anywhere: every tier is positive,
   * every type is right, and the bill is simply too big.
   */
  const WRONG_BASIS = defineShape({
    id: 'test.chat-as-exclusive',
    input: {
      anchor: ['prompt_tokens'],
      residualTier: 'input_uncached',
      basis: 'exclusive',
      components: [{ path: ['prompt_tokens_details', 'cached_tokens'], tier: 'cache_read' }],
    },
    output: {
      anchor: ['completion_tokens'],
      residualTier: 'output_text',
      basis: 'exclusive',
      components: [],
    },
    totalWitness: ['total_tokens'],
    ignore: [],
    discriminators: [['prompt_tokens']],
  });

  it('catches it with the independently reported total', () => {
    const error = catchError(() => normalizeUsage(OPENAI_CHAT, { shape: WRONG_BASIS }));
    expect(error.code).toBe('conservationFailed');
    expect(error.message).toContain('18500');
    expect(error.message).toContain('10500');
  });

  it('points at the cached field rather than at the arithmetic', () => {
    const error = catchError(() => normalizeUsage(OPENAI_CHAT, { shape: WRONG_BASIS }));
    expect(error.message).toContain('prompt_tokens_details.cached_tokens');
    expect(error.message).toContain('8000 tokens');
  });

  it('would have produced a plausible number if the check were skipped', () => {
    // Nothing about the payload is malformed under the wrong shape, which is
    // why a fixture suite written against one provider agrees with itself.
    const usage = normalizeUsage({ ...OPENAI_CHAT, total_tokens: 18_500 }, { shape: WRONG_BASIS });
    expect(usage.totalTokens).toBe(18_500);
    expect(priceUsage(usage, CARD).nanodollars).toBe(32_000_000n);
  });

  it('records which conservation legs actually ran', () => {
    const withWitness = normalizeUsage(OPENAI_CHAT);
    expect(withWitness.conservation.witnessChecked).toBe(true);
    expect(withWitness.conservation.witnessTokens).toBe(10_500);
    expect(withWitness.conservation.legs.join(' ')).toContain('total_tokens');

    const withoutWitness = normalizeUsage(ANTHROPIC);
    expect(withoutWitness.conservation.witnessChecked).toBe(false);
    expect(withoutWitness.conservation.witnessPath).toBeUndefined();
  });

  it('refuses a payload with no independent total when the caller demands one', () => {
    const error = catchError(() => normalizeUsage(ANTHROPIC, { requireWitness: true }));
    expect(error.code).toBe('conservationFailed');
    expect(error.message).toContain('requireWitness');
  });

  it('still prices that payload when the caller accepts the risk', () => {
    expect(normalizeUsage(ANTHROPIC, { requireWitness: false }).totalTokens).toBe(10_500);
  });
});

describe('cache writes do not collapse into one tier', () => {
  const SPLIT = {
    input_tokens: 2_000,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 3_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 2_000 },
    output_tokens: 100,
  };

  it('splits the write by lifetime', () => {
    const usage = normalizeUsage(SPLIT);
    expect(tokensForTier(usage, 'cache_write_5m')).toBe(1_000);
    expect(tokensForTier(usage, 'cache_write_1h')).toBe(2_000);
  });

  it('does not add the breakdown to the parent it partitions', () => {
    const usage = normalizeUsage(SPLIT);
    expect(usage.input.billableTokens).toBe(5_000);
  });

  it('prices the two lifetimes at their own multiples of the base rate', () => {
    const priced = priceUsage(normalizeUsage(SPLIT), CARD);
    const write5m = priced.lines.find((line) => line.tier === 'cache_write_5m');
    const write1h = priced.lines.find((line) => line.tier === 'cache_write_1h');
    expect(write5m?.femtodollars).toBe(3_125_000_000_000n);
    expect(write1h?.femtodollars).toBe(10_000_000_000_000n);
    // Collapsing both into one tier at the 5 minute rate loses 4 000 000
    // nanodollars on this single call, which is 30 percent of the cache write.
    const collapsed = 3_000n * 3_125_000_000n;
    expect(collapsed).toBe(9_375_000_000_000n);
  });

  it('falls back to the short lifetime when the provider sends no breakdown', () => {
    const usage = normalizeUsage({
      input_tokens: 2_000,
      cache_creation_input_tokens: 3_000,
      output_tokens: 100,
    });
    expect(tokensForTier(usage, 'cache_write_5m')).toBe(3_000);
    expect(tokensForTier(usage, 'cache_write_1h')).toBe(0);
  });

  it('falls back when the breakdown object is present but empty', () => {
    const usage = normalizeUsage({
      input_tokens: 2_000,
      cache_creation_input_tokens: 3_000,
      cache_creation: {},
      output_tokens: 100,
    });
    expect(tokensForTier(usage, 'cache_write_5m')).toBe(3_000);
    expect(usage.input.billableTokens).toBe(5_000);
  });

  it('refuses a breakdown that does not partition its parent', () => {
    const error = catchError(() =>
      normalizeUsage({
        input_tokens: 2_000,
        cache_creation_input_tokens: 3_000,
        cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 1_000 },
        output_tokens: 100,
      }),
    );
    expect(error.code).toBe('conservationFailed');
    expect(error.message).toContain('sum to 2000');
    expect(error.message).toContain('3000');
  });

  it('refuses a breakdown whose parent is missing entirely', () => {
    const error = catchError(() =>
      normalizeUsage({
        input_tokens: 2_000,
        cache_creation: { ephemeral_1h_input_tokens: 4_000 },
        output_tokens: 100,
      }),
    );
    expect(error.code).toBe('conservationFailed');
  });

  it('accepts a breakdown that names only one lifetime', () => {
    const usage = normalizeUsage({
      input_tokens: 2_000,
      cache_creation_input_tokens: 4_000,
      cache_creation: { ephemeral_1h_input_tokens: 4_000 },
      output_tokens: 100,
    });
    expect(tokensForTier(usage, 'cache_write_1h')).toBe(4_000);
    expect(tokensForTier(usage, 'cache_write_5m')).toBe(0);
  });
});

function catchError(run: () => unknown): UsageBasisError {
  try {
    run();
  } catch (error) {
    if (error instanceof UsageBasisError) return error;
    throw error;
  }
  throw new Error('expected a UsageBasisError, and nothing was thrown');
}
