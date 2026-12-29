import { annualLvrFraction, type PriceRange } from './amm.ts';
import { isVerified } from './measured.ts';
import { missingFields, REBALANCE_SWAP_FRACTION, type PoolMarket } from './netEv.ts';

/**
 * Integer model enforced by `ConfidentialYieldGate.sol`. Keep the constants in lock-step with
 * the contract (the contract tests read them from the deployed contract and compare).
 *
 * Units: token base units with 6 decimals (1 unit = 1e-6 USD for a USD stablecoin); rates in bps.
 */
export const TOKEN_DECIMALS = 6;
export const UNIT = 10n ** BigInt(TOKEN_DECIMALS);
export const MAX_AMOUNT = 2n ** 44n; // ≈ 17.6M USD per intent
export const MAX_TVL_UNITS = 2n ** 50n; // ≈ 1.1B USD
export const MAX_APR_BPS = 1_000_000n; // 10,000 %
export const MAX_SLIPPAGE_BPS = 10_000n;
export const MAX_RUN_BPS_PER_YEAR = 1_000_000n;
export const MAX_ENTRY_EXIT_GAS_UNITS = 2n ** 42n;
export const MAX_REBALANCE_GAS_UNITS_PER_30D = 2n ** 34n;
export const MAX_HORIZON_DAYS_ONCHAIN = 3650;
export const BPS_YEAR = 10_000n * 365n; // 3,650,000

/** Public, curator-attested profile of one pool+strategy, as stored on chain. */
export interface OnchainProfile {
  readonly aprBps: bigint;
  readonly tvlUnits: bigint;
  readonly roundTripSlippageBps: bigint;
  /** LVR + rebalance slippage, bps of position per year (proportional to amount). */
  readonly runBpsPerYear: bigint;
  readonly entryExitGasUnits: bigint;
  readonly rebalanceGasUnitsPer30d: bigint;
}

function ceilBig(x: number): bigint {
  if (!Number.isFinite(x) || x < 0) throw new RangeError(`cannot map ${x} to an unsigned integer`);
  return BigInt(Math.ceil(x));
}
function floorBig(x: number): bigint {
  if (!Number.isFinite(x) || x < 0) throw new RangeError(`cannot map ${x} to an unsigned integer`);
  return BigInt(Math.floor(x));
}

/**
 * Map verified float market data to the on-chain integer profile. Conservative by
 * construction (no epsilon fudging): yield terms are floored, cost terms are ceiled, so the integer gate is never
 * more permissive than `evaluate()`. Refuses (throws) if any required field is missing —
 * the same fail-closed rule as the engine; the contract additionally enforces a knownMask.
 */
export function toOnchainProfile(market: PoolMarket, range: PriceRange): OnchainProfile {
  const miss = missingFields(market);
  if (miss.length > 0) throw new Error(`fail-closed: missing ${miss.join(', ')}`);
  const val = (k: keyof PoolMarket): number => {
    const f = market[k];
    return isVerified(f) ? f.value : 0; // only reached for fields proven optional below
  };
  const n30 = val('rebalancesPer30d');
  const rebalSlip = n30 === 0 ? 0 : val('rebalanceSlippageBps');
  const rebalGas = n30 === 0 ? 0 : val('gasPerRebalanceUsd');
  const lvrBps = annualLvrFraction(val('annualVolatilityPct'), range) * 10_000;
  const rebalBpsPerYear = n30 * (365 / 30) * REBALANCE_SWAP_FRACTION * rebalSlip;

  // Ceil each cost component separately (sum of ceils ≥ ceil of sum).
  const profile: OnchainProfile = {
    aprBps: floorBig(val('nominalAprPct') * 100),
    tvlUnits: floorBig(val('tvlUsd') * 10 ** TOKEN_DECIMALS),
    roundTripSlippageBps: ceilBig(val('roundTripSlippageBps')),
    runBpsPerYear: ceilBig(lvrBps) + ceilBig(rebalBpsPerYear),
    entryExitGasUnits: ceilBig(val('entryExitGasUsd') * 10 ** TOKEN_DECIMALS),
    rebalanceGasUnitsPer30d: ceilBig(n30 * rebalGas * 10 ** TOKEN_DECIMALS),
  };
  assertProfileInBounds(profile);
  return profile;
}

export function assertProfileInBounds(p: OnchainProfile): void {
  const checks: [bigint, bigint, string][] = [
    [p.aprBps, MAX_APR_BPS, 'aprBps'],
    [p.tvlUnits, MAX_TVL_UNITS, 'tvlUnits'],
    [p.roundTripSlippageBps, MAX_SLIPPAGE_BPS, 'roundTripSlippageBps'],
    [p.runBpsPerYear, MAX_RUN_BPS_PER_YEAR, 'runBpsPerYear'],
    [p.entryExitGasUnits, MAX_ENTRY_EXIT_GAS_UNITS, 'entryExitGasUnits'],
    [p.rebalanceGasUnitsPer30d, MAX_REBALANCE_GAS_UNITS_PER_30D, 'rebalanceGasUnitsPer30d'],
  ];
  for (const [value, max, name] of checks) {
    if (value < 0n || value > max) throw new RangeError(`${name}=${value} outside [0, ${max}]`);
  }
  if (p.tvlUnits === 0n) throw new RangeError('tvlUnits must be > 0');
}

export function usdToUnits(usd: number): bigint {
  return floorBig(usd * 10 ** TOKEN_DECIMALS);
}
export function usdToUnitsCeil(usd: number): bigint {
  return ceilBig(usd * 10 ** TOKEN_DECIMALS);
}

/** Fixed (amount-independent) cost over the horizon, exactly as the contract computes it. */
export function fixedCostUnits(p: OnchainProfile, horizonDays: number): bigint {
  const d = BigInt(horizonDays);
  return p.entryExitGasUnits + (p.rebalanceGasUnitsPer30d * d + 29n) / 30n;
}

/**
 * Exact BigInt mirror of the FHE inequality in ConfidentialYieldGate._gate():
 *
 *   A·apr·D·TVL ≥ (A·(slip·365 + run·D) + (fixed + M)·3,650,000) · (TVL + A)
 *   ∧ 0 < A ≤ MAX_AMOUNT ∧ M ≤ MAX_AMOUNT
 *
 * which is `gross − costs ≥ M` multiplied through by 1e4·365·(TVL+A) > 0.
 */
export function onchainGate(p: OnchainProfile, horizonDays: number, amount: bigint, minProfit: bigint): boolean {
  if (!(amount > 0n && amount <= MAX_AMOUNT && minProfit >= 0n && minProfit <= MAX_AMOUNT)) return false;
  const d = BigInt(horizonDays);
  const lhs = amount * p.aprBps * d * p.tvlUnits;
  const k = p.roundTripSlippageBps * 365n + p.runBpsPerYear * d;
  const rhs = (amount * k + (fixedCostUnits(p, horizonDays) + minProfit) * BPS_YEAR) * (p.tvlUnits + amount);
  return lhs >= rhs;
}

/** Largest intermediate value of the gate, to prove 128-bit FHE arithmetic cannot wrap. */
export function gateMaxIntermediate(p: OnchainProfile, horizonDays: number, amount: bigint, minProfit: bigint): bigint {
  const d = BigInt(horizonDays);
  const lhs = amount * p.aprBps * d * p.tvlUnits;
  const k = p.roundTripSlippageBps * 365n + p.runBpsPerYear * d;
  const rhs = (amount * k + (fixedCostUnits(p, horizonDays) + minProfit) * BPS_YEAR) * (p.tvlUnits + amount);
  return lhs > rhs ? lhs : rhs;
}
