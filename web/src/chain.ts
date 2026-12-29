/**
 * Chain layer. Two modes, no private keys anywhere:
 *
 *  - local   : a `hardhat node` running Zama's cleartext FHEVM stack. Transactions and EIP-712
 *              decryption permits are signed by the node's own unlocked dev accounts through
 *              JSON-RPC (eth_sendTransaction / eth_signTypedData_v4). The browser holds no key.
 *  - testnet : BSC Testnet (chainId 97) with an injected wallet (window.ethereum) and the Zama
 *              relayer. "Client-side wallet broadcast ready (zero private keys stored)" — this
 *              path is wired but has NOT been exercised by the authors (no testnet deployment yet).
 */
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  http,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { sepolia as viemSepolia } from 'viem/chains';
import { bscTestnet as fhevmBscTestnet, defineFhevmChain, sepolia as fhevmSepolia, type FhevmChain } from '@fhevm/sdk/chains';
import { createFhevmClient, hasFhevmRuntimeConfig, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { createFhevmCleartextClient } from '@fhevm/sdk/viem/cleartext';

import { BSC_TESTNET_ID, ensureBscTestnet, type Eip1193 } from './network.ts';

export interface Deployment {
  chainId: number;
  network: string;
  deployedAt: string;
  curator: Address;
  token: Address;
  gate: Address;
  maxProfileAgeSeconds: number;
  pools: { scenarioId: string; title: string; poolId: Hex; knownMask: number }[];
  abi: { token: Abi; gate: Abi };
  fhevmChain: Parameters<typeof defineFhevmChain>[0] | null;
}

export interface OnchainProfileView {
  aprBps: bigint;
  tvlUnits: bigint;
  roundTripSlippageBps: bigint;
  runBpsPerYear: bigint;
  entryExitGasUnits: bigint;
  rebalanceGasUnitsPer30d: bigint;
  knownMask: number;
  updatedAt: number;
}

type Fhevm = ReturnType<typeof createFhevmCleartextClient>;

export interface Session {
  mode: 'local' | 'testnet';
  deployment: Deployment;
  publicClient: PublicClient;
  wallet: WalletClient;
  account: Address;
  accounts: Address[];
  fhevm: Fhevm;
}

export const LOCAL_RPC = `${location.origin}/rpc`;

async function fetchJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(path, { cache: 'no-store' });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('json')) return null; // SPA fallback returns HTML for missing files
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function loadDeployment(which: 'local' | '97'): Promise<Deployment | null> {
  return fetchJson<Deployment>(`./deployments/${which}.json`);
}

function ensureRuntime(): void {
  if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
}

export async function connectLocal(dep: Deployment): Promise<Session> {
  if (dep.fhevmChain === null) throw new Error('local deployment file has no FHEVM stack addresses');
  const chain = defineChain({
    id: dep.chainId,
    name: 'Local FHEVM (cleartext)',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [LOCAL_RPC] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(LOCAL_RPC) }) as PublicClient;
  const live = await publicClient.getChainId();
  if (live !== dep.chainId) throw new Error(`node chainId ${live} ≠ deployment ${dep.chainId}`);
  const code = await publicClient.getCode({ address: dep.gate });
  if (code === undefined || code === '0x')
    throw new Error('gate contract not found on this node — restart `npm run chain` then `npm run deploy:local`');
  const accounts = (await publicClient.request({ method: 'eth_accounts' } as never)) as Address[];
  // Account #0 is the curator; the demo user defaults to account #1.
  const account = accounts[1] ?? accounts[0];
  if (account === undefined) throw new Error('node exposes no unlocked accounts');
  const wallet = createWalletClient({ chain, account, transport: http(LOCAL_RPC) });
  ensureRuntime();
  const fhevm = createFhevmCleartextClient({ publicClient, chain: defineFhevmChain(dep.fhevmChain) as FhevmChain });
  await fhevm.ready;
  return { mode: 'local', deployment: dep, publicClient, wallet, account, accounts, fhevm };
}

