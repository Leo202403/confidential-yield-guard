# Design & Track Audit — Confidential Yield Guard

Audit date: **2026-12-29** (all sources read anonymously, read-only; no registration, login, form submission, wallet signature or social post was made).

---

## 1. Hackathon facts (verified from public pages)

| Item | Value | Source |
|---|---|---|
| Event | BNB Chain Privacy Hackathon, $65,000 base prizes, nine partner tracks | bnbchain.org blog post dated 2026-12-15 |
| Host / submission | HackQuest `hackathons/BNB-Privacy-Hackathon` | hackquest.io |
| Submission close | **2027-01-15 23:59 UTC** | HackQuest timeline |
| Judging ends | 2027-01-22 23:59 UTC | HackQuest timeline |
| Required links (all tracks) | project codebase, app website, X post, video pitch ("Every HackQuest submission must include all four links") | HackQuest |
| Eligibility | Not shown on the two public pages read; entrants must check the HackQuest terms themselves. This repository performs no account, wallet or social action. | — |

## 2. Candidate tracks — SDK reality check

| Criterion | Privacy Pools v2 (0xbow) | Zama — Confidential Onchain Finance | NEAR Confidential Intents |
|---|---|---|---|
| Prize | $2,500 (single) | $10,000 in cUSDT, up to 5 winners (3.5k/2.5k/2k/1k/1k proposed) | $10,000 (split pending) |
| Public SDK exists | Yes: `@0xbow/privacy-pools-v2-sdk@1.1.0` (MIT, published 2026-11-20) | Yes: `@fhevm/solidity@0.14.9`, `@fhevm/sdk@0.14.10`, `@fhevm/hardhat-plugin-v3@0.14.2` | Yes: `@defuse-protocol/intents-sdk@0.99.0`, 1Click SDK |
| BNB **testnet** support | **No.** `docs.privacypools.com/deployments/bnb` describes BNB as "a production deployment" on chainId 56 only. | **Yes.** `@fhevm/solidity@0.14.9` `ZamaConfig.sol` routes chainId 97 (and 56); `@fhevm/sdk/chains` exports `bscTestnet` (relayer `relayer.testnet.zama.org`). Note: the current npm `latest` (0.13.4) has **no** BSC config; only the `next` tag (0.14.9) does. | **No testnet documented.** Confidential swaps settle on the NEAR private shard; examples use mainnet assets. |
| Zero-fund local execution | Partial: commitments/proofs could be computed locally, but the qualifying flow must be shown on BNB chain; minimum native deposit **0.02 BNB of real funds**; spending attested notes depends on the production ASP. | **Yes.** Zama's official Hardhat 3 plugin deploys the full cleartext FHEVM host stack (ACL, FHEVMExecutor, InputVerifier, KMSVerifier, **HCULimit**) on a local node; contracts, ACL rules, input proofs and HCU budgets execute exactly as on chain. | No. Needs `Authorization: Bearer <partner JWT>` and private relay credentials from the Defuse team. |
| Track deliverable | "at least one core operation" via v2 TS SDK on BNB mainnet or testnet | "A functioning BSC testnet deployment and a live web demo", 3-minute video, X post/thread | Confidential intents in a core user flow |
| **Can we make it 100 % real without signing or funds?** | ✗ (mainnet funds + ASP) | ✓ local; BSC-testnet deploy is a script the owner runs from an eligible location | ✗ (partner credentials + mainnet) |

**Decision: single track = Zama · Confidential Onchain Finance on BSC Testnet.**
Reasons: (1) it is the only candidate whose complete privacy stack runs for real locally with zero funds and zero third-party credentials; (2) its official BSC-testnet target is confirmed in shipped code, not only in marketing; (3) prize structure (5 winners) gives the best expected value of the three; (4) the problem we solve, hiding the *size* and *outcome* of a rebalancing decision from MEV searchers and copy-traders, maps directly onto computing over encrypted values, which is FHE's natural strength and not a mixer's.

Rejected alternatives are **not** "impossible forever": Privacy Pools v2 would become viable if a BNB testnet deployment appears; NEAR if a public testnet / keyless sandbox is published. We do not build half-prototypes for them.

