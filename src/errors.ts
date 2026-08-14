/**
 * One error type for the whole module, carrying a machine-readable code.
 *
 * A single class rather than a hierarchy because callers of a billing
 * normalizer nearly always do the same thing with every failure: refuse to
 * bill the call and page a human. The code exists so that the two failures
 * with different operational meanings can be told apart without parsing
 * prose. `unclaimedField` and `basisContradiction` mean the shape does not
 * describe the endpoint and someone has to update a declaration.
 * `conservationFailed` means the arithmetic the provider reported does not
 * close, which is either a provider bug or a corrupted record.
 */
export type UsageErrorCode =
  /** A shape declaration is internally inconsistent and cannot be used. */
  | 'badShape'
  /** No registered shape matches, or the named shape does not exist. */
  | 'unknownShape'
  /** More than one shape matches, and they disagree about the basis. */
  | 'ambiguousShape'
  /** The payload is not an object, or a token count is not a whole number. */
  | 'malformedPayload'
  /** A field the shape requires is absent from the payload. */
  | 'missingField'
  /** The declared basis produces a negative quantity, so it is wrong. */
  | 'basisContradiction'
  /** The tiers do not re-sum to an independently reported total. */
  | 'conservationFailed'
  /** The payload carries a token field the shape does not account for. */
  | 'unclaimedField'
  /** A rate is negative, not finite, or finer than one nanodollar. */
  | 'badRate'
  /** A tier present in the usage has no rate in the rate card. */
  | 'missingRate';

export class UsageBasisError extends Error {
  constructor(
    message: string,
    readonly code: UsageErrorCode,
  ) {
    super(message);
    this.name = 'UsageBasisError';
  }
}

/** Render a path for humans. Kept in one place so messages agree with options. */
export function pathText(path: readonly string[]): string {
  return path.join('.');
}
