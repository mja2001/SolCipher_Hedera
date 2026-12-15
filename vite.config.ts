import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "process", "util", "stream", "events"],
      globals: { Buffer: true, process: true },
    }),
  ],
  server: {
    proxy: {
      "/api/ipfs": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
});