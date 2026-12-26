import { type AppLocale, normalizeAppLocale } from "../lib/brand.ts";
import { generateDesktopNodeSlug } from "../lib/desktop-bridge.ts";
import {
  type HashRoute,
  type NavKey,
  extractHashRouteSlug,
  fdbUriToHashRoute,
  isKnownHashRouteSlug,
  parseHashRoute,
} from "../lib/navigation.ts";
import type { ColorModePreference } from "../lib/theme.ts";
import type {
  AuthMeResponse,
  OrgMode,
  SetupStatusResponse,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "../types.ts";

export type AppGate = "loading" | "setup" | "login" | "ready";

export interface SetupDefaults {
  locale?: AppLocale;
  currency?: string;
  mode?: OrgMode;
  setupTokenRequired?: boolean;
}

export interface RouteStateSlice {
  activeNav: NavKey;
  spaceSlug: string | null;
  vaultTargetFile: string | null;
  routeTargetId: string | null;
  routeSubTarget: string | null;
  routeQuery: Record<string, string> | null;
  lastVaultNav: "spaces" | "tables" | null;
}

export interface NativeNotificationPayload {
  title: string;
  body: string;
  routePath: string;
  tag: string;
  category: "approval";
}

export type ResolvedUriAction =
  | { kind: "noop" }
  | { kind: "external"; url: string }
  | {
      kind: "navigate";
      nav: NavKey;
      spaceSlug?: string;
      target: string | null;
      subTarget: string | null;
      query: Record<string, string> | null;
    };

export interface DesktopEnrollPayload {
  slug: string;
  name: string;
  scope: "personal";
  kind: "desktop_local";
  transport: "reverse_ws";
  max_slots: number;
}

const SIDEBAR_COLLAPSED_STORAGE_KEY = "fdbase.sidebarCollapsed";
const COLOR_MODE_ORDER: readonly ColorModePreference[] = ["light", "dark", "system"];
const SNOOZE_DURATION_MS = 24 * 60 * 60 * 1000;

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  if (typeof HTMLElement !== "undefined" && !(target instanceof HTMLElement)) {
    return false;
  }
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(el.isContentEditable) || Boolean(el.closest?.('[contenteditable="true"]'));
}

