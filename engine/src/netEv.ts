import { annualLvrFraction, concentrationFactor, isFullRange, stressImpermanentLoss, type PriceRange } from './amm.ts';
import { isVerified, type Measured } from './measured.ts';

/** Fraction of the position a single re-centering swap trades (≈ half the inventory). */
export const REBALANCE_SWAP_FRACTION = 0.5;
export const MAX_HORIZON_DAYS = 3650;
/** Upper bound for any USD amount or market value: keeps every float product far from overflow. */
export const MAX_INPUT_VALUE = 1e15;
/** Minimum distance of a concentrated-range bound from the current price, in % (avoids 1/0 in c). */
export const MIN_RANGE_SEPARATION_PCT = 1e-7;

/** Pool-level facts. Every one is a Measured value: missing is never treated as zero. */
export interface PoolMarket {
  /** Fee + reward APR currently observed, % per year (before your own dilution). */
  readonly nominalAprPct: Measured;
  readonly tvlUsd: Measured;
  /** Gas for entering AND exiting, USD, round trip. */
  readonly entryExitGasUsd: Measured;
  /** Price impact + fees for entering AND exiting, bps of position, round trip. */
  readonly roundTripSlippageBps: Measured;
  /** Expected re-centering rebalances per 30 days (0 is a legal verified value). */
  readonly rebalancesPer30d: Measured;
  /** Gas per rebalance, USD. Only required when rebalances > 0. */
  readonly gasPerRebalanceUsd: Measured;
  /** Slippage per rebalance swap, bps of swapped notional. Only required when rebalances > 0. */
  readonly rebalanceSlippageBps: Measured;
  /** Annualised volatility of the pair price, % (drives LVR). */
  readonly annualVolatilityPct: Measured;
}

/** The user's own plan. These are choices, not measurements, so they are plain numbers. */
export interface UserPlan {
  readonly positionUsd: number;
  readonly horizonDays: number;
  readonly minProfitUsd: number;
  readonly range: PriceRange;
  /** Symmetric price move for the IL stress test, %. */
  readonly stressMovePct: number;
  /** Optional hard cap on (stress IL − net EV). Absent = not enforced (it is a preference). */
  readonly maxStressLossUsd?: number;
}

export type Verdict = 'GO' | 'NO_GO' | 'INSUFFICIENT_DATA';

export interface Breakdown {
  readonly effectiveAprPct: number;
  readonly dilutionFactor: number;
  readonly grossYieldUsd: number;
  readonly entryExitGasUsd: number;
  readonly entryExitSlippageUsd: number;
  readonly rebalanceGasUsd: number;
  readonly rebalanceSlippageUsd: number;
  readonly lvrUsd: number;
  readonly totalCostUsd: number;
  readonly netEvUsd: number;
  readonly concentrationFactor: number;
  readonly stressIlPct: number;
  readonly stressIlUsd: number;
  /** netEv + stress IL (stress IL is negative): what you keep if the stress move happens. */
  readonly stressNetUsd: number;
}

export interface Sensitivity {
  /** Nominal APR at which net EV exactly equals the profit threshold. */
  readonly breakevenAprPct: number;
  /** Shortest horizon reaching the threshold, or null if per-day carry is ≤ 0 (never). */
  readonly breakevenHorizonDays: number | null;
  /** Largest round-trip slippage still meeting the threshold (≤ 0 means: not viable even at 0). */
  readonly maxRoundTripSlippageBps: number;
  readonly marginUsd: number;
}

export type Evaluation =
  | { readonly kind: 'invalid'; readonly errors: readonly string[] }
  | {
      readonly kind: 'evaluated';
      readonly verdict: 'INSUFFICIENT_DATA';
      readonly missing: readonly string[];
      readonly reasons: readonly string[];
    }
  | {
      readonly kind: 'evaluated';
      readonly verdict: 'GO' | 'NO_GO';
      readonly missing: readonly [];
      readonly reasons: readonly string[];
      readonly breakdown: Breakdown;
      readonly sensitivity: Sensitivity;
    };

const LABELS: Record<keyof PoolMarket, string> = {
  nominalAprPct: 'nominal APR',
  tvlUsd: 'pool TVL',
  entryExitGasUsd: 'entry/exit gas',
  roundTripSlippageBps: 'round-trip slippage',
  rebalancesPer30d: 'rebalances per 30d',
  gasPerRebalanceUsd: 'gas per rebalance',
  rebalanceSlippageBps: 'rebalance slippage',
  annualVolatilityPct: 'annual volatility',
};

function finite(n: number): boolean {
  return typeof n === 'number' && Number.isFinite(n);
}