### Dependency caveat discovered during audit
`@openzeppelin/confidential-contracts` (ERC-7984 reference, latest `0.6.0-rc.0`) still pins `@fhevm/solidity 0.11.1`, which has **no BSC configuration**. We therefore ship a minimal, self-contained ERC-7984-style token (`ConfidentialDemoUSD`) instead of importing OZ. The vault only depends on the `confidentialTransferFrom(address,address,euint64)` shape, so it can be pointed at the official BSC-testnet `cUSDCMock` once its exact interface is verified on chain (owner step, not done here).

## 3. Problem and product

LPs and yield aggregators rebalance in public. Two failures follow:

1. **Wrong decisions.** Headline APR ignores entry/exit gas, slippage, rebalancing cost, LVR (loss-versus-rebalancing) and the yield dilution your own deposit causes. Tools also quietly treat an unknown cost as `0`, which flips losing moves into "profitable" ones.
2. **Leaked decisions.** The size of a rebalance and whether a user's threshold was met are visible in the mempool and on chain, so searchers front-run and copy-traders shadow the move.

**Confidential Yield Guard** fixes both:

* an auditable TypeScript **Ground-Truth Net EV engine** (fail-closed: missing ≠ zero), and
* an FHEVM **Confidential Yield Gate** contract that re-checks the same net-EV inequality **on encrypted amount and encrypted profit threshold** and moves encrypted funds only if it passes. A passing and a failing intent produce the same public footprint (same calls, same gas path, an encrypted transfer of either the amount or zero).

## 4. Architecture

```
            ┌───────────────────────── browser (web/) ─────────────────────────┐
 user ────▶ │  Net-EV engine (engine/)  ── GO / NO_GO / INSUFFICIENT_DATA / ERR │
            │        │ only GO unlocks ▼                                        │
            │  @fhevm/sdk: encrypt(amount, minProfit) → handles + inputProof    │
            └────────┼──────────────────────────────────────────────────────────┘
                     │ tx: submitIntent(poolId, hAmount, hMinProfit, proof, days)
                     ▼
   ┌──────────── ConfidentialYieldGate (FHEVM) ────────────┐      ┌── ConfidentialDemoUSD ──┐
   │ public, curator-attested pool profile (fail-closed:   │      │ ERC-7984-style encrypted │
   │   knownMask + maxAge, revert if incomplete/stale)     │      │ balances, operators      │
   │ pass = A·apr·D·TVL ≥ (A·(slip·365+run·D)+(gas+M)·3.65e6)·(TVL+A) │                       │
   │        ∧ 0 < A ≤ MAX ∧ M ≤ MAX        (all encrypted) │─────▶│ confidentialTransferFrom │
   │ moved = select(pass, A, 0)  → position[user][pool]    │      │ (moves A or 0, encrypted)│
   │ ACL: pass/moved/position readable only by the user    │      └──────────────────────────┘
   └───────────────────────────────────────────────────────┘
```

* `engine/` — pure TypeScript, no keys, no network. Exact BigInt mirror of the on-chain inequality + conservative float→integer mapping.
* `contracts/` — Hardhat 3 + `@fhevm/hardhat-plugin-v3`; tests run on Zama's cleartext FHEVM stack with real ACL / input-proof / HCU enforcement.
* `web/` — Vite + TypeScript. Local mode talks to a local FHEVM node via `@fhevm/sdk/viem/cleartext` and the node's unlocked dev accounts (no private key in the browser or repo). Testnet mode is *client-side wallet broadcast ready (zero private keys stored)*: an injected wallet signs; nothing has been broadcast by us.

## 5. Net-EV model (public literature only)

All money in USD in the engine; on chain in token base units (6 decimals).

| Term | Formula | Notes |
|---|---|---|
| Effective APR | `apr · TVL / (TVL + P)` | Your deposit dilutes fee/reward share. TVL ≤ 0 is invalid input. |
| Gross yield | `P · aprEff · D / 365` | Simple (non-compounded) over horizon `D` days. |
| Entry/exit gas | `gasEntryExitUsd` | Measured, round trip. |
| Entry/exit slippage | `P · slipBps / 1e4` | Round trip. |
| Rebalancing | `n30 · D/30 · (gasPerRebalance + P · 0.5 · rebalSlipBps/1e4)` | A re-center swaps ~half the position. |
| LVR | `P · σ²/8 · c · D/365` | Milionis–Moallemi–Roughgarden–Zhang (2022) CPMM result; `c = 1/(1 − (pa/pb)^{1/4})` is the Uniswap-v3 capital-efficiency factor for a range centred (geometrically) on the current price, `c = 1` for full range. Approximation, documented as such. |
| Net EV | `gross − gas − slip − rebal − LVR` | |
| Stress IL (advisory) | worst of `V(P0·(1±m)) / HODL − 1` with exact v3 range-position value | Reported, and enforced only if the user sets `maxStressLossUsd`. |
| Verdict | any required field missing/invalid → `INSUFFICIENT_DATA`; else `net ≥ minProfit` (and stress cap if set) → `GO`; else `NO_GO` | |

