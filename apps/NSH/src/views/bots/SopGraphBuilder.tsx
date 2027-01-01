/**
 * SopGraphBuilder — Self-contained visual + JSON bidirectional SOP workflow editor
 * for `core.bots` autonomous duty triggers (`apps/NSH`).
 *
 * Adheres strictly to NSH v0.12 & Tone UI rules:
 * - PascalCase native primitives (`<View>`, `<Text>`, `<If>`, `<Each>`, `<Button>`, `<Input>`),
 * - Zero props destructuring,
 * - Independent `signal("")` per controlled input with CJK IME `onCompositionChange` guard,
 * - Conditional mounting via `<If when={...}>` (zero `display:none`),
 * - Tone UI 90/9/1 color restraint, >=12px typography, 440–480px side-drawer safe layout,
 * - Full parity with `server/crates/fdbase-mod-bots/src/trigger_domain.rs` SopGraph contract.
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  G2,
  MOTION,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";

/* ── Exported Contract Types ─────────────────────────────────────────── */

export type SopBuilderFlowRole =
  | "sequence"
  | "dependency"
  | "failure"
  | "switch"
  | "trigger";

export interface SopBuilderNode {
  step: number;
  title: string;
  kind?: "step" | "trigger" | string;
  tool?: string;
  tools?: string[];
  subtitle?: string;
}

export interface SopBuilderWire {
  from_step: number;
  to_step: number;
  class?: string;
  flow_role?: SopBuilderFlowRole;
}

export interface SopBuilderDoc {
  nodes: SopBuilderNode[];
  wires: SopBuilderWire[];
}

export type SopNodeRuntimeState =
  | "idle"
  | "running"
  | "pending_approval"
  | "done"
  | "failed";

export interface SopGraphBuilderProps {
  value: string;
  onChange: (nextJson: string) => void;
  triggerLabel?: string;
  allowedTools?: readonly string[];
  runtimeStates?: Record<number, SopNodeRuntimeState>;
  readOnly?: boolean;
  locale?: "zh-CN" | "en";
}

export interface SopParseResult {
  ok: boolean;
  doc: SopBuilderDoc | null;
  error: string | null;
  hasEdgesKey: boolean;
}

export type SopValidationIssueCode =
  | "empty_nodes"
  | "no_executable_step"
  | "invalid_step"
  | "empty_title"
  | "duplicate_step"
  | "invalid_wire"
  | "dangling_wire"
  | "self_loop"
  | "invalid_flow_role"
  | "cycle"
  | "isolated_node"
  | "forbidden_tool"
  | "unauthorized_tool";

export interface SopValidationIssue {
  code: SopValidationIssueCode;
  step?: number;
  tool?: string;
  message: string;
}

export interface SopValidationResult {
  valid: boolean;
  stepCount: number;
  issues: SopValidationIssue[];
}

/* ── Constants & Security Guard (parity with trigger_domain.rs) ──────── */

const VALID_FLOW_ROLES: ReadonlySet<string> = new Set<SopBuilderFlowRole>([
  "sequence",
  "dependency",
  "failure",
  "switch",
  "trigger",
]);

const EDITABLE_FLOW_ROLES: readonly SopBuilderFlowRole[] = [
  "sequence",
  "switch",
  "failure",
  "dependency",
];

const FORBIDDEN_EXACT_TOOLS: ReadonlySet<string> = new Set([
  "run_shell",
  "shell",
  "bash",
  "sh",
  "zsh",
  "cmd",
  "powershell",
  "exec",
  "exec_command",
  "execute_command",
  "file_write",
  "file_edit",
  "file_delete",
  "write_file",
  "edit_file",
  "delete_file",
  "fs_write",
  "fs_edit",
  "fs_delete",
]);

const FORBIDDEN_TOOL_PREFIXES: readonly string[] = [
  "host_",
  "local_",
  "os_",
  "shell_",
  "fs_",
];

function isForbiddenSopTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (!lower) return true;
  if (FORBIDDEN_EXACT_TOOLS.has(lower)) return true;
  return FORBIDDEN_TOOL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function extractNodeTools(node: SopBuilderNode): string[] {
  const found: string[] = [];
  const pushUnique = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed && !found.includes(trimmed)) {
      found.push(trimmed);
    }
  };

  if (typeof node.tool === "string" && node.tool.trim()) {
    pushUnique(node.tool);
  }
  if (Array.isArray(node.tools)) {
    for (const item of node.tools) {
      if (typeof item === "string" && item.trim()) {
        pushUnique(item);
      }
    }
  }
  if (typeof node.subtitle === "string" && node.subtitle.trim()) {
    const tokens = node.subtitle.split(/\s+/);
    for (const token of tokens) {
      const cleaned = token.replace(/^[,;.()]+|[,;.()]+$/g, "");
      if (cleaned.startsWith("tool:")) {
        pushUnique(cleaned.slice(5));
      } else if (cleaned.startsWith("tools:")) {
        for (const item of cleaned.slice(6).split(",")) {
          pushUnique(item);
        }
      }
    }
  }
  return found;
}

/* ── Exported Pure Functions ─────────────────────────────────────────── */

export function buildDefaultSopDoc(triggerLabel?: string): SopBuilderDoc {
  const trimmedTrigger = (triggerLabel ?? "").trim();
  return {
    nodes: [
      {
        step: 1,
        title: "检索知识库",
        kind: "step",
        subtitle: trimmedTrigger
          ? `由「${trimmedTrigger}」触发后检索相关资料`
          : "检索相关文档与上下文",
      },
      {
        step: 2,
        title: "总结汇报",
        kind: "step",
        subtitle: "提炼要点并输出结构化结论",
      },
    ],
    wires: [
      {
        from_step: 1,
        to_step: 2,
        class: "flow",
        flow_role: "sequence",
      },
    ],
  };
}

