import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

const APP_MAX_LOC = 750;
const COMPONENT_TSX_MAX_LOC = 1250;
const DECOMPOSED_ENTRY_MAX_LOC = 1100;
const WAVE3_DECOMPOSED_MAX_LOC = 800;
const LIB_TSX_MAX_LOC = 1820;
const SHELL_TSX_MAX_LOC = 1000;

const WAVE3_DECOMPOSED_COMPONENTS = [
  "components/dev-studio/PluginCenterTab.tsx",
  "components/dev-studio/PluginCenterDialogs.tsx",
  "components/ApprovalsView.tsx",
  "components/approvals/ApprovalsFilterBar.tsx",
  "components/approvals/ApprovalsQueueColumn.tsx",
  "components/approvals/ApprovalsDialogsAndBar.tsx",
  "components/AccountSecurityView.tsx",
  "components/account/AccountSecurityDialogs.tsx",
  "components/account/AccountSessionsAndDevicesSection.tsx",
  "components/DevStudioView.tsx",
  "components/dev-studio/DevStudioAppsSection.tsx",
  "components/dev-studio/DevStudioAppDialogs.tsx",
  "components/tables/TablesDiffSheet.tsx",
  "components/tables/TablesDiffRecordCard.tsx",
  "components/tables/TablesRevisionsTab.tsx",
] as const;

const DECOMPOSED_ENTRY_VIEWS = [
  "components/SpacesView.tsx",
  "components/SettingsIntelligenceGateway.tsx",
  "components/tables/TablesGrid.tsx",
  "components/spaces/SpacesTree.tsx",
  "components/MeetingsView.tsx",
  "components/DashboardView.tsx",
  "components/SettingsChannelsTab.tsx",
  "components/SystemVersionTab.tsx",
  "components/SettingsOpsTab.tsx",
  "components/dev-studio/SkillsMcpTab.tsx",
  "components/SetupView.tsx",
  "components/CollabDrawer.tsx",
] as const;

