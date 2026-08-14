import { describe, expect, it } from 'vitest';
import { UsageBasisError, normalizeUsage, tokensForTier } from '../src/index.js';

function catchError(run: () => unknown): UsageBasisError {
  try {
    run();
  } catch (error) {
    if (error instanceof UsageBasisError) return error;
    throw error;
  }
  throw new Error('expected a UsageBasisError, and nothing was thrown');
}

const CHAT = {
  prompt_tokens: 1_000,
  prompt_tokens_details: { cached_tokens: 400 },
  completion_tokens: 200,
  total_tokens: 1_200,
};

describe('payload validation', () => {
  it('refuses a payload that is not an object', () => {
    expect(catchError(() => normalizeUsage(42)).code).toBe('malformedPayload');
    expect(catchError(() => normalizeUsage(undefined)).code).toBe('malformedPayload');
    expect(catchError(() => normalizeUsage(JSON.stringify(CHAT))).code).toBe('malformedPayload');
  });

  it('refuses a count that arrives as a string instead of coercing it', () => {
    const error = catchError(() =>
      normalizeUsage({ ...CHAT, prompt_tokens: '1000' as unknown as number }),
    );
    expect(error.code).toBe('malformedPayload');
    expect(error.message).toContain('will not coerce');
  });

  it('refuses a fractional count', () => {
    const error = catchError(() => normalizeUsage({ ...CHAT, completion_tokens: 200.5 }));
    expect(error.code).toBe('malformedPayload');
  });

  it('refuses a negative count', () => {
    expect(catchError(() => normalizeUsage({ ...CHAT, completion_tokens: -1 })).code).toBe(
      'malformedPayload',
    );
  });

  it('refuses NaN and Infinity, which no comparison would ever reject downstream', () => {
    expect(catchError(() => normalizeUsage({ ...CHAT, prompt_tokens: Number.NaN })).code).toBe(
      'malformedPayload',
    );
    expect(
      catchError(() => normalizeUsage({ ...CHAT, prompt_tokens: Number.POSITIVE_INFINITY })).code,
    ).toBe('malformedPayload');
  });

  it('refuses a count past the safe integer range', () => {
    expect(
      catchError(() => normalizeUsage({ ...CHAT, prompt_tokens: 2 ** 53 })).code,
    ).toBe('malformedPayload');
  });

  it('refuses a nested container that is not an object', () => {
    const error = catchError(() =>
      normalizeUsage({ ...CHAT, prompt_tokens_details: 'cached' as unknown as object }),
    );
    expect(error.code).toBe('malformedPayload');
    expect(error.message).toContain('prompt_tokens_details');
  });

  it('treats null as absent, because providers send it for an empty details object', () => {
    const usage = normalizeUsage({
      prompt_tokens: 1_000,
      prompt_tokens_details: null,
      completion_tokens: 200,
      total_tokens: 1_200,
    });
    expect(tokensForTier(usage, 'cache_read')).toBe(0);
    expect(tokensForTier(usage, 'input_uncached')).toBe(1_000);
  });

  it('reports a missing anchor as a missing field rather than a zero', () => {
    const error = catchError(() =>
      normalizeUsage({
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens: 200,
        total_tokens: 1_200,
      }),
    );
    expect(error.code).toBe('missingField');
    expect(error.message).toContain('prompt_tokens');
  });

  it('treats a null anchor the same way', () => {
    const error = catchError(() => normalizeUsage({ ...CHAT, prompt_tokens: null }));
    expect(error.code).toBe('missingField');
  });
});