export function parsePublicFormTokenFromLocation(pathname?: string, hash?: string): string | null {
  const rawPath =
    typeof pathname === "string"
      ? pathname
      : typeof window !== "undefined"
        ? window.location.pathname
        : "";
  const rawHash =
    typeof hash === "string" ? hash : typeof window !== "undefined" ? window.location.hash : "";

  const pathMatch = /^\/f\/([^/?#]+)/.exec(rawPath.trim());
  if (pathMatch?.[1]) {
    try {
      return decodeURIComponent(pathMatch[1]).trim() || null;
    } catch {
      return pathMatch[1].trim() || null;
    }
  }
  const hashMatch = /^#\/?f\/([^/?#]+)/.exec(rawHash.trim());
  if (hashMatch?.[1]) {
    try {
      return decodeURIComponent(hashMatch[1]).trim() || null;
    } catch {
      return hashMatch[1].trim() || null;
    }
  }
  return null;
}

export function readInitialHash(hash?: string): HashRoute {
  if (typeof hash === "string") return parseHashRoute(hash);
  if (typeof window === "undefined") return parseHashRoute("");
  return parseHashRoute(window.location.hash);
}

export function computeRouteStateFromHash(parsed: HashRoute): RouteStateSlice {
  const isSpaces = parsed.nav === "spaces";
  const lastVaultNav: "spaces" | "tables" | null =
    parsed.nav === "spaces" ? "spaces" : parsed.nav === "tables" ? "tables" : null;
  return {
    activeNav: parsed.nav,
    spaceSlug: parsed.spaceSlug || null,
    vaultTargetFile: isSpaces && parsed.target ? parsed.target : null,
    routeTargetId: !isSpaces && parsed.target ? parsed.target : null,
    routeSubTarget: parsed.subTarget ?? null,
    routeQuery: parsed.query ?? null,
    lastVaultNav,
  };
}

export function hasUnresolvedHashRoute(rawHash: string): boolean {
  const slug = extractHashRouteSlug(rawHash);
  return slug !== null && !isKnownHashRouteSlug(slug);
}

export function reparseHashAfterManifestLoad(
  pendingHash: string,
  resolveSlug?: (slug: string) => NavKey | null,
): RouteStateSlice | null {
  const slug = extractHashRouteSlug(pendingHash);
  if (!slug) return null;
  if (resolveSlug) {
    if (!resolveSlug(slug) && !isKnownHashRouteSlug(slug)) return null;
  } else if (!isKnownHashRouteSlug(slug)) {
    return null;
  }
  return computeRouteStateFromHash(parseHashRoute(pendingHash));
}

export function resolveEffectiveNav(
  activeNav: NavKey,
  manifestLoaded: boolean,
  isNavEnabled: (nav: NavKey) => boolean,
  defaultNav: NavKey,
): NavKey {
  return manifestLoaded && !isNavEnabled(activeNav) ? defaultNav : activeNav;
}

export function cycleColorModePreference(current: ColorModePreference): ColorModePreference {
  const idx = COLOR_MODE_ORDER.indexOf(current);
  if (idx < 0) return COLOR_MODE_ORDER[0];
  return COLOR_MODE_ORDER[(idx + 1) % COLOR_MODE_ORDER.length];
}

export function canUserReadSystemInfo(authDisabled: boolean, auth: AuthMeResponse | null): boolean {
  return authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin";
}

export function formatAppVersionDisplay(
  updateStatus: Pick<SystemUpdateStatus, "current_version"> | null,
  sysInfo: Pick<SystemInfo, "version"> | null,
): string {
  const raw = updateStatus?.current_version?.trim() || sysInfo?.version?.trim() || "";
  return raw.replace(/^v/i, "");
}

export function resolvePreferredSpaceSlug(
  spaces: readonly Pick<SpaceSummary, "slug">[],
  currentSlug: string,
): string {
  if (spaces.length === 0) return currentSlug;
  if (spaces.some((space) => space.slug === currentSlug)) return currentSlug;
  return spaces[0].slug;
}

export function resolveSetupDefaults(
  status: Pick<
    SetupStatusResponse,
    | "default_locale"
    | "base_currency"
    | "mode"
    | "setup_token_required"
    | "requires_bootstrap_token"
  >,
): SetupDefaults {
  const serverLocale = normalizeAppLocale(status.default_locale);
  return {
    locale: serverLocale ?? undefined,
    currency: status.base_currency,
    mode: status.mode,
    setupTokenRequired: Boolean(status.setup_token_required ?? status.requires_bootstrap_token),
  };
}

export function detectApplePlatform(params: {
  macDesktop: boolean;
  desktopPlatform?: string | null;
  navigatorPlatform?: string | null;
  userAgent?: string | null;
}): boolean {
  if (params.macDesktop) return true;
  if (params.desktopPlatform) return params.desktopPlatform === "darwin";
  const raw = params.navigatorPlatform || params.userAgent || "";
  return /Mac|iPhone|iPad|iPod/i.test(raw);
}

export function readSidebarCollapsedPref(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    return store?.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSidebarCollapsedPref(
  collapsed: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Ignore storage write errors.
  }
}

export function normalizePendingApprovalsCount(nextCount: number): number {
  if (!Number.isFinite(nextCount)) return 0;
  return Math.max(0, Math.trunc(nextCount));
}

export function buildApprovalNativeNotification(
  prevCount: number | null,
  nextCount: number,
  locale: string,
): NativeNotificationPayload | null {
  const normalized = normalizePendingApprovalsCount(nextCount);
  if (prevCount === null || normalized <= prevCount) return null;
  const delta = normalized - prevCount;
  const isZh = locale.toLowerCase().startsWith("zh");
  return {
    title: isZh ? "FDBase · 待我拍板" : "FDBase · Approval Required",
    body: isZh
      ? `新增 ${delta} 条待审批事项（当前共 ${normalized} 条），点击处理`
      : `${delta} new pending ${delta === 1 ? "approval" : "approvals"} (${normalized} total). Click to review.`,
    routePath: "/approvals",
    tag: "approvals-pending",
    category: "approval",
  };
}

export function parseApprovalSseCount(rawData: string): number | null {
  try {
    const parsed = JSON.parse(rawData || "{}") as {
      pending_count?: number;
      count?: number;
    };
    const directCount = parsed.pending_count ?? parsed.count;
    if (typeof directCount === "number" && Number.isFinite(directCount)) {
      return normalizePendingApprovalsCount(directCount);
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveNavFromUri(
  uri: string,
  currentSlug: string,
  spaces: readonly Pick<SpaceSummary, "slug">[],
): ResolvedUriAction {
  const trimmed = uri.trim();
  if (!trimmed) return { kind: "noop" };
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: "external", url: trimmed };
  }
  if (trimmed.startsWith("#/")) {
    const parsed = parseHashRoute(trimmed);
    return {
      kind: "navigate",
      nav: parsed.nav,
      spaceSlug: parsed.spaceSlug,
      target: parsed.target ?? null,
      subTarget: parsed.subTarget ?? null,
      query: parsed.query ?? null,
    };
  }
  const route = fdbUriToHashRoute(trimmed, currentSlug);
  if (!route) return { kind: "noop" };
  const resolvedSpace =
    route.spaceSlug && spaces.some((space) => space.slug === route.spaceSlug)
      ? route.spaceSlug
      : route.spaceSlug || currentSlug;
  return {
    kind: "navigate",
    nav: route.nav,
    spaceSlug: resolvedSpace,
    target: route.target ?? null,
    subTarget: route.subTarget ?? null,
    query: route.query ?? null,
  };
}

export function buildDesktopAutoEnrollRequest(
  info?: {
    hostname?: string | null;
    deviceId?: string | null;
    platform?: string | null;
  } | null,
): DesktopEnrollPayload {
  const slug = generateDesktopNodeSlug(info?.hostname ?? undefined, info?.deviceId ?? undefined);
  const name = info?.hostname?.trim()
    ? info.hostname.trim()
    : info?.platform === "darwin"
      ? "Mac Desktop"
      : "FDBase Desktop";
  return {
    slug,
    name,
    scope: "personal",
    kind: "desktop_local",
    transport: "reverse_ws",
    max_slots: 4,
  };
}

export function isDesktopOriginAligned(
  windowOrigin: string | null | undefined,
  serverOriginOrUrl: string | null | undefined,
): boolean {
  const winTrimmed = windowOrigin?.trim();
  const srvTrimmed = serverOriginOrUrl?.trim();
  if (!winTrimmed || winTrimmed === "null" || !srvTrimmed || srvTrimmed === "null") {
    return false;
  }
  try {
    const winUrl = new URL(winTrimmed);
    const srvUrl = new URL(srvTrimmed);
    if (
      (winUrl.protocol !== "http:" && winUrl.protocol !== "https:") ||
      (srvUrl.protocol !== "http:" && srvUrl.protocol !== "https:")
    ) {
      return false;
    }
    return winUrl.origin === srvUrl.origin;
  } catch {
    return false;
  }
}

export function canBindDesktopVfsTokenForView(params: {
  windowOrigin?: string | null;
  serverMeta?: { serverId?: string | null; serverOrigin?: string | null } | null;
  activeServer?: { id?: string | null; url?: string | null; hasToken?: boolean } | null;
  requireUnboundActiveServer?: boolean;
}): boolean {
  const winOrigin = params.windowOrigin?.trim();
  if (!winOrigin || winOrigin === "null") return false;
  try {
    const parsed = new URL(winOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  } catch {
    return false;
  }

  if (params.serverMeta?.serverOrigin) {
    if (!isDesktopOriginAligned(winOrigin, params.serverMeta.serverOrigin)) {
      return false;
    }
  }

  if (params.requireUnboundActiveServer) {
    if (!params.activeServer || params.activeServer.hasToken !== false) {
      return false;
    }
    if (!isDesktopOriginAligned(winOrigin, params.activeServer.url)) {
      return false;
    }
    if (
      params.serverMeta?.serverId &&
      params.activeServer.id &&
      params.serverMeta.serverId !== params.activeServer.id
    ) {
      return false;
    }
    return true;
  }

  if (!params.serverMeta?.serverOrigin && params.activeServer?.url) {
    return isDesktopOriginAligned(winOrigin, params.activeServer.url);
  }
  return true;
}

export function computePostSnoozeUpdateStatus(
  prev: SystemUpdateStatus | null,
  nowMs = Date.now(),
  succeeded = true,
): SystemUpdateStatus | null {
  if (!prev) return null;
  if (!succeeded) {
    return { ...prev, banner_visible: false };
  }
  return {
    ...prev,
    banner_visible: false,
    snoozed_until: new Date(nowMs + SNOOZE_DURATION_MS).toISOString(),
  };
}
