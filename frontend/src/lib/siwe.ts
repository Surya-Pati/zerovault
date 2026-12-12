"use client";

import { clearCachedCsrfToken, fetchApi } from "@/lib/api";

export interface SiweAuthResult {
  token: string;
  user: {
    id: string;
    wallet_address: string;
    role: "RESEARCHER" | "BUYER" | "ADMIN";
    verified_buyer: boolean;
  };
}

/**
 * Dynamically loads ethers + siwe only on wallet interaction, keeping auth pages lightweight.
 */
export async function signInWithEthereum(options: {
  role?: "RESEARCHER" | "BUYER";
  statement: string;
}): Promise<SiweAuthResult> {
  if (typeof window === "undefined" || !window.ethereum) {
    throw new Error("Web3 wallet not detected. Please install MetaMask to continue.");
  }

  const [{ BrowserProvider }, { SiweMessage }] = await Promise.all([
    import("ethers"),
    import("siwe"),
  ]);

  const provider = new BrowserProvider(window.ethereum);
  await provider.send("eth_requestAccounts", []);
  const signer = await provider.getSigner();
  const walletAddress = await signer.getAddress();
  const network = await provider.getNetwork();
  const chainId = Number(network.chainId);

  const nonceRes = await fetchApi("/auth/nonce");
  if (!nonceRes.ok) {
    throw new Error("Failed to obtain secure authentication nonce.");
  }
  const nonce = await nonceRes.text();

  const expirationTime = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const message = new SiweMessage({
    domain: window.location.host,
    address: walletAddress,
    statement: options.statement,
    uri: window.location.origin,
    version: "1",
    chainId,
    nonce,
    expirationTime,
  });
  const preparedMessage = message.prepareMessage();
  const signature = await signer.signMessage(preparedMessage);

  const verifyRes = await fetchApi("/auth/verify-siwe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: preparedMessage,
      signature,
      ...(options.role ? { role: options.role } : {}),
    }),
  });

  const data = await verifyRes.json().catch(() => null);
  if (!verifyRes.ok) {
    throw new Error(data?.error || `Web3 authentication failed (HTTP ${verifyRes.status}).`);
  }

  clearCachedCsrfToken();
  return data as SiweAuthResult;
}