function collectFiles(dir: string, extensions: readonly string[]): string[] {
  if (!fs.existsSync(dir)) return [];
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

function countLines(filePath: string): number {
  const content = fs.readFileSync(filePath, "utf8");
  return content.endsWith("\n") ? content.split("\n").length - 1 : content.split("\n").length;
}

function stripCommentsPreserveLines(source: string): string {
  // Replace block comments with equivalent newlines and strip line comments
  // while leaving string/template literals intact for hex scanning.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (_match, prefix: string) => prefix);
}

function findLineNumber(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

describe("Web component size budget & Tone UI ratchet (Issue #67)", () => {
  it(`enforces App.tsx stays <= ${APP_MAX_LOC} LOC`, () => {
    const appPath = path.join(SRC_DIR, "App.tsx");
    const loc = countLines(appPath);
    assert.ok(
      loc <= APP_MAX_LOC,
      `web/src/App.tsx exceeded size budget: ${loc} LOC > ${APP_MAX_LOC} LOC`,
    );
  });

  it(`enforces zero .tsx files under web/src/components/ exceed ${COMPONENT_TSX_MAX_LOC} LOC`, () => {
    const tsxFiles = collectFiles(path.join(SRC_DIR, "components"), [".tsx"]);
    assert.ok(tsxFiles.length > 0, "Expected .tsx files under web/src/components/");

    const offenders: string[] = [];
    for (const file of tsxFiles) {
      const loc = countLines(file);
      if (loc > COMPONENT_TSX_MAX_LOC) {
        offenders.push(
          `${path.relative(WEB_ROOT, file)}: ${loc} LOC (max ${COMPONENT_TSX_MAX_LOC})`,
        );
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Monolithic component files exceeded ${COMPONENT_TSX_MAX_LOC} LOC ceiling:\n${offenders.join("\n")}`,
    );
  });

  it(`enforces all ${DECOMPOSED_ENTRY_VIEWS.length} decomposed monolith entry views stay <= ${DECOMPOSED_ENTRY_MAX_LOC} LOC`, () => {
    const offenders: string[] = [];
    for (const rel of DECOMPOSED_ENTRY_VIEWS) {
      const fullPath = path.join(SRC_DIR, rel);
      assert.equal(fs.existsSync(fullPath), true, `Missing required entry view src/${rel}`);
      const loc = countLines(fullPath);
      if (loc > DECOMPOSED_ENTRY_MAX_LOC) {
        offenders.push(`src/${rel}: ${loc} LOC (max ${DECOMPOSED_ENTRY_MAX_LOC})`);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Decomposed entry views regressed above ${DECOMPOSED_ENTRY_MAX_LOC} LOC:\n${offenders.join("\n")}`,
    );
  });

  it(`enforces all 5 Wave-3 decomposed monoliths and their extracted sub-components stay <= ${WAVE3_DECOMPOSED_MAX_LOC} LOC`, () => {
    const offenders: string[] = [];
    for (const rel of WAVE3_DECOMPOSED_COMPONENTS) {
      const fullPath = path.join(SRC_DIR, rel);
      assert.equal(fs.existsSync(fullPath), true, `Missing Wave-3 decomposed file src/${rel}`);
      const loc = countLines(fullPath);
      if (loc > WAVE3_DECOMPOSED_MAX_LOC) {
        offenders.push(`src/${rel}: ${loc} LOC (max ${WAVE3_DECOMPOSED_MAX_LOC})`);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Wave-3 decomposed components regressed above ${WAVE3_DECOMPOSED_MAX_LOC} LOC:\n${offenders.join("\n")}`,
    );
  });

  it(`enforces zero .tsx files under web/src/lib/ exceed ${LIB_TSX_MAX_LOC} LOC`, () => {
    const tsxFiles = collectFiles(path.join(SRC_DIR, "lib"), [".tsx"]);
    assert.ok(tsxFiles.length > 0, "Expected .tsx files under web/src/lib/");

    const offenders: string[] = [];
    for (const file of tsxFiles) {
      const loc = countLines(file);
      if (loc > LIB_TSX_MAX_LOC) {
        offenders.push(`${path.relative(WEB_ROOT, file)}: ${loc} LOC (max ${LIB_TSX_MAX_LOC})`);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `web/src/lib/**/*.tsx exceeded ${LIB_TSX_MAX_LOC} LOC ceiling:\n${offenders.join("\n")}`,
    );
  });

  it(`enforces zero .tsx files under web/src/shell/ exceed ${SHELL_TSX_MAX_LOC} LOC`, () => {
    const tsxFiles = collectFiles(path.join(SRC_DIR, "shell"), [".tsx"]);
    assert.ok(tsxFiles.length > 0, "Expected .tsx files under web/src/shell/");

    const offenders: string[] = [];
    for (const file of tsxFiles) {
      const loc = countLines(file);
      if (loc > SHELL_TSX_MAX_LOC) {
        offenders.push(`${path.relative(WEB_ROOT, file)}: ${loc} LOC (max ${SHELL_TSX_MAX_LOC})`);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `web/src/shell/**/*.tsx exceeded ${SHELL_TSX_MAX_LOC} LOC ceiling:\n${offenders.join("\n")}`,
    );
  });

  it("enforces ZERO #hex color literals and ZERO catch-all transition utilities across App.tsx, components/, hooks/, lib/, and shell/", () => {
    const targetFiles = [
      path.join(SRC_DIR, "App.tsx"),
      ...collectFiles(path.join(SRC_DIR, "components"), [".ts", ".tsx"]),
      ...collectFiles(path.join(SRC_DIR, "hooks"), [".ts", ".tsx"]),
      ...collectFiles(path.join(SRC_DIR, "lib"), [".ts", ".tsx"]),
      ...collectFiles(path.join(SRC_DIR, "shell"), [".ts", ".tsx"]),
    ];

    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
    const transitionAllWord = ["transition", "all"].join("-");
    const transitionAllPattern = new RegExp(`\\b${transitionAllWord}\\b`, "g");

    const hexViolations: string[] = [];
    const transitionViolations: string[] = [];

    for (const file of targetFiles) {
      const raw = fs.readFileSync(file, "utf8");
      const rel = path.relative(WEB_ROOT, file);

      for (const match of raw.matchAll(transitionAllPattern)) {
        const line = findLineNumber(raw, match.index ?? 0);
        transitionViolations.push(`${rel}:${line}`);
      }

      const codeOnly = stripCommentsPreserveLines(raw);
      for (const match of codeOnly.matchAll(hexPattern)) {
        const line = findLineNumber(codeOnly, match.index ?? 0);
        hexViolations.push(`${rel}:${line} (${match[0]})`);
      }
    }

    assert.deepEqual(
      hexViolations,
      [],
      `Forbidden #hex color literals found (use Tone semantic CSS tokens):\n${hexViolations.join("\n")}`,
    );
    assert.deepEqual(
      transitionViolations,
      [],
      `Forbidden ${transitionAllWord} utilities found:\n${transitionViolations.join("\n")}`,
    );
  });
});
