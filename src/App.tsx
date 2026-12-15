import React, { useEffect, useState } from "react";
import { ethers } from "ethers";
import {
  Shield,
  Upload,
  KeyRound,
  Download,
  Ban,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Lock,
  Activity,
} from "lucide-react";
import {
  connectHederaWalletConnect,
  connectEvmWallet,
  executeContractMethod,
  submitHcsAuditEvent,
  ConnectedWallet,
} from "./lib/hederaClient";
import {
  readContract,
  resolveHederaAccount,
  fetchUnifiedActivityLog,
  CONTRACT_ID,
  CONTRACT_ADDRESS,
  HCS_TOPIC_ID,
  UnifiedAuditEvent,
} from "./lib/mirrorNode";
import {
  encryptFileAndMetadata,
  wrapKeyForRecipient,
  unwrapKey,
  decryptMetadata,
  decryptFilePayload,
  fromHex,
} from "./lib/crypto";
import {
  getOrCreateIdentity,
  exportEncryptedKeyBackup,
  importEncryptedKeyBackup,
  StoredIdentity,
} from "./lib/keystore";
import { uploadEncryptedBlobToIpfs, fetchEncryptedBlobFromIpfs } from "./lib/ipfs";

interface DocItem {
  docId: string;
  owner: string;
  cid: string;
  plaintextHash: string;
  name: string;
  size: number;
  type: string;
  createdAt: number;
  expiresAt: number;
  active: boolean;
  wrappedKeyBytes: Uint8Array;
}

