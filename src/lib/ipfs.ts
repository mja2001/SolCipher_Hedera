export const IPFS_CONFIG = {
  provider: (import.meta.env.VITE_IPFS_PROVIDER || "proxy") as "proxy" | "kubo",
  proxyUrl: import.meta.env.VITE_IPFS_PROXY_URL || "/api/ipfs/upload",
  kuboApiUrl: import.meta.env.VITE_IPFS_API_URL || "http://127.0.0.1:5001",
  gateway: import.meta.env.VITE_IPFS_GATEWAY || "https://gateway.pinata.cloud/ipfs",
};

export async function uploadEncryptedBlobToIpfs(
  payload: Uint8Array,
  docIdHex: string
): Promise<string> {
  const filename = `solcipher-${docIdHex.slice(0, 14)}.enc`;

  if (IPFS_CONFIG.provider === "kubo") {
    const form = new FormData();
    form.append("file", new Blob([payload], { type: "application/octet-stream" }), filename);
    const res = await fetch(`${IPFS_CONFIG.kuboApiUrl}/api/v0/add?pin=true`, {
      method: "POST",
      body: form,
    });
    if (!res.ok) throw new Error(`IPFS Kubo upload failed (${res.status})`);
    const data = await res.json();
    return data.Hash as string;
  }

  const res = await fetch(
    `${IPFS_CONFIG.proxyUrl}?name=${encodeURIComponent(filename)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: payload,
    }
  );

  const data = await res.json();
  if (!res.ok || !data.cid) {
    throw new Error(data.error || `IPFS proxy upload failed (${res.status})`);
  }
  return data.cid as string;
}

export async function fetchEncryptedBlobFromIpfs(cid: string): Promise<Uint8Array> {
  const cleanGateway = IPFS_CONFIG.gateway.replace(/\/$/, "");
  const res = await fetch(`${cleanGateway}/${cid}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch CID ${cid} from IPFS (${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}