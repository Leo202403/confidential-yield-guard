import { describe, expect, it } from 'vitest';

import {
  FULL_RANGE,
  SCENARIOS,
  evaluate,
  fromInput,
  impermanentLoss,
  concentrationFactor,
  missing,
  missingFields,
  verified,
  type PoolMarket,
  type UserPlan,
} from '../src/index.ts';

const market: PoolMarket = {
  nominalAprPct: verified(10),
  tvlUsd: verified(1_000_000),
  entryExitGasUsd: verified(1),
  roundTripSlippageBps: verified(10),
  rebalancesPer30d: verified(0),
  gasPerRebalanceUsd: missing(),
  rebalanceSlippageBps: missing(),
  annualVolatilityPct: verified(0),
};
const plan: UserPlan = { positionUsd: 10_000, horizonDays: 365, minProfitUsd: 0, range: FULL_RANGE, stressMovePct: 10 };

function evaluated(m: PoolMarket, p: UserPlan) {
  const r = evaluate(m, p);
  if (r.kind !== 'evaluated') throw new Error(`expected evaluation, got errors: ${r.errors.join('; ')}`);
  return r;
}

describe('net EV arithmetic', () => {
  it('matches a hand computation (dilution, gas, slippage)', () => {
    const r = evaluated(market, plan);
    if (r.verdict === 'INSUFFICIENT_DATA') throw new Error('unexpected');
    const dilution = 1_000_000 / 1_010_000;
    const gross = 10_000 * 0.1 * dilution; // 1 year
    expect(r.breakdown.grossYieldUsd).toBeCloseTo(gross, 9);
    expect(r.breakdown.entryExitSlippageUsd).toBeCloseTo(10, 9);
    expect(r.breakdown.netEvUsd).toBeCloseTo(gross - 1 - 10, 9);
    expect(r.verdict).toBe('GO');
  });

  it('sensitivity: breakeven APR really is the breakeven', () => {
    const r = evaluated(market, { ...plan, minProfitUsd: 300 });
    if (r.verdict === 'INSUFFICIENT_DATA') throw new Error('unexpected');
    const at = evaluated({ ...market, nominalAprPct: verified(r.sensitivity.breakevenAprPct) }, { ...plan, minProfitUsd: 300 });
    if (at.verdict === 'INSUFFICIENT_DATA') throw new Error('unexpected');
    expect(at.sensitivity.marginUsd).toBeCloseTo(0, 6);
  });

  it('sensitivity: breakeven horizon is the first day that clears the threshold', () => {
    const p = { ...plan, minProfitUsd: 50 };
    const r = evaluated(market, p);
    if (r.verdict === 'INSUFFICIENT_DATA') throw new Error('unexpected');
    const d = r.sensitivity.breakevenHorizonDays;
    expect(d).not.toBeNull();
    expect(evaluated(market, { ...p, horizonDays: d! }).verdict).toBe('GO');
    expect(evaluated(market, { ...p, horizonDays: d! - 1 }).verdict).toBe('NO_GO');
  });

  it('LVR uses σ²/8 for full range', () => {
    const r = evaluated({ ...market, annualVolatilityPct: verified(40) }, plan);
    if (r.verdict === 'INSUFFICIENT_DATA') throw new Error('unexpected');
    expect(r.breakdown.lvrUsd).toBeCloseTo(10_000 * (0.4 * 0.4) / 8, 9);
  });
});

describe('verdicts', () => {
  it('rejects negative expectancy (NO_GO), never GO', () => {
    const r = evaluated({ ...market, roundTripSlippageBps: verified(1_500) }, plan);
    expect(r.verdict).toBe('NO_GO');
    expect(r.reasons.join(' ')).toMatch(/negative expectancy/);
  });

  it('rejects positive-but-below-threshold EV', () => {
    const r = evaluated(market, { ...plan, minProfitUsd: 5_000 });
    expect(r.verdict).toBe('NO_GO');
    expect(r.reasons.join(' ')).toMatch(/below your/);
  });

  it('enforces the optional stress cap', () => {
    const r = evaluated(market, { ...plan, stressMovePct: 90, maxStressLossUsd: 100 });
    expect(r.verdict).toBe('NO_GO');
    expect(r.reasons.join(' ')).toMatch(/stress/);
  });

  it('the three demo scenarios produce GO, NO_GO and INSUFFICIENT_DATA', () => {
    expect(SCENARIOS.map((s) => evaluated(s.market, s.plan).verdict)).toEqual(['GO', 'NO_GO', 'INSUFFICIENT_DATA']);
  });
});

describe('fail-closed: missing is never zero', () => {
  it('missing gas → INSUFFICIENT_DATA, while verified 0 gas → evaluated', () => {
    expect(evaluated({ ...market, entryExitGasUsd: missing() }, plan).verdict).toBe('INSUFFICIENT_DATA');
    expect(evaluated({ ...market, entryExitGasUsd: verified(0) }, plan).verdict).toBe('GO');
  });

  it('a blank form field parses to missing, not 0', () => {
    expect(fromInput('')).toEqual({ status: 'missing', reason: 'left blank' });
    expect(fromInput('   ')).toEqual({ status: 'missing', reason: 'left blank' });
    expect(fromInput(undefined).status).toBe('missing');
    expect(fromInput('0')).toEqual({ status: 'verified', value: 0 });
  });

  it('rebalance cost fields become required as soon as rebalances are not a verified 0', () => {
    expect(missingFields(market)).toEqual([]);
    expect(missingFields({ ...market, rebalancesPer30d: verified(2) })).toEqual(['gas per rebalance', 'rebalance slippage']);
    expect(missingFields({ ...market, rebalancesPer30d: missing() })).toEqual([
      'rebalances per 30d',
      'gas per rebalance',
      'rebalance slippage',
    ]);
  });

  it('each required field, when missing, blocks the verdict', () => {
    const required: (keyof PoolMarket)[] = [
      'nominalAprPct',
      'tvlUsd',
      'entryExitGasUsd',
      'roundTripSlippageBps',
      'rebalancesPer30d',
      'annualVolatilityPct',
    ];
    for (const k of required) {
      const r = evaluated({ ...market, [k]: missing() }, plan);
      expect(r.verdict, k).toBe('INSUFFICIENT_DATA');
      expect(r).not.toHaveProperty('breakdown');
    }
  });
});

