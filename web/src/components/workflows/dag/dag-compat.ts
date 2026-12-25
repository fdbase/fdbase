import type { WorkflowEventCatalogItem } from "@/lib/api-workflows-studio";
import type {
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
  WorkflowNodeCatalogItem,
  WorkflowNodeClass,
  WorkflowNodePosition,
} from "@/types";

import {
  STEP_TYPE_META,
  type VariableSuggestion,
  type WorkflowDraft,
  type WorkflowStepV2,
} from "../workflow-types";

export { DEFAULT_BUILTIN_NODE_CATALOG } from "./dag-builtin-catalog";

export const TRIGGER_NODE_ID = "__trigger__";

export interface NodeHandleSpec {
  id: string;
  labelZh: string;
  labelEn: string;
  tone: "neutral" | "success" | "warning" | "danger" | "info";
}

export function inferNodeClass(type: string): WorkflowNodeClass {
  switch (type) {
    case "trigger":
      return "root";
    case "condition":
    case "if_else":
    case "switch":
    case "llm_classify":
    case "approval_gate":
      return "branch";
    case "iteration":
    case "loop":
    case "sub_workflow":
      return "container";
    case "end":
    case "webhook_respond":
      return "response";
    default:
      return "executable";
  }
}

export function getNodeSourceHandles(node: WorkflowNode): NodeHandleSpec[] {
  const handles: NodeHandleSpec[] = [];
  const cfg = (node.config && typeof node.config === "object" ? node.config : {}) as Record<
    string,
    unknown
  >;

  switch (node.type) {
    case "end":
    case "webhook_respond":
      break;
    case "condition":
    case "if_else":
      handles.push(
        { id: "true", labelZh: "满足", labelEn: "True", tone: "success" },
        { id: "false", labelZh: "不满足", labelEn: "False", tone: "warning" },
      );
      break;
    case "approval_gate":
      handles.push(
        { id: "approved", labelZh: "通过", labelEn: "Approved", tone: "success" },
        { id: "rejected", labelZh: "拒绝", labelEn: "Rejected", tone: "danger" },
      );
      break;
    case "switch": {
      const cases = Array.isArray(cfg.cases) ? cfg.cases : [];
      cases.forEach((raw, idx) => {
        const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const rawId = String(c.id || c.key || `case_${idx + 1}`).trim();
        const handleId = rawId.startsWith("case_") ? rawId : `case_${rawId}`;
        const label = String(c.label || c.value || rawId);
        handles.push({ id: handleId, labelZh: label, labelEn: label, tone: "info" });
      });
      handles.push({ id: "default", labelZh: "默认", labelEn: "Default", tone: "neutral" });
      break;
    }
    case "llm_classify": {
      const cats = Array.isArray(cfg.categories) ? cfg.categories : [];
      cats.forEach((raw, idx) => {
        const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const rawId = String(c.id || c.key || `cat_${idx + 1}`).trim();
        const handleId = rawId.startsWith("case_") ? rawId : `case_${rawId}`;
        const label = String(c.label || rawId);
        handles.push({ id: handleId, labelZh: label, labelEn: label, tone: "info" });
      });
      handles.push({ id: "default", labelZh: "其他", labelEn: "Other", tone: "neutral" });
      break;
    }
    case "iteration":
    case "loop":
      handles.push(
        { id: "loop_body", labelZh: "循环体", labelEn: "Body", tone: "info" },
        { id: "done", labelZh: "完成后", labelEn: "Done", tone: "success" },
      );
      break;
    default:
      handles.push({ id: "default", labelZh: "输出", labelEn: "Out", tone: "neutral" });
      break;
  }

  if (
    node.type !== "trigger" &&
    (node.on_error === "error_branch" || node.error_policy?.strategy === "route_error_edge")
  ) {
    handles.push({ id: "error", labelZh: "异常", labelEn: "Error", tone: "danger" });
  }
  return handles;
}

