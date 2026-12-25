import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildDashboardBuckets,
  buildDashboardKpiCards,
  resolveDashboardConfig,
  serializeDashboardBucketsToCsv,
} from "../components/tables/table-dashboard-utils.ts";
import {
  buildGalleryCardModel,
  resolveGalleryFields,
} from "../components/tables/table-gallery-utils.ts";
import {
  buildGanttTimelineScales,
  projectRecordsToGanttTasks,
  resolveGanttFields,
} from "../components/tables/table-gantt-utils.ts";
import {
  applyRealtimeCellPatch,
  detectOptimisticCellConflict,
  mergePresenceList,
} from "../components/tables/table-realtime-utils.ts";
import {
  buildVfsAttachmentUri,
  formatAttachmentSize,
  getUserInitials,
  isImageAttachment,
  normalizeAttachmentFieldValues,
  normalizeUserFieldValues,
  parseAiFieldConfig,
  parseVfsFilePathFromUri,
  resolveAttachmentDownloadUrl,
} from "../components/tables/table-rich-fields.ts";
import {
  buildVTableFlatRows,
  formatVTableGroupHeader,
  resolveVTableCellStyle,
} from "../components/tables/vtable-grid-utils.ts";
import {
  resolveConditionalToneColors,
  resolveGanttToneTheme,
  resolveVTableTonePalette,
  resolveVTableToneTheme,
} from "../components/tables/vtable-tone-theme.ts";
import {
  parseTableViewConfig,
  resolveCellConditionalTone,
  serializeTableViewConfig,
  type ConditionalFormatRule,
} from "../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: overrides.id ?? `f-${overrides.field_key ?? "col"}`,
    table_id: "t-p2",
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
    table_id: "t-p2",
    auto_number: autoNumber,
    data,
    data_version: 1,
    created_at: "2026-04-01T00:00:00Z",
    updated_at: "2026-04-01T00:00:00Z",
    ...extra,
  };
}

