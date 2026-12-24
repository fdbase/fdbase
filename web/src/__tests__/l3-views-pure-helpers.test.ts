import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createServer, type ViteDevServer } from "vite";

import {
  extractApprovalDiffEntries,
  formatApprovalKind,
  formatContextHumanValue,
  formatContextKeyLabel,
  formatSLACountdown,
  isBatchSelectable,
  isHighRiskTier,
  resolveApprovalRisk,
} from "../components/approvals/approval-utils.ts";
import {
  applyStreamEvent,
  classifyConversationSource,
  extractToolCallsFromMeta,
  formatCompactTimestamp,
  getSessionStatusTone,
  getStatusTranslationKey,
  isUpstreamErrorMessage,
  normalizeConversationMessage,
  normalizeMessageStatus,
  normalizeTaskMode,
  normalizeToolCallEntry,
  parseApprovalMeta,
} from "../components/hub/hub-utils.ts";
import {
  SELECT_TONE_PALETTE,
  coerceInputValue,
  compareRecordValues,
  extractFriendlySourceName,
  extractNumericValue,
  extractSelectChoices,
  formatCellValue,
  formatCurrencyAmount,
  formatDateValue,
  getFormulaExpr,
  getSelectToneStyle,
  isBareUuid,
  isDateField,
  isEmailField,
  isFormulaField,
  isMultiSelectField,
  isNumericFieldType,
  isRelationField,
  isSelectField,
  isSingleSelectField,
  isUrlField,
  localizeBilingualLabel,
  normalizeCellSource,
  normalizeFieldTypeForSubmit,
  normalizeMultiSelectValues,
  normalizePercentDisplayNumber,
  normalizeSelectChoices,
  normalizeSelectColor,
  rawEditValue,
  resolveFieldCurrencyCode,
  resolveSelectChoice,
  sanitizeExternalUrl,
} from "../components/tables/table-format.ts";
import {
  CONDITION_ON_FALSE_OPTIONS,
  CONDITION_OPERATORS,
  STEP_TYPE_META,
  buildUpstreamVariables,
  createDefaultStep,
  createEmptyDraft,
  workflowToDraft,
} from "../components/workflows/workflow-types.ts";
import type { EnrichedApprovalItem } from "../lib/api-gov-ops.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: "f-1",
    table_id: "t-1",
    field_key: "col",
    name: "Col",
    type: "text",
    ...overrides,
  };
}

