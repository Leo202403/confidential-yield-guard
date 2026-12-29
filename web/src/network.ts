/** Minimal EIP-1193 shape (window.ethereum). */
export interface Eip1193 {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
}

export const BSC_TESTNET_ID = 97;
export const BSC_TESTNET_HEX = '0x61';

const ADD_PARAMS = {
  chainId: BSC_TESTNET_HEX,
  chainName: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: ['https://data-seed-prebsc-1-s1.bnbchain.org:8545'],
  blockExplorerUrls: ['https://testnet.bscscan.com'],
};

const WRONG_CHAIN = 'Please switch your wallet to BNB Smart Chain Testnet (chainId 97) and reconnect.';

async function chainIdOf(eth: Eip1193): Promise<number> {
  const raw = await eth.request({ method: 'eth_chainId' });
  return typeof raw === 'string' ? Number.parseInt(raw, 16) : Number(raw);
}

/**
 * Make sure the injected wallet is on BSC Testnet (97) before anything is read or signed: the
 * EIP-712 decryption permit is bound to chainId 97, so a wallet on mainnet would fail later and
 * confusingly. Asks the wallet to switch (adding the network if unknown), then re-checks the
 * live chain id. Throws a readable error instead of connecting to the wrong chain.
 */
export async function ensureBscTestnet(eth: Eip1193): Promise<void> {
  if ((await chainIdOf(eth)) === BSC_TESTNET_ID) return;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BSC_TESTNET_HEX }] });
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code !== 4902) throw new Error(WRONG_CHAIN);
    try {
      await eth.request({ method: 'wallet_addEthereumChain', params: [ADD_PARAMS] });
    } catch {
      throw new Error(WRONG_CHAIN);
    }
  }
  const live = await chainIdOf(eth);
  if (live !== BSC_TESTNET_ID) throw new Error(`Wallet is on chainId ${live}; expected BSC Testnet (97). ${WRONG_CHAIN}`);
}
