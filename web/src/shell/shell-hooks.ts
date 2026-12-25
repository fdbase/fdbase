import { type ReactNode, createContext, createElement, useContext, useMemo } from "react";

import type { FdbNavigateHandler, HashRoute, NavKey } from "../lib/navigation.ts";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "../types.ts";
import {
  type ShellCapabilitiesContextValue,
  type ShellCapabilitiesSnapshot,
  ShellPluginRegistry,
  ShellRegistryContext,
  type ShellViewRenderContext,
  type UseShellCapabilitiesOptions,
  shellPluginRegistry,
  useResourceDrawerTarget,
  useShellCapabilities,
  useShellSlots,
  useVisibleShellSlots,
} from "./plugin-registry.ts";

export {
  useResourceDrawerTarget,
  useShellCapabilities,
  useShellSlots,
  useVisibleShellSlots,
  type ShellCapabilitiesContextValue,
  type ShellCapabilitiesSnapshot,
  type UseShellCapabilitiesOptions,
};

export interface ShellNavigateOptions {
  spaceSlug?: string;
  target?: string | null;
  subTarget?: string | null;
  query?: Record<string, string> | null;
}

export interface ShellAuthSliceInput {
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  canReadSystemInfo?: boolean;
  sysInfo: SystemInfo | null;
  updateStatus: SystemUpdateStatus | null;
  demoMode: boolean;
  setUpdateStatus: (status: SystemUpdateStatus | null) => void;
  onAuthRevoked: () => void;
  onSettingsSignOut: () => void;
  onProvidersChanged: (count: number) => void;
  onOrgUpdated: (org: AuthOrg) => void;
  onUserUpdated: (user: AuthUser) => void;
}

export interface ShellAuthContextValue extends ShellAuthSliceInput {
  readonly user: AuthUser | null;
  readonly org: AuthOrg | null;
  readonly currentUserId: string | undefined;
  readonly baseCurrency: string;
  readonly isAdmin: boolean;
  readonly isPersonalMode: boolean;
  readonly canReadSystemInfo: boolean;
}

export interface ShellSpaceSliceInput {
  spaces: SpaceSummary[];
  currentSpace?: SpaceSummary | undefined;
  selectedSpaceSlug: string;
  workspaceLoaded: boolean;
  apiError: string | null;
  setSelectedSpaceSlug: (slug: string) => void;
  onOpenCreateSpace: () => void;
  onRefreshWorkspace: () => Promise<void>;
  onWorkspaceChanged: () => void;
  onRefreshPendingApprovals: () => void;
}

export interface ShellSpaceContextValue extends ShellSpaceSliceInput {
  readonly currentSpace: SpaceSummary | undefined;
}

export interface ShellNavigationSliceInput {
  activeNav: NavKey;
  vaultTargetFile: string | null;
  routeTargetId: string | null;
  routeSubTarget: string | null;
  routeQuery: Record<string, string> | null;
  newChatCounter: number;
  paletteOpen?: boolean;
  shortcutsOpen?: boolean;
  mobileNavOpen?: boolean;
  mobileCaptureOpen?: boolean;
  createSpaceOpen?: boolean;
  setVaultTargetFile: (path: string | null) => void;
  setRouteTargetId: (id: string | null) => void;
  setRouteSubTarget?: (sub: string | null) => void;
  setRouteQuery: (query: Record<string, string> | null) => void;
  navigateTo: (nav: NavKey, opts?: ShellNavigateOptions) => void;
  syncHash: (route: HashRoute, opts?: { replace?: boolean }) => void;
  onNavigateUri: FdbNavigateHandler;
  onOpenPalette?: () => void;
  onOpenShortcuts?: () => void;
  onSetMobileNavOpen?: (open: boolean) => void;
  onOpenMobileCapture?: () => void;
}

export interface ShellNavigationContextValue extends ShellNavigationSliceInput {
  readonly selectView: (nav: NavKey, opts?: ShellNavigateOptions) => void;
  readonly paletteOpen: boolean;
  readonly shortcutsOpen: boolean;
  readonly mobileNavOpen: boolean;
  readonly mobileCaptureOpen: boolean;
  readonly createSpaceOpen: boolean;
}

const ShellAuthContext = createContext<ShellAuthContextValue | null>(null);
const ShellSpaceContext = createContext<ShellSpaceContextValue | null>(null);
const ShellNavigationContext = createContext<ShellNavigationContextValue | null>(null);