function makeRecord(data: Record<string, unknown> = {}): TableRecord {
  return {
    id: "r-1",
    table_id: "t-1",
    auto_number: 1,
    data,
    data_version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

describe("TablesView pure helpers characterization (table-format.ts)", () => {
  it("enforces zero #hex in SELECT_TONE_PALETTE and resolves color aliases + deterministic fallbacks", () => {
    assert.equal(SELECT_TONE_PALETTE.length, 8);
    for (const tone of SELECT_TONE_PALETTE) {
      assert.equal(/#[0-9a-f]{3,8}/i.test(tone.bg), false);
      assert.equal(/#[0-9a-f]{3,8}/i.test(tone.border), false);
      assert.equal(/#[0-9a-f]{3,8}/i.test(tone.text), false);
      assert.equal(/#[0-9a-f]{3,8}/i.test(tone.dot), false);
    }
    assert.equal(normalizeSelectColor("emerald"), "green");
    assert.equal(normalizeSelectColor("DESTRUCTIVE"), "red");
    assert.equal(normalizeSelectColor("indigo"), "purple");
    assert.equal(normalizeSelectColor(undefined), "slate");
    const hashed1 = normalizeSelectColor(undefined, "Won");
    const hashed2 = normalizeSelectColor(undefined, "Won");
    assert.equal(hashed1, hashed2);
    assert.equal(getSelectToneStyle("sky").id, "blue");
  });

  it("localizes bilingual labels, classifies all field types, and extracts UUID-free source names", () => {
    assert.equal(localizeBilingualLabel("Draft / 草稿", "zh-CN"), "草稿");
    assert.equal(localizeBilingualLabel("Draft / 草稿", "en"), "Draft");
    assert.equal(localizeBilingualLabel("USD / CNY", "zh-CN"), "USD / CNY");
    assert.equal(localizeBilingualLabel("   ", "en"), "");

    assert.equal(isSingleSelectField("select"), true);
    assert.equal(isSingleSelectField("single_select"), true);
    assert.equal(isMultiSelectField("multi_select"), true);
    assert.equal(isSelectField("multi_select"), true);
    assert.equal(isRelationField("relation"), true);
    assert.equal(isRelationField("link"), true);
    assert.equal(isNumericFieldType("currency"), true);
    assert.equal(isNumericFieldType("percent"), true);
    assert.equal(isUrlField("url"), true);
    assert.equal(isEmailField("email"), true);
    assert.equal(isDateField("datetime"), true);
    assert.equal(normalizeFieldTypeForSubmit("select"), "single_select");
    assert.equal(normalizeFieldTypeForSubmit("relation"), "link");
    assert.equal(normalizeFieldTypeForSubmit("text"), "text");

    const formulaField = makeField({ type: "number", options: { expression: "a + b" } });
    assert.equal(isFormulaField(formulaField), true);
    assert.equal(getFormulaExpr(formulaField), "a + b");

    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    assert.equal(isBareUuid(uuid), true);
    assert.equal(isBareUuid("quote.pdf"), false);

    const normalizedSrc = normalizeCellSource({
      uri: "fdb://sales/vfs/file/q4%20quote.pdf",
      excerpt: "Unit price $12",
    });
    assert.equal(normalizedSrc?.source_uri, "fdb://sales/vfs/file/q4%20quote.pdf");
    assert.equal(normalizedSrc?.snippet, "Unit price $12");

    assert.equal(extractFriendlySourceName({ title: uuid }, "zh-CN"), "溯源文档");
    assert.equal(extractFriendlySourceName({ title: uuid }, "en"), "Source doc");
    assert.equal(extractFriendlySourceName({ rel_path: "/docs/contract.pdf" }), "contract.pdf");
    assert.equal(
      extractFriendlySourceName({ source_uri: "fdb://sales/vfs/file/folder/Q4%20Sheet.xlsx#p=1" }),
      "Q4 Sheet.xlsx",
    );
    assert.equal(extractFriendlySourceName({ sheet: "Pricing" }), "Pricing");
  });

  it("formats, edits, coerces, and sorts values across all table field types cleanly", () => {
    const statusField = makeField({
      field_key: "status",
      type: "single_select",
      options: {
        choices: [
          { value: "draft", label: "Draft / 草稿", color: "amber" },
          { value: "won", label: "Won / 成交", color: "green" },
        ],
      },
    });
    assert.deepEqual(extractSelectChoices(statusField), ["draft", "won"]);
    assert.equal(normalizeSelectChoices(statusField).length, 2);
    assert.equal(resolveSelectChoice(statusField, "草稿", "en")?.value, "draft");
    assert.equal(resolveSelectChoice(statusField, "draft", "zh-CN")?.displayLabel, "草稿");
    assert.deepEqual(normalizeMultiSelectValues("a, b，c"), ["a", "b", "c"]);
    assert.deepEqual(normalizeMultiSelectValues(["x", null, " y "]), ["x", "y"]);

    const rec = makeRecord({ currency: "EUR" });
    assert.equal(formatCellValue(makeField({ type: "checkbox" }), true, rec, "en"), "✓");
    assert.equal(formatCellValue(makeField({ type: "checkbox" }), false, rec, "en"), "—");
    assert.equal(formatCellValue(statusField, "won", rec, "zh-CN"), "成交");
    assert.equal(
      formatCellValue(
        makeField({ type: "multi_select", options: statusField.options }),
        ["draft", "won"],
        rec,
        "en",
      ),
      "Draft, Won",
    );
    assert.equal(formatDateValue("2026-04-15", false), "2026-04-15");
    assert.equal(formatDateValue("invalid-date", true), "invalid-date");
    assert.equal(formatDateValue("", false), "—");

    const currencyField = makeField({ type: "currency" });
    assert.equal(resolveFieldCurrencyCode(currencyField, rec), "EUR");
    assert.ok(formatCurrencyAmount(1200, "USD", "en-US").includes("1,200"));
    assert.equal(formatCurrencyAmount(10, "INVALID_CUR", "en-US"), "INVALID_CUR 10.00");
    assert.ok(
      formatCellValue(currencyField, { amount: 500, currency: "USD" }, rec, "en-US").includes(
        "500",
      ),
    );

    const pctField = makeField({ type: "percent" });
    assert.equal(normalizePercentDisplayNumber(0.245), 24.5);
    assert.equal(normalizePercentDisplayNumber("35%"), 35);
    assert.equal(formatCellValue(pctField, 0.245, rec, "en-US"), "24.5%");
    assert.equal(extractNumericValue({ amount: 88.5 }), 88.5);
    assert.equal(extractNumericValue("not-a-num"), null);

    const marginNumField = makeField({ field_key: "gross_margin", name: "毛利率", type: "number" });
    assert.equal(formatCellValue(marginNumField, 0.312, rec, "en-US"), "31.2%");

    const relField = makeField({ type: "link" });
    assert.equal(
      formatCellValue(
        relField,
        [{ display_title: "Acme Corp" }, "123e4567-e89b-12d3-a456-426614174000"],
        rec,
        "en-US",
      ),
      "Acme Corp, #123e45",
    );

    // rawEditValue + coerceInputValue round-trips
    assert.equal(rawEditValue(makeField({ type: "date" }), "2026-05-01T12:00:00Z"), "2026-05-01");
    assert.equal(rawEditValue(pctField, 0.25), "25");
    assert.equal(rawEditValue(currencyField, { amount: 99, currency: "USD" }), "99");

    assert.equal(coerceInputValue(pctField, "28%", 0.25), 0.28);
    assert.equal(coerceInputValue(pctField, "28%", 25), 28);
    assert.deepEqual(
      coerceInputValue(currencyField, "$1,250.5", { amount: 100, currency: "USD" }),
      {
        amount: 1250.5,
        currency: "USD",
      },
    );
    assert.equal(coerceInputValue(makeField({ type: "checkbox" }), "✓", false), true);
    assert.equal(coerceInputValue(statusField, "草稿", ""), "draft");
    assert.deepEqual(
      coerceInputValue(
        makeField({ type: "multi_select", options: statusField.options }),
        "草稿，won",
        [],
      ),
      ["draft", "won"],
    );

    // Sorting & URL sanitization
    assert.ok(compareRecordValues(10, 20, "asc") < 0);
    assert.ok(compareRecordValues(10, 20, "desc") > 0);
    assert.ok(compareRecordValues("", "a", "asc") > 0);
    assert.equal(sanitizeExternalUrl("example.com/docs"), "https://example.com/docs");
    assert.equal(sanitizeExternalUrl("https://fdbase.io"), "https://fdbase.io");
    assert.equal(sanitizeExternalUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeExternalUrl("   "), null);
  });
});

describe("HubView / Conversations pure helpers characterization (hub-utils.ts)", () => {
  it("classifies conversation sources, formats timestamps, detects upstream errors, and normalizes tool calls & messages", () => {
    assert.equal(classifyConversationSource({ id: "1", kind: "imported" } as never), "import");
    assert.equal(
      classifyConversationSource({ id: "2", source_driver: "feishu_larkws" } as never),
      "channel",
    );
    assert.equal(
      classifyConversationSource({ id: "3", source_driver: "web" } as never),
      "internal",
    );

    const nowIso = new Date().toISOString();
    assert.equal(formatCompactTimestamp(nowIso, "zh"), "刚刚");
    assert.equal(formatCompactTimestamp(nowIso, "en"), "just now");
    assert.equal(
      formatCompactTimestamp(new Date(Date.now() - 10 * 60_000).toISOString(), "en"),
      "10m ago",
    );
    assert.equal(
      formatCompactTimestamp(new Date(Date.now() - 3 * 3600_000).toISOString(), "zh"),
      "3 小时前",
    );
    assert.equal(formatCompactTimestamp("invalid", "en"), "");

    assert.equal(
      isUpstreamErrorMessage({
        id: "m1",
        role: "assistant",
        content: "gateway: upstream HTTP 502 bad gateway",
        status: "done",
        created_at: nowIso,
      }),
      true,
    );
    assert.equal(
      isUpstreamErrorMessage({
        id: "m2",
        role: "assistant",
        content: "gateway: upstream HTTP 502",
        status: "streaming",
        created_at: nowIso,
      }),
      false,
    );

    assert.equal(getSessionStatusTone("running"), "ai");
    assert.equal(getSessionStatusTone("waiting_approval"), "warning");
    assert.equal(getSessionStatusTone("failed"), "destructive");
    assert.equal(getSessionStatusTone("done"), "success");
    assert.equal(getSessionStatusTone("unknown"), "neutral");

    assert.equal(getStatusTranslationKey("waiting_approval"), "hub.status.waiting_approval");
    assert.equal(getStatusTranslationKey("nope"), null);
    assert.equal(normalizeTaskMode("deep_plan"), "deep_plan");
    assert.equal(normalizeTaskMode("other"), "execute");
    assert.equal(normalizeMessageStatus("failed", "aborted"), "aborted");
    assert.equal(normalizeMessageStatus("error", "boom"), "error");

    const tc = normalizeToolCallEntry(
      {
        id: "tc-9",
        name: "sql_query",
        args: '{"sql":"SELECT 1"}',
        status: "failed",
        summary: "denied",
      },
      0,
    );
    assert.equal(tc?.status, "error");
    assert.deepEqual(tc?.args, { sql: "SELECT 1" });
    assert.equal(tc?.error, "denied");
    assert.equal(normalizeToolCallEntry(null, 0), null);

    const extracted = extractToolCallsFromMeta(undefined, undefined, {
      calls: [{ tool_name: "kb_search", status: "done" }],
    });
    assert.equal(extracted?.[0]?.tool_name, "kb_search");

    const approval = parseApprovalMeta("approval", {
      approval_id: "apr-1",
      risk_level: "high",
      approval_status: "declined",
      title: "Delete table",
      scope: ["tables:write"],
    });
    assert.deepEqual(approval, {
      approvalId: "apr-1",
      title: "Delete table",
      riskLevel: "high",
      scope: ["tables:write"],
      status: "rejected",
    });

    const normalizedMsg = normalizeConversationMessage({
      id: "msg-1",
      sender_type: "contact",
      content_md: "Hello",
      status: "completed",
    } as never);
    assert.equal(normalizedMsg.role, "user");
    assert.equal(normalizedMsg.status, "done");
  });

  it("handles edge stream events: message deduplication, local user replacement, tool_update logs, approval status, and abort/error", () => {
    let msgs = applyStreamEvent([], "user_message", {
      id: "local-1",
      role: "user",
      content: "Run report",
      status: "done",
    });
    // Server echoes persisted user message -> replaces optimistic local-* entry
    msgs = applyStreamEvent(msgs, "message.created", {
      id: "srv-u1",
      role: "user",
      content_md: "Run report",
      status: "done",
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.id, "srv-u1");

    // Streaming assistant + tool_update log accumulation + approval status + message.created reconciliation
    msgs = applyStreamEvent(msgs, "assistant_start", { message_id: "tmp-a1" });
    msgs = applyStreamEvent(msgs, "tool_update", {
      message_id: "tmp-a1",
      tool_call_id: "tc-2",
      tool_name: "shell_exec",
      delta: "line 1\n",
    });
    msgs = applyStreamEvent(msgs, "tool_update", {
      message_id: "tmp-a1",
      tool_call_id: "tc-2",
      payload: { logs: "line 2\n" },
    });
    assert.equal(msgs[1]?.tool_calls?.[0]?.logs, "line 1\nline 2\n");

    msgs = applyStreamEvent(msgs, "run_status", {
      message_id: "tmp-a1",
      payload: { status: "waiting_approval", approval_id: "apr-77", risk_level: "critical" },
    });
    assert.equal(msgs[1]?.approval?.approvalId, "apr-77");
    assert.equal(msgs[1]?.approval?.riskLevel, "critical");

    msgs = applyStreamEvent(msgs, "message.created", {
      id: "srv-a1",
      role: "assistant",
      content_md: "Report ready",
      status: "done",
    });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1]?.id, "srv-a1");
    assert.equal(msgs[1]?.approval?.approvalId, "apr-77");
    assert.equal(msgs[1]?.tool_calls?.[0]?.tool_call_id, "tc-2");

    // Kill switch & error events
    const aborted = applyStreamEvent(
      applyStreamEvent([], "assistant_start", { message_id: "a-k" }),
      "kill_switch",
      { message_id: "a-k" },
    );
    assert.equal(aborted[0]?.status, "aborted");

    const failed = applyStreamEvent([], "run.failed", { message: "Model quota exhausted" });
    assert.equal(failed[0]?.status, "error");
    assert.equal(failed[0]?.error, "Model quota exhausted");
  });
});

describe("WorkflowsView & ApprovalsView pure helpers characterization", () => {
  it("builds all workflow step defaults, converts workflowToDraft, and computes upstream template variables", () => {
    assert.equal(CONDITION_OPERATORS.length, 12);
    assert.equal(CONDITION_ON_FALSE_OPTIONS.length, 5);
    assert.equal(Object.keys(STEP_TYPE_META).length, 7);

    const stepTypes = [
      "kb_search",
      "agent_prompt",
      "condition",
      "table_upsert",
      "approval_gate",
      "http_webhook",
      "notify",
    ] as const;
    for (const [idx, st] of stepTypes.entries()) {
      const created = createDefaultStep(st, idx);
      assert.equal(created.type, st);
      assert.equal(created.id, `${st}_${idx + 1}`);
      assert.ok(created.config);
    }

    const empty = createEmptyDraft();
    assert.equal(empty.trigger_type, "manual");
    assert.equal(empty.steps.length, 1);

    const draft = workflowToDraft({
      id: "wf-1",
      space_id: "sp-1",
      name: "Quote Approval",
      trigger_type: "event",
      trigger_config: { event_type: "table.record.created", dedupe_window_seconds: 120 },
      schedule: { cron_expr: "0 10 * * *", misfire_policy: "fire_once", workdays_only: true },
      steps: [
        { name: "Search", type: "kb_search", config: { query: "{{trigger.sku}}" } },
        { id: "ai_review", name: "Review", type: "agent_prompt", config: {} },
        { name: "Write", type: "table_upsert", config: {} },
        { name: "Check", type: "condition", config: {} },
        { name: "Hook", type: "http_webhook", config: {} },
        { name: "Notify", type: "notify", config: {} },
      ],
    } as never);
    assert.equal(draft.dedupe_window_seconds, 120);
    assert.equal(draft.schedule.misfire_policy, "fire_once");
    assert.equal(draft.steps[0]?.id, "kb_search_1");

    const catalog = [
      {
        event_type: "table.record.created",
        label: "Record Created",
        fields: [
          { path: "sku", type: "string", description: "SKU" },
          { path: "amount", type: "number", description: "Amount" },
        ],
      },
    ];
    // At step index 5 (Notify), all 5 upstream steps + trigger event catalog fields are visible
    const vars = buildUpstreamVariables(draft, 5, catalog as never);
    const tokens = vars.map((v) => v.token);
    assert.ok(tokens.includes("{{trigger}}"));
    assert.ok(tokens.includes("{{trigger.sku}}"));
    assert.ok(tokens.includes("{{steps.kb_search_1.summary}}"));
    assert.ok(tokens.includes("{{steps.ai_review.assistant_output}}"));
    assert.ok(tokens.includes("{{steps.table_upsert_3.record_id}}"));
    assert.ok(tokens.includes("{{steps.condition_4.matched}}"));
    assert.ok(tokens.includes("{{steps.http_webhook_5.status_code}}"));
    // Current step itself must NOT appear as upstream
    assert.equal(tokens.includes("{{steps.notify_6}}"), false);
  });

  it("formats approval risk, batch selectability, SLA countdowns, context values, and all 3 diff extraction patterns", () => {
    assert.equal(formatApprovalKind("workflow_gate", true), "自动流程审批门");
    assert.equal(formatApprovalKind("custom_action", false), "custom action");
    assert.equal(formatContextKeyLabel("gross_margin", true), "毛利率");
    assert.equal(formatContextHumanValue("margin_pct", 0.185, "en-US", false), "18.5%");
    assert.equal(formatContextHumanValue("step_index", 2, "zh-CN", true), "第 3 步");
    assert.equal(formatContextHumanValue("amount_cny", 12000, "zh-CN", true), "¥12,000");
    assert.equal(formatContextHumanValue("amount_usd", "3500", "en-US", false), "$3,500");
    assert.equal(formatContextHumanValue("enabled", true, "zh-CN", true), "是");
    assert.equal(
      formatContextHumanValue("recipients", ["a", "b", "c", "d", "e"], "en-US", false),
      "a、b、c、d (+1)",
    );
    assert.equal(
      formatContextHumanValue("price", { before: 100, after: 80 }, "en-US", false),
      "100 → 80",
    );

    const lowPending: EnrichedApprovalItem = {
      id: "apr-1",
      kind: "extract_import",
      status: "pending",
      title: "Import quote",
      context_summary: {},
      created_at: "2026-01-01T00:00:00Z",
      expires_at: "2026-01-02T00:00:00Z",
      sla_remaining_sec: 1800,
    };
    const highPending: EnrichedApprovalItem = {
      ...lowPending,
      id: "apr-2",
      kind: "git_write",
    };
    assert.equal(resolveApprovalRisk(lowPending), "low");
    assert.equal(resolveApprovalRisk(highPending), "high");
    assert.equal(isHighRiskTier("critical"), true);
    assert.equal(isBatchSelectable(lowPending, true), true);
    assert.equal(isBatchSelectable(highPending, true), false);
    assert.equal(isBatchSelectable(lowPending, false), false);
    assert.equal(isBatchSelectable({ ...lowPending, can_decide: false }, true), false);

    assert.deepEqual(formatSLACountdown(lowPending, false), {
      label: "30m left",
      tone: "destructive",
    });
    assert.deepEqual(formatSLACountdown({ ...lowPending, sla_remaining_sec: -10 }, true), {
      label: "已超时",
      tone: "destructive",
    });
    assert.deepEqual(formatSLACountdown({ ...lowPending, sla_remaining_sec: 5 * 3600 }, false), {
      label: "5h left",
      tone: "warning",
    });
    assert.deepEqual(formatSLACountdown({ ...lowPending, sla_remaining_sec: 50 * 3600 }, false), {
      label: "2d 2h left",
      tone: "neutral",
    });
    assert.equal(formatSLACountdown({ ...lowPending, status: "approved" }, false), null);

    const diffs = extractApprovalDiffEntries(
      {
        ...lowPending,
        payload: {
          before: { quote_price: 100 },
          after: { quote_price: 85 },
          changes: [{ field: "margin", before: "25%", after: "18%" }],
          status: { old: "draft", new: "sent" },
        },
      },
      false,
    );
    assert.deepEqual(diffs, [
      { field: "Quote Price", before: "100", after: "85" },
      { field: "Margin", before: "25%", after: "18%" },
      { field: "status", before: "draft", after: "sent" },
    ]);
  });
});

describe("DevStudio & Channels ConfigSchemaForm pure helpers characterization", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      logLevel: "error",
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("initializes defaults and collects typed & string config values while omitting blank optional strings", async () => {
    const mod = (await vite.ssrLoadModule(
      "/src/components/dev-studio/ConfigSchemaForm.tsx",
    )) as typeof import("../components/dev-studio/ConfigSchemaForm.tsx");

    const schema = {
      type: "object",
      required: ["app_key"],
      properties: {
        dry_run: { type: "boolean", title: "Dry Run", default: true },
        retry_limit: { type: "integer", title: "Retries", default: 3 },
        threshold: { type: "number", title: "Threshold", default: 0.75 },
        app_key: { type: "string", title: "App Key", default: "cli_default" },
        webhook_url: { type: "string", title: "Webhook URL" },
      },
    };

    const initial = mod.buildInitialSchemaValues(schema);
    assert.deepEqual(initial, {
      app_key: "cli_default",
      retry_limit: 3,
      threshold: 0.75,
      dry_run: true,
    });

    const typed = mod.collectSchemaConfigValues(schema, {
      app_key: "  cli_live  ",
      retry_limit: "5",
      threshold: "0.9",
      dry_run: false,
      webhook_url: "   ",
    });
    assert.deepEqual(typed, {
      app_key: "cli_live",
      retry_limit: 5,
      threshold: 0.9,
      dry_run: false,
    });

    const strings = mod.collectSchemaStringValues(schema, {
      app_key: "cli_live",
      retry_limit: 5,
      dry_run: true,
    });
    assert.deepEqual(strings, {
      app_key: "cli_live",
      retry_limit: "5",
      dry_run: "true",
    });
  });
});
