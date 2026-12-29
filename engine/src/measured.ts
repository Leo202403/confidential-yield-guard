/**
 * A measured input is either a value someone actually verified, or explicitly missing.
 *
 * The whole point of this type: a missing fee is NOT a zero fee. A verified 0 is legal
 * (e.g. a gas-sponsored pool), but nothing in this package ever coerces `missing` to 0.
 */
export type Measured =
  | { readonly status: 'verified'; readonly value: number; readonly source?: string }
  | { readonly status: 'missing'; readonly reason?: string };

export function verified(value: number, source?: string): Measured {
  return source === undefined ? { status: 'verified', value } : { status: 'verified', value, source };
}

export function missing(reason?: string): Measured {
  return reason === undefined ? { status: 'missing' } : { status: 'missing', reason };
}

export function isVerified(m: Measured): m is Extract<Measured, { status: 'verified' }> {
  return m.status === 'verified';
}

/**
 * Parse a raw form value into a Measured. Empty / whitespace-only means *missing*,
 * never 0. Anything that is not a finite number is reported as a parse error by the
 * caller (it becomes a verified NaN here and is rejected by validation).
 */
export function fromInput(raw: string | null | undefined): Measured {
  if (raw === null || raw === undefined) return missing('not provided');
  const trimmed = raw.trim();
  if (trimmed === '') return missing('left blank');
  return verified(Number(trimmed));
}
