import { fileURLToPath, URL } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("@base-ui/")) return "base-ui-vendor";
          if (id.includes("@floating-ui/")) return "floating-ui-vendor";
          if (id.includes("/motion/") || id.includes("/framer-motion/")) return "motion-vendor";
          if (id.includes("lucide-react")) return "lucide-icons";
          if (id.includes("/lowlight/") || id.includes("/highlight.js/")) {
            return "markdown-highlight";
          }
          if (id.includes("/katex/")) return "markdown-math";
          if (id.includes("/mermaid/")) return "markdown-mermaid";
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/scheduler/")
          ) {
            return "react-core";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8080",
      "/openapi.json": "http://127.0.0.1:8080",
      "/docs": "http://127.0.0.1:8080",
    },
  },
});
