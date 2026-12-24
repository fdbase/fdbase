import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

function collectFiles(dir: string, extensions: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      out.push(...collectFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(fullPath);
    }
  }
  return out;
}

function findLineNumber(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

describe("Tone UI static compliance guardrails", () => {
  const sourceFiles = collectFiles(SRC_DIR, [".ts", ".tsx", ".css"]);
  const codeFiles = sourceFiles.filter((file) => !file.endsWith(".css"));

  it("scans a non-empty set of production web/src files", () => {
    assert.ok(sourceFiles.length > 0, "Expected production .ts/.tsx/.css files in web/src");
  });

  it("enforces zero @radix-ui/* imports or dependencies", () => {
    const violations: string[] = [];

    for (const file of codeFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(/@radix-ui\/[a-zA-Z0-9._-]+/g)) {
        const line = findLineNumber(content, match.index ?? 0);
        violations.push(`${path.relative(WEB_ROOT, file)}:${line} (${match[0]})`);
      }
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const dep of Object.keys(allDeps)) {
      if (dep.startsWith("@radix-ui/")) {
        violations.push(`package.json (${dep})`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Forbidden @radix-ui/* references found (must use @base-ui/react):\n${violations.join("\n")}`,
    );
  });

  it("enforces zero catch-all transition utilities across src/**/*.{ts,tsx,css}", () => {
    const violations: string[] = [];
    const forbiddenUtility = ["transition", "all"].join("-");
    const forbiddenPattern = new RegExp(`\\b${forbiddenUtility}\\b`, "g");

    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(forbiddenPattern)) {
        const line = findLineNumber(content, match.index ?? 0);
        violations.push(`${path.relative(WEB_ROOT, file)}:${line}`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Forbidden ${forbiddenUtility} utilities found:\n${violations.join("\n")}`,
    );
  });

  it("enforces zero < 12px font sizes across src/**/*.{ts,tsx,css}", () => {
    const violations: string[] = [];

    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(WEB_ROOT, file);

      for (const match of content.matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
        const px = Number.parseFloat(match[1]);
        if (px < 12) {
          const line = findLineNumber(content, match.index ?? 0);
          violations.push(`${rel}:${line} (${match[0]})`);
        }
      }

      for (const match of content.matchAll(/text-\[(\d+(?:\.\d+)?)rem\]/g)) {
        const rem = Number.parseFloat(match[1]);
        if (rem < 0.75) {
          const line = findLineNumber(content, match.index ?? 0);
          violations.push(`${rel}:${line} (${match[0]})`);
        }
      }

      for (const match of content.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)) {
        const px = Number.parseFloat(match[1]);
        if (px < 12) {
          const line = findLineNumber(content, match.index ?? 0);
          violations.push(`${rel}:${line} (${match[0]})`);
        }
      }

      for (const match of content.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)rem/gi)) {
        const rem = Number.parseFloat(match[1]);
        if (rem < 0.75) {
          const line = findLineNumber(content, match.index ?? 0);
          violations.push(`${rel}:${line} (${match[0]})`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Forbidden < 12px font-size declarations found:\n${violations.join("\n")}`,
    );
  });

  it("enforces zero external Google Fonts CDN references and verifies self-hosted fonts", () => {
    const filesToCheck = [...sourceFiles, path.join(WEB_ROOT, "index.html")];
    const violations: string[] = [];

    for (const file of filesToCheck) {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(/fonts\.(?:googleapis|gstatic)\.com/gi)) {
        const line = findLineNumber(content, match.index ?? 0);
        violations.push(`${path.relative(WEB_ROOT, file)}:${line} (${match[0]})`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Forbidden external Google Fonts CDN references found:\n${violations.join("\n")}`,
    );

    const toneFontsCss = fs.readFileSync(path.join(SRC_DIR, "styles/tone-fonts.css"), "utf8");
    assert.match(toneFontsCss, /@fontsource-variable\/instrument-sans/);
    assert.match(toneFontsCss, /inter-ui/);
    assert.match(toneFontsCss, /@luzixu\/mi-sans/);
    assert.match(toneFontsCss, /@ibm\/plex-mono/);
  });

  it("enforces Tone UI v1.1 3-primitive glass, sand surface, accelerating exits, and zero deprecated glass vars", () => {
    const deprecatedGlassVars = [
      "--tone-glass-caustic",
      "--tone-glass-substrate-bg",
      "--tone-glass-substrate-border",
      "--tone-glass-substrate-shadow",
      "--tone-glass-substrate-blur",
      "--tone-glass-lens-bg",
      "--tone-glass-lens-border",
      "--tone-glass-lens-shadow",
      "--tone-glass-lens-blur",
      "--tone-glass-nested-recessed-bg",
    ];

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(WEB_ROOT, file);
      for (const token of deprecatedGlassVars) {
        const idx = content.indexOf(token);
        if (idx !== -1) {
          violations.push(`${rel}:${findLineNumber(content, idx)} (${token})`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Deprecated Tone UI glass tokens found (use v1.1 3-primitive glass):\n${violations.join("\n")}`,
    );

    const toneTokensCss = fs.readFileSync(path.join(SRC_DIR, "styles/tone-tokens.css"), "utf8");
    assert.match(toneTokensCss, /--tone-bg:\s*#fafaf9;/);
    assert.match(toneTokensCss, /\.tone-glass-bar\b/);
    assert.match(toneTokensCss, /\.tone-glass-floating\b/);
    assert.match(toneTokensCss, /\.tone-glass-pill-active\b/);
    assert.match(toneTokensCss, /--tone-ease-exit:/);
    assert.match(toneTokensCss, /--tone-ease-exit-spatial:/);
    assert.match(toneTokensCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

    const themeOverrideCss = fs.readFileSync(
      path.join(SRC_DIR, "styles/tone-theme-override.css"),
      "utf8",
    );
    assert.match(themeOverrideCss, /--tone-bg:\s*#ffffff;/);
    assert.match(themeOverrideCss, /--tone-accent:\s*#006fca;/);
    assert.match(themeOverrideCss, /--tone-accent:\s*#0068c0;/);
  });

  it("enforces zero undefined var(--tone-*) CSS custom property references across src/**/*.{ts,tsx,css}", () => {
    const definedVars = new Set<string>();
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(/(--tone-[a-zA-Z0-9_-]+)\s*:/g)) {
        definedVars.add(match[1]);
      }
      for (const match of content.matchAll(/setProperty\(\s*["'](--tone-[a-zA-Z0-9_-]+)["']/g)) {
        definedVars.add(match[1]);
      }
    }

    assert.ok(
      definedVars.size > 100,
      `Expected >100 defined --tone-* tokens, got ${definedVars.size}`,
    );

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(WEB_ROOT, file);
      for (const match of content.matchAll(/var\(\s*(--tone-[a-zA-Z0-9_-]+)\s*([,)])/g)) {
        const token = match[1];
        const hasFallback = match[2] === ",";
        if (!hasFallback && !definedVars.has(token)) {
          const line = findLineNumber(content, match.index ?? 0);
          violations.push(`${rel}:${line} (${token})`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Undefined var(--tone-*) CSS variable references found (verify token name in styles/tone-tokens.css):\n${violations.join("\n")}`,
    );
  });
});
