import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  FULL_RANGE,
  MAX_AMOUNT,
  UNIT,
  evaluate,
  gateMaxIntermediate,
  missing,
  onchainGate,
  toOnchainProfile,
  verified,
  type Measured,
  type PoolMarket,
  type PriceRange,
  type UserPlan,
} from '../src/index.ts';

const KEYS: (keyof PoolMarket)[] = [
  'nominalAprPct',
  'tvlUsd',
  'entryExitGasUsd',
  'roundTripSlippageBps',
  'rebalancesPer30d',
  'gasPerRebalanceUsd',
  'rebalanceSlippageBps',
  'annualVolatilityPct',
];

const range: fc.Arbitrary<PriceRange> = fc.oneof(
  fc.constant(FULL_RANGE),
  fc.record({
    lowerPct: fc.double({ min: -90, max: -1, noNaN: true }),
    upperPct: fc.double({ min: 1, max: 300, noNaN: true }),
  }),
);

const marketArb: fc.Arbitrary<PoolMarket> = fc.record({
  nominalAprPct: fc.double({ min: 0, max: 500, noNaN: true }).map((x) => verified(x)),
  tvlUsd: fc.double({ min: 1_000, max: 5e8, noNaN: true }).map((x) => verified(x)),
  entryExitGasUsd: fc.double({ min: 0, max: 50, noNaN: true }).map((x) => verified(x)),
  roundTripSlippageBps: fc.double({ min: 0, max: 300, noNaN: true }).map((x) => verified(x)),
  rebalancesPer30d: fc.integer({ min: 0, max: 10 }).map((x) => verified(x)),
  gasPerRebalanceUsd: fc.double({ min: 0, max: 5, noNaN: true }).map((x) => verified(x)),
  rebalanceSlippageBps: fc.double({ min: 0, max: 100, noNaN: true }).map((x) => verified(x)),
  annualVolatilityPct: fc.double({ min: 0, max: 120, noNaN: true }).map((x) => verified(x)),
});

/** Position sizes in whole token base units, so engine USD and on-chain units are exactly equal. */
const planArb: fc.Arbitrary<UserPlan> = fc.record({
  positionUsd: fc.bigInt({ min: 1n, max: 5_000_000n * UNIT }).map((u) => Number(u) / Number(UNIT)),
  horizonDays: fc.integer({ min: 1, max: 730 }),
  minProfitUsd: fc.double({ min: 0, max: 50_000, noNaN: true }),
  range,
  stressMovePct: fc.double({ min: 0, max: 80, noNaN: true }),
});

describe('property: fail-closed', () => {
  it('removing any required field never yields GO or NO_GO', () => {
    fc.assert(
      fc.property(marketArb, planArb, fc.subarray(KEYS, { minLength: 1 }), (m, p, drop) => {
        const holed = { ...m } as Record<keyof PoolMarket, Measured>;
        for (const k of drop) holed[k] = missing();
        const r = evaluate(holed as PoolMarket, p);
        if (r.kind !== 'evaluated') return true;
        const onlyOptionalDropped =
          drop.every((k) => k === 'gasPerRebalanceUsd' || k === 'rebalanceSlippageBps') &&
          m.rebalancesPer30d.status === 'verified' &&
          m.rebalancesPer30d.value === 0;
        return onlyOptionalDropped ? r.verdict !== 'INSUFFICIENT_DATA' : r.verdict === 'INSUFFICIENT_DATA';
      }),
      { numRuns: 400 },
    );
  });

  it('a verdict of GO always means margin ≥ 0', () => {
    fc.assert(
      fc.property(marketArb, planArb, (m, p) => {
        const r = evaluate(m, p);
        if (r.kind !== 'evaluated' || r.verdict !== 'GO') return true;
        return r.sensitivity.marginUsd >= 0 && r.breakdown.netEvUsd >= p.minProfitUsd;
      }),
      { numRuns: 500 },
    );
  });

  it('more cost never turns NO_GO into GO (monotonicity in slippage and gas)', () => {
    fc.assert(
      fc.property(marketArb, planArb, fc.double({ min: 0, max: 100, noNaN: true }), (m, p, extra) => {
        const base = evaluate(m, p);
        const worse = evaluate(
          {
            ...m,
            roundTripSlippageBps: verified((m.roundTripSlippageBps as { value: number }).value + extra),
            entryExitGasUsd: verified((m.entryExitGasUsd as { value: number }).value + extra),
          },
          p,
        );
        if (base.kind !== 'evaluated' || worse.kind !== 'evaluated') return true;
        return !(base.verdict === 'NO_GO' && worse.verdict === 'GO');
      }),
      { numRuns: 400 },
    );
  });
});

