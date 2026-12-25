import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { OntologyActionExecuteResponse, OntologyQueryResponse } from "@/api/ontology";
import { L1ToneBlockView } from "@/shell/L1ToneBlockView";
import { ToneChartBlock } from "@/shell/tone-blocks-charts";
import { ToneDataGridBlock, ToneMetricStrip } from "@/shell/tone-blocks-interactive";
import type { ToneBlockRuntime } from "@/shell/tone-blocks-shared";
import {
  MAX_TONE_BLOCK_DEPTH,
  TONE_BLOCKS_SCHEMA_VERSION_V1,
  type ToneIRNode,
  type ValidatedToneIRDocument,
  validateToneIRProps,
} from "@/shell/tone-ir";
import {
  ONTOLOGY_CACHE_MAX_ENTRIES,
  invalidateToneIROntologyCache,
  useToneIROntologyRuntime,
} from "@/shell/tone-ir-ontology";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function wrapWithAccessCounter<T extends object>(
  target: T,
  counts: Map<string, number>,
  prefix = "",
): T {
  const cache = new WeakMap<object, object>();
  const wrap = <U extends object>(obj: U, path: string): U => {
    const existing = cache.get(obj);
    if (existing) return existing as U;
    const proxy = new Proxy(obj, {
      get(t, prop, receiver) {
        const val = Reflect.get(t, prop, receiver);
        if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(t, prop)) {
          const fullPath = path ? `${path}.${prop}` : prop;
          counts.set(fullPath, (counts.get(fullPath) ?? 0) + 1);
          if (val !== null && typeof val === "object") {
            return wrap(val as object, fullPath);
          }
        }
        return val;
      },
    });
    cache.set(obj, proxy);
    return proxy;
  };
  return wrap(target, prefix);
}