describe("Phase 2: VTable runtime Tone theme bridge, grouping & conditional formatting", () => {
  it("resolves Tone palette & VTable/Gantt themes with zero hex literals and enforces >= 12px fonts", () => {
    const palette = resolveVTableTonePalette(null);
    const vtableTheme = resolveVTableToneTheme(palette);
    const ganttTheme = resolveGanttToneTheme(palette);

    assert.ok(vtableTheme.defaultStyle.fontSize >= 12);
    assert.ok(vtableTheme.headerStyle.fontSize >= 12);
    assert.ok(vtableTheme.bodyStyle.fontSize >= 12);
    assert.ok(vtableTheme.groupTitleStyle.fontSize >= 12);
    assert.equal(vtableTheme.underlayBackgroundColor, palette.bgSurface);
    assert.equal(ganttTheme.taskBar.barBorderColor, palette.accent);

    const dangerColors = resolveConditionalToneColors("danger", palette);
    assert.equal(dangerColors.bgColor, palette.dangerSoft);
    assert.equal(dangerColors.color, palette.dangerInk);
  });

  it("projects flat rows, formats collapsible group headers, and resolves cell vs row conditional rules", () => {
    const fields: TableField[] = [
      makeField({ id: "f1", field_key: "title", name: "Order", type: "text" }),
      makeField({
        id: "f2",
        field_key: "stage",
        name: "Stage",
        type: "single_select",
        options: { choices: [{ value: "won", label: "Won / 已成交", color: "green" }] },
      }),
      makeField({ id: "f3", field_key: "amount", name: "Amount", type: "number" }),
    ];
    const fieldMap = new Map(fields.map((f) => [f.field_key, f]));
    const records: TableRecord[] = [
      makeRecord("r1", 1, { title: "Alpha", stage: "won", amount: 12000 }),
      makeRecord("r2", 2, { title: "Beta", stage: "", amount: 500 }),
    ];

    const flat = buildVTableFlatRows(records, fields, "zh-CN", fields[1]);
    assert.equal(flat.length, 2);
    assert.equal(flat[0]?.__groupKey, "已成交");
    assert.equal(flat[1]?.__groupKey, "未分组");
    assert.equal(formatVTableGroupHeader("已成交", 3, "Stage", "zh-CN"), "Stage: 已成交 (3)");

    const rules: ConditionalFormatRule[] = [
      { id: "c1", field: "amount", op: "gte", value: "10000", scope: "row", tone: "success" },
      { id: "c2", field: "amount", op: "gte", value: "10000", scope: "cell", tone: "accent" },
    ];

    // Cell-scoped match wins over row-scoped match on the target column, row-scoped applies to sibling columns
    assert.equal(resolveCellConditionalTone(rules, records[0]!, "amount", fieldMap), "accent");
    assert.equal(resolveCellConditionalTone(rules, records[0]!, "title", fieldMap), "success");
    assert.equal(resolveCellConditionalTone(rules, records[1]!, "amount", fieldMap), null);

    const palette = resolveVTableTonePalette(null);
    const amountStyle = resolveVTableCellStyle({
      record: records[0]!,
      field: fields[2]!,
      fieldMap,
      conditionalRules: rules,
      palette,
      locale: "en",
    });
    assert.equal(amountStyle.bgColor, palette.accentSoft);
    assert.equal(amountStyle.textAlign, "right");
  });

  it("roundtrips group_by, conditional_rules, gallery, gantt, and dashboard view config cleanly", () => {
    const parsed = parseTableViewConfig({
      group_by: "stage",
      show_summaries: true,
      conditional_rules: [
        { id: "r1", field: "amount", op: "lt", value: "100", scope: "cell", tone: "danger" },
      ],
      gallery: { cover_field: "files", cover_fit: "contain", title_field: "title" },
      gantt: { start_date_field: "start_at", end_date_field: "due_at", zoom: "month" },
      dashboard: { group_by: "stage", metric: "sum", metric_field: "amount", chart_kind: "donut" },
    });
    assert.equal(parsed.group_by, "stage");
    assert.equal(parsed.show_summaries, true);
    assert.equal(parsed.conditional_rules?.length, 1);
    assert.equal(parsed.gantt?.zoom, "month");
    assert.equal(parsed.dashboard?.chart_kind, "donut");

    const serialized = serializeTableViewConfig(parsed);
    const reparsed = parseTableViewConfig(serialized);
    assert.deepEqual(reparsed.gantt, parsed.gantt);
    assert.deepEqual(reparsed.dashboard, parsed.dashboard);
    assert.deepEqual(reparsed.gallery, parsed.gallery);
  });
});

