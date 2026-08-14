import { UsageBasisError, pathText } from './errors.js';

/**
 * Whether a component quantity is contained in the group's anchor count or
 * sits outside it.
 *
 * This is the single fact that the field names refuse to tell you. OpenAI's
 * Responses API and Anthropic's Messages API both report a field literally
 * named `input_tokens`, and the cached count is a subset of it in one and
 * disjoint from it in the other. So the basis is declared per shape, never
 * inferred from a field name, and then checked.
 */
export type Basis = 'inclusive' | 'exclusive';

export type Group = 'input' | 'output';

/**
 * The disjoint quantities a price can be attached to.
 *
 * These are deliberately not provider field names. A tier is a thing you own
 * a rate for, and two providers reporting the same tier under different field
 * names must land on the same tier so that a cost comparison is meaningful.
 */
export type TierKind =
  /** Input tokens charged at the full input rate: a cache miss. */
  | 'input_uncached'
  /** Input tokens served from an existing cache entry, usually discounted. */
  | 'cache_read'
  /** Input tokens written into a short-lived cache entry, usually a premium. */
  | 'cache_write_5m'
  /** Input tokens written into a long-lived cache entry. */
  | 'cache_write_1h'
  /** Input tokens carried as audio, which almost never shares the text rate. */
  | 'input_audio'
  /** Output tokens that reached the caller as text. */
  | 'output_text'
  /** Output tokens spent on hidden reasoning, billed but not returned. */
  | 'output_reasoning'
  /** Output tokens synthesized as audio. */
  | 'output_audio';

/**
 * A breakdown of a component into finer tiers.
 *
 * Anthropic reports `cache_creation_input_tokens` and, when more than one
 * cache lifetime is in play, a `cache_creation` object splitting it by TTL.
 * The split is a partition of the parent, not an addition to it, so summing
 * all three fields double counts every cache write. Declaring the split as a
 * subdivision gives a third conservation leg: the parts must equal the parent
 * exactly, and a payload where they do not is not priceable.
 */
export interface Subdivision {
  readonly path: readonly string[];
  readonly tier: TierKind;
}

export interface ComponentSpec {
  readonly path: readonly string[];
  readonly tier: TierKind;
  /**
   * Overrides the group basis for this one component. Gateways that merge
   * two upstream payloads produce genuinely mixed groups, where one cache
   * field is a subset of the anchor and another is not.
   */
  readonly basis?: Basis;
  readonly subdivisions?: readonly Subdivision[];
}

export interface GroupSpec {
  /** The field the provider reports as this group's headline count. */
  readonly anchor: readonly string[];
  /** The tier the anchor's leftover quantity belongs to once components are removed. */
  readonly residualTier: TierKind;
  readonly basis: Basis;
  readonly components: readonly ComponentSpec[];
}

export interface IgnoredField {
  readonly path: readonly string[];
  /** Surfaced by `explainShape`, so an ignore can be argued with rather than trusted. */
  readonly reason: string;
}

export interface UsageShape {
  readonly id: string;
  readonly input: GroupSpec;
  readonly output: GroupSpec;
  /**
   * A field that independently reports the sum of both groups. This is the
   * only thing that can catch an exclusive payload read as inclusive, since
   * that mistake produces no negative quantity and no arithmetic complaint.
   */
  readonly totalWitness?: readonly string[];
  readonly ignore: readonly IgnoredField[];
  /** Fields whose presence identifies this shape during detection. */
  readonly discriminators: readonly (readonly string[])[];
}

/** Every tier a shape can ever emit, in a stable order. */
export function shapeTiers(shape: UsageShape): TierKind[] {
  const out: TierKind[] = [];
  for (const group of [shape.input, shape.output]) {
    out.push(group.residualTier);
    for (const component of group.components) {
      if (component.subdivisions && component.subdivisions.length > 0) {
        for (const sub of component.subdivisions) out.push(sub.tier);
      } else {
        out.push(component.tier);
      }
    }
  }
  return out;
}

