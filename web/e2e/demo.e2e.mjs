// End-to-end check of the real demo: a real browser, the real Vite app, a real local FHEVM node.
//
//   terminal 1: npm run chain
//   terminal 2: npm run deploy:local && npm run web   (re-run deploy:local before each e2e run: it expects fresh contracts)
//   terminal 3: node web/e2e/demo.e2e.mjs [http://127.0.0.1:5173] [evidenceDir]
//
// Uses playwright-core with an already-installed Chromium headless shell (`npx playwright install
// chromium-headless-shell` if missing). Fails loudly on any console error or failed assertion.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:5173/';
const OUT = resolve(process.argv[3] ?? 'evidence');
mkdirSync(OUT, { recursive: true });

const results = [];
const consoleErrors = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

const badge = () => page.locator('.verdict-badge').innerText();
const execText = () => page.locator('#exec').innerText();
async function setField(id, value) {
  await page.fill(`#${id}`, value);
  await page.waitForTimeout(50);
}
async function waitExec(pred, label, timeout = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const txt = await execText();
    if (pred(txt)) return txt;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for: ${label}\n---\n${txt}`);
    await page.waitForTimeout(150);
  }
}
async function waitIdle() {
  await waitExec((t) => !t.includes('encrypting, proving and mining'), 'idle');
}

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });

  // ---------- calculator: four states, live recompute, missing ≠ 0
  check('default scenario is GO', (await badge()) === 'GO', await badge());
  const net1 = await page.locator('.kpi-value').first().innerText();
  await setField('p-position', '2000');
  const net2 = await page.locator('.kpi-value').first().innerText();
  check('changing position changes net EV (no fake control)', net1 !== net2, `${net1} → ${net2}`);
  await setField('p-horizon', '5');
  check('short horizon flips to NO-GO (fixed costs dominate)', (await badge()) === 'NO-GO', await badge());

  await page.click('button.scenario[data-id="hot-apr-no-go"]');
  check('hot-APR scenario is NO-GO', (await badge()) === 'NO-GO');
  check('NO-GO explains negative expectancy', (await page.locator('#verdict').innerText()).includes('negative expectancy'));

  await page.click('button.scenario[data-id="missing-gas"]');
  const missingText = await page.locator('#verdict').innerText();
  check('missing-gas scenario is INSUFFICIENT DATA', (await badge()) === 'INSUFFICIENT DATA');
  check('net EV shown as unknown, not 0', missingText.includes('unknown — not 0') && !/Net EV\s*\$0\.00/.test(missingText));
  check('gas field flagged as missing', await page.locator('[data-field="entryExitGasUsd"].is-missing').count() === 1);

  await setField('m-entryExitGasUsd', 'abc');
  check('non-numeric input → INVALID INPUT (error state)', (await badge()) === 'INVALID INPUT');
  await setField('m-entryExitGasUsd', '0');
  check('verified 0 gas is accepted (0 ≠ missing)', (await badge()) === 'GO', await badge());
  await setField('m-tvlUsd', '0');
  check('zero TVL → INVALID INPUT', (await badge()) === 'INVALID INPUT');
  await setField('m-tvlUsd', '');
  check('blank TVL → INSUFFICIENT DATA', (await badge()) === 'INSUFFICIENT DATA');

  // ---------- R1 regressions from the blind review (numeric fail-closed)
  await page.click('button.scenario[data-id="stable-go"]');
  await setField('m-nominalAprPct', '0');
  await setField('m-entryExitGasUsd', '500');
  await setField('m-annualVolatilityPct', '0');
  await page.selectOption('#p-range', 'concentrated');
  await setField('p-lower', '-1e-15');
  await setField('p-upper', '1e-15');
  check('R1: micro range ±1e-15 % on a 0 % APR / $500 gas pool → INVALID INPUT, never GO', (await badge()) === 'INVALID INPUT', await badge());
  await page.click('button.scenario[data-id="stable-go"]');
  await setField('p-position', '1e307');
  await setField('m-tvlUsd', '1e307');
  check('R1: 1e307-scale inputs → INVALID INPUT, never GO', (await badge()) === 'INVALID INPUT', await badge());

  // ---------- confidential execution against the local FHEVM node
  await page.click('button.scenario[data-id="stable-go"]');
  await waitExec((t) => t.includes('Local FHEVM node'), 'connected to local node');
  check('connected to local FHEVM node', true);
  await waitExec((t) => /cDUSD balance\s*\$/.test(t), 'balance decrypted');

  await page.click('#btn-faucet');
  await waitIdle();
  await waitExec((t) => t.includes('$50,000.00'), 'balance 50,000 after encrypted mint');
  check('encrypted faucet → user-decrypted balance $50,000.00', true);

  await page.click('#btn-approve');
  await waitIdle();
  await waitExec((t) => t.includes('yes (1 h)'), 'operator approved');
  check('gate approved as operator', true);

  check('submit enabled on GO', await page.locator('#btn-submit').isEnabled());
  await page.click('#btn-submit');
  await waitIdle();
  let txt = await waitExec((t) => /last intent/i.test(t), 'result card');
  check('GO intent: decrypted decision PASS', /Gate decision\s*PASS/.test(txt));
  check('GO intent: $25,000.00 moved', /Moved into vault\s*\$25,000\.00/.test(txt));
  check('GO intent: chain agrees with local mirror', txt.includes('chain agrees'));
  check('balance now $25,000.00, position $25,000.00', /cDUSD balance\s*\$25,000\.00/.test(txt) && /Position in this pool\s*\$25,000\.00/.test(txt));
  check('observer view shows no amount/verdict', txt.includes('no amount, no threshold, no verdict'));
  await page.screenshot({ path: resolve(OUT, 'desktop-go-pass.png'), fullPage: true });

  await page.click('button.scenario[data-id="hot-apr-no-go"]');
  await waitIdle();
  check('submit locked on NO-GO', !(await page.locator('#btn-submit').isEnabled()));
  await page.click('#btn-force');
  await waitIdle();
  txt = await waitExec((t) => t.includes('force-submitted'), 'forced result');
  check('forced NO-GO intent: contract decides FAIL', /Gate decision\s*FAIL/.test(txt));
  check('forced NO-GO intent: $0.00 moved', /Moved into vault\s*\$0\.00/.test(txt));
  check('forced NO-GO intent: chain agrees with local mirror', txt.includes('chain agrees'));
  check('balance unchanged at $25,000.00', /cDUSD balance\s*\$25,000\.00/.test(txt));
  await page.screenshot({ path: resolve(OUT, 'desktop-nogo-forced.png'), fullPage: true });

  await page.click('button.scenario[data-id="missing-gas"]');
  await waitIdle();
  txt = await execText();
  check('missing-gas pool shown as not attested / reverts', txt.includes('not attested') && txt.includes('ProfileIncomplete'));
  await page.click('#btn-force');
  await waitIdle();
  txt = await waitExec((t) => t.includes('Chain said no'), 'revert shown');
  check('forced intent on incomplete profile reverts ProfileIncomplete', txt.includes('ProfileIncomplete'));
  await page.screenshot({ path: resolve(OUT, 'desktop-missing-revert.png'), fullPage: true });

  await page.click('button.scenario[data-id="stable-go"]');
  await waitIdle();
  await waitExec((t) => /Position in this pool\s*\$25,000\.00/.test(t), 'position visible');
  await page.click('#btn-withdraw');
  await waitIdle();
  txt = await waitExec((t) => /Position in this pool\s*\$0\.00/.test(t), 'position withdrawn');
  check('withdraw restores balance $50,000.00', /cDUSD balance\s*\$50,000\.00/.test(txt));

  // ---------- R1: no uncaught RangeError, readable hints, pool selector sync
  await setField('p-position', '1e305');
  check(
    'R1: 1e305 position while connected → INVALID INPUT, submit locked, no exception',
    (await badge()) === 'INVALID INPUT' && !(await page.locator('#btn-submit').isEnabled()),
  );
  await setField('p-position', '60000');
  check('R1: intent above the encrypted balance shows a readable hint', (await page.locator('#hint-balance').count()) === 1);
  await setField('p-position', '20000000');
  check('R1: intent above the 2^44 on-chain cap shows a readable hint', (await page.locator('#hint-cap').count()) === 1);
  await page.click('button.scenario[data-id="stable-go"]');
  await waitIdle();
  await page.selectOption('#sel-pool', 'hot-apr-no-go');
  await waitIdle();
  check(
    'R1: switching the on-chain pool syncs the calculator (NO-GO, submit locked)',
    (await badge()) === 'NO-GO' &&
      (await page.locator('button.scenario[data-id="hot-apr-no-go"]').getAttribute('aria-pressed')) === 'true' &&
      !(await page.locator('#btn-submit').isEnabled()),
  );
  await page.selectOption('#sel-pool', 'stable-go');
  await waitIdle();

  // ---------- R1: BSC Testnet chain guard, driven with fake EIP-1193 wallets in the real page
  const net = await page.evaluate(async () => {
    const m = await import('/src/network.ts');
    const fake = (start, behaviour) => {
      let id = start;
      const calls = [];
      return {
        calls,
        async request({ method, params }) {
          calls.push(method);
          if (method === 'eth_chainId') return id;
          if (method === 'wallet_switchEthereumChain') {
            if (behaviour === 'reject') throw Object.assign(new Error('user rejected'), { code: 4001 });
            if (behaviour === 'unknown') throw Object.assign(new Error('unrecognized chain'), { code: 4902 });
            if (behaviour === 'ignore') return null;
            id = params[0].chainId;
            return null;
          }
          if (method === 'wallet_addEthereumChain') {
            id = '0x61';
            return null;
          }
          throw new Error(`unexpected ${method}`);
        },
      };
    };
    const run = async (p) => {
      try {
        await m.ensureBscTestnet(p);
        return `ok:${p.calls.join(',')}`;
      } catch (e) {
        return `err:${e.message}`;
      }
    };
    return {
      already: await run(fake('0x61')),
      switched: await run(fake('0x1', 'accept')),
      rejected: await run(fake('0x38', 'reject')),
      added: await run(fake('0x1', 'unknown')),
      ignored: await run(fake('0x38', 'ignore')),
    };
  });
  check('R1: wallet already on 97 → no switch request', net.already === 'ok:eth_chainId', net.already);
  check('R1: wallet on mainnet → wallet_switchEthereumChain(0x61) then verified', net.switched.startsWith('ok:') && net.switched.includes('wallet_switchEthereumChain'), net.switched);
  check('R1: user rejects the switch → readable "chainId 97" error', net.rejected.startsWith('err:') && net.rejected.includes('chainId 97'), net.rejected);
  check('R1: unknown network → wallet_addEthereumChain then verified', net.added.includes('wallet_addEthereumChain'), net.added);
  check('R1: wallet silently stays on 56 → refused with live chain id', net.ignored.startsWith('err:') && net.ignored.includes('chainId 56'), net.ignored);

  await page.selectOption('#sel-account', { index: 1 });
  await waitIdle();
  txt = await waitExec((t) => t.includes('Bob'), 'switched to Bob');
  check('Bob sees his own (zero) balance, not Alice’s', /cDUSD balance\s*\$0\.00/.test(txt));

  // ---------- mobile layout
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check('mobile 390px: no horizontal overflow', overflow <= 0, `overflow=${overflow}px`);
  const small = await page.evaluate(() =>
    [...document.querySelectorAll('body *')].filter((el) => {
      const s = getComputedStyle(el);
      return el.childNodes.length && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(s.fontSize) < 12 && s.display !== 'none';
    }).length,
  );
  check('no visible text below 12px', small === 0, `count=${small}`);
  await page.screenshot({ path: resolve(OUT, 'mobile-390.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  const h1 = await page.locator('h1').count();
  check('single h1', h1 === 1);
  const unlabeled = await page.evaluate(() =>
    [...document.querySelectorAll('input, select')].filter((el) => !el.closest('label') && !el.getAttribute('aria-label')).length,
  );
  check('every input/select is labelled', unlabeled === 0, `unlabeled=${unlabeled}`);
} catch (e) {
  check('e2e run completed without exception', false, String(e).slice(0, 600));
} finally {
  check('zero console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  const report = { base: BASE, at: new Date().toISOString(), passed, total: results.length, results, consoleErrors };
  writeFileSync(resolve(OUT, 'e2e-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`\n${passed}/${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}