function validatePlan(plan: UserPlan, errors: string[]): void {
  if (!finite(plan.positionUsd) || plan.positionUsd <= 0) errors.push('position size must be a finite number > 0');
  else if (plan.positionUsd > MAX_INPUT_VALUE) errors.push(`position size cannot exceed ${MAX_INPUT_VALUE.toExponential()} USD`);
  if (!Number.isInteger(plan.horizonDays) || plan.horizonDays < 1 || plan.horizonDays > MAX_HORIZON_DAYS)
    errors.push(`horizon must be a whole number of days in [1, ${MAX_HORIZON_DAYS}]`);
  if (!finite(plan.minProfitUsd) || plan.minProfitUsd < 0) errors.push('minimum profit must be a finite number ≥ 0');
  else if (plan.minProfitUsd > MAX_INPUT_VALUE) errors.push(`minimum profit cannot exceed ${MAX_INPUT_VALUE.toExponential()} USD`);
  if (!finite(plan.stressMovePct) || plan.stressMovePct < 0 || plan.stressMovePct >= 100)
    errors.push('stress move must be in [0, 100) %');
  if (
    plan.maxStressLossUsd !== undefined &&
    (!finite(plan.maxStressLossUsd) || plan.maxStressLossUsd < 0 || plan.maxStressLossUsd > MAX_INPUT_VALUE)
  )
    errors.push(`max stress loss must be in [0, ${MAX_INPUT_VALUE.toExponential()}] USD when set`);
  const r = plan.range;
  if (!isFullRange(r)) {
    if (!finite(r.lowerPct) || r.lowerPct <= -100 || r.lowerPct >= 0) errors.push('range lower bound must be in (-100, 0) %');
    if (!finite(r.upperPct) || r.upperPct <= 0) errors.push('range upper bound must be a finite number > 0 %');
    // In IEEE-754, 1 ± 1e-17 === 1: bounds that close to the price make the concentration factor 1/0.
    if (
      (finite(r.lowerPct) && r.lowerPct < 0 && r.lowerPct > -MIN_RANGE_SEPARATION_PCT) ||
      (finite(r.upperPct) && r.upperPct > 0 && r.upperPct < MIN_RANGE_SEPARATION_PCT) ||
      (finite(r.upperPct) && r.upperPct > MAX_INPUT_VALUE)
    )
      errors.push(`range bounds must be at least ${MIN_RANGE_SEPARATION_PCT} % from the current price and finite`);
  }
}

/** Bounds for verified market values. A verified value outside them is invalid input, not missing. */
function validateMarket(m: PoolMarket, errors: string[]): void {
  for (const key of Object.keys(LABELS) as (keyof PoolMarket)[]) {
    const f = m[key];
    if (!isVerified(f)) continue;
    if (!finite(f.value)) errors.push(`${LABELS[key]} must be a finite number`);
    else if (f.value < 0) errors.push(`${LABELS[key]} cannot be negative`);
    else if (f.value > MAX_INPUT_VALUE) errors.push(`${LABELS[key]} cannot exceed ${MAX_INPUT_VALUE.toExponential()}`);
  }
  if (isVerified(m.tvlUsd) && finite(m.tvlUsd.value) && m.tvlUsd.value === 0)
    errors.push('pool TVL is 0: an APR quoted on an empty pool is undefined');
  if (isVerified(m.roundTripSlippageBps) && m.roundTripSlippageBps.value > 10_000)
    errors.push('round-trip slippage cannot exceed 10000 bps');
  if (isVerified(m.rebalanceSlippageBps) && m.rebalanceSlippageBps.value > 10_000)
    errors.push('rebalance slippage cannot exceed 10000 bps');
}

/** Which required fields are missing. Rebalance cost fields are required only if rebalances > 0 (or unknown). */
export function missingFields(m: PoolMarket): string[] {
  const required: (keyof PoolMarket)[] = [
    'nominalAprPct',
    'tvlUsd',
    'entryExitGasUsd',
    'roundTripSlippageBps',
    'rebalancesPer30d',
    'annualVolatilityPct',
  ];
  const rebalancesKnownZero = isVerified(m.rebalancesPer30d) && m.rebalancesPer30d.value === 0;
  if (!rebalancesKnownZero) required.push('gasPerRebalanceUsd', 'rebalanceSlippageBps');
  return required.filter((k) => !isVerified(m[k])).map((k) => LABELS[k]);
}

function v(m: Measured): number {
  if (!isVerified(m)) throw new Error('internal: read of a missing field');
  return m.value;
}

