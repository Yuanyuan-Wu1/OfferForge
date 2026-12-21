import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

function apiPort(): number {
  try {
    return Number(JSON.parse(readFileSync("config.json", "utf8")).port) || 8790;
  } catch {
    return 8790;
  }
}

export default defineConfig({
  base: "./",
  publicDir: "public",
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": `http://127.0.0.1:${apiPort()}`,
    },
  },
});
