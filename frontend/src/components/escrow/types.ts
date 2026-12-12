import type { OnChainEscrow } from "@/lib/contracts";

export type EscrowStage =
  | "CREATED"
  | "COMMITTED"
  | "PROOF_VERIFIED"
  | "BOUNTY_LOCKED"
  | "SETTLED"
  | "EXPIRED"
  | "REFUNDED";

export interface EscrowTxState {
  isLoading: boolean;
  txHash?: string;
  error?: string;
  successMsg?: string;
}

export function ethToWei(value?: string | number | null): bigint {
  if (value === undefined || value === null) return BigInt(0);
  const str = String(value).trim();
  if (!str || !/^\d+(\.\d+)?$/.test(str)) return BigInt(0);
  const [whole, frac = ""] = str.split(".");
  const paddedFrac = frac.slice(0, 18).padEnd(18, "0");
  return BigInt(whole) * BigInt("1000000000000000000") + BigInt(paddedFrac);
}

export type OnChainEscrowState = OnChainEscrow | { state: number; commitTimestamp?: number; bountyLockedAt?: number; pauseOffset?: number; bountyAmountEth?: string };
