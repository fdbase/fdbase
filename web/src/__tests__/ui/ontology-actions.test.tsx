import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OntologyActionTypeDef, OntologyObjectTypeDef } from "@/api/ontology";
import { OntologyActionsTab } from "@/components/ontology/OntologyActionsTab";
import { OntologyObjectExplorerTab } from "@/components/ontology/OntologyObjectExplorerTab";
import { I18nProvider } from "@/lib/i18n";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.localStorage.clear();
});

const SAMPLE_ACTIONS: ReadonlyArray<OntologyActionTypeDef> = [
  {
    id: "request_special_discount",
    displayName: { en: "Request Special Discount", "zh-CN": "申请特批折扣" },
    description: "Apply a commercial discount with conditional human approval",
    riskLevel: "high",
    parameters: [
      {
        name: "order_id",
        displayName: { en: "Order ID", "zh-CN": "订单编号" },
        type: "text",
        required: true,
      },
      {
        name: "discount_pct",
        displayName: { en: "Discount (%)", "zh-CN": "折扣比例" },
        type: "percent",
        required: true,
      },
    ],
    hitl: { requireApprovalWhen: "params.discount_pct > 15", approverRoles: ["admin"] },
    effects: [{ kind: "mutate_object", objectType: "sales_order" }],
  },
  {
    id: "approve_refund",
    displayName: { en: "Approve Refund", "zh-CN": "审批退款" },
    description: "Issue a customer refund",
    riskLevel: "medium",
    parameters: [
      {
        name: "refund_id",
        displayName: { en: "Refund ID", "zh-CN": "退款单号" },
        type: "text",
        required: true,
      },
    ],
    effects: [{ kind: "mutate_object", objectType: "refund" }],
  },
];

const SAMPLE_OBJECTS: ReadonlyArray<OntologyObjectTypeDef> = [
  {
    id: "sales_order",
    displayName: { en: "Sales Order", "zh-CN": "销售订单" },
    backing: { kind: "native_table", tableSlug: "sales_orders" },
    titleProperty: "order_no",
    properties: [
      {
        key: "order_no",
        displayName: { en: "Order No", "zh-CN": "订单编号" },
        type: "text",
        required: true,
      },
    ],
  },
  {
    id: "customer",
    displayName: { en: "Customer", "zh-CN": "客户档案" },
    backing: { kind: "external_projection", connector: "erp_mock", sourceTable: "erp_customers" },
    titleProperty: "customer_code",
    properties: [
      {
        key: "customer_code",
        displayName: { en: "Customer Code", "zh-CN": "客户编码" },
        type: "text",
        required: true,
      },
    ],
  },
];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function StatefulActionsHarness({ onNavigateUri }: { onNavigateUri?: (uri: string) => void }) {
  const [selectedId, setSelectedId] = useState("request_special_discount");
  return (
    <I18nProvider>
      <OntologyActionsTab
        spaceSlug="sales"
        namespace="trade"
        actionTypes={SAMPLE_ACTIONS}
        selectedActionId={selectedId}
        onSelectActionId={setSelectedId}
        onNavigateUri={onNavigateUri}
      />
    </I18nProvider>
  );
}

function StatefulExplorerHarness() {
  const [selectedId, setSelectedId] = useState("sales_order");
  return (
    <I18nProvider>
      <OntologyObjectExplorerTab
        spaceSlug="sales"
        namespace="trade"
        objectTypes={SAMPLE_OBJECTS}
        linkTypes={[]}
        selectedObjectId={selectedId}
        onSelectObjectId={setSelectedId}
      />
    </I18nProvider>
  );
}

describe("OntologyActionsTab & OntologyObjectExplorerTab real DOM interactions", () => {
  it("submits user-entered parameters AND audit reason to execute endpoint and renders approval CTA", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const onNavigateUri = vi.fn();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      capturedRequests.push({ url, body });
      return new Response(
        JSON.stringify({
          status: "pending_approval",
          approval_id: "apr-777",
          execution_id: "exec-42",
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    render(<StatefulActionsHarness onNavigateUri={onNavigateUri} />);

    // Wait for async locale chunk to load so i18n-backed labels (e.g. Change note) are rendered
    const reasonInput = await screen.findByLabelText(/Change note/i);
    const orderInput = screen.getByLabelText(/Order ID/i);
    const discountInput = screen.getByLabelText(/Discount/i);

    fireEvent.change(orderInput, { target: { value: "SO-2026-88" } });
    fireEvent.change(discountInput, { target: { value: "22" } });
    fireEvent.change(reasonInput, {
      target: { value: "Strategic Q4 enterprise renewal approved by VP" },
    });

    const executeBtn = screen.getByRole("button", { name: /Execute Action/i });
    fireEvent.click(executeBtn);

    await waitFor(() => {
      expect(capturedRequests).toHaveLength(1);
    });

    expect(capturedRequests[0].url).toBe(
      "/api/v1/ontology/spaces/sales/namespaces/trade/actions/request_special_discount/execute",
    );
    expect(capturedRequests[0].body).toEqual({
      parameters: {
        order_id: "SO-2026-88",
        discount_pct: 22,
      },
      dry_run: false,
      reason: "Strategic Q4 enterprise renewal approved by VP",
    });

    const openApprovalsBtn = await screen.findByRole("button", { name: /Open Approvals/i });
    fireEvent.click(openApprovalsBtn);
    expect(onNavigateUri).toHaveBeenCalledWith("fdb://sales/approvals/approval/apr-777");
  });

  it("aborts in-flight action request when switching actions and prevents stale response from polluting new action", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const deferred = createDeferred<Response>();
    let capturedSignal: AbortSignal | undefined;

    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return deferred.promise;
    }) as typeof fetch;

    render(<StatefulActionsHarness />);

    const executeBtn = await screen.findByRole("button", { name: /Execute Action/i });
    fireEvent.click(executeBtn);

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    // Switch to Action B while Action A is still in flight
    fireEvent.click(screen.getByRole("button", { name: /Approve Refund/i }));

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true);
    });

    // Late resolution from Action A must be ignored and must not pollute Action B
    deferred.resolve(
      new Response(JSON.stringify({ status: "succeeded", execution_id: "stale-exec" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Approve Refund/i })).toBeTruthy();
    });
    expect(screen.queryByText(/stale-exec/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Execute Action/i }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("aborts in-flight object preview query when switching object types in OntologyObjectExplorerTab", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const deferred = createDeferred<Response>();
    let capturedSignal: AbortSignal | undefined;

    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return deferred.promise;
    }) as typeof fetch;

    render(<StatefulExplorerHarness />);

    const runQueryBtn = await screen.findByRole("button", { name: /Run query|Preview/i });
    fireEvent.click(runQueryBtn);

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    // Switch to Customer object while Sales Order query is still pending
    fireEvent.click(screen.getByRole("button", { name: /Customer/i }));

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true);
    });

    // Stale Sales Order rows arriving late must never appear in Customer preview
    deferred.resolve(
      new Response(
        JSON.stringify({
          items: [{ id: "ord-stale", properties: { order_no: "STALE-SO-999" } }],
          total: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Customer/i })).toBeTruthy();
    });
    expect(screen.queryByText("STALE-SO-999")).toBeNull();
  });
});
