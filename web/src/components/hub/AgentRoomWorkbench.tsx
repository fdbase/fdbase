import { memo, useMemo, useRef, useState } from "react";

import { ProviderLogo, hasBuiltinLogo } from "@/components/ProviderLogo";
import {
  ToneAgentGraph,
  type ToneAgentGraphEdge,
  type ToneAgentGraphNode,
} from "@/components/tone/agent-graph";
import { ToneAgentPlanCard, type ToneAgentPlanStep } from "@/components/tone/agent-plan-card";
import { ToneAgentTree, type ToneAgentTreeNode } from "@/components/tone/agent-tree";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneChatMessage } from "@/components/ui/chat-message";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { AgentRoomIllustration } from "@/components/visuals/WorkspaceIllustrations";
import type { AgentProfile, MessageView } from "@/types";

export type RoomPrimaryMode = "mention" | "parallel_synthesis" | "debate" | "relay";

export interface AgentRoomWorkbenchProps {
  roomMode: RoomPrimaryMode;
  agentProfiles: ReadonlyArray<AgentProfile>;
  selectedAgentSlugs: ReadonlyArray<string>;
  messages: ReadonlyArray<MessageView>;
  isRunning: boolean;
  locale: "zh" | "en";
}

type WorkbenchTab = "plan" | "graph" | "tree";

interface ResolvedRoleStatus {
  slug: string;
  name: string;
  role: string;
  status: "queued" | "running" | "done" | "error";
  latestMessage?: MessageView;
  durationMs: number;
  tokens?: number;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.round(text.length / 3.5));
}

