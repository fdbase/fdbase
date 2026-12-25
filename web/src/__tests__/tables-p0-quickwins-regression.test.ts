import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildEffectiveQueryFiltersForView,
  filterRecordsByOrPredicates,
  replaceDateKeyPreservingTime,
} from "../components/tables/table-calendar-utils.ts";
import {
  buildDashboardBuckets,
  serializeDashboardBucketsToCsv,
} from "../components/tables/table-dashboard-utils.ts";
import {
  applyRealtimeCellPatch,
  computeRealtimeReconnectDelay,
  detectOptimisticCellConflict,
} from "../components/tables/table-realtime-utils.ts";
import { resolveAttachmentDownloadUrl } from "../components/tables/table-rich-fields.ts";
import {
  buildVTableFlatRows,
  buildVTableSummaryRow,
  resolvePeerForCell,
  resolveVTableCellStyle,
} from "../components/tables/vtable-grid-utils.ts";
import { resolveVTableTonePalette } from "../components/tables/vtable-tone-theme.ts";
import {
  ApprovalRequiredError,
  isApprovalRequiredError,
  parseApprovalRequiredPayload,
} from "../lib/http.ts";
import { parsePublicFormTokenFromLocation } from "../shell/app-shell-utils.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: overrides.id ?? `f-${overrides.field_key ?? "col"}`,
    table_id: "t-p0",
    field_key: "col",
    name: "Col",
    type: "text",
    ...overrides,
  };
}

function makeRecord(
  id: string,
  autoNumber: number,
  data: Record<string, unknown>,
  extra?: Partial<TableRecord>,
): TableRecord {
  return {
    id,
    table_id: "t-p0",
    auto_number: autoNumber,
    data,
    data_version: 1,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    ...extra,
  };
}

describe("P0-2: HTTP 202 APPROVAL_REQUIRED parsing & error typing", () => {
  it("parses structured 202 APPROVAL_REQUIRED payloads and ignores non-approval 202 responses", () => {
    const parsed = parseApprovalRequiredPayload(
      {
        code: "APPROVAL_REQUIRED",
        status: "pending_approval",
        approval_id: "app-42",
        batch_id: "batch-99",
        locked_fields: ["approved_price", "discount_pct"],
        message: "Requires finance manager approval",
      },
      202,
    );
    assert.ok(parsed);
    assert.equal(parsed.approval_id, "app-42");
    assert.equal(parsed.batch_id, "batch-99");
    assert.deepEqual(parsed.locked_fields, ["approved_price", "discount_pct"]);

    const err = new ApprovalRequiredError(parsed);
    assert.equal(isApprovalRequiredError(err), true);
    assert.equal(err.status, 202);
    assert.equal(err.code, "APPROVAL_REQUIRED");
    assert.equal(err.approvalId, "app-42");

    // Non-approval 202 responses (e.g., async job accepted) must not be misclassified
    assert.equal(parseApprovalRequiredPayload({ accepted: true, queued: true }, 202), null);
    assert.equal(isApprovalRequiredError(new Error("generic")), false);
  });
});

describe("P0-5: Anonymous public form token routing & zero-fake-token guard", () => {
  it("extracts public form tokens from both /f/:token pathname and #/f/:token hash", () => {
    assert.equal(parsePublicFormTokenFromLocation("/f/abc123def456", ""), "abc123def456");
    assert.equal(parsePublicFormTokenFromLocation("/f/tok%20encoded/", ""), "tok encoded");
    assert.equal(
      parsePublicFormTokenFromLocation("/", "#/f/hash_token_99?ref=email"),
      "hash_token_99",
    );
    assert.equal(parsePublicFormTokenFromLocation("/", "#f/short_hash"), "short_hash");
    assert.equal(parsePublicFormTokenFromLocation("/", "#/tables/sales/t1?view=form"), null);
    assert.equal(parsePublicFormTokenFromLocation("/settings", ""), null);
  });

  it("ensures TablesFormView uses real /public-forms CRUD API with zero fake client tokens", () => {
    const src = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/TablesFormView.tsx"),
      "utf8",
    );
    assert.equal(src.includes("generatePublicFormToken"), false);
    assert.equal(src.includes("listTablePublicForms"), true);
    assert.equal(src.includes("createTablePublicForm"), true);
    assert.equal(src.includes("updateTablePublicForm"), true);
    assert.equal(src.includes("deleteTablePublicForm"), true);
    assert.equal(src.includes("rotate_token: true"), true);
    assert.equal(src.includes("/f/${encodeURIComponent("), true);
  });
});

