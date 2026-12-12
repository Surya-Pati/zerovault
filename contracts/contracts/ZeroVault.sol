// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title ZeroVault
 * @dev Trustless escrow and partial-disclosure system for zero-day vulnerability sales.
 * @notice Hardened v2+ introduces:
 *         - Seller-bound escrowId = keccak256(abi.encode(seller, merkleRoot)) to eliminate Merkle-root front-running.
 *         - Packed Escrow storage layout (7 fixed slots) and cached SLOADs for lower gas costs.
 *         - Mandatory askingPrice enforcement at commit to defeat 0.001 ETH griefing locks.
 *         - On-chain IPFS payload CID hash storage & buyer secp256k1 public key registration for ECIES.
 *         - Pause clock freeze & time dilation accumulator across commit and lock phases.
 *         - CEI pattern, ReentrancyGuard on external ETH/value entrypoints, AccessControl, and pull-over-push refund ledger.
 */
contract ZeroVault is ReentrancyGuard, AccessControl, Pausable {
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");

    enum State {
        NONE,
        COMMITTED,
        BOUNTY_LOCKED,
        SETTLED,
        EXPIRED,
        REFUNDED
    }

    struct Escrow {
        bytes32 keyHash;          // Slot 0
        bytes32 ipfsHash;         // Slot 1
        address seller;           // Slot 2 (20B)
        uint48 commitTimestamp;   // Slot 2 (6B)
        uint48 bountyLockedAt;    // Slot 2 (6B) -> 32B total
        address vendor;           // Slot 3 (20B)
        uint48 pauseOffset;       // Slot 3 (6B)
        State state;              // Slot 3 (1B) -> 27B total
        uint128 askingPrice;      // Slot 4 (16B)
        uint128 bountyAmount;     // Slot 4 (16B) -> 32B total
        bytes buyerPublicKey;     // Slot 5
        bytes encryptedKey;       // Slot 6
    }

    /// @notice Minimum bounty amount to prevent dust attacks (0.001 ETH)
    uint256 public constant MIN_BOUNTY = 1e15;

    /// @notice Dead man's switch timeout
    uint256 public immutable COMMIT_TIMEOUT;

    /// @notice Reclaim timeout after bounty lock
    uint256 public immutable RECLAIM_TIMEOUT;

    /// @notice Timestamp when contract was paused (0 if not currently paused)
    uint256 public pausedAt;

    /// @notice Cumulative paused duration across all pause periods to dilate escrow deadlines
    uint256 public totalPausedTime;

    mapping(bytes32 => Escrow) public escrows;

    /// @notice KYC whitelist — only verified buyers can lock bounties
    mapping(address => bool) public isKYCVerified;

    /// @notice Internal refund/withdrawal ledger following pull-over-push pattern
    mapping(address => uint256) public refunds;

    event VulnerabilityCommitted(
        bytes32 indexed escrowId,
        bytes32 indexed merkleRoot,
        address indexed seller,
        address vendor,
        bytes32 keyHash,
        uint256 askingPrice,
        bytes32 ipfsHash
    );
    event BountyLocked(
        bytes32 indexed escrowId,
        address indexed buyer,
        uint256 amount,
        bytes buyerPublicKey
    );
    event SettlementConfirmed(
        bytes32 indexed escrowId,
        bytes32 keyHash,
        bytes encryptedKey
    );
    event VaultExpired(bytes32 indexed escrowId);
    event BountyReclaimed(bytes32 indexed escrowId);
    event KYCStatusUpdated(address indexed user, bool status);
    event RefundWithdrawn(address indexed recipient, uint256 amount);

    error InvalidState();
    error Unauthorized();
    error InvalidKey();
    error TimeoutNotReached();
    error InvalidAmount();
    error EscrowAlreadyExists();
    error ZeroAddress();
    error KYCNotVerified();
    error TransferFailed();
    error InvalidHash();
    error ReclaimTimeoutPassed();

    constructor(uint256 deadManSwitchWindow, uint256 reclaimWindow) {
        COMMIT_TIMEOUT = deadManSwitchWindow;
        RECLAIM_TIMEOUT = reclaimWindow;
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
    }

    /**
     * @notice Computes the deterministic escrow identifier bound to (seller, merkleRoot).
     */
    function getEscrowId(address seller, bytes32 merkleRoot) public pure returns (bytes32) {
        return keccak256(abi.encode(seller, merkleRoot));
    }

    /**
     * @notice Commits a new vulnerability to the vault bound to msg.sender.
     * @param merkleRoot The Merkle root of the vulnerability payload leaves.
     * @param keyHash The keccak256 hash of the AES decryption key.
     * @param vendor The address of the authorized buyer/vendor (address(0) for open listing).
     * @param askingPrice The minimum bounty in Wei required to lock this listing.
     * @param ipfsHash The keccak256 digest of the IPFS CID containing the encrypted payload.
     * @return escrowId The deterministic seller-bound escrow identifier.
     */
    function commitVulnerability(
        bytes32 merkleRoot,
        bytes32 keyHash,
        address vendor,
        uint256 askingPrice,
        bytes32 ipfsHash
    ) external whenNotPaused returns (bytes32 escrowId) {
        if (merkleRoot == bytes32(0) || keyHash == bytes32(0) || ipfsHash == bytes32(0)) {
            revert InvalidHash();
        }
        if (askingPrice < MIN_BOUNTY || askingPrice > type(uint128).max) {
            revert InvalidAmount();
        }
        if (msg.sender == vendor) {
            revert Unauthorized();
        }

        escrowId = getEscrowId(msg.sender, merkleRoot);
        Escrow storage escrow = escrows[escrowId];
        if (escrow.state != State.NONE) {
            revert EscrowAlreadyExists();
        }

        escrow.keyHash = keyHash;
        escrow.ipfsHash = ipfsHash;
        escrow.seller = msg.sender;
        escrow.commitTimestamp = uint48(block.timestamp);
        escrow.vendor = vendor;
        escrow.pauseOffset = uint48(totalPausedTime);
        escrow.state = State.COMMITTED;
        escrow.askingPrice = uint128(askingPrice);

        emit VulnerabilityCommitted(escrowId, merkleRoot, msg.sender, vendor, keyHash, askingPrice, ipfsHash);
    }

    /**
     * @notice Verifies if a partial disclosure leaf is part of the committed Merkle root.
     */
    function verifyPartialLeaf(
        bytes32 merkleRoot,
        bytes32 leaf,
        bytes32[] calldata proof
    ) public pure returns (bool) {
        return MerkleProof.verify(proof, merkleRoot, leaf);
    }

    /**
     * @notice Locks the bounty for a committed vulnerability.
     * @dev Only the designated vendor (or any KYC buyer if open listing) can lock the bounty.
     */
    function lockBounty(
        bytes32 escrowId,
        bytes calldata buyerPublicKey
    ) external payable nonReentrant whenNotPaused {
        Escrow storage escrow = escrows[escrowId];
        if (escrow.state != State.COMMITTED) {
            revert InvalidState();
        }
        if (!isKYCVerified[msg.sender]) {
            revert KYCNotVerified();
        }

        uint256 keyLen = buyerPublicKey.length;
        bytes1 prefix = keyLen > 0 ? buyerPublicKey[0] : bytes1(0);
        bool isValidKey = (keyLen == 33 && (prefix == 0x02 || prefix == 0x03)) ||
                          (keyLen == 65 && prefix == 0x04);
        if (!isValidKey) {
            revert InvalidKey();
        }

        address currentVendor = escrow.vendor;
        if (currentVendor == address(0)) {
            if (msg.sender == escrow.seller) revert Unauthorized();
            escrow.vendor = msg.sender;
        } else if (msg.sender != currentVendor) {
            revert Unauthorized();
        }

        if (msg.value < escrow.askingPrice || msg.value > type(uint128).max) {
            revert InvalidAmount();
        }

        // EFFECTS
        escrow.bountyAmount = uint128(msg.value);
        escrow.bountyLockedAt = uint48(block.timestamp);
        uint48 currentPaused = uint48(totalPausedTime);
        if (escrow.pauseOffset != currentPaused) {
            escrow.pauseOffset = currentPaused;
        }
        escrow.buyerPublicKey = buyerPublicKey;
        escrow.state = State.BOUNTY_LOCKED;

        emit BountyLocked(escrowId, msg.sender, msg.value, buyerPublicKey);
    }

    /**
     * @notice Atomically verifies keyHash and reveals the ECIES-encrypted key for the buyer.
     */
    function revealAndClaim(
        bytes32 escrowId,
        bytes calldata decryptionKey,
        bytes calldata encryptedKeyForBuyer
    ) external whenNotPaused {
        Escrow storage escrow = escrows[escrowId];

        // CHECKS
        if (escrow.state != State.BOUNTY_LOCKED) {
            revert InvalidState();
        }
        if (msg.sender != escrow.seller) {
            revert Unauthorized();
        }
        if (encryptedKeyForBuyer.length < 65) {
            revert InvalidKey();
        }
        bytes32 keyHash = escrow.keyHash;
        if (keccak256(decryptionKey) != keyHash) {
            revert InvalidKey();
        }

        uint256 pausedDuration = totalPausedTime - uint256(escrow.pauseOffset);
        if (block.timestamp > uint256(escrow.bountyLockedAt) + RECLAIM_TIMEOUT + pausedDuration) {
            revert ReclaimTimeoutPassed();
        }

        // EFFECTS
        escrow.state = State.SETTLED;
        escrow.encryptedKey = encryptedKeyForBuyer;
        uint256 amount = escrow.bountyAmount;
        escrow.bountyAmount = 0;
        refunds[msg.sender] += amount;

        emit SettlementConfirmed(escrowId, keyHash, encryptedKeyForBuyer);
    }

    /**
     * @notice Triggers the dead man's switch if no buyer locks the bounty within the commit window.
     */
    function triggerDeadMansSwitch(bytes32 escrowId) external whenNotPaused {
        Escrow storage escrow = escrows[escrowId];
        if (escrow.state != State.COMMITTED) {
            revert InvalidState();
        }
        if (msg.sender != escrow.seller) {
            revert Unauthorized();
        }

        uint256 pausedDuration = totalPausedTime - uint256(escrow.pauseOffset);
        if (block.timestamp <= uint256(escrow.commitTimestamp) + COMMIT_TIMEOUT + pausedDuration) {
            revert TimeoutNotReached();
        }

        escrow.state = State.EXPIRED;
        emit VaultExpired(escrowId);
    }

    /**
     * @notice Reclaims the locked bounty if the seller fails to reveal within the reclaim timeout.
     */
    function reclaimBounty(bytes32 escrowId) external whenNotPaused {
        Escrow storage escrow = escrows[escrowId];
        if (escrow.state != State.BOUNTY_LOCKED) {
            revert InvalidState();
        }
        if (msg.sender != escrow.vendor) {
            revert Unauthorized();
        }

        uint256 pausedDuration = totalPausedTime - uint256(escrow.pauseOffset);
        if (block.timestamp <= uint256(escrow.bountyLockedAt) + RECLAIM_TIMEOUT + pausedDuration) {
            revert TimeoutNotReached();
        }

        // EFFECTS
        escrow.state = State.REFUNDED;
        uint256 amount = escrow.bountyAmount;
        escrow.bountyAmount = 0;
        refunds[msg.sender] += amount;

        emit BountyReclaimed(escrowId);
    }

    /**
     * @notice Withdraws available funds from the internal refunds/payout ledger.
     * @dev Intentionally does NOT enforce whenNotPaused so users can always withdraw settled/refunded funds.
     */
    function withdrawRefund() external nonReentrant {
        uint256 amount = refunds[msg.sender];
        if (amount == 0) {
            revert InvalidAmount();
        }

        // EFFECTS
        refunds[msg.sender] = 0;

        // INTERACTIONS
        (bool success, ) = msg.sender.call{value: amount}("");
        if (!success) revert TransferFailed();

        emit RefundWithdrawn(msg.sender, amount);
    }

    /**
     * @notice Sets the KYC verification status for a single buyer address.
     */
    function setKYCStatus(address user, bool status) external onlyRole(ADMIN_ROLE) {
        if (user == address(0)) revert ZeroAddress();
        if (isKYCVerified[user] == status) return;
        isKYCVerified[user] = status;
        emit KYCStatusUpdated(user, status);
    }

    /**
     * @notice Sets the KYC verification status for a batch of buyer addresses.
     */
    function batchSetKYCStatus(address[] calldata users, bool status) external onlyRole(ADMIN_ROLE) {
        uint256 len = users.length;
        for (uint256 i = 0; i < len; ) {
            address user = users[i];
            if (user == address(0)) revert ZeroAddress();
            if (isKYCVerified[user] != status) {
                isKYCVerified[user] = status;
                emit KYCStatusUpdated(user, status);
            }
            unchecked { ++i; }
        }
    }

    /// @notice Emergency pause — only admin. Captures timestamp to dilate active escrow clocks.
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
        pausedAt = block.timestamp;
    }

    /// @notice Unpause — only admin. Accumulates paused time into totalPausedTime.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
        unchecked {
            totalPausedTime += (block.timestamp - pausedAt);
        }
        pausedAt = 0;
    }

    /**
     * @notice Helper to compute effective elapsed active lock time for an escrow.
     * @dev Returns 0 if escrow is not in BOUNTY_LOCKED state.
     */
    function getActiveLockElapsed(bytes32 escrowId) external view returns (uint256) {
        Escrow storage escrow = escrows[escrowId];
        uint256 lockedAt = uint256(escrow.bountyLockedAt);
        if (escrow.state != State.BOUNTY_LOCKED || lockedAt == 0) return 0;

        uint256 pausedTime = totalPausedTime - uint256(escrow.pauseOffset);
        if (paused()) {
            pausedTime += (block.timestamp - pausedAt);
        }
        uint256 totalElapsed = block.timestamp - lockedAt;
        return totalElapsed > pausedTime ? totalElapsed - pausedTime : 0;
    }
}