export default function App() {
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [identity, setIdentity] = useState<StoredIdentity | null>(null);
  const [keyRegistered, setKeyRegistered] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [recipientInput, setRecipientInput] = useState("");
  const [expiryDays, setExpiryDays] = useState("7");

  const [grantDocId, setGrantDocId] = useState("");
  const [revokeTarget, setRevokeTarget] = useState("");
  const [backupPassphrase, setBackupPassphrase] = useState("");

  const [ownedDocs, setOwnedDocs] = useState<DocItem[]>([]);
  const [sharedDocs, setSharedDocs] = useState<DocItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<UnifiedAuditEvent[]>([]);

  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  async function initIdentity(w: ConnectedWallet) {
    const { identity: id } = await getOrCreateIdentity(w.evmAddress);
    setIdentity(id);
    if (readContract) {
      const onChainKey: string = await readContract.encryptionKeys(w.evmAddress);
      setKeyRegistered(onChainKey !== "0x" && onChainKey.length > 4);
    }
  }

  async function handleConnect(mode: "hedera-wc" | "evm") {
    try {
      setBusy("Connecting wallet...");
      const w =
        mode === "hedera-wc"
          ? await connectHederaWalletConnect()
          : await connectEvmWallet();
      setWallet(w);
      await initIdentity(w);
      setStatus({ ok: true, text: `Connected: ${w.accountId} (${w.evmAddress})` });
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function handleRegisterKey() {
    if (!wallet || !identity) return;
    try {
      setBusy("Publishing ECDH public key on Hedera...");
      const { spkiBytes } = await getOrCreateIdentity(wallet.evmAddress);
      await executeContractMethod(wallet, "registerEncryptionKey", [spkiBytes]);
      await submitHcsAuditEvent(wallet, {
        action: "KEY_REGISTER",
        docId: ethers.ZeroHash,
      });
      setKeyRegistered(true);
      setStatus({ ok: true, text: "Encryption public key registered on-chain." });
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function refreshAll() {
    if (!wallet || !identity || !readContract) return;
    try {
      setBusy("Syncing documents & Hedera activity...");
      const loadList = async (docIds: string[]): Promise<DocItem[]> => {
        const items: DocItem[] = [];
        for (const docId of docIds) {
          const res = await readContract!.getDocumentForUser(docId, wallet.evmAddress);
          const active: boolean = res[5];
          const wrappedKeyHex: string = res[7];
          let name = `Document ${docId.slice(0, 10)}...`;
          let size = 0;
          let type = "application/octet-stream";

          if (active && wrappedKeyHex !== "0x") {
            try {
              const fek = await unwrapKey(fromHex(wrappedKeyHex), identity.privateKeyJwk);
              const meta = await decryptMetadata(fromHex(res[3]), fek);
              name = meta.name;
              size = meta.size;
              type = meta.type;
            } catch {
              name = "[Encrypted / Local key mismatch]";
            }
          }

          items.push({
            docId,
            owner: res[0],
            cid: res[1],
            plaintextHash: res[2],
            name,
            size,
            type,
            createdAt: Number(res[4]),
            expiresAt: Number(res[6]),
            active,
            wrappedKeyBytes: fromHex(wrappedKeyHex),
          });
        }
        return items;
      };

      const [ownedIds, sharedIds, logs] = await Promise.all([
        readContract.getOwnedDocuments(wallet.evmAddress),
        readContract.getSharedDocuments(wallet.evmAddress),
        fetchUnifiedActivityLog(HCS_TOPIC_ID, CONTRACT_ID || CONTRACT_ADDRESS),
      ]);

      setOwnedDocs(await loadList(ownedIds));
      setSharedDocs(await loadList(sharedIds));
      setAuditLogs(logs);
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    if (wallet && identity) {
      refreshAll();
    }
  }, [wallet, identity, keyRegistered]);

  async function handleEncryptAndShare(e: React.FormEvent) {
    e.preventDefault();
    if (!wallet || !identity || !file || !readContract) return;

    try {
      if (!keyRegistered) {
        throw new Error("Register your encryption key first before sharing files.");
      }

      setBusy("Resolving recipient account & public key...");
      const recipient = await resolveHederaAccount(recipientInput);
      const recipientPubHex: string = await readContract.encryptionKeys(recipient.evmAddress);
      if (!recipientPubHex || recipientPubHex === "0x") {
        throw new Error(
          `Recipient ${recipient.accountId} has not registered an encryption public key yet.`
        );
      }

      setBusy("Encrypting file locally (AES-256-GCM)...");
      const { encryptedPayload, encryptedMetadata, rawFek, plaintextHashHex } =
        await encryptFileAndMetadata(file);

      const docId = ethers.hexlify(crypto.getRandomValues(new Uint8Array(32)));

      setBusy("Uploading ciphertext to IPFS...");
      const cid = await uploadEncryptedBlobToIpfs(encryptedPayload, docId);

      setBusy("Wrapping key for owner & recipient...");
      const { spkiBytes: ownerSpki } = await getOrCreateIdentity(wallet.evmAddress);
      const ownerWrappedKey = await wrapKeyForRecipient(rawFek, ownerSpki);
      const recipientWrappedKey = await wrapKeyForRecipient(
        rawFek,
        fromHex(recipientPubHex)
      );

      const days = Number(expiryDays);
      const expiresAt =
        days > 0 ? Math.floor(Date.now() / 1000) + Math.floor(days * 86400) : 0;

      setBusy("Recording access policy on Hedera...");
      await executeContractMethod(wallet, "createAndShareDocument", [
        {
          docId,
          cid,
          plaintextHash: plaintextHashHex,
          encryptedMetadata,
          ownerWrappedKey,
          recipient: recipient.evmAddress,
          expiresAt,
          recipientWrappedKey,
        },
      ]);

      await submitHcsAuditEvent(wallet, {
        action: "SHARE",
        docId,
        target: recipient.accountId,
        cid,
      });

      setFile(null);
      setRecipientInput("");
      setStatus({ ok: true, text: `Encrypted & shared on-chain. CID: ${cid}` });
      await refreshAll();
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function handleDownload(doc: DocItem) {
    if (!wallet || !identity) return;
    try {
      setBusy(`Fetching ${doc.cid} from IPFS & decrypting...`);
      const encryptedBlob = await fetchEncryptedBlobFromIpfs(doc.cid);
      const fek = await unwrapKey(doc.wrappedKeyBytes, identity.privateKeyJwk);
      const plainBytes = await decryptFilePayload(encryptedBlob, fek, doc.plaintextHash);

      const url = URL.createObjectURL(new Blob([plainBytes], { type: doc.type }));
      const a = document.createElement("a");
      a.href = url;
      a.download = doc.name;
      a.click();
      URL.revokeObjectURL(url);

      await submitHcsAuditEvent(wallet, {
        action: "DOWNLOAD",
        docId: doc.docId,
        cid: doc.cid,
      });
      setStatus({ ok: true, text: `Decrypted and verified SHA-256 for ${doc.name}` });
      await refreshAll();
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function handleRevoke(e: React.FormEvent) {
    e.preventDefault();
    if (!wallet || !grantDocId || !revokeTarget) return;
    try {
      setBusy("Revoking on-chain access...");
      const target = await resolveHederaAccount(revokeTarget);
      await executeContractMethod(wallet, "revokeAccess", [grantDocId, target.evmAddress]);
      await submitHcsAuditEvent(wallet, {
        action: "REVOKE",
        docId: grantDocId,
        target: target.accountId,
      });
      setStatus({ ok: true, text: `Revoked access for ${target.accountId}` });
      setRevokeTarget("");
      await refreshAll();
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function handleExportBackup() {
    if (!wallet) return;
    try {
      const json = await exportEncryptedKeyBackup(wallet.evmAddress, backupPassphrase);
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `solcipher-key-backup-${wallet.accountId}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setBackupPassphrase("");
      setStatus({ ok: true, text: "Encrypted key backup downloaded." });
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    }
  }

  async function handleImportBackup(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const text = await f.text();
      const restored = await importEncryptedKeyBackup(text, backupPassphrase);
      setIdentity(restored);
      setBackupPassphrase("");
      setStatus({ ok: true, text: `Restored encryption key for ${restored.accountKey}` });
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-6">
      <div className="max-w-5xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <Shield className="w-8 h-8 text-emerald-400" />
            <div>
              <h1 className="text-2xl font-bold">SolCipher on Hedera</h1>
              <p className="text-sm text-slate-400">
                AES-256-GCM Encryption • IPFS Storage • On-Chain Access Control • HCS + Mirror Log
              </p>
            </div>
          </div>

          <div className="flex gap-2">
            {!wallet ? (
              <>
                <button
                  onClick={() => handleConnect("hedera-wc")}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-medium"
                >
                  Connect HashPack / Blade
                </button>
                <button
                  onClick={() => handleConnect("evm")}
                  className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm font-medium"
                >
                  Connect EVM Wallet
                </button>
              </>
            ) : (
              <div className="flex items-center gap-3">
                <span className="text-xs px-3 py-1.5 rounded bg-slate-800 font-mono">
                  {wallet.accountId}
                </span>
                {!keyRegistered && (
                  <button
                    onClick={handleRegisterKey}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-xs font-medium"
                  >
                    <KeyRound className="w-4 h-4" /> Register Encryption Key
                  </button>
                )}
                <button
                  onClick={refreshAll}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700"
                  title="Refresh"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </header>

        {(busy || status) && (
          <div
            className={`p-3 rounded-lg text-sm flex items-center gap-2 ${
              busy
                ? "bg-blue-950/60 border border-blue-800 text-blue-200"
                : status?.ok
                ? "bg-emerald-950/60 border border-emerald-800 text-emerald-200"
                : "bg-rose-950/60 border border-rose-800 text-rose-200"
            }`}
          >
            {status?.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{busy || status?.text}</span>
          </div>
        )}

        {wallet && (
          <section className="p-4 rounded-xl bg-slate-900 border border-slate-800 flex flex-wrap items-center gap-3 justify-between">
            <div className="text-sm">
              <p className="font-semibold">Encryption Key Backup (PBKDF2 + AES-GCM)</p>
              <p className="text-xs text-slate-400">
                Export or restore your local decryption key before clearing browser data.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                placeholder="Backup passphrase (min 8 chars)"
                value={backupPassphrase}
                onChange={(e) => setBackupPassphrase(e.target.value)}
                className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs"
              />
              <button
                type="button"
                onClick={handleExportBackup}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
              >
                Export Backup
              </button>
              <label className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium cursor-pointer">
                Restore Backup
                <input type="file" accept=".json" onChange={handleImportBackup} className="hidden" />
              </label>
            </div>
          </section>
        )}

        <div className="grid md:grid-cols-2 gap-6">
          <form
            onSubmit={handleEncryptAndShare}
            className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4"
          >
            <div className="flex items-center gap-2 font-semibold">
              <Upload className="w-5 h-5 text-emerald-400" />
              <h2>Share Encrypted File</h2>
            </div>

            <input
              type="file"
              required
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="block w-full text-sm text-slate-300 file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-slate-800 file:text-slate-200"
            />

            <input
              type="text"
              required
              placeholder="Recipient Hedera Account (0.0.xxxxxx or 0x...)"
              value={recipientInput}
              onChange={(e) => setRecipientInput(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm"
            />

            <input
              type="number"
              min="0"
              placeholder="Access Expiry (days, 0 = never)"
              value={expiryDays}
              onChange={(e) => setExpiryDays(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm"
            />

            <p className="text-xs text-slate-400 flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5" />
              Encrypted locally before IPFS upload. Only holders of a valid wrapped key can decrypt.
            </p>

            <button
              type="submit"
              disabled={!wallet || !!busy}
              className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 font-medium text-sm"
            >
              Encrypt & Share File
            </button>
          </form>

          <form
            onSubmit={handleRevoke}
            className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4"
          >
            <div className="flex items-center gap-2 font-semibold">
              <Ban className="w-5 h-5 text-rose-400" />
              <h2>Revoke Document Access</h2>
            </div>

            <select
              required
              value={grantDocId}
              onChange={(e) => setGrantDocId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm"
            >
              <option value="">Select owned document...</option>
              {ownedDocs.map((d) => (
                <option key={d.docId} value={d.docId}>
                  {d.name} ({d.docId.slice(0, 10)}...)
                </option>
              ))}
            </select>

            <input
              type="text"
              required
              placeholder="Recipient Account to Revoke (0.0.xxxxxx or 0x...)"
              value={revokeTarget}
              onChange={(e) => setRevokeTarget(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm"
            />

            <button
              type="submit"
              disabled={!wallet || !!busy}
              className="w-full py-2.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-40 font-medium text-sm"
            >
              Revoke On-Chain Access
            </button>
          </form>
        </div>

        <div className="grid md:grid-cols-2 gap-6">
          <section className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
            <h2 className="font-semibold">Shared With Me ({sharedDocs.length})</h2>
            {sharedDocs.length === 0 && (
              <p className="text-sm text-slate-500">No active shared documents found.</p>
            )}
            {sharedDocs.map((doc) => (
              <div
                key={doc.docId}
                className="p-3 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">{doc.name}</p>
                  <p className="text-xs text-slate-400 font-mono truncate">
                    CID: {doc.cid} • {doc.active ? "Active" : "Revoked / Expired"}
                  </p>
                </div>
                {doc.active && (
                  <button
                    onClick={() => handleDownload(doc)}
                    className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-xs flex items-center gap-1 shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" /> Decrypt
                  </button>
                )}
              </div>
            ))}
          </section>

          <section className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
            <div className="flex items-center gap-2 font-semibold">
              <Activity className="w-5 h-5 text-emerald-400" />
              <h2>Activity Log ({auditLogs.length})</h2>
            </div>
            {auditLogs.length === 0 && (
              <p className="text-sm text-slate-500">
                No HCS or contract events recorded yet.
              </p>
            )}
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                >
                  <div className="flex justify-between font-medium">
                    <span>
                      [{log.source}] {log.action}
                    </span>
                    <span className="text-slate-400">
                      {new Date(log.timestampSec * 1000).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-slate-400 font-mono truncate">
                    actor: {log.actor} • doc: {log.docId}
                    {log.target ? ` → ${log.target}` : ""}
                  </p>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}