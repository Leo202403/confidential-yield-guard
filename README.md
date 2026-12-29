# Confidential Yield Guard

**Only move LP capital when the *real* net expected value clears your threshold — and check it on an encrypted position size, so MEV bots and copy-traders learn neither the size nor the verdict.**

Built for the **BNB Chain Privacy Hackathon** · track **Zama — Confidential Onchain Finance** (BNB Smart Chain Testnet).

| | |
|---|---|
| Net-EV engine | TypeScript, pure, fail-closed (*missing is never zero*) |
| Privacy | Zama FHEVM (`@fhevm/solidity 0.14.9`, `@fhevm/sdk 0.14.10`): amount + profit threshold stay encrypted end to end |
| Chain | BNB Smart Chain Testnet (chainId 97) via `ZamaMultiChainConfig`; local Zama cleartext FHEVM stack for reproducible demos |
| Tests | 42 engine unit/property tests · 17 FHE contract tests · 46-check browser E2E |

---

## The problem

LPs and vault managers rebalance in public, and two things go wrong:

1. **Bad decisions.** A 180 % headline APR ignores entry/exit gas, slippage, rebalancing, **LVR** and the dilution your own deposit causes. Worse, most calculators silently plug `0` into a fee nobody measured, which can turn a loss into a fake profit.
2. **Leaked decisions.** The size of the move, and the fact that your threshold was met, are visible in the mempool and on chain. Searchers front-run it and copy-traders shadow it.

## The solution

```
 browser                                               BNB Smart Chain (FHEVM)
┌──────────────────────────────────────┐   tx   ┌───────────────────────────────────────────────┐
│ 1. Net-EV engine (engine/)            │ ─────▶ │ ConfidentialYieldGate                          │
│    GO / NO-GO / INSUFFICIENT / INVALID│        │  • public curator-attested pool profile,       │
│ 2. only GO unlocks:                   │        │    fail-closed (knownMask + maxAge → revert)   │
│    @fhevm/sdk encrypt(amount, minProf)│        │  • pass = netEV(enc A) ≥ enc M, in euint128     │
│ 3. user-decrypts pass / moved / pos.  │ ◀───── │  • pull select(pass, A, 0) from the user via    │
└──────────────────────────────────────┘  ACL   │    ConfidentialDemoUSD.confidentialTransferFrom │
                                                 └───────────────────────────────────────────────┘
```

The contract re-checks **the same inequality as the engine**, on ciphertexts:

```
gross − costs ≥ minProfit
⇔ A·apr·D·TVL ≥ (A·(slip·365 + run·D) + (fixed + M)·3,650,000) · (TVL + A)
```

`A` (amount) and `M` (minimum profit) are encrypted. Public profile fields are APR, TVL, round-trip slippage, running cost (LVR + rebalancing, bps/yr) and gas. A failing intent moves an **encrypted zero**. A passing and a failing intent emit the **same events, in the same order, with the same sizes**; this is asserted in the contract tests.

**Defense in depth.** The UI refuses to build an intent unless the verdict is GO. If you force-submit anyway, the contract refuses on its own: it moves an encrypted 0 for a NO-GO, and it reverts `ProfileIncomplete` when a pool's gas cost was never attested.

### Net-EV model

| Term | Formula |
|---|---|
| Effective APR | `apr · TVL / (TVL + P)` (your own dilution) |
| Gross | `P · aprEff · D / 365` |
| Costs | entry+exit gas · `P·slip` · rebalances `n30·D/30·(gas + P·0.5·slipR)` · **LVR** `P·σ²/8·c·D/365` |
| Stress | exact Uniswap-v3 range IL under ±m % (advisory; enforced if you set a cap) |
| Sensitivity | break-even APR, break-even horizon, max tolerable slippage |
| Numeric safety | inputs capped at 1e15, range bounds ≥ 1e-7 % from price, any non-finite intermediate → INVALID (never GO) |

LVR follows Milionis, Moallemi, Roughgarden & Zhang (2022); `c = 1/(1−(pa/pb)^¼)` is the v3 capital-efficiency factor, an approximation for asymmetric ranges. The float→integer mapping floors yield terms and ceils cost terms, so the chain can only be **stricter** than the engine. This is property-tested, along with the absence of 128-bit overflow for every accepted input.

---

## Reproduce in 3 minutes

Requirements: Node ≥ 22, npm ≥ 10. No wallet, no keys, no funds.

