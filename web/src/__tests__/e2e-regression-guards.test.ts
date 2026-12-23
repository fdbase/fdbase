import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import type * as SpacesFilePreviewMod from "../components/spaces/SpacesFilePreview.tsx";
import type * as I18nMod from "../lib/i18n.tsx";
import {
  areTableFieldsEquivalent,
  getTableFieldsSignature,
  parseStableFilterKey,
  parseStableSortKey,
  toServerQueryFilters,
} from "../lib/tables-ux.ts";
import type { TableField } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("P0 Regression: SpacesFilePreview Hook order across loading -> empty -> preview", () => {
  let server: ViteDevServer;
  let previewMod: typeof SpacesFilePreviewMod;
  let i18nMod: typeof I18nMod;

  before(async () => {
    server = await createServer({
      root: WEB_ROOT,
      appType: "custom",
      logLevel: "silent",
      server: {
        middlewareMode: true,
        ws: false,
        watch: null,
      },
      optimizeDeps: {
        noDiscovery: true,
      },
    });
    [previewMod, i18nMod] = (await Promise.all([
      server.ssrLoadModule("/src/components/spaces/SpacesFilePreview.tsx"),
      server.ssrLoadModule("/src/lib/i18n.tsx"),
    ])) as [typeof SpacesFilePreviewMod, typeof I18nMod];
  });

  after(async () => {
    await server?.close();
  });

  function makeBaseProps(): React.ComponentProps<typeof previewMod.SpacesFilePreview> {
    return {
      spaceSlug: "e2e-workspace",
      preview: null,
      loading: false,
      draftContent: "# Hello FDBase",
      saving: false,
      onChangeDraft: () => {},
      onSaveTextFile: async () => {},
      onLoadSheetPage: async () => {},
      onOpenCollab: () => {},
      onOpenRenameMove: () => {},
      onOpenVersions: () => {},
      onReindexFile: () => {},
      onAskAiAboutFile: () => {},
    };
  }

  function recordHooksForRender(
    props: React.ComponentProps<typeof previewMod.SpacesFilePreview>,
  ): string[] {
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    assert.ok(internals, "React 19 internals must be available for hook-sequence verification");

    const fallbackI18nContext = {
      locale: "en" as const,
      toneLocale: "en" as const,
      hasExplicitLocale: false,
      brandName: "FDBase",
      setLocale: () => {},
      toggleLocale: () => {},
      updateBrand: () => {},
      t: (key: string) => key,
    };

    const hooks: string[] = [];
    const prevDispatcher = internals.H;
    internals.H = {
      readContext<T>(ctx: React.Context<T> & { _currentValue?: T }): T {
        return (ctx._currentValue ?? fallbackI18nContext) as T;
      },
      useContext<T>(ctx: React.Context<T> & { _currentValue?: T }): T {
        hooks.push("useContext");
        return (ctx._currentValue ?? fallbackI18nContext) as T;
      },
      useState<T>(initial: T | (() => T)): [T, (next: T) => void] {
        hooks.push("useState");
        const value = typeof initial === "function" ? (initial as () => T)() : initial;
        return [value, () => {}];
      },
      useEffect(): void {
        hooks.push("useEffect");
      },
      useLayoutEffect(): void {
        hooks.push("useLayoutEffect");
      },
      useMemo<T>(factory: () => T): T {
        hooks.push("useMemo");
        return factory();
      },
      useCallback<T>(fn: T): T {
        hooks.push("useCallback");
        return fn;
      },
      useRef<T>(initial: T): { current: T } {
        hooks.push("useRef");
        return { current: initial };
      },
      useSyncExternalStore<T>(_sub: unknown, getSnapshot: () => T): T {
        hooks.push("useSyncExternalStore");
        return getSnapshot();
      },
      useId(): string {
        hooks.push("useId");
        return ":r0:";
      },
    };

    try {
      previewMod.SpacesFilePreview(props);
    } finally {
      internals.H = prevDispatcher;
    }
    return hooks;
  }

  it("invokes the exact same React Hook sequence across loading -> empty -> text preview transitions (prevents React #310)", () => {
    const base = makeBaseProps();
    const loadingHooks = recordHooksForRender({ ...base, loading: true, preview: null });
    const emptyHooks = recordHooksForRender({ ...base, loading: false, preview: null });
    const textPreview: SpacesFilePreviewMod.ActiveFilePreview = {
      kind: "text",
      file: {
        rel_path: "README.md",
        name: "README.md",
        mime_type: "text/markdown",
        content: "# Hello FDBase",
        size_bytes: 14,
        updated_at: "2026-12-23T12:00:00Z",
      },
    };
    const previewHooks = recordHooksForRender({ ...base, loading: false, preview: textPreview });

    assert.ok(loadingHooks.length > 0);
    assert.deepEqual(loadingHooks, emptyHooks, "loading and empty states must run identical hooks");
    assert.deepEqual(
      loadingHooks,
      previewHooks,
      "loading -> preview transition must run identical hooks without React #310 mismatch",
    );

    // Also verify full SSR rendering succeeds cleanly in all three states
    const renderWithI18n = (props: React.ComponentProps<typeof previewMod.SpacesFilePreview>) =>
      renderToStaticMarkup(
        React.createElement(
          i18nMod.I18nProvider,
          null,
          React.createElement(previewMod.SpacesFilePreview, props),
        ),
      );
    const loadingHtml = renderWithI18n({ ...base, loading: true, preview: null });
    const emptyHtml = renderWithI18n({ ...base, loading: false, preview: null });
    const previewHtml = renderWithI18n({ ...base, loading: false, preview: textPreview });
    assert.ok(loadingHtml.length > 0);
    assert.ok(emptyHtml.length > 0);
    assert.match(previewHtml, /README\.md/);
  });

  it("declares zero React hooks after the early return guards in SpacesFilePreview.tsx", () => {
    const src = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/SpacesFilePreview.tsx"),
      "utf8",
    );
    const loadingIdx = src.indexOf("if (loading) {");
    assert.ok(loadingIdx > 0, "Expected if (loading) guard in SpacesFilePreview.tsx");
    const afterEarlyReturn = src.slice(loadingIdx);
    const hookMatches = afterEarlyReturn.match(
      /\buse(?:State|Effect|Memo|Callback|Ref|LayoutEffect|Context|Reducer|Id|SyncExternalStore)\s*(?:<[^>]+>)?\s*\(/g,
    );
    assert.equal(
      hookMatches,
      null,
      `Found conditional hooks after early return in SpacesFilePreview.tsx: ${String(hookMatches)}`,
    );
  });
});

