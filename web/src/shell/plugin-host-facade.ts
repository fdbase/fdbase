import {
  Fragment,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  IFRAME_SANDBOX_ATTR,
  isSafeFdbNavigateUri,
  validateIframeEntryUrl,
} from "./iframe-security.ts";
import { STANDARD_UI_SLOTS, shellPluginRegistry } from "./plugin-registry.ts";

/**
 * Fixed Host Shell SDK SemVer contract shared with official Tier 1.5 Trusted ESM plugins
 * via the nonce-protected `<script type="importmap">` bridge.
 */
export const HOST_SDK_VERSION = "1.0.0" as const;

/**
 * Frozen inventory of guaranteed exported symbol paths on the Host SDK Facade.
 * CI symbol regression tests assert every symbol remains present so host upgrades
 * never break externally deployed official Tier 1.5 ESM bundles.
 */
export const HOST_SDK_EXPORT_SYMBOLS = Object.freeze([
  "sdkVersion",
  "react.createElement",
  "react.Fragment",
  "react.useState",
  "react.useEffect",
  "react.useMemo",
  "react.useCallback",
  "react.useRef",
  "react.useContext",
  "react.useSyncExternalStore",
  "shell.standardSlots",
  "shell.registry",
  "shell.isSafeFdbNavigateUri",
  "shell.validateIframeEntryUrl",
  "shell.iframeSandboxAttr",
  "toneTokens.readCssVar",
  "toneTokens.resolveThemeMode",
  "api.request",
  "api.get",
  "api.post",
  "events.subscribe",
  "events.emit",
  "approvals.listPending",
  "approvals.decide",
] as const);

export type HostSDKExportSymbol = (typeof HOST_SDK_EXPORT_SYMBOLS)[number];

export interface HostSDKReactSurface {
  readonly createElement: typeof createElement;
  readonly Fragment: typeof Fragment;
  readonly useState: typeof useState;
  readonly useEffect: typeof useEffect;
  readonly useMemo: typeof useMemo;
  readonly useCallback: typeof useCallback;
  readonly useRef: typeof useRef;
  readonly useContext: typeof useContext;
  readonly useSyncExternalStore: typeof useSyncExternalStore;
}

export interface HostSDKShellSurface {
  readonly standardSlots: typeof STANDARD_UI_SLOTS;
  readonly registry: typeof shellPluginRegistry;
  readonly isSafeFdbNavigateUri: typeof isSafeFdbNavigateUri;
  readonly validateIframeEntryUrl: typeof validateIframeEntryUrl;
  readonly iframeSandboxAttr: typeof IFRAME_SANDBOX_ATTR;
}

export interface HostSDKToneTokensSurface {
  readonly readCssVar: (tokenName: string) => string;
  readonly resolveThemeMode: () => "light" | "dark";
}

export interface HostSDKApiSurface {
  readonly request: <T = unknown>(
    pluginSlug: string,
    path: string,
    init?: RequestInit,
  ) => Promise<T>;
  readonly get: <T = unknown>(pluginSlug: string, path: string) => Promise<T>;
  readonly post: <T = unknown>(pluginSlug: string, path: string, body?: unknown) => Promise<T>;
}

export interface HostSDKEventsSurface {
  readonly subscribe: (topic: string, listener: (detail: unknown) => void) => () => void;
  readonly emit: (topic: string, detail?: unknown) => void;
}

export interface HostSDKApprovalsSurface {
  readonly listPending: (spaceSlug?: string) => Promise<unknown>;
  readonly decide: (
    approvalId: string,
    decision: "approve" | "reject",
    note?: string,
  ) => Promise<unknown>;
}

export interface HostSDKFacade {
  readonly sdkVersion: typeof HOST_SDK_VERSION;
  readonly react: HostSDKReactSurface;
  readonly shell: HostSDKShellSurface;
  readonly toneTokens: HostSDKToneTokensSurface;
  readonly api: HostSDKApiSurface;
  readonly events: HostSDKEventsSurface;
  readonly approvals: HostSDKApprovalsSurface;
}

function readToneCssVar(tokenName: string): string {
  const normalized = tokenName.trim();
  if (!normalized.startsWith("--tone-")) {
    return "";
  }
  if (typeof window === "undefined" || typeof document === "undefined") {
    return "";
  }
  const root = document.documentElement;
  if (!root || typeof window.getComputedStyle !== "function") {
    return "";
  }
  return window.getComputedStyle(root).getPropertyValue(normalized).trim();
}

function resolveToneThemeMode(): "light" | "dark" {
  if (typeof document === "undefined") {
    return "light";
  }
  const root = document.documentElement;
  if (!root) {
    return "light";
  }
  if (root.classList.contains("dark") || root.dataset.theme === "dark") {
    return "dark";
  }
  return "light";
}

const SAFE_PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;

function resolveScopedHostApiPath(pluginSlug: string, rawPath: string): string {
  const slug = pluginSlug.trim();
  const path = rawPath.trim();
  if (!SAFE_PLUGIN_SLUG_RE.test(slug)) {
    throw new Error(`Invalid plugin slug for HostSDKFacade.api: ${pluginSlug}`);
  }
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    path.split("/").includes("..")
  ) {
    throw new Error(`Unsafe relative path for HostSDKFacade.api: ${rawPath}`);
  }
  // Allow same-origin table APIs or plugin-scoped /api/v1/ext/routes/<slug>/* endpoints only.
  if (
    path.startsWith(`/api/v1/ext/routes/${slug}/`) ||
    path === `/api/v1/ext/routes/${slug}` ||
    path.startsWith("/api/v1/tables/") ||
    path.startsWith("/api/v1/spaces/")
  ) {
    return path;
  }
  return `/api/v1/ext/routes/${slug}${path}`;
}

