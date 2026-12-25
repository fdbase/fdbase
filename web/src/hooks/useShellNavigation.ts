import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
} from "react";

import { getDesktopBridge } from "@/lib/desktop-bridge";
import {
  type FdbNavigateHandler,
  type HashRoute,
  type NavKey,
  serializeHashRoute,
} from "@/lib/navigation";
import {
  type RouteStateSlice,
  resolveNavFromUri,
  resolvePostManifestHashRoute,
} from "@/shell/app-shell-utils";
import type { ShellCapabilitiesContextValue } from "@/shell/plugin-registry";
import type { SpaceSummary } from "@/types";

export interface UseShellNavigationParams {
  shellCapabilities: ShellCapabilitiesContextValue;
  shellCapabilitiesRef: MutableRefObject<ShellCapabilitiesContextValue>;
  selectedSpaceSlug: string;
  selectedSpaceSlugRef: MutableRefObject<string>;
  spacesRef: MutableRefObject<SpaceSummary[]>;
  activeNav: NavKey;
  effectiveNav: NavKey;
  pendingExternalHashRef: MutableRefObject<string | null>;
  setSelectedSpaceSlug: Dispatch<SetStateAction<string>>;
  setCreateOpen: Dispatch<SetStateAction<boolean>>;
  setActiveNav: Dispatch<SetStateAction<NavKey>>;
  setLastVaultNav: Dispatch<SetStateAction<"spaces" | "tables">>;
  setVaultTargetFile: Dispatch<SetStateAction<string | null>>;
  setRouteTargetId: Dispatch<SetStateAction<string | null>>;
  setRouteSubTarget: Dispatch<SetStateAction<string | null>>;
  setRouteQuery: Dispatch<SetStateAction<Record<string, string> | null>>;
}

