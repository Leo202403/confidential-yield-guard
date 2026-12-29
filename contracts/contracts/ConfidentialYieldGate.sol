// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, euint128, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface IConfidentialToken {
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64);
    function confidentialTransfer(address to, euint64 amount) external returns (euint64);
}

/// @title ConfidentialYieldGate
/// @notice Moves a user's confidential funds into a yield strategy ONLY IF the ground-truth net
///         expected value clears the user's own profit threshold, computed on encrypted values:
///
///             gross − costs ≥ minProfit
///         ⇔  A·apr·D·TVL ≥ (A·(slip·365 + run·D) + (fixed + M)·3,650,000) · (TVL + A)
///
///         A (amount) and M (min profit) stay encrypted end to end. The pool profile (APR, TVL,
///         costs) is public, curator-attested and FAIL-CLOSED: if any field is not attested, or the
///         profile is stale, the gate reverts instead of assuming zero.
///
///         A passing and a failing intent are indistinguishable on chain: both run the same FHE
///         program and both call the token with an encrypted amount (A or 0).
/// @dev    Integer model mirrored exactly by `engine/src/onchain.ts#onchainGate`.
contract ConfidentialYieldGate is ZamaMultiChainConfig {
    // ---- bounds: chosen so every 128-bit intermediate stays < 2^128 (see engine property test) ----
    uint64 public constant MAX_AMOUNT = 2 ** 44;
    uint64 public constant MAX_TVL_UNITS = 2 ** 50;
    uint64 public constant MAX_APR_BPS = 1_000_000;
    uint32 public constant MAX_SLIPPAGE_BPS = 10_000;
    uint64 public constant MAX_RUN_BPS_PER_YEAR = 1_000_000;
    uint64 public constant MAX_ENTRY_EXIT_GAS_UNITS = 2 ** 42;
    uint64 public constant MAX_REBALANCE_GAS_UNITS_PER_30D = 2 ** 34;
    uint16 public constant MAX_HORIZON_DAYS = 3650;
    uint128 internal constant BPS_YEAR = 10_000 * 365;

    // ---- knownMask bits: one per attested field ----
    uint8 public constant F_APR = 1 << 0;
    uint8 public constant F_TVL = 1 << 1;
    uint8 public constant F_SLIPPAGE = 1 << 2;
    uint8 public constant F_RUN = 1 << 3;
    uint8 public constant F_ENTRY_EXIT_GAS = 1 << 4;
    uint8 public constant F_REBALANCE_GAS = 1 << 5;
    uint8 public constant ALL_KNOWN = 0x3f;

    struct PoolProfile {
        uint64 aprBps;
        uint64 tvlUnits;
        uint32 roundTripSlippageBps;
        uint64 runBpsPerYear;
        uint64 entryExitGasUnits;
        uint64 rebalanceGasUnitsPer30d;
        uint8 knownMask;
        uint48 updatedAt;
    }

    IConfidentialToken public immutable token;
    uint48 public immutable maxProfileAge;
    address public curator;
    uint256 public intentCount;

    mapping(bytes32 poolId => PoolProfile) private _profiles;
    mapping(address user => mapping(bytes32 poolId => euint64)) private _positions;
    mapping(address user => ebool) private _lastDecision;
    mapping(address user => euint64) private _lastMoved;

    event CuratorChanged(address indexed previous, address indexed next);
    event PoolProfileSet(bytes32 indexed poolId, uint8 knownMask, uint48 updatedAt);
    /// @dev Deliberately carries no amount, no threshold and no pass/fail bit.
    event IntentSubmitted(uint256 indexed intentId, address indexed user, bytes32 indexed poolId, uint16 horizonDays);
    event WithdrawalRequested(address indexed user, bytes32 indexed poolId);

    error NotCurator(address caller);
    error UnknownPool(bytes32 poolId);
    error ProfileIncomplete(bytes32 poolId, uint8 knownMask);
    error ProfileStale(bytes32 poolId, uint48 updatedAt, uint48 maxAge);
    error ProfileOutOfBounds(bytes32 poolId, uint8 field);
    error BadHorizon(uint16 horizonDays);
    error ZeroAddress();
    error BadMaxProfileAge();

    modifier onlyCurator() {
        if (msg.sender != curator) revert NotCurator(msg.sender);
        _;
    }

    constructor(IConfidentialToken token_, address curator_, uint48 maxProfileAge_) {
        if (address(token_) == address(0) || curator_ == address(0)) revert ZeroAddress();
        if (maxProfileAge_ == 0) revert BadMaxProfileAge();
        token = token_;
        curator = curator_;
        maxProfileAge = maxProfileAge_;
        emit CuratorChanged(address(0), curator_);
    }

    function setCurator(address next) external onlyCurator {
        if (next == address(0)) revert ZeroAddress();
        emit CuratorChanged(curator, next);
        curator = next;
    }

    /// @notice Publish (or refresh) a public pool+strategy profile. Unattested fields must be
    ///         left out of `knownMask`; their values are ignored and the gate will refuse the pool.
    function setPoolProfile(bytes32 poolId, PoolProfile calldata p) external onlyCurator {
        uint8 mask = p.knownMask & ALL_KNOWN;
        if (mask & F_APR != 0 && p.aprBps > MAX_APR_BPS) revert ProfileOutOfBounds(poolId, F_APR);
        if (mask & F_TVL != 0 && (p.tvlUnits == 0 || p.tvlUnits > MAX_TVL_UNITS)) revert ProfileOutOfBounds(poolId, F_TVL);
        if (mask & F_SLIPPAGE != 0 && p.roundTripSlippageBps > MAX_SLIPPAGE_BPS)
            revert ProfileOutOfBounds(poolId, F_SLIPPAGE);
        if (mask & F_RUN != 0 && p.runBpsPerYear > MAX_RUN_BPS_PER_YEAR) revert ProfileOutOfBounds(poolId, F_RUN);
        if (mask & F_ENTRY_EXIT_GAS != 0 && p.entryExitGasUnits > MAX_ENTRY_EXIT_GAS_UNITS)
            revert ProfileOutOfBounds(poolId, F_ENTRY_EXIT_GAS);
        if (mask & F_REBALANCE_GAS != 0 && p.rebalanceGasUnitsPer30d > MAX_REBALANCE_GAS_UNITS_PER_30D)
            revert ProfileOutOfBounds(poolId, F_REBALANCE_GAS);

        PoolProfile memory stored = p;
        stored.knownMask = mask;
        stored.updatedAt = uint48(block.timestamp);
        _profiles[poolId] = stored;
        emit PoolProfileSet(poolId, mask, stored.updatedAt);
    }

    function profileOf(bytes32 poolId) external view returns (PoolProfile memory) {
        return _profiles[poolId];
    }

    /// @notice Reverts with the precise fail-closed reason, or returns the usable profile.
    function usableProfile(bytes32 poolId) public view returns (PoolProfile memory p) {
        p = _profiles[poolId];
        if (p.updatedAt == 0) revert UnknownPool(poolId);
        if (p.knownMask != ALL_KNOWN) revert ProfileIncomplete(poolId, p.knownMask);
        if (block.timestamp > uint256(p.updatedAt) + maxProfileAge) revert ProfileStale(poolId, p.updatedAt, maxProfileAge);
    }

    /// @notice Submit an encrypted rebalancing intent. Requires this contract to be an operator of
    ///         the caller on `token`. Funds move only if the encrypted net-EV gate passes AND the
    ///         caller's encrypted balance covers the amount; otherwise an encrypted 0 moves.
    function submitIntent(
        bytes32 poolId,
        externalEuint64 encryptedAmount,
        externalEuint64 encryptedMinProfit,
        bytes calldata inputProof,
        uint16 horizonDays
    ) external returns (uint256 intentId) {
        if (horizonDays == 0 || horizonDays > MAX_HORIZON_DAYS) revert BadHorizon(horizonDays);
        PoolProfile memory p = usableProfile(poolId);

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        ebool pass = _gate(p, horizonDays, amount, FHE.fromExternal(encryptedMinProfit, inputProof));
        _settle(poolId, pass, amount);

        intentId = ++intentCount;
        emit IntentSubmitted(intentId, msg.sender, poolId, horizonDays);
    }

    /// @dev Pull `select(pass, amount, 0)` from the caller and book it. Same FHE program either way.
    function _settle(bytes32 poolId, ebool pass, euint64 amount) internal {
        euint64 requested = FHE.select(pass, amount, FHE.asEuint64(0));
        FHE.allowTransient(requested, address(token));
        euint64 moved = token.confidentialTransferFrom(msg.sender, address(this), requested);

        euint64 position = FHE.add(_positions[msg.sender][poolId], moved);
        _positions[msg.sender][poolId] = position;
        FHE.allowThis(position);
        FHE.allow(position, msg.sender);

        _lastDecision[msg.sender] = pass;
        FHE.allowThis(pass);
        FHE.allow(pass, msg.sender);

        _lastMoved[msg.sender] = moved;
        FHE.allowThis(moved);
        FHE.allow(moved, msg.sender);
    }

    /// @notice Withdraw an encrypted amount from a position (capped at the position, else 0 moves).
    function withdraw(bytes32 poolId, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 position = _positions[msg.sender][poolId];
        euint64 out = FHE.select(FHE.le(amount, position), amount, FHE.asEuint64(0));
        euint64 remaining = FHE.sub(position, out);
        _positions[msg.sender][poolId] = remaining;
        FHE.allowThis(remaining);
        FHE.allow(remaining, msg.sender);

        FHE.allowTransient(out, address(token));
        token.confidentialTransfer(msg.sender, out);
        emit WithdrawalRequested(msg.sender, poolId);
    }

    function positionOf(address user, bytes32 poolId) external view returns (euint64) {
        return _positions[user][poolId];
    }

    /// @notice Encrypted pass/fail of the caller's last intent (decryptable by that user only).
    function lastDecision(address user) external view returns (ebool) {
        return _lastDecision[user];
    }

    function lastMoved(address user) external view returns (euint64) {
        return _lastMoved[user];
    }

    /// @notice Public, amount-independent part of the cost over the horizon (token units).
    function fixedCostUnits(PoolProfile memory p, uint16 horizonDays) public pure returns (uint128) {
        return uint128(p.entryExitGasUnits) + (uint128(p.rebalanceGasUnitsPer30d) * horizonDays + 29) / 30;
    }

    function _gate(
        PoolProfile memory p,
        uint16 horizonDays,
        euint64 amount,
        euint64 minProfit
    ) internal returns (ebool) {
        return FHE.and(_profitable(p, horizonDays, amount, minProfit), _inRange(amount, minProfit));
    }

    /// @dev gross − costs ≥ minProfit, multiplied through by 1e4·365·(TVL + A) > 0.
    function _profitable(
        PoolProfile memory p,
        uint16 horizonDays,
        euint64 amount,
        euint64 minProfit
    ) internal returns (ebool) {
        uint128 d = horizonDays;
        // Plaintext factors fit easily: apr·D·TVL ≤ 1e6·3650·2^50 < 2^82.
        uint128 grossFactor = uint128(p.aprBps) * d * uint128(p.tvlUnits);
        uint128 costFactor = uint128(p.roundTripSlippageBps) * 365 + uint128(p.runBpsPerYear) * d;

        euint128 a = FHE.asEuint128(amount);
        euint128 fixedPlusMin = FHE.mul(FHE.add(FHE.asEuint128(minProfit), fixedCostUnits(p, horizonDays)), BPS_YEAR);
        euint128 rhs = FHE.mul(FHE.add(FHE.mul(a, costFactor), fixedPlusMin), FHE.add(a, uint128(p.tvlUnits)));
        return FHE.ge(FHE.mul(a, grossFactor), rhs);
    }

    /// @dev Wrap guard: FHE arithmetic is modular, so out-of-range inputs must fail the gate.
    function _inRange(euint64 amount, euint64 minProfit) internal returns (ebool) {
        ebool positive = FHE.gt(amount, uint64(0));
        ebool bounded = FHE.le(amount, MAX_AMOUNT);
        return FHE.and(FHE.and(positive, bounded), FHE.le(minProfit, MAX_AMOUNT));
    }
}