describe('invalid input (error state)', () => {
  const bad: [string, PoolMarket, UserPlan][] = [
    ['NaN APR', { ...market, nominalAprPct: verified(Number.NaN) }, plan],
    ['Infinity TVL', { ...market, tvlUsd: verified(Number.POSITIVE_INFINITY) }, plan],
    ['zero TVL', { ...market, tvlUsd: verified(0) }, plan],
    ['negative gas', { ...market, entryExitGasUsd: verified(-1) }, plan],
    ['slippage > 100 %', { ...market, roundTripSlippageBps: verified(10_001) }, plan],
    ['zero position', market, { ...plan, positionUsd: 0 }],
    ['NaN position', market, { ...plan, positionUsd: Number.NaN }],
    ['fractional horizon', market, { ...plan, horizonDays: 1.5 }],
    ['horizon 0', market, { ...plan, horizonDays: 0 }],
    ['negative min profit', market, { ...plan, minProfitUsd: -1 }],
    ['inverted range', market, { ...plan, range: { lowerPct: 5, upperPct: 10 } }],
    ['stress 100 %', market, { ...plan, stressMovePct: 100 }],
  ];
  for (const [name, m, p] of bad) {
    it(`rejects ${name}`, () => {
      const r = evaluate(m, p);
      expect(r.kind).toBe('invalid');
    });
  }
  it('a parse error (e.g. "abc") is invalid, not missing', () => {
    const r = evaluate({ ...market, entryExitGasUsd: fromInput('abc') }, plan);
    expect(r.kind).toBe('invalid');
  });
});

describe('AMM maths', () => {
  it('full-range IL equals the classic 2√r/(1+r) − 1', () => {
    for (const move of [-50, -10, 10, 100, 300]) {
      const r = 1 + move / 100;
      expect(impermanentLoss(FULL_RANGE, move)).toBeCloseTo((2 * Math.sqrt(r)) / (1 + r) - 1, 12);
    }
  });
  it('concentrated ranges lose more than full range for the same move', () => {
    expect(impermanentLoss({ lowerPct: -10, upperPct: 10 }, 8)).toBeLessThan(impermanentLoss(FULL_RANGE, 8));
  });
  it('concentration factor: full = 1, tighter = larger', () => {
    expect(concentrationFactor(FULL_RANGE)).toBe(1);
    expect(concentrationFactor({ lowerPct: -5, upperPct: 5 })).toBeGreaterThan(concentrationFactor({ lowerPct: -20, upperPct: 20 }));
  });
});

describe('blind-review regressions (R1): numeric fail-closed', () => {
  // A pool that must lose money: 0 % APR and 500 USD gas.
  const losing: PoolMarket = { ...market, nominalAprPct: verified(0), entryExitGasUsd: verified(500) };

  it('micro range [-1e-15 %, +1e-15 %] with 0 % volatility is rejected, never GO (was 0·∞ = NaN → GO)', () => {
    const r = evaluate(losing, { ...plan, range: { lowerPct: -1e-15, upperPct: 1e-15 } });
    expect(r.kind).toBe('invalid');
    if (r.kind === 'invalid') expect(r.errors.join(' ')).toMatch(/range bounds/);
  });

  it('1e307-scale inputs are rejected as out of bounds, never GO (was ∞ − ∞ = NaN → GO)', () => {
    const huge: PoolMarket = {
      ...market,
      nominalAprPct: verified(500),
      tvlUsd: verified(1e307),
      entryExitGasUsd: verified(1e308),
    };
    const r = evaluate(huge, { ...plan, positionUsd: 1e307 });
    expect(r.kind).toBe('invalid');
  });

  it('1e305 position is rejected (front-end used to throw RangeError on it)', () => {
    expect(evaluate(market, { ...plan, positionUsd: 1e305 }).kind).toBe('invalid');
    expect(evaluate(market, { ...plan, minProfitUsd: 1e305 }).kind).toBe('invalid');
  });

  it('values at the documented bound (1e15) still evaluate to a finite verdict', () => {
    const r = evaluate({ ...market, tvlUsd: verified(1e15) }, { ...plan, positionUsd: 1e15, minProfitUsd: 1e15 });
    expect(r.kind).toBe('evaluated');
    if (r.kind === 'evaluated' && r.verdict !== 'INSUFFICIENT_DATA') expect(Number.isFinite(r.sensitivity.marginUsd)).toBe(true);
  });

  it('a range just inside the separation limit is accepted and finite', () => {
    const r = evaluate(market, { ...plan, range: { lowerPct: -1e-6, upperPct: 1e-6 }, minProfitUsd: 0 });
    expect(r.kind).toBe('evaluated');
  });
});
