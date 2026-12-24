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
import {
  formatAuditAction,
  formatCronExpression,
  formatEntityKind,
  formatRelationType,
  formatRunStatus,
} from "../lib/human-format.ts";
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

const TECH_SKEWER_HINT =
  /(?:\b(?:ms|tok|tokens|HTTP|slug|sha256|goroutines|PG17|JWKS|PKCE|driver|transport|refinery|latency|status_code)\b|ms\b|\$\{[^}]*(?:latency|ms|tok|slug|status_code))/i;

/**
 * Checks whether a single JSX/TSX expression line contains a machine-telemetry dot skewer
 * (3+ segments / 2+ ` · ` separators on the same UI line with technical telemetry tokens,
 * excluding comments and explicit L2/Dev diagnostics).
 */
function hasMultiDotSkewer(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return false;
  if (trimmed.includes("l2-ignore") || trimmed.includes("ToneL2Disclosure")) return false;
  const matches = line.match(/\s·\s/g);
  return (matches?.length ?? 0) >= 2 && TECH_SKEWER_HINT.test(line);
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

describe("Human-Format Semantic Formatters (lib/human-format.ts)", () => {
  const tZh = makeTranslator(zhCN);
  const tEn = makeTranslator(en);

  it("translates run statuses, entity kinds, audit actions, and relation types cleanly in zh-CN & en", () => {
    assert.equal(formatRunStatus("succeeded", tZh), "已成功");
    assert.equal(formatRunStatus("waiting_approval", tZh), "待审批");
    assert.equal(formatRunStatus("waiting_approval", tEn), "Waiting for approval");
    assert.equal(formatRunStatus("unknown_raw_state", tZh), "状态未知");

    assert.equal(formatEntityKind("document", tZh), "文档");
    assert.equal(formatEntityKind("table", tEn), "Table");
    assert.equal(formatEntityKind("weird_kind", tZh), "内容");

    assert.equal(formatAuditAction("user.role.updated", tZh), "调整成员角色");
    assert.equal(formatAuditAction("auth.login.failed", tEn), "Sign-in attempt failed");
    assert.equal(formatAuditAction("space.custom_event", tZh), "资料库操作");
    assert.equal(formatAuditAction("unlisted.event", tEn), "Recorded activity");

    assert.equal(formatRelationType("derived_from", tZh), "源自");
    assert.equal(formatRelationType("references", tEn), "References");
    assert.equal(formatRelationType("custom_edge", tZh), "关联");
  });

  it("translates common 5-field cron expressions into human schedules and falls back safely", () => {
    assert.equal(formatCronExpression("* * * * *", tZh), "每分钟");
    assert.equal(formatCronExpression("*/15 * * * *", tZh), "每 15 分钟");
    assert.equal(formatCronExpression("0 */2 * * *", tEn), "Every 2 hours");
    assert.equal(formatCronExpression("0 * * * *", tZh), "每小时整点");
    assert.equal(formatCronExpression("30 * * * *", tEn), "Hourly at :30");
    assert.equal(formatCronExpression("0 9 * * *", tZh), "每天 09:00");
    assert.equal(formatCronExpression("0 9 * * 1-5", tZh), "工作日 09:00");
    assert.equal(formatCronExpression("0 9 * * MON-FRI", tEn), "Weekdays at 09:00");
    assert.equal(formatCronExpression("30 10 * * 0,6", tZh), "周末 10:30");
    assert.equal(formatCronExpression("15 14 * * 1", tZh), "每周一 14:15");
    assert.equal(formatCronExpression("0 8 1 * *", tEn), "Day 1 of each month at 08:00");
    assert.equal(formatCronExpression("0 9 1-15/3 * 1,3,5", tZh), "自定义定时规则");
    assert.equal(formatCronExpression("", tEn), "Custom schedule");
  });

  it("protects lazy i18n chunks: human-format.ts stays lightweight and never value-imports locale dicts", () => {
    const src = fs.readFileSync(path.join(SRC_DIR, "lib/human-format.ts"), "utf8");
    assert.ok(src.length < 12_000, "human-format.ts must remain lightweight");
    assert.equal(
      /import\s+(?!type\b)[^;]*locales\//.test(src),
      false,
      "human-format.ts must only use `import type` for locale dictionaries to preserve lazy chunking",
    );
  });
});

describe("HCI Progressive Disclosure & Zero-Jargon Static Guardrails", () => {
  // Explicit L2/Ops/Dev namespaces and subkeys allowed to retain technical diagnostics terminology.
  const L2_NAMESPACE_PREFIXES = ["ops.", "l2.", "devStudio."];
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

  it("enforces zero forbidden L0 technical jargon across ALL 30+ top-level i18n namespaces (zh-CN & en)", () => {
    const topLevelNamespaces = new Set(Object.keys(zhCN).map((k) => k.split(".")[0]));
    assert.ok(
      topLevelNamespaces.size >= 30,
      `Expected >= 30 top-level locale namespaces, got ${topLevelNamespaces.size}`,
    );

    const violations: string[] = [];

    for (const [localeName, dict] of [
      ["zh-CN", zhCN],
      ["en", en],
    ] as const) {
      for (const [key, val] of Object.entries(dict)) {
        if (L2_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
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
      `Forbidden L0 jargon found across ordinary-user i18n namespaces:\n${violations.join("\n")}`,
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

  it("enforces zero raw err.message passthroughs (ternary, logical-AND, and JSX) across web/src/**/*.tsx (ratchet locked at 0)", () => {
    const rawErrPattern =
      /\b\w+\s+instanceof\s+Error\s*(?:&&\s*\w+\.message\s*)?\?\s*\w+\.message|\b(?:err|error)\s+instanceof\s+Error\s*&&\s*(?:err|error)\.message|\{\s*(?:err|error)\s*(?:\?\.\s*message|\.\s*message|&&\s*(?:err|error)\.message)\s*\}/g;

    // Positive sample verification: all three raw leak patterns must be caught
    assert.ok(rawErrPattern.test("err instanceof Error ? err.message : ''"));
    rawErrPattern.lastIndex = 0;
    assert.ok(rawErrPattern.test("err instanceof Error && err.message ? err.message : 'fail'"));
    rawErrPattern.lastIndex = 0;
    assert.ok(rawErrPattern.test("<div>{error.message}</div>"));
    rawErrPattern.lastIndex = 0;
    assert.ok(rawErrPattern.test("<span>{error && error.message}</span>"));
    rawErrPattern.lastIndex = 0;

    const leaks: string[] = [];
    for (const file of collectTsxFiles(SRC_DIR)) {
      const src = fs.readFileSync(file, "utf8");
      const matches = src.match(rawErrPattern);
      if (matches && matches.length > 0) {
        leaks.push(`${path.relative(SRC_DIR, file)}: ${matches.length} (${matches[0]})`);
      }
    }
    assert.deepEqual(
      leaks,
      [],
      `Raw err.message passthrough ratchet is locked at 0. Use formatHumanError()/classifyHumanError() from @/lib/human-error:\n${leaks.join("\n")}`,
    );
  });

  it("enforces static guardrail against multi-segment machine-telemetry dot skewers in non-L2/non-DevStudio JSX", () => {
    const s0Violations: string[] = [];
    const settingsViolations: string[] = [];

    for (const file of collectTsxFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, file);
      if (rel.includes("dev-studio/") || rel.includes("DevStudio")) continue;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (!hasMultiDotSkewer(line)) return;
        const entry = `${rel}:${idx + 1}: ${line.trim().slice(0, 100)}`;
        if (rel.includes("Settings") || rel.includes("settings/")) {
          settingsViolations.push(entry);
        } else {
          s0Violations.push(entry);
        }
      });
    }

    assert.deepEqual(
      s0Violations,
      [],
      `Forbidden 3+ segment technical dot skewers found in ordinary-user views:\n${s0Violations.join("\n")}`,
    );
    assert.ok(
      settingsViolations.length <= 2,
      `Technical dot skewer ratchet exceeded in Settings views (${settingsViolations.length} > 2):\n${settingsViolations.join("\n")}`,
    );

    const bboxSrc = fs.readFileSync(path.join(SRC_DIR, "components/SourceBboxViewer.tsx"), "utf8");
    const bboxLines = bboxSrc.split("\n");
    const flaggedBboxLines = bboxLines.filter((line) => hasMultiDotSkewer(line));
    assert.deepEqual(
      flaggedBboxLines,
      [],
      "SourceBboxViewer legitimate single-dot label must not trigger multi-dot skewer rule",
    );

    // Positive sample verification: 3+ segment technical dot skewer MUST be caught
    assert.equal(
      hasMultiDotSkewer("const s = `${name} · ${latency}ms · HTTP ${code}`;"),
      true,
      "Multi-segment technical dot skewer sample should be flagged",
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