describe('unclaimed fields', () => {
  it('refuses a nonzero number no tier accounts for', () => {
    const error = catchError(() => normalizeUsage({ ...CHAT, mystery_tokens: 64 }));
    expect(error.code).toBe('unclaimedField');
    expect(error.message).toContain('mystery_tokens');
    expect(error.message).toContain('64');
  });

  it('names the shape a foreign field belongs to and what its basis means there', () => {
    const error = catchError(() =>
      normalizeUsage(
        { input_tokens: 2_000, cache_read_input_tokens: 8_000, output_tokens: 100 },
        { shape: 'openai.responses.v1' },
      ),
    );
    expect(error.code).toBe('unclaimedField');
    expect(error.message).toContain('anthropic.messages.v1');
    expect(error.message).toContain('disjoint from the reported input count');
  });

  it('catches the reverse mix-up too', () => {
    const error = catchError(() =>
      normalizeUsage(
        {
          input_tokens: 10_000,
          input_tokens_details: { cached_tokens: 8_000 },
          output_tokens: 100,
        },
        { shape: 'anthropic.messages.v1' },
      ),
    );
    expect(error.code).toBe('unclaimedField');
    expect(error.message).toContain('subset of input_tokens');
  });

  it('records a zero-valued unknown field instead of refusing the call', () => {
    const usage = normalizeUsage({ ...CHAT, future_tokens: 0 });
    expect(usage.dormantFields).toContain('future_tokens');
    expect(usage.totalTokens).toBe(1_200);
  });

  it('ignores non-numeric metadata entirely', () => {
    const usage = normalizeUsage({ ...CHAT, service_tier: 'default', model: 'test-model' });
    expect(usage.dormantFields).toHaveLength(0);
    expect(usage.totalTokens).toBe(1_200);
  });

  it('passes over fields the shape ignores with a stated reason', () => {
    const usage = normalizeUsage({
      prompt_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 400, text_tokens: 600 },
      completion_tokens: 200,
      completion_tokens_details: { rejected_prediction_tokens: 50 },
      total_tokens: 1_200,
    });
    expect(tokensForTier(usage, 'input_uncached')).toBe(600);
    expect(usage.totalTokens).toBe(1_200);
  });

  it('does not price a per-request charge as if it were tokens', () => {
    const usage = normalizeUsage({
      input_tokens: 2_000,
      cache_read_input_tokens: 0,
      output_tokens: 100,
      server_tool_use: { web_search_requests: 3 },
    });
    expect(usage.totalTokens).toBe(2_100);
    expect(usage.tiers.every((tier) => tier.tokens <= 2_000)).toBe(true);
  });
});

describe('tier placement', () => {
  it('emits a zero tier rather than dropping it, so reports keep a stable shape', () => {
    const usage = normalizeUsage(CHAT);
    expect(usage.tiers.map((tier) => tier.tier)).toEqual([
      'input_uncached',
      'cache_read',
      'input_audio',
      'output_text',
      'output_reasoning',
      'output_audio',
    ]);
    expect(tokensForTier(usage, 'input_audio')).toBe(0);
  });

  it('labels the residual with the field it was left over from', () => {
    const usage = normalizeUsage(CHAT);
    expect(usage.tiers[0]?.from).toBe('prompt_tokens (residual)');
    expect(usage.tiers[1]?.from).toBe('prompt_tokens_details.cached_tokens');
  });

  it('splits the output group as well as the input group', () => {
    const usage = normalizeUsage({
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 900,
      output_tokens_details: { reasoning_tokens: 700 },
      total_tokens: 1_000,
    });
    expect(tokensForTier(usage, 'output_text')).toBe(200);
    expect(tokensForTier(usage, 'output_reasoning')).toBe(700);
    expect(usage.output.billableTokens).toBe(900);
  });

  it('refuses reasoning tokens that exceed the completion count', () => {
    const error = catchError(() =>
      normalizeUsage({
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 500,
        output_tokens_details: { reasoning_tokens: 900 },
        total_tokens: 600,
      }),
    );
    expect(error.code).toBe('basisContradiction');
    expect(error.message).toContain('output');
  });

  it('handles an all-cached call, where the residual is exactly zero', () => {
    const usage = normalizeUsage({
      prompt_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 1_000 },
      completion_tokens: 10,
      total_tokens: 1_010,
    });
    expect(tokensForTier(usage, 'input_uncached')).toBe(0);
    expect(tokensForTier(usage, 'cache_read')).toBe(1_000);
  });

  it('handles a call with no usage at all', () => {
    const usage = normalizeUsage({
      prompt_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens: 0,
      total_tokens: 0,
    });
    expect(usage.totalTokens).toBe(0);
    expect(usage.conservation.witnessChecked).toBe(true);
  });

  it('carries the shape id on the result, so a charge can be traced to a declaration', () => {
    expect(normalizeUsage(CHAT).shapeId).toBe('openai.chat.v1');
  });

  it('accepts an explicit shape object as well as an id', () => {
    expect(normalizeUsage(CHAT, { shape: 'openai.chat.v1' }).totalTokens).toBe(1_200);
  });

  it('skips the witness check when the provider omits the field', () => {
    const usage = normalizeUsage({
      prompt_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens: 200,
    });
    expect(usage.conservation.witnessChecked).toBe(false);
    expect(usage.totalTokens).toBe(1_200);
  });

  it('catches a witness that disagrees by an amount no tier explains', () => {
    const error = catchError(() => normalizeUsage({ ...CHAT, total_tokens: 1_207 }));
    expect(error.code).toBe('conservationFailed');
    expect(error.message).toContain('1207');
    expect(error.message).not.toContain('exactly the size of');
  });
});
