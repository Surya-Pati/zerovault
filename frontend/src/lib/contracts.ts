import {
  BrowserProvider,
  JsonRpcProvider,
  Contract,
  parseEther,
  formatEther,
  keccak256,
  toUtf8Bytes,
  hashMessage,
  SigningKey,
  isHexString,
} from "ethers";
import {
  ZEROVAULT_ABI,
  ZERO_ADDRESS,
  ensureHexPrefix,
  normalizeHexKey,
  computeKeyHash,
  computeEscrowId,
} from "@zerovault/shared";

export { ZEROVAULT_ABI, ZERO_ADDRESS, normalizeHexKey, computeKeyHash, computeEscrowId };

export const DEFAULT_ZEROVAULT_ADDRESS =
  process.env.NEXT_PUBLIC_ZEROVAULT_ADDRESS || "0x66AfE225958aF56E6fB99995897ED3EF17013185";
export const DEFAULT_RPC_URL = process.env.NEXT_PUBLIC_RPC_URL || "http://127.0.0.1:8545";

export const EXPECTED_CHAIN_ID = BigInt(process.env.NEXT_PUBLIC_CHAIN_ID || 11155111);

export const EXPECTED_NETWORK_NAME =
  EXPECTED_CHAIN_ID === BigInt(11155111) ? "Ethereum Sepolia" : "Hardhat Localhost (31337)";

export function getExplorerAddressUrl(address: string = DEFAULT_ZEROVAULT_ADDRESS): string {
  const base =
    EXPECTED_CHAIN_ID === BigInt(11155111)
      ? "https://sepolia.etherscan.io"
      : "https://etherscan.io";
  return `${base}/address/${address}`;
}

