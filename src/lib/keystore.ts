import { generateIdentityKeyPair, toBase64, fromBase64 } from "./crypto";

export interface StoredIdentity {
  accountKey: string;
  publicKeySpkiB64: string;
  privateKeyJwk: JsonWebKey;
}

interface EncryptedKeyBackup {
  app: "SolCipher";
  version: 1;
  accountKey: string;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  saltB64: string;
  ivB64: string;
  ciphertextB64: string;
}

const DB_NAME = "solcipher_keystore_v1";
const STORE_NAME = "identities";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME, { keyPath: "accountKey" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadIdentity(accountKey: string): Promise<StoredIdentity | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(accountKey.toLowerCase());
    req.onsuccess = () => resolve((req.result as StoredIdentity) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveIdentity(identity: StoredIdentity): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put({
      ...identity,
      accountKey: identity.accountKey.toLowerCase(),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getOrCreateIdentity(accountKey: string): Promise<{
  identity: StoredIdentity;
  spkiBytes: Uint8Array;
}> {
  const existing = await loadIdentity(accountKey);
  if (existing) {
    return {
      identity: existing,
      spkiBytes: fromBase64(existing.publicKeySpkiB64),
    };
  }
  const { publicKeySpki, privateKeyJwk } = await generateIdentityKeyPair();
  const created: StoredIdentity = {
    accountKey: accountKey.toLowerCase(),
    publicKeySpkiB64: toBase64(publicKeySpki),
    privateKeyJwk,
  };
  await saveIdentity(created);
  return { identity: created, spkiBytes: publicKeySpki };
}

async function derivePassphraseKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: KeyUsage[]
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    usage
  );
}

export async function exportEncryptedKeyBackup(
  accountKey: string,
  passphrase: string
): Promise<string> {
  if (passphrase.length < 8) {
    throw new Error("Use a backup passphrase of at least 8 characters");
  }
  const identity = await loadIdentity(accountKey);
  if (!identity) throw new Error("No local encryption key found for this account");

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const iterations = 250_000;

  const aesKey = await derivePassphraseKey(passphrase, salt, iterations, ["encrypt"]);
  const plainBytes = new TextEncoder().encode(JSON.stringify(identity));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plainBytes)
  );

  const backup: EncryptedKeyBackup = {
    app: "SolCipher",
    version: 1,
    accountKey: identity.accountKey,
    kdf: "PBKDF2-SHA256",
    iterations,
    saltB64: toBase64(salt),
    ivB64: toBase64(iv),
    ciphertextB64: toBase64(cipher),
  };
  return JSON.stringify(backup, null, 2);
}

export async function importEncryptedKeyBackup(
  backupJson: string,
  passphrase: string
): Promise<StoredIdentity> {
  const backup: EncryptedKeyBackup = JSON.parse(backupJson);
  if (backup.app !== "SolCipher" || backup.version !== 1) {
    throw new Error("Unsupported SolCipher key backup format");
  }

  const aesKey = await derivePassphraseKey(
    passphrase,
    fromBase64(backup.saltB64),
    backup.iterations,
    ["decrypt"]
  );

  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(backup.ivB64) },
      aesKey,
      fromBase64(backup.ciphertextB64)
    );
  } catch {
    throw new Error("Invalid passphrase or corrupted key backup");
  }

  const identity: StoredIdentity = JSON.parse(new TextDecoder().decode(plain));
  await saveIdentity(identity);
  return identity;
}