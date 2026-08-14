import { UsageBasisError, pathText } from './errors.js';
import {
  BUILTIN_SHAPES,
  claimedPaths,
  fieldOwner,
  resolveShape,
  type Basis,
  type ComponentSpec,
  type Group,
  type GroupSpec,
  type TierKind,
  type UsageShape,
} from './shapes.js';

/** A quantity that a rate may be attached to, with the field it came from. */
export interface TierQuantity {
  readonly tier: TierKind;
  readonly group: Group;
  readonly tokens: number;
  /** The payload path this quantity was read from, or the anchor it was left over from. */
  readonly from: string;
}

export interface GroupBreakdown {
  readonly group: Group;
  readonly anchorPath: string;
  readonly anchorTokens: number;
  readonly basis: Basis;
  /**
   * What the provider bills this group from once every component is placed.
   *
   * For an inclusive group this equals the anchor. For an exclusive group it is
   * the anchor plus the components that sit outside it, which is the number the
   * two shapes disagree about and the reason a single adapter cannot be right
   * for both.
   */
  readonly billableTokens: number;
  readonly tiers: readonly TierQuantity[];
}

/** Which conservation legs actually ran, so a caller can insist on the strong one. */
export interface ConservationReport {
  readonly legs: readonly string[];
  readonly witnessPath?: string;
  readonly witnessTokens?: number;
  readonly witnessChecked: boolean;
}

export interface NormalizedUsage {
  readonly shapeId: string;
  readonly input: GroupBreakdown;
  readonly output: GroupBreakdown;
  /** Every tier from both groups, in a stable order, disjoint by construction. */
  readonly tiers: readonly TierQuantity[];
  readonly totalTokens: number;
  readonly conservation: ConservationReport;
  /**
   * Numeric fields the shape does not claim that happened to be zero here.
   *
   * A zero cannot change a price, so refusing the payload over one would reject
   * calls that are perfectly priceable. Reporting them instead gives an early
   * warning: the field is already arriving, and the day it turns nonzero the
   * strict check fires.
   */
  readonly dormantFields: readonly string[];
}

export interface NormalizeOptions {
  /** Name or object of the shape to use. Omit to detect from discriminator fields. */
  readonly shape?: string | UsageShape;
  /** Candidate shapes for detection. Defaults to the built-ins. */
  readonly shapes?: readonly UsageShape[];
  /**
   * Refuse a payload whose shape has no independent total to check against.
   *
   * Off by default because Anthropic's Messages payload has no such field and
   * refusing it outright would be useless. On, for callers who would rather not
   * bill at all than bill from a basis that nothing verified.
   */
  readonly requireWitness?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * Read a token count at a path.
 *
 * `undefined` and `null` both mean absent, because providers routinely send
 * `"prompt_tokens_details": null` for a call with no details rather than
 * omitting the key, and treating that as malformed would reject good payloads.
 * Everything else that is not a whole non-negative number is refused rather
 * than coerced: `"8000"` from a JSON parser that kept large integers as strings
 * is a real situation with a real answer, and `Number("8000")` guesses at it.
 */
function readCount(
  payload: Record<string, unknown>,
  path: readonly string[],
  shapeId: string,
): { present: boolean; value: number } {
  let cursor: unknown = payload;
  const walked: string[] = [];
  for (const key of path) {
    if (cursor === undefined || cursor === null) return { present: false, value: 0 };
    const record = asRecord(cursor);
    if (record === undefined) {
      throw new UsageBasisError(
        `Reading "${pathText(path)}" for shape "${shapeId}" ran into a non-object at "${pathText(walked)}", which holds ${describe(cursor)}. A usage payload has to be a plain nested object of counts for the tiers to be readable at all. Check that you passed the usage object itself rather than the whole response envelope.`,
        'malformedPayload',
      );
    }
    cursor = record[key];
    walked.push(key);
  }
  if (cursor === undefined || cursor === null) return { present: false, value: 0 };
  if (typeof cursor !== 'number') {
    throw new UsageBasisError(
      `The field "${pathText(path)}" holds ${describe(cursor)} rather than a number, and shape "${shapeId}" reads it as a token count. This module will not coerce it, because a count arriving as a string usually means the transport preserved a value that did not fit a double, and converting it silently would turn a precision problem into a wrong bill. Fix the payload upstream so the field is a number.`,
      'malformedPayload',
    );
  }
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new UsageBasisError(
      `The field "${pathText(path)}" holds ${String(cursor)}, which is not a whole non-negative token count. Tokens are counted, not measured, so a fraction, a negative, an infinity, or a value past 2^53 means the number was computed or transported wrongly. Refusing here keeps a broken count from being multiplied by a rate and shipped as a charge.`,
      'malformedPayload',
    );
  }
  return { present: true, value: cursor };
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (typeof value === 'object') return 'an object';
  return `the ${typeof value} ${String(value)}`;
}

