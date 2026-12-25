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

export interface HostSDKFacade {
  readonly sdkVersion: typeof HOST_SDK_VERSION;
  readonly react: HostSDKReactSurface;
  readonly shell: HostSDKShellSurface;
  readonly toneTokens: HostSDKToneTokensSurface;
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
