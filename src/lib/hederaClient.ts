import { ethers } from "ethers";
import {
  DAppConnector,
  HederaSessionEvent,
  HederaJsonRpcMethod,
  HederaChainId,
  DAppSigner,
} from "@hashgraph/hedera-wallet-connect";
import {
  LedgerId,
  ContractExecuteTransaction,
  TopicMessageSubmitTransaction,
  ContractId,
} from "@hashgraph/sdk";
import {
  CONTRACT_ADDRESS,
  CONTRACT_ID,
  HCS_TOPIC_ID,
  HEDERA_RPC_URL,
  SOLCIPHER_ABI,
  resolveHederaAccount,
} from "./mirrorNode";

export type WalletMode = "hedera-wc" | "evm";

export interface ConnectedWallet {
  mode: WalletMode;
  accountId: string;
  evmAddress: `0x${string}`;
  signer?: DAppSigner;
  evmSigner?: ethers.Signer;
}

const iface = new ethers.Interface(SOLCIPHER_ABI);
let connector: DAppConnector | null = null;

async function getDAppConnector(): Promise<DAppConnector> {
  if (connector) return connector;
  const projectId = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID;
  if (!projectId) {
    throw new Error("Missing VITE_WALLETCONNECT_PROJECT_ID for HashPack/Blade WalletConnect");
  }

  connector = new DAppConnector(
    {
      name: "SolCipher Hedera",
      description: "End-to-end encrypted document sharing on Hedera",
      url: window.location.origin,
      icons: [`${window.location.origin}/favicon.ico`],
    },
    LedgerId.TESTNET,
    projectId,
    Object.values(HederaJsonRpcMethod),
    [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
    [HederaChainId.Testnet]
  );

  await connector.init({ logger: "error" });
  return connector;
}

export async function connectHederaWalletConnect(): Promise<ConnectedWallet> {
  const dc = await getDAppConnector();
  await dc.openModal();
  const signer = dc.signers[0];
  if (!signer) throw new Error("No Hedera account approved in WalletConnect session");

  const accountId = signer.getAccountId().toString();
  const resolved = await resolveHederaAccount(accountId);
  return {
    mode: "hedera-wc",
    accountId: resolved.accountId,
    evmAddress: resolved.evmAddress,
    signer,
  };
}

export async function connectEvmWallet(): Promise<ConnectedWallet> {
  const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
  if (!eth) throw new Error("No EVM wallet (e.g. MetaMask) detected");

  try {
    await eth.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0x128" }],
    });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0x128",
            chainName: "Hedera Testnet",
            rpcUrls: [HEDERA_RPC_URL],
            nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
            blockExplorerUrls: ["https://hashscan.io/testnet"],
          },
        ],
      });
    } else {
      throw err;
    }
  }

  const provider = new ethers.BrowserProvider(eth);
  await provider.send("eth_requestAccounts", []);
  const evmSigner = await provider.getSigner();
  const address = ethers.getAddress(await evmSigner.getAddress()) as `0x${string}`;

  let accountId = address;
  try {
    const resolved = await resolveHederaAccount(address);
    accountId = resolved.accountId;
  } catch {
    // Unindexed alias fallback
  }

  return {
    mode: "evm",
    accountId,
    evmAddress: address,
    evmSigner,
  };
}

export async function executeContractMethod(
  wallet: ConnectedWallet,
  functionName: string,
  args: unknown[],
  gas = 800_000
): Promise<string> {
  if (wallet.mode === "evm") {
    if (!wallet.evmSigner) throw new Error("Missing EVM signer");
    const contract = new ethers.Contract(CONTRACT_ADDRESS, SOLCIPHER_ABI, wallet.evmSigner);
    const tx = await contract[functionName](...args);
    const receipt = await tx.wait();
    return receipt.hash;
  }

  if (!wallet.signer) throw new Error("Missing Hedera WalletConnect signer");
  const encodedHex = iface.encodeFunctionData(functionName, args);
  const encodedBytes = ethers.getBytes(encodedHex);

  const contractTarget = CONTRACT_ID
    ? ContractId.fromString(CONTRACT_ID)
    : ContractId.fromEvmAddress(0, 0, CONTRACT_ADDRESS);

  const tx = await new ContractExecuteTransaction()
    .setContractId(contractTarget)
    .setGas(gas)
    .setFunctionParameters(encodedBytes)
    .freezeWithSigner(wallet.signer);

  const response = await tx.executeWithSigner(wallet.signer);
  return response.transactionId.toString();
}

export async function submitHcsAuditEvent(
  wallet: ConnectedWallet,
  event: {
    action: "UPLOAD" | "SHARE" | "DOWNLOAD" | "REVOKE" | "KEY_REGISTER";
    docId: string;
    target?: string;
    cid?: string;
  }
): Promise<string | null> {
  if (!HCS_TOPIC_ID || wallet.mode !== "hedera-wc" || !wallet.signer) {
    return null;
  }

  const payload = JSON.stringify({
    app: "SolCipher",
    v: 1,
    action: event.action,
    docId: event.docId,
    actor: wallet.accountId,
    target: event.target,
    cid: event.cid,
    ts: Math.floor(Date.now() / 1000),
  });

  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(HCS_TOPIC_ID)
    .setMessage(payload)
    .freezeWithSigner(wallet.signer);

  const response = await tx.executeWithSigner(wallet.signer);
  return response.transactionId.toString();
}