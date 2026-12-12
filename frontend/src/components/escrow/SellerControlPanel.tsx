"use client";

import React from "react";
import { AlertTriangle, CheckCircle2, Shield, Unlock } from "lucide-react";
import type { EscrowTimeoutCalculation } from "@zerovault/shared";
import EscrowTimeoutCountdown from "../EscrowTimeoutCountdown";
import WithdrawBalanceCard from "./WithdrawBalanceCard";
import { EscrowStage, EscrowTxState, OnChainEscrowState, ethToWei } from "./types";

interface SellerControlPanelProps {
  escrowId: string;
  priceEth: string;
  currentStage: EscrowStage;
  isCommittedOnChain: boolean;
  onChainState: OnChainEscrowState | null;
  commitTimestamp: number;
  bountyLockedAt?: number;
  withdrawableBalance: string;
  decryptionKeyInput: string;
  onDecryptionKeyChange: (val: string) => void;
  txState: EscrowTxState;
  deadManTimeoutState: EscrowTimeoutCalculation | null;
  onDeadManTimeoutChange: (state: EscrowTimeoutCalculation) => void;
  onCommit: () => void;
  onTriggerDeadMan: () => void;
  onRevealAndClaim: () => void;
  onWithdrawFunds: () => void;
}

export default function SellerControlPanel({
  escrowId,
  priceEth,
  currentStage,
  isCommittedOnChain,
  onChainState,
  commitTimestamp,
  bountyLockedAt,
  withdrawableBalance,
  decryptionKeyInput,
  onDecryptionKeyChange,
  txState,
  deadManTimeoutState,
  onDeadManTimeoutChange,
  onCommit,
  onTriggerDeadMan,
  onRevealAndClaim,
  onWithdrawFunds,
}: SellerControlPanelProps) {
  const hasWithdrawable = ethToWei(withdrawableBalance) > BigInt(0);
  const isUnderfunded =
    onChainState?.bountyAmountEth !== undefined &&
    ethToWei(onChainState.bountyAmountEth) < ethToWei(priceEth);

  return (
    <div className="space-y-4">
      {(currentStage === "COMMITTED" || currentStage === "CREATED") && (
        <div className="space-y-3 font-mono text-xs">
          {!isCommittedOnChain ? (
            <div className="space-y-2">
              <p className="text-[11px] text-[#848B98] font-sans">
                Listing is in database. Formally commit the cryptographic hash to the blockchain to allow buyers to lock funds.
              </p>
              <button
                onClick={onCommit}
                disabled={txState.isLoading}
                className="w-full py-2.5 px-4 rounded bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white font-mono text-xs font-semibold transition-colors flex items-center justify-center gap-2"
              >
                {txState.isLoading ? (
                  <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <Shield className="w-3.5 h-3.5" />
                )}
                <span>{txState.isLoading ? "Committing on-chain..." : "Commit on-chain"}</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <EscrowTimeoutCountdown
                merkleRoot={escrowId}
                mode="DEAD_MANS_SWITCH"
                commitTimestamp={onChainState?.commitTimestamp || commitTimestamp}
                pauseOffset={onChainState?.pauseOffset || 0}
                onTimeoutStateChange={onDeadManTimeoutChange}
              />

              <button
                onClick={onTriggerDeadMan}
                disabled={txState.isLoading || !deadManTimeoutState?.canExecuteAction}
                className={`w-full py-2.5 px-4 rounded border text-xs font-mono font-semibold transition-all flex items-center justify-center gap-2 ${
                  deadManTimeoutState?.canExecuteAction
                    ? "border-[#EF4444] bg-[#2A1215] text-[#EF4444] hover:bg-[#3D1A1E] cursor-pointer shadow-lg shadow-[#EF4444]/20"
                    : "border-[#1E2330] bg-[#0A0C10] text-[#64748B] cursor-not-allowed opacity-60"
                }`}
                title={
                  deadManTimeoutState?.status === "PAUSED"
                    ? "Circuit breaker active: Smart contract is paused. Dead man's switch is locked."
                    : !deadManTimeoutState?.isTimeoutReached
                    ? `Locked until commitment window lapses (${deadManTimeoutState?.formattedRemaining || "waiting..."})`
                    : "Commitment window lapsed! Click to permanently expire vault on-chain."
                }
              >
                {txState.isLoading ? (
                  <span className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5" />
                )}
                <span>
                  {txState.isLoading
                    ? "Triggering Dead Man's Switch..."
                    : deadManTimeoutState?.status === "PAUSED"
                    ? "Dead Man's Switch Paused (Clock Frozen)"
                    : deadManTimeoutState?.canExecuteAction
                    ? "Trigger Dead Man's Switch Now (Vault Expired)"
                    : "Dead Man's Switch Locked (Commit Window Active)"}
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {currentStage === "BOUNTY_LOCKED" && (
        <div className="space-y-3 font-mono text-xs">
          <div className="space-y-1">
            <span className="font-semibold text-[#F0F2F5] block">
              Reveal decryption key &amp; claim {priceEth} ETH
            </span>
            <p className="text-[11px] text-[#848B98] font-sans">
              Enter plaintext AES key. Contract validates Keccak256 hash and transfers bounty atomically.
            </p>
          </div>

          <EscrowTimeoutCountdown
            merkleRoot={escrowId}
            mode="BUYER_RECLAIM"
            bountyLockedAt={onChainState?.bountyLockedAt || bountyLockedAt}
            pauseOffset={onChainState?.pauseOffset || 0}
            compact={true}
          />

          {isUnderfunded && (
            <div className="p-3 rounded border border-[#DC2626]/50 bg-[#170E10] text-[#DC2626] text-xs space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>EXPLOIT ATTEMPT DETECTED</span>
              </div>
              <p className="text-[11px] text-[#848B98] font-sans leading-relaxed">
                Locked bounty is only {onChainState?.bountyAmountEth} ETH, lower than agreed {priceEth} ETH. Do not reveal key!
              </p>
            </div>
          )}

          <input
            type="text"
            value={decryptionKeyInput}
            onChange={(e) => onDecryptionKeyChange(e.target.value)}
            placeholder="Enter AES-256 decryption key (key_0x...)"
            disabled={isUnderfunded}
            className="w-full px-3 py-2 rounded border border-[#232732] bg-[#0C0E12] text-[#F0F2F5] font-mono text-xs focus:outline-none focus:border-[#2563EB] disabled:opacity-50"
          />

          <button
            onClick={onRevealAndClaim}
            disabled={txState.isLoading || !decryptionKeyInput.trim() || isUnderfunded}
            className="w-full py-2.5 px-4 rounded bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white font-mono text-xs font-semibold transition-colors flex items-center justify-center gap-2"
          >
            {txState.isLoading ? (
              <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : (
              <Unlock className="w-3.5 h-3.5" />
            )}
            <span>{txState.isLoading ? "Submitting key on-chain..." : `Reveal key & claim ${priceEth} ETH`}</span>
          </button>
        </div>
      )}

      {(currentStage === "SETTLED" || hasWithdrawable) && (
        <div className="space-y-3 font-mono text-xs">
          <div className="p-3 rounded border border-[#16A34A]/40 bg-[#0F1A14] text-[#16A34A] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>Bounty settled successfully</span>
          </div>

          {hasWithdrawable ? (
            <WithdrawBalanceCard
              withdrawableBalance={withdrawableBalance}
              isLoading={txState.isLoading}
              variant="seller"
              onWithdraw={onWithdrawFunds}
            />
          ) : (
            <div className="p-3 rounded border border-[#232732] bg-[#14171E] text-[#848B98] text-[11px]">
              All settled funds ({priceEth} ETH) have been transferred to your wallet.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