describe("P0-9: VTable summary/selection/presence helpers & pointerized realtime sync", () => {
  it("builds VTable flat rows with selection state, bottom summary row, and peer presence styling", () => {
    const fields: TableField[] = [
      makeField({ id: "f1", field_key: "name", name: "Name", type: "text" }),
      makeField({ id: "f2", field_key: "amount", name: "Amount", type: "number" }),
    ];
    const fieldMap = new Map(fields.map((f) => [f.field_key, f]));
    const records: TableRecord[] = [
      makeRecord("r1", 1, { name: "A", amount: 150 }),
      makeRecord("r2", 2, { name: "B", amount: 250 }),
    ];
    const selected = new Set(["r2"]);

    const flat = buildVTableFlatRows(records, fields, "en", null, selected);
    assert.equal(flat[0]?.__selected, false);
    assert.equal(flat[1]?.__selected, true);

    const summary = buildVTableSummaryRow({
      records,
      fields,
      summaries: { amount: "sum" },
      showSummaries: true,
      locale: "en",
    });
    assert.ok(summary);
    assert.equal(summary.__isSummaryRow, true);
    assert.ok(String(summary.amount).includes("400"));

    const peers = [
      {
        actor_id: "u-2",
        display_name: "Alice",
        record_id: "r1",
        field_key: "amount",
        editing: true,
        last_seen_ms: Date.now(),
      },
    ];
    const peer = resolvePeerForCell(peers, "r1", "amount");
    assert.equal(peer?.display_name, "Alice");

    const palette = resolveVTableTonePalette(null);
    const styled = resolveVTableCellStyle({
      record: records[0]!,
      field: fields[1]!,
      fieldMap,
      palette,
      locale: "en",
      activePeer: peer,
    });
    assert.equal(styled.borderColor, palette.accent);
    assert.equal(styled.borderLineWidth, 2);
  });

  it("handles pointerized SSE patches without plaintext values and computes exponential backoff", () => {
    const records = [makeRecord("r1", 1, { title: "Local", amount: 100 })];

    // Pointer-only SSE envelope (no changed_fields, only record_id + changed_keys) must trigger refresh
    const pointerRes = applyRealtimeCellPatch(
      records,
      {
        table_id: "t-p0",
        rev: 12,
        op: "cell_patch",
        record_id: "r1",
        changed_keys: ["amount"],
        data_version: 4,
      },
      "t-p0",
      10,
    );
    assert.equal(pointerRes.nextRev, 12);
    assert.equal(pointerRes.needsViewportRefresh, true);

    // Conflict detection works for pointer-only envelopes via changed_keys too
    const conflict = detectOptimisticCellConflict(
      { recordId: "r1", fieldKey: "amount", localValue: 999 },
      {
        table_id: "t-p0",
        rev: 13,
        op: "cell_patch",
        record_id: "r1",
        changed_keys: ["amount"],
        actor_id: "u-other",
        actor_name: "Bob",
      },
      "u-self",
      5000,
    );
    assert.ok(conflict);
    assert.equal(conflict.remoteActorName, "Bob");

    // Exponential backoff progression capped at 30s
    assert.equal(computeRealtimeReconnectDelay(0, 1500, 30_000), 1500);
    assert.equal(computeRealtimeReconnectDelay(1, 1500, 30_000), 3000);
    assert.equal(computeRealtimeReconnectDelay(2, 1500, 30_000), 6000);
    assert.equal(computeRealtimeReconnectDelay(6, 1500, 30_000), 30_000);

    // Presence blur payload must never send null fields (HTTP 422 guard)
    const syncSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/useTableRealtimeSync.ts"),
      "utf8",
    );
    assert.equal(syncSrc.includes("cell?.recordId ?? null"), false);
    assert.equal(syncSrc.includes("leaving: true"), true);
  });
});

