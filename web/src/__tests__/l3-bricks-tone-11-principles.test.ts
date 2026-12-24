import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

const OWNED_BRICK_ROOTS = [
  "components/SpacesView.tsx",
  "components/TablesView.tsx",
  "components/CalendarView.tsx",
  "components/WorkflowsView.tsx",
  "components/ProjectsView.tsx",
  "components/MeetingsView.tsx",
  "components/DashboardView.tsx",
  "components/DevStudioView.tsx",
  "components/DevStudioL2L3Drawer.tsx",
  "components/spaces",
  "components/kb",
  "components/tables",
  "components/calendar",
  "components/workflows",
  "components/projects",
  "components/meetings",
  "components/dashboard",
  "components/dev-studio",
  "components/ontology",
] as const;

function collectBrickFiles(exts: readonly string[] = [".tsx", ".ts"]): string[] {
  const out: string[] = [];
  function walk(absPath: string) {
    if (!fs.existsSync(absPath)) return;
    const st = fs.statSync(absPath);
    if (st.isFile()) {
      if (exts.some((ext) => absPath.endsWith(ext))) out.push(absPath);
      return;
    }
    for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
      walk(path.join(absPath, entry.name));
    }
  }
  for (const rel of OWNED_BRICK_ROOTS) {
    walk(path.join(SRC_DIR, rel));
  }
  return out.sort();
}

function readOpeningTag(
  src: string,
  start: number,
): { attrs: string; end: number; selfClosing: boolean } | null {
  let i = start;
  let brace = 0;
  let inStr: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    if (inStr) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === inStr) inStr = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      i++;
      continue;
    }
    if (ch === "{") {
      brace++;
      i++;
      continue;
    }
    if (ch === "}") {
      brace = Math.max(0, brace - 1);
      i++;
      continue;
    }
    if (brace === 0 && ch === ">") {
      return { attrs: src.slice(start, i), end: i + 1, selfClosing: src[i - 1] === "/" };
    }
    i++;
  }
  return null;
}

