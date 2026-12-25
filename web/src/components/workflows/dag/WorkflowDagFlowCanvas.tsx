import "@xyflow/react/dist/style.css";
import "./workflow-dag.css";

import {
  Background,
  MarkerType,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeTypes,
  type OnEdgesChange,
  type OnNodesChange,
} from "@xyflow/react";
import { LayoutGrid, Maximize2, PanelLeft, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import {
  apiWorkflowsStudio,
  type WorkflowEventCatalogItem,
  type WorkflowRunDetailV2,
} from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { pickLocalized, useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type {
  ChannelItem,
  TableSummary,
  WorkflowCredentialSummary,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
  WorkflowNodeCatalogItem,
} from "@/types";

import type { WorkflowDraft } from "../workflow-types";
import { WorkflowDagNodeCard, type WorkflowDagNodeData } from "./WorkflowDagNodeCard";
import { WorkflowNodeInspectorV2 } from "./WorkflowNodeInspectorV2";
import { DAG_DRAG_MIME, WorkflowNodePalette } from "./WorkflowNodePalette";
import { mergeNodeCatalog } from "./dag-builtin-catalog";
import {
  autoLayoutGraph,
  createDagNodeFromCatalog,
  extractLinearStepsFromGraph,
  TRIGGER_NODE_ID,
  wouldCreateCycle,
} from "./dag-compat";

export interface WorkflowDagFlowCanvasProps {
  spaceSlug: string;
  draft: WorkflowDraft;
  onChangeDraft: (updater: (prev: WorkflowDraft) => WorkflowDraft) => void;
  graph: WorkflowGraph;
  onChangeGraph: (updater: (prev: WorkflowGraph) => WorkflowGraph) => void;
  eventCatalog: WorkflowEventCatalogItem[];
  agents?: Array<{ id: string; name: string }>;
  channels: ChannelItem[];
  tables: TableSummary[];
  onWebhookRotated?: (workflowId: string, token: string) => void;
}

const NODE_TYPES: NodeTypes = { workflowNode: WorkflowDagNodeCard };
const EMPTY_SUBSCRIBE = () => () => {};

function WorkflowDagFlowInner({
  spaceSlug,
  draft,
  onChangeDraft,
  graph,
  onChangeGraph,
  eventCatalog,
  agents = [],
  channels,
  tables,
  onWebhookRotated,
}: WorkflowDagFlowCanvasProps) {
  const { toneLocale, t } = useI18n();
  const L = useCallback(
    (zh: string, en: string) => pickLocalized(toneLocale, zh, en),
    [toneLocale],
  );
  const rf = useReactFlow();

  const [paletteOpen, setPaletteOpen] = useState(true);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(TRIGGER_NODE_ID);
  const [remoteCatalog, setRemoteCatalog] = useState<WorkflowNodeCatalogItem[]>([]);
  const [credentials, setCredentials] = useState<WorkflowCredentialSummary[]>([]);
  const [credReloadTick, setCredReloadTick] = useState(0);
  const [partialRunningNodeId, setPartialRunningNodeId] = useState<string | null>(null);
  const [lastPartialRun, setLastPartialRun] = useState<WorkflowRunDetailV2 | null>(null);

  useEffect(() => {
    if (!spaceSlug) return;
    let active = true;
    void apiWorkflowsStudio
      .listWorkflowNodeCatalog(spaceSlug)
      .then((items) => active && setRemoteCatalog(items))
      .catch(() => active && setRemoteCatalog([]));
    return () => {
      active = false;
    };
  }, [spaceSlug]);

  useEffect(() => {
    if (!spaceSlug) return;
    let active = true;
    void apiWorkflowsStudio
      .listWorkflowCredentials(spaceSlug)
      .then((items) => active && setCredentials(items))
      .catch(() => active && setCredentials([]));
    return () => {
      active = false;
    };
  }, [spaceSlug, credReloadTick]);

  const catalog = useMemo(() => mergeNodeCatalog(remoteCatalog), [remoteCatalog]);

  const runStatusByNode = useMemo(() => {
    const map = new Map<string, { status: string; output?: unknown }>();
    for (const nr of lastPartialRun?.nodes || lastPartialRun?.node_runs || []) {
      const id = nr.node_id || nr.step_id;
      if (id) map.set(id, { status: nr.status, output: nr.output_json ?? nr.output });
    }
    return map;
  }, [lastPartialRun]);

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      if (nodeId === TRIGGER_NODE_ID) return;
      onChangeGraph((prev) => ({
        ...prev,
        nodes: prev.nodes.filter((n) => n.id !== nodeId),
        edges: prev.edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
      }));
      setSelectedNodeId((prev) => (prev === nodeId ? TRIGGER_NODE_ID : prev));
    },
    [onChangeGraph],
  );

  const handleRunToNode = useCallback(
    async (nodeId: string) => {
      setPartialRunningNodeId(nodeId);
      try {
        const pinMap: Record<string, unknown> = {};
        for (const n of graph.nodes) {
          if (n.pin_data !== undefined && n.pin_data !== null) pinMap[n.id] = n.pin_data;
        }
        const triggerPayload = draft.sample_trigger_event || { title: "Debug Run" };
        const run = draft.id
          ? await apiWorkflowsStudio.partialRunWorkflow(draft.id, {
              target_node_id: nodeId,
              base_run_id: lastPartialRun?.id,
              trigger_event: triggerPayload,
              pin_data: pinMap,
              graph,
            })
          : await apiWorkflowsStudio.dryRunWorkflowDraft(spaceSlug, {
              name: draft.name || "Draft",
              trigger_type: draft.trigger_type,
              trigger_config: draft.trigger_config,
              steps: extractLinearStepsFromGraph(graph),
              schema_version: 2,
              graph,
              pin_data: pinMap,
              trigger_event: triggerPayload,
            });
        setLastPartialRun(run);
        setSelectedNodeId(nodeId);
        toneToast.success(L("节点调试运行完成，可在右侧固定结果", "Node debug run finished"));
      } catch (err) {
        toneToast.error(formatHumanError(err, t).message);
      } finally {
        setPartialRunningNodeId(null);
      }
    },
    [L, draft, graph, lastPartialRun, spaceSlug, t],
  );

  const rfNodes = useMemo<Node<WorkflowDagNodeData>[]>(
    () =>
      (graph.nodes || []).map((n) => ({
        id: n.id,
        type: "workflowNode",
        position: n.position || { x: 80, y: 180 },
        selected: n.id === selectedNodeId,
        data: {
          node: n,
          toneLocale,
          runStatus: runStatusByNode.get(n.id)?.status,
          isPartialRunning: partialRunningNodeId === n.id,
          onRunToNode: handleRunToNode,
          onDeleteNode: handleDeleteNode,
        },
      })),
    [
      graph.nodes,
      selectedNodeId,
      toneLocale,
      runStatusByNode,
      partialRunningNodeId,
      handleRunToNode,
      handleDeleteNode,
    ],
  );

  const rfEdges = useMemo<Edge[]>(
    () =>
      (graph.edges || []).map((e) => {
        const targetRun = runStatusByNode.get(e.target)?.status;
        const isErrorEdge = e.source_handle === "error" || e.source_handle === "rejected";
        const cls = isErrorEdge
          ? "wf-dag-edge-error"
          : targetRun === "succeeded"
            ? "wf-dag-edge-taken"
            : targetRun === "skipped"
              ? "wf-dag-edge-skipped"
              : targetRun === "running"
                ? "wf-dag-edge-running"
                : undefined;
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.source_handle || "default",
          targetHandle: e.target_handle || "default",
          type: "smoothstep",
          className: cls,
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
          label: e.source_handle && e.source_handle !== "default" ? e.source_handle : undefined,
        };
      }),
    [graph.edges, runStatusByNode],
  );

  const onNodesChange: OnNodesChange<Node<WorkflowDagNodeData>> = useCallback(
    (changes) => {
      const applied = changes.applyTo(rfNodes);
      const posById = new Map(applied.map((n) => [n.id, n.position]));
      const remainingIds = new Set(applied.map((n) => n.id));
      for (const ch of changes) {
        if (ch.type === "select" && ch.selected) setSelectedNodeId(ch.id);
      }
      if (!changes.toArray().some((c) => c.type === "position" || c.type === "remove")) return;
      onChangeGraph((prev) => ({
        ...prev,
        nodes: prev.nodes
          .filter((n) => n.id === TRIGGER_NODE_ID || remainingIds.has(n.id))
          .map((n) => {
            const p = posById.get(n.id);
            return p ? { ...n, position: { x: Math.round(p.x), y: Math.round(p.y) } } : n;
          }),
        edges: prev.edges.filter(
          (e) =>
            (e.source === TRIGGER_NODE_ID || remainingIds.has(e.source)) &&
            (e.target === TRIGGER_NODE_ID || remainingIds.has(e.target)),
        ),
      }));
    },
    [rfNodes, onChangeGraph],
  );

  const onEdgesChange: OnEdgesChange<Edge> = useCallback(
    (changes) => {
      if (!changes.toArray().some((c) => c.type === "remove")) return;
      const alive = new Set(changes.applyTo(rfEdges).map((e) => e.id));
      onChangeGraph((prev) => ({ ...prev, edges: prev.edges.filter((e) => alive.has(e.id)) }));
    },
    [rfEdges, onChangeGraph],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      if (connection.target === TRIGGER_NODE_ID) {
        toneToast.error(L("不能连接到触发器入口", "Cannot connect back into Trigger"));
        return;
      }
      if (wouldCreateCycle(graph.edges, connection.source, connection.target)) {
        toneToast.error(
          L("该连线会形成闭环，请保持有向无环结构", "Connection would create a cycle"),
        );
        return;
      }
      const sourceHandle = connection.sourceHandle || "default";
      const targetHandle = connection.targetHandle || "default";
      if (
        graph.edges.some(
          (e) =>
            e.source === connection.source &&
            e.target === connection.target &&
            (e.source_handle || "default") === sourceHandle,
        )
      ) {
        return;
      }
      const edge: WorkflowEdge = {
        id: `e_${connection.source}_${sourceHandle}_${connection.target}`,
        source: connection.source,
        target: connection.target,
        source_handle: sourceHandle,
        target_handle: targetHandle,
      };
      onChangeGraph((prev) => ({ ...prev, edges: [...prev.edges, edge] }));
    },
    [L, graph.edges, onChangeGraph],
  );

  const addNodeToCanvas = useCallback(
    (item: WorkflowNodeCatalogItem, clientPos?: { x: number; y: number }) => {
      const flowPos = clientPos ? rf.screenToFlowPosition(clientPos) : undefined;
      let createdId = "";
      onChangeGraph((prev) => {
        const node = createDagNodeFromCatalog(item, prev.nodes, flowPos);
        createdId = node.id;
        return { ...prev, nodes: [...prev.nodes, node] };
      });
      if (createdId) setSelectedNodeId(createdId);
    },
    [onChangeGraph, rf],
  );

  const selectedNode: WorkflowNode = useMemo(
    () =>
      graph.nodes.find((n) => n.id === selectedNodeId) ??
      graph.nodes[0] ?? {
        id: TRIGGER_NODE_ID,
        name: "Trigger",
        type: "trigger",
        class: "root",
        position: { x: 60, y: 180 },
        config: {},
      },
    [graph.nodes, selectedNodeId],
  );

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-12">
      {paletteOpen && (
        <WorkflowNodePalette
          catalog={catalog}
          toneLocale={toneLocale}
          onAddNode={(item) => addNodeToCanvas(item)}
          className="max-h-[64vh] lg:col-span-3"
        />
      )}

      <div
        className={toneCn(
          "wf-dag-shell h-[560px] min-w-0",
          paletteOpen ? "lg:col-span-5" : "lg:col-span-8",
        )}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }}
        onDrop={(e) => {
          e.preventDefault();
          const raw = e.dataTransfer.getData(DAG_DRAG_MIME);
          if (!raw) return;
          try {
            addNodeToCanvas(JSON.parse(raw) as WorkflowNodeCatalogItem, {
              x: e.clientX,
              y: e.clientY,
            });
          } catch {
            // ignore malformed drag payload
          }
        }}
      >
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={NODE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={(_, node) => setSelectedNodeId(node.id)}
          fitView
          fitViewOptions={{ padding: 0.2 }}
          proOptions={{ hideAttribution: true }}
          deleteKeyCode={["Backspace", "Delete"]}
          minZoom={0.35}
          maxZoom={1.75}
        >
          <Background gap={20} size={1.2} color="var(--tone-border-strong)" />
          <MiniMap
            pannable
            zoomable
            nodeColor={() => "var(--tone-border-strong)"}
            maskColor="var(--tone-bg-muted)"
          />
          <Panel position="top-left">
            <div className="wf-dag-toolbar">
              <ToneButton
                size="icon-sm"
                variant={paletteOpen ? "secondary" : "ghost"}
                onClick={() => setPaletteOpen((v) => !v)}
                aria-label={L("切换节点面板", "Toggle node palette")}
                title={L("切换节点面板", "Toggle node palette")}
              >
                <PanelLeft className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
              <ToneButton
                size="icon-sm"
                variant="ghost"
                onClick={() => {
                  onChangeGraph((prev) => autoLayoutGraph(prev));
                  setTimeout(() => void rf.fitView({ padding: 0.2 }), 40);
                }}
                aria-label={L("自动整理画布布局", "Auto-layout graph")}
                title={L("自动整理画布布局", "Auto-layout graph")}
              >
                <LayoutGrid className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
              <ToneButton
                size="icon-sm"
                variant="ghost"
                onClick={() => void rf.zoomIn()}
                aria-label={L("放大画布", "Zoom in")}
                title={L("放大画布", "Zoom in")}
              >
                <ZoomIn className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
              <ToneButton
                size="icon-sm"
                variant="ghost"
                onClick={() => void rf.zoomOut()}
                aria-label={L("缩小画布", "Zoom out")}
                title={L("缩小画布", "Zoom out")}
              >
                <ZoomOut className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
              <ToneButton
                size="icon-sm"
                variant="ghost"
                onClick={() => void rf.fitView({ padding: 0.2 })}
                aria-label={L("自适应画布视野", "Fit view")}
                title={L("自适应画布视野", "Fit view")}
              >
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
            </div>
          </Panel>
          <Panel position="top-right">
            <div className="flex items-center gap-1.5">
              {draft.published_as_tool && (
                <ToneBadge tone="info" className="text-xs">
                  {t("workflows.mcp.toolBadge")}
                </ToneBadge>
              )}
              <ToneBadge tone="neutral" className="text-xs">
                {L(
                  `${graph.nodes.length} 节点 · ${graph.edges.length} 连线`,
                  `${graph.nodes.length} nodes · ${graph.edges.length} edges`,
                )}
              </ToneBadge>
            </div>
          </Panel>
        </ReactFlow>
      </div>

      <div className="min-w-0 max-h-[64vh] overflow-y-auto rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5 lg:col-span-4">
        <WorkflowNodeInspectorV2
          key={selectedNode.id}
          spaceSlug={spaceSlug}
          draft={draft}
          onChangeDraft={onChangeDraft}
          graph={graph}
          node={selectedNode}
          onUpdateNode={(patch) =>
            onChangeGraph((prev) => ({
              ...prev,
              nodes: prev.nodes.map((n) => (n.id === selectedNode.id ? { ...n, ...patch } : n)),
            }))
          }
          onUpdateConfig={(patch) =>
            onChangeGraph((prev) => ({
              ...prev,
              nodes: prev.nodes.map((n) =>
                n.id === selectedNode.id ? { ...n, config: { ...n.config, ...patch } } : n,
              ),
            }))
          }
          catalog={catalog}
          credentials={credentials}
          onCredentialsChanged={() => setCredReloadTick((v) => v + 1)}
          latestNodeOutput={runStatusByNode.get(selectedNode.id)?.output}
          eventCatalog={eventCatalog}
          agents={agents}
          channels={channels}
          tables={tables}
          onWebhookRotated={onWebhookRotated}
        />
      </div>
    </div>
  );
}

export function WorkflowDagFlowCanvas(props: WorkflowDagFlowCanvasProps) {
  const { toneLocale } = useI18n();
  const isMounted = useSyncExternalStore(
    EMPTY_SUBSCRIBE,
    () => true,
    () => false,
  );

  if (!isMounted) {
    return (
      <div
        data-slot="workflow-dag-ssr-placeholder"
        className="space-y-3 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-4"
      >
        <p className="text-xs font-medium text-[var(--tone-ink-muted)]">
          {pickLocalized(
            toneLocale,
            "正在初始化可视化编排画布...",
            "Initializing visual workflow canvas...",
          )}
        </p>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          <ToneSkeleton className="h-[460px] rounded-[var(--tone-radius-md)] lg:col-span-3" />
          <ToneSkeleton className="h-[460px] rounded-[var(--tone-radius-md)] lg:col-span-5" />
          <ToneSkeleton className="h-[460px] rounded-[var(--tone-radius-md)] lg:col-span-4" />
        </div>
      </div>
    );
  }

  return (
    <ReactFlowProvider>
      <WorkflowDagFlowInner {...props} />
    </ReactFlowProvider>
  );
}

export default WorkflowDagFlowCanvas;
