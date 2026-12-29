// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title ConfidentialDemoUSD (cDUSD)
/// @notice A deliberately small ERC-7984-shaped confidential token for local and testnet demos.
///         Balances and transfer amounts are FHE ciphertext handles; only the holder (and contracts
///         the holder's operations explicitly allow) can decrypt them.
/// @dev    Why not OpenZeppelin's ERC7984? At the time of writing OpenZeppelin confidential-contracts
///         (≤ 0.6.0-rc.0) pins fhevm-solidity 0.11.1, which has no BNB Smart Chain configuration.
///         This token keeps the same call shapes the gate relies on (`confidentialTransferFrom`,
///         `confidentialTransfer`, operators with expiry) so the gate can be pointed at a real
///         ERC-7984 token later. It has a public encrypted faucet: it is a TEST token with no value.
contract ConfidentialDemoUSD is ZamaMultiChainConfig {
    string public constant name = "Confidential Demo USD";
    string public constant symbol = "cDUSD";
    uint8 public constant decimals = 6;

    /// @notice Per-call faucet cap: 100,000 cDUSD. Larger requests mint an encrypted 0.
    uint64 public constant FAUCET_CAP = 100_000 * 1e6;

    mapping(address holder => euint64) private _balances;
    mapping(address holder => mapping(address spender => uint48 until)) private _operators;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 indexed amount);
    event OperatorSet(address indexed holder, address indexed operator, uint48 until);

    error UnauthorizedSpender(address holder, address spender);
    error UnauthorizedUseOfEncryptedAmount(euint64 amount, address user);
    error InvalidReceiver(address receiver);

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function isOperator(address holder, address spender) public view returns (bool) {
        return holder == spender || block.timestamp <= _operators[holder][spender];
    }

    /// @notice Let `operator` move your tokens until timestamp `until` (0 revokes).
    function setOperator(address operator, uint48 until) external {
        _operators[msg.sender][operator] = until;
        emit OperatorSet(msg.sender, operator, until);
    }

    /// @notice Testnet faucet with an encrypted amount: observers cannot see how much you took.
    function faucet(externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64 minted) {
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        minted = FHE.select(FHE.le(requested, FAUCET_CAP), requested, FHE.asEuint64(0));
        euint64 newBalance = FHE.add(_balances[msg.sender], minted);
        _balances[msg.sender] = newBalance;
        FHE.allowThis(newBalance);
        FHE.allow(newBalance, msg.sender);
        FHE.allow(minted, msg.sender);
        emit ConfidentialTransfer(address(0), msg.sender, minted);
    }

    /// @notice Transfer an amount the caller encrypted client-side.
    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64) {
        return _transfer(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    /// @notice Transfer an amount handle the caller is already allowed to use (contract-to-contract).
    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        if (!FHE.isAllowed(amount, msg.sender)) revert UnauthorizedUseOfEncryptedAmount(amount, msg.sender);
        return _transfer(msg.sender, to, amount);
    }

    /// @notice Operator transfer. Moves `amount` if `from` has enough balance, else moves an encrypted 0.
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64) {
        if (!isOperator(from, msg.sender)) revert UnauthorizedSpender(from, msg.sender);
        if (!FHE.isAllowed(amount, msg.sender)) revert UnauthorizedUseOfEncryptedAmount(amount, msg.sender);
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        if (to == address(0)) revert InvalidReceiver(to);
        ebool enough = FHE.ge(_balances[from], amount);
        transferred = FHE.select(enough, amount, FHE.asEuint64(0));

        euint64 fromBalance = FHE.sub(_balances[from], transferred);
        _balances[from] = fromBalance;
        FHE.allowThis(fromBalance);
        FHE.allow(fromBalance, from);

        euint64 toBalance = FHE.add(_balances[to], transferred);
        _balances[to] = toBalance;
        FHE.allowThis(toBalance);
        FHE.allow(toBalance, to);

        FHE.allowThis(transferred);
        FHE.allow(transferred, from);
        FHE.allow(transferred, to);
        FHE.allowTransient(transferred, msg.sender);
        emit ConfidentialTransfer(from, to, transferred);
    }
}
