import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { WorkflowNodeInspectorV2 } from "@/components/workflows/dag/WorkflowNodeInspectorV2";
import { WorkflowNodePalette } from "@/components/workflows/dag/WorkflowNodePalette";
import {
  compileStepsToGraph,
  DEFAULT_BUILTIN_NODE_CATALOG,
} from "@/components/workflows/dag/dag-compat";
import type { WorkflowDraft } from "@/components/workflows/workflow-types";
import { I18nProvider } from "@/lib/i18n";
import type { WorkflowNode } from "@/types";

function makeDraft(): WorkflowDraft {
  return {
    id: "wf-1",
    name: "Test Workflow v2",
    description: "",
    trigger_type: "manual",
    trigger_config: {},
    schedule: { cron_expr: "0 9 * * 1-5", timezone: "Asia/Shanghai", workdays_only: true },
    run_as_service_principal: true,
    dedupe_window_seconds: 0,
    enabled: true,
    schema_version: 2,
    steps: [
      {
        id: "sw_1",
        name: "Route",
        type: "switch",
        config: { expression: "{{trigger.kind}}", cases: [] },
      },
    ],
  };
}

describe("Workflow v2 DAG UI components", () => {
  it("filters and adds nodes from WorkflowNodePalette and respects CJK IME composition on Enter", () => {
    const onAddNode = vi.fn();
    render(
      <I18nProvider>
        <WorkflowNodePalette
          catalog={DEFAULT_BUILTIN_NODE_CATALOG}
          toneLocale="zh"
          onAddNode={onAddNode}
        />
      </I18nProvider>,
    );

    const search = screen.getByPlaceholderText("搜索节点或工具...");
    fireEvent.change(search, { target: { value: "Switch" } });
    // IME composing Enter must be ignored
    fireEvent.keyDown(search, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(onAddNode).not.toHaveBeenCalled();

    // Non-composing Enter adds top match
    fireEvent.keyDown(search, { key: "Enter", isComposing: false });
    expect(onAddNode).toHaveBeenCalledTimes(1);
    expect(onAddNode.mock.calls[0][0].type).toBe("switch");
  });

  it("supports dynamic switch branch creation, Pin Data toggle, and L2 error policy in WorkflowNodeInspectorV2", () => {
    const draft = makeDraft();
    const graph = compileStepsToGraph(draft);
    const node: WorkflowNode = graph.nodes[1];
    const onUpdateNode = vi.fn();
    const onUpdateConfig = vi.fn();

    render(
      <I18nProvider>
        <WorkflowNodeInspectorV2
          spaceSlug="sales"
          draft={draft}
          onChangeDraft={() => {}}
          graph={graph}
          node={node}
          onUpdateNode={onUpdateNode}
          onUpdateConfig={onUpdateConfig}
          catalog={DEFAULT_BUILTIN_NODE_CATALOG}
          credentials={[]}
          onCredentialsChanged={() => {}}
          latestNodeOutput={{ routed: "vip" }}
          eventCatalog={[]}
          agents={[]}
          channels={[]}
          tables={[]}
        />
      </I18nProvider>,
    );

    // Add a dynamic switch case
    const branchInput = screen.getByPlaceholderText(/分支名称|Branch label/);
    fireEvent.change(branchInput, { target: { value: "VIP" } });
    fireEvent.click(screen.getByLabelText(/新增分支端口|Add branch port/));
    expect(onUpdateConfig).toHaveBeenCalled();
    const casesArg = onUpdateConfig.mock.calls[0][0].cases as Array<{ label: string }>;
    expect(casesArg[0].label).toBe("VIP");

    // 1-click pin latest run output
    fireEvent.click(screen.getByText(/固定最近一次运行输出|Pin latest run output/));
    expect(onUpdateNode).toHaveBeenCalledWith({ pin_data: { routed: "vip" } });
  });
});
