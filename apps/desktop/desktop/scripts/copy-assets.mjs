#!/usr/bin/env node
/**
 * Post-compile build helper for FDBase Desktop:
 * 1. Promotes CommonJS preload bundles to `dist/preload-shell.cjs`, `dist/preload-remote.cjs`,
 *    and `dist/preload-quick-capture.cjs` so Electron `sandbox: true` loads them synchronously
 *    without ESM failures (ADR-03).
 * 2. Copies static `fdb-app://shell` launcher assets from `src/launcher/` to `dist/launcher/`.
 * 3. Only syncs sibling `../web` assets when `--sync-upstream-web` is explicitly passed so
 *    builds remain 100% deterministic regardless of parent directory layout.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(scriptsDir, "..");
const distDir = path.join(desktopRoot, "dist");
const preloadTmpDir = path.join(distDir, ".preload-cjs");

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile() && !entry.name.endsWith(".ts")) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 1. Promote CJS preload scripts -> .cjs
const preloadNames = ["preload-shell", "preload-remote", "preload-quick-capture"];
for (const name of preloadNames) {
  const compiledJs = path.join(preloadTmpDir, `${name}.js`);
  const targetCjs = path.join(distDir, `${name}.cjs`);
  if (!fs.existsSync(compiledJs)) {
    throw new Error(`Expected compiled preload script at ${compiledJs}`);
  }
  const content = fs.readFileSync(compiledJs, "utf8");
  fs.writeFileSync(targetCjs, content, "utf8");
}
if (fs.existsSync(preloadTmpDir)) {
  fs.rmSync(preloadTmpDir, { recursive: true, force: true });
}

// 2. Copy static launcher assets -> dist/launcher/
const launcherSrc = path.join(desktopRoot, "src", "launcher");
const launcherDest = path.join(distDir, "launcher");
if (fs.existsSync(launcherSrc)) {
  copyDirRecursive(launcherSrc, launcherDest);
}

// 3. Embed sibling monorepo `apps/web/dist` -> `dist/web/` when built (or when `--embed-web` is passed)
const monorepoWebDist = path.resolve(desktopRoot, "..", "..", "web", "dist");
const monorepoWebIndex = path.join(monorepoWebDist, "index.html");
const webDest = path.join(distDir, "web");
const embedWebFlag = process.argv.includes("--embed-web");
let embeddedWeb = false;
if (fs.existsSync(monorepoWebIndex)) {
  if (fs.existsSync(webDest)) {
    fs.rmSync(webDest, { recursive: true, force: true });
  }
  copyDirRecursive(monorepoWebDist, webDest);
  fs.writeFileSync(
    path.join(webDest, "web-bundle.json"),
    JSON.stringify({ embedded: true, source: "apps/web/dist" }, null, 2) + "\n",
    "utf8",
  );
  embeddedWeb = true;
} else {
  const reason = embedWebFlag ? " (--embed-web requested)" : "";
  console.log(`copy-assets: apps/web/dist/index.html not found${reason}; skipping dist/web/ embed`);
}

// 4. Optional explicit upstream `../web` asset sync (disabled by default for hermetic builds)
if (process.argv.includes("--sync-upstream-web")) {
  const webRoot = path.resolve(desktopRoot, "..", "web");
  const syncedAssets = [
    [path.join(webRoot, "public", "brand-hero-light.jpg"), "brand-hero-light.jpg"],
    [path.join(webRoot, "public", "brand-hero-dark.jpg"), "brand-hero-dark.jpg"],
    [path.join(webRoot, "src", "styles", "tone-tokens.css"), "tone-tokens.css"],
    [path.join(webRoot, "src", "styles", "tone-theme-override.css"), "tone-theme-override.css"],
    [path.join(webRoot, "src", "components", "fabric-visuals", "fabric-motion.css"), "fabric-motion.css"],
    [
      path.join(webRoot, "node_modules", "@fontsource-variable", "instrument-sans", "files", "instrument-sans-latin-wght-normal.woff2"),
      path.join("fonts", "instrument-sans.woff2"),
    ],
    [path.join(webRoot, "node_modules", "inter-ui", "variable", "InterVariable.woff2"), path.join("fonts", "inter-variable.woff2")],
    [
      path.join(webRoot, "node_modules", "@ibm", "plex-mono", "fonts", "split", "woff2", "IBMPlexMono-Regular-Latin1.woff2"),
      path.join("fonts", "ibm-plex-mono.woff2"),
    ],
  ];
  for (const [srcAsset, destRel] of syncedAssets) {
    if (fs.existsSync(srcAsset)) {
      const destPath = path.join(launcherDest, destRel);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcAsset, destPath);
    }
  }
}

console.log(
  `copy-assets: promoted preload-{shell,remote,quick-capture}.cjs, synced dist/launcher/` +
    (embeddedWeb ? ", and embedded apps/web/dist -> dist/web/" : ""),
);