describe("Phase 0 Tone IR frontend optimizations", () => {
  describe("1 & 2. Memoization stability in L1ToneBlockView, ToneChartBlock, ToneMetricStrip, and ToneDataGridBlock", () => {
    it("preserves stable runtime/resolver across unrelated parent re-renders in L1ToneBlockView", () => {
      const resolveDataset = vi.fn((source: string) => {
        if (source === "sales_data") {
          return [
            { fld_month: "Jan", fld_rev: 120 },
            { fld_month: "Feb", fld_rev: 240 },
          ];
        }
        return undefined;
      });

      const doc: ValidatedToneIRDocument = {
        schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
        title: "Initial",
        description: "",
        blockCount: 3,
        nodes: [
          {
            id: "grid-1",
            type: "DataGridBlock",
            title: "Sales Grid",
            binding: { dataSource: "sales_data" },
            columns: [
              { field_key: "fld_month", label: "Month" },
              { field_key: "fld_rev", label: "Revenue" },
            ],
          },
          {
            id: "chart-1",
            type: "ChartBlock",
            title: "Sales Chart",
            chart: { chart_type: "Bar" },
            binding: { dataSource: "sales_data", x_field_key: "fld_month", y_field_key: "fld_rev" },
          },
          {
            id: "kpi-1",
            type: "MetricStrip",
            title: "Sales KPI",
            binding: {
              dataSource: "sales_data",
              metrics: [{ label: "Total", field_key: "fld_rev", aggregate: "sum" }],
            },
          },
        ],
      };

      const { rerender } = render(
        <L1ToneBlockView doc={doc} title="V1" locale="en" resolveDataset={resolveDataset} />,
      );

      expect(screen.getByText("360")).toBeTruthy();
      expect(resolveDataset).toHaveBeenCalledTimes(3);

      // Re-render parent with unrelated prop change: child memoized blocks must not re-run resolveDataset
      rerender(
        <L1ToneBlockView doc={doc} title="V2" locale="en" resolveDataset={resolveDataset} />,
      );
      rerender(
        <L1ToneBlockView doc={doc} title="V3" locale="en" resolveDataset={resolveDataset} />,
      );

      expect(resolveDataset).toHaveBeenCalledTimes(3);
    });

    it("memoizes ToneChartBlock and ToneMetricStrip derived calculations when dataset inputs stay unchanged", () => {
      const resolveDataset = vi.fn(() => [
        { fld_label: "Q1", fld_amount: 100 },
        { fld_label: "Q2", fld_amount: 250 },
      ]);
      const chartNode: ToneIRNode = {
        id: "c-1",
        type: "ChartBlock",
        chart: { chart_type: "Donut" },
        binding: { source: "rev", x_field_key: "fld_label", y_field_key: "fld_amount" },
      };
      const metricNode: ToneIRNode = {
        id: "m-1",
        type: "MetricStrip",
        binding: {
          source: "rev",
          metrics: [{ label: "Sum", field_key: "fld_amount", aggregate: "sum" }],
        },
      };

      const runtimeEn: ToneBlockRuntime = { locale: "en", isZh: false, resolveDataset };
      const runtimeZh: ToneBlockRuntime = { locale: "zh-CN", isZh: true, resolveDataset };

      const { rerender } = render(
        <>
          <ToneChartBlock node={chartNode} heading="Revenue" runtime={runtimeEn} />
          <ToneMetricStrip node={metricNode} nodeKey="m-1" runtime={runtimeEn} />
        </>,
      );

      expect(resolveDataset).toHaveBeenCalledTimes(2);
      expect(screen.getAllByText("350").length).toBeGreaterThanOrEqual(2);

      // New runtime object with different locale but identical resolveDataset/datasets:
      // internal useMemo must NOT re-invoke resolveDataset.
      rerender(
        <>
          <ToneChartBlock node={chartNode} heading="Revenue" runtime={runtimeZh} />
          <ToneMetricStrip node={metricNode} nodeKey="m-1" runtime={runtimeZh} />
        </>,
      );

      expect(resolveDataset).toHaveBeenCalledTimes(2);
    });
  });

  describe("3. Lightweight virtualization in ToneDataGridBlock", () => {
    function buildGridNode(rowCount: number): ToneIRNode {
      return {
        id: "big-grid",
        type: "DataGridBlock",
        title: "Orders",
        columns: ["Code", "Amount"],
        rows: Array.from({ length: rowCount }, (_, i) => [
          `ROW-${String(i).padStart(3, "0")}`,
          (i + 1) * 10,
        ]),
      };
    }

    const baseRuntime: ToneBlockRuntime = { locale: "en", isZh: false };

    it("renders <= 50 rows identically without virtualization spacers", () => {
      const { container } = render(
        <ToneDataGridBlock node={buildGridNode(50)} nodeKey="g-50" runtime={baseRuntime} />,
      );

      const table = container.querySelector("table")!;
      expect(table.getAttribute("data-virtualized")).toBeNull();
      expect(container.querySelectorAll("[data-virtual-spacer]")).toHaveLength(0);
      expect(container.querySelectorAll("tbody tr")).toHaveLength(50);
      expect(screen.getByText("ROW-000")).toBeTruthy();
      expect(screen.getByText("ROW-049")).toBeTruthy();
    });

    it("virtualizes > 50 rows with overscan, accessible row indices, scroll updates, and filter/sort reset", () => {
      const { container } = render(
        <ToneDataGridBlock node={buildGridNode(200)} nodeKey="g-200" runtime={baseRuntime} />,
      );

      const table = container.querySelector("table")!;
      expect(table.getAttribute("data-virtualized")).toBe("true");
      expect(table.getAttribute("aria-rowcount")).toBe("201");

      const initialDataRows = container.querySelectorAll("tbody tr:not([data-virtual-spacer])");
      expect(initialDataRows.length).toBeGreaterThan(0);
      expect(initialDataRows.length).toBeLessThan(40);
      expect(screen.getByText("ROW-000")).toBeTruthy();
      expect(screen.queryByText("ROW-199")).toBeNull();

      const bottomSpacer = container.querySelector('[data-virtual-spacer="bottom"]');
      expect(bottomSpacer).toBeTruthy();
      expect(bottomSpacer?.getAttribute("aria-hidden")).toBe("true");

      // Scroll down to row ~100 (100 * 36px = 3600px)
      const scrollContainer = container.querySelector(
        '[data-virtual-scroll-container="true"]',
      ) as HTMLElement;
      expect(scrollContainer).toBeTruthy();
      Object.defineProperty(scrollContainer, "scrollTop", { value: 3600, writable: true });
      fireEvent.scroll(scrollContainer);

      expect(screen.getByText("ROW-100")).toBeTruthy();
      const row100 = screen.getByText("ROW-100").closest("tr")!;
      expect(row100.getAttribute("aria-rowindex")).toBe("102");
      expect(screen.queryByText("ROW-000")).toBeNull();
      expect(container.querySelector('[data-virtual-spacer="top"]')).toBeTruthy();
      expect(container.querySelector('[data-virtual-spacer="bottom"]')).toBeTruthy();

      // Filtering down to <= 50 rows exits virtualization cleanly and renders matching rows
      const searchInput = screen.getByRole("searchbox");
      fireEvent.change(searchInput, { target: { value: "ROW-199" } });

      expect(table.getAttribute("data-virtualized")).toBeNull();
      expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
      expect(screen.getByText("ROW-199")).toBeTruthy();

      // Clearing filter and sorting descending brings ROW-199 to top of virtualized window
      fireEvent.change(searchInput, { target: { value: "" } });
      const codeSortBtn = screen.getByRole("button", { name: "Code" });
      fireEvent.click(codeSortBtn); // asc
      fireEvent.click(codeSortBtn); // desc
      expect(screen.getByText("ROW-199")).toBeTruthy();
      expect(screen.queryByText("ROW-000")).toBeNull();
    });
  });

  describe("4. Single-pass validateToneIRProps", () => {
    it("traverses each AST property at most once (single pass) while enforcing full schema + XSS checks", () => {
      const rawDoc = {
        render_tier: "l1_block",
        tone_ir: {
          schema_version: TONE_BLOCKS_SCHEMA_VERSION_V1,
          title: "Ops Dashboard",
          description: "Live overview",
          root: {
            id: "root-1",
            type: "AppPage",
            title: "Main Page",
            children: [
              {
                id: "grid-1",
                type: "DataGridBlock",
                title: "Orders",
                binding: {
                  ontology_uri: "ontology://trade/sales_order",
                  field_keys: ["fld_order_no", "fld_status"],
                  columns: [{ field_key: "fld_order_no", label: "Order No" }],
                },
                props: {
                  nested: {
                    x_field_key: "fld_date",
                    chart_type: "Bar",
                    meta_label: "Safe label",
                  },
                },
                items: [{ label: "Alpha", value: 42 }],
                scope: ["read:orders"],
              },
              {
                id: "act-1",
                type: "ExportDocButton",
                title: "Export",
                action: {
                  action_uri: "action://trade/export_pdf",
                  paper_size: "A4",
                  note: "Clean note",
                },
              },
            ],
          },
        },
      };

      const counts = new Map<string, number>();
      const proxied = wrapWithAccessCounter(rawDoc, counts);
      const res = validateToneIRProps(proxied);
      expect(res.ok).toBe(true);
      expect(res.doc?.blockCount).toBe(3);

      // Verify single-pass traversal: leaf properties are never visited twice
      for (const path of [
        "render_tier",
        "tone_ir.root.children.0.title",
        "tone_ir.root.children.0.binding.ontology_uri",
        "tone_ir.root.children.0.binding.columns.0.label",
        "tone_ir.root.children.0.props.nested.meta_label",
        "tone_ir.root.children.0.items.0.label",
        "tone_ir.root.children.0.scope.0",
        "tone_ir.root.children.1.action.paper_size",
        "tone_ir.root.children.1.action.note",
      ]) {
        expect(counts.get(path), `expected single read for ${path}`).toBe(1);
      }
    });

    it("blocks XSS payloads in wrapper siblings, binding objects, chart/action extras, non-string field overrides, and deep nesting", () => {
      const xssCases: Array<{ name: string; doc: unknown }> = [
        {
          name: "wrapper sibling before tone_ir",
          doc: {
            evil: "<script>alert(1)</script>",
            tone_ir: { blocks: [{ type: "MetricStrip" }] },
          },
        },
        {
          name: "wrapper sibling after tone_ir",
          doc: { tone_ir: { blocks: [{ type: "MetricStrip" }] }, trailing: "javascript:alert(1)" },
        },
        {
          name: "doc sibling after root",
          doc: { root: { type: "AppPage" }, extra: "data:text/html,<b>x</b>" },
        },
        {
          name: "binding column label XSS",
          doc: {
            blocks: [
              {
                type: "DataGridBlock",
                binding: { columns: [{ field_key: "fld_ok", label: "<svg onload=alert(1)>" }] },
              },
            ],
          },
        },
        {
          name: "binding non-string field_key object XSS",
          doc: {
            blocks: [
              {
                type: "DataGridBlock",
                binding: { field_key: { nested: "<iframe src=x>" } },
              },
            ],
          },
        },
        {
          name: "props non-string chart_type object XSS",
          doc: {
            blocks: [
              {
                type: "ChartBlock",
                props: { chart_type: { bad: "btn onclick=alert(1)" } },
              },
            ],
          },
        },
        {
          name: "chart extra field XSS",
          doc: {
            blocks: [
              {
                type: "ChartBlock",
                chart: { chart_type: "Bar", subtitle: "vbscript:msgbox(1)" },
              },
            ],
          },
        },
        {
          name: "action extra field XSS",
          doc: {
            blocks: [
              {
                type: "ExportDocButton",
                action: { paper_size: "A4", note: "<object data=x>" },
              },
            ],
          },
        },
        {
          name: "deeply nested props key XSS",
          doc: {
            blocks: [
              {
                type: "MetricStrip",
                props: { inner: { "<script>x()</script>": "ok" } },
              },
            ],
          },
        },
      ];

      for (const tc of xssCases) {
        const res = validateToneIRProps(tc.doc);
        expect(res.ok, `expected rejection for ${tc.name}`).toBe(false);
      }

      let deepExtra: Record<string, unknown> = { ok: "x" };
      for (let i = 0; i < MAX_TONE_BLOCK_DEPTH + 10; i += 1) {
        deepExtra = { next: deepExtra };
      }
      const deepRes = validateToneIRProps({ root: { type: "AppPage", extra: deepExtra } });
      expect(deepRes.ok).toBe(false);
    });
  });

  describe("5. Non-straggler incremental hydration, in-flight dedup, and bounded TTL/revision cache", () => {
    const TWO_BINDINGS_NODES: ReadonlyArray<ToneIRNode> = [
      {
        id: "fast-grid",
        type: "DataGridBlock",
        binding: { ontology_uri: "ontology://trade/fast_orders" },
      },
      {
        id: "slow-grid",
        type: "DataGridBlock",
        binding: { ontology_uri: "ontology://trade/slow_customers" },
      },
    ];

    function RuntimeProbe({
      nodes,
      spaceSlug = "sales",
      queryFn,
      executeFn,
      revision,
      cacheTtlMs,
    }: {
      nodes: ReadonlyArray<ToneIRNode>;
      spaceSlug?: string;
      queryFn: (
        req: { space_slug: string; namespace: string; object_type: string; limit?: number },
        opts?: { signal?: AbortSignal },
      ) => Promise<OntologyQueryResponse>;
      executeFn?: (req: {
        space_slug: string;
        namespace: string;
        action_type: string;
        params: Record<string, unknown>;
        dry_run?: boolean;
      }) => Promise<OntologyActionExecuteResponse>;
      revision?: number;
      cacheTtlMs?: number;
    }) {
      const rt = useToneIROntologyRuntime(nodes, {
        spaceSlug,
        locale: "en",
        queryFn: queryFn as never,
        executeFn: executeFn as never,
        revision,
        cacheTtlMs,
      });
      const fast = rt.bindingsByUri["ontology://trade/fast_orders"];
      const slow = rt.bindingsByUri["ontology://trade/slow_customers"];
      return (
        <div>
          <span data-testid="fast-status">{fast?.status ?? "none"}</span>
          <span data-testid="fast-first">{String(fast?.items[0]?.properties.order_no ?? "")}</span>
          <span data-testid="slow-status">{slow?.status ?? "none"}</span>
          <span data-testid="slow-first">{String(slow?.items[0]?.properties.name ?? "")}</span>
          {executeFn ? (
            <button
              type="button"
              onClick={() =>
                void rt.executeNodeAction(
                  "act-1",
                  {
                    uri: "action://trade/approve_order",
                    namespace: "trade",
                    actionType: "approve_order",
                  },
                  { id: "ord-1" },
                )
              }
            >
              Run Action
            </button>
          ) : null}
        </div>
      );
    }

    it("hydrates fast bindings immediately without waiting for slow stragglers", async () => {
      const fastDef = createDeferred<OntologyQueryResponse>();
      const slowDef = createDeferred<OntologyQueryResponse>();

      const queryFn = vi.fn((req: { object_type: string }) => {
        if (req.object_type === "fast_orders") return fastDef.promise;
        return slowDef.promise;
      });

      render(<RuntimeProbe nodes={TWO_BINDINGS_NODES} queryFn={queryFn} />);

      await waitFor(() => {
        expect(screen.getByTestId("fast-status").textContent).toBe("loading");
        expect(screen.getByTestId("slow-status").textContent).toBe("loading");
      });

      // Resolve ONLY fast_orders while slow_customers is still pending
      await act(async () => {
        fastDef.resolve({
          items: [{ id: "o1", properties: { order_no: "SO-FAST-1" } }],
          total: 1,
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId("fast-status").textContent).toBe("ready");
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-FAST-1");
      });
      // Slow binding is still loading and did NOT block fast_orders
      expect(screen.getByTestId("slow-status").textContent).toBe("loading");

      // Now reject slow_customers: fast_orders must remain ready
      await act(async () => {
        slowDef.reject(new Error("timeout"));
      });

      await waitFor(() => {
        expect(screen.getByTestId("slow-status").textContent).toBe("error");
      });
      expect(screen.getByTestId("fast-status").textContent).toBe("ready");
      expect(screen.getByTestId("fast-first").textContent).toBe("SO-FAST-1");
    });

    it("deduplicates identical in-flight queries and preserves shared fetch if one subscriber unmounts", async () => {
      const singleNode: ReadonlyArray<ToneIRNode> = [TWO_BINDINGS_NODES[0]!];
      const def = createDeferred<OntologyQueryResponse>();
      let capturedSignal: AbortSignal | undefined;

      const queryFn = vi.fn((_req: unknown, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return def.promise;
      });

      function DualMount() {
        const [showFirst, setShowFirst] = useState(true);
        return (
          <div>
            <button type="button" onClick={() => setShowFirst(false)}>
              Hide First
            </button>
            {showFirst ? <RuntimeProbe nodes={singleNode} queryFn={queryFn} /> : null}
            <RuntimeProbe nodes={singleNode} queryFn={queryFn} />
          </div>
        );
      }

      const { unmount } = render(<DualMount />);

      await waitFor(() => {
        expect(queryFn).toHaveBeenCalledTimes(1);
      });

      // Unmount first subscriber while in flight: shared request must NOT abort
      fireEvent.click(screen.getByRole("button", { name: "Hide First" }));
      expect(capturedSignal?.aborted).toBe(false);

      await act(async () => {
        def.resolve({
          items: [{ id: "o1", properties: { order_no: "SO-DEDUP-1" } }],
          total: 1,
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-DEDUP-1");
      });
      expect(queryFn).toHaveBeenCalledTimes(1);
      unmount();

      // When sole subscriber unmounts while in-flight, shared request IS aborted
      const def2 = createDeferred<OntologyQueryResponse>();
      let secondSignal: AbortSignal | undefined;
      const queryFn2 = vi.fn((_req: unknown, opts?: { signal?: AbortSignal }) => {
        secondSignal = opts?.signal;
        return def2.promise;
      });
      const mounted = render(<RuntimeProbe nodes={singleNode} queryFn={queryFn2} />);
      await waitFor(() => {
        expect(queryFn2).toHaveBeenCalledTimes(1);
      });
      mounted.unmount();
      expect(secondSignal?.aborted).toBe(true);
    });

    it("serves bounded TTL cache hits and invalidates on revision bump, manual invalidation, or succeeded action", async () => {
      const singleNode: ReadonlyArray<ToneIRNode> = [TWO_BINDINGS_NODES[0]!];
      let callNum = 0;
      const queryFn = vi.fn(async () => {
        callNum += 1;
        return {
          items: [{ id: `o-${callNum}`, properties: { order_no: `SO-REV-${callNum}` } }],
          total: 1,
        };
      });
      const executeFn = vi.fn(async () => ({
        status: "succeeded" as const,
        effects_applied: 1,
      }));

      // 1. Initial fetch populates cache
      const first = render(
        <RuntimeProbe
          nodes={singleNode}
          queryFn={queryFn}
          executeFn={executeFn}
          cacheTtlMs={5000}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-REV-1");
      });
      expect(queryFn).toHaveBeenCalledTimes(1);
      first.unmount();

      // 2. Remount within TTL hits cache without issuing a network request
      const second = render(
        <RuntimeProbe
          nodes={singleNode}
          queryFn={queryFn}
          executeFn={executeFn}
          revision={0}
          cacheTtlMs={5000}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-REV-1");
      });
      expect(queryFn).toHaveBeenCalledTimes(1);

      // 3. Revision bump bypasses/invalidates cache and refetches
      second.rerender(
        <RuntimeProbe
          nodes={singleNode}
          queryFn={queryFn}
          executeFn={executeFn}
          revision={1}
          cacheTtlMs={5000}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-REV-2");
      });
      expect(queryFn).toHaveBeenCalledTimes(2);

      // 4. Succeeded action invalidates space cache AND immediately refreshes mounted runtime
      fireEvent.click(screen.getByRole("button", { name: "Run Action" }));
      await waitFor(() => {
        expect(executeFn).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-REV-3");
      });
      expect(queryFn).toHaveBeenCalledTimes(3);
      second.unmount();

      // Remounting within TTL hits the freshly refreshed SO-REV-3 cache entry (still 3 calls)
      const third = render(
        <RuntimeProbe nodes={singleNode} queryFn={queryFn} revision={1} cacheTtlMs={5000} />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-REV-3");
      });
      expect(queryFn).toHaveBeenCalledTimes(3);
      third.unmount();

      // 5. Explicit invalidateToneIROntologyCache forces refetch
      invalidateToneIROntologyCache("sales", queryFn as never);
      const fourth = render(
        <RuntimeProbe nodes={singleNode} queryFn={queryFn} revision={1} cacheTtlMs={5000} />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-REV-4");
      });
      expect(queryFn).toHaveBeenCalledTimes(4);
      fourth.unmount();

      // 6. Short TTL expiration forces refetch once expired
      const shortTtlNode: ReadonlyArray<ToneIRNode> = [
        {
          id: "ttl-grid",
          type: "DataGridBlock",
          binding: { ontology_uri: "ontology://trade/fast_orders" },
        },
      ];
      let ttlCalls = 0;
      const ttlQueryFn = vi.fn(async () => {
        ttlCalls += 1;
        return {
          items: [{ id: `t-${ttlCalls}`, properties: { order_no: `SO-TTL-${ttlCalls}` } }],
          total: 1,
        };
      });
      const ttlFirst = render(
        <RuntimeProbe nodes={shortTtlNode} queryFn={ttlQueryFn} cacheTtlMs={15} />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-TTL-1");
      });
      ttlFirst.unmount();
      await new Promise((r) => setTimeout(r, 25));
      const ttlSecond = render(
        <RuntimeProbe nodes={shortTtlNode} queryFn={ttlQueryFn} cacheTtlMs={15} />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("fast-first").textContent).toBe("SO-TTL-2");
      });
      expect(ttlQueryFn).toHaveBeenCalledTimes(2);
      ttlSecond.unmount();

      // 7. Bounded cache eviction: filling > ONTOLOGY_CACHE_MAX_ENTRIES evicts oldest entry
      const boundedNodes: ToneIRNode[] = Array.from(
        { length: ONTOLOGY_CACHE_MAX_ENTRIES + 4 },
        (_, i) => ({
          id: `n-${i}`,
          type: "DataGridBlock",
          binding: { ontology_uri: `ontology://trade/obj_${i}` },
        }),
      );
      const boundedQueryFn = vi.fn(async (req: { object_type: string }) => ({
        items: [{ id: req.object_type, properties: { name: req.object_type } }],
        total: 1,
      }));
      const fullRender = render(
        <RuntimeProbe nodes={boundedNodes} queryFn={boundedQueryFn} cacheTtlMs={60_000} />,
      );
      await waitFor(() => {
        expect(boundedQueryFn).toHaveBeenCalledTimes(ONTOLOGY_CACHE_MAX_ENTRIES + 4);
      });
      fullRender.unmount();

      // The very first entry (obj_0) should have been evicted; re-mounting it must refetch
      const evictedRender = render(
        <RuntimeProbe nodes={[boundedNodes[0]!]} queryFn={boundedQueryFn} cacheTtlMs={60_000} />,
      );
      await waitFor(() => {
        expect(boundedQueryFn).toHaveBeenCalledTimes(ONTOLOGY_CACHE_MAX_ENTRIES + 5);
      });
      evictedRender.unmount();
    });
  });
});