export function buildAgentRoomTopology(params: {
  roomMode: RoomPrimaryMode;
  participants: ReadonlyArray<ResolvedRoleStatus>;
  isRunning: boolean;
  hasUserPrompt: boolean;
  isZh: boolean;
}): {
  planSteps: ToneAgentPlanStep[];
  graphNodes: ToneAgentGraphNode[];
  graphEdges: ToneAgentGraphEdge[];
  treeNodes: ToneAgentTreeNode[];
} {
  const { roomMode, participants, isRunning, hasUserPrompt, isZh } = params;

  const activeNames = participants.map((p) => p.name);
  const doneCount = participants.filter((p) => p.status === "done").length;
  const anyError = participants.some((p) => p.status === "error");
  const allDone = participants.length > 0 && doneCount === participants.length && !isRunning;

  // 1. Plan steps
  const planSteps: ToneAgentPlanStep[] = [];
  planSteps.push({
    id: "room-intake",
    title: isZh ? "解析任务与分配角色" : "Parse prompt & assign roles",
    detail:
      activeNames.length > 0
        ? activeNames.map((n) => `@${n}`).join(" · ")
        : isZh
          ? "请先勾选参与协作的 AI 员工"
          : "Select participating AI agents",
    status: hasUserPrompt ? "done" : activeNames.length > 0 ? "in_progress" : "pending",
  });

  if (roomMode === "relay") {
    participants.forEach((p, idx) => {
      planSteps.push({
        id: `relay-${p.slug}`,
        title: isZh ? `接力第 ${idx + 1} 棒 · ${p.name}` : `Relay #${idx + 1} · ${p.name}`,
        detail: p.role,
        status:
          p.status === "done"
            ? "done"
            : p.status === "running"
              ? "in_progress"
              : p.status === "error"
                ? "skipped"
                : "pending",
      });
    });
  } else if (roomMode === "debate") {
    const pro = participants[0];
    const con = participants[1];
    const judge = participants[2];
    planSteps.push({
      id: "debate-pro",
      title: isZh
        ? `正方立论${pro ? ` · ${pro.name}` : ""}`
        : `Pro position${pro ? ` · ${pro.name}` : ""}`,
      detail: pro?.role,
      status:
        pro?.status === "done" ? "done" : pro?.status === "running" ? "in_progress" : "pending",
    });
    planSteps.push({
      id: "debate-con",
      title: isZh
        ? `反方质询${con ? ` · ${con.name}` : ""}`
        : `Con rebuttal${con ? ` · ${con.name}` : ""}`,
      detail: con?.role,
      status:
        con?.status === "done" ? "done" : con?.status === "running" ? "in_progress" : "pending",
    });
    planSteps.push({
      id: "debate-judge",
      title: isZh
        ? `裁判裁决与汇总${judge ? ` · ${judge.name}` : ""}`
        : `Judge synthesis${judge ? ` · ${judge.name}` : ""}`,
      detail: judge?.role ?? (isZh ? "综合正反方论据输出结论" : "Weigh arguments & synthesize"),
      status: allDone ? "done" : isRunning && doneCount >= 2 ? "in_progress" : "pending",
    });
  } else if (roomMode === "parallel_synthesis") {
    planSteps.push({
      id: "parallel-exec",
      title: isZh
        ? `并行独立分析 (${participants.length} 角色)`
        : `Parallel analysis (${participants.length} roles)`,
      detail: activeNames.join(" / ") || undefined,
      status: allDone
        ? "done"
        : isRunning
          ? "in_progress"
          : doneCount > 0
            ? "in_progress"
            : "pending",
    });
    planSteps.push({
      id: "parallel-synth",
      title: isZh ? "汇总共识与差异" : "Synthesize consensus & deltas",
      detail: isZh
        ? "提炼各角色关键观点并输出统一建议"
        : "Merge findings into one actionable answer",
      status: allDone ? "done" : isRunning && doneCount > 0 ? "in_progress" : "pending",
    });
  } else {
    participants.forEach((p) => {
      planSteps.push({
        id: `mention-${p.slug}`,
        title: isZh ? `@${p.name} 定向响应` : `@${p.name} targeted reply`,
        detail: p.role,
        status:
          p.status === "done"
            ? "done"
            : p.status === "running"
              ? "in_progress"
              : p.status === "error"
                ? "skipped"
                : "pending",
      });
    });
  }

  // 2. Graph nodes & edges
  const graphNodes: ToneAgentGraphNode[] = [
    {
      id: "coordinator",
      name: isZh ? "协作主持人" : "Room Coordinator",
      role: roomMode,
      layer: 0,
      status: anyError ? "error" : allDone ? "done" : isRunning ? "running" : "queued",
      tokens: participants.reduce((acc, p) => acc + (p.tokens ?? 0), 0) || undefined,
    },
  ];
  const graphEdges: ToneAgentGraphEdge[] = [];

  if (roomMode === "relay") {
    let prevId = "coordinator";
    participants.forEach((p, idx) => {
      const nodeId = `agent:${p.slug}`;
      graphNodes.push({
        id: nodeId,
        name: p.name,
        role: p.role,
        layer: idx + 1,
        status: p.status,
        durationMs: p.durationMs > 0 ? p.durationMs : undefined,
        tokens: p.tokens,
        output: p.latestMessage?.content ? p.latestMessage.content.slice(0, 220) : undefined,
        error: p.latestMessage?.error,
      });
      graphEdges.push({
        id: `edge-${prevId}-${nodeId}`,
        from: prevId,
        to: nodeId,
        label: idx === 0 ? (isZh ? "派发" : "dispatch") : isZh ? "接力" : "handoff",
        critical: true,
      });
      prevId = nodeId;
    });
  } else if (roomMode === "debate") {
    const debaters = participants.slice(0, Math.max(2, participants.length - 1));
    const judge = participants.length >= 3 ? participants[participants.length - 1] : null;
    const judgeId = judge ? `agent:${judge.slug}` : "synthesizer";

    debaters.forEach((p, idx) => {
      const nodeId = `agent:${p.slug}`;
      const stance = idx === 0 ? (isZh ? "正方" : "Pro") : isZh ? "反方" : "Con";
      graphNodes.push({
        id: nodeId,
        name: p.name,
        role: `${stance} · ${p.role}`,
        layer: 1,
        status: p.status,
        durationMs: p.durationMs > 0 ? p.durationMs : undefined,
        tokens: p.tokens,
        output: p.latestMessage?.content ? p.latestMessage.content.slice(0, 220) : undefined,
        error: p.latestMessage?.error,
      });
      graphEdges.push({
        id: `edge-coord-${nodeId}`,
        from: "coordinator",
        to: nodeId,
        label: stance,
      });
      graphEdges.push({
        id: `edge-${nodeId}-${judgeId}`,
        from: nodeId,
        to: judgeId,
        critical: idx === 0,
      });
    });

    graphNodes.push({
      id: judgeId,
      name: judge ? judge.name : isZh ? "裁判汇总" : "Judge Synthesis",
      role: judge ? `${isZh ? "裁判" : "Judge"} · ${judge.role}` : "synthesis",
      layer: 2,
      status: judge ? judge.status : allDone ? "done" : isRunning ? "running" : "queued",
      durationMs: judge && judge.durationMs > 0 ? judge.durationMs : undefined,
      tokens: judge?.tokens,
      output: judge?.latestMessage?.content ? judge.latestMessage.content.slice(0, 220) : undefined,
      error: judge?.latestMessage?.error,
    });
  } else if (roomMode === "parallel_synthesis") {
    const synthId = "synthesizer";
    participants.forEach((p) => {
      const nodeId = `agent:${p.slug}`;
      graphNodes.push({
        id: nodeId,
        name: p.name,
        role: p.role,
        layer: 1,
        status: p.status,
        durationMs: p.durationMs > 0 ? p.durationMs : undefined,
        tokens: p.tokens,
        output: p.latestMessage?.content ? p.latestMessage.content.slice(0, 220) : undefined,
        error: p.latestMessage?.error,
      });
      graphEdges.push({
        id: `edge-coord-${nodeId}`,
        from: "coordinator",
        to: nodeId,
      });
      graphEdges.push({
        id: `edge-${nodeId}-${synthId}`,
        from: nodeId,
        to: synthId,
        critical: true,
      });
    });
    graphNodes.push({
      id: synthId,
      name: isZh ? "结论汇总" : "Synthesizer",
      role: "synthesis",
      layer: 2,
      status: allDone ? "done" : isRunning ? "running" : "queued",
    });
  } else {
    participants.forEach((p) => {
      const nodeId = `agent:${p.slug}`;
      graphNodes.push({
        id: nodeId,
        name: p.name,
        role: p.role,
        layer: 1,
        status: p.status,
        durationMs: p.durationMs > 0 ? p.durationMs : undefined,
        tokens: p.tokens,
        output: p.latestMessage?.content ? p.latestMessage.content.slice(0, 220) : undefined,
        error: p.latestMessage?.error,
      });
      graphEdges.push({
        id: `edge-coord-${nodeId}`,
        from: "coordinator",
        to: nodeId,
        label: `@${p.slug}`,
        critical: true,
      });
    });
  }

  // 3. Execution tree
  let offsetMs = 0;
  const childNodes: ToneAgentTreeNode[] = participants.map((p, idx) => {
    const startMs = roomMode === "relay" ? offsetMs : idx * 120;
    const durationMs = p.durationMs > 0 ? p.durationMs : p.status === "done" ? 680 : 320;
    offsetMs += durationMs;

    const toolChildren: ToneAgentTreeNode[] = (p.latestMessage?.tool_calls ?? []).map(
      (tc, tIdx) => ({
        id: `${p.slug}-tool-${tc.tool_call_id || tIdx}`,
        name: tc.tool_name,
        role: "tool",
        status: tc.status === "running" ? "running" : tc.status === "error" ? "error" : "done",
        startMs: startMs + tIdx * 80,
        durationMs: tc.duration_ms ?? 180,
        input: tc.args,
        output: tc.result,
        error: tc.error,
      }),
    );

    return {
      id: `agent:${p.slug}`,
      name: p.name,
      role: p.role,
      status: p.status,
      startMs,
      durationMs,
      tokens: p.tokens,
      output: p.latestMessage?.content ? p.latestMessage.content.slice(0, 200) : undefined,
      error: p.latestMessage?.error,
      children: toolChildren.length > 0 ? toolChildren : undefined,
    };
  });

  const totalDurationMs = Math.max(
    400,
    childNodes.reduce((acc, n) => Math.max(acc, n.startMs + n.durationMs), 0),
  );

  const treeNodes: ToneAgentTreeNode[] = [
    {
      id: "coordinator",
      name: isZh ? "多 AI 协作回合" : "Multi-AI Room Turn",
      role: roomMode,
      status: anyError ? "error" : allDone ? "done" : isRunning ? "running" : "queued",
      startMs: 0,
      durationMs: totalDurationMs,
      tokens: participants.reduce((acc, p) => acc + (p.tokens ?? 0), 0) || undefined,
      children: childNodes,
    },
  ];

  return { planSteps, graphNodes, graphEdges, treeNodes };
}