export function useShellNavigation({
  shellCapabilities,
  shellCapabilitiesRef,
  selectedSpaceSlug,
  selectedSpaceSlugRef,
  spacesRef,
  activeNav,
  effectiveNav,
  pendingExternalHashRef,
  setSelectedSpaceSlug,
  setCreateOpen,
  setActiveNav,
  setLastVaultNav,
  setVaultTargetFile,
  setRouteTargetId,
  setRouteSubTarget,
  setRouteQuery,
}: UseShellNavigationParams) {
  const applyRouteSlice = useCallback(
    (slice: RouteStateSlice) => {
      setCreateOpen(false);
      setActiveNav(slice.activeNav);
      if (slice.spaceSlug) setSelectedSpaceSlug(slice.spaceSlug);
      if (slice.lastVaultNav) setLastVaultNav(slice.lastVaultNav);
      setVaultTargetFile(slice.vaultTargetFile);
      setRouteTargetId(slice.routeTargetId);
      setRouteSubTarget(slice.routeSubTarget);
      setRouteQuery(slice.routeQuery);
    },
    [
      setActiveNav,
      setCreateOpen,
      setLastVaultNav,
      setRouteQuery,
      setRouteSubTarget,
      setRouteTargetId,
      setSelectedSpaceSlug,
      setVaultTargetFile,
    ],
  );

  const syncHash = useCallback(
    (route: HashRoute, opts?: { replace?: boolean }) => {
      if (typeof window === "undefined") return;
      const nextHash = serializeHashRoute(route, shellCapabilitiesRef.current.registry);
      if (window.location.hash !== nextHash) {
        if (opts?.replace) {
          window.history.replaceState(null, "", nextHash);
        } else {
          window.history.pushState(null, "", nextHash);
        }
      }
    },
    [shellCapabilitiesRef],
  );

  const navigateTo = useCallback(
    (
      nav: NavKey,
      opts?: {
        spaceSlug?: string;
        target?: string | null;
        subTarget?: string | null;
        query?: Record<string, string> | null;
      },
    ) => {
      pendingExternalHashRef.current = null;
      const caps = shellCapabilitiesRef.current;
      const resolvedNav: NavKey = caps.isNavEnabled(nav) ? nav : caps.defaultNav;
      const nextSpace = opts?.spaceSlug ?? selectedSpaceSlugRef.current;
      if (opts?.spaceSlug) setSelectedSpaceSlug(opts.spaceSlug);
      setCreateOpen(false);
      setActiveNav(resolvedNav);
      if (resolvedNav === "spaces" || resolvedNav === "tables") {
        setLastVaultNav(resolvedNav === "spaces" ? "spaces" : "tables");
      }
      if (resolvedNav === "spaces") {
        setVaultTargetFile(opts?.target ?? null);
        setRouteTargetId(null);
      } else {
        setVaultTargetFile(null);
        setRouteTargetId(opts?.target ?? null);
      }
      setRouteSubTarget(opts?.subTarget ?? null);
      setRouteQuery(opts?.query ?? null);
      syncHash({
        nav: resolvedNav,
        spaceSlug: nextSpace,
        target: opts?.target ?? undefined,
        subTarget: opts?.subTarget ?? undefined,
        query: opts?.query ?? undefined,
      });
    },
    [
      pendingExternalHashRef,
      selectedSpaceSlugRef,
      setActiveNav,
      setCreateOpen,
      setLastVaultNav,
      setRouteQuery,
      setRouteSubTarget,
      setRouteTargetId,
      setSelectedSpaceSlug,
      setVaultTargetFile,
      shellCapabilitiesRef,
      syncHash,
    ],
  );

  // Re-resolve deferred external plugin deep-links (`#/<external-nav>/<subpath>`) once ui-manifest loads,
  // or keep URL hash synchronized when ui-manifest disables the requested route.
  useEffect(() => {
    if (shellCapabilities.manifestLoaded && pendingExternalHashRef.current !== null) {
      const pendingHash = pendingExternalHashRef.current;
      pendingExternalHashRef.current = null;
      const resolved = resolvePostManifestHashRoute(
        pendingHash,
        shellCapabilities.isNavEnabled,
        shellCapabilities.defaultNav,
        shellCapabilities.registry,
      );
      if (resolved.kind === "resolved") {
        applyRouteSlice(resolved.slice);
        return;
      }
      setActiveNav(resolved.nav);
      syncHash({ nav: resolved.nav, spaceSlug: selectedSpaceSlug }, { replace: true });
      return;
    }
    if (effectiveNav !== activeNav) {
      syncHash({ nav: effectiveNav, spaceSlug: selectedSpaceSlug }, { replace: true });
    }
  }, [
    activeNav,
    applyRouteSlice,
    effectiveNav,
    pendingExternalHashRef,
    selectedSpaceSlug,
    setActiveNav,
    shellCapabilities.defaultNav,
    shellCapabilities.isNavEnabled,
    shellCapabilities.manifestLoaded,
    shellCapabilities.registry,
    syncHash,
  ]);

  const handleNavigateUri: FdbNavigateHandler = useCallback(
    (uri: string) => {
      const caps = shellCapabilitiesRef.current;
      const action = resolveNavFromUri(
        uri,
        selectedSpaceSlugRef.current,
        spacesRef.current,
        caps.registry,
      );
      if (action.kind === "noop") return;
      if (action.kind === "external") {
        const bridge = getDesktopBridge();
        if (bridge && typeof bridge.openExternal === "function") {
          void bridge.openExternal(action.url);
          return;
        }
        window.open(action.url, "_blank", "noopener,noreferrer");
        return;
      }
      navigateTo(action.nav, {
        spaceSlug: action.spaceSlug,
        target: action.target,
        subTarget: action.subTarget,
        query: action.query,
      });
    },
    [navigateTo, selectedSpaceSlugRef, shellCapabilitiesRef, spacesRef],
  );

  return { syncHash, navigateTo, handleNavigateUri, applyRouteSlice };
}
