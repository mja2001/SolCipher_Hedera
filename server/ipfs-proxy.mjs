import http from "node:http";
import * as dotenv from "dotenv";

dotenv.config();

const PORT = Number(process.env.IPFS_PROXY_PORT || 8787);
const PINATA_JWT = process.env.PINATA_JWT || "";
const MAX_BYTES = 25 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  if (req.method !== "POST" || url.pathname !== "/api/ipfs/upload") {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Not found" }));
  }

  if (!PINATA_JWT) {
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Server missing PINATA_JWT" }));
  }

  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BYTES) {
        res.writeHead(413, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Encrypted payload exceeds 25 MB limit" }));
      }
      chunks.push(chunk);
    }

    const buffer = Buffer.concat(chunks);
    const filename = (url.searchParams.get("name") || "solcipher.enc").replace(
      /[^a-zA-Z0-9._-]/g,
      "_"
    );

    const form = new FormData();
    form.append("file", new Blob([buffer], { type: "application/octet-stream" }), filename);
    form.append("pinataMetadata", JSON.stringify({ name: filename }));

    const pinataRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers: { Authorization: `Bearer ${PINATA_JWT}` },
      body: form,
    });

    const bodyText = await pinataRes.text();
    if (!pinataRes.ok) {
      res.writeHead(pinataRes.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: bodyText }));
    }

    const parsed = JSON.parse(bodyText);
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ cid: parsed.IpfsHash }));
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: err?.message || "Upload failed" }));
  }
});

server.listen(PORT, () => {
  console.log(`SolCipher IPFS proxy listening on http://localhost:${PORT}`);
});