/** BSC Testnet with an injected wallet. Wired, NOT exercised by the authors. */
export async function connectTestnet(dep: Deployment): Promise<Session> {
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  if (eth === undefined) throw new Error('no injected wallet (window.ethereum) found');
  if (dep.chainId !== BSC_TESTNET_ID) throw new Error(`deployment file is for chainId ${dep.chainId}, expected 97`);
  const chain = defineChain({
    id: 97,
    name: 'BNB Smart Chain Testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: { default: { http: ['https://data-seed-prebsc-1-s1.bnbchain.org:8545'] } },
  });
  const transport = custom(eth);
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as Address[];
  const account = accounts[0];
  if (account === undefined) throw new Error('wallet returned no account');
  await ensureBscTestnet(eth);
  const live = await publicClient.getChainId();
  if (live !== BSC_TESTNET_ID) throw new Error(`Wallet is on chainId ${live}; expected BSC Testnet (97)`);
  const wallet = createWalletClient({ chain, account, transport });
  ensureRuntime();
  // Zama's testnet KMSGeneration registry (protocolId 10001) lives on Sepolia for all testnets.
  const keyVerifier = createPublicClient({
    chain: viemSepolia,
    transport: http('https://ethereum-sepolia-rpc.publicnode.com'),
  });
  const fhevm = createFhevmClient({
    publicClient,
    chain: fhevmBscTestnet,
    options: { keyVerification: { chain: fhevmSepolia, client: keyVerifier } },
  }) as unknown as Fhevm;
  await fhevm.ready;
  return { mode: 'testnet', deployment: dep, publicClient, wallet, account, accounts, fhevm };
}

export function useAccount(s: Session, account: Address): Session {
  const wallet = createWalletClient({ chain: s.wallet.chain, account, transport: http(LOCAL_RPC) });
  return { ...s, account, wallet };
}

// ---------------------------------------------------------------- encryption / decryption

export async function encrypt64(s: Session, contract: Address, values: bigint[]): Promise<{ handles: Hex[]; proof: Hex }> {
  const res = await s.fhevm.encryptValues({
    values: values.map((value) => ({ type: 'euint64', value })),
    contractAddress: contract,
    userAddress: s.account,
  });
  return { handles: res.encryptedValues as unknown as Hex[], proof: res.inputProof };
}

type Permit = { keyPair: Awaited<ReturnType<Fhevm['generateTransportKeyPair']>>; signed: unknown; until: number };
const permits = new Map<string, Permit>();

/** User-decrypt handles of one contract. Signs one EIP-712 permit per account (covers token + gate). */
export async function userDecrypt(s: Session, contract: Address, handles: Hex[]): Promise<(bigint | boolean)[]> {
  const ZERO = '0x0000000000000000000000000000000000000000000000000000000000000000';
  const live = handles.filter((h) => h !== ZERO);
  if (live.length === 0) return handles.map(() => 0n);
  const key = `${s.deployment.chainId}:${s.account}`;
  let permit = permits.get(key);
  const now = Math.floor(Date.now() / 1000);
  if (permit === undefined || permit.until < now + 60) {
    const keyPair = await s.fhevm.generateTransportKeyPair();
    const durationSeconds = 24 * 3600;
    const signed = await s.fhevm.signLegacyDecryptionPermit({
      contractAddresses: [s.deployment.token, s.deployment.gate],
      startTimestamp: now - 60,
      durationSeconds,
      signerAddress: s.account,
      signer: s.wallet as never,
      transportKeyPair: keyPair,
    });
    permit = { keyPair, signed, until: now + durationSeconds };
    permits.set(key, permit);
  }
  const values = await s.fhevm.decryptValues({
    encryptedValues: live,
    contractAddress: contract,
    transportKeyPair: permit.keyPair,
    signedPermit: permit.signed as never,
  });
  const byHandle = new Map(live.map((h, i) => [h, (values[i] as { value: unknown } | undefined)?.value]));
  return handles.map((h) => {
    if (h === ZERO) return 0n; // uninitialised handle = never written = 0 by FHEVM semantics
    const v = byHandle.get(h);
    if (typeof v === 'boolean') return v;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') return BigInt(v);
    throw new Error(`could not decrypt ${h}`);
  });
}