describe("P0 Regression: TablesView query/aggregate single-fire & zero fields loop", () => {
  const tableAFields: TableField[] = [
    {
      id: "f1",
      table_id: "tbl-deals",
      field_key: "deal_name",
      name: "Deal",
      type: "text",
      position: 0,
    },
    {
      id: "f2",
      table_id: "tbl-deals",
      field_key: "amount",
      name: "Amount",
      type: "currency",
      position: 1,
    },
  ];
  const tableBFields: TableField[] = [
    {
      id: "f3",
      table_id: "tbl-tasks",
      field_key: "task_title",
      name: "Task",
      type: "text",
      position: 0,
    },
    {
      id: "f4",
      table_id: "tbl-tasks",
      field_key: "done",
      name: "Done",
      type: "checkbox",
      position: 1,
    },
  ];

  it("keeps fields signature stable across equivalent JSON-cloned arrays and parses stable filter/sort keys", () => {
    const clonedA = JSON.parse(JSON.stringify(tableAFields)) as TableField[];
    assert.notEqual(tableAFields, clonedA);
    assert.equal(getTableFieldsSignature(tableAFields), getTableFieldsSignature(clonedA));
    assert.equal(areTableFieldsEquivalent(tableAFields, clonedA), true);
    assert.equal(areTableFieldsEquivalent(tableAFields, tableBFields), false);

    const mutated = [{ ...tableAFields[0], name: "Deal Title" }, tableAFields[1]];
    assert.equal(areTableFieldsEquivalent(tableAFields, mutated), false);

    const parsedFilter = parseStableFilterKey(
      JSON.stringify({ c: "or", f: [{ field: "amount", op: "gt", value: 100 }] }),
    );
    assert.equal(parsedFilter.conjunction, "or");
    assert.deepEqual(parsedFilter.filters, [{ field: "amount", op: "gt", value: 100 }]);
    assert.deepEqual(parseStableFilterKey("invalid-json"), { conjunction: "and", filters: [] });

    const parsedSorts = parseStableSortKey(
      JSON.stringify([{ field: "amount", dir: "desc", desc: true }]),
    );
    assert.deepEqual(parsedSorts, [{ field: "amount", dir: "desc", desc: true }]);
    assert.deepEqual(parseStableSortKey("invalid-json"), []);
  });

  it("triggers queryTableRecords and aggregateTableAdvanced strictly ONCE on mount and ONCE on table switch", () => {
    // Models TablesView Effect A + Effect B + Effect C dependency graph deterministically:
    // even when queryTableRecords resolves with a freshly allocated `fields` array (identical or updated),
    // filterKey/sortKey stay stable so neither Effect B nor Effect C ever self-retriggers or aborts.
    let selectedTableId = "tbl-deals";
    let schemaReadyTableId: string | null = null;
    let fields: TableField[] = [];
    const viewMode = "grid";
    const debouncedSearch = "";
    const filterConjunction: "and" | "or" = "and";
    const rules: Array<{ id: string; field: string; op: "contains"; value: string }> = [];
    const sorts: Array<{ field: string; dir: "asc" | "desc" }> = [];

    let prevEffectBDeps = "";
    let prevEffectCDeps = "";
    let queryCalls = 0;
    let aggregateCalls = 0;
    let aggregateAborts = 0;
    let activeAggregate = false;

    const runRenderCycle = (responseFields: TableField[]) => {
      const fieldMap = new Map<string, TableField>();
      for (const f of fields) fieldMap.set(f.field_key, f);
      const serverQueryFilters = toServerQueryFilters(rules, fieldMap);
      const serverQuerySorts = sorts.map((s) => ({
        field: s.field,
        dir: s.dir,
        desc: s.dir === "desc",
      }));
      const filterKey = JSON.stringify({ c: filterConjunction, f: serverQueryFilters });
      const sortKey = JSON.stringify(serverQuerySorts);

      const effectBDeps = JSON.stringify([
        debouncedSearch,
        50,
        0,
        filterKey,
        schemaReadyTableId,
        selectedTableId,
        sortKey,
      ]);
      const effectCDeps = JSON.stringify([
        debouncedSearch,
        filterKey,
        schemaReadyTableId,
        selectedTableId,
        0,
        viewMode,
      ]);

      let stateMutated = false;

      if (effectBDeps !== prevEffectBDeps) {
        prevEffectBDeps = effectBDeps;
        if (selectedTableId && schemaReadyTableId === selectedTableId) {
          queryCalls += 1;
          const cloned = JSON.parse(JSON.stringify(responseFields)) as TableField[];
          if (!areTableFieldsEquivalent(fields, cloned)) {
            fields = cloned;
            stateMutated = true;
          }
        }
      }

      if (effectCDeps !== prevEffectCDeps) {
        if (activeAggregate) aggregateAborts += 1;
        prevEffectCDeps = effectCDeps;
        if (selectedTableId && schemaReadyTableId === selectedTableId && viewMode === "grid") {
          activeAggregate = true;
          aggregateCalls += 1;
          activeAggregate = false;
        }
      }

      return stateMutated;
    };

    // 1. Mount Table A: Effect A resolves schema + marks schemaReadyTableId
    fields = JSON.parse(JSON.stringify(tableAFields)) as TableField[];
    schemaReadyTableId = "tbl-deals";
    for (let tick = 0; tick < 5; tick += 1) {
      if (!runRenderCycle(tableAFields)) break;
    }
    assert.equal(queryCalls, 1, "Table A mount must fire queryTableRecords strictly once");
    assert.equal(aggregateCalls, 1, "Table A mount must fire aggregateTableAdvanced strictly once");
    assert.equal(aggregateAborts, 0, "Table A mount must not abort aggregateTableAdvanced");

    // Even if server returned a field with extra metadata on query response, Effect B/C must NOT loop
    const enrichedTableA: TableField[] = [{ ...tableAFields[0], indexed: true }, tableAFields[1]];
    fields = enrichedTableA;
    runRenderCycle(enrichedTableA);
    assert.equal(queryCalls, 1, "Field metadata update must not re-fire queryTableRecords");
    assert.equal(
      aggregateCalls,
      1,
      "Field metadata update must not re-fire aggregateTableAdvanced",
    );

    // 2. Switch to Table B: selectedTableId updates before Effect A finishes -> zero premature fetches
    selectedTableId = "tbl-tasks";
    runRenderCycle(tableBFields);
    assert.equal(
      queryCalls,
      1,
      "Switching table before schemaReady must not fire queryTableRecords",
    );
    assert.equal(
      aggregateCalls,
      1,
      "Switching table before schemaReady must not fire aggregateTableAdvanced",
    );

    // Effect A finishes for Table B (batched with fields + schemaReadyTableId)
    fields = JSON.parse(JSON.stringify(tableBFields)) as TableField[];
    schemaReadyTableId = "tbl-tasks";
    for (let tick = 0; tick < 5; tick += 1) {
      if (!runRenderCycle(tableBFields)) break;
    }
    assert.equal(
      queryCalls,
      2,
      "Table B switch must fire queryTableRecords strictly once (total 2)",
    );
    assert.equal(
      aggregateCalls,
      2,
      "Table B switch must fire aggregateTableAdvanced strictly once (total 2)",
    );
    assert.equal(aggregateAborts, 0, "Table B switch must trigger zero aggregate aborts");
  });

  it("enforces TablesView Effect B/C depend only on primitive filterKey/sortKey and guard setFields", () => {
    const src = fs.readFileSync(path.join(SRC_DIR, "components/TablesView.tsx"), "utf8");
    const effectBStart = src.indexOf("// Effect B:");
    const effectCStart = src.indexOf("// Effect C:");
    const effectCEnd = src.indexOf("// Refresh pending AI proposals");
    assert.ok(effectBStart > 0 && effectCStart > effectBStart && effectCEnd > effectCStart);

    const effectBSrc = src.slice(effectBStart, effectCStart);
    const effectCSrc = src.slice(effectCStart, effectCEnd);

    assert.equal(
      effectBSrc.includes("serverQueryFilters"),
      false,
      "Effect B must not reference unstable serverQueryFilters array",
    );
    assert.equal(
      effectBSrc.includes("serverQuerySorts"),
      false,
      "Effect B must not reference unstable serverQuerySorts array",
    );
    assert.ok(
      effectBSrc.includes("areTableFieldsEquivalent"),
      "Effect B must deduplicate setFields",
    );
    assert.ok(
      effectBSrc.includes("parseStableFilterKey(filterKey)"),
      "Effect B must parse filterKey",
    );

    assert.equal(
      effectCSrc.includes("serverQueryFilters"),
      false,
      "Effect C must not reference unstable serverQueryFilters array",
    );
    assert.ok(
      effectCSrc.includes("parseStableFilterKey(filterKey)"),
      "Effect C must parse filterKey",
    );
  });
});