export interface ShellContextProviderProps {
  auth: ShellAuthSliceInput;
  space: ShellSpaceSliceInput;
  navigation: ShellNavigationSliceInput;
  registry?: ShellPluginRegistry;
  children?: ReactNode;
}

/**
 * Granular Shell Context Provider.
 * Memoizes `auth`, `space`, `navigation`, and `registry` slices independently by field identity
 * so route transitions never force unrelated `useShellAuth`, `useShellSpace`, or `useShellCapabilities`
 * consumers to re-render.
 */
export function ShellContextProvider({
  auth,
  space,
  navigation,
  registry = shellPluginRegistry,
  children,
}: ShellContextProviderProps) {
  const {
    auth: authMe,
    authDisabled,
    canReadSystemInfo: explicitCanReadSysInfo,
    sysInfo,
    updateStatus,
    demoMode,
    setUpdateStatus,
    onAuthRevoked,
    onSettingsSignOut,
    onProvidersChanged,
    onOrgUpdated,
    onUserUpdated,
  } = auth;

  const authValue = useMemo<ShellAuthContextValue>(() => {
    const user = authMe?.user ?? null;
    const org = authMe?.org ?? null;
    const isAdmin = Boolean(authDisabled || user?.role === "owner" || user?.role === "admin");
    const isPersonalMode = org?.mode === "opc";
    const canReadSystemInfo = explicitCanReadSysInfo ?? isAdmin;
    return Object.freeze({
      auth: authMe,
      user,
      org,
      currentUserId: user?.id,
      baseCurrency: org?.base_currency || "USD",
      authDisabled,
      isAdmin,
      isPersonalMode,
      canReadSystemInfo,
      sysInfo,
      updateStatus,
      demoMode,
      setUpdateStatus,
      onAuthRevoked,
      onSettingsSignOut,
      onProvidersChanged,
      onOrgUpdated,
      onUserUpdated,
    });
  }, [
    authDisabled,
    authMe,
    demoMode,
    explicitCanReadSysInfo,
    onAuthRevoked,
    onOrgUpdated,
    onProvidersChanged,
    onSettingsSignOut,
    onUserUpdated,
    setUpdateStatus,
    sysInfo,
    updateStatus,
  ]);

  const {
    spaces,
    currentSpace: explicitCurrentSpace,
    selectedSpaceSlug,
    workspaceLoaded,
    apiError,
    setSelectedSpaceSlug,
    onOpenCreateSpace,
    onRefreshWorkspace,
    onWorkspaceChanged,
    onRefreshPendingApprovals,
  } = space;

  const hasExplicitCurrentSpace = "currentSpace" in space;
  const spaceBySlug = useMemo(() => {
    if (hasExplicitCurrentSpace || spaces.length <= 16) return null;
    const map = new Map<string, SpaceSummary>();
    for (let i = 0; i < spaces.length; i += 1) {
      const s = spaces[i]!;
      if (!map.has(s.slug)) map.set(s.slug, s);
    }
    return map;
  }, [hasExplicitCurrentSpace, spaces]);
  const resolvedCurrentSpace = useMemo<SpaceSummary | undefined>(
    () =>
      hasExplicitCurrentSpace
        ? explicitCurrentSpace
        : spaceBySlug
          ? (spaceBySlug.get(selectedSpaceSlug) ?? spaces[0])
          : (spaces.find((s) => s.slug === selectedSpaceSlug) ?? spaces[0]),
    [explicitCurrentSpace, hasExplicitCurrentSpace, selectedSpaceSlug, spaceBySlug, spaces],
  );

  const spaceValue = useMemo<ShellSpaceContextValue>(
    () =>
      Object.freeze({
        spaces,
        currentSpace: resolvedCurrentSpace,
        selectedSpaceSlug,
        workspaceLoaded,
        apiError,
        setSelectedSpaceSlug,
        onOpenCreateSpace,
        onRefreshWorkspace,
        onWorkspaceChanged,
        onRefreshPendingApprovals,
      }),
    [
      apiError,
      onOpenCreateSpace,
      onRefreshPendingApprovals,
      onRefreshWorkspace,
      onWorkspaceChanged,
      resolvedCurrentSpace,
      selectedSpaceSlug,
      setSelectedSpaceSlug,
      spaces,
      workspaceLoaded,
    ],
  );

  const {
    activeNav,
    vaultTargetFile,
    routeTargetId,
    routeSubTarget,
    routeQuery,
    newChatCounter,
    paletteOpen = false,
    shortcutsOpen = false,
    mobileNavOpen = false,
    mobileCaptureOpen = false,
    createSpaceOpen = false,
    setVaultTargetFile,
    setRouteTargetId,
    setRouteSubTarget,
    setRouteQuery,
    navigateTo,
    syncHash,
    onNavigateUri,
    onOpenPalette,
    onOpenShortcuts,
    onSetMobileNavOpen,
    onOpenMobileCapture,
  } = navigation;

  const navigationValue = useMemo<ShellNavigationContextValue>(
    () =>
      Object.freeze({
        activeNav,
        vaultTargetFile,
        routeTargetId,
        routeSubTarget,
        routeQuery,
        newChatCounter,
        paletteOpen,
        shortcutsOpen,
        mobileNavOpen,
        mobileCaptureOpen,
        createSpaceOpen,
        setVaultTargetFile,
        setRouteTargetId,
        setRouteSubTarget,
        setRouteQuery,
        navigateTo,
        selectView: navigateTo,
        syncHash,
        onNavigateUri,
        onOpenPalette,
        onOpenShortcuts,
        onSetMobileNavOpen,
        onOpenMobileCapture,
      }),
    [
      activeNav,
      createSpaceOpen,
      mobileCaptureOpen,
      mobileNavOpen,
      navigateTo,
      newChatCounter,
      onNavigateUri,
      onOpenMobileCapture,
      onOpenPalette,
      onOpenShortcuts,
      onSetMobileNavOpen,
      paletteOpen,
      routeQuery,
      routeSubTarget,
      routeTargetId,
      setRouteQuery,
      setRouteSubTarget,
      setRouteTargetId,
      setVaultTargetFile,
      shortcutsOpen,
      syncHash,
      vaultTargetFile,
    ],
  );

  return createElement(
    ShellRegistryContext.Provider,
    { value: registry },
    createElement(
      ShellAuthContext.Provider,
      { value: authValue },
      createElement(
        ShellSpaceContext.Provider,
        { value: spaceValue },
        createElement(ShellNavigationContext.Provider, { value: navigationValue }, children),
      ),
    ),
  );
}

