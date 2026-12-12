import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
export { formatWeiToEth } from "@zerovault/shared";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function truncateAddress(address?: string | null, start = 6, end = 4): string {
  if (!address) return "";
  if (address.length <= start + end + 3) return address;
  return `${address.slice(0, start)}...${address.slice(-end)}`;
}