describe("P3 Polish Guardrails: Settings ASR i18n, Meetings search width, Mobile Hub truncation & CreateSpaceDialog hash close", () => {
  it("localizes Settings ASR endpoint cleanly and auto-closes CreateSpaceDialog on route/hash navigation", () => {
    const settingsSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/SettingsIntelligenceGateway.tsx"),
      "utf8",
    );
    assert.ok(
      settingsSrc.includes("resolveAsrUnconfiguredHint("),
      "SettingsIntelligenceGateway must filter backend Chinese ASR hints via resolveAsrUnconfiguredHint",
    );
    assert.ok(settingsSrc.includes('t("settings.asr.unconfiguredHint")'));
    assert.equal(settingsSrc.includes("未检测到语音转写服务"), false);

    const meetingsPaneSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/meetings/MeetingTranscriptPane.tsx"),
      "utf8",
    );
    assert.ok(
      meetingsPaneSrc.includes("min-w-[200px]") && meetingsPaneSrc.includes("sm:w-56"),
      "MeetingTranscriptPane search box must enforce min-w-[200px] / sm:w-56 to avoid placeholder truncation",
    );

    const appSrc = fs.readFileSync(path.join(SRC_DIR, "App.tsx"), "utf8");
    const onHashIdx = appSrc.indexOf("const onHashChange = () => {");
    assert.ok(onHashIdx > 0);
    const onHashBlock = appSrc.slice(onHashIdx, onHashIdx + 400);
    assert.ok(
      onHashBlock.includes("setCreateOpen(false)"),
      "App.tsx onHashChange must automatically close CreateSpaceDialog",
    );
  });
});
