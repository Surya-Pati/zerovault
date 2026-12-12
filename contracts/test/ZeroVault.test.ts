import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { ZeroVault } from "../typechain-types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

function computeEscrowId(sellerAddress: string, root: string): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [sellerAddress, root])
  );
}

describe("ZeroVault v2", function () {
  let zeroVault: ZeroVault;
  let owner: HardhatEthersSigner;
  let seller: HardhatEthersSigner;
  let vendor: HardhatEthersSigner;
  let attacker: HardhatEthersSigner;
  let escrowId: string;

  const merkleRoot = ethers.keccak256(ethers.toUtf8Bytes("dummy_root"));
  const decryptionKey = "my_secret_decryption_key";
  const decryptionKeyBytes = ethers.toUtf8Bytes(decryptionKey);
  const keyHash = ethers.keccak256(decryptionKeyBytes);
  const ipfsHash = ethers.keccak256(ethers.toUtf8Bytes("QmTestIPFSCID123456789"));
  const askingPrice = ethers.parseEther("0.5");
  const bountyAmount = ethers.parseEther("1.0");

  // Valid 33-byte compressed secp256k1 public key (starts with 0x02)
  const validBuyerCompressedPubKey = "0x02" + "11".repeat(32);
  // Valid 65-byte uncompressed secp256k1 public key (starts with 0x04)
  const validBuyerUncompressedPubKey = "0x04" + "22".repeat(64);
  // Invalid public key (e.g. 32 bytes)
  const invalidPubKey = "0x" + "33".repeat(32);

  // ECIES encrypted key payload (>= 65 bytes, e.g. 93 bytes from @zerovault/shared)
  const validEncryptedKey = "0x" + "aa".repeat(93);
  const invalidShortEncryptedKey = "0x" + "aa".repeat(32);

  beforeEach(async function () {
    [owner, seller, vendor, attacker] = await ethers.getSigners();
    const ZeroVaultFactory = await ethers.getContractFactory("ZeroVault");
    zeroVault = await ZeroVaultFactory.deploy(7 * 24 * 60 * 60, 14 * 24 * 60 * 60);
    await zeroVault.connect(owner).setKYCStatus(vendor.address, true);
    escrowId = computeEscrowId(seller.address, merkleRoot);
  });

  describe("commitVulnerability v2", function () {
    it("should allow a seller to commit a vulnerability with seller-bound escrowId", async function () {
      expect(await zeroVault.getEscrowId(seller.address, merkleRoot)).to.equal(escrowId);

      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash)
      )
        .to.emit(zeroVault, "VulnerabilityCommitted")
        .withArgs(escrowId, merkleRoot, seller.address, vendor.address, keyHash, askingPrice, ipfsHash);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(1); // COMMITTED
      expect(escrow.seller).to.equal(seller.address);
      expect(escrow.vendor).to.equal(vendor.address);
      expect(escrow.keyHash).to.equal(keyHash);
      expect(escrow.ipfsHash).to.equal(ipfsHash);
      expect(escrow.askingPrice).to.equal(askingPrice);
      expect(escrow.bountyAmount).to.equal(0);
    });

    it("should defeat merkleRoot front-running (attacker commit does not block genuine seller)", async function () {
      const attackerKeyHash = ethers.keccak256(ethers.toUtf8Bytes("attacker_key"));
      const attackerEscrowId = computeEscrowId(attacker.address, merkleRoot);

      // Attacker monitors merkleRoot and commits first
      await expect(
        zeroVault
          .connect(attacker)
          .commitVulnerability(merkleRoot, attackerKeyHash, ethers.ZeroAddress, askingPrice, ipfsHash)
      )
        .to.emit(zeroVault, "VulnerabilityCommitted")
        .withArgs(attackerEscrowId, merkleRoot, attacker.address, ethers.ZeroAddress, attackerKeyHash, askingPrice, ipfsHash);

      // Genuine seller can still commit the exact same merkleRoot under their own seller-bound escrowId
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash)
      )
        .to.emit(zeroVault, "VulnerabilityCommitted")
        .withArgs(escrowId, merkleRoot, seller.address, vendor.address, keyHash, askingPrice, ipfsHash);

      expect(attackerEscrowId).to.not.equal(escrowId);
      expect((await zeroVault.escrows(escrowId)).seller).to.equal(seller.address);
    });

    it("should revert if askingPrice < MIN_BOUNTY (1e15 wei)", async function () {
      const lowPrice = ethers.parseEther("0.0001");
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, keyHash, vendor.address, lowPrice, ipfsHash)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidAmount");
    });

    it("should revert if ipfsHash is bytes32(0)", async function () {
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ethers.ZeroHash)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidHash");
    });

    it("should revert if escrow already exists for same seller + merkleRoot", async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash)
      ).to.be.revertedWithCustomError(zeroVault, "EscrowAlreadyExists");
    });

    it("should revert if seller designates themselves as vendor", async function () {
      const dummyRoot2 = ethers.keccak256(ethers.toUtf8Bytes("dummy_root_2"));
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(dummyRoot2, keyHash, seller.address, askingPrice, ipfsHash)
      ).to.be.revertedWithCustomError(zeroVault, "Unauthorized");
    });

    it("should revert if merkleRoot is bytes32(0)", async function () {
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(ethers.ZeroHash, keyHash, vendor.address, askingPrice, ipfsHash)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidHash");
    });

    it("should revert if keyHash is bytes32(0)", async function () {
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, ethers.ZeroHash, vendor.address, askingPrice, ipfsHash)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidHash");
    });
  });

  describe("lockBounty v2", function () {
    beforeEach(async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
    });

    it("should allow vendor to lock bounty with valid buyer public key and value >= askingPrice", async function () {
      await expect(
        zeroVault
          .connect(vendor)
          .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount })
      )
        .to.emit(zeroVault, "BountyLocked")
        .withArgs(escrowId, vendor.address, bountyAmount, validBuyerCompressedPubKey);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(2); // BOUNTY_LOCKED
      expect(escrow.bountyAmount).to.equal(bountyAmount);
      expect(escrow.buyerPublicKey).to.equal(validBuyerCompressedPubKey);
    });

    it("should accept 65-byte uncompressed public key", async function () {
      await expect(
        zeroVault
          .connect(vendor)
          .lockBounty(escrowId, validBuyerUncompressedPubKey, { value: bountyAmount })
      ).to.emit(zeroVault, "BountyLocked");
    });

    it("should revert if value < askingPrice (prevents 0.001 ETH griefing)", async function () {
      const underpayment = ethers.parseEther("0.1");
      await expect(
        zeroVault
          .connect(vendor)
          .lockBounty(escrowId, validBuyerCompressedPubKey, { value: underpayment })
      ).to.be.revertedWithCustomError(zeroVault, "InvalidAmount");
    });

    it("should revert if buyer public key length is invalid", async function () {
      await expect(
        zeroVault
          .connect(vendor)
          .lockBounty(escrowId, invalidPubKey, { value: bountyAmount })
      ).to.be.revertedWithCustomError(zeroVault, "InvalidKey");
    });

    it("should revert if buyer is not KYC verified", async function () {
      await zeroVault.connect(owner).setKYCStatus(vendor.address, false);
      await expect(
        zeroVault
          .connect(vendor)
          .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount })
      ).to.be.revertedWithCustomError(zeroVault, "KYCNotVerified");
    });

    it("should revert if called by non-vendor on targeted listing", async function () {
      await zeroVault.connect(owner).setKYCStatus(attacker.address, true);
      await expect(
        zeroVault
          .connect(attacker)
          .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount })
      ).to.be.revertedWithCustomError(zeroVault, "Unauthorized");
    });

    it("should allow any KYC buyer to lock an open listing (vendor == address(0))", async function () {
      const openRoot = ethers.keccak256(ethers.toUtf8Bytes("open_root"));
      const openEscrowId = computeEscrowId(seller.address, openRoot);
      await zeroVault
        .connect(seller)
        .commitVulnerability(openRoot, keyHash, ethers.ZeroAddress, askingPrice, ipfsHash);

      await expect(
        zeroVault
          .connect(vendor)
          .lockBounty(openEscrowId, validBuyerCompressedPubKey, { value: bountyAmount })
      )
        .to.emit(zeroVault, "BountyLocked")
        .withArgs(openEscrowId, vendor.address, bountyAmount, validBuyerCompressedPubKey);

      const escrow = await zeroVault.escrows(openEscrowId);
      expect(escrow.vendor).to.equal(vendor.address);
    });
  });

  describe("revealAndClaim v2 (ECIES & Asymmetric Settlement)", function () {
    beforeEach(async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await zeroVault
        .connect(vendor)
        .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount });
    });

    it("should allow seller to verify keyHash and submit encrypted key for buyer", async function () {
      const initialSellerBalance = await ethers.provider.getBalance(seller.address);

      const tx = await zeroVault
        .connect(seller)
        .revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey);
      const receipt = await tx.wait();
      const revealGasCost = receipt!.gasUsed * receipt!.gasPrice;

      await expect(tx)
        .to.emit(zeroVault, "SettlementConfirmed")
        .withArgs(escrowId, keyHash, validEncryptedKey);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(3); // SETTLED
      expect(escrow.encryptedKey).to.equal(validEncryptedKey);

      expect(await zeroVault.refunds(seller.address)).to.equal(bountyAmount);

      const withdrawTx = await zeroVault.connect(seller).withdrawRefund();
      const withdrawReceipt = await withdrawTx.wait();
      const withdrawGasCost = withdrawReceipt!.gasUsed * withdrawReceipt!.gasPrice;

      await expect(withdrawTx)
        .to.emit(zeroVault, "RefundWithdrawn")
        .withArgs(seller.address, bountyAmount);

      expect(await zeroVault.refunds(seller.address)).to.equal(0);

      const finalSellerBalance = await ethers.provider.getBalance(seller.address);
      expect(finalSellerBalance).to.equal(
        initialSellerBalance + bountyAmount - revealGasCost - withdrawGasCost
      );
    });

    it("should revert if decryptionKey does not match keyHash (prevents fake key bounty theft)", async function () {
      const wrongKeyBytes = ethers.toUtf8Bytes("wrong_secret_decryption_key");
      await expect(
        zeroVault.connect(seller).revealAndClaim(escrowId, wrongKeyBytes, validEncryptedKey)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidKey");
    });

    it("should revert if encryptedKey length is < 65 bytes", async function () {
      await expect(
        zeroVault.connect(seller).revealAndClaim(escrowId, decryptionKeyBytes, invalidShortEncryptedKey)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidKey");
    });

    it("should reject if called by non-seller", async function () {
      await expect(
        zeroVault.connect(attacker).revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey)
      ).to.be.revertedWithCustomError(zeroVault, "Unauthorized");
    });

    it("should reject if 14-day reclaim timeout has passed", async function () {
      await time.increase(14 * 24 * 60 * 60 + 1);
      await expect(
        zeroVault.connect(seller).revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey)
      ).to.be.revertedWithCustomError(zeroVault, "ReclaimTimeoutPassed");
    });
  });

  describe("Pause Clock Freeze & Time Dilation (Anti-Griefing)", function () {
    beforeEach(async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await zeroVault
        .connect(vendor)
        .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount });
    });

    it("should freeze elapsed time when contract is paused and dilate claim/reclaim windows", async function () {
      await time.increase(5 * 24 * 60 * 60);
      await zeroVault.connect(owner).pause();
      await time.increase(10 * 24 * 60 * 60);
      await zeroVault.connect(owner).unpause();

      await expect(
        zeroVault.connect(vendor).reclaimBounty(escrowId)
      ).to.be.revertedWithCustomError(zeroVault, "TimeoutNotReached");

      await expect(
        zeroVault.connect(seller).revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey)
      )
        .to.emit(zeroVault, "SettlementConfirmed")
        .withArgs(escrowId, keyHash, validEncryptedKey);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(3);
    });

    it("should allow buyer reclaim after 14 days of ACTIVE (unpaused) time", async function () {
      await time.increase(5 * 24 * 60 * 60);
      await zeroVault.connect(owner).pause();
      await time.increase(5 * 24 * 60 * 60);
      await zeroVault.connect(owner).unpause();
      await time.increase(9 * 24 * 60 * 60 + 1);

      await expect(
        zeroVault.connect(seller).revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey)
      ).to.be.revertedWithCustomError(zeroVault, "ReclaimTimeoutPassed");

      await expect(zeroVault.connect(vendor).reclaimBounty(escrowId))
        .to.emit(zeroVault, "BountyReclaimed")
        .withArgs(escrowId);

      expect(await zeroVault.refunds(vendor.address)).to.equal(bountyAmount);
    });
  });

  describe("triggerDeadMansSwitch", function () {
    beforeEach(async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
    });

    it("should revert if 7 days have not passed", async function () {
      await expect(
        zeroVault.connect(seller).triggerDeadMansSwitch(escrowId)
      ).to.be.revertedWithCustomError(zeroVault, "TimeoutNotReached");
    });

    it("should dilate dead man's switch window if contract was paused during commit phase", async function () {
      await time.increase(4 * 24 * 60 * 60);
      await zeroVault.connect(owner).pause();
      await time.increase(5 * 24 * 60 * 60);
      await zeroVault.connect(owner).unpause();

      await expect(
        zeroVault.connect(seller).triggerDeadMansSwitch(escrowId)
      ).to.be.revertedWithCustomError(zeroVault, "TimeoutNotReached");

      await time.increase(3 * 24 * 60 * 60 + 1);

      await expect(zeroVault.connect(seller).triggerDeadMansSwitch(escrowId))
        .to.emit(zeroVault, "VaultExpired")
        .withArgs(escrowId);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(4);
    });

    it("should allow triggering after 7 days unpaused", async function () {
      await time.increase(7 * 24 * 60 * 60 + 1);

      await expect(zeroVault.connect(seller).triggerDeadMansSwitch(escrowId))
        .to.emit(zeroVault, "VaultExpired")
        .withArgs(escrowId);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(4);
    });
  });

  describe("reclaimBounty", function () {
    beforeEach(async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await zeroVault
        .connect(vendor)
        .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount });
    });

    it("should revert if 14 days have not passed", async function () {
      await expect(
        zeroVault.connect(vendor).reclaimBounty(escrowId)
      ).to.be.revertedWithCustomError(zeroVault, "TimeoutNotReached");
    });

    it("should allow vendor to reclaim after 14 days and withdraw refund", async function () {
      await time.increase(14 * 24 * 60 * 60 + 1);

      const initialVendorBalance = await ethers.provider.getBalance(vendor.address);

      const tx = await zeroVault.connect(vendor).reclaimBounty(escrowId);
      const receipt = await tx.wait();
      const reclaimGasCost = receipt!.gasUsed * receipt!.gasPrice;

      await expect(tx).to.emit(zeroVault, "BountyReclaimed").withArgs(escrowId);

      const escrow = await zeroVault.escrows(escrowId);
      expect(escrow.state).to.equal(5);

      const withdrawTx = await zeroVault.connect(vendor).withdrawRefund();
      const withdrawReceipt = await withdrawTx.wait();
      const withdrawGasCost = withdrawReceipt!.gasUsed * withdrawReceipt!.gasPrice;

      await expect(withdrawTx)
        .to.emit(zeroVault, "RefundWithdrawn")
        .withArgs(vendor.address, bountyAmount);

      expect(await zeroVault.refunds(vendor.address)).to.equal(0);

      const finalVendorBalance = await ethers.provider.getBalance(vendor.address);
      expect(finalVendorBalance).to.equal(
        initialVendorBalance + bountyAmount - reclaimGasCost - withdrawGasCost
      );
    });

    it("should revert if already settled", async function () {
      await zeroVault
        .connect(seller)
        .revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey);
      await time.increase(14 * 24 * 60 * 60 + 1);

      await expect(
        zeroVault.connect(vendor).reclaimBounty(escrowId)
      ).to.be.revertedWithCustomError(zeroVault, "InvalidState");
    });
  });

  describe("Reentrancy Attack on withdrawRefund", function () {
    it("should prevent reentrancy during withdrawRefund", async function () {
      const ReentrancyAttackerFactory = await ethers.getContractFactory("ReentrancyAttacker");
      const vaultAddress = await zeroVault.getAddress();
      const attackerContract = await ReentrancyAttackerFactory.deploy(vaultAddress);
      const attackerAddress = await attackerContract.getAddress();
      const attackerEscrowId = computeEscrowId(attackerAddress, merkleRoot);

      await attackerContract
        .connect(seller)
        .commitAndAttack(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await attackerContract
        .connect(seller)
        .setTarget(attackerEscrowId, decryptionKeyBytes, validEncryptedKey);

      await zeroVault
        .connect(vendor)
        .lockBounty(attackerEscrowId, validBuyerCompressedPubKey, { value: bountyAmount });

      await expect(attackerContract.connect(seller).attack()).to.be.revertedWithCustomError(
        zeroVault,
        "TransferFailed"
      );
    });
  });

  describe("Helpers & View Functions", function () {
    it("should verify partial leaf correctly", async function () {
      const leaf = ethers.keccak256(ethers.toUtf8Bytes("leaf1"));
      const isValid = await zeroVault.verifyPartialLeaf(leaf, leaf, []);
      expect(isValid).to.equal(true);

      const invalidProof = [ethers.keccak256(ethers.toUtf8Bytes("random"))];
      const isInvalid = await zeroVault.verifyPartialLeaf(leaf, leaf, invalidProof);
      expect(isInvalid).to.equal(false);
    });

    it("should compute getActiveLockElapsed correctly and return 0 when settled or uncommitted", async function () {
      expect(await zeroVault.getActiveLockElapsed(escrowId)).to.equal(0);

      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await zeroVault
        .connect(vendor)
        .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount });

      await time.increase(100);
      const elapsed1 = await zeroVault.getActiveLockElapsed(escrowId);
      expect(elapsed1).to.be.greaterThanOrEqual(100);

      await zeroVault.connect(owner).pause();
      await time.increase(50);
      const elapsedWhilePaused = await zeroVault.getActiveLockElapsed(escrowId);
      expect(elapsedWhilePaused).to.be.closeTo(elapsed1, 2);

      await zeroVault.connect(owner).unpause();
      await time.increase(20);
      const elapsedPostUnpause = await zeroVault.getActiveLockElapsed(escrowId);
      expect(elapsedPostUnpause).to.be.greaterThanOrEqual(120);

      await zeroVault
        .connect(seller)
        .revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey);
      expect(await zeroVault.getActiveLockElapsed(escrowId)).to.equal(0);
    });
  });

  describe("AccessControl & Pausable", function () {
    it("should allow admin to update KYC status and batch update", async function () {
      await expect(zeroVault.connect(owner).setKYCStatus(attacker.address, true))
        .to.emit(zeroVault, "KYCStatusUpdated")
        .withArgs(attacker.address, true);
      expect(await zeroVault.isKYCVerified(attacker.address)).to.equal(true);

      // Revert on ZeroAddress
      await expect(
        zeroVault.connect(owner).setKYCStatus(ethers.ZeroAddress, true)
      ).to.be.revertedWithCustomError(zeroVault, "ZeroAddress");

      // Batch update
      await expect(
        zeroVault.connect(owner).batchSetKYCStatus([seller.address, attacker.address], false)
      )
        .to.emit(zeroVault, "KYCStatusUpdated")
        .withArgs(attacker.address, false);
      expect(await zeroVault.isKYCVerified(attacker.address)).to.equal(false);
    });

    it("should revert if non-admin tries to update KYC", async function () {
      await expect(
        zeroVault.connect(attacker).setKYCStatus(attacker.address, true)
      ).to.be.revertedWithCustomError(zeroVault, "AccessControlUnauthorizedAccount");
    });

    it("should halt transactions when paused", async function () {
      await zeroVault.connect(owner).pause();
      await expect(
        zeroVault
          .connect(seller)
          .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash)
      ).to.be.revertedWithCustomError(zeroVault, "EnforcedPause");
    });

    it("should allow users to withdraw refunds even when contract is paused", async function () {
      await zeroVault
        .connect(seller)
        .commitVulnerability(merkleRoot, keyHash, vendor.address, askingPrice, ipfsHash);
      await zeroVault
        .connect(vendor)
        .lockBounty(escrowId, validBuyerCompressedPubKey, { value: bountyAmount });
      await zeroVault
        .connect(seller)
        .revealAndClaim(escrowId, decryptionKeyBytes, validEncryptedKey);

      expect(await zeroVault.refunds(seller.address)).to.equal(bountyAmount);

      await zeroVault.connect(owner).pause();
      expect(await zeroVault.paused()).to.equal(true);

      await expect(zeroVault.connect(seller).withdrawRefund())
        .to.emit(zeroVault, "RefundWithdrawn")
        .withArgs(seller.address, bountyAmount);
      expect(await zeroVault.refunds(seller.address)).to.equal(0);
    });
  });
});