export function useShellAuth(): ShellAuthContextValue {
  const ctx = useContext(ShellAuthContext);
  if (ctx === null) {
    throw new Error("useShellAuth must be used within a ShellContextProvider");
  }
  return ctx;
}

/**
 * Optional variant of `useShellAuth()` that returns `null` when rendered outside
 * `<ShellContextProvider>` (e.g. isolated leaf component SSR/unit tests).
 */
export function useOptionalShellAuth(): ShellAuthContextValue | null {
  return useContext(ShellAuthContext);
}

export function useShellSpace(): ShellSpaceContextValue {
  const ctx = useContext(ShellSpaceContext);
  if (ctx === null) {
    throw new Error("useShellSpace must be used within a ShellContextProvider");
  }
  return ctx;
}

export function useShellNavigation(): ShellNavigationContextValue {
  const ctx = useContext(ShellNavigationContext);
  if (ctx === null) {
    throw new Error("useShellNavigation must be used within a ShellContextProvider");
  }
  return ctx;
}

/**
 * Internal probe checking whether granular Shell contexts are currently mounted above this component.
 */
export function useHasShellContext(): boolean {
  const auth = useContext(ShellAuthContext);
  const space = useContext(ShellSpaceContext);
  const nav = useContext(ShellNavigationContext);
  return auth !== null && space !== null && nav !== null;
}

/**
 * Converts a legacy monolithic `ShellViewRenderContext` into granular `{ auth, space, navigation }` slices.
 */