export async function validateChainId(provider: BrowserProvider): Promise<void> {
  const network = await provider.getNetwork();
  if (network.chainId !== EXPECTED_CHAIN_ID) {
    const errorMsg = `Wrong Network: Connected to Chain ID ${network.chainId}. Please switch your wallet to ${EXPECTED_NETWORK_NAME} (Chain ID ${EXPECTED_CHAIN_ID}) to continue.`;
    console.error(`[Web3Guard] ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

export enum EscrowStateOnChain {
  NONE = 0,
  COMMITTED = 1,
  BOUNTY_LOCKED = 2,
  SETTLED = 3,
  EXPIRED = 4,
  REFUNDED = 5,
}

export interface OnChainEscrow {
  keyHash: string;
  ipfsHash: string;
  seller: string;
  vendor: string;
  askingPriceEth: string;
  bountyAmountEth: string;
  commitTimestamp: number;
  bountyLockedAt: number;
  pauseOffset: number;
  pauseOffsetAtLock?: number;
  buyerPublicKey: string;
  encryptedKey: string;
  state: EscrowStateOnChain;
}

let cachedRpcProvider: JsonRpcProvider | null = null;
const verifiedContractAddresses = new Set<string>();

export function getReadRpcProvider(): JsonRpcProvider {
  if (!cachedRpcProvider) {
    cachedRpcProvider = new JsonRpcProvider(DEFAULT_RPC_URL);
  }
  return cachedRpcProvider;
}

export async function getWeb3Provider(): Promise<BrowserProvider | null> {
  if (typeof window !== "undefined" && window.ethereum) {
    return new BrowserProvider(window.ethereum as any);
  }
  return null;
}

async function ensureContractDeployed(
  provider: BrowserProvider | JsonRpcProvider,
  contractAddress: string
): Promise<boolean> {
  const key = contractAddress.toLowerCase();
  if (verifiedContractAddresses.has(key)) return true;
  const code = await provider.getCode(contractAddress);
  if (!code || code === "0x" || code === "0x0") {
    return false;
  }
  verifiedContractAddresses.add(key);
  return true;
}

export async function getZeroVaultContract(
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS,
  withSigner: boolean = false
) {
  if (withSigner) {
    const provider = await getWeb3Provider();
    if (!provider) return null;
    await validateChainId(provider);
    const hasCode = await ensureContractDeployed(provider, contractAddress);
    if (!hasCode) {
      throw new Error(
        `No smart contract found at address ${contractAddress}. Please deploy or synchronize contracts with 'pnpm sync'.`
      );
    }
    const signer = await provider.getSigner();
    return new Contract(contractAddress, ZEROVAULT_ABI, signer);
  }

  const browserProvider = await getWeb3Provider();
  if (browserProvider) {
    try {
      return new Contract(contractAddress, ZEROVAULT_ABI, browserProvider);
    } catch {
      // Fallback to RPC
    }
  }

  try {
    const rpcProvider = getReadRpcProvider();
    return new Contract(contractAddress, ZEROVAULT_ABI, rpcProvider);
  } catch {
    return null;
  }
}

export async function fetchOnChainEscrow(
  escrowIdOrRoot: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
): Promise<OnChainEscrow | null> {
  try {
    const contract = await getZeroVaultContract(contractAddress, false);
    if (!contract) return null;

    const provider = contract.runner?.provider as BrowserProvider | JsonRpcProvider | undefined;
    if (provider) {
      const hasCode = await ensureContractDeployed(provider, contractAddress).catch(() => false);
      if (!hasCode) return null;
    }

    const formattedId = ensureHexPrefix(escrowIdOrRoot);
    const result = await contract.escrows(formattedId);

    return {
      keyHash: result.keyHash ?? result[0],
      ipfsHash: result.ipfsHash ?? result[1] ?? "0x",
      seller: result.seller ?? result[2],
      commitTimestamp: Number(result.commitTimestamp ?? result[3] ?? 0),
      bountyLockedAt: Number(result.bountyLockedAt ?? result[4] ?? 0),
      vendor: result.vendor ?? result[5],
      pauseOffset: Number(result.pauseOffset ?? result[6] ?? 0),
      pauseOffsetAtLock: Number(result.pauseOffset ?? result[6] ?? 0),
      state: Number(result.state ?? result[7]) as EscrowStateOnChain,
      askingPriceEth: formatEther(result.askingPrice ?? result[8] ?? BigInt(0)),
      bountyAmountEth: formatEther(result.bountyAmount ?? result[9] ?? BigInt(0)),
      buyerPublicKey: result.buyerPublicKey ?? result[10] ?? "",
      encryptedKey: result.encryptedKey ?? result[11] ?? "",
    };
  } catch (err: any) {
    if (
      !err?.message?.includes("could not decode result data") &&
      !err?.message?.includes("BAD_DATA")
    ) {
      console.warn("Failed to fetch on-chain escrow status:", err);
    }
    return null;
  }
}

export async function getOrRegisterBuyerPublicKey(provider: BrowserProvider): Promise<string> {
  const signer = await provider.getSigner();
  const registrationMsg = "ZeroVault Asymmetric Key Exchange Public Key Registration";
  const signature = await signer.signMessage(registrationMsg);
  const digest = hashMessage(registrationMsg);
  const recoveredPubKey = SigningKey.recoverPublicKey(digest, signature);
  return SigningKey.computePublicKey(recoveredPubKey, true);
}

export async function lockBountyOnChain(
  escrowId: string,
  amountEth: string,
  buyerPublicKey?: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const provider = await getWeb3Provider();
  let pubKey = buyerPublicKey;
  if (!pubKey && provider) {
    pubKey = await getOrRegisterBuyerPublicKey(provider);
  }
  if (!pubKey) {
    throw new Error("Failed to obtain buyer secp256k1 public key for ECIES encryption.");
  }

  const formattedId = ensureHexPrefix(escrowId);
  const tx = await contract.lockBounty(formattedId, pubKey, { value: parseEther(amountEth) });
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (lockBounty).");
  return receipt;
}

export async function revealAndClaimOnChain(
  escrowId: string,
  decryptionKey: string,
  encryptedKeyForBuyer: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const formattedId = ensureHexPrefix(escrowId);
  const cleanKey = normalizeHexKey(decryptionKey);
  const hex = `0x${cleanKey}`;
  const keyBytes = isHexString(hex, 32) ? hex : toUtf8Bytes(cleanKey);
  const formattedEncryptedKey = ensureHexPrefix(encryptedKeyForBuyer);
  const tx = await contract.revealAndClaim(formattedId, keyBytes, formattedEncryptedKey);
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (revealAndClaim).");
  return receipt;
}

export async function triggerDeadMansSwitchOnChain(
  escrowId: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const formattedId = ensureHexPrefix(escrowId);
  const tx = await contract.triggerDeadMansSwitch(formattedId);
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) {
    throw new Error("Transaction reverted on-chain (triggerDeadMansSwitch).");
  }
  return receipt;
}

export async function reclaimBountyOnChain(
  escrowId: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const formattedId = ensureHexPrefix(escrowId);
  const tx = await contract.reclaimBounty(formattedId);
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (reclaimBounty).");
  return receipt;
}

export async function commitVulnerabilityOnChain(
  merkleRoot: string,
  keyHash: string,
  vendorAddress: string,
  askingPriceEth: string = "0.001",
  ipfsHash?: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const formattedRoot = ensureHexPrefix(merkleRoot);
  const formattedKeyHash = ensureHexPrefix(keyHash);

  const isZeroOrEmpty =
    !ipfsHash ||
    ipfsHash === `0x${"00".repeat(32)}` ||
    ipfsHash === "0x0" ||
    ipfsHash === "0x" ||
    /^0x0+$/.test(ipfsHash);

  const formattedIpfsHash =
    !isZeroOrEmpty && ipfsHash.startsWith("0x") && ipfsHash.length === 66
      ? ipfsHash
      : keccak256(toUtf8Bytes(ipfsHash && !isZeroOrEmpty ? ipfsHash : `zerovault://payload/${formattedRoot}`));

  const askingPriceWei = parseEther(askingPriceEth || "0.001");

  const tx = await contract.commitVulnerability(
    formattedRoot,
    formattedKeyHash,
    vendorAddress,
    askingPriceWei,
    formattedIpfsHash
  );
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) {
    throw new Error("Transaction reverted on-chain (commitVulnerability).");
  }
  return receipt;
}

export async function setKYCStatusOnChain(
  userAddress: string,
  status: boolean,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const tx = await contract.setKYCStatus(userAddress, status);
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (setKYCStatus).");
  return receipt;
}

export async function pauseContractOnChain(contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const tx = await contract.pause();
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (pause).");
  return receipt;
}

export async function unpauseContractOnChain(contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const tx = await contract.unpause();
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (unpause).");
  return receipt;
}

export async function getContractPausedState(
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
): Promise<boolean> {
  try {
    const contract = await getZeroVaultContract(contractAddress, false);
    if (!contract) return false;
    return await contract.paused();
  } catch {
    return false;
  }
}

export async function getKYCStatus(
  userAddress: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
): Promise<boolean> {
  try {
    const contract = await getZeroVaultContract(contractAddress, false);
    if (!contract) return false;
    return await contract.isKYCVerified(userAddress);
  } catch {
    return false;
  }
}

export function formatContractError(err: any): string {
  const errStr = (err?.data || err?.message || JSON.stringify(err) || "").toLowerCase();

  if (errStr.includes("0xd93c0665") || errStr.includes("enforcedpause")) {
    return "Transaction reverted: ZeroVault is currently PAUSED by the emergency circuit breaker. Transactions cannot be processed until an admin unpauses the contract.";
  }
  if (errStr.includes("0xba505d28") || errStr.includes("kycnotverified")) {
    return "Transaction reverted: Buyer wallet is not verified for KYC on-chain. Please verify KYC in the admin panel.";
  }
  if (errStr.includes("0xe2517d3f") || errStr.includes("accesscontrolunauthorizedaccount")) {
    return "Unauthorized: Your connected MetaMask wallet does not have the required on-chain role for this action.";
  }
  if (errStr.includes("0xbaf3f0f7") || errStr.includes("invalidstate")) {
    return "Transaction reverted: Escrow is not in the required state for this operation.";
  }
  if (errStr.includes("0x82b42900") || errStr.includes("unauthorized")) {
    return "Unauthorized: Only the designated buyer or seller can perform this transaction.";
  }
  if (errStr.includes("0x76d4e1e8") || errStr.includes("invalidkey")) {
    return "Transaction reverted: Invalid key formatting or key length.";
  }
  if (errStr.includes("0x9b0056ac") || errStr.includes("timeoutnotreached")) {
    return "Transaction reverted: The required active timeout period has not elapsed yet (pause time is discounted).";
  }
  if (errStr.includes("0x199ff9ab") || errStr.includes("reclaimtimeoutpassed")) {
    return "Transaction reverted: The 14-day seller claim window has expired.";
  }
  if (errStr.includes("0x2c5211c6") || errStr.includes("invalidamount")) {
    return "Transaction reverted: Bounty deposit must be greater than or equal to the seller's asking price (minimum 0.001 ETH).";
  }
  if (errStr.includes("0xed778779") || errStr.includes("escrowalreadyexists")) {
    return "Transaction reverted: An escrow with this Merkle root has already been committed.";
  }
  if (errStr.includes("0x0af806e0") || errStr.includes("invalidhash")) {
    return "Transaction reverted: Merkle root, key hash, or IPFS payload hash cannot be zero (InvalidHash).";
  }
  if (errStr.includes("bad_data") || errStr.includes("could not decode") || errStr.includes('value="0x"')) {
    return "Contract Error: No contract bytecode found at the configured address. Please ensure the local hardhat node has contracts deployed.";
  }

  return err?.reason || err?.message || "Web3 transaction failed.";
}

export async function getRefundBalance(
  userAddress: string,
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS
): Promise<string> {
  try {
    const contract = await getZeroVaultContract(contractAddress, false);
    if (!contract || !userAddress) return "0";
    const balanceWei = await contract.refunds(userAddress);
    return formatEther(balanceWei);
  } catch {
    return "0";
  }
}

export async function withdrawRefundOnChain(contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS) {
  const contract = await getZeroVaultContract(contractAddress, true);
  if (!contract) throw new Error("Web3 wallet not connected. Please install MetaMask.");

  const tx = await contract.withdrawRefund();
  const receipt = await tx.wait();
  if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain (withdrawRefund).");
  return receipt;
}

export interface ContractTimeoutConfig {
  commitTimeout: number;
  reclaimTimeout: number;
  totalPausedTime: number;
  isPaused: boolean;
  pausedAt: number;
}

const immutableTimeoutCache = new Map<string, { commitTimeout: number; reclaimTimeout: number }>();
const timeoutConfigCache = new Map<string, { config: ContractTimeoutConfig; timestamp: number }>();
const CACHE_TTL_MS = 10000;

export async function fetchContractTimeoutConfig(
  contractAddress: string = DEFAULT_ZEROVAULT_ADDRESS,
  forceRefresh: boolean = false
): Promise<ContractTimeoutConfig> {
  const normalizedAddr = contractAddress.toLowerCase();
  const now = Date.now();
  const cached = timeoutConfigCache.get(normalizedAddr);
  if (!forceRefresh && cached && now - cached.timestamp < CACHE_TTL_MS) {
    return cached.config;
  }

  const fallbackCommit = Number(process.env.NEXT_PUBLIC_COMMIT_TIMEOUT || 15);
  const fallbackReclaim = Number(process.env.NEXT_PUBLIC_RECLAIM_TIMEOUT || 15);

  try {
    const contract = await getZeroVaultContract(contractAddress, false);
    if (!contract) {
      return {
        commitTimeout: fallbackCommit,
        reclaimTimeout: fallbackReclaim,
        totalPausedTime: 0,
        isPaused: false,
        pausedAt: 0,
      };
    }

    let immutables = immutableTimeoutCache.get(normalizedAddr);
    if (!immutables) {
      const [commitTimeoutRaw, reclaimTimeoutRaw] = await Promise.all([
        contract.COMMIT_TIMEOUT().catch(() => BigInt(fallbackCommit)),
        contract.RECLAIM_TIMEOUT().catch(() => BigInt(fallbackReclaim)),
      ]);
      immutables = {
        commitTimeout: Number(commitTimeoutRaw),
        reclaimTimeout: Number(reclaimTimeoutRaw),
      };
      immutableTimeoutCache.set(normalizedAddr, immutables);
    }

    const [totalPausedTimeRaw, isPausedRaw, pausedAtRaw] = await Promise.all([
      contract.totalPausedTime().catch(() => BigInt(0)),
      contract.paused().catch(() => false),
      contract.pausedAt().catch(() => BigInt(0)),
    ]);

    const config: ContractTimeoutConfig = {
      commitTimeout: immutables.commitTimeout,
      reclaimTimeout: immutables.reclaimTimeout,
      totalPausedTime: Number(totalPausedTimeRaw),
      isPaused: Boolean(isPausedRaw),
      pausedAt: Number(pausedAtRaw),
    };

    timeoutConfigCache.set(normalizedAddr, { config, timestamp: now });
    return config;
  } catch (err) {
    console.warn("Failed to fetch contract timeout config; using fallbacks:", err);
    return {
      commitTimeout: fallbackCommit,
      reclaimTimeout: fallbackReclaim,
      totalPausedTime: 0,
      isPaused: false,
      pausedAt: 0,
    };
  }
}
