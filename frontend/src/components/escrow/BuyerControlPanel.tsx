"use client";

import React from "react";
import {
  AlertOctagon,
  CheckCircle2,
  Clock,
  Download,
  Lock,
  ShieldCheck,
} from "lucide-react";
import type { EscrowTimeoutCalculation } from "@zerovault/shared";
import EscrowTimeoutCountdown from "../EscrowTimeoutCountdown";
import WithdrawBalanceCard from "./WithdrawBalanceCard";
import { EscrowStage, EscrowTxState, OnChainEscrowState, ethToWei } from "./types";

interface BuyerControlPanelProps {
  escrowId: string;
  priceEth: string;
  currentStage: EscrowStage;
  isCommittedOnChain: boolean;
  onChainState: OnChainEscrowState | null;
  bountyLockedAt?: number;
  decryptionKey?: string;
  withdrawableBalance: string;
  txState: EscrowTxState;
  reclaimTimeoutState: EscrowTimeoutCalculation | null;
  onReclaimTimeoutChange: (state: EscrowTimeoutCalculation) => void;
  onLockBounty: () => void;
  onReclaimBounty: () => void;
  onWithdrawFunds: () => void;
  onDownloadPayload?: () => void;
}

export default function BuyerControlPanel({
  escrowId,
  priceEth,
  currentStage,
  isCommittedOnChain,
  onChainState,
  bountyLockedAt,
  decryptionKey,
  withdrawableBalance,
  txState,
  reclaimTimeoutState,
  onReclaimTimeoutChange,
  onLockBounty,
  onReclaimBounty,
  onWithdrawFunds,
  onDownloadPayload,
}: BuyerControlPanelProps) {
  const hasWithdrawable = ethToWei(withdrawableBalance) > BigInt(0);

  return (
    <div className="space-y-4">
      {(currentStage === "COMMITTED" || currentStage === "CREATED") && !isCommittedOnChain && (
        <div className="p-4 rounded border border-[#232732] bg-[#14171E] text-center space-y-1">
          <Clock className="w-5 h-5 text-[#848B98] mx-auto mb-1" />
          <div className="font-mono text-xs text-[#F0F2F5]">Awaiting seller on-chain commitment</div>
          <div className="text-[11px] text-[#848B98] font-sans">
            Seller must submit the Merkle root on-chain before bounty can be locked.
          </div>
        </div>
      )}

      {(currentStage === "COMMITTED" || currentStage === "CREATED") && isCommittedOnChain && (
        <div className="p-4 rounded border border-[#232732] bg-[#14171E] space-y-2">
          <div className="font-mono text-xs text-[#F0F2F5] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#2563EB]" />
            <span>Action required: Verify partial disclosure proof</span>
          </div>
          <p className="text-xs text-[#848B98] font-sans">
            The seller committed the vulnerability on-chain. Inspect and verify inclusion proof in the left pane to unlock escrow deposit.
          </p>
        </div>
      )}

      {currentStage === "PROOF_VERIFIED" && (
        <div className="space-y-3">
          {!isCommittedOnChain ? (
            <div className="p-4 rounded border border-[#232732] bg-[#14171E] text-center space-y-1">
              <Clock className="w-5 h-5 text-[#848B98] mx-auto mb-1" />
              <div className="font-mono text-xs text-[#F0F2F5]">Awaiting seller commitment sync</div>
              <div className="text-[11px] text-[#848B98] font-sans">Listing pending on-chain record.</div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between font-mono text-xs">
                <span className="text-[#848B98]">Required Escrow Bounty:</span>
                <span className="font-semibold text-[#F0F2F5]">{priceEth} ETH</span>
              </div>
              <button
                onClick={onLockBounty}
                disabled={txState.isLoading}
                className="w-full py-2.5 px-4 rounded bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white font-mono text-xs font-semibold transition-colors flex items-center justify-center gap-2"
              >
                {txState.isLoading ? (
                  <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <Lock className="w-3.5 h-3.5" />
                )}
                <span>{txState.isLoading ? "Locking bounty on-chain..." : `Lock ${priceEth} ETH in escrow`}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {currentStage === "BOUNTY_LOCKED" && (
        <div className="space-y-3">
          <EscrowTimeoutCountdown
            merkleRoot={escrowId}
            mode="BUYER_RECLAIM"
            bountyLockedAt={onChainState?.bountyLockedAt || bountyLockedAt}
            pauseOffset={onChainState?.pauseOffset || 0}
            onTimeoutStateChange={onReclaimTimeoutChange}
          />

          <button
            onClick={onReclaimBounty}
            disabled={txState.isLoading || !reclaimTimeoutState?.canExecuteAction}
            className={`w-full py-2.5 px-4 rounded border text-xs font-mono font-semibold transition-all flex items-center justify-center gap-2 ${
              reclaimTimeoutState?.canExecuteAction
                ? "border-[#D97706] bg-[#2A1E0E] text-[#F59E0B] hover:bg-[#3B2B15] cursor-pointer shadow-lg shadow-[#D97706]/20"
                : "border-[#1E2330] bg-[#0A0C10] text-[#64748B] cursor-not-allowed opacity-60"
            }`}
            title={
              reclaimTimeoutState?.status === "PAUSED"
                ? "Circuit breaker active: Smart contract is paused. Reclaim is locked."
                : !reclaimTimeoutState?.isTimeoutReached
                ? `Locked while seller reveal window is active (${reclaimTimeoutState?.formattedRemaining || "waiting..."})`
                : "Seller failed to reveal key! Click to reclaim your bounty ETH."
            }
          >
            {txState.isLoading ? (
              <span className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
            ) : (
              <AlertOctagon className="w-3.5 h-3.5" />
            )}
            <span>
              {txState.isLoading
                ? "Reclaiming bounty on-chain..."
                : reclaimTimeoutState?.status === "PAUSED"
                ? "Reclaim Paused (Clock Frozen)"
                : reclaimTimeoutState?.canExecuteAction
                ? `Reclaim Bounty Now (${priceEth} ETH)`
                : "Reclaim Locked (Reveal Window Active)"}
            </span>
          </button>
        </div>
      )}

      {currentStage === "SETTLED" && (
        <div className="space-y-3">
          <div className="p-3.5 rounded border border-[#16A34A]/40 bg-[#0F1A14] font-mono text-xs space-y-1">
            <div className="flex items-center gap-2 text-[#16A34A] font-semibold">
              <ShieldCheck className="w-4 h-4" />
              <span>Escrow settled successfully</span>
            </div>
            <p className="text-[11px] text-[#848B98] font-sans">
              The seller revealed the decryption key on-chain and bounty was transferred atomically.
            </p>
          </div>

          {decryptionKey && (
            <div className="p-3 rounded border border-[#232732] bg-[#14171E] font-mono text-xs space-y-1.5">
              <span className="text-[10px] text-[#848B98] block">AES-256 Decryption Key:</span>
              <code className="text-[#2563EB] text-[11px] block break-all select-all">
                {decryptionKey}
              </code>
            </div>
          )}

          <button
            onClick={() => {
              if (onDownloadPayload) onDownloadPayload();
            }}
            className="w-full py-2.5 px-4 rounded bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-mono text-xs font-semibold transition-colors flex items-center justify-center gap-2"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download encrypted payload</span>
          </button>
        </div>
      )}

      {hasWithdrawable && (
        <WithdrawBalanceCard
          withdrawableBalance={withdrawableBalance}
          isLoading={txState.isLoading}
          variant="buyer"
          onWithdraw={onWithdrawFunds}
        />
      )}

      {currentStage === "REFUNDED" && !hasWithdrawable && (
        <div className="p-3 rounded border border-[#16A34A]/40 bg-[#0F1A14] text-[#16A34A] font-mono text-xs flex items-center gap-2">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>All refunded funds have been withdrawn to your wallet.</span>
        </div>
      )}
    </div>
  );
}