export const AgentRoomWorkbench = memo(function AgentRoomWorkbench({
  roomMode,
  agentProfiles,
  selectedAgentSlugs,
  messages,
  isRunning,
  locale,
}: AgentRoomWorkbenchProps) {
  const isZh = locale === "zh";
  const [tab, setTab] = useState<WorkbenchTab>("plan");
  const [tabDirection, setTabDirection] = useState<number>(1);
  const prevTabRef = useRef<WorkbenchTab>("plan");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [customSteps, setCustomSteps] = useState<ToneAgentPlanStep[]>([]);

  const tabOrder: Record<WorkbenchTab, number> = { plan: 0, graph: 1, tree: 2 };
  const handleTabChange = (next: WorkbenchTab) => {
    const prevOrder = tabOrder[prevTabRef.current] ?? 0;
    const nextOrder = tabOrder[next] ?? 0;
    setTabDirection(nextOrder >= prevOrder ? 1 : -1);
    prevTabRef.current = next;
    setTab(next);
  };

  const participants = useMemo<ResolvedRoleStatus[]>(() => {
    const bySlug = new Map(agentProfiles.map((p) => [p.slug, p]));
    const assistantMsgs = messages.filter((m) => m.role === "assistant");

    return selectedAgentSlugs.map((slug) => {
      const prof = bySlug.get(slug);
      const name = prof?.name ?? slug;
      const matchedMsg = [...assistantMsgs]
        .reverse()
        .find(
          (m) =>
            m.sender_name === name ||
            m.sender_name === slug ||
            (m.sender_name && m.sender_name.toLowerCase() === name.toLowerCase()),
        );

      const status: ResolvedRoleStatus["status"] = matchedMsg
        ? matchedMsg.status === "error"
          ? "error"
          : matchedMsg.status === "streaming"
            ? "running"
            : "done"
        : isRunning
          ? "running"
          : "queued";

      const toolMs = (matchedMsg?.tool_calls ?? []).reduce(
        (sum, tc) => sum + (tc.duration_ms ?? 0),
        0,
      );
      const tokens = matchedMsg
        ? estimateTokens(matchedMsg.content + (matchedMsg.thinking ?? ""))
        : undefined;

      return {
        slug,
        name,
        role: prof?.model_alias || prof?.kind || "agent",
        status,
        latestMessage: matchedMsg,
        durationMs: toolMs > 0 ? toolMs : matchedMsg ? 620 : 0,
        tokens,
      };
    });
  }, [agentProfiles, isRunning, messages, selectedAgentSlugs]);

  const hasUserPrompt = useMemo(() => messages.some((m) => m.role === "user"), [messages]);

  const { planSteps, graphNodes, graphEdges, treeNodes } = useMemo(
    () =>
      buildAgentRoomTopology({
        roomMode,
        participants,
        isRunning,
        hasUserPrompt,
        isZh,
      }),
    [hasUserPrompt, isRunning, isZh, participants, roomMode],
  );

  const combinedPlanSteps = useMemo(() => [...planSteps, ...customSteps], [customSteps, planSteps]);

  const tabOptions = useMemo<ReadonlyArray<ToneSegmentedOption<WorkbenchTab>>>(
    () => [
      { value: "plan", label: isZh ? "协作计划" : "Plan" },
      { value: "graph", label: isZh ? "拓扑图" : "Graph" },
      { value: "tree", label: isZh ? "执行树" : "Trace Tree" },
    ],
    [isZh],
  );

  const selectedParticipant = useMemo(() => {
    if (selectedNodeId?.startsWith("agent:")) {
      const slug = selectedNodeId.slice("agent:".length);
      return participants.find((p) => p.slug === slug) ?? null;
    }
    return participants.find((p) => p.latestMessage) ?? null;
  }, [participants, selectedNodeId]);

  if (participants.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5 pt-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <AgentRoomIllustration
            size="sm"
            animated={isRunning || !hasUserPrompt}
            className="h-9 w-14 shrink-0"
          />
          <ToneSegmentedControl
            size="sm"
            options={tabOptions}
            value={tab}
            onChange={handleTabChange}
            aria-label={isZh ? "多 AI 协作视图" : "Multi-AI Room view"}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {participants.slice(0, 4).map((p) =>
            hasBuiltinLogo(p.role) ? (
              <span
                key={p.slug}
                title={`${p.name} (${p.role})`}
                className="inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
              >
                <ProviderLogo name={p.role} providerKey={p.role} size={13} variant="duotone" />
                <span className="max-w-[72px] truncate">{p.name}</span>
              </span>
            ) : null,
          )}
          <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {isZh
              ? `${participants.length} 位 AI 员工协同`
              : `${participants.length} active agents`}
          </span>
        </div>
      </div>

      <ToneTransitionPanel
        activeKey={`${roomMode}:${tab}`}
        direction={tabDirection}
        spring="snappy"
      >
        {tab === "plan" && (
          <ToneAgentPlanCard
            title={isZh ? "多角色协作执行计划" : "Multi-Agent Orchestration Plan"}
            steps={combinedPlanSteps}
            editable
            onAddStep={(stepTitle) =>
              setCustomSteps((prev) => [
                ...prev,
                { id: `custom-${Date.now()}`, title: stepTitle, status: "pending" },
              ])
            }
            onToggleStep={(id) =>
              setCustomSteps((prev) =>
                prev.map((step) =>
                  step.id === id
                    ? { ...step, status: step.status === "done" ? "pending" : "done" }
                    : step,
                ),
              )
            }
            onRemoveStep={(id) => setCustomSteps((prev) => prev.filter((step) => step.id !== id))}
            locale={locale}
          />
        )}

        {tab === "graph" && (
          <ToneAgentGraph
            title={isZh ? "Agent 协作拓扑图" : "Agent Collaboration Graph"}
            nodes={graphNodes}
            edges={graphEdges}
            selectedNodeId={selectedNodeId}
            onSelectNode={(node) => setSelectedNodeId(node?.id ?? null)}
            height={230}
            locale={locale}
          />
        )}

        {tab === "tree" && (
          <ToneAgentTree
            nodes={treeNodes}
            selectedNodeId={selectedNodeId}
            onSelectNode={(node) => setSelectedNodeId(node?.id ?? null)}
            locale={locale}
          />
        )}
      </ToneTransitionPanel>

      {selectedParticipant?.latestMessage && (
        <ToneChatMessage
          role="assistant"
          author={`@${selectedParticipant.name}`}
          streaming={selectedParticipant.latestMessage.status === "streaming"}
          status={
            selectedParticipant.latestMessage.status === "error"
              ? "error"
              : selectedParticipant.latestMessage.status === "aborted"
                ? "aborted"
                : "normal"
          }
          error={selectedParticipant.latestMessage.error}
          copyText={selectedParticipant.latestMessage.content || undefined}
          content={
            <ToneStreamMarkdown
              content={selectedParticipant.latestMessage.content}
              mode={
                selectedParticipant.latestMessage.status === "streaming" ? "streaming" : "static"
              }
              isAnimating={selectedParticipant.latestMessage.status === "streaming"}
              size="sm"
              locale={locale}
            />
          }
          locale={locale}
          className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3 py-2.5"
        />
      )}
    </div>
  );
});
