import { describe, expect, it } from 'vitest';
import {
  ANTHROPIC_MESSAGES_V1,
  BUILTIN_SHAPES,
  OPENAI_CHAT_V1,
  UsageBasisError,
  claimedPaths,
  defineShape,
  detectShape,
  explainShape,
  resolveShape,
  shapeTiers,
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

describe('defineShape refuses a declaration that cannot price anything', () => {
  const OK_GROUP = {
    anchor: ['out'],
    residualTier: 'output_text',
    basis: 'inclusive',
    components: [],
  } as const;

  it('rejects an empty id', () => {
    const error = catchError(() =>
      defineShape({
        id: '',
        input: { anchor: ['in'], residualTier: 'input_uncached', basis: 'inclusive', components: [] },
        output: OK_GROUP,
        ignore: [],
        discriminators: [['in']],
      }),
    );
    expect(error.code).toBe('badShape');
  });

  it('rejects a group with no anchor field', () => {
    const error = catchError(() =>
      defineShape({
        id: 'test.no-anchor',
        input: { anchor: [], residualTier: 'input_uncached', basis: 'inclusive', components: [] },
        output: OK_GROUP,
        ignore: [],
        discriminators: [['in']],
      }),
    );
    expect(error.code).toBe('badShape');
    expect(error.message).toContain('anchor');
  });

  it('rejects two fields in one group mapping to the same tier', () => {
    const error = catchError(() =>
      defineShape({
        id: 'test.dup-tier',
        input: {
          anchor: ['in'],
          residualTier: 'input_uncached',
          basis: 'inclusive',
          components: [
            { path: ['a'], tier: 'cache_read' },
            { path: ['b'], tier: 'cache_read' },
          ],
        },
        output: OK_GROUP,
        ignore: [],
        discriminators: [['in']],
      }),
    );
    expect(error.code).toBe('badShape');
    expect(error.message).toContain('cache_read');
  });

  it('rejects a component that collides with the residual tier', () => {
    const error = catchError(() =>
      defineShape({
        id: 'test.residual-collision',
        input: {
          anchor: ['in'],
          residualTier: 'input_uncached',
          basis: 'inclusive',
          components: [{ path: ['a'], tier: 'input_uncached' }],
        },
        output: OK_GROUP,
        ignore: [],
        discriminators: [['in']],
      }),
    );
    expect(error.code).toBe('badShape');
  });

  it('rejects a path read twice, since the quantity would be billed twice', () => {
    const error = catchError(() =>
      defineShape({
        id: 'test.dup-path',
        input: {
          anchor: ['in'],
          residualTier: 'input_uncached',
          basis: 'inclusive',
          components: [{ path: ['shared'], tier: 'cache_read' }],
        },
        output: {
          anchor: ['out'],
          residualTier: 'output_text',
          basis: 'inclusive',
          components: [{ path: ['shared'], tier: 'output_audio' }],
        },
        ignore: [],
        discriminators: [['in']],
      }),
    );
    expect(error.code).toBe('badShape');
    expect(error.message).toContain('shared');
  });

  it('rejects a shape with no discriminators', () => {
    const error = catchError(() =>
      defineShape({
        id: 'test.no-discriminators',
        input: { anchor: ['in'], residualTier: 'input_uncached', basis: 'inclusive', components: [] },
        output: OK_GROUP,
        ignore: [],
        discriminators: [],
      }),
    );
    expect(error.code).toBe('badShape');
  });

  it('counts a subdivided component through its parts, not its parent', () => {
    const tiers = shapeTiers(ANTHROPIC_MESSAGES_V1);
    expect(tiers).toContain('cache_write_5m');
    expect(tiers).toContain('cache_write_1h');
    expect(tiers.filter((tier) => tier === 'cache_write_5m')).toHaveLength(1);
  });

  it('claims the ignore list as read, so ignored fields do not trip the strict check', () => {
    const paths = claimedPaths(OPENAI_CHAT_V1);
    expect(paths).toContain('prompt_tokens_details.text_tokens');
    expect(paths).toContain('total_tokens');
  });
});

describe('resolveShape', () => {
  it('finds a built-in by id', () => {
    expect(resolveShape('anthropic.messages.v1').id).toBe('anthropic.messages.v1');
  });

  it('passes a shape object straight through', () => {
    expect(resolveShape(OPENAI_CHAT_V1)).toBe(OPENAI_CHAT_V1);
  });

  it('lists the known ids when the name is wrong', () => {
    const error = catchError(() => resolveShape('openai.chat.v2'));
    expect(error.code).toBe('unknownShape');
    expect(error.message).toContain('anthropic.messages.v1');
  });
});

describe('detectShape', () => {
  it('selects the chat shape from prompt_tokens_details', () => {
    expect(
      detectShape({ prompt_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } }).id,
    ).toBe('openai.chat.v1');
  });

  it('selects the responses shape from input_tokens_details', () => {
    expect(detectShape({ input_tokens: 1, input_tokens_details: { cached_tokens: 0 } }).id).toBe(
      'openai.responses.v1',
    );
  });

  it('selects the Anthropic shape from a cache field', () => {
    expect(detectShape({ input_tokens: 1, cache_read_input_tokens: 0 }).id).toBe(
      'anthropic.messages.v1',
    );
  });

  it('refuses a payload with no cache fields rather than guessing a basis', () => {
    const error = catchError(() => detectShape({ input_tokens: 2_000, output_tokens: 100 }));
    expect(error.code).toBe('unknownShape');
    expect(error.message).toContain('shape option');
  });

  it('refuses a gateway payload that carries both providers accounting', () => {
    const error = catchError(() =>
      detectShape({
        prompt_tokens: 10_000,
        prompt_tokens_details: { cached_tokens: 8_000 },
        cache_read_input_tokens: 8_000,
        completion_tokens: 100,
      }),
    );
    expect(error.code).toBe('ambiguousShape');
    expect(error.message).toContain('inclusive');
    expect(error.message).toContain('exclusive');
  });

  it('refuses a payload that is not an object', () => {
    expect(catchError(() => detectShape('{"input_tokens":1}')).code).toBe('malformedPayload');
    expect(catchError(() => detectShape(null)).code).toBe('malformedPayload');
    expect(catchError(() => detectShape([1, 2])).code).toBe('malformedPayload');
  });

  it('accepts a restricted candidate list', () => {
    const shapes = BUILTIN_SHAPES.filter((shape) => shape.id === 'anthropic.messages.v1');
    const error = catchError(() =>
      detectShape({ prompt_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } }, shapes),
    );
    expect(error.code).toBe('unknownShape');
  });
});

describe('explainShape', () => {
  it('states the basis of each group', () => {
    const text = explainShape('anthropic.messages.v1');
    expect(text).toContain('input: anchor input_tokens (basis exclusive)');
    expect(text).toContain('cache_creation.ephemeral_1h_input_tokens -> cache_write_1h');
  });

  it('surfaces the reason a field is ignored, so the ignore can be argued with', () => {
    const text = explainShape(OPENAI_CHAT_V1);
    expect(text).toContain('ignored prompt_tokens_details.text_tokens');
    expect(text).toContain('count the same tokens twice');
  });

  it('names the witness field when the shape has one', () => {
    expect(explainShape('openai.responses.v1')).toContain('witness: total_tokens');
    expect(explainShape('anthropic.messages.v1')).not.toContain('witness:');
  });
});