```bash
git clone <this repo> && cd bnb-privacy-yield-guard
npm install

npm test                  # engine (vitest + fast-check) and FHE contracts (Hardhat 3 + Zama plugin)

npm run chain             # terminal 1: local node with Zama's cleartext FHEVM stack
npm run deploy:local      # terminal 2: deploy token + gate, publish 3 demo pools
npm run web               # terminal 2: http://127.0.0.1:5173
```

In the browser:

1. **Deep stable pool** → GO. Click *Mint* → *Approve* → *Encrypt & submit*. The decrypted result is PASS, $25,000 moved, and the local mirror agrees.
2. **Hot 180 % APR** → NO-GO, and submit is locked. Click *Submit anyway*: the contract decides FAIL and moves $0.00.
3. **Gas fee unknown** → INSUFFICIENT DATA, with Net EV shown as *unknown — not 0*. *Submit anyway* reverts `ProfileIncomplete`.
4. Type `abc` or a TVL of `0` into a field and you get INVALID INPUT. Switch the user to Bob and you see only Bob's (empty) balance.

Optional browser E2E (needs a Playwright Chromium headless shell and its system libraries):

```bash
npm run deploy:local && node web/e2e/demo.e2e.mjs http://127.0.0.1:5173/ evidence
```

> If `~/.config` is not writable on your machine, prefix Hardhat commands with `XDG_CONFIG_HOME=$PWD/.hardhat`.
> On minimal Linux servers without desktop libraries, Chromium needs its shared libraries and a fontconfig: install them with `npx playwright install-deps chromium`, or point `LD_LIBRARY_PATH` and `FONTCONFIG_FILE` at an extracted copy.

### Deploy to BSC Testnet (owner step)

```bash
cd contracts
npx hardhat keystore set BSC_TESTNET_RPC_URL
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY   # a throwaway testnet key, never committed
npm run deploy:bscTestnet                           # writes web/public/deployments/97.json
```

Then `npm run build -w web` and host `web/dist`. On a non-localhost origin the app connects through an injected wallet (`window.ethereum`) and the Zama testnet relayer. It checks `eth_chainId`, asks the wallet to switch to (or add) BSC Testnet `0x61`, re-checks the live chain id, and refuses to connect on any other chain.

---

## Repository layout

```
engine/      net-EV engine, AMM maths, on-chain integer mirror + tests
contracts/   ConfidentialYieldGate.sol, ConfidentialDemoUSD.sol, tests, deploy script
web/         Vite + TypeScript demo, browser E2E
evidence/    screenshots + e2e-report.json from the latest local E2E run
DESIGN_AND_TRACK_AUDIT.md   track choice, SDK verification, threat model
```

## Privacy guarantees and non-goals

* **Hidden:** position amount, profit threshold, gate verdict, moved amount, position balance. Each is readable only by its owner through the FHEVM ACL and a signed decryption permit.
* **Public:** caller address, pool id, horizon (days), timing, the curator's pool profile.
* **Not a mixer:** FHE hides values, not the transaction graph. Use a fresh address if graph privacy matters.
* **First-interaction residue:** the very first transfer into an empty encrypted balance emits one extra FHEVM `TrivialEncrypt` event. That depends on call order, not on values, and the tests compare pass and fail from the same warmed-up state in both orders.
* **Local demo ≠ real FHE:** the local node runs Zama's *cleartext* stack. Contracts, ACL, input proofs and HCU limits are real, but ciphertexts are simulated. In that mock, gas differs by about 4 % between pass and fail because plaintext values are stored. On the real coprocessor, host-chain work should be value-independent; **this still has to be confirmed on BSC Testnet.**
* **Demo token:** `ConfidentialDemoUSD` is a minimal ERC-7984-shaped test token with an encrypted faucet. OpenZeppelin's ERC7984 currently pins an FHEVM version without BSC support.
* **Not financial advice.** Scenario numbers are synthetic.

## Status

| Layer | Status |
|---|---|
| Engine + property tests | ✅ real, passing |
| FHE contracts on Zama cleartext FHEVM | ✅ real execution incl. ACL / proofs / HCU limits |
| Web demo ↔ local FHEVM node | ✅ real transactions, 46/46 E2E checks |
| BSC Testnet deployment | ⏳ script ready, owner action required |
| Real FHE ciphertexts via Zama relayer | ⏳ testnet only, not yet exercised |

License: MIT. Built on Zama FHEVM (BSD-3-Clause-Clear libraries).