/** Every payload path a shape reads or explicitly declines to read. */
export function claimedPaths(shape: UsageShape): string[] {
  const out: string[] = [];
  for (const group of [shape.input, shape.output]) {
    out.push(pathText(group.anchor));
    for (const component of group.components) {
      out.push(pathText(component.path));
      for (const sub of component.subdivisions ?? []) out.push(pathText(sub.path));
    }
  }
  for (const ignored of shape.ignore) out.push(pathText(ignored.path));
  if (shape.totalWitness) out.push(pathText(shape.totalWitness));
  return out;
}

/**
 * Validate a shape and return it.
 *
 * Two tiers landing on the same kind inside one group would make the emitted
 * tier list ambiguous: a rate card keyed by tier could not say which quantity
 * it was pricing, and a downstream sum would silently drop one of them. That
 * has to fail when the shape is written, not on the payload that first fills
 * both fields.
 */
export function defineShape(shape: UsageShape): UsageShape {
  if (shape.id.length === 0) {
    throw new UsageBasisError(
      'A usage shape needs a non-empty id, because the id is what error messages and normalized results use to name the declaration that produced them. Give the shape an id such as "acme.chat.v1".',
      'badShape',
    );
  }
  for (const [name, group] of [
    ['input', shape.input],
    ['output', shape.output],
  ] as const) {
    if (group.anchor.length === 0) {
      throw new UsageBasisError(
        `The ${name} group of shape "${shape.id}" declares no anchor field. Every group needs one field that the provider reports as its headline count, because the residual tier is defined relative to that field. Point the anchor at the field the provider bills from.`,
        'badShape',
      );
    }
    const seen = new Set<TierKind>();
    const tiers: TierKind[] = [group.residualTier];
    for (const component of group.components) {
      if (component.subdivisions && component.subdivisions.length > 0) {
        for (const sub of component.subdivisions) tiers.push(sub.tier);
      } else {
        tiers.push(component.tier);
      }
    }
    for (const tier of tiers) {
      if (seen.has(tier)) {
        throw new UsageBasisError(
          `The ${name} group of shape "${shape.id}" maps two different fields to the tier "${tier}". Tiers are the unit a rate is attached to, so two fields sharing one tier makes the priced quantity ambiguous and hides one of the two counts. Split them into distinct tiers, or combine the fields into one component.`,
          'badShape',
        );
      }
      seen.add(tier);
    }
  }
  const paths = claimedPaths(shape);
  const duplicates = paths.filter((p, i) => paths.indexOf(p) !== i);
  if (duplicates.length > 0) {
    throw new UsageBasisError(
      `Shape "${shape.id}" reads the path "${duplicates[0]}" more than once. Reading a field twice counts its quantity twice and inflates the bill by exactly that amount. Remove the duplicate declaration.`,
      'badShape',
    );
  }
  if (shape.discriminators.length === 0) {
    throw new UsageBasisError(
      `Shape "${shape.id}" declares no discriminators, so detectShape can never select it and it can only be used when the caller names it explicitly. Declare at least one field whose presence identifies this payload shape.`,
      'badShape',
    );
  }
  return shape;
}

/**
 * OpenAI Chat Completions. The cached count lives inside `prompt_tokens`.
 *
 * `prompt_tokens` is the number the provider bills the input side from, and
 * `prompt_tokens_details.cached_tokens` is a slice of it that was discounted.
 * Adding the two is the canonical overcharge.
 */
