/**
 * Concentrated-liquidity (Uniswap-v3 style) position maths, from the public v3 whitepaper.
 * Prices are quote-per-base, the position is valued in quote.
 */

export interface PriceRange {
  /** Lower bound, as a % move from the current price (e.g. -10). Use -100 / Infinity for full range. */
  readonly lowerPct: number;
  /** Upper bound, as a % move from the current price (e.g. +10). */
  readonly upperPct: number;
}

export const FULL_RANGE: PriceRange = { lowerPct: -100, upperPct: Number.POSITIVE_INFINITY };

export function isFullRange(r: PriceRange): boolean {
  return r.lowerPct <= -100 && r.upperPct === Number.POSITIVE_INFINITY;
}

interface Bounds {
  readonly sa: number; // sqrt(Pa), 0 for full range
  readonly sb: number; // sqrt(Pb), Infinity for full range
}

function bounds(p0: number, r: PriceRange): Bounds {
  const pa = r.lowerPct <= -100 ? 0 : p0 * (1 + r.lowerPct / 100);
  const pb = r.upperPct === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : p0 * (1 + r.upperPct / 100);
  return { sa: Math.sqrt(pa), sb: Math.sqrt(pb) };
}

/** Token amounts (x base, y quote) held by liquidity L at price p. */
function amounts(L: number, p: number, b: Bounds): { x: number; y: number } {
  const s = Math.min(Math.max(Math.sqrt(p), b.sa), b.sb);
  const x = b.sb === Number.POSITIVE_INFINITY ? L / s : L * (1 / s - 1 / b.sb);
  const y = L * (s - b.sa);
  return { x: s >= b.sb ? 0 : x, y: s <= b.sa ? 0 : y };
}

/**
 * Impermanent loss of an LP position vs. holding the initial tokens, when the price moves
 * from p0 to p0 * (1 + movePct/100). Returns a non-positive fraction (e.g. -0.0057).
 */
export function impermanentLoss(range: PriceRange, movePct: number): number {
  const p0 = 1;
  const p1 = p0 * (1 + movePct / 100);
  if (!(p1 > 0)) return -1;
  const b = bounds(p0, range);
  const L = 1;
  const a0 = amounts(L, p0, b);
  const a1 = amounts(L, p1, b);
  const lp = a1.x * p1 + a1.y;
  const hodl = a0.x * p1 + a0.y;
  if (!(hodl > 0)) return 0;
  return Math.min(0, lp / hodl - 1);
}

/** Worst IL over a symmetric ±movePct stress. */
export function stressImpermanentLoss(range: PriceRange, movePct: number): number {
  const m = Math.min(Math.abs(movePct), 99.999);
  return Math.min(impermanentLoss(range, m), impermanentLoss(range, -m));
}

/**
 * Capital-efficiency factor of a concentrated range vs. full range:
 * c = 1 / (1 - (Pa/Pb)^(1/4)). Exact when the range is geometrically centred on the current
 * price; used here as an approximation for LVR scaling of asymmetric ranges. Full range → 1.
 */
export function concentrationFactor(range: PriceRange): number {
  if (isFullRange(range)) return 1;
  const pa = 1 + range.lowerPct / 100;
  const pb = 1 + range.upperPct / 100;
  return 1 / (1 - Math.pow(pa / pb, 0.25));
}

/**
 * Annualised loss-versus-rebalancing as a fraction of position value:
 * LVR ≈ σ²/8 for a constant-product pool (Milionis et al. 2022), scaled by concentration.
 */
export function annualLvrFraction(annualVolatilityPct: number, range: PriceRange): number {
  const sigma = annualVolatilityPct / 100;
  return ((sigma * sigma) / 8) * concentrationFactor(range);
}