// ---------------------------------------------------------------- contract calls

async function send(s: Session, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const { request } = await s.publicClient.simulateContract({ address, abi, functionName, args, account: s.account } as never);
  const hash = await s.wallet.writeContract(request as never);
  const receipt = await s.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`);
  return receipt;
}

function read<T>(s: Session, address: Address, abi: Abi, functionName: string, args: unknown[] = []): Promise<T> {
  return s.publicClient.readContract({ address, abi, functionName, args } as never) as Promise<T>;
}

export const api = {
  profile: (s: Session, poolId: Hex) =>
    read<OnchainProfileView>(s, s.deployment.gate, s.deployment.abi.gate, 'profileOf', [poolId]),
  usable: async (s: Session, poolId: Hex): Promise<{ ok: true } | { ok: false; reason: string }> => {
    try {
      await read(s, s.deployment.gate, s.deployment.abi.gate, 'usableProfile', [poolId]);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: revertName(e) };
    }
  },
  balanceHandle: (s: Session) =>
    read<Hex>(s, s.deployment.token, s.deployment.abi.token, 'confidentialBalanceOf', [s.account]),
  positionHandle: (s: Session, poolId: Hex) =>
    read<Hex>(s, s.deployment.gate, s.deployment.abi.gate, 'positionOf', [s.account, poolId]),
  decisionHandles: async (s: Session) => [
    await read<Hex>(s, s.deployment.gate, s.deployment.abi.gate, 'lastDecision', [s.account]),
    await read<Hex>(s, s.deployment.gate, s.deployment.abi.gate, 'lastMoved', [s.account]),
  ],
  isOperator: (s: Session) =>
    read<boolean>(s, s.deployment.token, s.deployment.abi.token, 'isOperator', [s.account, s.deployment.gate]),

  async faucet(s: Session, units: bigint) {
    const enc = await encrypt64(s, s.deployment.token, [units]);
    return send(s, s.deployment.token, s.deployment.abi.token, 'faucet', [enc.handles[0], enc.proof]);
  },
  async approve(s: Session) {
    const block = await s.publicClient.getBlock();
    return send(s, s.deployment.token, s.deployment.abi.token, 'setOperator', [
      s.deployment.gate,
      Number(block.timestamp) + 3600,
    ]);
  },
  async submit(s: Session, poolId: Hex, amount: bigint, minProfit: bigint, days: number) {
    const enc = await encrypt64(s, s.deployment.gate, [amount, minProfit]);
    const receipt = await send(s, s.deployment.gate, s.deployment.abi.gate, 'submitIntent', [
      poolId,
      enc.handles[0],
      enc.handles[1],
      enc.proof,
      days,
    ]);
    return { receipt, handles: enc.handles, proofBytes: (enc.proof.length - 2) / 2 };
  },
  async withdraw(s: Session, poolId: Hex, amount: bigint) {
    const enc = await encrypt64(s, s.deployment.gate, [amount]);
    return send(s, s.deployment.gate, s.deployment.abi.gate, 'withdraw', [poolId, enc.handles[0], enc.proof]);
  },
};

/** Extract a readable custom-error name from a viem error. */
export function revertName(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; cause?: unknown; data?: { errorName?: string } };
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur !== undefined && cur !== null; i++) {
    const c = cur as { data?: { errorName?: string }; cause?: unknown };
    if (c.data?.errorName) return c.data.errorName;
    cur = c.cause;
  }
  return err.shortMessage ?? err.message ?? String(e);
}