export const OPENAI_CHAT_V1 = defineShape({
  id: 'openai.chat.v1',
  input: {
    anchor: ['prompt_tokens'],
    residualTier: 'input_uncached',
    basis: 'inclusive',
    components: [
      { path: ['prompt_tokens_details', 'cached_tokens'], tier: 'cache_read' },
      { path: ['prompt_tokens_details', 'audio_tokens'], tier: 'input_audio' },
    ],
  },
  output: {
    anchor: ['completion_tokens'],
    residualTier: 'output_text',
    basis: 'inclusive',
    components: [
      { path: ['completion_tokens_details', 'reasoning_tokens'], tier: 'output_reasoning' },
      { path: ['completion_tokens_details', 'audio_tokens'], tier: 'output_audio' },
    ],
  },
  totalWitness: ['total_tokens'],
  ignore: [
    {
      path: ['prompt_tokens_details', 'text_tokens'],
      reason:
        'The text remainder of prompt_tokens, reported for convenience. It is already inside prompt_tokens and is what the residual tier computes, so reading it as a component would count the same tokens twice.',
    },
    {
      path: ['completion_tokens_details', 'accepted_prediction_tokens'],
      reason:
        'A breakdown of completion_tokens for predicted outputs. It is billed at the ordinary output rate and is already inside completion_tokens.',
    },
    {
      path: ['completion_tokens_details', 'rejected_prediction_tokens'],
      reason:
        'Prediction tokens that were discarded but still billed at the output rate. They are already inside completion_tokens, so pricing them separately would double charge them.',
    },
  ],
  discriminators: [['prompt_tokens'], ['prompt_tokens_details']],
});

/**
 * OpenAI Responses. The field is named `input_tokens`, and the cached count is
 * still a subset of it.
 *
 * This shape exists to make the trap concrete. The field name matches
 * Anthropic's exactly and the basis is the opposite, so any code that keys off
 * the name rather than the endpoint prices one of the two wrong.
 */
export const OPENAI_RESPONSES_V1 = defineShape({
  id: 'openai.responses.v1',
  input: {
    anchor: ['input_tokens'],
    residualTier: 'input_uncached',
    basis: 'inclusive',
    components: [{ path: ['input_tokens_details', 'cached_tokens'], tier: 'cache_read' }],
  },
  output: {
    anchor: ['output_tokens'],
    residualTier: 'output_text',
    basis: 'inclusive',
    components: [{ path: ['output_tokens_details', 'reasoning_tokens'], tier: 'output_reasoning' }],
  },
  totalWitness: ['total_tokens'],
  ignore: [],
  discriminators: [['input_tokens_details'], ['output_tokens_details']],
});

/**
 * Anthropic Messages. The cached counts sit outside `input_tokens`.
 *
 * `input_tokens` here is already the uncached remainder, so subtracting the
 * cache fields from it is the mirror-image bug: it drives the full-rate tier
 * negative on any call with a warm cache.
 *
 * The parent cache-write field is mapped to the 5 minute tier because that is
 * the lifetime a payload without the `cache_creation` breakdown refers to. If
 * a provider ever bills an undeclared default at another lifetime, this line
 * is the one that has to change, and the Known limitations section says so.
 */
export const ANTHROPIC_MESSAGES_V1 = defineShape({
  id: 'anthropic.messages.v1',
  input: {
    anchor: ['input_tokens'],
    residualTier: 'input_uncached',
    basis: 'exclusive',
    components: [
      { path: ['cache_read_input_tokens'], tier: 'cache_read' },
      {
        path: ['cache_creation_input_tokens'],
        tier: 'cache_write_5m',
        subdivisions: [
          { path: ['cache_creation', 'ephemeral_5m_input_tokens'], tier: 'cache_write_5m' },
          { path: ['cache_creation', 'ephemeral_1h_input_tokens'], tier: 'cache_write_1h' },
        ],
      },
    ],
  },
  output: {
    anchor: ['output_tokens'],
    residualTier: 'output_text',
    basis: 'exclusive',
    components: [],
  },
  ignore: [
    {
      path: ['server_tool_use', 'web_search_requests'],
      reason:
        'A count of server-side search requests, billed per request rather than per token. It is a real charge and this module cannot price it, because a tier here is a quantity of tokens. Add it to the invoice separately.',
    },
  ],
  discriminators: [['cache_read_input_tokens'], ['cache_creation_input_tokens'], ['cache_creation']],
});

