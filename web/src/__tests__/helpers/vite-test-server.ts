import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createServer, type ViteDevServer } from "vite";

/**
 * Create a Vite SSR dev server with an isolated per-test temp cacheDir and
 * disabled dep-discovery so concurrent `node --test` suites never race on
 * `node_modules/.vite/deps`. Calling `server.close()` removes the temp dir.
 */
export async function createTestViteServer(
  root: string,
  options?: { logLevel?: "info" | "warn" | "error" | "silent" },
): Promise<ViteDevServer> {
  const cacheDir = mkdtempSync(join(tmpdir(), "fdbase-vite-test-"));
  try {
    const server = await createServer({
      root,
      cacheDir,
      appType: "custom",
      logLevel: options?.logLevel ?? "silent",
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      optimizeDeps: {
        noDiscovery: true,
        include: [],
      },
    });
    const originalClose = server.close.bind(server);
    server.close = async () => {
      try {
        await originalClose();
      } finally {
        rmSync(cacheDir, { recursive: true, force: true });
      }
    };
    return server;
  } catch (err) {
    rmSync(cacheDir, { recursive: true, force: true });
    throw err;
  }
}