export function compileStepsToGraph(
  draft: Pick<WorkflowDraft, "trigger_type" | "trigger_config" | "steps">,
): WorkflowGraph {
  const nodes: WorkflowNode[] = [
    {
      id: TRIGGER_NODE_ID,
      name: "Trigger",
      type: "trigger",
      class: "root",
      position: { x: 60, y: 180 },
      config: { trigger_type: draft.trigger_type || "manual", ...draft.trigger_config },
    },
  ];
  const edges: WorkflowEdge[] = [];
  const steps = Array.isArray(draft.steps) ? draft.steps : [];
  const normalizedIds = steps.map((st, idx) => (st.id || "").trim() || `${st.type}_${idx + 1}`);
  const stepIndexById = new Map<string, number>();
  normalizedIds.forEach((id, idx) => {
    if (!stepIndexById.has(id)) stepIndexById.set(id, idx);
  });

  steps.forEach((st, idx) => {
    const nodeId = normalizedIds[idx];
    const meta = STEP_TYPE_META[st.type];
    const cfg = st.config && typeof st.config === "object" ? { ...st.config } : {};
    const node: WorkflowNode = {
      id: nodeId,
      name: st.name || meta?.labelEn || st.type,
      type: st.type,
      class: inferNodeClass(st.type),
      position: { x: 60 + (idx + 1) * 310, y: 180 },
      config: cfg,
    };
    if (typeof st.max_retries === "number" && st.max_retries > 0) {
      node.retry = {
        max_retries: st.max_retries,
        backoff_ms: typeof st.retry_backoff_ms === "number" ? st.retry_backoff_ms : 1000,
      };
    }
    nodes.push(node);
  });

  if (normalizedIds.length > 0) {
    edges.push({
      id: `e_${TRIGGER_NODE_ID}_${normalizedIds[0]}`,
      source: TRIGGER_NODE_ID,
      target: normalizedIds[0],
      source_handle: "default",
      target_handle: "default",
    });
  }

  steps.forEach((st, idx) => {
    const fromId = normalizedIds[idx];
    const nextId = normalizedIds[idx + 1];
    const cfg = (st.config && typeof st.config === "object" ? st.config : {}) as Record<
      string,
      unknown
    >;

    if (st.type === "condition") {
      if (nextId) {
        edges.push({
          id: `e_${fromId}_true_${nextId}`,
          source: fromId,
          target: nextId,
          source_handle: "true",
          target_handle: "default",
        });
      }
      const onFalse = String(cfg.on_false || "stop");
      if (onFalse === "skip_next" && normalizedIds[idx + 2]) {
        edges.push({
          id: `e_${fromId}_false_${normalizedIds[idx + 2]}`,
          source: fromId,
          target: normalizedIds[idx + 2],
          source_handle: "false",
          target_handle: "default",
        });
      } else if (onFalse === "jump") {
        const jumpKey = String(cfg.jump_to_step_id || cfg.jump_step_id || "").trim();
        const jumpIdx = stepIndexById.get(jumpKey);
        if (jumpIdx !== undefined && jumpIdx > idx) {
          edges.push({
            id: `e_${fromId}_false_${normalizedIds[jumpIdx]}`,
            source: fromId,
            target: normalizedIds[jumpIdx],
            source_handle: "false",
            target_handle: "default",
          });
        }
      } else if (onFalse === "continue" && nextId) {
        edges.push({
          id: `e_${fromId}_false_${nextId}`,
          source: fromId,
          target: nextId,
          source_handle: "false",
          target_handle: "default",
        });
      }
      return;
    }

    if (st.type === "approval_gate") {
      if (nextId) {
        edges.push({
          id: `e_${fromId}_approved_${nextId}`,
          source: fromId,
          target: nextId,
          source_handle: "approved",
          target_handle: "default",
        });
      }
      return;
    }

    if (nextId) {
      edges.push({
        id: `e_${fromId}_${nextId}`,
        source: fromId,
        target: nextId,
        source_handle: "default",
        target_handle: "default",
      });
    }
  });

  return { schema_version: 2, nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } };
}