export function parseSopJsonSafe(raw: string): SopParseResult {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      doc: null,
      error: "SOP JSON 内容为空，请添加步骤或套用默认模板",
      hasEdgesKey: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      doc: null,
      error: `JSON 语法错误：${detail}`,
      hasEdgesKey: false,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      doc: null,
      error: "SOP JSON 根节点必须是对象（包含 nodes 与 wires）",
      hasEdgesKey: false,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if ("edges" in obj) {
    return {
      ok: false,
      doc: null,
      error: "请使用 wires 替代 edges",
      hasEdgesKey: true,
    };
  }

  if (!Array.isArray(obj.nodes)) {
    return {
      ok: false,
      doc: null,
      error: "sop_graph_json.nodes 必须是数组",
      hasEdgesKey: false,
    };
  }

  if (obj.wires !== undefined && !Array.isArray(obj.wires)) {
    return {
      ok: false,
      doc: null,
      error: "sop_graph_json.wires 必须是数组",
      hasEdgesKey: false,
    };
  }

  const nodes: SopBuilderNode[] = [];
  for (let i = 0; i < obj.nodes.length; i += 1) {
    const item = obj.nodes[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        doc: null,
        error: `nodes[${i}] 必须是对象`,
        hasEdgesKey: false,
      };
    }
    const rec = item as Record<string, unknown>;
    const stepVal = typeof rec.step === "number" ? rec.step : Number.NaN;
    const titleVal = typeof rec.title === "string" ? rec.title : "";
    const node: SopBuilderNode = {
      step: stepVal,
      title: titleVal,
    };
    if (typeof rec.kind === "string" && rec.kind.trim()) {
      node.kind = rec.kind.trim();
    }
    if (typeof rec.tool === "string" && rec.tool.trim()) {
      node.tool = rec.tool.trim();
    }
    if (Array.isArray(rec.tools)) {
      const cleanedTools = rec.tools
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim());
      if (cleanedTools.length > 0) {
        node.tools = cleanedTools;
      }
    }
    if (typeof rec.subtitle === "string" && rec.subtitle.trim()) {
      node.subtitle = rec.subtitle;
    }
    nodes.push(node);
  }

  const wiresRaw = Array.isArray(obj.wires) ? obj.wires : [];
  const wires: SopBuilderWire[] = [];
  for (let i = 0; i < wiresRaw.length; i += 1) {
    const item = wiresRaw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        doc: null,
        error: `wires[${i}] 必须是对象`,
        hasEdgesKey: false,
      };
    }
    const rec = item as Record<string, unknown>;
    const wire: SopBuilderWire = {
      from_step: typeof rec.from_step === "number" ? rec.from_step : Number.NaN,
      to_step: typeof rec.to_step === "number" ? rec.to_step : Number.NaN,
    };
    if (typeof rec.class === "string" && rec.class.trim()) {
      wire.class = rec.class.trim();
    }
    if (typeof rec.flow_role === "string" && rec.flow_role.trim()) {
      wire.flow_role = rec.flow_role.trim() as SopBuilderFlowRole;
    }
    wires.push(wire);
  }

  return {
    ok: true,
    doc: { nodes, wires },
    error: null,
    hasEdgesKey: false,
  };
}