function hasPath(payload: Record<string, unknown>, path: readonly string[]): boolean {
  let cursor: unknown = payload;
  for (const key of path) {
    const record = asRecord(cursor);
    if (record === undefined) return false;
    cursor = record[key];
  }
  return cursor !== undefined && cursor !== null;
}

/** Every numeric leaf in the payload, as dotted paths. Arrays are not descended into. */
function numericLeaves(
  value: unknown,
  prefix: readonly string[],
  out: Array<{ path: string; value: number }>,
): void {
  const record = asRecord(value);
  if (record === undefined) return;
  for (const key of Object.keys(record)) {
    const child = record[key];
    const path = [...prefix, key];
    if (typeof child === 'number') {
      out.push({ path: pathText(path), value: child });
    } else {
      numericLeaves(child, path, out);
    }
  }
}

/**
 * Pick the shape a payload belongs to from the fields it carries.
 *
 * Detection is deliberately unable to answer for a payload that carries no
 * cache field at all. Such a payload prices identically under either basis
 * today, so guessing would look harmless, and that is the trap: the guess is
 * then already wired in on the day the same endpoint starts returning cache
 * counts, and nothing about the code changes to mark the moment it became
 * wrong.
 */
export function detectShape(
  payload: unknown,
  shapes: readonly UsageShape[] = BUILTIN_SHAPES,
): UsageShape {
  const record = asRecord(payload);
  if (record === undefined) {
    throw new UsageBasisError(
      `A usage payload has to be a plain object of token counts, and this one is ${describe(payload)}. Pass the provider's usage object, for example response.usage, rather than the whole response or a JSON string.`,
      'malformedPayload',
    );
  }
  const matched = shapes.filter((shape) =>
    shape.discriminators.some((path) => hasPath(record, path)),
  );
  if (matched.length === 0) {
    const hints = shapes
      .map((shape) => `${shape.id} (${shape.discriminators.map(pathText).join(' or ')})`)
      .join('; ');
    throw new UsageBasisError(
      `No usage shape recognises this payload, because it carries none of the fields that identify one. The whole point of a shape is to declare whether a cached count sits inside or outside the reported input count, and a payload with no cache fields at all is priced the same either way, which makes a guess look correct right up until that endpoint starts returning cache counts. Name the shape explicitly with the shape option. The candidates and the fields that would have selected them are: ${hints}.`,
      'unknownShape',
    );
  }
  const first = matched[0];
  if (first === undefined) throw new Error('unreachable');
  if (matched.length > 1) {
    const detail = matched
      .map((shape) => `${shape.id} (input basis ${shape.input.basis})`)
      .join(', ');
    throw new UsageBasisError(
      `This payload matches more than one usage shape: ${detail}. That normally means a gateway merged two providers' accounting into one object, and the shapes disagree about whether the cached tokens are already counted inside the input count. Choosing either one prices the other provider's fields wrongly, so this module will not choose. Pass the shape explicitly, or define a shape that describes the merged payload and gives each field its own basis.`,
      'ambiguousShape',
    );
  }
  return first;
}

interface PlacedComponent {
  readonly spec: ComponentSpec;
  readonly basis: Basis;
  /** The component's full quantity, which its subdivisions partition rather than add to. */
  readonly total: number;
  readonly tiers: readonly TierQuantity[];
}

function placeComponent(
  payload: Record<string, unknown>,
  shape: UsageShape,
  group: Group,
  spec: ComponentSpec,
  groupBasis: Basis,
): PlacedComponent {
  const basis = spec.basis ?? groupBasis;
  const parent = readCount(payload, spec.path, shape.id);
  const subs = spec.subdivisions ?? [];
  const present = subs.filter((sub) => hasPath(payload, sub.path));

  // A subdivision list that no payload field fills means the provider did not
  // break this count down, not that the count is zero. Falling back to the
  // parent tier keeps the quantity billable instead of dropping it.
  if (subs.length === 0 || present.length === 0) {
    return {
      spec,
      basis,
      total: parent.value,
      tiers: [
        { tier: spec.tier, group, tokens: parent.value, from: pathText(spec.path) },
      ],
    };
  }

  const parts: TierQuantity[] = [];
  let sum = 0;
  for (const sub of subs) {
    const read = readCount(payload, sub.path, shape.id);
    sum += read.value;
    parts.push({ tier: sub.tier, group, tokens: read.value, from: pathText(sub.path) });
  }
  // The breakdown partitions the parent. Adding both is the second most common
  // way to double charge a cache write, right after adding a cached subset to
  // its own container, and the two mistakes are indistinguishable in a total.
  if (sum !== parent.value) {
    const detail = parts
      .map((part) => `${part.from} = ${part.tokens}`)
      .join(', ');
    throw new UsageBasisError(
      `Shape "${shape.id}" splits "${pathText(spec.path)}" into lifetimes that must partition it exactly, but the parts sum to ${sum} tokens while the parent reports ${parent.value}. The parts were ${detail}. A split that does not close means either a lifetime this shape does not know about is in play or the payload is corrupt, and pricing it either way would charge a cache write at the wrong multiple of the base rate. Add the missing lifetime to the shape, or reject this record.`,
      'conservationFailed',
    );
  }
  return { spec, basis, total: parent.value, tiers: parts };
}