describe('property: on-chain integer gate is a conservative image of the engine', () => {
  it('integer gate passes ⇒ float engine says net ≥ threshold', () => {
    fc.assert(
      fc.property(marketArb, planArb, (m, p) => {
        const r = evaluate(m, p);
        if (r.kind !== 'evaluated' || r.verdict === 'INSUFFICIENT_DATA') return true;
        const prof = toOnchainProfile(m, p.range);
        const amount = BigInt(Math.round(p.positionUsd * Number(UNIT)));
        const minProfit = BigInt(Math.ceil(p.minProfitUsd * Number(UNIT)));
        if (!onchainGate(prof, p.horizonDays, amount, minProfit)) return true;
        // tiny float tolerance (1e-9 relative to the position)
        return r.breakdown.netEvUsd - p.minProfitUsd >= -1e-9 * Math.max(1, p.positionUsd);
      }),
      { numRuns: 1500 },
    );
  });

  it('integer gate is not needlessly strict: a comfortable float margin always passes on chain', () => {
    fc.assert(
      fc.property(marketArb, planArb, (m, p) => {
        const r = evaluate(m, p);
        if (r.kind !== 'evaluated' || r.verdict === 'INSUFFICIENT_DATA') return true;
        const prof = toOnchainProfile(m, p.range);
        const amount = BigInt(Math.round(p.positionUsd * Number(UNIT)));
        const minProfit = BigInt(Math.ceil(p.minProfitUsd * Number(UNIT)));
        // Rounding budget: 1 bps APR floor + 1 bps slippage ceil + 2 bps/yr running-cost ceils,
        // TVL floor (≤ 1 unit), a few units of gas/threshold ceil.
        const P = p.positionUsd;
        const years = p.horizonDays / 365;
        const budget = P * (1e-4 * years + 1e-4 + 2e-4 * years) + 1e-5 * (3 + p.horizonDays / 30);
        if (r.sensitivity.marginUsd <= budget * 1.01 + 1e-9) return true;
        return onchainGate(prof, p.horizonDays, amount, minProfit);
      }),
      { numRuns: 1500 },
    );
  });

  it('no 128-bit overflow for any in-bounds input', () => {
    const TWO_128 = 2n ** 128n;
    fc.assert(
      fc.property(
        fc.record({
          aprBps: fc.bigInt({ min: 0n, max: 1_000_000n }),
          tvlUnits: fc.bigInt({ min: 1n, max: 2n ** 50n }),
          roundTripSlippageBps: fc.bigInt({ min: 0n, max: 10_000n }),
          runBpsPerYear: fc.bigInt({ min: 0n, max: 1_000_000n }),
          entryExitGasUnits: fc.bigInt({ min: 0n, max: 2n ** 42n }),
          rebalanceGasUnitsPer30d: fc.bigInt({ min: 0n, max: 2n ** 34n }),
        }),
        fc.integer({ min: 1, max: 3650 }),
        fc.bigInt({ min: 1n, max: MAX_AMOUNT }),
        fc.bigInt({ min: 0n, max: MAX_AMOUNT }),
        (prof, d, a, mp) => gateMaxIntermediate(prof, d, a, mp) < TWO_128,
      ),
      { numRuns: 2000 },
    );
    // and the explicit worst corner
    const worst = {
      aprBps: 1_000_000n,
      tvlUnits: 2n ** 50n,
      roundTripSlippageBps: 10_000n,
      runBpsPerYear: 1_000_000n,
      entryExitGasUnits: 2n ** 42n,
      rebalanceGasUnitsPer30d: 2n ** 34n,
    };
    expect(gateMaxIntermediate(worst, 3650, MAX_AMOUNT, MAX_AMOUNT) < TWO_128).toBe(true);
  });

  it('out-of-range encrypted amounts are rejected by the gate itself (wrap guard)', () => {
    const prof = toOnchainProfile(
      {
        nominalAprPct: verified(50),
        tvlUsd: verified(1e6),
        entryExitGasUsd: verified(0),
        roundTripSlippageBps: verified(0),
        rebalancesPer30d: verified(0),
        gasPerRebalanceUsd: missing(),
        rebalanceSlippageBps: missing(),
        annualVolatilityPct: verified(0),
      },
      FULL_RANGE,
    );
    expect(onchainGate(prof, 365, 0n, 0n)).toBe(false);
    expect(onchainGate(prof, 365, MAX_AMOUNT + 1n, 0n)).toBe(false);
    expect(onchainGate(prof, 365, 1_000n * UNIT, MAX_AMOUNT + 1n)).toBe(false);
    expect(onchainGate(prof, 365, 1_000n * UNIT, 0n)).toBe(true);
  });

  it('toOnchainProfile refuses missing data instead of zero-filling it', () => {
    expect(() =>
      toOnchainProfile(
        {
          nominalAprPct: verified(5),
          tvlUsd: verified(1e6),
          entryExitGasUsd: missing(),
          roundTripSlippageBps: verified(1),
          rebalancesPer30d: verified(0),
          gasPerRebalanceUsd: missing(),
          rebalanceSlippageBps: missing(),
          annualVolatilityPct: verified(1),
        },
        FULL_RANGE,
      ),
    ).toThrow(/fail-closed/);
  });
});

describe('property: extreme doubles never produce GO without a finite, non-negative margin (R1)', () => {
  it('holds for arbitrary doubles incl. NaN, ±∞, 1e308 and sub-normal ranges', () => {
    const anyNum = fc.oneof(
      fc.double(),
      fc.constantFrom(Number.NaN, Infinity, -Infinity, 1e308, 1e307, 1e305, 1e-15, -1e-15, 0),
    );
    fc.assert(
      fc.property(
        fc.array(anyNum, { minLength: 8, maxLength: 8 }),
        anyNum,
        anyNum,
        anyNum,
        anyNum,
        (mv, P, M, lo, hi) => {
          const m = Object.fromEntries(KEYS.map((k, i) => [k, verified(mv[i]!)])) as unknown as PoolMarket;
          const r = evaluate(m, {
            positionUsd: P,
            horizonDays: 30,
            minProfitUsd: M,
            range: { lowerPct: lo, upperPct: hi },
            stressMovePct: 10,
          });
          if (r.kind !== 'evaluated' || r.verdict !== 'GO') return true;
          return Number.isFinite(r.sensitivity.marginUsd) && r.sensitivity.marginUsd >= 0 && Number.isFinite(r.breakdown.netEvUsd);
        },
      ),
      { numRuns: 3000 },
    );
  });
});