export function extractLinearStepsFromGraph(graph: WorkflowGraph): WorkflowStepV2[] {
  const execNodes = (graph.nodes || []).filter(
    (n) => n.id !== TRIGGER_NODE_ID && n.type !== "trigger",
  );
  if (execNodes.length === 0) return [];
  const nodeMap = new Map(execNodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of execNodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of graph.edges || []) {
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      outgoing.get(e.source)!.push(e.target);
      inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
    }
  }
  const queue = execNodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y)
    .map((n) => n.id);
  const ordered: WorkflowNode[] = [];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodeMap.get(id);
    if (node) ordered.push(node);
    for (const next of outgoing.get(id) || []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg <= 0 && !visited.has(next)) queue.push(next);
    }
  }
  for (const n of execNodes) {
    if (!visited.has(n.id)) ordered.push(n);
  }
  return ordered.map((n) => ({
    id: n.id,
    name: n.name,
    type: n.type,
    config: n.config ? { ...n.config } : {},
    ...(n.retry ? { max_retries: n.retry.max_retries, retry_backoff_ms: n.retry.backoff_ms } : {}),
  }));
}

export function wouldCreateCycle(
  edges: ReadonlyArray<WorkflowEdge>,
  source: string,
  target: string,
): boolean {
  if (!source || !target) return false;
  if (source === target) return true;
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.source);
    if (list) list.push(e.target);
    else adj.set(e.source, [e.target]);
  }
  const visited = new Set<string>();
  const stack = [target];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr === source) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const nxt of adj.get(curr) || []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  return false;
}

export function autoLayoutGraph(graph: WorkflowGraph): WorkflowGraph {
  const nodes = graph.nodes || [];
  const edges = graph.edges || [];
  if (nodes.length === 0) return graph;
  const incomingCount = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of nodes) {
    incomingCount.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of edges) {
    if (outgoing.has(e.source) && incomingCount.has(e.target)) {
      outgoing.get(e.source)!.push(e.target);
      incomingCount.set(e.target, (incomingCount.get(e.target) ?? 0) + 1);
    }
  }
  const depth = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((incomingCount.get(n.id) ?? 0) === 0) {
      depth.set(n.id, n.type === "trigger" ? 0 : 1);
      queue.push(n.id);
    }
  }
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const currDepth = depth.get(curr) ?? 0;
    for (const next of outgoing.get(curr) || []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, currDepth + 1));
      const rem = (incomingCount.get(next) ?? 1) - 1;
      incomingCount.set(next, rem);
      if (rem <= 0) queue.push(next);
    }
  }
  const lanesByDepth = new Map<number, string[]>();
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 1;
    const lane = lanesByDepth.get(d) || [];
    lane.push(n.id);
    lanesByDepth.set(d, lane);
  }
  const nextPos = new Map<string, WorkflowNodePosition>();
  for (const [d, ids] of lanesByDepth.entries()) {
    ids.forEach((id, laneIdx) => {
      nextPos.set(id, { x: 60 + d * 310, y: 80 + laneIdx * 180 });
    });
  }
  return {
    ...graph,
    nodes: nodes.map((n) => ({ ...n, position: nextPos.get(n.id) ?? n.position })),
  };
}

export function createDagNodeFromCatalog(
  item: WorkflowNodeCatalogItem,
  existingNodes: ReadonlyArray<WorkflowNode>,
  position?: WorkflowNodePosition,
): WorkflowNode {
  const existingIds = new Set(existingNodes.map((n) => n.id));
  const baseSlug = (item.tool_name || item.type || "node")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28);
  let seq = existingNodes.length + 1;
  let id = `${baseSlug || "node"}_${seq}`;
  while (existingIds.has(id)) {
    seq += 1;
    id = `${baseSlug || "node"}_${seq}`;
  }
  const baseConfig = item.default_config
    ? (JSON.parse(JSON.stringify(item.default_config)) as Record<string, unknown>)
    : {};
  if (item.tool_name && !baseConfig.tool_name) baseConfig.tool_name = item.tool_name;
  const fallbackPos: WorkflowNodePosition = position ?? {
    x: 120 + (existingNodes.length % 4) * 280,
    y: 140 + Math.floor(existingNodes.length / 4) * 170,
  };
  return {
    id,
    name: item.name_zh || item.name || item.type,
    type: item.type || "tool",
    class: item.class ?? inferNodeClass(item.type || "tool"),
    position: fallbackPos,
    config: baseConfig,
  };
}

