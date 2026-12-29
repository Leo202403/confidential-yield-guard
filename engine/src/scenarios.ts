import { FULL_RANGE } from './amm.ts';
import { missing, verified } from './measured.ts';
import type { PoolMarket, UserPlan } from './netEv.ts';

/**
 * Illustrative, synthetic scenarios for the demo. They are round numbers chosen to exercise
 * each verdict; they are NOT quotes of any real pool.
 */
export interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly story: string;
  readonly market: PoolMarket;
  readonly plan: UserPlan;
}

const stableMarket: PoolMarket = {
  nominalAprPct: verified(9.5, 'synthetic'),
  tvlUsd: verified(4_000_000, 'synthetic'),
  entryExitGasUsd: verified(0.6, 'synthetic'),
  roundTripSlippageBps: verified(4, 'synthetic'),
  rebalancesPer30d: verified(0, 'synthetic'),
  gasPerRebalanceUsd: missing('not needed: no rebalancing'),
  rebalanceSlippageBps: missing('not needed: no rebalancing'),
  annualVolatilityPct: verified(1.5, 'synthetic'),
};

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'stable-go',
    title: 'Deep stable pool, 90 days',
    story: 'Modest APR, deep liquidity, cheap BSC gas: the boring move that actually pays.',
    market: stableMarket,
    plan: { positionUsd: 25_000, horizonDays: 90, minProfitUsd: 150, range: FULL_RANGE, stressMovePct: 2 },
  },
  {
    id: 'hot-apr-no-go',
    title: 'Hot 180 % APR, thin pool, tight range',
    story:
      'The headline APR looks great, but your deposit dilutes a thin pool and a ±10 % range bleeds LVR and rebalance costs.',
    market: {
      nominalAprPct: verified(180, 'synthetic'),
      tvlUsd: verified(60_000, 'synthetic'),
      entryExitGasUsd: verified(1.2, 'synthetic'),
      roundTripSlippageBps: verified(60, 'synthetic'),
      rebalancesPer30d: verified(6, 'synthetic'),
      gasPerRebalanceUsd: verified(0.8, 'synthetic'),
      rebalanceSlippageBps: verified(35, 'synthetic'),
      annualVolatilityPct: verified(60, 'synthetic'),
    },
    plan: {
      positionUsd: 40_000,
      horizonDays: 30,
      minProfitUsd: 100,
      range: { lowerPct: -10, upperPct: 10 },
      stressMovePct: 20,
    },
  },
  {
    id: 'missing-gas',
    title: 'Same stable pool, gas fee unknown',
    story: 'Nobody measured exit gas yet. A naive tool would plug in 0; the guard refuses.',
    market: { ...stableMarket, entryExitGasUsd: missing('not measured') },
    plan: { positionUsd: 25_000, horizonDays: 90, minProfitUsd: 150, range: FULL_RANGE, stressMovePct: 2 },
  },
];