describe("P1-2 / P1-6 / P2-3: Attachment URL trust, Calendar datetime/OR, Dashboard negatives/avg, package cleanup", () => {
  it("blocks untrusted external preview_url on attachments while allowing VFS & same-origin URLs", () => {
    assert.equal(
      resolveAttachmentDownloadUrl(
        {
          id: "a1",
          name: "doc.png",
          uri: "https://evil.example/tracker.png",
          preview_url: "https://evil.example/phish.png",
        },
        "sales",
      ),
      null,
    );
    assert.equal(
      resolveAttachmentDownloadUrl(
        {
          id: "a2",
          name: "hero.png",
          uri: "fdb://sales/vfs/file/img/hero.png",
          preview_url: "https://evil.example/hijack.png",
        },
        "sales",
      ),
      "/api/v1/spaces/sales/download?path=img%2Fhero.png",
    );
    assert.equal(
      resolveAttachmentDownloadUrl(
        {
          id: "a3",
          name: "local.png",
          uri: "blob:http://localhost/123",
          preview_url: "/api/v1/spaces/sales/download?path=ok.png",
        },
        "sales",
      ),
      "/api/v1/spaces/sales/download?path=ok.png",
    );
  });

  it("preserves original datetime HH:mm:ss & timezone on calendar drag-and-drop and preserves month range under OR filters", () => {
    assert.equal(
      replaceDateKeyPreservingTime("2026-05-10T14:30:45Z", "2026-05-18", true),
      "2026-05-18T14:30:45Z",
    );
    assert.equal(
      replaceDateKeyPreservingTime("2026-05-10T08:15:00+08:00", "2026-05-19", true),
      "2026-05-19T08:15:00+08:00",
    );
    assert.equal(replaceDateKeyPreservingTime("2026-05-10", "2026-05-18", false), "2026-05-18");

    const fields: TableField[] = [
      makeField({ id: "f1", field_key: "due_date", name: "Due", type: "date" }),
      makeField({ id: "f2", field_key: "status", name: "Status", type: "text" }),
    ];
    const effective = buildEffectiveQueryFiltersForView({
      viewMode: "calendar",
      fields,
      calendarConfig: {},
      calendarYear: 2026,
      calendarMonth: 4,
      locale: "zh-CN",
      userFilters: [
        { field: "status", op: "eq", value: "open" },
        { field: "status", op: "eq", value: "review" },
      ],
      conjunction: "or",
    });
    assert.equal(effective.conjunction, "and");
    assert.equal(effective.filters.length, 2);
    assert.equal(effective.filters[0]?.op, "gte");
    assert.equal(effective.filters[1]?.op, "lte");
    assert.equal(effective.clientOrFilters.length, 2);

    const filtered = filterRecordsByOrPredicates(
      [
        makeRecord("r1", 1, { status: "open" }),
        makeRecord("r2", 2, { status: "closed" }),
        makeRecord("r3", 3, { status: "review" }),
      ],
      effective.clientOrFilters,
    );
    assert.deepEqual(
      filtered.map((r) => r.id),
      ["r1", "r3"],
    );
  });

  it("preserves negative dashboard metrics and sets sharePct=null for non-additive avg/min/max", () => {
    const fields: TableField[] = [
      makeField({ id: "f1", field_key: "dept", name: "Dept", type: "text" }),
      makeField({ id: "f2", field_key: "profit", name: "Profit", type: "number" }),
    ];
    const records: TableRecord[] = [
      makeRecord("r1", 1, { dept: "Alpha", profit: 1000 }),
      makeRecord("r2", 2, { dept: "Beta", profit: -400 }),
    ];

    const sumBuckets = buildDashboardBuckets({
      records,
      groupField: fields[0]!,
      metric: "sum",
      metricField: fields[1]!,
      locale: "en",
    });
    const beta = sumBuckets.find((b) => b.rawKey === "Beta");
    assert.equal(beta?.value, -400);
    assert.ok(beta && beta.sharePct !== null && beta.sharePct > 0);

    const avgBuckets = buildDashboardBuckets({
      records,
      groupField: fields[0]!,
      metric: "avg",
      metricField: fields[1]!,
      locale: "en",
    });
    assert.equal(avgBuckets[0]?.sharePct, null);
    const csv = serializeDashboardBucketsToCsv("Dept", "Avg Profit", avgBuckets);
    const dataRows = csv.split("\r\n").slice(1).join("\n");
    assert.equal(dataRows.includes("%"), false);
  });

  it("confirms unused @dnd-kit/sortable was removed from web/package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    assert.equal("@dnd-kit/sortable" in (pkg.dependencies ?? {}), false);
  });
});
