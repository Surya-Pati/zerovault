"use client";

import React, { useState, useCallback, useEffect, useMemo } from "react";
import {
  CheckCircle2,
  AlertTriangle,
  AlertOctagon,
  User,
  Shield,
} from "lucide-react";
import type { EscrowTimeoutCalculation } from "@zerovault/shared";
import {
  lockBountyOnChain,
  revealAndClaimOnChain,
  triggerDeadMansSwitchOnChain,
  reclaimBountyOnChain,
  normalizeHexKey,
  computeKeyHash,
  commitVulnerabilityOnChain,
  fetchOnChainEscrow,
  OnChainEscrow,
  getKYCStatus,
  formatContractError,
  DEFAULT_ZEROVAULT_ADDRESS,
  getRefundBalance,
  withdrawRefundOnChain,
  ZERO_ADDRESS,
} from "@/lib/contracts";
import { computeEscrowId, encryptECIES } from "@/lib/crypto";
import { fetchApi } from "@/lib/api";
import { useAuth } from "@/providers/AuthProvider";
import BuyerControlPanel from "./escrow/BuyerControlPanel";
import SellerControlPanel from "./escrow/SellerControlPanel";
import { EscrowStage, EscrowTxState, OnChainEscrowState } from "./escrow/types";

export type { EscrowStage };

interface EscrowProgressStepperProps {
  listingId: string;
  merkleRoot: string;
  keyHash: string;
  priceEth: string;
  sellerAddress: string;
  vendorAddress: string;
  currentStage: EscrowStage;
  commitTimestamp?: number;
  bountyLockedAt?: number;
  decryptionKey?: string;
  onStageChange?: (newStage: EscrowStage) => void;
  onDownloadPayload?: () => void;
}