export const BUILTIN_SHAPES: readonly UsageShape[] = [
  OPENAI_CHAT_V1,
  OPENAI_RESPONSES_V1,
  ANTHROPIC_MESSAGES_V1,
];

/**
 * Which shape owns a field, and what its basis means there.
 *
 * Used only to write a better error when a foreign field turns up. A stray
 * `cache_read_input_tokens` in an OpenAI payload is not a mystery field, it is
 * a specific mistake with a specific price consequence, and the message should
 * say which.
 */
const FIELD_OWNERS: Record<string, { shape: string; basisNote: string }> = {
  'cache_read_input_tokens': {
    shape: 'anthropic.messages.v1',
    basisNote: 'the cached count is disjoint from the reported input count',
  },
  'cache_creation_input_tokens': {
    shape: 'anthropic.messages.v1',
    basisNote: 'the cache write count is disjoint from the reported input count',
  },
  'cache_creation.ephemeral_5m_input_tokens': {
    shape: 'anthropic.messages.v1',
    basisNote: 'the cache write count is split by lifetime and the parts partition the parent',
  },
  'cache_creation.ephemeral_1h_input_tokens': {
    shape: 'anthropic.messages.v1',
    basisNote: 'the cache write count is split by lifetime and the parts partition the parent',
  },
  'prompt_tokens_details.cached_tokens': {
    shape: 'openai.chat.v1',
    basisNote: 'the cached count is a subset of prompt_tokens',
  },
  'input_tokens_details.cached_tokens': {
    shape: 'openai.responses.v1',
    basisNote: 'the cached count is a subset of input_tokens',
  },
  'prompt_tokens': {
    shape: 'openai.chat.v1',
    basisNote: 'the cached count is a subset of the reported input count',
  },
};

export function fieldOwner(path: string): { shape: string; basisNote: string } | undefined {
  return FIELD_OWNERS[path];
}

export function resolveShape(shape: string | UsageShape): UsageShape {
  if (typeof shape !== 'string') return shape;
  const found = BUILTIN_SHAPES.find((candidate) => candidate.id === shape);
  if (!found) {
    const known = BUILTIN_SHAPES.map((candidate) => candidate.id).join(', ');
    throw new UsageBasisError(
      `There is no built-in usage shape named "${shape}". A shape carries the basis declaration that says whether cached tokens are inside or outside the reported input count, and guessing it wrong changes the price of a cached call by several times. The built-in shapes are: ${known}. Pass one of those ids, or pass a shape object built with defineShape.`,
      'unknownShape',
    );
  }
  return found;
}

/** A human-readable rendering of a shape, for docs and for arguing with an ignore list. */
export function explainShape(shape: string | UsageShape): string {
  const resolved = resolveShape(shape);
  const lines: string[] = [`shape ${resolved.id}`];
  for (const [name, group] of [
    ['input', resolved.input],
    ['output', resolved.output],
  ] as const) {
    lines.push(`  ${name}: anchor ${pathText(group.anchor)} (basis ${group.basis})`);
    lines.push(`    residual -> ${group.residualTier}`);
    for (const component of group.components) {
      const basis = component.basis ?? group.basis;
      if (component.subdivisions && component.subdivisions.length > 0) {
        lines.push(`    ${pathText(component.path)} (${basis}) splits into:`);
        for (const sub of component.subdivisions) {
          lines.push(`      ${pathText(sub.path)} -> ${sub.tier}`);
        }
      } else {
        lines.push(`    ${pathText(component.path)} (${basis}) -> ${component.tier}`);
      }
    }
  }
  if (resolved.totalWitness) lines.push(`  witness: ${pathText(resolved.totalWitness)}`);
  for (const ignored of resolved.ignore) {
    lines.push(`  ignored ${pathText(ignored.path)}: ${ignored.reason}`);
  }
  return lines.join('\n');
}
