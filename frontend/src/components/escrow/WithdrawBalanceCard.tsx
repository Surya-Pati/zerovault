"use client";

import React from "react";
import { Download } from "lucide-react";

interface WithdrawBalanceCardProps {
  withdrawableBalance: string;
  isLoading: boolean;
  variant: "buyer" | "seller";
  onWithdraw: () => void;
}

export default function WithdrawBalanceCard({
  withdrawableBalance,
  isLoading,
  variant,
  onWithdraw,
}: WithdrawBalanceCardProps) {
  if (variant === "buyer") {
    return (
      <div className="p-3.5 rounded border border-[#D97706]/40 bg-[#17130B] font-mono text-xs space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[#848B98]">Refund Balance:</span>
          <span className="font-semibold text-[#D97706]">{withdrawableBalance} ETH</span>
        </div>
        <button
          onClick={onWithdraw}
          disabled={isLoading}
          className="w-full py-2 px-3 rounded bg-[#D97706] hover:bg-[#B45309] disabled:opacity-50 text-white font-mono text-xs font-semibold transition-colors flex items-center justify-center gap-2"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Withdraw {withdrawableBalance} ETH to MetaMask</span>
        </button>
      </div>
    );
  }

  return (
    <div className="p-3.5 rounded border border-[#16A34A]/40 bg-[#0F1A14] space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-[#848B98]">Available Payout:</span>
        <span className="font-semibold text-[#16A34A]">{withdrawableBalance} ETH</span>
      </div>
      <button
        onClick={onWithdraw}
        disabled={isLoading}
        className="w-full py-2 px-3 rounded bg-[#16A34A] hover:bg-[#15803D] disabled:opacity-50 text-white font-mono text-xs font-semibold transition-colors flex items-center justify-center gap-2"
      >
        <Download className="w-3.5 h-3.5" />
        <span>Withdraw {withdrawableBalance} ETH to MetaMask</span>
      </button>
    </div>
  );
}