export default function EscrowProgressStepper({
  listingId,
  merkleRoot,
  keyHash,
  priceEth,
  sellerAddress,
  vendorAddress,
  currentStage = "COMMITTED",
  commitTimestamp = Math.floor((Date.now() - 86400000) / 1000),
  bountyLockedAt,
  decryptionKey,
  onStageChange,
  onDownloadPayload,
}: EscrowProgressStepperProps) {
  const { user, refreshUser } = useAuth();
  const userWallet = user?.wallet_address?.toLowerCase();
  const isSellerWallet = Boolean(
    userWallet && sellerAddress && sellerAddress !== "0x..." && userWallet === sellerAddress.toLowerCase()
  );
  const isVendorWallet = Boolean(
    userWallet &&
      vendorAddress &&
      vendorAddress !== ZERO_ADDRESS &&
      userWallet === vendorAddress.toLowerCase()
  );
  const activeRole = isSellerWallet
    ? "SELLER"
    : isVendorWallet
    ? "BUYER"
    : user?.role === "BUYER"
    ? "BUYER"
    : "SELLER";

  const escrowId = useMemo(() => {
    if (!merkleRoot || !sellerAddress || sellerAddress === "0x...") {
      return merkleRoot;
    }
    try {
      return computeEscrowId(sellerAddress, merkleRoot);
    } catch {
      return merkleRoot;
    }
  }, [sellerAddress, merkleRoot]);

  const [decryptionKeyInput, setDecryptionKeyInput] = useState<string>("");
  const [txState, setTxState] = useState<EscrowTxState>({ isLoading: false });
  const [onChainState, setOnChainState] = useState<OnChainEscrowState | null>(null);
  const [withdrawableBalance, setWithdrawableBalance] = useState<string>("0");
  const [deadManTimeoutState, setDeadManTimeoutState] = useState<EscrowTimeoutCalculation | null>(null);
  const [reclaimTimeoutState, setReclaimTimeoutState] = useState<EscrowTimeoutCalculation | null>(null);

  const refreshWithdrawable = useCallback(async () => {
    if (!user?.wallet_address) return;
    try {
      const bal = await getRefundBalance(user.wallet_address);
      setWithdrawableBalance(bal);
    } catch {
      // Ignore transient RPC balance lookup errors
    }
  }, [user?.wallet_address]);

  const refreshOnChainState = useCallback(async () => {
    if (!escrowId) return;
    const res = await fetchOnChainEscrow(escrowId);
    if (res && res.state > 0) {
      setOnChainState(res);
    }
  }, [escrowId]);

  useEffect(() => {
    refreshOnChainState();
    refreshWithdrawable();
  }, [escrowId, currentStage, refreshOnChainState, refreshWithdrawable]);

  const isCommittedOnChain = Boolean(
    (onChainState && onChainState.state >= 1) ||
      ["BOUNTY_LOCKED", "SETTLED", "EXPIRED", "REFUNDED"].includes(currentStage)
  );

  const linearSteps: { stage: EscrowStage; code: string; label: string }[] = [
    {
      stage: "COMMITTED",
      code: "01",
      label: !isCommittedOnChain ? "Listing created" : "Root committed",
    },
    { stage: "PROOF_VERIFIED", code: "02", label: "Proof verified" },
    { stage: "BOUNTY_LOCKED", code: "03", label: "Bounty locked" },
    { stage: "SETTLED", code: "04", label: "Payload settled" },
  ];

  const getStepStatus = (stepStage: EscrowStage) => {
    if (currentStage === "EXPIRED" || currentStage === "REFUNDED") {
      return "DISABLED";
    }
    const order: EscrowStage[] = ["COMMITTED", "PROOF_VERIFIED", "BOUNTY_LOCKED", "SETTLED"];
    const currentIdx = order.indexOf(currentStage);
    const stepIdx = order.indexOf(stepStage);

    if (stepIdx < currentIdx) return "COMPLETED";
    if (stepIdx === currentIdx) return "ACTIVE";
    return "PENDING";
  };

  const handleCommit = async () => {
    setTxState({ isLoading: true, error: undefined, successMsg: undefined });
    try {
      const effectiveVendor =
        !vendorAddress || vendorAddress === "0x..." ? ZERO_ADDRESS : vendorAddress;
      const receipt = await commitVulnerabilityOnChain(
        merkleRoot,
        keyHash,
        effectiveVendor,
        priceEth
      );

      try {
        await fetchApi(`/listings/${listingId}/commit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(receipt?.hash ? { tx_hash_commit: receipt.hash } : {}),
        });
      } catch (backendErr) {
        console.warn("Backend commit sync warning (Web3 event bridge will also sync):", backendErr);
      }

      setTxState({
        isLoading: false,
        txHash: receipt?.hash,
        successMsg: "Successfully committed vulnerability to the blockchain!",
      });
      setOnChainState({ state: 1 });
      onStageChange?.("COMMITTED");
      await refreshOnChainState();
    } catch (err: unknown) {
      const errStr = (err instanceof Error ? err.message : JSON.stringify(err) || "").toLowerCase();
      if (errStr.includes("escrowalreadyexists") || errStr.includes("0xed778779")) {
        try {
          await fetchApi(`/listings/${listingId}/commit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
        } catch {
          // Bridge will reconcile
        }
        setOnChainState({ state: 1 });
        onStageChange?.("COMMITTED");
        setTxState({
          isLoading: false,
          successMsg: "Vulnerability was already committed on-chain. State synchronized!",
        });
        await refreshOnChainState();
        return;
      }

      setTxState({
        isLoading: false,
        error: formatContractError(err),
      });
    }
  };

  const handleLockBounty = async () => {
    if (activeRole === "BUYER") {
      let isVerifiedOnChain = false;
      try {
        if (user?.wallet_address) {
          isVerifiedOnChain = await getKYCStatus(user.wallet_address);
        }
      } catch (e) {
        console.warn("Could not pre-flight verify KYC status:", e);
      }

      if (!isVerifiedOnChain) {
        setTxState({
          isLoading: false,
          error:
            "Buyer wallet is not KYC-verified on-chain. Please ensure an Administrator approves your wallet on the smart contract before locking bounty.",
        });
        return;
      }

      if (isVerifiedOnChain && !user?.verified_buyer && refreshUser) {
        refreshUser().catch(() => {});
      }
    }

    setTxState({ isLoading: true, error: undefined, successMsg: undefined });
    try {
      let freshEscrow: OnChainEscrow | null = null;
      try {
        freshEscrow = await fetchOnChainEscrow(escrowId);
      } catch {
        freshEscrow = null;
      }

      if (!freshEscrow || freshEscrow.state === 0) {
        setTxState({
          isLoading: false,
          error:
            "The seller has created this listing in the database but hasn't committed it to the smart contract yet (or the contract is not synchronized). Please wait for the seller to commit.",
        });
        return;
      }

      // Anti-front-running check: ensure on-chain escrow seller & keyHash match listing metadata
      if (
        sellerAddress &&
        sellerAddress !== "0x..." &&
        freshEscrow.seller.toLowerCase() !== sellerAddress.toLowerCase()
      ) {
        setTxState({
          isLoading: false,
          error: "Security abort: On-chain escrow seller does not match listing researcher.",
        });
        return;
      }
      if (keyHash && freshEscrow.keyHash.toLowerCase() !== keyHash.toLowerCase()) {
        setTxState({
          isLoading: false,
          error: "Security abort: On-chain escrow keyHash does not match listing keyHash.",
        });
        return;
      }

      const userAddr = user?.wallet_address?.toLowerCase();
      const sellerAddr = freshEscrow.seller?.toLowerCase();
      const vendorAddr = freshEscrow.vendor?.toLowerCase();

      if (userAddr && sellerAddr && userAddr === sellerAddr) {
        setTxState({
          isLoading: false,
          error:
            "You cannot lock bounty on your own listing (your connected wallet is the seller). Please switch to a buyer wallet in MetaMask.",
        });
        return;
      }

      if (
        userAddr &&
        vendorAddr &&
        vendorAddr !== ZERO_ADDRESS.toLowerCase() &&
        userAddr !== vendorAddr
      ) {
        setTxState({
          isLoading: false,
          error: `This listing is designated for buyer ${vendorAddr.slice(0, 6)}...${vendorAddr.slice(-4)}. Your connected wallet (${userAddr.slice(0, 6)}...${userAddr.slice(-4)}) is not authorized to lock this bounty.`,
        });
        return;
      }

      const receipt = await lockBountyOnChain(escrowId, priceEth.toString());

      try {
        if (receipt?.hash) {
          await fetchApi(`/listings/${listingId}/fund`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tx_hash_fund: receipt.hash,
              contract_address: DEFAULT_ZEROVAULT_ADDRESS,
            }),
          });
        }
      } catch (backendErr) {
        console.warn("Backend sync failed, but Web3 transaction succeeded", backendErr);
      }

      setTxState({
        isLoading: false,
        txHash: receipt?.hash,
        successMsg: `Bounty of ${priceEth} ETH locked successfully in ZeroVault smart contract!`,
      });
      await refreshOnChainState();
      onStageChange?.("BOUNTY_LOCKED");
    } catch (err: unknown) {
      setTxState({
        isLoading: false,
        error: formatContractError(err),
      });
    }
  };

  const handleRevealAndClaim = async () => {
    const rawKey = decryptionKeyInput.trim();
    if (!rawKey) {
      setTxState({ isLoading: false, error: "Please enter the AES-256 decryption key" });
      return;
    }

    const { keccak256, toUtf8Bytes, SigningKey } = await import("ethers");

    const normalizedKey = normalizeHexKey(rawKey);
    const calculatedHash = computeKeyHash(normalizedKey);
    const expectedHash = keyHash.startsWith("0x")
      ? keyHash.toLowerCase()
      : `0x${keyHash}`.toLowerCase();
    const legacyUtf8Hash = keccak256(toUtf8Bytes(normalizedKey)).toLowerCase();
    if (keyHash && calculatedHash.toLowerCase() !== expectedHash && legacyUtf8Hash !== expectedHash) {
      setTxState({
        isLoading: false,
        error: `Key mismatch! Keccak256("${rawKey}") does not match expected KeyHash ${keyHash.slice(0, 14)}...`,
      });
      return;
    }

    setTxState({ isLoading: true, error: undefined, successMsg: undefined });
    try {
      const onChain = await fetchOnChainEscrow(escrowId);
      const buyerPubKey = onChain?.buyerPublicKey;
      const cleanPubKey = buyerPubKey?.startsWith("0x") ? buyerPubKey.slice(2) : buyerPubKey;

      if (!cleanPubKey || (cleanPubKey.length !== 66 && cleanPubKey.length !== 130)) {
        throw new Error(
          "Buyer has not registered a valid secp256k1 public key on-chain. Cannot encapsulate decryption key securely."
        );
      }

      try {
        SigningKey.computePublicKey(`0x${cleanPubKey}`, false);
      } catch {
        throw new Error(
          "Registered buyer public key is not a valid secp256k1 point. Aborting key reveal to protect payload confidentiality."
        );
      }

      const payloadForContract = await encryptECIES(`0x${cleanPubKey}`, normalizedKey);
      const receipt = await revealAndClaimOnChain(escrowId, normalizedKey, payloadForContract);

      try {
        if (receipt?.hash) {
          await fetchApi(`/listings/${listingId}/settle`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tx_hash_settle: receipt.hash,
              decryptionKey: normalizedKey,
              encryptedKey: payloadForContract,
              contract_address: DEFAULT_ZEROVAULT_ADDRESS,
            }),
          });
        }
      } catch (backendErr) {
        console.warn("Backend sync failed, but Web3 transaction succeeded", backendErr);
      }

      let autoWithdrawn = false;
      try {
        await withdrawRefundOnChain();
        autoWithdrawn = true;
      } catch (withdrawErr) {
        console.warn("Auto-withdrawal deferred or rejected; user can withdraw manually:", withdrawErr);
      }

      await Promise.all([refreshOnChainState(), refreshWithdrawable()]);

      setTxState({
        isLoading: false,
        txHash: receipt?.hash,
        successMsg: autoWithdrawn
          ? `Decryption key verified! Bounty of ${priceEth} ETH was claimed and transferred directly into your MetaMask wallet!`
          : `Decryption key verified! Bounty of ${priceEth} ETH credited to your ZeroVault ledger. Click "Withdraw to MetaMask" below to receive funds.`,
      });
      onStageChange?.("SETTLED");
    } catch (err: unknown) {
      setTxState({
        isLoading: false,
        error: formatContractError(err),
      });
    }
  };

  const handleWithdrawFunds = async () => {
    setTxState({ isLoading: true, error: undefined, successMsg: undefined });
    try {
      const receipt = await withdrawRefundOnChain();
      await refreshWithdrawable();
      setTxState({
        isLoading: false,
        txHash: receipt?.hash,
        successMsg: "Funds successfully withdrawn to your MetaMask wallet!",
      });
    } catch (err: unknown) {
      setTxState({
        isLoading: false,
        error: formatContractError(err),
      });
    }
  };

  const handleTriggerDeadMan = async () => {
    setTxState({ isLoading: true, error: undefined, successMsg: undefined });
    try {
      const receipt = await triggerDeadMansSwitchOnChain(escrowId);

      try {
        if (receipt?.hash) {
          await fetchApi(`/listings/${listingId}/expire`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tx_hash_expire: receipt.hash }),
          });
        }
      } catch (backendErr) {
        console.warn("Backend sync failed, but Web3 transaction succeeded", backendErr);
      }

      await refreshOnChainState();
      setTxState({
        isLoading: false,
        txHash: receipt?.hash,
        successMsg: "Dead Man's Switch triggered on-chain. Escrow permanently expired.",
      });
      onStageChange?.("EXPIRED");
    } catch (err: unknown) {
      setTxState({
        isLoading: false,
        error: formatContractError(err),
      });
    }
  };

  const handleReclaimBounty = async () => {
    setTxState({ isLoading: true, error: undefined, successMsg: undefined });
    try {
      const receipt = await reclaimBountyOnChain(escrowId);

      try {
        if (receipt?.hash) {
          await fetchApi(`/listings/${listingId}/reclaim`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tx_hash_reclaim: receipt.hash }),
          });
        }
      } catch (backendErr) {
        console.warn("Backend sync failed, but Web3 transaction succeeded", backendErr);
      }

      await Promise.all([refreshOnChainState(), refreshWithdrawable()]);

      setTxState({
        isLoading: false,
        txHash: receipt?.hash,
        successMsg:
          "Bounty reclaimed on-chain! Funds credited to your ZeroVault ledger. Click 'Withdraw to MetaMask' below to pull your ETH.",
      });
      onStageChange?.("REFUNDED");
    } catch (err: unknown) {
      setTxState({
        isLoading: false,
        error: formatContractError(err),
      });
    }
  };

  return (
    <div className="rounded border border-[#232732] bg-[#14171E] overflow-hidden">
      <div className="px-5 py-4 border-b border-[#232732] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4 text-[#2563EB]" />
          <h3 className="font-mono text-xs font-semibold text-[#F0F2F5]">
            Escrow Lifecycle &amp; Settlement Engine
          </h3>
        </div>
        <span className="text-[11px] font-mono text-[#848B98] border border-[#232732] px-2 py-0.5 rounded bg-[#0C0E12]">
          Stage: {currentStage === "COMMITTED" && !onChainState ? "AWAITING_COMMIT" : currentStage}
        </span>
      </div>

      <div className="p-5 space-y-6">
        {currentStage === "EXPIRED" && (
          <div className="p-4 rounded border border-[#DC2626]/40 bg-[#170E10] text-[#F0F2F5] text-xs font-mono space-y-1.5">
            <div className="flex items-center gap-2 text-[#DC2626] font-semibold">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>DEAD MAN&apos;S SWITCH TRIGGERED (EXPIRED)</span>
            </div>
            <p className="text-[#848B98] leading-relaxed">
              The buyer did not lock the required bounty within the commitment window. The seller has triggered the Dead Man&apos;s Switch on-chain; this vault is permanently closed.
            </p>
          </div>
        )}

        {currentStage === "REFUNDED" && (
          <div className="p-4 rounded border border-[#DC2626]/40 bg-[#170E10] text-[#F0F2F5] text-xs font-mono space-y-1.5">
            <div className="flex items-center gap-2 text-[#DC2626] font-semibold">
              <AlertOctagon className="w-4 h-4 shrink-0" />
              <span>BOUNTY RECLAIMED (REFUNDED)</span>
            </div>
            <p className="text-[#848B98] leading-relaxed">
              The seller did not reveal a valid AES decryption key within the active reclaim window. The locked bounty of {priceEth} ETH has been refunded to the buyer&apos;s on-chain ledger.
            </p>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {linearSteps.map((step) => {
            const status = getStepStatus(step.stage);
            return (
              <div
                key={step.stage}
                className={`p-3 rounded border text-left transition-colors font-mono ${
                  status === "COMPLETED"
                    ? "border-[#16A34A]/40 bg-[#0F1A14] text-[#16A34A]"
                    : status === "ACTIVE"
                    ? "border-[#2563EB] bg-[#0E1526] text-[#F0F2F5]"
                    : "border-[#232732] bg-[#0C0E12]/50 text-[#848B98] opacity-60"
                }`}
              >
                <div className="flex items-center justify-between text-[10px] mb-1">
                  <span className="text-[#848B98]">[{step.code}]</span>
                  {status === "COMPLETED" ? (
                    <span className="text-[#16A34A]">✓</span>
                  ) : status === "ACTIVE" ? (
                    <span className="text-[#2563EB] font-bold">●</span>
                  ) : (
                    <span className="text-[#232732]">○</span>
                  )}
                </div>
                <div className="text-xs font-medium leading-tight text-[#F0F2F5]">{step.label}</div>
              </div>
            );
          })}
        </div>

        <div className="p-4 rounded border border-[#232732] bg-[#0C0E12] space-y-4">
          <div className="flex items-center justify-between text-xs font-mono border-b border-[#232732] pb-2.5">
            <span className="text-[#848B98] flex items-center gap-1.5">
              <User className="w-3.5 h-3.5 text-[#2563EB]" />
              Control Panel [{activeRole}]
            </span>
            <span className="text-[11px] text-[#848B98]">
              {user?.wallet_address
                ? `${user.wallet_address.slice(0, 6)}...${user.wallet_address.slice(-4)}`
                : "Wallet disconnected"}
            </span>
          </div>

          {txState.error && (
            <div className="p-3 rounded border border-[#DC2626]/40 bg-[#170E10] text-[#DC2626] font-mono text-xs flex items-start gap-2">
              <AlertOctagon className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="break-all">{txState.error}</div>
            </div>
          )}

          {txState.successMsg && (
            <div className="p-3 rounded border border-[#16A34A]/40 bg-[#0F1A14] text-[#16A34A] font-mono text-xs space-y-1">
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{txState.successMsg}</span>
              </div>
              {txState.txHash && (
                <div className="text-[10px] text-[#848B98] truncate">
                  Tx: <span className="text-[#F0F2F5]">{txState.txHash}</span>
                </div>
              )}
            </div>
          )}

          {activeRole === "BUYER" ? (
            <BuyerControlPanel
              escrowId={escrowId}
              priceEth={priceEth}
              currentStage={currentStage}
              isCommittedOnChain={isCommittedOnChain}
              onChainState={onChainState}
              bountyLockedAt={bountyLockedAt}
              decryptionKey={decryptionKey}
              withdrawableBalance={withdrawableBalance}
              txState={txState}
              reclaimTimeoutState={reclaimTimeoutState}
              onReclaimTimeoutChange={setReclaimTimeoutState}
              onLockBounty={handleLockBounty}
              onReclaimBounty={handleReclaimBounty}
              onWithdrawFunds={handleWithdrawFunds}
              onDownloadPayload={onDownloadPayload}
            />
          ) : (
            <SellerControlPanel
              escrowId={escrowId}
              priceEth={priceEth}
              currentStage={currentStage}
              isCommittedOnChain={isCommittedOnChain}
              onChainState={onChainState}
              commitTimestamp={commitTimestamp}
              bountyLockedAt={bountyLockedAt}
              withdrawableBalance={withdrawableBalance}
              decryptionKeyInput={decryptionKeyInput}
              onDecryptionKeyChange={setDecryptionKeyInput}
              txState={txState}
              deadManTimeoutState={deadManTimeoutState}
              onDeadManTimeoutChange={setDeadManTimeoutState}
              onCommit={handleCommit}
              onTriggerDeadMan={handleTriggerDeadMan}
              onRevealAndClaim={handleRevealAndClaim}
              onWithdrawFunds={handleWithdrawFunds}
            />
          )}
        </div>
      </div>
    </div>
  );
}