**Missing ≠ zero.** Every measured input is a tagged value: `{ status: 'verified', value }` or `{ status: 'missing' }`. A verified `0` is legal; a missing gas fee is never coerced to `0`. On chain, the curator's pool profile carries a `knownMask`; the gate **reverts** if any bit is unset or the profile is older than `maxAge`.

**Numeric fail-closed (blind review R1):** every USD amount and market value is capped at 1e15, concentrated-range bounds must sit at least 1e-7 % from the price (closer bounds make the concentration factor 1/0 in IEEE-754), and any non-finite intermediate returns INVALID. The verdict is `margin ≥ 0 ? GO : NO_GO`, so a NaN can never default to GO.

**On-chain mapping is conservative:** APR and TVL are floored, every cost is ceiled, so the integer gate can only be *stricter* than the float engine (property-tested).

### Reuse boundary with internal research
No code, parameters, wallet addresses, server details or data from any internal repository were read or copied. The cost decomposition above is generic DeFi accounting from public literature (Uniswap v3 whitepaper; Milionis et al., "Automated Market Making and Loss-Versus-Rebalancing", 2022).

## 6. Privacy threat model

| Adversary | Sees | Does **not** see |
|---|---|---|
| Mempool searcher / MEV bot | caller, pool id, horizon days, that an intent was submitted | amount, profit threshold, whether the gate passed, the moved amount |
| Copy-trader watching the vault | encrypted handles, events without amounts | position size, entry decision |
| Pool curator | public pool profile it published | any user amount |
| Other users | nothing beyond public events | another user's handles are ACL-protected |

**Residual leakage (explicit non-goals):** the pool id and horizon are public; the timing and the caller address are public; deposits into the demo token faucet reveal nothing more than the encrypted mint, but funding a fresh address with gas is a public link. Repeated identical intents can be correlated by timing. FHE hides values, not the transaction graph; combine with a fresh address if graph privacy matters. Zama's threshold KMS / coprocessor trust assumptions apply on testnet.

**Findings from testing (2026-12-29):**
* *Order-dependent residue:* the first transfer into a never-written encrypted balance (e.g. the vault's) emits one extra `TrivialEncrypt` executor event. An early test compared a first-ever passing intent with a later failing one and caught this extra event. It depends on call order, not on the verdict. Pass and fail now produce identical log shapes from the same warmed-up state in both orders (contract test `public footprint … in either order`). Mitigation option for production: pre-initialise vault and position handles.
* *Mock gas is value-dependent:* on the cleartext stack, a pass costs ≈ 2.46 M gas and a fail ≈ 2.36 M, because the mock stores plaintext results. On the real FHEVM host chain, handles are value-independent hashes and computation happens off chain, so gas *should* be equal. **Unverified until the BSC-testnet deployment** (owner step); top item for independent review.

**Integer-overflow guard:** FHE arithmetic wraps silently, so the gate ANDs `0 < A ≤ 2^44` and `M ≤ 2^44` into `pass` (2^44 base units ≈ 17.59M USD); public profile fields are range-checked on write, so 128-bit products cannot wrap for any accepted input.

## 7. What is real vs. not yet done

| Layer | Status |
|---|---|
| Engine maths, fail-closed semantics | Real, unit + property tested |
| FHE contracts on Zama cleartext FHEVM stack (local) | Real execution incl. ACL, input proofs, HCU limits |
| Web demo against local FHEVM node | Real transactions on the local node |
| BSC Testnet deployment | **Not done**: deploy script provided; requires the owner's own testnet key from an eligible location |
| Real FHE ciphertexts / Zama relayer | **Not exercised** here (testnet only) |
| HackQuest submission, X post, video | **Not done**: owner action from an eligible location |