export function validateSopDoc(
  doc: SopBuilderDoc,
  allowedTools?: readonly string[],
): SopValidationResult {
  const issues: SopValidationIssue[] = [];
  const nodes = Array.isArray(doc?.nodes) ? doc.nodes : [];
  const wires = Array.isArray(doc?.wires) ? doc.wires : [];

  if (nodes.length === 0) {
    issues.push({
      code: "empty_nodes",
      message: "至少需要包含 1 个可执行步骤",
    });
    return { valid: false, stepCount: 0, issues };
  }

  const stepIds = new Set<number>();
  let executableSteps = 0;

  for (const node of nodes) {
    const validInt =
      typeof node.step === "number" &&
      Number.isInteger(node.step) &&
      node.step >= 0;
    if (!validInt) {
      issues.push({
        code: "invalid_step",
        message: "每个节点必须定义非负整数 step 序号",
      });
      continue;
    }

    if (stepIds.has(node.step)) {
      issues.push({
        code: "duplicate_step",
        step: node.step,
        message: `步骤序号 #${node.step} 重复`,
      });
    } else {
      stepIds.add(node.step);
    }

    if (!node.title || !node.title.trim()) {
      issues.push({
        code: "empty_title",
        step: node.step,
        message: `步骤 #${node.step} 标题不能为空`,
      });
    }

    if ((node.kind ?? "step") !== "trigger") {
      executableSteps += 1;
    }
  }

  if (executableSteps === 0) {
    issues.push({
      code: "no_executable_step",
      message: "至少需要包含 1 个类型为 step 的可执行步骤",
    });
  }

  const inDegree = new Map<number, number>();
  const flowAdj = new Map<number, number[]>();
  const undirectedAdj = new Map<number, number[]>();
  for (const id of stepIds) {
    inDegree.set(id, 0);
    flowAdj.set(id, []);
    undirectedAdj.set(id, []);
  }

  for (const wire of wires) {
    const validFrom =
      typeof wire.from_step === "number" &&
      Number.isInteger(wire.from_step) &&
      wire.from_step >= 0;
    const validTo =
      typeof wire.to_step === "number" &&
      Number.isInteger(wire.to_step) &&
      wire.to_step >= 0;

    if (!validFrom || !validTo) {
      issues.push({
        code: "invalid_wire",
        message: "每条连线必须定义整数 from_step 与 to_step",
      });
      continue;
    }

    if (!stepIds.has(wire.from_step) || !stepIds.has(wire.to_step)) {
      issues.push({
        code: "dangling_wire",
        step: wire.from_step,
        message: `连线 #${wire.from_step} → #${wire.to_step} 引用了不存在的步骤`,
      });
      continue;
    }

    if (wire.from_step === wire.to_step) {
      issues.push({
        code: "self_loop",
        step: wire.from_step,
        message: `步骤 #${wire.from_step} 存在自环连线`,
      });
      continue;
    }

    if (wire.flow_role !== undefined && !VALID_FLOW_ROLES.has(wire.flow_role)) {
      issues.push({
        code: "invalid_flow_role",
        step: wire.to_step,
        message: `连线 #${wire.from_step} → #${wire.to_step} 的 flow_role「${wire.flow_role}」无效`,
      });
    }

    const wireClass = wire.class ?? "flow";
    if (wireClass === "flow" && wire.flow_role !== "failure") {
      flowAdj.get(wire.from_step)?.push(wire.to_step);
      inDegree.set(wire.to_step, (inDegree.get(wire.to_step) ?? 0) + 1);
    }
    undirectedAdj.get(wire.from_step)?.push(wire.to_step);
    undirectedAdj.get(wire.to_step)?.push(wire.from_step);
  }

  // 1. Cycle detection (Kahn's algorithm on non-failure flow wires)
  if (stepIds.size > 0) {
    const queue: number[] = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(id);
    }
    let visited = 0;
    while (queue.length > 0) {
      const curr = queue.shift()!;
      visited += 1;
      for (const next of flowAdj.get(curr) ?? []) {
        const nextDeg = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) queue.push(next);
      }
    }
    if (visited < stepIds.size) {
      const cyclicSteps = [...inDegree.entries()]
        .filter(([, deg]) => deg > 0)
        .map(([id]) => id)
        .sort((a, b) => a - b);
      issues.push({
        code: "cycle",
        step: cyclicSteps[0],
        message: `检测到循环依赖，涉及步骤：${cyclicSteps.map((s) => `#${s}`).join("、")}`,
      });
    }
  }

  // 2. Isolated / disconnected node check
  if (stepIds.size > 1) {
    const sortedIds = [...stepIds].sort((a, b) => a - b);
    const start = sortedIds[0];
    const seen = new Set<number>([start]);
    const bfs: number[] = [start];
    while (bfs.length > 0) {
      const curr = bfs.shift()!;
      for (const next of undirectedAdj.get(curr) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          bfs.push(next);
        }
      }
    }
    if (seen.size < stepIds.size) {
      const isolated = sortedIds.filter((id) => !seen.has(id));
      issues.push({
        code: "isolated_node",
        step: isolated[0],
        message: `检测到孤立节点（未连接到流程），涉及步骤：${isolated.map((s) => `#${s}`).join("、")}`,
      });
    }
  }

  // 3. Tool security & whitelist check
  const allowedSet =
    allowedTools !== undefined ? new Set(allowedTools.map((t) => t.trim())) : null;

  for (const node of nodes) {
    const refs = extractNodeTools(node);
    for (const toolName of refs) {
      if (isForbiddenSopTool(toolName)) {
        issues.push({
          code: "forbidden_tool",
          step: node.step,
          tool: toolName,
          message: `步骤 #${node.step} 使用了禁用的宿主机工具「${toolName}」`,
        });
      } else if (allowedSet !== null && !allowedSet.has(toolName)) {
        issues.push({
          code: "unauthorized_tool",
          step: node.step,
          tool: toolName,
          message: `步骤 #${node.step} 使用了未授权工具「${toolName}」（不在当前白名单中）`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    stepCount: executableSteps,
    issues,
  };
}

/* ── Internal Helpers ────────────────────────────────────────────────── */

function serializeSopDoc(doc: SopBuilderDoc): string {
  return JSON.stringify(doc, null, 2);
}

function flowRoleLabel(role: SopBuilderFlowRole, isEn: boolean): string {
  if (isEn) {
    switch (role) {
      case "sequence":
        return "Sequence";
      case "switch":
        return "Switch";
      case "failure":
        return "Fallback";
      case "dependency":
        return "Dependency";
      case "trigger":
        return "Trigger";
    }
  }
  switch (role) {
    case "sequence":
      return "顺序执行";
    case "switch":
      return "条件分支";
    case "failure":
      return "失败兜底";
    case "dependency":
      return "依赖等待";
    case "trigger":
      return "触发源";
  }
}

function flowRoleBadgeTone(role: SopBuilderFlowRole): ToneBadgeTone {
  switch (role) {
    case "failure":
      return "warning";
    case "switch":
      return "accent";
    default:
      return "neutral";
  }
}

function runtimeStateMeta(
  state: SopNodeRuntimeState,
  isEn: boolean,
): { label: string; tone: ToneBadgeTone } {
  switch (state) {
    case "running":
      return { label: isEn ? "Running" : "运行中", tone: "accent" };
    case "pending_approval":
      return { label: isEn ? "Pending Approval" : "待审批", tone: "warning" };
    case "done":
      return { label: isEn ? "Done" : "已完成", tone: "success" };
    case "failed":
      return { label: isEn ? "Failed" : "失败", tone: "danger" };
    case "idle":
    default:
      return { label: isEn ? "Idle" : "待命", tone: "neutral" };
  }
}

function rebuildLinearDoc(
  orderedSteps: SopBuilderNode[],
  roleByIndex: Map<number, SopBuilderFlowRole>,
): SopBuilderDoc {
  const nodes: SopBuilderNode[] = orderedSteps.map((node, idx) => {
    const next: SopBuilderNode = {
      step: idx + 1,
      title: node.title,
      kind: node.kind ?? "step",
    };
    if (node.tool) next.tool = node.tool;
    if (node.tools && node.tools.length > 0) next.tools = [...node.tools];
    if (node.subtitle) next.subtitle = node.subtitle;
    return next;
  });

  const wires: SopBuilderWire[] = [];
  for (let i = 1; i < nodes.length; i += 1) {
    wires.push({
      from_step: nodes[i - 1].step,
      to_step: nodes[i].step,
      class: "flow",
      flow_role: roleByIndex.get(i) ?? "sequence",
    });
  }
  return { nodes, wires };
}

function getIncomingRole(
  wires: readonly SopBuilderWire[],
  fromStep: number,
  toStep: number,
): SopBuilderFlowRole {
  const exact = wires.find((w) => w.from_step === fromStep && w.to_step === toStep);
  if (exact?.flow_role && VALID_FLOW_ROLES.has(exact.flow_role)) {
    return exact.flow_role;
  }
  const anyTo = wires.find((w) => w.to_step === toStep);
  if (anyTo?.flow_role && VALID_FLOW_ROLES.has(anyTo.flow_role)) {
    return anyTo.flow_role;
  }
  return "sequence";
}

/* ── Sub-component: Single Step Card (Independent Title Signal + IME Guard) ── */

interface SopStepCardProps {
  node: SopBuilderNode;
  index: number;
  total: number;
  incomingRole: SopBuilderFlowRole;
  allowedTools: readonly string[];
  hasAllowedList: boolean;
  runtimeState?: SopNodeRuntimeState;
  readOnly: boolean;
  isEn: boolean;
  onChangeTitle: (nextTitle: string) => void;
  onSelectTool: (toolName: string | null) => void;
  onClearDisallowedTools: () => void;
  onChangeFlowRole: (role: SopBuilderFlowRole) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
}

function SopStepCard(props: SopStepCardProps): JSX.Element {
  // Independent signal per step title input + CJK IME composition guard (NSH v0.12)
  const titleInput = signal(props.node.title);
  const titleFocused = signal(false);
  let composing = false;
  let latestTitle = props.node.title;

  effect(() => {
    const externalTitle = props.node.title;
    if (!composing && externalTitle !== titleInput()) {
      latestTitle = externalTitle;
      titleInput.set(externalTitle);
    }
  });

  const boundTools = computed<string[]>(() => extractNodeTools(props.node));

  const disallowedTools = computed<string[]>(() => {
    const allowedSet = props.hasAllowedList
      ? new Set(props.allowedTools.map((t) => t.trim()))
      : null;
    return boundTools().filter(
      (t) => isForbiddenSopTool(t) || (allowedSet !== null && !allowedSet.has(t)),
    );
  });

  const safeAllowedTools = computed<string[]>(() =>
    props.allowedTools.filter((t) => !isForbiddenSopTool(t)),
  );

  const runtimeBadge = computed(() =>
    props.runtimeState ? runtimeStateMeta(props.runtimeState, props.isEn) : null,
  );

  return (
    <View testID={`sop-step-wrapper-${props.node.step}`} class="gap-1.5">
      {/* Vertical connector hairline + incoming flow role indicator */}
      <View class="flex-row items-center gap-2 pl-4">
        <View class="h-4 w-[1.5px] bg-border" />
        <If when={props.index > 0}>
          <ToneBadge
            label={flowRoleLabel(props.incomingRole, props.isEn)}
            tone={flowRoleBadgeTone(props.incomingRole)}
          />
        </If>
      </View>

      {/* Solid-paper step card (single clean border, zero nested-card boxes) */}
      <View
        testID={`sop-step-card-${props.node.step}`}
        style={G2}
        class="rounded-[12px] border border-border bg-panel p-3 gap-2.5"
      >
        {/* Header: Step pill + Title Input + Runtime badge + Reorder/Delete buttons */}
        <View class="flex-row items-center gap-2 min-w-0">
          <View
            style={G2}
            class="h-6 min-w-[24px] px-1.5 rounded-full bg-tint-field items-center justify-center shrink-0"
          >
            <Text class="text-xs font-medium text-foreground tabular-nums">
              {String(props.node.step)}
            </Text>
          </View>

          <If
            when={!props.readOnly}
            else={
              <Text class="text-sm font-medium text-foreground flex-1 min-w-0 truncate">
                {props.node.title || (props.isEn ? "Untitled step" : "未命名步骤")}
              </Text>
            }
          >
            <View
              style={MOTION.hover}
              class={`flex-1 min-w-0 h-8 rounded-[8px] bg-tint-field px-2.5 flex-row items-center ${titleFocused() ? "outline-2 outline-ring bg-composer" : ""}`}
            >
              <Input
                value={titleInput()}
                placeholder={props.isEn ? "Step title…" : "输入步骤名称…"}
                autoCorrect={false}
                spellCheck={false}
                submitBehavior="blurAndSubmit"
                accessibilityLabel={
                  props.isEn
                    ? `Step ${props.node.step} title`
                    : `步骤 ${props.node.step} 标题`
                }
                testID={`sop-step-title-input-${props.node.step}`}
                class="flex-1 text-sm text-foreground placeholder:text-ink-tertiary"
                onFocus={() => titleFocused.set(true)}
                onBlur={() => {
                  titleFocused.set(false);
                  if (!composing && latestTitle !== props.node.title) {
                    props.onChangeTitle(latestTitle);
                  }
                }}
                onCompositionChange={({ composing: isComp }) => {
                  composing = isComp;
                  if (!isComp && latestTitle !== props.node.title) {
                    props.onChangeTitle(latestTitle);
                  }
                }}
                onChange={({ value }) => {
                  latestTitle = value;
                  titleInput.set(value);
                  if (!composing) {
                    props.onChangeTitle(value);
                  }
                }}
              />
            </View>
          </If>

          <If when={Boolean(runtimeBadge())}>
            <ToneBadge
              label={runtimeBadge()?.label ?? ""}
              tone={runtimeBadge()?.tone ?? "neutral"}
              class="shrink-0"
            />
          </If>

          <If when={!props.readOnly}>
            <View class="flex-row items-center gap-0.5 shrink-0">
              <Button
                disabled={props.index === 0}
                accessibilityLabel={props.isEn ? "Move step up" : "上移步骤"}
                testID={`sop-step-up-${props.node.step}`}
                style={MOTION.press}
                onPress={props.onMoveUp}
                class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:bg-tint-strong disabled:opacity-40"
              >
                <Text class="text-xs font-medium text-ink-secondary">↑</Text>
              </Button>
              <Button
                disabled={props.index >= props.total - 1}
                accessibilityLabel={props.isEn ? "Move step down" : "下移步骤"}
                testID={`sop-step-down-${props.node.step}`}
                style={MOTION.press}
                onPress={props.onMoveDown}
                class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:bg-tint-strong disabled:opacity-40"
              >
                <Text class="text-xs font-medium text-ink-secondary">↓</Text>
              </Button>
              <Button
                accessibilityLabel={props.isEn ? "Delete step" : "删除步骤"}
                testID={`sop-step-delete-${props.node.step}`}
                style={MOTION.press}
                onPress={props.onDelete}
                class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-destructive/12 active:bg-destructive/20"
              >
                <ToneIcon name="x" size={12} class="tint-ink-secondary" />
              </Button>
            </View>
          </If>
        </View>

        {/* Tool binding row (strictly sourced from allowedTools whitelist) */}
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">
            {props.isEn ? "Tool Binding" : "工具绑定"}
          </Text>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Button
              disabled={props.readOnly}
              selected={boundTools().length === 0}
              accessibilityLabel={
                props.isEn ? "No tool (thinking only)" : "无工具 / 纯思考步骤"
              }
              testID={`sop-step-${props.node.step}-tool-none`}
              style={MOTION.press}
              onPress={() => {
                if (!props.readOnly) props.onSelectTool(null);
              }}
              class={`h-7 px-2.5 rounded-full flex-row items-center ${
                boundTools().length === 0
                  ? "bg-tint-strong border border-outline"
                  : "bg-tint-field hover:bg-tint-strong"
              }`}
            >
              <Text
                class={`text-xs ${
                  boundTools().length === 0
                    ? "font-medium text-foreground"
                    : "text-ink-secondary"
                }`}
              >
                {props.isEn ? "No tool · Think" : "无工具 / 纯思考"}
              </Text>
            </Button>

            <Each of={safeAllowedTools()} key={(tool) => tool}>
              {(tool) => {
                const isBound = () => boundTools().includes(tool());
                return (
                  <Button
                    disabled={props.readOnly}
                    selected={isBound()}
                    accessibilityLabel={tool()}
                    testID={`sop-step-${props.node.step}-tool-${tool()}`}
                    style={MOTION.press}
                    onPress={() => {
                      if (!props.readOnly) props.onSelectTool(tool());
                    }}
                    class={`h-7 px-2.5 rounded-full flex-row items-center ${
                      isBound()
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-field hover:bg-tint-strong"
                    }`}
                  >
                    <Text
                      class={`text-xs font-mono ${
                        isBound()
                          ? "font-medium text-foreground"
                          : "text-ink-secondary"
                      }`}
                    >
                      {tool()}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>

          {/* Warning if step references a forbidden or non-whitelisted tool */}
          <If when={disallowedTools().length > 0}>
            <View
              testID={`sop-step-${props.node.step}-tool-warning`}
              class="rounded-[8px] bg-destructive/12 px-2.5 py-1.5 flex-row items-center justify-between gap-2"
            >
              <Text class="text-xs text-destructive flex-1 min-w-0">
                {props.isEn
                  ? `Blocked / unauthorized tool: ${disallowedTools().join(", ")}`
                  : `工具不在白名单或被禁用：${disallowedTools().join("、")}`}
              </Text>
              <If when={!props.readOnly}>
                <ToneButton
                  size="sm"
                  variant="ghost"
                  label={props.isEn ? "Remove" : "移除"}
                  testID={`sop-step-${props.node.step}-tool-clear-invalid`}
                  onPress={props.onClearDisallowedTools}
                />
              </If>
            </View>
          </If>
        </View>

        {/* Flow relationship selector for step >= 2 */}
        <If when={props.index > 0}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-ink-secondary">
              {props.isEn ? "Link from Previous" : "与上一步流转关系"}
            </Text>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Each of={EDITABLE_FLOW_ROLES} key={(role) => role}>
                {(role) => {
                  const isActive = () => props.incomingRole === role();
                  return (
                    <Button
                      disabled={props.readOnly}
                      selected={isActive()}
                      accessibilityLabel={flowRoleLabel(role(), props.isEn)}
                      testID={`sop-step-${props.node.step}-role-${role()}`}
                      style={MOTION.press}
                      onPress={() => {
                        if (!props.readOnly) props.onChangeFlowRole(role());
                      }}
                      class={`h-7 px-2.5 rounded-full flex-row items-center ${
                        isActive()
                          ? "bg-tint-strong border border-outline"
                          : "bg-tint-field hover:bg-tint-strong"
                      }`}
                    >
                      <Text
                        class={`text-xs ${
                          isActive()
                            ? "font-medium text-foreground"
                            : "text-ink-secondary"
                        }`}
                      >
                        {flowRoleLabel(role(), props.isEn)}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

/* ── Main Component: SopGraphBuilder ─────────────────────────────────── */

export function SopGraphBuilder(props: SopGraphBuilderProps): JSX.Element {
  const mode = signal<"visual" | "json">("visual");

  // Independent signal for JSON source editor + CJK IME guard (NSH v0.12)
  const jsonInput = signal(props.value ?? "");
  const jsonFocused = signal(false);
  let jsonComposing = false;
  let latestJson = props.value ?? "";

  effect(() => {
    const incoming = props.value ?? "";
    if (!jsonComposing && incoming !== jsonInput()) {
      latestJson = incoming;
      jsonInput.set(incoming);
    }
  });

  const isEn = computed(() => props.locale === "en");
  const isReadOnly = computed(() => Boolean(props.readOnly));

  const modeItems = computed<readonly ToneSegmentedItem<"visual" | "json">[]>(() => [
    {
      value: "visual",
      label: isEn() ? "Visual Flow" : "可视化流程",
      testID: "sop-builder-tab-visual",
    },
    {
      value: "json",
      label: isEn() ? "JSON Source" : "JSON 源码",
      testID: "sop-builder-tab-json",
    },
  ]);

  const parsedState = computed<SopParseResult>(() => parseSopJsonSafe(jsonInput()));

  const validationState = computed<SopValidationResult>(() => {
    const parsed = parsedState();
    if (!parsed.ok || !parsed.doc) {
      return {
        valid: false,
        stepCount: 0,
        issues: [
          {
            code: "empty_nodes",
            message:
              parsed.error ??
              (isEn() ? "Invalid SOP JSON" : "SOP JSON 格式无效"),
          },
        ],
      };
    }
    return validateSopDoc(parsed.doc, props.allowedTools);
  });

  const executableNodes = computed<SopBuilderNode[]>(() => {
    const doc = parsedState().doc;
    if (!doc) return [];
    return doc.nodes
      .filter((n) => (n.kind ?? "step") !== "trigger")
      .slice()
      .sort((a, b) => a.step - b.step);
  });

  const currentWires = computed<SopBuilderWire[]>(() => parsedState().doc?.wires ?? []);

  const resolvedTriggerLabel = computed<string>(() => {
    const explicit = (props.triggerLabel ?? "").trim();
    if (explicit) return explicit;
    const triggerNode = parsedState().doc?.nodes.find((n) => n.kind === "trigger");
    if (triggerNode?.title?.trim()) return triggerNode.title.trim();
    return isEn() ? "Cron / Event Trigger" : "定时 / 事件触发";
  });

  const statusBadgeLabel = computed<string>(() => {
    const res = validationState();
    if (res.valid) {
      return isEn()
        ? `Valid · ${res.stepCount} steps`
        : `合法 · ${res.stepCount} 步`;
    }
    const count = res.issues.length;
    return isEn()
      ? `${count} ${count === 1 ? "issue" : "issues"}`
      : `${count} 处问题`;
  });

  const emitDoc = (doc: SopBuilderDoc) => {
    const next = serializeSopDoc(doc);
    latestJson = next;
    jsonInput.set(next);
    props.onChange(next);
  };

  const buildRoleMap = (
    nodes: readonly SopBuilderNode[],
    wires: readonly SopBuilderWire[],
  ): Map<number, SopBuilderFlowRole> => {
    const roles = new Map<number, SopBuilderFlowRole>();
    for (let i = 1; i < nodes.length; i += 1) {
      roles.set(i, getIncomingRole(wires, nodes[i - 1].step, nodes[i].step));
    }
    return roles;
  };

  const handleInitTemplate = () => {
    if (isReadOnly()) return;
    emitDoc(buildDefaultSopDoc(props.triggerLabel));
  };

  const handleAddBlankStep = () => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    const wires = currentWires();
    const roleMap = buildRoleMap(existing, wires);
    const nextIndex = existing.length;
    roleMap.set(nextIndex, "sequence");
    const nextStep: SopBuilderNode = {
      step: nextIndex + 1,
      title: isEn() ? `Step ${nextIndex + 1}` : `步骤 ${nextIndex + 1}`,
      kind: "step",
    };
    emitDoc(rebuildLinearDoc([...existing, nextStep], roleMap));
  };

  const handleUpdateStepTitle = (stepIdx: number, nextTitle: string) => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    if (stepIdx < 0 || stepIdx >= existing.length) return;
    const roleMap = buildRoleMap(existing, currentWires());
    const updated = existing.map((n, idx) =>
      idx === stepIdx ? { ...n, title: nextTitle } : n,
    );
    emitDoc(rebuildLinearDoc(updated, roleMap));
  };

  const handleToggleStepTool = (stepIdx: number, toolName: string | null) => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    if (stepIdx < 0 || stepIdx >= existing.length) return;
    if (toolName !== null && isForbiddenSopTool(toolName)) return;

    const roleMap = buildRoleMap(existing, currentWires());
    const updated = existing.map((n, idx) => {
      if (idx !== stepIdx) return n;
      const copy: SopBuilderNode = { ...n };
      if (toolName === null) {
        delete copy.tool;
        delete copy.tools;
        return copy;
      }
      const current = extractNodeTools(n);
      const nextList = current.includes(toolName)
        ? current.filter((t) => t !== toolName)
        : [...current, toolName];
      delete copy.tool;
      delete copy.tools;
      if (nextList.length === 1) {
        copy.tool = nextList[0];
      } else if (nextList.length > 1) {
        copy.tools = nextList;
      }
      return copy;
    });
    emitDoc(rebuildLinearDoc(updated, roleMap));
  };

  const handleClearDisallowedTools = (stepIdx: number) => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    if (stepIdx < 0 || stepIdx >= existing.length) return;
    const allowedSet =
      props.allowedTools !== undefined
        ? new Set(props.allowedTools.map((t) => t.trim()))
        : null;
    const roleMap = buildRoleMap(existing, currentWires());
    const updated = existing.map((n, idx) => {
      if (idx !== stepIdx) return n;
      const copy: SopBuilderNode = { ...n };
      const clean = extractNodeTools(n).filter(
        (t) => !isForbiddenSopTool(t) && (allowedSet === null || allowedSet.has(t)),
      );
      delete copy.tool;
      delete copy.tools;
      if (clean.length === 1) {
        copy.tool = clean[0];
      } else if (clean.length > 1) {
        copy.tools = clean;
      }
      return copy;
    });
    emitDoc(rebuildLinearDoc(updated, roleMap));
  };

  const handleChangeFlowRole = (stepIdx: number, nextRole: SopBuilderFlowRole) => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    if (stepIdx < 1 || stepIdx >= existing.length) return;
    const roleMap = buildRoleMap(existing, currentWires());
    roleMap.set(stepIdx, nextRole);
    emitDoc(rebuildLinearDoc(existing, roleMap));
  };

  const handleMoveStep = (stepIdx: number, delta: -1 | 1) => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    const targetIdx = stepIdx + delta;
    if (targetIdx < 0 || targetIdx >= existing.length) return;
    const roleMap = buildRoleMap(existing, currentWires());
    const reordered = existing.slice();
    const tmp = reordered[stepIdx];
    reordered[stepIdx] = reordered[targetIdx];
    reordered[targetIdx] = tmp;
    emitDoc(rebuildLinearDoc(reordered, roleMap));
  };

  const handleDeleteStep = (stepIdx: number) => {
    if (isReadOnly()) return;
    const existing = executableNodes();
    if (stepIdx < 0 || stepIdx >= existing.length) return;
    const oldRoleMap = buildRoleMap(existing, currentWires());
    const remaining: SopBuilderNode[] = [];
    const nextRoleMap = new Map<number, SopBuilderFlowRole>();
    for (let i = 0; i < existing.length; i += 1) {
      if (i === stepIdx) continue;
      const newIdx = remaining.length;
      if (newIdx > 0) {
        nextRoleMap.set(newIdx, oldRoleMap.get(i) ?? "sequence");
      }
      remaining.push(existing[i]);
    }
    emitDoc(rebuildLinearDoc(remaining, nextRoleMap));
  };

  const handleFormatJson = () => {
    if (isReadOnly()) return;
    const parsed = parsedState();
    if (!parsed.ok || !parsed.doc) return;
    emitDoc(parsed.doc);
  };

  return (
    <View testID="sop-graph-builder" class="gap-3 min-w-0">
      {/* Top Bar: Segmented Mode Switch + Live Validation Status Badge */}
      <View class="flex-row items-center justify-between gap-2 min-w-0">
        <ToneSegmented
          items={modeItems()}
          value={() => mode()}
          onChange={(nextMode) => mode.set(nextMode)}
          size="md"
          accessibilityLabel={isEn() ? "SOP editor mode" : "SOP 编辑模式"}
          testID="sop-builder-mode-segmented"
        />
        <ToneBadge
          label={statusBadgeLabel()}
          tone={validationState().valid ? "success" : "danger"}
          class="shrink-0"
        />
      </View>

      {/* Mode 1: Visual Vertical Step-Flow Canvas */}
      <If when={mode() === "visual"}>
        <View testID="sop-builder-visual-canvas" class="gap-1.5 min-w-0">
          {/* Fixed read-only Trigger Source card */}
          <View
            testID="sop-trigger-source-card"
            style={G2}
            class="rounded-[10px] bg-tint-group px-3 py-2 flex-row items-center justify-between gap-2"
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="bell" size={14} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs font-medium text-ink-secondary shrink-0">
                {isEn() ? "Trigger" : "触发源"}
              </Text>
              <Text class="text-xs font-medium text-foreground truncate flex-1">
                {resolvedTriggerLabel()}
              </Text>
            </View>
            <ToneBadge label={isEn() ? "Start" : "入口"} tone="neutral" class="shrink-0" />
          </View>

          {/* Parse error alert in visual mode (e.g. edges used instead of wires or syntax error) */}
          <If when={!parsedState().ok && jsonInput().trim().length > 0}>
            <View
              testID="sop-visual-parse-error"
              class="rounded-[10px] bg-destructive/12 p-3 gap-2"
            >
              <Text class="text-xs font-medium text-destructive">
                {parsedState().error ??
                  (isEn() ? "Unable to parse SOP JSON" : "无法解析当前 SOP JSON")}
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label={isEn() ? "Fix in JSON" : "前往 JSON 修复"}
                  testID="sop-visual-goto-json"
                  onPress={() => mode.set("json")}
                />
                <If when={!isReadOnly()}>
                  <ToneButton
                    size="sm"
                    variant="ghost"
                    label={isEn() ? "Reset to Template" : "重置为默认模板"}
                    testID="sop-visual-reset-template"
                    onPress={handleInitTemplate}
                  />
                </If>
              </View>
            </View>
          </If>

          {/* Validation issues banner when JSON parsed but has graph errors (cycle / isolated / etc.) */}
          <If when={parsedState().ok && !validationState().valid}>
            <View
              testID="sop-visual-validation-issues"
              class="rounded-[10px] bg-destructive/12 px-3 py-2 gap-1"
            >
              <Each of={validationState().issues} key={(issue) => `${issue.code}-${issue.step ?? "all"}-${issue.tool ?? ""}-${issue.message}`}>
                {(issue) => (
                  <Text class="text-xs text-destructive">{`• ${issue().message}`}</Text>
                )}
              </Each>
            </View>
          </If>

          {/* Step Cards */}
          <If
            when={executableNodes().length > 0}
            else={
              <View
                testID="sop-visual-empty"
                class="rounded-[12px] border border-border bg-panel p-4 gap-2.5 items-start"
              >
                <Text class="text-sm font-medium text-foreground">
                  {isEn() ? "No SOP steps yet" : "尚未编排 SOP 步骤"}
                </Text>
                <Text class="text-xs text-ink-secondary">
                  {isEn()
                    ? "Start from a blank step or load the knowledge-base summary starter."
                    : "可从空白步骤开始，或一键套用「检索知识库 → 总结汇报」预设流程。"}
                </Text>
              </View>
            }
          >
            <View class="gap-1">
              <Each of={executableNodes()} key={(node) => node.step}>
                {(node) => {
                  const idx = () =>
                    executableNodes().findIndex((n) => n.step === node().step);
                  const prevStep = () => {
                    const i = idx();
                    return i > 0 ? executableNodes()[i - 1].step : -1;
                  };
                  const incomingRole = () =>
                    idx() > 0
                      ? getIncomingRole(currentWires(), prevStep(), node().step)
                      : "sequence";
                  return (
                    <SopStepCard
                      node={node()}
                      index={idx()}
                      total={executableNodes().length}
                      incomingRole={incomingRole()}
                      allowedTools={props.allowedTools ?? []}
                      hasAllowedList={props.allowedTools !== undefined}
                      runtimeState={props.runtimeStates?.[node().step]}
                      readOnly={isReadOnly()}
                      isEn={isEn()}
                      onChangeTitle={(nextTitle) => handleUpdateStepTitle(idx(), nextTitle)}
                      onSelectTool={(toolName) => handleToggleStepTool(idx(), toolName)}
                      onClearDisallowedTools={() => handleClearDisallowedTools(idx())}
                      onChangeFlowRole={(role) => handleChangeFlowRole(idx(), role)}
                      onMoveUp={() => handleMoveStep(idx(), -1)}
                      onMoveDown={() => handleMoveStep(idx(), 1)}
                      onDelete={() => handleDeleteStep(idx())}
                    />
                  );
                }}
              </Each>
            </View>
          </If>

          {/* Bottom Action Row */}
          <If when={!isReadOnly()}>
            <View class="flex-row flex-wrap items-center gap-2 pt-1.5">
              <ToneButton
                size="sm"
                variant="primary"
                label={isEn() ? "+ Add Step" : "+ 添加步骤"}
                testID="sop-builder-add-step"
                onPress={handleAddBlankStep}
              />
              <ToneButton
                size="sm"
                variant="secondary"
                label={
                  isEn()
                    ? "Template: Search KB → Summarize"
                    : "预设：检索知识库 → 总结汇报"
                }
                testID="sop-builder-apply-template"
                onPress={handleInitTemplate}
              />
            </View>
          </If>
        </View>
      </If>

      {/* Mode 2: Bidirectional JSON Source Editor */}
      <If when={mode() === "json"}>
        <View testID="sop-builder-json-pane" class="gap-2.5 min-w-0">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-ink-secondary">
              {isEn()
                ? "SopGraph JSON (uses nodes & wires)"
                : "SopGraph JSON（使用 nodes 与 wires）"}
            </Text>
            <If when={!isReadOnly() && parsedState().ok}>
              <ToneButton
                size="sm"
                variant="ghost"
                label={isEn() ? "Format" : "格式化"}
                testID="sop-json-format-btn"
                onPress={handleFormatJson}
              />
            </If>
          </View>

          <View
            style={MOTION.hover}
            class={`rounded-[10px] bg-tint-field px-3 py-2.5 ${
              jsonFocused() ? "outline-2 outline-ring bg-composer" : ""
            } ${!validationState().valid ? "outline-1 outline-destructive" : ""}`}
          >
            <Input
              value={jsonInput()}
              multiline={true}
              readonly={isReadOnly()}
              autoCorrect={false}
              spellCheck={false}
              submitBehavior="newline"
              placeholder={
                isEn()
                  ? '{"nodes": [{"step": 1, "title": "Search KB"}], "wires": []}'
                  : '{"nodes": [{"step": 1, "title": "检索知识库"}], "wires": []}'
              }
              accessibilityLabel={isEn() ? "SOP JSON source" : "SOP JSON 源码"}
              testID="sop-json-editor-input"
              class="min-h-[220px] w-full text-xs font-mono text-foreground placeholder:text-ink-tertiary leading-relaxed"
              onFocus={() => jsonFocused.set(true)}
              onBlur={() => {
                jsonFocused.set(false);
                if (!jsonComposing && latestJson !== (props.value ?? "")) {
                  props.onChange(latestJson);
                }
              }}
              onCompositionChange={({ composing: isComp }) => {
                jsonComposing = isComp;
                if (!isComp) {
                  props.onChange(latestJson);
                }
              }}
              onChange={({ value }) => {
                latestJson = value;
                jsonInput.set(value);
                if (!jsonComposing) {
                  props.onChange(value);
                }
              }}
            />
          </View>

          {/* Real-time JSON validation feedback */}
          <If
            when={validationState().valid}
            else={
              <View
                testID="sop-json-validation-errors"
                class="rounded-[10px] bg-destructive/12 px-3 py-2 gap-1"
              >
                <If when={parsedState().hasEdgesKey}>
                  <Text class="text-xs font-medium text-destructive">
                    {isEn()
                      ? 'Please use "wires" instead of "edges".'
                      : "请使用 wires 替代 edges（例如 wires: [{ from_step: 1, to_step: 2, flow_role: \"sequence\" }]）"}
                  </Text>
                </If>
                <Each
                  of={validationState().issues}
                  key={(issue) =>
                    `${issue.code}-${issue.step ?? "all"}-${issue.tool ?? ""}-${issue.message}`
                  }
                >
                  {(issue) => (
                    <Text class="text-xs text-destructive">{`• ${issue().message}`}</Text>
                  )}
                </Each>
              </View>
            }
          >
            <View
              testID="sop-json-validation-ok"
              class="rounded-[10px] bg-added/12 px-3 py-2 flex-row items-center gap-2"
            >
              <ToneIcon name="check" size={14} class="tint-added shrink-0" />
              <Text class="text-xs font-medium text-added tabular-nums">
                {isEn()
                  ? `Valid SOP graph · ${validationState().stepCount} steps, ${currentWires().length} wires`
                  : `JSON 结构合法 · 共 ${validationState().stepCount} 个步骤、${currentWires().length} 条连线`}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
