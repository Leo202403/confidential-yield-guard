import './styles.css';

import {
  FULL_RANGE,
  MAX_AMOUNT,
  SCENARIOS,
  UNIT,
  evaluate,
  fromInput,
  onchainGate,
  type Evaluation,
  type Measured,
  type OnchainProfile,
  type PoolMarket,
  type UserPlan,
} from '@yield-guard/engine';
import type { Address, Hex } from 'viem';

import { api, connectLocal, connectTestnet, loadDeployment, revertName, useAccount, userDecrypt, type OnchainProfileView, type Session } from './chain.ts';
import { esc, num, short, usd } from './format.ts';

// ------------------------------------------------------------------ form model

const MARKET_FIELDS: { key: keyof PoolMarket; label: string; unit: string; hint: string }[] = [
  { key: 'nominalAprPct', label: 'Nominal APR', unit: '%', hint: 'fees + rewards, before your dilution' },
  { key: 'tvlUsd', label: 'Pool TVL', unit: 'USD', hint: 'your deposit dilutes this' },
  { key: 'entryExitGasUsd', label: 'Entry + exit gas', unit: 'USD', hint: 'round trip' },
  { key: 'roundTripSlippageBps', label: 'Entry + exit slippage', unit: 'bps', hint: 'price impact + swap fees' },
  { key: 'rebalancesPer30d', label: 'Rebalances / 30 d', unit: '#', hint: '0 is a valid measured value' },
  { key: 'gasPerRebalanceUsd', label: 'Gas per rebalance', unit: 'USD', hint: 'needed only if rebalances > 0' },
  { key: 'rebalanceSlippageBps', label: 'Rebalance slippage', unit: 'bps', hint: 'needed only if rebalances > 0' },
  { key: 'annualVolatilityPct', label: 'Annual volatility', unit: '%', hint: 'drives LVR (σ²/8)' },
];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function measuredToInput(m: Measured): string {
  return m.status === 'verified' ? String(m.value) : '';
}

function renderForm(): void {
  $('market-fields').innerHTML = MARKET_FIELDS.map(
    (f) => `
    <label class="field" data-field="${f.key}">
      <span class="field-label">${f.label} <span class="unit">${f.unit}</span> <span class="chip chip-missing">missing</span></span>
      <input id="m-${f.key}" inputmode="decimal" autocomplete="off" placeholder="not measured" aria-describedby="h-${f.key}" />
      <span class="field-hint" id="h-${f.key}">${f.hint}</span>
    </label>`,
  ).join('');
}

function loadScenario(id: string): void {
  const s = SCENARIOS.find((x) => x.id === id);
  if (s === undefined) return;
  for (const f of MARKET_FIELDS) $<HTMLInputElement>(`m-${f.key}`).value = measuredToInput(s.market[f.key]);
  $<HTMLInputElement>('p-position').value = String(s.plan.positionUsd);
  $<HTMLInputElement>('p-horizon').value = String(s.plan.horizonDays);
  $<HTMLInputElement>('p-minprofit').value = String(s.plan.minProfitUsd);
  $<HTMLInputElement>('p-stress').value = String(s.plan.stressMovePct);
  $<HTMLInputElement>('p-maxstress').value = s.plan.maxStressLossUsd === undefined ? '' : String(s.plan.maxStressLossUsd);
  const full = s.plan.range === FULL_RANGE || s.plan.range.upperPct === Number.POSITIVE_INFINITY;
  $<HTMLSelectElement>('p-range').value = full ? 'full' : 'concentrated';
  $<HTMLInputElement>('p-lower').value = full ? '-10' : String(s.plan.range.lowerPct);
  $<HTMLInputElement>('p-upper').value = full ? '10' : String(s.plan.range.upperPct);
  const poolChanged = state.poolScenarioId !== id;
  state.scenarioId = id;
  state.poolScenarioId = id;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.scenario')) b.setAttribute('aria-pressed', String(b.dataset.id === id));
  $('scenario-story').textContent = s.story;
  recompute();
  // Position, profile status and errors are per pool: re-read them, never show the previous pool's numbers.
  if (state.session !== null && poolChanged) void run('refresh', async () => {});
}

