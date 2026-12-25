import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState,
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
  hasUnresolvedHashRoute,
  reparseHashAfterManifestLoad,
  resolveNavFromUri,
} from "@/shell/app-shell-utils";
import type { ShellCapabilitiesContextValue } from "@/shell/plugin-registry";
import type { SpaceSummary } from "@/types";

export interface UseShellNavigationParams {
  initialRawHash: string;
  shellCapabilities: ShellCapabilitiesContextValue;
  shellCapabilitiesRef: MutableRefObject<ShellCapabilitiesContextValue>;
  selectedSpaceSlugRef: MutableRefObject<string>;
  spacesRef: MutableRefObject<SpaceSummary[]>;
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
  initialRawHash,
  shellCapabilities,
  shellCapabilitiesRef,
  selectedSpaceSlugRef,
  spacesRef,
  setSelectedSpaceSlug,
  setCreateOpen,
  setActiveNav,
  setLastVaultNav,
  setVaultTargetFile,
  setRouteTargetId,
  setRouteSubTarget,
  setRouteQuery,
}: UseShellNavigationParams) {
  const [pendingDeepLinkHash, setPendingDeepLinkHash] = useState<string | null>(() =>
    hasUnresolvedHashRoute(initialRawHash) ? initialRawHash : null,
  );

  const applyRouteSlice = useCallback(
    (slice: RouteStateSlice) => {
      setActiveNav(slice.activeNav);
      if (slice.spaceSlug) setSelectedSpaceSlug(slice.spaceSlug);
      setVaultTargetFile(slice.vaultTargetFile);
      setRouteTargetId(slice.routeTargetId);
      setRouteSubTarget(slice.routeSubTarget);
      setRouteQuery(slice.routeQuery);
      if (slice.lastVaultNav) setLastVaultNav(slice.lastVaultNav);
    },
    [
      setActiveNav,
      setLastVaultNav,
      setRouteQuery,
      setRouteSubTarget,
      setRouteTargetId,
      setSelectedSpaceSlug,
      setVaultTargetFile,
    ],
  );

  const syncHash = useCallback((route: HashRoute, opts?: { replace?: boolean }) => {
    if (typeof window === "undefined") return;
    const nextHash = serializeHashRoute(route);
    if (window.location.hash !== nextHash) {
      if (opts?.replace) {
        window.history.replaceState(null, "", nextHash);
      } else {
        window.history.pushState(null, "", nextHash);
      }
    }
  }, []);

  const resolvedPendingSlice = useMemo(
    () =>
      pendingDeepLinkHash && shellCapabilities.manifestLoaded
        ? reparseHashAfterManifestLoad(pendingDeepLinkHash, (s) =>
            shellCapabilities.registry.resolveNavFromSlug(s),
          )
        : null,
    [pendingDeepLinkHash, shellCapabilities],
  );

  // Re-parse unresolved deep-link hash (e.g. #/<external-plugin>/<subpath>) once ui-manifest loads
  useEffect(() => {
    if (!pendingDeepLinkHash) return;
    let active = true;
    const tryResolvePending = () => {
      if (!active) return;
      if (typeof window !== "undefined" && window.location.hash !== pendingDeepLinkHash) {
        setPendingDeepLinkHash(null);
        return;
      }
      if (!shellCapabilities.registry.getCapabilitiesSnapshot().manifestLoaded) return;
      const slice = reparseHashAfterManifestLoad(pendingDeepLinkHash, (s) =>
        shellCapabilities.registry.resolveNavFromSlug(s),
      );
      if (slice) {
        applyRouteSlice(slice);
        setPendingDeepLinkHash(null);
      }
    };
    const unsubscribe = shellCapabilities.registry.subscribe(tryResolvePending);
    // Cover the render-to-effect race when manifestLoaded already flipped before subscribe attached.
    queueMicrotask(tryResolvePending);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [applyRouteSlice, pendingDeepLinkHash, shellCapabilities.registry]);

  const clearPendingDeepLink = useCallback(() => setPendingDeepLinkHash(null), []);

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
      setPendingDeepLinkHash(null);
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

  const handleNavigateUri: FdbNavigateHandler = useCallback(
    (uri: string) => {
      const action = resolveNavFromUri(uri, selectedSpaceSlugRef.current, spacesRef.current);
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
    [navigateTo, selectedSpaceSlugRef, spacesRef],
  );

  return {
    pendingDeepLinkHash,
    resolvedPendingSlice,
    applyRouteSlice,
    clearPendingDeepLink,
    syncHash,
    navigateTo,
    handleNavigateUri,
  };
}
