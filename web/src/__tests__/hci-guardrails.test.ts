import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { ApiError, extractErrorMessage } from "../lib/http.ts";
import {
  classifyHumanError,
  deriveSafeSlug,
  formatHumanError,
  isConflictError,
  parseHumaValidationIssue,
} from "../lib/human-error.ts";
import { en } from "../lib/locales/en.ts";
import { zhCN, type TranslationKey } from "../lib/locales/zh-CN.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

function makeTranslator(dict: Record<string, string>) {
  return (key: TranslationKey, vars?: Record<string, string | number>): string => {
    const template = dict[key] ?? key;
    if (!vars) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
      const val = vars[name];
      return val === undefined ? "" : String(val);
    });
  };
}

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      out.push(...collectTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Checks whether a single JSX/TSX expression line contains a machine-telemetry dot skewer
 * (2 or more `·` separators on the same UI line, excluding L2/comment lines).
 */
function hasMultiDotSkewer(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return false;
  const matches = line.match(/\s·\s/g);
  return (matches?.length ?? 0) >= 2;
}

describe("Human-Error Boundary (lib/human-error.ts)", () => {
  const tZh = makeTranslator(zhCN);
  const tEn = makeTranslator(en);

  it("translates Huma 422 field validation issues into human guidance without leaking raw schema text", () => {
    const errMin = new ApiError(422, "expected length >= 3", "expected length >= 3", undefined, {
      errors: [{ location: "body.space_slug", message: "expected length >= 3" }],
    });
    const parsed = parseHumaValidationIssue(errMin);
    assert.equal(parsed?.fieldKey, "humanError.field.slug");
    assert.equal(parsed?.limit, 3);

    const zhOut = formatHumanError(errMin, tZh);
    const enOut = formatHumanError(errMin, tEn);
    assert.match(zhOut.message, /标识/);
    assert.match(zhOut.message, /3/);
    assert.equal(/body\.space_slug|HTTP 422/.test(zhOut.message), false);
    assert.match(enOut.message, /Identifier/);
    assert.match(enOut.message, /3/);
    assert.ok(zhOut.technicalDetail?.includes("HTTP 422"));

    const errReq = new ApiError(422, "expected required property name", undefined, undefined, {
      errors: [{ location: "body.name", message: "expected required property name" }],
    });
    assert.match(formatHumanError(errReq, tZh).message, /名称/);
    assert.match(formatHumanError(errReq, tEn).message, /Name is required/);

    // End-to-end Huma 422 RFC 9457 JSON -> extractErrorMessage -> ApiError.validationErrors -> formatHumanError
    const rawHuma422 = JSON.stringify({
      title: "Unprocessable Entity",
      status: 422,
      detail: "validation failed",
      errors: [
        { location: "body.cron_expr", message: "expected pattern match", value: "bad-cron" },
      ],
    });
    const extracted = extractErrorMessage(422, rawHuma422);
    assert.equal(extracted.validationErrors?.length, 1);
    assert.equal(extracted.validationErrors?.[0]?.location, "body.cron_expr");
    assert.equal(extracted.validationErrors?.[0]?.value, "bad-cron");
    const apiErr422 = new ApiError(
      422,
      extracted.message,
      extracted.detail,
      extracted.code,
      extracted.params,
      extracted.validationErrors,
    );
    assert.match(formatHumanError(apiErr422, tZh).message, /定时规则/);
    assert.match(formatHumanError(apiErr422, tEn).message, /Schedule/);
    assert.ok(formatHumanError(apiErr422, tZh).technicalDetail?.includes("body.cron_expr"));
  });

  it("maps stable Go httpx MapErrCode values (RFC 9457 code field) to precise human copy", () => {
    const rawProblem = JSON.stringify({
      title: "Conflict",
      status: 409,
      detail: "tables: record version mismatch",
      code: "VERSION_CONFLICT",
    });
    const extracted = extractErrorMessage(409, rawProblem);
    assert.equal(extracted.code, "VERSION_CONFLICT");

    const versionErr = new ApiError(409, extracted.message, extracted.detail, extracted.code);
    assert.equal(classifyHumanError(versionErr).summaryKey, "humanError.code.versionConflict");
    assert.match(formatHumanError(versionErr, tZh).message, /已被他人更新/);
    assert.match(formatHumanError(versionErr, tEn).message, /updated by someone else/i);

    const codeCases: Array<{
      status: number;
      code: string;
      expectedKey: TranslationKey;
      retryable: boolean;
    }> = [
      {
        status: 401,
        code: "AUTH_INVALID_CREDENTIALS",
        expectedKey: "humanError.code.invalidCredentials",
        retryable: false,
      },
      {
        status: 403,
        code: "AUTH_CSRF_MISMATCH",
        expectedKey: "humanError.code.csrfMismatch",
        retryable: true,
      },
      {
        status: 422,
        code: "PII_BLOCKED",
        expectedKey: "humanError.code.piiBlocked",
        retryable: false,
      },
      {
        status: 507,
        code: "STORAGE_FULL",
        expectedKey: "humanError.code.storageFull",
        retryable: false,
      },
      {
        status: 400,
        code: "FORMULA_INVALID",
        expectedKey: "humanError.code.formulaInvalid",
        retryable: false,
      },
      {
        status: 503,
        code: "DATABASE_REQUIRED",
        expectedKey: "humanError.code.databaseRequired",
        retryable: false,
      },
    ];

    for (const c of codeCases) {
      const err = new ApiError(c.status, "raw backend detail", "raw backend detail", c.code);
      const desc = classifyHumanError(err);
      assert.equal(desc.summaryKey, c.expectedKey);
      assert.equal(desc.retryable, c.retryable);
      assert.equal(/raw backend detail/.test(formatHumanError(err, tZh).message), false);
      assert.ok(formatHumanError(err, tZh).technicalDetail?.includes(c.code));
    }
  });

  it("maps HTTP 401/403/404/409/413/429/5xx, timeout, offline, and abort errors cleanly", () => {
    const cases: Array<{ err: unknown; expectedKey: TranslationKey; retryable: boolean }> = [
      {
        err: new ApiError(401, "Unauthorized"),
        expectedKey: "humanError.unauthorized",
        retryable: false,
      },
      {
        err: new ApiError(403, "Forbidden"),
        expectedKey: "humanError.forbidden",
        retryable: false,
      },
      { err: new ApiError(404, "Not Found"), expectedKey: "humanError.notFound", retryable: false },
      {
        err: new ApiError(409, "duplicate key"),
        expectedKey: "humanError.conflict",
        retryable: false,
      },
      {
        err: new ApiError(413, "Payload Too Large"),
        expectedKey: "humanError.payloadTooLarge",
        retryable: false,
      },
      {
        err: new ApiError(429, "Too Many Requests"),
        expectedKey: "humanError.rateLimited",
        retryable: true,
      },
      {
        err: new ApiError(502, "Bad Gateway"),
        expectedKey: "humanError.serverBusy",
        retryable: true,
      },
      {
        err: new ApiError(504, "Gateway Timeout"),
        expectedKey: "humanError.timeout",
        retryable: true,
      },
      { err: new TypeError("Failed to fetch"), expectedKey: "humanError.offline", retryable: true },
      {
        err: new DOMException("Aborted", "AbortError"),
        expectedKey: "humanError.cancelled",
        retryable: false,
      },
    ];

    for (const c of cases) {
      const desc = classifyHumanError(c.err);
      assert.equal(desc.summaryKey, c.expectedKey);
      assert.equal(desc.retryable, c.retryable);
      const zhRes = formatHumanError(c.err, tZh);
      assert.equal(/HTTP\s*\d{3}|Failed to fetch|Bad Gateway/i.test(zhRes.message), false);
      const enRes = formatHumanError(c.err, tEn);
      assert.equal(/HTTP\s*\d{3}|Failed to fetch|Bad Gateway/i.test(enRes.message), false);
    }

    assert.equal(isConflictError(new ApiError(409, "conflict")), true);
    assert.equal(isConflictError(new ApiError(400, "bad")), false);
  });

  it("derives valid ASCII slugs for ASCII, pure CJK/non-ASCII names, and 409 retry attempts", () => {
    assert.equal(deriveSafeSlug("Finance Dept", "space"), "finance-dept");
    const cjkSlug = deriveSafeSlug("财务部", "space");
    assert.match(cjkSlug, /^space-[a-z0-9]{4,8}$/);
    const retrySlug = deriveSafeSlug("财务部", "space", 1);
    assert.equal(retrySlug, `${cjkSlug}-2`);
    assert.notEqual(cjkSlug, deriveSafeSlug("研发中心", "space"));
    assert.match(deriveSafeSlug("123", "agent"), /^agent-/);
  });

  it("protects lazy i18n chunks: human-error.ts stays light and never value-imports locale dicts", () => {
    const src = fs.readFileSync(path.join(SRC_DIR, "lib/human-error.ts"), "utf8");
    assert.ok(src.length < 16_000, "human-error.ts must remain lightweight");
    assert.equal(
      /import\s+(?!type\b)[^;]*locales\//.test(src),
      false,
      "human-error.ts must only use `import type` for locale dictionaries to preserve lazy chunking",
    );
  });
});

describe("HCI Progressive Disclosure & Zero-Jargon Static Guardrails", () => {
  const L0_NAMESPACES = [
    "errorBoundary.",
    "nav.",
    "space.dialog.",
    "setup.mode.",
    "login.",
    "capture.",
    "dashboard.",
    "collab.",
    "vault.collab",
    "hub.model.",
    "hub.compact.",
    "desktop.harness.",
    "desktop.companion.",
  ];

  const L2_ALLOWLIST = [".l2.", ".advanced.", ".dev.", ".ops."];

  const FORBIDDEN_L0_JARGON = [
    { name: "OPC", pattern: /\bOPC\b/ },
    { name: "PWA", pattern: /\bPWA\b/ },
    { name: "getUserMedia", pattern: /\bgetUserMedia\b/ },
    { name: "tsnet", pattern: /\btsnet\b/i },
    { name: "PG17", pattern: /\bPG17\b/ },
    { name: "Refinery", pattern: /\bRefinery\b/ },
    { name: "Kreuzberg", pattern: /\bKreuzberg\b/i },
    { name: "Harness", pattern: /\bHarness(?:es)?\b/i },
    { name: "HTTP status code", pattern: /\bHTTP\s*[45]\d{2}\b/ },
    { name: "死信队列", pattern: /死信队列/ },
    { name: "优雅降级", pattern: /优雅降级/ },
    { name: "安全上下文", pattern: /安全上下文/ },
    { name: "反链/反向链接", pattern: /反链|反向链接/ },
    { name: "视图渲染", pattern: /视图渲染/ },
  ];

  it("enforces zero forbidden L0 technical jargon in S0/S1 i18n namespaces (zh-CN & en)", () => {
    const violations: string[] = [];

    for (const [localeName, dict] of [
      ["zh-CN", zhCN],
      ["en", en],
    ] as const) {
      for (const [key, val] of Object.entries(dict)) {
        if (!L0_NAMESPACES.some((prefix) => key.startsWith(prefix))) continue;
        if (L2_ALLOWLIST.some((allow) => key.includes(allow))) continue;
        for (const rule of FORBIDDEN_L0_JARGON) {
          if (rule.pattern.test(val)) {
            violations.push(`${localeName}[${key}] matched ${rule.name}: ${val}`);
          }
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Forbidden L0 jargon found in ordinary-user i18n namespaces:\n${violations.join("\n")}`,
    );
  });

  it("verifies Wave 1 cleaned entry & high-frequency views have zero raw err.message passthroughs and L0 regressions", () => {
    const cleanedFiles = [
      "App.tsx",
      "components/ErrorBoundary.tsx",
      "shell/CreateSpaceDialog.tsx",
      "components/HubView.tsx",
      "components/spaces/SpacesFilePreview.tsx",
    ];
    const rawErrPattern = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/g;
    const leaks: string[] = [];
    for (const rel of cleanedFiles) {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      const matches = src.match(rawErrPattern);
      if (matches && matches.length > 0) {
        leaks.push(`${rel}: ${matches.length} raw err.message passthrough(s)`);
      }
    }
    assert.deepEqual(
      leaks,
      [],
      `Wave 1 cleaned views leaked raw err.message:\n${leaks.join("\n")}`,
    );

    const healthStrip = fs.readFileSync(
      path.join(SRC_DIR, "components/dashboard/GovernanceHealthStrip.tsx"),
      "utf8",
    );
    assert.equal(/\bPG17\b|死信队列|Dead-Letter|\bSLA\b/.test(healthStrip), false);

    const briefCard = fs.readFileSync(
      path.join(SRC_DIR, "components/dashboard/DashboardBriefCard.tsx"),
      "utf8",
    );
    assert.equal(/bg-\[var\(--tone-danger-soft\)\]/.test(briefCard), false);

    const appSrc = fs.readFileSync(path.join(SRC_DIR, "App.tsx"), "utf8");
    assert.equal(
      appSrc.includes('t("common.apiDocs")'),
      false,
      "Profile menu must not expose API Docs",
    );
    assert.equal(
      appSrc.includes("v{appVersionDisplay}</span>\n                  {showL0UpdateDot"),
      false,
      "Sidebar footer version must not duplicate the L0 update dot",
    );

    const i18nSrc = fs.readFileSync(path.join(SRC_DIR, "lib/i18n.tsx"), "utf8");
    assert.equal(/视图渲染/.test(i18nSrc), false);
  });

  it("enforces ratchet ceiling on remaining raw err.message passthroughs across web/src/**/*.tsx", () => {
    const rawErrPattern = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/g;
    let total = 0;
    for (const file of collectTsxFiles(SRC_DIR)) {
      const src = fs.readFileSync(file, "utf8");
      total += src.match(rawErrPattern)?.length ?? 0;
    }
    // Wave 2 tightened baseline ceiling: 6 (down from 272 in Wave 1; remaining 6 are in
    // DashboardView.tsx, dashboard/AuditDrilldownSheet.tsx, and lib/markdown-artifact.tsx).
    assert.ok(
      total <= 6,
      `Raw err.message passthrough ratchet exceeded: found ${total}, max allowed is 6. Use formatHumanError() from @/lib/human-error.`,
    );
  });

  it("does not false-positive on legitimate single-dot labels (SourceBboxViewer) or common English substrings", () => {
    const bboxSrc = fs.readFileSync(path.join(SRC_DIR, "components/SourceBboxViewer.tsx"), "utf8");
    const bboxLines = bboxSrc.split("\n");
    const flaggedBboxLines = bboxLines.filter((line) => hasMultiDotSkewer(line));
    assert.deepEqual(
      flaggedBboxLines,
      [],
      "SourceBboxViewer legitimate single-dot label must not trigger multi-dot skewer rule",
    );

    // Ensure strict word boundaries do not misfire on ordinary English words
    for (const safeSample of ["items", "forms", "stock", "options", "copy", "refinement"]) {
      for (const rule of FORBIDDEN_L0_JARGON) {
        assert.equal(
          rule.pattern.test(safeSample),
          false,
          `Rule ${rule.name} false-positived on "${safeSample}"`,
        );
      }
    }
  });
});
