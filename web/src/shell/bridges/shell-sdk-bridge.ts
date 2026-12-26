import type { HostSDKFacade } from "../plugin-host-facade.ts";
import type { TablePluginSlotRegistry } from "../../components/tables/table-plugin-slots.ts";

/**
 * Stable ESM importmap bridge (`@fdbase/shell-sdk` -> `/assets/shell-sdk-bridge.js`)
 * consumed by official Ed25519-signed Tier 1.5 Trusted ESM plugins.
 *
 * Intentionally zero runtime dependencies: delegates all React, Shell, and Tone token calls
 * to the frozen `globalThis.__FDBASE_HOST_SDK__` singleton installed by `main.tsx`, ensuring
 * zero React duplication and zero main bundle inflation.
 */
export const HOST_SDK_VERSION = "1.1.0" as const;
export const HOST_SDK_GLOBAL_KEY = "__FDBASE_HOST_SDK__" as const;
export const HOST_TABLE_SLOTS_GLOBAL_KEY = "__FDBASE_TABLE_SLOTS__" as const;

type GlobalWithHostSDK = typeof globalThis & {
  [HOST_SDK_GLOBAL_KEY]?: HostSDKFacade;
  [HOST_TABLE_SLOTS_GLOBAL_KEY]?: TablePluginSlotRegistry;
};

function readHostSDKRaw(): HostSDKFacade | undefined {
  return (globalThis as GlobalWithHostSDK)[HOST_SDK_GLOBAL_KEY];
}

export function isHostSDKInstalled(): boolean {
  const sdk = readHostSDKRaw();
  return Boolean(sdk && typeof sdk === "object" && sdk.sdkVersion === HOST_SDK_VERSION);
}

export function getHostSDK(): HostSDKFacade {
  const sdk = readHostSDKRaw();
  if (!sdk) {
    throw new Error(
      `[FDBase Shell SDK] Host facade (${HOST_SDK_GLOBAL_KEY}) is not installed on globalThis.`,
    );
  }
  return sdk;
}

export function getTablePluginSlotRegistry(): TablePluginSlotRegistry | null {
  return (globalThis as GlobalWithHostSDK)[HOST_TABLE_SLOTS_GLOBAL_KEY] ?? null;
}

export const sdkVersion = HOST_SDK_VERSION;

export const createElement: HostSDKFacade["react"]["createElement"] = ((...args: unknown[]) =>
  (getHostSDK().react.createElement as (...a: unknown[]) => unknown)(
    ...args,
  )) as HostSDKFacade["react"]["createElement"];

export const Fragment: HostSDKFacade["react"]["Fragment"] = (readHostSDKRaw()?.react.Fragment ??
  Symbol.for("react.fragment")) as HostSDKFacade["react"]["Fragment"];

export const useState: HostSDKFacade["react"]["useState"] = ((...args: unknown[]) =>
  (getHostSDK().react.useState as (...a: unknown[]) => unknown)(
    ...args,
  )) as HostSDKFacade["react"]["useState"];

export const useEffect: HostSDKFacade["react"]["useEffect"] = (...args) =>
  getHostSDK().react.useEffect(...args);

export const useMemo: HostSDKFacade["react"]["useMemo"] = (...args) =>
  getHostSDK().react.useMemo(...args);

export const useCallback: HostSDKFacade["react"]["useCallback"] = (...args) =>
  getHostSDK().react.useCallback(...args);

export const useRef: HostSDKFacade["react"]["useRef"] = ((...args: unknown[]) =>
  (getHostSDK().react.useRef as (...a: unknown[]) => unknown)(
    ...args,
  )) as HostSDKFacade["react"]["useRef"];

export const useContext: HostSDKFacade["react"]["useContext"] = (...args) =>
  getHostSDK().react.useContext(...args);

export const useSyncExternalStore: HostSDKFacade["react"]["useSyncExternalStore"] = (...args) =>
  getHostSDK().react.useSyncExternalStore(...args);

export const react = Object.freeze({
  createElement,
  Fragment,
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
  useContext,
  useSyncExternalStore,
});

export function getShellRegistry(): HostSDKFacade["shell"]["registry"] {
  return getHostSDK().shell.registry;
}

export function getStandardSlots(): HostSDKFacade["shell"]["standardSlots"] {
  return getHostSDK().shell.standardSlots;
}

export function isSafeFdbNavigateUri(uri: string): boolean {
  return getHostSDK().shell.isSafeFdbNavigateUri(uri);
}

export function validateIframeEntryUrl(
  rawUrl: string | null | undefined,
  allowedOrigins?: ReadonlyArray<string>,
): string | null {
  return getHostSDK().shell.validateIframeEntryUrl(rawUrl, allowedOrigins);
}

export function getIframeSandboxAttr(): string {
  return getHostSDK().shell.iframeSandboxAttr;
}

export const shell = Object.freeze({
  get registry() {
    return getShellRegistry();
  },
  get standardSlots() {
    return getStandardSlots();
  },
  get tableSlots() {
    return getTablePluginSlotRegistry();
  },
  get iframeSandboxAttr() {
    return getIframeSandboxAttr();
  },
  isSafeFdbNavigateUri,
  validateIframeEntryUrl,
});

export function readCssVar(tokenName: string): string {
  return getHostSDK().toneTokens.readCssVar(tokenName);
}

export function resolveThemeMode(): "light" | "dark" {
  return getHostSDK().toneTokens.resolveThemeMode();
}

export const toneTokens = Object.freeze({
  readCssVar,
  resolveThemeMode,
});

export const api = Object.freeze({
  requestJson: <T = unknown>(
    ...args: Parameters<HostSDKFacade["api"]["requestJson"]>
  ): Promise<T> => getHostSDK().api.requestJson<T>(...args),
});

export const context = Object.freeze({
  getSnapshot: () => getHostSDK().context.getSnapshot(),
  subscribe: (listener: () => void) => getHostSDK().context.subscribe(listener),
});

export const events = Object.freeze({
  emit: (topic: string, payload?: unknown) => getHostSDK().events.emit(topic, payload),
  subscribe: (topic: string, listener: (payload: unknown) => void) =>
    getHostSDK().events.subscribe(topic, listener),
});

export default Object.freeze({
  HOST_SDK_VERSION,
  HOST_SDK_GLOBAL_KEY,
  HOST_TABLE_SLOTS_GLOBAL_KEY,
  sdkVersion,
  isHostSDKInstalled,
  getHostSDK,
  getTablePluginSlotRegistry,
  react,
  shell,
  toneTokens,
  api,
  context,
  events,
  createElement,
  Fragment,
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
  useContext,
  useSyncExternalStore,
  getShellRegistry,
  getStandardSlots,
  isSafeFdbNavigateUri,
  validateIframeEntryUrl,
  getIframeSandboxAttr,
  readCssVar,
  resolveThemeMode,
});
