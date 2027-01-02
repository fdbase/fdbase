/**
 * Pure resource deep-link target resolver for `store.ts` `applyResourceDeepLink`.
 */
import type { DeepLinkValidationResult, RouteParams, WorkbenchRoute } from "./types";

export interface ResolvedResourceDeepLink {
  spaceRef?: string;
  route: WorkbenchRoute;
  params: RouteParams;
  highlight?: {
    kind: "conversation" | "resource";
    id: string;
    route: WorkbenchRoute;
    conversationId?: string;
    anchor?: string;
  };
}

export function resolveResourceDeepLink(verdict: DeepLinkValidationResult): ResolvedResourceDeepLink {
  const res = verdict.parsed?.kind === "resource" ? verdict.parsed.resource : null;
  const route = verdict.route ?? res?.routePath ?? "";
  const anchor = res?.anchor ?? (route.includes("#") ? route.split("#")[1] : undefined);
  const cleanRoute = route.split("#")[0];
  const spaceRef = res?.space;

  const tablesMatch = /\/tables\/([^/?#]+)/.exec(cleanRoute);
  const convMatch = /\/conversations\/([^/?#]+)/.exec(cleanRoute);
  const pagesMatch = /\/pages\/([^/?#]+)/.exec(cleanRoute);
  const filesMatch = /\/files\/([^/?#]+)/.exec(cleanRoute);
  const calendarEventMatch = /\/calendar\/(?:events?\/)?([^/?#]+)/.exec(cleanRoute);
  const calendarRootMatch = /\/calendar(?:[/?#]|$)/.test(cleanRoute);
  const meetingsMatch = /\/meetings\/(?:meetings?\/)?([^/?#]+)/.exec(cleanRoute);
  const meetingsRootMatch = /\/meetings(?:[/?#]|$)/.test(cleanRoute);

  if (
    res?.provider === "calendar" ||
    res?.kind === "calendar" ||
    res?.kind === "event" ||
    calendarEventMatch ||
    calendarRootMatch
  ) {
    const eventId =
      res?.id ?? (calendarEventMatch ? decodeURIComponent(calendarEventMatch[1]) : undefined);
    return {
      spaceRef,
      route: "calendar",
      params: { ...(eventId ? { eventId } : {}), ...(anchor ? { anchor } : {}) },
      highlight: eventId ? { kind: "resource", id: eventId, route: "calendar", anchor } : undefined,
    };
  }

  if (
    res?.provider === "meetings" ||
    res?.provider === "meeting" ||
    res?.kind === "meeting" ||
    meetingsMatch ||
    meetingsRootMatch
  ) {
    const meetingId =
      res?.id || (meetingsMatch ? decodeURIComponent(meetingsMatch[1]) : undefined);
    return {
      spaceRef,
      route: "meetings",
      params: { ...(meetingId ? { nodeId: meetingId } : {}), ...(anchor ? { anchor } : {}) },
      highlight: meetingId ? { kind: "resource", id: meetingId, route: "meetings", anchor } : undefined,
    };
  }

  if (res?.provider === "tables" || res?.kind === "table" || tablesMatch) {
    const tableId = res?.id ?? (tablesMatch ? decodeURIComponent(tablesMatch[1]) : undefined);
    return {
      spaceRef,
      route: "tables",
      params: { ...(tableId ? { tableId } : {}), ...(anchor ? { anchor } : {}) },
      highlight: tableId ? { kind: "resource", id: tableId, route: "workspace", anchor } : undefined,
    };
  }

  if (
    res?.provider === "conversations" ||
    res?.provider === "chat" ||
    res?.kind === "conversation" ||
    convMatch
  ) {
    const conversationId = res?.id ?? (convMatch ? decodeURIComponent(convMatch[1]) : undefined);
    return {
      spaceRef,
      route: "agent",
      params: { ...(conversationId ? { conversationId } : {}), ...(anchor ? { anchor } : {}) },
      highlight: conversationId
        ? { kind: "conversation", id: conversationId, route: "agent", conversationId, anchor }
        : undefined,
    };
  }

  if (res?.provider === "files" || res?.kind === "file" || filesMatch) {
    const fileId = res?.id ?? (filesMatch ? decodeURIComponent(filesMatch[1]) : undefined);
    return {
      spaceRef,
      route: "files",
      params: { ...(fileId ? { fileId } : {}), ...(anchor ? { anchor } : {}) },
      highlight: fileId ? { kind: "resource", id: fileId, route: "workspace", anchor } : undefined,
    };
  }

  if (res?.provider === "memory" || res?.kind === "memory" || cleanRoute.includes("/memory")) {
    return { spaceRef, route: "memory", params: anchor ? { anchor } : {} };
  }

  const workflowsMatch = /\/workflows(?:\/runs)?\/([^/?#]+)/.exec(cleanRoute);
  if (
    res?.provider === "workflows" ||
    res?.kind === "workflow" ||
    res?.kind === "workflow_run" ||
    cleanRoute.includes("/workflows")
  ) {
    const runId = res?.id ?? (workflowsMatch ? decodeURIComponent(workflowsMatch[1]) : undefined);
    return {
      spaceRef,
      route: "workflows",
      params: { ...(runId ? { runId } : {}), ...(anchor ? { anchor } : {}) },
    };
  }

  const pageId = res?.id ?? (pagesMatch ? decodeURIComponent(pagesMatch[1]) : undefined);
  return {
    spaceRef,
    route: "pages",
    params: { ...(pageId ? { pageId } : {}), ...(anchor ? { anchor } : {}) },
    highlight: pageId ? { kind: "resource", id: pageId, route: "workspace", anchor } : undefined,
  };
}