async function hostApiRequest<T = unknown>(
  pluginSlug: string,
  rawPath: string,
  init?: RequestInit,
): Promise<T> {
  const target = resolveScopedHostApiPath(pluginSlug, rawPath);
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  const res = await fetch(target, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  if (!res.ok) {
    throw new Error(`HostSDKFacade.api request failed (${res.status}) for ${target}`);
  }
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    return (await res.json()) as T;
  }
  return (await res.text()) as T;
}

const hostEventListeners = new Map<string, Set<(detail: unknown) => void>>();

function subscribeHostEvent(topic: string, listener: (detail: unknown) => void): () => void {
  const key = topic.trim();
  if (!key || typeof listener !== "function") {
    return () => undefined;
  }
  let bucket = hostEventListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    hostEventListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket?.delete(listener);
    if (bucket && bucket.size === 0) {
      hostEventListeners.delete(key);
    }
  };
}

function emitHostEvent(topic: string, detail?: unknown): void {
  const key = topic.trim();
  if (!key) return;
  const bucket = hostEventListeners.get(key);
  if (!bucket || bucket.size === 0) return;
  for (const listener of Array.from(bucket)) {
    try {
      listener(detail);
    } catch {
      // Isolate listener faults from other subscribers.
    }
  }
}

async function listPendingHostApprovals(spaceSlug?: string): Promise<unknown> {
  const qs = spaceSlug?.trim()
    ? `?status=pending&space_slug=${encodeURIComponent(spaceSlug.trim())}`
    : "?status=pending";
  const res = await fetch(`/api/v1/approvals${qs}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`HostSDKFacade.approvals.listPending failed (${res.status})`);
  }
  return res.json();
}

async function decideHostApproval(
  approvalId: string,
  decision: "approve" | "reject",
  note?: string,
): Promise<unknown> {
  const id = approvalId.trim();
  if (!id || id.includes("/") || id.includes("..")) {
    throw new Error("Invalid approvalId");
  }
  const res = await fetch(`/api/v1/approvals/${encodeURIComponent(id)}/${decision}`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(note ? { note } : {}),
  });
  if (!res.ok) {
    throw new Error(`HostSDKFacade.approvals.decide failed (${res.status})`);
  }
  return res.json();
}

const HOST_SDK_FACADE_SINGLETON: HostSDKFacade = Object.freeze({
  sdkVersion: HOST_SDK_VERSION,
  react: Object.freeze({
    createElement,
    Fragment,
    useState,
    useEffect,
    useMemo,
    useCallback,
    useRef,
    useContext,
    useSyncExternalStore,
  }),
  shell: Object.freeze({
    standardSlots: STANDARD_UI_SLOTS,
    registry: shellPluginRegistry,
    isSafeFdbNavigateUri,
    validateIframeEntryUrl,
    iframeSandboxAttr: IFRAME_SANDBOX_ATTR,
  }),
  toneTokens: Object.freeze({
    readCssVar: readToneCssVar,
    resolveThemeMode: resolveToneThemeMode,
  }),
  api: Object.freeze({
    request: hostApiRequest,
    get: <T = unknown>(pluginSlug: string, path: string) =>
      hostApiRequest<T>(pluginSlug, path, { method: "GET" }),
    post: <T = unknown>(pluginSlug: string, path: string, body?: unknown) =>
      hostApiRequest<T>(pluginSlug, path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
  }),
  events: Object.freeze({
    subscribe: subscribeHostEvent,
    emit: emitHostEvent,
  }),
  approvals: Object.freeze({
    listPending: listPendingHostApprovals,
    decide: decideHostApproval,
  }),
});

/**
 * Returns the frozen singleton Host SDK Facade exposed to Tier 1.5 Trusted ESM plugins.
 */
export function getHostSDKFacade(): HostSDKFacade {
  return HOST_SDK_FACADE_SINGLETON;
}

/**
 * Resolves a dotted symbol path (from HOST_SDK_EXPORT_SYMBOLS) on a HostSDKFacade instance.
 */
export function hasHostSDKFacadeSymbol(facade: HostSDKFacade, symbolPath: string): boolean {
  const parts = symbolPath.split(".");
  let cursor: unknown = facade;
  for (const part of parts) {
    if (cursor === null || typeof cursor !== "object" || !(part in cursor)) {
      return false;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor !== undefined;
}

export const HOST_SDK_GLOBAL_KEY = "__FDBASE_HOST_SDK__" as const;

/**
 * Exposes the frozen Host SDK Facade on a target global object as a non-writable property
 * for the static importmap bridge without mutating existing installations.
 */
export function installHostSDKFacadeGlobal(
  target: Record<string, unknown> = globalThis,
): HostSDKFacade {
  const facade = getHostSDKFacade();
  if (!(HOST_SDK_GLOBAL_KEY in target)) {
    Object.defineProperty(target, HOST_SDK_GLOBAL_KEY, {
      value: facade,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  return facade;
}
