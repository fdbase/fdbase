import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
} from "react";

import { shellApi } from "@/api/shell";
import { type AppLocale, type BrandConfig, normalizeAppLocale } from "@/lib/brand";
import { ApiError, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import {
  type AppGate,
  type SetupDefaults,
  resolvePreferredSpaceSlug,
  resolveSetupDefaults,
} from "@/shell/app-shell-utils";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { AuthMeResponse, SpaceSummary, SystemInfo, SystemUpdateStatus } from "@/types";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface UseShellBootstrapParams {
  gate: AppGate;
  bootstrapTick: number;
  authDisabled: boolean;
  canReadSystemInfo: boolean;
  mustChangePassword: boolean;
  selectedSpaceSlug: string;
  updateStatus: SystemUpdateStatus | null;
  apiError: string | null;
  tRef: MutableRefObject<TranslateFn>;
  hasExplicitLocaleRef: MutableRefObject<boolean>;
  bootstrapHydratedRef: MutableRefObject<boolean>;
  manifestFetchedRef: MutableRefObject<boolean>;
  setLocale: (locale: AppLocale, explicit?: boolean) => void;
  updateBrand: (raw: (Partial<BrandConfig> & Record<string, unknown>) | null | undefined) => void;
  setGate: Dispatch<SetStateAction<AppGate>>;
  setAuth: Dispatch<SetStateAction<AuthMeResponse | null>>;
  setAuthDisabled: Dispatch<SetStateAction<boolean>>;
  setBootstrapError: Dispatch<SetStateAction<string | null>>;
  setSetupDefaults: Dispatch<SetStateAction<SetupDefaults>>;
  setSysInfo: Dispatch<SetStateAction<SystemInfo | null>>;
  setSpaces: Dispatch<SetStateAction<SpaceSummary[]>>;
  setSelectedSpaceSlug: Dispatch<SetStateAction<string>>;
  setWorkspaceLoaded: Dispatch<SetStateAction<boolean>>;
  setRetryingWorkspace: Dispatch<SetStateAction<boolean>>;
  setApiError: Dispatch<SetStateAction<string | null>>;
  setUpdateStatus: Dispatch<SetStateAction<SystemUpdateStatus | null>>;
  applyPendingApprovalsCount: (nextCount: number) => void;
  refreshPendingApprovals: () => void;
  handleAuthRevoked: () => void;
}

export function useShellBootstrap(params: UseShellBootstrapParams) {
  const {
    gate,
    bootstrapTick,
    authDisabled,
    canReadSystemInfo,
    mustChangePassword,
    selectedSpaceSlug,
    updateStatus,
    apiError,
    tRef,
    hasExplicitLocaleRef,
    bootstrapHydratedRef,
    manifestFetchedRef,
    setLocale,
    updateBrand,
    setGate,
    setAuth,
    setAuthDisabled,
    setBootstrapError,
    setSetupDefaults,
    setSysInfo,
    setSpaces,
    setSelectedSpaceSlug,
    setWorkspaceLoaded,
    setRetryingWorkspace,
    setApiError,
    setUpdateStatus,
    applyPendingApprovalsCount,
    refreshPendingApprovals,
    handleAuthRevoked,
  } = params;

  const refreshWorkspace = useCallback(async () => {
    setRetryingWorkspace(true);
    try {
      const [infoData, spacesData, manifestData] = await Promise.all([
        canReadSystemInfo ? shellApi.getSystemInfo().catch(() => null) : Promise.resolve(null),
        shellApi.listSpaces(),
        shellApi.getUIManifest().catch(() => null),
      ]);
      setSysInfo(infoData);
      if (manifestData) {
        manifestFetchedRef.current = true;
        shellPluginRegistry.applyUIManifest(manifestData);
      }
      const nextSpaces = spacesData.items ?? [];
      setSpaces(nextSpaces);
      const nextSlug = resolvePreferredSpaceSlug(nextSpaces, selectedSpaceSlug);
      if (nextSlug !== selectedSpaceSlug) {
        setSelectedSpaceSlug(nextSlug);
      }
      setApiError(null);
      refreshPendingApprovals();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !authDisabled) {
        handleAuthRevoked();
        return;
      }
      setApiError(formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message);
    } finally {
      setWorkspaceLoaded(true);
      setRetryingWorkspace(false);
    }
  }, [
    authDisabled,
    canReadSystemInfo,
    handleAuthRevoked,
    manifestFetchedRef,
    refreshPendingApprovals,
    selectedSpaceSlug,
    setApiError,
    setRetryingWorkspace,
    setSelectedSpaceSlug,
    setSpaces,
    setSysInfo,
    setWorkspaceLoaded,
    tRef,
  ]);

  // 1-RTT aggregated shell bootstrap (`/api/v1/shell/bootstrap`) with parallel ShellWorkspace prefetch
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void import("@/shell/ShellWorkspace");

    async function bootstrap() {
      try {
        const aggregated = await shellApi
          .getShellBootstrap({ signal: controller.signal, etag: true })
          .catch((err: unknown) => {
            if (isAbortError(err)) throw err;
            return null;
          });
        if (!active) return;

        if (aggregated) {
          if (aggregated.brand) {
            updateBrand(aggregated.brand);
          } else if (aggregated.setup?.brand) {
            updateBrand(aggregated.setup.brand);
          }
          if (aggregated.capabilities) {
            shellPluginRegistry.applyCapabilities(aggregated.capabilities);
          }
          if (aggregated.ui_manifest) {
            manifestFetchedRef.current = true;
            shellPluginRegistry.applyUIManifest(aggregated.ui_manifest);
          }

          const setupStatus = aggregated.setup;
          const serverLocale = normalizeAppLocale(setupStatus?.default_locale);
          if (serverLocale && !hasExplicitLocaleRef.current) {
            setLocale(serverLocale, false);
          }
          if (setupStatus && !setupStatus.initialized) {
            setSetupDefaults(resolveSetupDefaults(setupStatus));
            setGate("setup");
            return;
          }

          if (aggregated.auth_disabled) {
            setAuthDisabled(true);
          } else if (aggregated.me) {
            setAuth(aggregated.me);
            setAuthDisabled(false);
            const userLocale = normalizeAppLocale(
              aggregated.me.user.locale || aggregated.me.org.default_locale,
            );
            if (userLocale && !hasExplicitLocaleRef.current) {
              setLocale(userLocale, false);
            }
          } else {
            setAuth(null);
            setAuthDisabled(false);
            setGate("login");
            return;
          }

          if (aggregated.system_info !== undefined) setSysInfo(aggregated.system_info);
          if (Array.isArray(aggregated.spaces)) {
            const nextSpaces = aggregated.spaces;
            setSpaces(nextSpaces);
            setSelectedSpaceSlug((prev) => resolvePreferredSpaceSlug(nextSpaces, prev));
            bootstrapHydratedRef.current = true;
            setWorkspaceLoaded(true);
          }
          if (typeof aggregated.pending_approvals_count === "number") {
            applyPendingApprovalsCount(aggregated.pending_approvals_count);
          }
          if (aggregated.update_status !== undefined) setUpdateStatus(aggregated.update_status);
          setApiError(null);
          setGate("ready");
          return;
        }

        // Legacy fallback when `/api/v1/shell/bootstrap` returns 404
        const [status, meResult, manifestResult] = await Promise.all([
          shellApi.getSetupStatus(),
          shellApi
            .getMe()
            .then((me) => ({ ok: true as const, me }))
            .catch((err: unknown) => ({ ok: false as const, err })),
          shellApi.getUIManifest({ signal: controller.signal, etag: true }).catch(() => null),
        ]);
        if (!active) return;

        if (manifestResult) {
          manifestFetchedRef.current = true;
          shellPluginRegistry.applyUIManifest(manifestResult);
        }
        if (status.brand) {
          updateBrand(status.brand);
        } else {
          shellApi
            .getBrand()
            .then((b) => {
              if (active) updateBrand(b);
            })
            .catch(() => {});
        }

        const serverLocale = normalizeAppLocale(status.default_locale);
        if (serverLocale && !hasExplicitLocaleRef.current) setLocale(serverLocale, false);
        if (!status.initialized) {
          setSetupDefaults(resolveSetupDefaults(status));
          setGate("setup");
          return;
        }

        if (meResult.ok) {
          setAuth(meResult.me);
          setAuthDisabled(false);
          const userLocale = normalizeAppLocale(
            meResult.me.user.locale || meResult.me.org.default_locale,
          );
          if (userLocale && !hasExplicitLocaleRef.current) setLocale(userLocale, false);
          setGate("ready");
        } else {
          const err = meResult.err;
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            setAuth(null);
            setAuthDisabled(false);
            setGate("login");
          } else if (err instanceof ApiError && err.status === 404) {
            setAuthDisabled(true);
            setGate("ready");
          } else {
            setBootstrapError(
              formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message,
            );
          }
        }
      } catch (err) {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          setAuthDisabled(true);
          setGate("ready");
          return;
        }
        setBootstrapError(formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message);
      }
    }

    void bootstrap();
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    applyPendingApprovalsCount,
    bootstrapHydratedRef,
    bootstrapTick,
    hasExplicitLocaleRef,
    manifestFetchedRef,
    setApiError,
    setAuth,
    setAuthDisabled,
    setBootstrapError,
    setGate,
    setLocale,
    setSelectedSpaceSlug,
    setSetupDefaults,
    setSpaces,
    setSysInfo,
    setUpdateStatus,
    setWorkspaceLoaded,
    tRef,
    updateBrand,
  ]);

  // Hydrate workspace when ready and not already hydrated by aggregated bootstrap
  useEffect(() => {
    if (gate !== "ready" || mustChangePassword) return;
    if (bootstrapHydratedRef.current) {
      bootstrapHydratedRef.current = false;
      if (!manifestFetchedRef.current) {
        manifestFetchedRef.current = true;
        void shellApi
          .getUIManifest({ etag: true })
          .then((manifest) => {
            if (manifest) shellPluginRegistry.applyUIManifest(manifest);
          })
          .catch(() => {});
      }
      return;
    }
    let active = true;
    const controller = new AbortController();
    Promise.all([
      canReadSystemInfo
        ? shellApi.getSystemInfo({ signal: controller.signal }).catch(() => null)
        : Promise.resolve(null),
      shellApi.listSpaces({ signal: controller.signal }),
      shellApi.getPendingApprovalsCount({ signal: controller.signal }).catch(() => null),
      !manifestFetchedRef.current
        ? shellApi.getUIManifest({ signal: controller.signal, etag: true }).catch(() => null)
        : Promise.resolve(null),
    ])
      .then(([infoData, spacesData, pendingCount, manifestData]) => {
        if (!active) return;
        setSysInfo(infoData);
        if (manifestData) {
          manifestFetchedRef.current = true;
          shellPluginRegistry.applyUIManifest(manifestData);
        }
        const nextSpaces = spacesData.items ?? [];
        setSpaces(nextSpaces);
        setSelectedSpaceSlug((prev) => resolvePreferredSpaceSlug(nextSpaces, prev));
        setApiError(null);
        if (typeof pendingCount === "number") applyPendingApprovalsCount(pendingCount);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 401 && !authDisabled) {
          handleAuthRevoked();
          return;
        }
        setApiError(formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message);
      })
      .finally(() => {
        if (active) setWorkspaceLoaded(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    applyPendingApprovalsCount,
    authDisabled,
    bootstrapHydratedRef,
    canReadSystemInfo,
    gate,
    handleAuthRevoked,
    manifestFetchedRef,
    mustChangePassword,
    setApiError,
    setSelectedSpaceSlug,
    setSpaces,
    setSysInfo,
    setWorkspaceLoaded,
    tRef,
  ]);

  // Admin-only lazy system update probe
  useEffect(() => {
    if (gate !== "ready" || mustChangePassword || !canReadSystemInfo || updateStatus !== null) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    void shellApi
      .getSystemUpdateStatus({ signal: controller.signal })
      .then((res) => {
        if (active) setUpdateStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [canReadSystemInfo, gate, mustChangePassword, setUpdateStatus, updateStatus]);

  // Auto-recover global connection banner when browser regains network connectivity
  useEffect(() => {
    if (gate !== "ready" || !apiError) return;
    const onOnline = () => void refreshWorkspace();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [apiError, gate, refreshWorkspace]);

  return { refreshWorkspace };
}
