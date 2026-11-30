import { defineConfig } from "vite"
import { svelte } from "@sveltejs/vite-plugin-svelte"
import { resolve } from "node:path"

export default defineConfig({
  plugins: [svelte()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(__dirname, "index.html"),
    },
  },
  server: {
    port: 19557,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:19557",
      "/health": "http://127.0.0.1:19557",
    },
  },
})