function normalizeGroup(
  payload: Record<string, unknown>,
  shape: UsageShape,
  group: Group,
  spec: GroupSpec,
): GroupBreakdown {
  const anchor = readCount(payload, spec.anchor, shape.id);
  if (!anchor.present) {
    throw new UsageBasisError(
      `Shape "${shape.id}" expects the ${group} group's headline count at "${pathText(spec.anchor)}", and this payload does not have it. That field is what the residual tier is computed from, so without it there is no way to tell how much of the ${group} was charged at the full rate. Check that the payload came from the endpoint this shape describes.`,
      'missingField',
    );
  }

  const placed = spec.components.map((component) =>
    placeComponent(payload, shape, group, component, spec.basis),
  );

  let inside = 0;
  let outside = 0;
  for (const component of placed) {
    if (component.basis === 'inclusive') inside += component.total;
    else outside += component.total;
  }

  const residual = anchor.value - inside;
  if (residual < 0) {
    const named = placed
      .filter((component) => component.basis === 'inclusive' && component.total > 0)
      .map((component) => `${pathText(component.spec.path)} = ${component.total}`)
      .join(' + ');
    throw new UsageBasisError(
      `Shape "${shape.id}" declares the ${group} group inclusive, meaning ${named || 'its components'} are already counted inside "${pathText(spec.anchor)}" = ${anchor.value}. Taking them out leaves ${residual} tokens for the "${spec.residualTier}" tier, and a negative quantity has no price. The basis is wrong for this payload: these counts sit outside the anchor, not inside it, which is how the other major payload shape reports them. Route this payload to a shape whose ${group} basis is exclusive, or fix the declaration if the provider changed its accounting.`,
      'basisContradiction',
    );
  }

  const tiers: TierQuantity[] = [
    {
      tier: spec.residualTier,
      group,
      tokens: residual,
      from: `${pathText(spec.anchor)} (residual)`,
    },
  ];
  for (const component of placed) tiers.push(...component.tiers);

  const billableTokens = anchor.value + outside;
  const summed = tiers.reduce((total, tier) => total + tier.tokens, 0);
  // Structural, not a payload check: it can only fail if the placement above is
  // wrong. It stays in because the cost of the bug it catches is a wrong bill,
  // and a wrong bill is found months later by an accountant rather than here.
  if (summed !== billableTokens) {
    throw new UsageBasisError(
      `The ${group} tiers of shape "${shape.id}" sum to ${summed} tokens but the group bills from ${billableTokens}. The tiers are meant to partition that quantity exactly, so this gap is a bug in cache-tier-basis rather than a problem with the payload. Please report it with the payload that produced it.`,
      'conservationFailed',
    );
  }

  return {
    group,
    anchorPath: pathText(spec.anchor),
    anchorTokens: anchor.value,
    basis: spec.basis,
    billableTokens,
    tiers,
  };
}

/**
 * Explain a witness gap in terms of the field most likely to have caused it.
 *
 * A bare "expected 10000, got 18000" sends the reader to the arithmetic. Naming
 * the tier whose size is exactly the gap sends them to the basis declaration,
 * which is where the mistake actually is.
 */
function diagnoseGap(gap: number, tiers: readonly TierQuantity[]): string {
  const culprit = tiers.find((tier) => tier.tokens === Math.abs(gap) && tier.tokens > 0);
  if (culprit === undefined) return '';
  return ` The gap is exactly the size of "${culprit.from}" (${culprit.tokens} tokens), so that field is very likely being counted on the wrong side of its anchor: inside it when the shape says outside, or the reverse.`;
}