describe("Phase 2: Gantt, Dashboard BI, and Gallery cover projection", () => {
  const fields: TableField[] = [
    makeField({ id: "f1", field_key: "name", name: "Task", type: "text" }),
    makeField({ id: "f2", field_key: "start_date", name: "Start", type: "date" }),
    makeField({ id: "f3", field_key: "due_date", name: "Due", type: "date" }),
    makeField({
      id: "f4",
      field_key: "status",
      name: "Status",
      type: "single_select",
      options: { choices: [{ value: "open", label: "Open", color: "blue" }] },
    }),
    makeField({ id: "f5", field_key: "budget", name: "Budget", type: "currency" }),
    makeField({ id: "f6", field_key: "cover", name: "Photos", type: "attachment" }),
  ];

  const records: TableRecord[] = [
    makeRecord("r1", 1, {
      name: "Launch VTable",
      start_date: "2026-05-01",
      due_date: "2026-05-08",
      status: "open",
      budget: 5000,
      cover: [
        {
          id: "att-1",
          name: "hero.png",
          uri: "fdb://sales/vfs/file/img/hero.png",
          mime_type: "image/png",
        },
      ],
    }),
    makeRecord("r2", 2, {
      name: "Unscheduled Draft",
      status: "open",
      budget: 3000,
    }),
  ];

  it("resolves Gantt fields, projects task bars, and builds day/week/month zoom scales", () => {
    const resolved = resolveGanttFields(fields);
    assert.equal(resolved.startField?.field_key, "start_date");
    assert.equal(resolved.endField?.field_key, "due_date");
    assert.equal(resolved.titleField?.field_key, "name");

    const proj = projectRecordsToGanttTasks(records, resolved, "en");
    assert.equal(proj.tasks.length, 1);
    assert.equal(proj.unscheduledCount, 1);
    assert.equal(proj.tasks[0]?.durationDays, 8);
    assert.equal(proj.minDate, "2026-05-01");
    assert.equal(proj.maxDate, "2026-05-08");

    assert.equal(buildGanttTimelineScales("day").scales.length, 2);
    assert.equal(buildGanttTimelineScales("week").scales[1]?.unit, "week");
    assert.equal(buildGanttTimelineScales("month").scales[0]?.unit, "month");
  });

  it("computes Dashboard BI buckets, cross-column KPIs, and RFC4180 CSV slices", () => {
    const cfg = resolveDashboardConfig(fields, { metric: "sum", metric_field: "budget" });
    assert.equal(cfg.groupField?.field_key, "status");
    assert.equal(cfg.metricField?.field_key, "budget");

    const buckets = buildDashboardBuckets({
      records,
      groupField: cfg.groupField,
      metric: "sum",
      metricField: cfg.metricField,
      locale: "en",
    });
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0]?.value, 8000);
    assert.equal(buckets[0]?.sharePct, 100);

    const kpis = buildDashboardKpiCards({
      fields,
      records,
      totalRecords: 2,
      locale: "en",
    });
    assert.equal(kpis[0]?.value, 2);
    assert.equal(kpis[1]?.value, 8000);

    const csv = serializeDashboardBucketsToCsv("Status", "Budget", buckets);
    assert.ok(csv.includes("Open,2,8000,100%"));
  });

  it("extracts attachment image covers for Gallery cards", () => {
    const resolved = resolveGalleryFields(fields);
    assert.equal(resolved.coverField?.field_key, "cover");
    const card = buildGalleryCardModel(records[0]!, fields, resolved, "en", "sales");
    assert.equal(card.cover?.isImage, true);
    assert.equal(card.cover?.url, "/api/v1/spaces/sales/download?path=img%2Fhero.png");
  });
});