/** Evaluate a planned LP entry. Pure, deterministic, no I/O. */
export function evaluate(market: PoolMarket, plan: UserPlan): Evaluation {
  const errors: string[] = [];
  validatePlan(plan, errors);
  validateMarket(market, errors);
  if (errors.length > 0) return { kind: 'invalid', errors };

  const miss = missingFields(market);
  if (miss.length > 0) {
    return {
      kind: 'evaluated',
      verdict: 'INSUFFICIENT_DATA',
      missing: miss,
      reasons: [`fail-closed: ${miss.join(', ')} not verified — refusing to assume 0`],
    };
  }

  const P = plan.positionUsd;
  const D = plan.horizonDays;
  const apr = v(market.nominalAprPct) / 100;
  const tvl = v(market.tvlUsd);
  const n30 = v(market.rebalancesPer30d);
  const rebalances = (n30 * D) / 30;
  const gasRebal = n30 === 0 ? 0 : v(market.gasPerRebalanceUsd);
  const slipRebal = n30 === 0 ? 0 : v(market.rebalanceSlippageBps);

  const dilutionFactor = tvl / (tvl + P);
  const effApr = apr * dilutionFactor;
  const grossYieldUsd = (P * effApr * D) / 365;
  const entryExitGasUsd = v(market.entryExitGasUsd);
  const entryExitSlippageUsd = (P * v(market.roundTripSlippageBps)) / 10_000;
  const rebalanceGasUsd = rebalances * gasRebal;
  const rebalanceSlippageUsd = rebalances * P * REBALANCE_SWAP_FRACTION * (slipRebal / 10_000);
  const lvrUsd = (P * annualLvrFraction(v(market.annualVolatilityPct), plan.range) * D) / 365;
  const totalCostUsd = entryExitGasUsd + entryExitSlippageUsd + rebalanceGasUsd + rebalanceSlippageUsd + lvrUsd;
  const netEvUsd = grossYieldUsd - totalCostUsd;

  const il = stressImpermanentLoss(plan.range, plan.stressMovePct);
  const stressIlUsd = P * il;
  const stressNetUsd = netEvUsd + stressIlUsd;

  // Sensitivity (closed form; every term is linear in the solved-for variable).
  const fixed = entryExitGasUsd + entryExitSlippageUsd;
  const perDay = (P * effApr) / 365 - (rebalanceGasUsd + rebalanceSlippageUsd + lvrUsd) / D;
  const breakevenAprPct = (((plan.minProfitUsd + totalCostUsd) * 365) / (P * D * dilutionFactor)) * 100;
  const breakevenHorizonDays = perDay > 0 ? Math.ceil((plan.minProfitUsd + fixed) / perDay) : null;
  const maxRoundTripSlippageBps =
    ((grossYieldUsd - (totalCostUsd - entryExitSlippageUsd) - plan.minProfitUsd) / P) * 10_000;
  const marginUsd = netEvUsd - plan.minProfitUsd;

  // Hard guard: any non-finite intermediate is an error, never a verdict (NaN < 0 is false in JS).
  const numbers = [
    dilutionFactor, effApr, grossYieldUsd, entryExitGasUsd, entryExitSlippageUsd, rebalanceGasUsd,
    rebalanceSlippageUsd, lvrUsd, totalCostUsd, netEvUsd, il, stressIlUsd, stressNetUsd,
    breakevenAprPct, maxRoundTripSlippageBps, marginUsd,
  ];
  if (!numbers.every(Number.isFinite) || (breakevenHorizonDays !== null && !Number.isFinite(breakevenHorizonDays))) {
    return { kind: 'invalid', errors: ['numerical overflow in net-EV calculation: refusing to decide'] };
  }

  const reasons: string[] = [];
  // Fail-closed: GO only on a positively established margin.
  let verdict: 'GO' | 'NO_GO' = marginUsd >= 0 ? 'GO' : 'NO_GO';
  if (verdict === 'NO_GO') {
    reasons.push(
      netEvUsd < 0
        ? `negative expectancy: net EV ${netEvUsd.toFixed(2)} USD after all costs`
        : `net EV ${netEvUsd.toFixed(2)} USD is below your ${plan.minProfitUsd.toFixed(2)} USD threshold`,
    );
  }
  if (plan.maxStressLossUsd !== undefined && stressNetUsd < -plan.maxStressLossUsd) {
    verdict = 'NO_GO';
    reasons.push(
      `stress: a ±${plan.stressMovePct}% move leaves ${stressNetUsd.toFixed(2)} USD, beyond your −${plan.maxStressLossUsd.toFixed(2)} USD cap`,
    );
  }
  if (verdict === 'GO') reasons.push(`net EV ${netEvUsd.toFixed(2)} USD clears the threshold by ${marginUsd.toFixed(2)} USD`);

  return {
    kind: 'evaluated',
    verdict,
    missing: [],
    reasons,
    breakdown: {
      effectiveAprPct: effApr * 100,
      dilutionFactor,
      grossYieldUsd,
      entryExitGasUsd,
      entryExitSlippageUsd,
      rebalanceGasUsd,
      rebalanceSlippageUsd,
      lvrUsd,
      totalCostUsd,
      netEvUsd,
      concentrationFactor: concentrationFactor(plan.range),
      stressIlPct: il * 100,
      stressIlUsd,
      stressNetUsd,
    },
    sensitivity: { breakevenAprPct, breakevenHorizonDays, maxRoundTripSlippageBps, marginUsd },
  };
}