/**
 * Turn a provider usage payload into disjoint, priceable tiers.
 *
 * Nothing here multiplies by a rate. The point of the split is that it can be
 * checked before money is involved, because every failure mode of the naive
 * version produces a plausible number rather than an exception.
 */
export function normalizeUsage(payload: unknown, options: NormalizeOptions = {}): NormalizedUsage {
  const record = asRecord(payload);
  if (record === undefined) {
    throw new UsageBasisError(
      `A usage payload has to be a plain object of token counts, and this one is ${describe(payload)}. Pass the provider's usage object, for example response.usage, rather than the whole response or a JSON string.`,
      'malformedPayload',
    );
  }
  const shape =
    options.shape === undefined
      ? detectShape(record, options.shapes)
      : resolveShape(options.shape);

  const claimed = new Set(claimedPaths(shape));
  const leaves: Array<{ path: string; value: number }> = [];
  numericLeaves(record, [], leaves);
  const dormant: string[] = [];
  for (const leaf of leaves) {
    if (claimed.has(leaf.path)) continue;
    if (leaf.value === 0) {
      dormant.push(leaf.path);
      continue;
    }
    const owner = fieldOwner(leaf.path);
    if (owner !== undefined) {
      throw new UsageBasisError(
        `The payload carries "${leaf.path}" with ${leaf.value} tokens, and shape "${shape.id}" does not account for it. That field belongs to ${owner.shape}, where ${owner.basisNote}. Either the payload came from a different endpoint than the shape describes, or a gateway merged two providers' accounting into one object. Pricing it under this shape would leave those tokens off the bill entirely. Route the payload to the shape that matches its endpoint, or define a shape for the merged payload that gives every field an explicit basis.`,
        'unclaimedField',
      );
    }
    throw new UsageBasisError(
      `The payload carries the numeric field "${leaf.path}" with the value ${leaf.value}, and shape "${shape.id}" neither reads it nor lists it as ignored. An unclaimed number is either a quantity that will silently vanish from the bill or one that is already counted inside another field, and nothing in the payload says which. Declare it as a component with an explicit basis, or add it to the shape's ignore list with a reason that says why it costs nothing.`,
      'unclaimedField',
    );
  }

  const input = normalizeGroup(record, shape, 'input', shape.input);
  const output = normalizeGroup(record, shape, 'output', shape.output);
  const tiers = [...input.tiers, ...output.tiers];
  const totalTokens = input.billableTokens + output.billableTokens;

  const legs = [`input tiers partition ${input.billableTokens}`, `output tiers partition ${output.billableTokens}`];
  let witnessTokens: number | undefined;
  let witnessChecked = false;
  if (shape.totalWitness !== undefined) {
    const witness = readCount(record, shape.totalWitness, shape.id);
    if (witness.present) {
      witnessTokens = witness.value;
      witnessChecked = true;
      if (witness.value !== totalTokens) {
        const gap = totalTokens - witness.value;
        throw new UsageBasisError(
          `Shape "${shape.id}" splits this payload into ${totalTokens} billable tokens, but the payload independently reports "${pathText(shape.totalWitness)}" as ${witness.value}, a difference of ${gap}.${diagnoseGap(gap, tiers)} This is the check that catches a basis mistake which produces no negative number and no exception: every field is present, every type is right, and the bill is simply several times too large. Correct the basis of the group that owns that field, or if the provider genuinely changed its accounting, update the shape and its fixtures together.`,
          'conservationFailed',
        );
      }
      legs.push(`total matches ${pathText(shape.totalWitness)} at ${witness.value}`);
    }
  }
  if (options.requireWitness && !witnessChecked) {
    throw new UsageBasisError(
      `You asked for an independently reported total, and shape "${shape.id}" did not supply one for this payload. Without it, a basis declared the wrong way round is only caught when it drives a tier negative, so a payload where the cached count is smaller than the reported input count would be priced too low and nothing would say so. Either accept that risk by leaving requireWitness off, or use an endpoint that reports a total for the call.`,
      'conservationFailed',
    );
  }

  return {
    shapeId: shape.id,
    input,
    output,
    tiers,
    totalTokens,
    conservation: {
      legs,
      ...(shape.totalWitness === undefined ? {} : { witnessPath: pathText(shape.totalWitness) }),
      ...(witnessTokens === undefined ? {} : { witnessTokens }),
      witnessChecked,
    },
    dormantFields: dormant,
  };
}

/** Total tokens landing on one tier. Zero when the tier is not present. */
export function tokensForTier(usage: NormalizedUsage, tier: TierKind): number {
  return usage.tiers
    .filter((quantity) => quantity.tier === tier)
    .reduce((total, quantity) => total + quantity.tokens, 0);
}