export function buildDagUpstreamVariables(
  graph: WorkflowGraph,
  nodeId: string,
  triggerType: string,
  triggerConfig: Record<string, unknown>,
  eventCatalog: WorkflowEventCatalogItem[],
  sampleEvent?: Record<string, unknown>,
): VariableSuggestion[] {
  const items: VariableSuggestion[] = [
    { token: "{{trigger}}", label: "trigger (Full JSON)", source: "trigger" },
  ];
  if (triggerType === "event") {
    const evType = String(triggerConfig.event_type || "");
    const match = eventCatalog.find((e) => e.event_type === evType);
    if (match) {
      for (const f of match.fields) {
        items.push({ token: `{{trigger.${f.path}}}`, label: `trigger.${f.path}`, source: "event" });
      }
    }
  } else if (sampleEvent) {
    for (const k of Object.keys(sampleEvent).slice(0, 8)) {
      items.push({ token: `{{trigger.${k}}}`, label: `trigger.${k}`, source: triggerType });
    }
  }

  const incomingMap = new Map<string, string[]>();
  for (const e of graph.edges || []) {
    const list = incomingMap.get(e.target);
    if (list) list.push(e.source);
    else incomingMap.set(e.target, [e.source]);
  }
  const ancestors = new Set<string>();
  const queue = [...(incomingMap.get(nodeId) || [])];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (ancestors.has(curr) || curr === nodeId) continue;
    ancestors.add(curr);
    for (const prev of incomingMap.get(curr) || []) {
      if (!ancestors.has(prev)) queue.push(prev);
    }
  }

  for (const n of graph.nodes || []) {
    if (!ancestors.has(n.id) || n.id === TRIGGER_NODE_ID || n.type === "trigger") continue;
    const refId = n.id;
    switch (n.type) {
      case "kb_search":
        items.push(
          { token: `{{nodes.${refId}.summary}}`, label: `${refId}.summary`, source: n.type },
          { token: `{{nodes.${refId}.hits}}`, label: `${refId}.hits`, source: n.type },
        );
        break;
      case "agent_prompt":
        items.push({
          token: `{{nodes.${refId}.assistant_output}}`,
          label: `${refId}.assistant_output`,
          source: n.type,
        });
        break;
      case "llm_chat":
        items.push(
          { token: `{{nodes.${refId}.text}}`, label: `${refId}.text`, source: n.type },
          { token: `{{nodes.${refId}.content}}`, label: `${refId}.content`, source: n.type },
        );
        break;
      case "llm_classify":
        items.push(
          {
            token: `{{nodes.${refId}.category_id}}`,
            label: `${refId}.category_id`,
            source: n.type,
          },
          { token: `{{nodes.${refId}.handle}}`, label: `${refId}.handle`, source: n.type },
        );
        break;
      case "llm_extract":
        items.push({
          token: `{{nodes.${refId}.data}}`,
          label: `${refId}.data`,
          source: n.type,
        });
        break;
      case "http_webhook":
      case "http_request":
        items.push(
          {
            token: `{{nodes.${refId}.status_code}}`,
            label: `${refId}.status_code`,
            source: n.type,
          },
          { token: `{{nodes.${refId}.body}}`, label: `${refId}.body`, source: n.type },
          {
            token: `{{nodes.${refId}.response_body}}`,
            label: `${refId}.response_body`,
            source: n.type,
          },
          { token: `{{nodes.${refId}.headers}}`, label: `${refId}.headers`, source: n.type },
        );
        break;
      case "table_upsert":
        items.push({
          token: `{{nodes.${refId}.record_id}}`,
          label: `${refId}.record_id`,
          source: n.type,
        });
        break;
      case "condition":
      case "if_else":
        items.push({
          token: `{{nodes.${refId}.matched}}`,
          label: `${refId}.matched`,
          source: n.type,
        });
        break;
      case "iteration":
      case "loop":
        items.push(
          { token: "{{loop.item}}", label: "loop.item", source: n.type },
          { token: "{{loop.index}}", label: "loop.index", source: n.type },
        );
        break;
      default:
        items.push({ token: `{{nodes.${refId}}}`, label: refId, source: n.type });
        break;
    }
  }
  return items;
}