function readNumber(id: string): number {
  const raw = $<HTMLInputElement>(id).value.trim();
  return raw === '' ? Number.NaN : Number(raw);
}

function readInputs(): { market: PoolMarket; plan: UserPlan } {
  const market = Object.fromEntries(
    MARKET_FIELDS.map((f) => [f.key, fromInput($<HTMLInputElement>(`m-${f.key}`).value)]),
  ) as unknown as PoolMarket;
  const full = $<HTMLSelectElement>('p-range').value === 'full';
  const maxStressRaw = $<HTMLInputElement>('p-maxstress').value.trim();
  const base = {
    positionUsd: readNumber('p-position'),
    horizonDays: readNumber('p-horizon'),
    minProfitUsd: readNumber('p-minprofit'),
    stressMovePct: readNumber('p-stress'),
    range: full ? FULL_RANGE : { lowerPct: readNumber('p-lower'), upperPct: readNumber('p-upper') },
  };
  const plan: UserPlan = maxStressRaw === '' ? base : { ...base, maxStressLossUsd: Number(maxStressRaw) };
  return { market, plan };
}

// ------------------------------------------------------------------ verdict rendering

interface State {
  scenarioId: string | 'custom';
  poolScenarioId: string;
  evaluation: Evaluation | null;
  plan: UserPlan | null;
  session: Session | null;
  connecting: boolean;
  chainError: string | null;
  busy: string | null;
  profiles: Map<string, { view: OnchainProfileView; usable: { ok: true } | { ok: false; reason: string } }>;
  balance: bigint | null;
  position: bigint | null;
  operator: boolean | null;
  last: null | {
    tx: Hex;
    pool: string;
    pass: boolean;
    moved: bigint;
    predicted: boolean | null;
    forced: boolean;
    logs: number;
    eventArgs: string;
    handles: Hex[];
    proofBytes: number;
  };
  log: { t: string; msg: string; kind: 'ok' | 'err' | 'info' }[];
}

const state: State = {
  scenarioId: 'stable-go',
  poolScenarioId: 'stable-go',
  evaluation: null,
  plan: null,
  session: null,
  connecting: false,
  chainError: null,
  busy: null,
  profiles: new Map(),
  balance: null,
  position: null,
  operator: null,
  last: null,
  log: [],
};

function recompute(): void {
  const { market, plan } = readInputs();
  for (const f of MARKET_FIELDS) {
    const el = document.querySelector<HTMLElement>(`[data-field="${f.key}"]`);
    el?.classList.toggle('is-missing', market[f.key].status === 'missing');
  }
  const full = $<HTMLSelectElement>('p-range').value === 'full';
  $<HTMLInputElement>('p-lower').disabled = full;
  $<HTMLInputElement>('p-upper').disabled = full;
  state.evaluation = evaluate(market, plan);
  state.plan = plan;
  renderVerdict();
  renderExecution();
}

const VERDICT_COPY = {
  GO: { title: 'GO', sub: 'Net expectancy clears your threshold — a confidential intent may be generated.' },
  NO_GO: { title: 'NO-GO', sub: 'Rejected. Costs eat the yield, or the margin is below your threshold.' },
  INSUFFICIENT_DATA: { title: 'INSUFFICIENT DATA', sub: 'Blocked. Unmeasured costs are never assumed to be zero.' },
  invalid: { title: 'INVALID INPUT', sub: 'Fix the highlighted values — nothing is computed from bad numbers.' },
} as const;

