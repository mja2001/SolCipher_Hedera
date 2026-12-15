export interface WrappedKeyEnvelope {
  ephemeralPubKeyB64: string;
  wrapSaltB64: string;
  wrapIvB64: string;
  wrappedKeyB64: string;
}

export interface DocumentMetadata {
  name: string;
  size: number;
  type: string;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toHex(bytes: Uint8Array): `0x${string}` {
  return `0x${Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}`;
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function generateIdentityKeyPair(): Promise<{
  publicKeySpki: Uint8Array;
  privateKeyJwk: JsonWebKey;
}> {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
  const privateKeyJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  return { publicKeySpki: spki, privateKeyJwk };
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

export async function encryptFileAndMetadata(
  file: File
): Promise<{
  encryptedPayload: Uint8Array;
  encryptedMetadata: Uint8Array;
  rawFek: Uint8Array;
  plaintextHashHex: `0x${string}`;
}> {
  const plainBytes = new Uint8Array(await file.arrayBuffer());
  const plaintextHash = await sha256Bytes(plainBytes);

  const fek = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );
  const rawFek = new Uint8Array(await crypto.subtle.exportKey("raw", fek));

  const fileIv = crypto.getRandomValues(new Uint8Array(12));
  const fileCipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: fileIv }, fek, plainBytes)
  );

  const encryptedPayload = new Uint8Array(1 + 12 + fileCipher.length);
  encryptedPayload[0] = 1;
  encryptedPayload.set(fileIv, 1);
  encryptedPayload.set(fileCipher, 13);

  const metaJson = JSON.stringify({
    name: file.name,
    size: file.size,
    type: file.type || "application/octet-stream",
  } satisfies DocumentMetadata);
  const metaIv = crypto.getRandomValues(new Uint8Array(12));
  const metaCipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: metaIv },
      fek,
      new TextEncoder().encode(metaJson)
    )
  );

  const encryptedMetadata = new Uint8Array(12 + metaCipher.length);
  encryptedMetadata.set(metaIv, 0);
  encryptedMetadata.set(metaCipher, 12);

  return {
    encryptedPayload,
    encryptedMetadata,
    rawFek,
    plaintextHashHex: toHex(plaintextHash),
  };
}

export async function wrapKeyForRecipient(
  rawFek: Uint8Array,
  recipientSpkiPubKey: Uint8Array
): Promise<Uint8Array> {
  const peerPub = await crypto.subtle.importKey(
    "spki",
    recipientSpkiPubKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const eph = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const ephPubSpki = new Uint8Array(await crypto.subtle.exportKey("spki", eph.publicKey));

  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerPub },
    eph.privateKey,
    256
  );

  const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, [
    "deriveKey",
  ]);
  const wrapSalt = crypto.getRandomValues(new Uint8Array(16));
  const wrapKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: wrapSalt,
      info: new TextEncoder().encode("SolCipher-FEK-Wrap-v1"),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );

  const wrapIv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapIv }, wrapKey, rawFek)
  );

  const envelope: WrappedKeyEnvelope = {
    ephemeralPubKeyB64: toBase64(ephPubSpki),
    wrapSaltB64: toBase64(wrapSalt),
    wrapIvB64: toBase64(wrapIv),
    wrappedKeyB64: toBase64(wrapped),
  };

  return new TextEncoder().encode(JSON.stringify(envelope));
}

export async function unwrapKey(
  wrappedEnvelopeBytes: Uint8Array,
  myPrivateKeyJwk: JsonWebKey
): Promise<CryptoKey> {
  const envelope: WrappedKeyEnvelope = JSON.parse(
    new TextDecoder().decode(wrappedEnvelopeBytes)
  );

  const myPriv = await crypto.subtle.importKey(
    "jwk",
    myPrivateKeyJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const ephPub = await crypto.subtle.importKey(
    "spki",
    fromBase64(envelope.ephemeralPubKeyB64),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: ephPub },
    myPriv,
    256
  );

  const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, [
    "deriveKey",
  ]);
  const wrapKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: fromBase64(envelope.wrapSaltB64),
      info: new TextEncoder().encode("SolCipher-FEK-Wrap-v1"),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );

  const rawFek = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(envelope.wrapIvB64) },
    wrapKey,
    fromBase64(envelope.wrappedKeyB64)
  );

  return crypto.subtle.importKey("raw", rawFek, { name: "AES-GCM", length: 256 }, false, [
    "decrypt",
  ]);
}

export async function decryptMetadata(
  encryptedMetadata: Uint8Array,
  fek: CryptoKey
): Promise<DocumentMetadata> {
  const iv = encryptedMetadata.slice(0, 12);
  const cipher = encryptedMetadata.slice(12);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, fek, cipher);
  return JSON.parse(new TextDecoder().decode(plain));
}

export async function decryptFilePayload(
  encryptedPayload: Uint8Array,
  fek: CryptoKey,
  expectedPlaintextHashHex: string
): Promise<Uint8Array> {
  if (encryptedPayload[0] !== 1) {
    throw new Error("Unsupported ciphertext format version");
  }
  const iv = encryptedPayload.slice(1, 13);
  const cipher = encryptedPayload.slice(13);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, fek, cipher)
  );

  const actualHashHex = toHex(await sha256Bytes(plain));
  if (actualHashHex.toLowerCase() !== expectedPlaintextHashHex.toLowerCase()) {
    throw new Error("SHA-256 integrity verification failed: file may be corrupted");
  }
  return plain;
}