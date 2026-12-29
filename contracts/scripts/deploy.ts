/**
 * Deploys ConfidentialDemoUSD + ConfidentialYieldGate and publishes the three demo pool profiles.
 *
 *   localhost  : npm run chain   (terminal 1)  →  npm run deploy:local   (terminal 2)
 *   bscTestnet : npm run deploy:bscTestnet  — run by the OWNER with their own testnet key, set via
 *                `npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY` (never committed, never in this repo).
 *
 * Writes web/public/deployments/<local|chainId>.json (addresses + ABIs only; no keys, no secrets).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { network } from 'hardhat';
import { keccak256, toHex } from 'viem';

import { SCENARIOS, toOnchainProfile } from '@yield-guard/engine';

const ALL_KNOWN = 0x3f;
const F_ENTRY_EXIT_GAS = 1 << 4;
const MAX_PROFILE_AGE_SECONDS = 7 * 24 * 60 * 60;

const connection = await network.getOrCreate();
const { viem, fhevm } = connection;
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();

console.log(`network=${connection.networkName} chainId=${chainId} deployer=${deployer.account.address}`);

const token = await viem.deployContract('ConfidentialDemoUSD');
const gate = await viem.deployContract('ConfidentialYieldGate', [
  token.address,
  deployer.account.address,
  MAX_PROFILE_AGE_SECONDS,
]);
console.log(`ConfidentialDemoUSD   ${token.address}`);
console.log(`ConfidentialYieldGate ${gate.address}`);

const pools = [];
for (const s of SCENARIOS) {
  const complete = s.market.entryExitGasUsd.status === 'verified';
  // The "missing gas" pool is published WITHOUT the gas bit: the gate must refuse it on chain too.
  const base = complete ? s : SCENARIOS.find((x) => x.id === 'stable-go')!;
  const prof = toOnchainProfile(base.market, base.plan.range);
  const knownMask = complete ? ALL_KNOWN : ALL_KNOWN & ~F_ENTRY_EXIT_GAS;
  const poolId = keccak256(toHex(`yield-guard-demo:${s.id}`));
  const hash = await gate.write.setPoolProfile([
    poolId,
    {
      aprBps: prof.aprBps,
      tvlUnits: prof.tvlUnits,
      roundTripSlippageBps: Number(prof.roundTripSlippageBps),
      runBpsPerYear: prof.runBpsPerYear,
      entryExitGasUnits: complete ? prof.entryExitGasUnits : 0n,
      rebalanceGasUnitsPer30d: prof.rebalanceGasUnitsPer30d,
      knownMask,
      updatedAt: 0,
    },
  ]);
  await publicClient.waitForTransactionReceipt({ hash });
  pools.push({ scenarioId: s.id, title: s.title, poolId, knownMask });
  console.log(`profile ${s.id.padEnd(14)} mask=0x${knownMask.toString(16)} ${poolId}`);
}

const out = {
  chainId,
  network: connection.networkName,
  deployedAt: new Date().toISOString(),
  curator: deployer.account.address,
  token: token.address,
  gate: gate.address,
  maxProfileAgeSeconds: MAX_PROFILE_AGE_SECONDS,
  pools,
  abi: { token: token.abi, gate: gate.abi },
  // Local cleartext FHEVM stack addresses (only on a development node). Public chains use the
  // SDK's built-in chain definitions instead.
  fhevmChain:
    chainId === 31337 ? JSON.parse(JSON.stringify(fhevm.client.chain, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) : null,
};

const here = dirname(fileURLToPath(import.meta.url));
const file = resolve(here, `../../web/public/deployments/${chainId === 31337 ? 'local' : chainId}.json`);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log(`wrote ${file}`);