describe("Phase 2: Rich fields (user, attachment, ai) & realtime collaboration reducer", () => {
  it("normalizes user, attachment, and ai field values cleanly", () => {
    const users = normalizeUserFieldValues([
      "u-1",
      { id: "u-2", display_name: "Alice Chen", username: "alice" },
      "u-1",
    ]);
    assert.equal(users.length, 2);
    assert.equal(getUserInitials("Alice Chen"), "AC");

    const uri = buildVfsAttachmentUri("trade-ops", "docs/contract 1.pdf");
    assert.equal(uri, "fdb://trade-ops/vfs/file/docs/contract 1.pdf");
    const parsed = parseVfsFilePathFromUri(uri);
    assert.deepEqual(parsed, { spaceSlug: "trade-ops", relPath: "docs/contract 1.pdf" });

    const atts = normalizeAttachmentFieldValues([
      uri,
      { id: "a2", name: "photo.webp", uri: "https://cdn.example.com/photo.webp", size_bytes: 2048 },
    ]);
    assert.equal(atts.length, 2);
    assert.equal(isImageAttachment(atts[1]!), true);
    assert.equal(formatAttachmentSize(2048), "2.0 KB");
    assert.equal(
      resolveAttachmentDownloadUrl(atts[0]!, "trade-ops"),
      "/api/v1/spaces/trade-ops/download?path=docs%2Fcontract%201.pdf",
    );

    const aiCfg = parseAiFieldConfig(
      makeField({
        type: "ai",
        options: { input_fields: ["title", "cover"], prompt: "Extract clauses", auto_run: false },
      }),
    );
    assert.deepEqual(aiCfg.input_fields, ["title", "cover"]);
    assert.equal(aiCfg.auto_run, false);
  });

  it("merges realtime cell patches by rev, detects cell conflicts, and prunes stale presence peers", () => {
    const initial: TableRecord[] = [
      makeRecord("r1", 1, { title: "Old", amount: 100 }, { data_version: 2 }),
      makeRecord("r2", 2, { title: "Keep", amount: 200 }, { data_version: 1 }),
    ];

    // Stale rev is ignored
    const stale = applyRealtimeCellPatch(
      initial,
      {
        table_id: "t-p2",
        rev: 1,
        op: "cell_patch",
        record_id: "r1",
        changed_fields: { title: "Stale" },
      },
      "t-p2",
      5,
    );
    assert.equal(stale.changed, false);

    // Newer rev patches only the changed field without clobbering sibling fields
    const applied = applyRealtimeCellPatch(
      initial,
      {
        table_id: "t-p2",
        rev: 6,
        op: "cell_patch",
        record_id: "r1",
        data_version: 3,
        changed_fields: { title: "Remote Title" },
      },
      "t-p2",
      5,
    );
    assert.equal(applied.changed, true);
    assert.equal(applied.nextRev, 6);
    assert.equal(applied.records[0]?.data.title, "Remote Title");
    assert.equal(applied.records[0]?.data.amount, 100);
    assert.equal(applied.records[0]?.data_version, 3);

    // Batch invalidation requests viewport refresh
    const inv = applyRealtimeCellPatch(
      applied.records,
      { table_id: "t-p2", rev: 7, op: "batch_invalidation" },
      "t-p2",
      6,
    );
    assert.equal(inv.needsViewportRefresh, true);

    // Optimistic conflict detection
    const conflict = detectOptimisticCellConflict(
      { recordId: "r1", fieldKey: "title", localValue: "My Draft" },
      {
        table_id: "t-p2",
        rev: 8,
        op: "cell_patch",
        record_id: "r1",
        actor_id: "u-other",
        actor_name: "Bob",
        changed_fields: { title: "Bob Value" },
      },
      "u-self",
      1000,
    );
    assert.equal(conflict?.remoteActorName, "Bob");
    assert.equal(conflict?.remoteValue, "Bob Value");

    // Presence merge & 30s TTL expiry
    const p1 = mergePresenceList(
      [],
      { actor_id: "u-2", display_name: "Bob", record_id: "r1" },
      "u-1",
      10_000,
    );
    assert.equal(p1.length, 1);
    const p2 = mergePresenceList(p1, null, "u-1", 45_000, 30_000);
    assert.equal(p2.length, 0);
  });
});

describe("Phase 2: Structural, license & Tone UI guardrails", () => {
  it("enforces zero forbidden dependencies, zero #hex literals, and zero @/ aliases in pure helpers", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const dep of Object.keys(allDeps)) {
      assert.equal(dep.startsWith("@sx-premium/"), false, `Forbidden commercial dep ${dep}`);
      assert.equal(dep.startsWith("@radix-ui/"), false, `Forbidden radix dep ${dep}`);
    }
    assert.ok("@visactor/vtable" in allDeps);
    assert.ok("@visactor/vtable-gantt" in allDeps);
    assert.ok("@dnd-kit/core" in allDeps);
    assert.ok("@tanstack/react-virtual" in allDeps);

    const pureHelpers = [
      "src/components/tables/vtable-tone-theme.ts",
      "src/components/tables/vtable-grid-utils.ts",
      "src/components/tables/table-gantt-utils.ts",
      "src/components/tables/table-dashboard-utils.ts",
      "src/components/tables/table-rich-fields.ts",
      "src/components/tables/table-realtime-utils.ts",
    ];
    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
    for (const rel of pureHelpers) {
      const content = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
      assert.equal(hexPattern.test(content), false, `Found #hex literal in ${rel}`);
      assert.equal(
        content.includes('"@/') || content.includes("'@/"),
        false,
        `Pure helper ${rel} must not use @/ aliases`,
      );
    }
  });
});