describe("Web OS L3 Business Bricks — Tone UI v1.3 11-Principle Ratchet", () => {
  const brickTsxFiles = collectBrickFiles([".tsx"]);

  it("P0-04: enforces opaque paper surfaces (zero backdrop-blur / tone-glass-floating) across all L3 brick views", () => {
    const offenders: string[] = [];
    for (const file of brickTsxFiles) {
      const rel = path.relative(WEB_ROOT, file);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (/tone-glass-floating|backdrop-blur/.test(line)) {
          offenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(
      offenders,
      [],
      `Opaque surface violation (P0-04) in L3 bricks:\n${offenders.join("\n")}`,
    );
  });

  it("P0-06: guarantees every icon-only button across all L3 bricks carries an accessible aria-label", () => {
    const offenders: string[] = [];
    for (const file of brickTsxFiles) {
      const rel = path.relative(WEB_ROOT, file);
      const src = fs.readFileSync(file, "utf8");
      const tagRe = /<(ToneButton|Button|button)\b/g;
      let m: RegExpExecArray | null;
      while ((m = tagRe.exec(src)) !== null) {
        const tag = m[1]!;
        const open = readOpeningTag(src, m.index + tag.length + 1);
        if (!open || open.selfClosing) continue;
        const closeTag = `</${tag}>`;
        const closeIdx = src.indexOf(closeTag, open.end);
        if (closeIdx === -1 || closeIdx - open.end > 1500) continue;
        const body = src.slice(open.end, closeIdx);
        const hasAria = /aria-label|aria-labelledby/.test(open.attrs);
        const hasSrOnly = /sr-only/.test(body);
        const stripped = body
          .replace(/<[A-Z]\w+[\s\S]*?\/>/g, "")
          .replace(/<svg[\s\S]*?<\/svg>/g, "")
          .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
          .trim();
        const hasIcon = /<[A-Z]\w+[^>]*\/>|<svg/.test(body);
        const isIconOnly =
          /size=["']icon/.test(open.attrs) ||
          (hasIcon && (stripped === "" || /^\{[^}]*<[A-Z]\w+[^>]*\/>[^}]*\}$/.test(stripped)));
        if (isIconOnly && !hasAria && !hasSrOnly) {
          const ln = src.slice(0, m.index).split("\n").length;
          offenders.push(`${rel}:${ln} <${tag}> missing aria-label`);
        }
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Icon-only buttons missing aria-label (P0-06):\n${offenders.join("\n")}`,
    );
  });

  it("P1-11: enforces CJK IME composition guards on all <form> tags and Enter keydown handlers in L3 bricks", () => {
    const offenders: string[] = [];
    for (const file of brickTsxFiles) {
      const rel = path.relative(WEB_ROOT, file);
      const src = fs.readFileSync(file, "utf8");
      const lines = src.split("\n");

      // Check every <form> element guards IME Enter
      const formRe = /<form\b/g;
      let fm: RegExpExecArray | null;
      while ((fm = formRe.exec(src)) !== null) {
        const open = readOpeningTag(src, fm.index + 5);
        if (!open) continue;
        if (!/isImeComposing|isComposing|229/.test(open.attrs)) {
          const ln = src.slice(0, fm.index).split("\n").length;
          offenders.push(`${rel}:${ln} <form> missing CJK IME Enter guard`);
        }
      }

      // Check every key === "Enter" check has an IME guard in its enclosing handler
      lines.forEach((line, idx) => {
        if (/key\s*===\s*["']Enter["']/.test(line)) {
          const window = lines
            .slice(Math.max(0, idx - 20), Math.min(lines.length, idx + 4))
            .join("\n");
          const hasIsComp = /isComposing|isImeComposing|shouldIgnoreEnterForIME|guardImeEnter/.test(
            window,
          );
          const has229 = /229|isImeComposing|shouldIgnoreEnterForIME|guardImeEnter/.test(window);
          if (!hasIsComp || !has229) {
            offenders.push(
              `${rel}:${idx + 1} Enter handler missing isComposing || keyCode === 229`,
            );
          }
        }
      });
    }
    assert.deepEqual(
      offenders,
      [],
      `Missing CJK IME Enter guard (P1-11):\n${offenders.join("\n")}`,
    );
  });

  it("P1-11: eliminates opacity-* haze on readable text/controls and ensures >= 44px mobile touch targets & .tone-focus on raw buttons", () => {
    const opacityOffenders: string[] = [];
    const touchOffenders: string[] = [];
    const focusOffenders: string[] = [];

    for (const file of brickTsxFiles) {
      const rel = path.relative(WEB_ROOT, file);
      const src = fs.readFileSync(file, "utf8");
      const lines = src.split("\n");

      lines.forEach((line, idx) => {
        if (
          /(?<!disabled:|group-hover:|hover:|focus:|peer-)\bopacity-(?:[1-8]0|25|35|45|55|65|75|85)\b/.test(
            line,
          ) &&
          !/isDragging/.test(line)
        ) {
          opacityOffenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
        if (
          /min-h-\[3[0-9]px\]|min-h-\[4[0-3]px\]/.test(line) &&
          /ToneButton|<button/.test(lines.slice(Math.max(0, idx - 4), idx + 2).join(" "))
        ) {
          touchOffenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });

      const rawBtnRe = /<button\b/g;
      let bm: RegExpExecArray | null;
      while ((bm = rawBtnRe.exec(src)) !== null) {
        const open = readOpeningTag(src, bm.index + 7);
        if (!open) continue;
        if (!/tone-focus|focus-visible:|focus:ring|focus:outline/.test(open.attrs)) {
          const ln = src.slice(0, bm.index).split("\n").length;
          focusOffenders.push(`${rel}:${ln} raw <button> missing .tone-focus`);
        }
      }
    }

    assert.deepEqual(
      opacityOffenders,
      [],
      `Opacity haze violation (P1-11):\n${opacityOffenders.join("\n")}`,
    );
    assert.deepEqual(
      touchOffenders,
      [],
      `Sub-44px mobile touch target (P1-11):\n${touchOffenders.join("\n")}`,
    );
    assert.deepEqual(
      focusOffenders,
      [],
      `Raw <button> missing .tone-focus (P1-11):\n${focusOffenders.join("\n")}`,
    );
  });

  it("P0-05 & P0-01: verifies single primary CTA discipline and unboxed workflow node icons", () => {
    const pluginCenter = fs.readFileSync(
      path.join(SRC_DIR, "components/dev-studio/PluginCenterTab.tsx"),
      "utf8",
    );
    assert.equal(
      /variant="primary"[^>]*onClick=\{\(\) => setInspectItem\(null\)\}/.test(pluginCenter),
      false,
      "PluginCenterTab inspect close button must not compete as a primary CTA",
    );

    const apiKeys = fs.readFileSync(
      path.join(SRC_DIR, "components/dev-studio/ApiKeysTab.tsx"),
      "utf8",
    );
    assert.match(apiKeys, /variant=\{tokens\.length > 0 \? "primary" : "secondary"\}/);

    const webhooks = fs.readFileSync(
      path.join(SRC_DIR, "components/dev-studio/WebhooksTab.tsx"),
      "utf8",
    );
    assert.match(webhooks, /variant=\{endpoints\.length > 0 \? "primary" : "secondary"\}/);

    const sqpkg = fs.readFileSync(path.join(SRC_DIR, "components/dev-studio/SqpkgTab.tsx"), "utf8");
    assert.match(sqpkg, /variant=\{inspectPreview \? "secondary" : "primary"\}/);

    const wfCanvas = fs.readFileSync(
      path.join(SRC_DIR, "components/workflows/WorkflowCanvasEditor.tsx"),
      "utf8",
    );
    assert.equal(
      /flex h-7 w-7 shrink-0 items-center justify-center rounded-\[var\(--tone-radius-md\)\] bg-\[var\(--tone-bg-subtle\)\]/.test(
        wfCanvas,
      ),
      false,
      "WorkflowCanvasEditor trigger/step titles should use clean unboxed icons (P0-01)",
    );
  });
});