function renderVerdict(): void {
  const r = state.evaluation;
  if (r === null) return;
  const key = r.kind === 'invalid' ? 'invalid' : r.verdict;
  const copy = VERDICT_COPY[key];
  const card = $('verdict');
  card.dataset.state = key;
  let body = '';
  if (r.kind === 'invalid') {
    body = `<ul class="reasons">${r.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
  } else if (r.verdict === 'INSUFFICIENT_DATA') {
    body = `<ul class="reasons">${r.reasons.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
      <p class="missing-list">Missing: ${r.missing.map((m) => `<span class="chip chip-missing">${esc(m)}</span>`).join(' ')}</p>
      <table class="breakdown"><tbody>
        <tr><th>Net EV</th><td class="unknown">unknown — not 0</td></tr>
      </tbody></table>`;
  } else {
    const b = r.breakdown;
    const s = r.sensitivity;
    const row = (label: string, v: number, cls = '') => `<tr><th>${label}</th><td class="${cls}">${usd(v)}</td></tr>`;
    body = `<ul class="reasons">${r.reasons.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
      <div class="kpis">
        <div class="kpi"><span class="kpi-label">Net EV</span><span class="kpi-value ${b.netEvUsd < 0 ? 'neg' : 'pos'}">${usd(b.netEvUsd)}</span></div>
        <div class="kpi"><span class="kpi-label">Margin vs threshold</span><span class="kpi-value ${s.marginUsd < 0 ? 'neg' : 'pos'}">${usd(s.marginUsd)}</span></div>
        <div class="kpi"><span class="kpi-label">Effective APR</span><span class="kpi-value">${num(b.effectiveAprPct, 2)} %</span></div>
      </div>
      <table class="breakdown"><tbody>
        ${row('Gross yield (after dilution ×' + num(b.dilutionFactor, 4) + ')', b.grossYieldUsd, 'pos')}
        ${row('− Entry + exit gas', -b.entryExitGasUsd, 'neg')}
        ${row('− Entry + exit slippage', -b.entryExitSlippageUsd, 'neg')}
        ${row('− Rebalance gas', -b.rebalanceGasUsd, 'neg')}
        ${row('− Rebalance slippage', -b.rebalanceSlippageUsd, 'neg')}
        ${row('− LVR (σ²/8 × c=' + num(b.concentrationFactor, 2) + ')', -b.lvrUsd, 'neg')}
        <tr class="total"><th>Net EV</th><td class="${b.netEvUsd < 0 ? 'neg' : 'pos'}">${usd(b.netEvUsd)}</td></tr>
      </tbody></table>
      <details class="sens" open>
        <summary>Sensitivity &amp; stress</summary>
        <dl>
          <dt>Break-even nominal APR</dt><dd>${num(s.breakevenAprPct, 2)} %</dd>
          <dt>Break-even horizon</dt><dd>${s.breakevenHorizonDays === null ? 'never (carry ≤ 0 per day)' : `${s.breakevenHorizonDays} days`}</dd>
          <dt>Max round-trip slippage</dt><dd>${s.maxRoundTripSlippageBps <= 0 ? 'none — not viable even at 0 bps' : `${num(s.maxRoundTripSlippageBps, 1)} bps`}</dd>
          <dt>Stress IL (±move)</dt><dd>${num(b.stressIlPct, 2)} % = ${usd(b.stressIlUsd)}</dd>
          <dt>Net after stress</dt><dd class="${b.stressNetUsd < 0 ? 'neg' : 'pos'}">${usd(b.stressNetUsd)}</dd>
        </dl>
      </details>`;
  }
  card.innerHTML = `<div class="verdict-head"><span class="verdict-badge">${copy.title}</span><p>${copy.sub}</p></div>${body}`;
}

// ------------------------------------------------------------------ confidential execution

function note(msg: string, kind: 'ok' | 'err' | 'info' = 'info'): void {
  state.log.unshift({ t: new Date().toLocaleTimeString(), msg, kind });
  state.log = state.log.slice(0, 8);
}

function toProfile(v: OnchainProfileView): OnchainProfile {
  return {
    aprBps: BigInt(v.aprBps),
    tvlUnits: BigInt(v.tvlUnits),
    roundTripSlippageBps: BigInt(v.roundTripSlippageBps),
    runBpsPerYear: BigInt(v.runBpsPerYear),
    entryExitGasUnits: BigInt(v.entryExitGasUnits),
    rebalanceGasUnitsPer30d: BigInt(v.rebalanceGasUnitsPer30d),
  };
}

function intentUnits(plan: UserPlan): { amount: bigint; minProfit: bigint } | null {
  const a = Math.round(plan.positionUsd * Number(UNIT));
  const m = Math.ceil(plan.minProfitUsd * Number(UNIT));
  // BigInt(Infinity | NaN | 1e305·1e6) throws RangeError: refuse anything that is not a safe integer.
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(m) || a <= 0 || m < 0) return null;
  return { amount: BigInt(a), minProfit: BigInt(m) };
}

function poolFor(s: Session, scenarioId: string) {
  return s.deployment.pools.find((p) => p.scenarioId === scenarioId) ?? s.deployment.pools[0]!;
}

async function refreshChain(): Promise<void> {
  const s = state.session;
  if (s === null) return;
  for (const p of s.deployment.pools) {
    state.profiles.set(p.scenarioId, { view: await api.profile(s, p.poolId), usable: await api.usable(s, p.poolId) });
  }
  const pool = poolFor(s, state.poolScenarioId);
  const [bal] = await userDecrypt(s, s.deployment.token, [await api.balanceHandle(s)]);
  const [pos] = await userDecrypt(s, s.deployment.gate, [await api.positionHandle(s, pool.poolId)]);
  state.balance = bal as bigint;
  state.position = pos as bigint;
  state.operator = await api.isOperator(s);
}

async function run(label: string, fn: () => Promise<void>): Promise<void> {
  state.busy = label;
  state.chainError = null;
  renderExecution();
  try {
    await fn();
    await refreshChain();
  } catch (e) {
    state.chainError = revertName(e);
    note(`${label}: ${state.chainError}`, 'err');
  } finally {
    state.busy = null;
    renderExecution();
  }
}

async function connect(): Promise<void> {
  state.connecting = true;
  state.chainError = null;
  renderExecution();
  try {
    // A hosted build never talks to a local node: local mode is only offered on localhost.
    const onLocalhost = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
    const local = onLocalhost ? await loadDeployment('local') : null;
    const testnet = await loadDeployment('97');
    if (local !== null) {
      state.session = await connectLocal(local);
      note(`connected to local FHEVM node, user ${short(state.session.account)}`, 'ok');
    } else if (testnet !== null) {
      state.session = await connectTestnet(testnet);
      note(`connected to BSC Testnet via wallet ${short(state.session.account)}`, 'ok');
    } else {
      throw new Error('no deployment found: run `npm run chain` and `npm run deploy:local` (see README)');
    }
    await refreshChain();
  } catch (e) {
    state.session = null;
    state.chainError = revertName(e);
  } finally {
    state.connecting = false;
    renderExecution();
  }
}

async function submit(forced: boolean): Promise<void> {
  const s = state.session;
  const plan = state.plan;
  if (s === null || plan === null) return;
  const units = intentUnits(plan);
  if (units === null) return;
  const pool = poolFor(s, state.poolScenarioId);
  const prof = state.profiles.get(pool.scenarioId);
  const predicted =
    prof !== undefined && prof.usable.ok ? onchainGate(toProfile(prof.view), plan.horizonDays, units.amount, units.minProfit) : null;
  await run(forced ? 'force-submit' : 'submit', async () => {
    const { receipt, handles, proofBytes } = await api.submit(s, pool.poolId, units.amount, units.minProfit, plan.horizonDays);
    const [hPass, hMoved] = await api.decisionHandles(s);
    const [pass, moved] = await userDecrypt(s, s.deployment.gate, [hPass!, hMoved!]);
    const ev = receipt.logs.find((l) => l.address.toLowerCase() === s.deployment.gate.toLowerCase());
    state.last = {
      tx: receipt.transactionHash,
      pool: pool.title,
      pass: pass as boolean,
      moved: moved as bigint,
      predicted,
      forced,
      logs: receipt.logs.length,
      eventArgs: ev ? `topics=${ev.topics.length}, data=${(ev.data.length - 2) / 2} bytes (intentId, user, poolId, horizonDays)` : 'n/a',
      handles,
      proofBytes,
    };
    note(`intent mined in block ${receipt.blockNumber}: decrypted pass=${String(pass)}, moved=${usd(Number(moved) / 1e6)}`, pass ? 'ok' : 'info');
  });
}

function renderExecution(): void {
  const el = $('exec');
  const s = state.session;
  const r = state.evaluation;
  const verdict = r === null ? null : r.kind === 'invalid' ? 'invalid' : r.verdict;
  const busy = state.busy !== null || state.connecting;

  if (s === null) {
    el.dataset.state = state.chainError ? 'error' : 'idle';
    el.innerHTML = `
      <p class="muted">The calculator above runs entirely in your browser. To prove the decision on chain, connect to a
      local Zama FHEVM node (cleartext mode) — or to BSC Testnet once deployed.</p>
      ${state.chainError ? `<p class="error-box" role="alert"><strong>Not connected:</strong> ${esc(state.chainError)}</p>` : ''}
      <button id="btn-connect" class="btn primary" ${busy ? 'disabled' : ''}>${state.connecting ? 'Connecting…' : 'Connect to FHEVM node'}</button>`;
    $('btn-connect').onclick = () => void connect();
    return;
  }

  const pool = poolFor(s, state.poolScenarioId);
  const prof = state.profiles.get(pool.scenarioId);
  const plan = state.plan;
  const units = plan === null ? null : intentUnits(plan);
  const horizonOk = plan !== null && Number.isInteger(plan.horizonDays) && plan.horizonDays >= 1 && plan.horizonDays <= 3650;
  const predicted =
    prof !== undefined && prof.usable.ok && units !== null && horizonOk
      ? onchainGate(toProfile(prof.view), plan!.horizonDays, units.amount, units.minProfit)
      : null;
  const ready = state.operator === true && (state.balance ?? 0n) > 0n;
  const overCap = units !== null && units.amount > MAX_AMOUNT;
  const shortBalance = units !== null && state.balance !== null && state.balance < units.amount;
  const canSubmit = verdict === 'GO' && units !== null && horizonOk && !busy;
  const canForce = verdict !== 'GO' && verdict !== 'invalid' && units !== null && horizonOk && !busy;
  el.dataset.state = state.chainError ? 'error' : 'connected';

  const pv = prof?.view;
  const profileRows = pv
    ? `<tr><th>APR</th><td>${num(Number(pv.aprBps) / 100, 2)} %</td></tr>
       <tr><th>TVL</th><td>${usd(Number(pv.tvlUnits) / 1e6)}</td></tr>
       <tr><th>Slippage (round trip)</th><td>${String(pv.roundTripSlippageBps)} bps</td></tr>
       <tr><th>Running cost (LVR + rebalance)</th><td>${String(pv.runBpsPerYear)} bps / yr</td></tr>
       <tr><th>Entry + exit gas</th><td>${(pv.knownMask & 0x10) === 0 ? '<span class="chip chip-missing">not attested</span>' : usd(Number(pv.entryExitGasUnits) / 1e6)}</td></tr>
       <tr><th>Attested fields</th><td>mask 0x${pv.knownMask.toString(16)} / 0x3f</td></tr>
       <tr><th>Gate status</th><td>${prof!.usable.ok ? '<span class="chip chip-go">usable</span>' : `<span class="chip chip-bad">reverts: ${esc(prof!.usable.reason)}</span>`}</td></tr>`
    : '<tr><td colspan="2">loading…</td></tr>';

  const last = state.last;
  const lastHtml = last
    ? `<div class="result ${last.pass ? 'pass' : 'fail'}" aria-live="polite">
        <h4>Last intent · ${esc(last.pool)} — decrypted for you only</h4>
        <dl>
          <dt>Gate decision</dt><dd><strong>${last.pass ? 'PASS' : 'FAIL'}</strong> ${last.forced ? '(force-submitted)' : ''}</dd>
          <dt>Moved into vault</dt><dd>${usd(Number(last.moved) / 1e6)}</dd>
          <dt>Local mirror predicted</dt><dd>${last.predicted === null ? 'n/a' : last.predicted ? 'PASS' : 'FAIL'} ${last.predicted === null ? '' : last.predicted === last.pass ? '<span class="chip chip-go">chain agrees</span>' : '<span class="chip chip-bad">MISMATCH</span>'}</dd>
        </dl>
        <h4>What everyone else sees</h4>
        <dl class="observer">
          <dt>Transaction</dt><dd><code>${short(last.tx, 10)}</code> · ${last.logs} logs</dd>
          <dt>Gate event</dt><dd>${esc(last.eventArgs)} — no amount, no threshold, no verdict</dd>
          <dt>Amount handle</dt><dd><code>${short(last.handles[0] ?? '0x', 12)}</code></dd>
          <dt>Threshold handle</dt><dd><code>${short(last.handles[1] ?? '0x', 12)}</code></dd>
          <dt>Input proof</dt><dd>${last.proofBytes} bytes</dd>
        </dl>
      </div>`
    : '';

  el.innerHTML = `
    <div class="exec-head">
      <span class="chip ${s.mode === 'local' ? 'chip-local' : 'chip-testnet'}">${s.mode === 'local' ? 'Local FHEVM node · cleartext mode · chainId 31337' : 'BSC Testnet · chainId 97 · wallet-signed'}</span>
      <label class="inline">User
        <select id="sel-account" ${busy || s.mode !== 'local' ? 'disabled' : ''}>
          ${s.accounts.slice(1, 4).map((a, i) => `<option value="${a}" ${a === s.account ? 'selected' : ''}>${['Alice', 'Bob', 'Carol'][i]} · ${short(a)}</option>`).join('')}
        </select>
      </label>
    </div>
    ${s.mode === 'testnet' ? '<p class="warn-box">Client-side wallet broadcast ready (zero private keys stored). This testnet path has not yet been exercised by the authors.</p>' : ''}
    <div class="exec-grid">
      <section>
        <h3>On-chain pool profile <span class="muted">(curator-attested, public)</span></h3>
        <label class="inline">Pool
          <select id="sel-pool" ${busy ? 'disabled' : ''}>
            ${s.deployment.pools.map((p) => `<option value="${p.scenarioId}" ${p.scenarioId === pool.scenarioId ? 'selected' : ''}>${esc(p.title)}</option>`).join('')}
          </select>
        </label>
        <table class="breakdown compact"><tbody>${profileRows}</tbody></table>
        <p class="muted small">The chain enforces this attested profile, not the numbers typed above. Your amount
        (${units ? usd(Number(units.amount) / 1e6) : '—'}) and threshold (${units ? usd(Number(units.minProfit) / 1e6) : '—'}) are encrypted in the browser.
        Local mirror predicts: <strong>${predicted === null ? (prof && !prof.usable.ok ? 'revert (fail-closed)' : '—') : predicted ? 'PASS' : 'FAIL'}</strong>.</p>
      </section>
      <section>
        <h3>Your confidential wallet</h3>
        <dl class="wallet">
          <dt>cDUSD balance</dt><dd>${state.balance === null ? '—' : usd(Number(state.balance) / 1e6)}</dd>
          <dt>Position in this pool</dt><dd>${state.position === null ? '—' : usd(Number(state.position) / 1e6)}</dd>
          <dt>Gate is operator</dt><dd>${state.operator === null ? '—' : state.operator ? 'yes (1 h)' : 'no'}</dd>
        </dl>
        <ol class="steps">
          <li><button id="btn-faucet" class="btn" ${busy ? 'disabled' : ''}>1 · Mint 50,000 test cDUSD (encrypted)</button></li>
          <li><button id="btn-approve" class="btn" ${busy ? 'disabled' : ''}>2 · Approve gate as operator (1 h)</button></li>
          <li>
            <button id="btn-submit" class="btn primary" ${canSubmit ? '' : 'disabled'} title="${verdict === 'GO' ? '' : 'Only a GO verdict can generate a confidential intent'}">3 · Encrypt &amp; submit intent</button>
            ${verdict !== 'GO' ? `<p class="small muted">Locked: calculator verdict is ${esc(verdict === null ? '—' : VERDICT_COPY[verdict].title)}.</p>` : ''}
            ${overCap ? `<p class="small warn-text" id="hint-cap">This amount exceeds the on-chain per-intent cap (2^44 units ≈ ${usd(Number(MAX_AMOUNT) / 1e6)}): the gate will decide FAIL.</p>` : ''}
            ${!overCap && shortBalance ? `<p class="small warn-text" id="hint-balance">Your encrypted balance (${usd(Number(state.balance) / 1e6)}, visible only to you) is below this intent: even a PASS would move $0.00. Mint first or lower the position.</p>` : ''}
            ${!ready && !shortBalance && verdict === 'GO' ? '<p class="small muted">Tip: mint and approve first, or the gate will move an encrypted 0.</p>' : ''}
            ${canForce ? '<button id="btn-force" class="btn ghost">Submit anyway — prove the contract refuses on its own</button>' : ''}
          </li>
          <li><button id="btn-withdraw" class="btn" ${busy || (state.position ?? 0n) === 0n ? 'disabled' : ''}>4 · Withdraw full position (encrypted)</button></li>
        </ol>
      </section>
    </div>
    ${state.busy ? `<p class="busy" role="status"><span class="spinner"></span> ${esc(state.busy)}: encrypting, proving and mining…</p>` : ''}
    ${state.chainError ? `<p class="error-box" role="alert"><strong>Chain said no:</strong> ${esc(state.chainError)}</p>` : ''}
    ${lastHtml}
    <ul class="log">${state.log.map((l) => `<li class="${l.kind}"><time>${l.t}</time> ${esc(l.msg)}</li>`).join('')}</ul>`;

  // Keep both selectors on the same pool: the calculator above always evaluates the pool being submitted to.
  $('sel-pool').onchange = (e) => loadScenario((e.target as HTMLSelectElement).value);
  const accSel = document.getElementById('sel-account') as HTMLSelectElement | null;
  if (accSel)
    accSel.onchange = (e) => {
      state.session = useAccount(s, (e.target as HTMLSelectElement).value as Address);
      state.last = null;
      void run('switch account', async () => {});
    };
  $('btn-faucet').onclick = () => void run('mint', async () => void (await api.faucet(s, 50_000n * UNIT), note('minted 50,000 cDUSD (amount encrypted on chain)', 'ok')));
  $('btn-approve').onclick = () => void run('approve', async () => void (await api.approve(s), note('gate approved as operator for 1 hour', 'ok')));
  $('btn-submit').onclick = () => void submit(false);
  const force = document.getElementById('btn-force');
  if (force) force.onclick = () => void submit(true);
  $('btn-withdraw').onclick = () =>
    void run('withdraw', async () => {
      const amount = state.position ?? 0n;
      await api.withdraw(s, pool.poolId, amount);
      note(`withdrew ${usd(Number(amount) / 1e6)} (amount encrypted on chain)`, 'ok');
    });
}

// ------------------------------------------------------------------ boot

function boot(): void {
  renderForm();
  $('scenarios').innerHTML = SCENARIOS.map(
    (s) => `<button class="scenario" data-id="${s.id}" aria-pressed="false">${esc(s.title)}</button>`,
  ).join('');
  for (const b of document.querySelectorAll<HTMLButtonElement>('.scenario')) b.onclick = () => loadScenario(b.dataset.id!);
  $('calc').addEventListener('input', () => {
    if (state.scenarioId !== 'custom') {
      state.scenarioId = 'custom';
      for (const b of document.querySelectorAll<HTMLButtonElement>('.scenario')) b.setAttribute('aria-pressed', 'false');
      $('scenario-story').textContent = 'Custom inputs. Blank market fields count as missing — never as zero.';
    }
    recompute();
  });
  loadScenario('stable-go');
  renderExecution();
  void connect();
}

boot();
