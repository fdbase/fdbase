/**
 * Default cross-module Side Pane renderers & typed convenience openers wiring
 * `apps/NSH/src/views/sidepane-panes/` into `sidePaneRegistry` (`docs/design/side-pane.md` §4 & Phase 2).
 */
import type { JSX } from "nsh";
import type { WorkflowRunDetail } from "../../api/workflows";
import { t } from "../../lib/i18n";
import { openDeepLink } from "../../lib/store";
import type {
  CalendarEventSummary,
  MeetingDetail,
  MemoryEntry,
  WorkspaceNode,
} from "../../lib/types";
import {
  CalendarEventSidePane,
  MeetingSidePane,
  WorkflowRunSidePane,
  WorkspaceNodeSidePane,
  type WorkspaceSidePaneKind,
} from "../../views/sidepane-panes";
import { openSidePaneTab } from "./sidePaneStore";
import type { SidePaneRendererContext, SidePaneTab } from "./sidePaneTypes";

function openLinkedUriFromSidePane(uri: string): void {
  const clean = uri.trim();
  if (!clean) return;
  const wsMatch = /^fdb:\/\/(?:[^/]+\/)?(page|table|file|memory)\/(.+)$/i.exec(clean);
  if (wsMatch) {
    const kindToken = wsMatch[1].toLowerCase();
    const id = wsMatch[2];
    const tabKind = kindToken === "table" ? "workspace_table" : "workspace_doc";
    openSidePaneTab({
      key: clean,
      kind: tabKind,
      title: id,
      uri: clean,
      scope: "workspace",
      meta: { nodeId: id, targetId: id, nodeKind: kindToken },
    });
    return;
  }
  openDeepLink(clean);
}

/** Built-in cross-module renderer for `calendar_event`, `meeting`, `workflow_run`, `workspace_doc`, and `workspace_table`. */
export function renderDefaultCrossModuleTab(ctx: SidePaneRendererContext): JSX.Element | null {
  const tab = ctx.tab;
  const meta = tab.meta ?? {};

  switch (tab.kind) {
    case "calendar_event":
      return (
        <CalendarEventSidePane
          eventId={typeof meta.eventId === "string" ? meta.eventId : undefined}
          initialEvent={(meta.initialEvent as CalendarEventSummary | undefined) ?? null}
          onOpenLinkedUri={openLinkedUriFromSidePane}
        />
      );
    case "meeting":
      return (
        <MeetingSidePane
          meetingId={typeof meta.meetingId === "string" ? meta.meetingId : undefined}
          initialDetail={(meta.initialDetail as MeetingDetail | undefined) ?? null}
        />
      );
    case "workflow_run":
      return (
        <WorkflowRunSidePane
          runId={typeof meta.runId === "string" ? meta.runId : undefined}
          workflowId={typeof meta.workflowId === "string" ? meta.workflowId : undefined}
          workflowName={
            typeof meta.workflowName === "string" ? meta.workflowName : tab.title
          }
          initialDetail={(meta.initialDetail as WorkflowRunDetail | undefined) ?? null}
        />
      );
    case "workspace_doc":
    case "workspace_table": {
      const rawNodeKind = typeof meta.nodeKind === "string" ? meta.nodeKind : undefined;
      const wsKind: WorkspaceSidePaneKind =
        tab.kind === "workspace_table"
          ? "workspace_table"
          : rawNodeKind === "file" || rawNodeKind === "memory" || rawNodeKind === "page"
            ? rawNodeKind
            : "workspace_doc";
      return (
        <WorkspaceNodeSidePane
          kind={wsKind}
          nodeId={typeof meta.nodeId === "string" ? meta.nodeId : undefined}
          targetId={
            typeof meta.targetId === "string"
              ? meta.targetId
              : typeof meta.tableId === "string"
                ? meta.tableId
                : undefined
          }
          uri={tab.uri ?? undefined}
          title={tab.title}
          testID={meta.fromAgentAsset ? "agent-asset-preview" : undefined}
        />
      );
    }
    default:
      return null;
  }
}

/* ── Typed Cross-Module Openers ─────────────────────────────────────────── */

export function openCalendarEventInSidePane(ev: CalendarEventSummary): SidePaneTab {
  const uri = `fdb://calendar/event/${ev.id}`;
  return openSidePaneTab({
    key: uri,
    kind: "calendar_event",
    title: ev.title || t("nav.calendar"),
    subtitle: ev.starts_at,
    icon: "calendar",
    scope: "workspace",
    uri,
    meta: { eventId: ev.id, calendarId: ev.calendar_id, initialEvent: ev },
  });
}

export function openMeetingInSidePane(
  meetingId: string,
  title?: string,
  initialDetail?: MeetingDetail | null,
): SidePaneTab {
  const uri = `fdb://meeting/${meetingId}`;
  return openSidePaneTab({
    key: uri,
    kind: "meeting",
    title: title?.trim() || initialDetail?.meeting.title || t("nav.meetings"),
    icon: "mic",
    scope: "workspace",
    uri,
    meta: { meetingId, initialDetail: initialDetail ?? undefined },
  });
}

export function openWorkflowRunInSidePane(params: {
  runId: string;
  workflowId?: string;
  workflowName?: string;
  initialDetail?: WorkflowRunDetail | null;
}): SidePaneTab {
  const uri = `fdb://workflow/run/${params.runId}`;
  return openSidePaneTab({
    key: uri,
    kind: "workflow_run",
    title: params.workflowName?.trim() || t("nav.workflows"),
    subtitle: params.runId.slice(0, 8),
    icon: "workflow",
    scope: "workspace",
    uri,
    meta: {
      runId: params.runId,
      workflowId: params.workflowId,
      workflowName: params.workflowName,
      initialDetail: params.initialDetail ?? undefined,
    },
  });
}

export function openWorkspaceNodeInSidePane(node: WorkspaceNode): SidePaneTab {
  const isTable = node.node_kind === "table";
  const uri = node.target_uri || `fdb://${node.node_kind}/${node.id}`;
  return openSidePaneTab({
    key: uri,
    kind: isTable ? "workspace_table" : "workspace_doc",
    title: node.title_cache || node.id,
    subtitle: node.node_kind,
    icon: isTable ? "table-2" : node.node_kind === "file" ? "file" : "file-text",
    scope: "workspace",
    uri,
    meta: { nodeId: node.id, targetId: node.id, nodeKind: node.node_kind },
  });
}

export function openMemoryEntryInSidePane(entry: MemoryEntry): SidePaneTab {
  const uri = `fdb://memory/${entry.id}`;
  const title = entry.summary_line?.trim() || entry.content.replace(/\s+/g, " ").trim().slice(0, 32) || t("nav.memory");
  return openSidePaneTab({
    key: uri,
    kind: "workspace_doc",
    title,
    subtitle: t("nav.memory"),
    icon: "brain",
    scope: "workspace",
    uri,
    meta: { nodeId: entry.id, targetId: entry.id, nodeKind: "memory" },
  });
}

export function openCompanionChatInSidePane(contextLabel?: string): SidePaneTab {
  return openSidePaneTab({
    key: "agent_chat:companion",
    kind: "agent_chat",
    title: t("sidepane.launcher.chat"),
    icon: "message-square",
    scope: "workspace",
    meta: contextLabel ? { contextLabel } : undefined,
  });
}
