import { ethers } from "ethers";

export const MIRROR_NODE_URL =
  import.meta.env.VITE_MIRROR_NODE_URL || "https://testnet.mirrornode.hedera.com";

export const HEDERA_RPC_URL =
  import.meta.env.VITE_HEDERA_RPC_URL || "https://testnet.hashio.io/api";

export const CONTRACT_ADDRESS = import.meta.env.VITE_CONTRACT_ADDRESS || "";
export const CONTRACT_ID = import.meta.env.VITE_CONTRACT_ID || "";
export const HCS_TOPIC_ID = import.meta.env.VITE_HCS_TOPIC_ID || "";

export const SOLCIPHER_ABI = [
  "function encryptionKeys(address user) view returns (bytes)",
  "function registerEncryptionKey(bytes spkiPublicKey) external",
  "function createAndShareDocument((bytes32 docId, string cid, bytes32 plaintextHash, bytes encryptedMetadata, bytes ownerWrappedKey, address recipient, uint64 expiresAt, bytes recipientWrappedKey) input) external",
  "function grantAccess(bytes32 docId, address recipient, uint64 expiresAt, bytes recipientWrappedKey) external",
  "function revokeAccess(bytes32 docId, address recipient) external",
  "function hasValidAccess(bytes32 docId, address user) view returns (bool)",
  "function getDocumentForUser(bytes32 docId, address user) view returns (address owner, string cid, bytes32 plaintextHash, bytes encryptedMetadata, uint64 createdAt, bool active, uint64 expiresAt, bytes wrappedKey)",
  "function getOwnedDocuments(address owner) view returns (bytes32[])",
  "function getSharedDocuments(address recipient) view returns (bytes32[])",
  "event EncryptionKeyRegistered(address indexed user, bytes spkiPublicKey)",
  "event DocumentCreated(bytes32 indexed docId, address indexed owner, string cid, bytes32 plaintextHash)",
  "event AccessGranted(bytes32 indexed docId, address indexed owner, address indexed recipient, uint64 expiresAt)",
  "event AccessRevoked(bytes32 indexed docId, address indexed owner, address indexed recipient)",
] as const;

export const readProvider = new ethers.JsonRpcProvider(HEDERA_RPC_URL);
export const readContract = CONTRACT_ADDRESS
  ? new ethers.Contract(CONTRACT_ADDRESS, SOLCIPHER_ABI, readProvider)
  : null;

const contractIface = new ethers.Interface(SOLCIPHER_ABI);

export function accountIdToLongZero(accountId: string): `0x${string}` {
  const num = BigInt(accountId.split(".")[2]);
  return `0x${num.toString(16).padStart(40, "0")}`;
}

export async function resolveHederaAccount(idOrEvm: string): Promise<{
  accountId: string;
  evmAddress: `0x${string}`;
}> {
  const trimmed = idOrEvm.trim();
  const res = await fetch(`${MIRROR_NODE_URL}/api/v1/accounts/${encodeURIComponent(trimmed)}`);
  if (!res.ok) {
    throw new Error(`Hedera account "${trimmed}" not found on Mirror Node`);
  }
  const data = await res.json();
  const accountId: string = data.account;
  const evmAddress: `0x${string}` =
    data.evm_address && ethers.isAddress(data.evm_address)
      ? (ethers.getAddress(data.evm_address) as `0x${string}`)
      : accountIdToLongZero(accountId);

  return { accountId, evmAddress };
}

export interface UnifiedAuditEvent {
  id: string;
  source: "HCS" | "CONTRACT";
  timestampSec: number;
  action: "UPLOAD" | "SHARE" | "DOWNLOAD" | "REVOKE" | "KEY_REGISTER";
  docId: string;
  actor: string;
  target?: string;
  cid?: string;
}

export async function fetchUnifiedActivityLog(
  topicId: string,
  contractIdentifier: string
): Promise<UnifiedAuditEvent[]> {
  const events: UnifiedAuditEvent[] = [];

  if (topicId) {
    const res = await fetch(
      `${MIRROR_NODE_URL}/api/v1/topics/${topicId}/messages?order=desc&limit=25`
    );
    if (res.ok) {
      const json = await res.json();
      for (const m of json.messages || []) {
        try {
          const body = JSON.parse(atob(m.message));
          if (body.app === "SolCipher" && body.action) {
            events.push({
              id: `hcs-${m.sequence_number}`,
              source: "HCS",
              timestampSec: Number(String(m.consensus_timestamp).split(".")[0]),
              action: body.action,
              docId: body.docId || "",
              actor: body.actor || "",
              target: body.target,
              cid: body.cid,
            });
          }
        } catch {
          // Ignore non-SolCipher topic messages
        }
      }
    }
  }

  if (contractIdentifier) {
    const res = await fetch(
      `${MIRROR_NODE_URL}/api/v1/contracts/${encodeURIComponent(
        contractIdentifier
      )}/results/logs?order=desc&limit=25`
    );
    if (res.ok) {
      const json = await res.json();
      for (const log of json.logs || []) {
        try {
          const parsed = contractIface.parseLog({
            topics: log.topics,
            data: log.data,
          });
          if (!parsed) continue;
          const ts = Number(String(log.timestamp).split(".")[0]);

          if (parsed.name === "DocumentCreated") {
            events.push({
              id: `evm-${log.transaction_hash}-${log.index}`,
              source: "CONTRACT",
              timestampSec: ts,
              action: "UPLOAD",
              docId: parsed.args[0],
              actor: parsed.args[1],
              cid: parsed.args[2],
            });
          } else if (parsed.name === "AccessGranted") {
            events.push({
              id: `evm-${log.transaction_hash}-${log.index}`,
              source: "CONTRACT",
              timestampSec: ts,
              action: "SHARE",
              docId: parsed.args[0],
              actor: parsed.args[1],
              target: parsed.args[2],
            });
          } else if (parsed.name === "AccessRevoked") {
            events.push({
              id: `evm-${log.transaction_hash}-${log.index}`,
              source: "CONTRACT",
              timestampSec: ts,
              action: "REVOKE",
              docId: parsed.args[0],
              actor: parsed.args[1],
              target: parsed.args[2],
            });
          } else if (parsed.name === "EncryptionKeyRegistered") {
            events.push({
              id: `evm-${log.transaction_hash}-${log.index}`,
              source: "CONTRACT",
              timestampSec: ts,
              action: "KEY_REGISTER",
              docId: ethers.ZeroHash,
              actor: parsed.args[0],
            });
          }
        } catch {
          // Ignore unrecognized logs
        }
      }
    }
  }

  return events.sort((a, b) => b.timestampSec - a.timestampSec).slice(0, 30);
}