export function splitRenderContextToSlices(ctx: ShellViewRenderContext): {
  auth: ShellAuthSliceInput;
  space: ShellSpaceSliceInput;
  navigation: ShellNavigationSliceInput;
} {
  return {
    auth: {
      auth: ctx.auth,
      authDisabled: ctx.authDisabled,
      canReadSystemInfo: ctx.canReadSystemInfo,
      sysInfo: ctx.sysInfo,
      updateStatus: ctx.updateStatus,
      demoMode: ctx.demoMode,
      setUpdateStatus: ctx.setUpdateStatus,
      onAuthRevoked: ctx.onAuthRevoked,
      onSettingsSignOut: ctx.onSettingsSignOut,
      onProvidersChanged: ctx.onProvidersChanged,
      onOrgUpdated: ctx.onOrgUpdated,
      onUserUpdated: ctx.onUserUpdated,
    },
    space: {
      spaces: ctx.spaces,
      currentSpace: ctx.currentSpace,
      selectedSpaceSlug: ctx.selectedSpaceSlug,
      workspaceLoaded: ctx.workspaceLoaded,
      apiError: ctx.apiError,
      setSelectedSpaceSlug: ctx.setSelectedSpaceSlug,
      onOpenCreateSpace: ctx.onOpenCreateSpace,
      onRefreshWorkspace: ctx.onRefreshWorkspace,
      onWorkspaceChanged: ctx.onWorkspaceChanged,
      onRefreshPendingApprovals: ctx.onRefreshPendingApprovals,
    },
    navigation: {
      activeNav: ctx.activeNav,
      vaultTargetFile: ctx.vaultTargetFile,
      routeTargetId: ctx.routeTargetId,
      routeSubTarget: ctx.routeSubTarget,
      routeQuery: ctx.routeQuery,
      newChatCounter: ctx.newChatCounter,
      setVaultTargetFile: ctx.setVaultTargetFile,
      setRouteTargetId: ctx.setRouteTargetId,
      setRouteQuery: ctx.setRouteQuery,
      navigateTo: ctx.navigateTo,
      syncHash: ctx.syncHash,
      onNavigateUri: ctx.onNavigateUri,
    },
  };
}

/**
 * Reconstructs a backwards-compatible `ShellViewRenderContext` adapter ONLY for external/test
 * plugins that still implement `renderView(ctx)` instead of `component`.
 */
export function buildCompatViewRenderContext(
  auth: ShellAuthContextValue,
  space: ShellSpaceContextValue,
  navigation: ShellNavigationContextValue,
): ShellViewRenderContext {
  return {
    activeNav: navigation.activeNav,
    spaces: space.spaces,
    currentSpace: space.currentSpace,
    selectedSpaceSlug: space.selectedSpaceSlug,
    workspaceLoaded: space.workspaceLoaded,
    apiError: space.apiError,
    auth: auth.auth,
    authDisabled: auth.authDisabled,
    canReadSystemInfo: auth.canReadSystemInfo,
    sysInfo: auth.sysInfo,
    updateStatus: auth.updateStatus,
    demoMode: auth.demoMode,
    vaultTargetFile: navigation.vaultTargetFile,
    routeTargetId: navigation.routeTargetId,
    routeSubTarget: navigation.routeSubTarget,
    routeQuery: navigation.routeQuery,
    newChatCounter: navigation.newChatCounter,
    setSelectedSpaceSlug: space.setSelectedSpaceSlug,
    setVaultTargetFile: navigation.setVaultTargetFile,
    setRouteTargetId: navigation.setRouteTargetId,
    setRouteQuery: navigation.setRouteQuery,
    setUpdateStatus: auth.setUpdateStatus,
    navigateTo: navigation.navigateTo,
    syncHash: navigation.syncHash,
    onNavigateUri: navigation.onNavigateUri,
    onAuthRevoked: auth.onAuthRevoked,
    onRefreshPendingApprovals: space.onRefreshPendingApprovals,
    onRefreshWorkspace: space.onRefreshWorkspace,
    onWorkspaceChanged: space.onWorkspaceChanged,
    onOpenCreateSpace: space.onOpenCreateSpace,
    onSettingsSignOut: auth.onSettingsSignOut,
    onProvidersChanged: auth.onProvidersChanged,
    onOrgUpdated: auth.onOrgUpdated,
    onUserUpdated: auth.onUserUpdated,
  };
}

export function ShellCompatContextBridge({
  context,
  registry,
  children,
}: {
  context: ShellViewRenderContext;
  registry?: ShellPluginRegistry;
  children: ReactNode;
}) {
  const outerRegistry = useContext(ShellRegistryContext);
  const resolvedRegistry =
    registry ??
    (outerRegistry !== null &&
    typeof outerRegistry === "object" &&
    typeof (outerRegistry as ShellPluginRegistry).getCapabilitiesSnapshot === "function"
      ? (outerRegistry as ShellPluginRegistry)
      : undefined);
  const slices = splitRenderContextToSlices(context);
  return createElement(
    ShellContextProvider,
    {
      registry: resolvedRegistry,
      auth: slices.auth,
      space: slices.space,
      navigation: slices.navigation,
    },
    children,
  );
}
