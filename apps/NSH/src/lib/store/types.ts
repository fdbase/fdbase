/**
 * Shared types, preference keys, and constants for the NSH reactive store.
 */
import type { RouteParams, WorkbenchRoute } from "../types";

export interface HistoryEntry {
  route: WorkbenchRoute;
  params: RouteParams;
}

export interface PendingPairLink {
  origin: string;
  code?: string | null;
  fingerprint?: string | null;
}

export interface WindowBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PendingDeepLinkEntry {
  rawUri: string;
  generation: number;
  queuedAt: number;
}

export interface HighlightTarget {
  kind: "approval" | "conversation" | "message" | "bot_thread" | "resource";
  id: string;
  route: WorkbenchRoute;
  conversationId?: string;
  approvalId?: string;
  anchor?: string;
  requestedAt: number;
  seq: number;
}

export interface OsNotificationRequest {
  kind: "approval" | "completed" | "failed";
  title: string;
  body?: string;
  requestId?: string;
  approvalId?: string;
  conversationId?: string;
  inAppNotificationId?: string;
  route?: WorkbenchRoute;
  params?: RouteParams;
  forceWhileFocused?: boolean;
}

export interface ConversationActivityInput {
  conversationId: string;
  title?: string;
  body?: string;
  severity?: "unread" | "failed";
  route?: WorkbenchRoute;
  params?: RouteParams;
  marker?: string;
}

export type StoreThemeSlug = "tone-paper-light" | "tone-obsidian-dark" | "tone-slate-pro";

export interface ConnectionStatus {
  state: "connected" | "reconnecting" | "offline";
  attempt: number;
  sinceMs: number | null;
  lastError?: string | null;
}

export const PREF_APPEARANCE = "fdbase.pref.appearance";
export const PREF_THEME_PRESET = "fdbase.pref.themePreset";
export const PREF_INSTALLED_THEMES = "fdbase.pref.installedThemes";
export const PREF_ACCENT_COLOR = "fdbase.pref.accentColor";
export const PREF_TYPOGRAPHY = "fdbase.pref.typography";
export const PREF_SIDEBAR = "fdbase.pref.sidebarCollapsed";
export const PREF_SIDEBAR_MODE = "fdbase.pref.sidebarMode";
export const PREF_NAV_ORDER = "fdbase.pref.navOrder";
export const PREF_SPACE = "fdbase.pref.activeSpaceId";
export const PREF_ROUTE = "fdbase.pref.activeRoute";
export const PREF_WINDOW_BOUNDS = "fdbase.pref.windowBounds";

export const NARROW_WINDOW_BREAKPOINT = 920;
export const DEEP_LINK_QUEUE_TTL_MS = 15_000;
