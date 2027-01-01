import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  ApiRequestError,
  clearStoredToken,
  ensureDesktopApiReady,
  getStoredToken,
  humanizeApiError,
  onUnauthorized,
  refreshDesktopApiBaseUrl,
  setStoredToken,
} from '../api/client';
import {
  desktopBridge,
  type WorkspaceServerEntry,
} from '../api/desktopBridge';
import { fetchMe, fetchSetupStatus, fetchVersion } from '../api/endpoints';
import type {
  OrgSummary,
  SetupStatusResponse,
  UserSummary,
  VersionInfo,
} from '../api/types';
import type { BootState } from './app-store-contexts';

const LOCAL_POLL_INTERVAL_MS = 600;
const LOCAL_POLL_MAX_ATTEMPTS = 60;

function isLocalReadyState(state: string): boolean {
  return state === 'ready' || state === 'running';
}

function isLocalFailedState(state: string): boolean {
  return state === 'error' || state === 'failed';
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface UseAppBootstrapParams {
  isEmbeddedDesktop: boolean;
  bootEpoch: number;
  isLocalWorkspaceRef: MutableRefObject<boolean>;
  setBootState: Dispatch<SetStateAction<BootState>>;
  setBootError: Dispatch<SetStateAction<string | null>>;
  setSessionExpired: Dispatch<SetStateAction<boolean>>;
  setBootEpoch: Dispatch<SetStateAction<number>>;
  setActiveWorkspaceId: Dispatch<SetStateAction<string | null>>;
  setWorkspaces: Dispatch<SetStateAction<readonly WorkspaceServerEntry[]>>;
  setSetupStatus: Dispatch<SetStateAction<SetupStatusResponse | null>>;
  setVersionInfo: Dispatch<SetStateAction<VersionInfo | null>>;
  setToken: Dispatch<SetStateAction<string | null>>;
  setUser: Dispatch<SetStateAction<UserSummary | null>>;
  setOrg: Dispatch<SetStateAction<OrgSummary | null>>;
  resetSessionData: () => void;
  refreshAll: () => Promise<void>;
}

/**
 * Manages global 401 unauthorized recovery and initial desktop/web boot
 * hydration (local zero-login vs setup/auth).
 */
export function useAppBootstrap({
  isEmbeddedDesktop,
  bootEpoch,
  isLocalWorkspaceRef,
  setBootState,
  setBootError,
  setSessionExpired,
  setBootEpoch,
  setActiveWorkspaceId,
  setWorkspaces,
  setSetupStatus,
  setVersionInfo,
  setToken,
  setUser,
  setOrg,
  resetSessionData,
  refreshAll,
}: UseAppBootstrapParams): void {
  useEffect(() => {
    return onUnauthorized(() => {
      clearStoredToken();
      resetSessionData();
      if (isEmbeddedDesktop && isLocalWorkspaceRef.current) {
        setSessionExpired(false);
        setBootState('local_starting');
        setBootEpoch((prev) => prev + 1);
        return;
      }
      setSessionExpired(true);
      setBootState((prev) => (prev === 'setup' ? 'setup' : 'unauthenticated'));
    });
  }, [
    isEmbeddedDesktop,
    isLocalWorkspaceRef,
    resetSessionData,
    setBootEpoch,
    setBootState,
    setSessionExpired,
  ]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    const bootstrap = async () => {
      setBootError(null);
      await ensureDesktopApiReady();
      if (cancelled) return;

      if (isEmbeddedDesktop) {
        const [wbCtx, listed] = await Promise.all([
          desktopBridge.getWorkbenchContext(),
          desktopBridge.listWorkspaces(),
        ]);
        if (cancelled) return;

        const resolvedActiveId =
          wbCtx?.activeServerId ?? listed?.activeServerId ?? 'local';
        setActiveWorkspaceId(resolvedActiveId);
        if (listed) {
          setWorkspaces(listed.servers);
        }
        const isLocalInstance =
          !resolvedActiveId || resolvedActiveId === 'local';
        isLocalWorkspaceRef.current = isLocalInstance;

        if (isLocalInstance) {
          let localStatus = await desktopBridge.getLocalInstanceStatus();
          if (cancelled) return;

          if (
            localStatus &&
            (localStatus.state === 'idle' || localStatus.state === 'stopped')
          ) {
            setBootState('local_starting');
            localStatus =
              (await desktopBridge.startLocalInstance()) ?? localStatus;
            if (cancelled) return;
          }

          if (localStatus && isLocalFailedState(localStatus.state)) {
            setBootState('local_failed');
            return;
          }

          if (localStatus && !isLocalReadyState(localStatus.state)) {
            setBootState('local_starting');
            let ready = false;
            for (
              let attempt = 0;
              attempt < LOCAL_POLL_MAX_ATTEMPTS;
              attempt += 1
            ) {
              await sleepWithSignal(LOCAL_POLL_INTERVAL_MS, controller.signal);
              if (cancelled) return;
              const polled = await desktopBridge.getLocalInstanceStatus();
              if (cancelled) return;
              if (!polled || isLocalReadyState(polled.state)) {
                ready = true;
                break;
              }
              if (isLocalFailedState(polled.state)) {
                setBootState('local_failed');
                return;
              }
            }
            if (!ready) {
              setBootState('local_failed');
              return;
            }
          }

          await refreshDesktopApiBaseUrl();
          if (cancelled) return;

          void fetchVersion(controller.signal)
            .then((v) => {
              if (!cancelled && v) setVersionInfo(v);
            })
            .catch(() => {});

          const hydrateLocalWithExchange = async (): Promise<boolean> => {
            const session = await desktopBridge.exchangeLocalSession();
            if (cancelled || !session?.token) return false;
            setStoredToken(session.token);
            const me = await fetchMe(controller.signal);
            if (cancelled) return false;
            setToken(session.token);
            setUser(me.user);
            setOrg(me.org);
            setSetupStatus({ initialized: true, site_name: me.org.name });
            setSessionExpired(false);
            setBootState('ready');
            void refreshAll();
            return true;
          };

          try {
            const stored = getStoredToken();
            if (stored) {
              try {
                const me = await fetchMe(controller.signal);
                if (cancelled) return;
                setToken(stored);
                setUser(me.user);
                setOrg(me.org);
                setSetupStatus({ initialized: true, site_name: me.org.name });
                setSessionExpired(false);
                setBootState('ready');
                void refreshAll();
                return;
              } catch (meErr) {
                if (cancelled) return;
                if (meErr instanceof ApiRequestError && meErr.status === 401) {
                  clearStoredToken();
                } else {
                  throw meErr;
                }
              }
            }

            const ok = await hydrateLocalWithExchange();
            if (!cancelled && !ok) {
              setBootState('local_failed');
            }
          } catch {
            if (!cancelled) {
              setBootState('local_failed');
            }
          }
          return;
        }
      }

      try {
        const [statusRes, versionRes] = await Promise.all([
          fetchSetupStatus(controller.signal),
          fetchVersion(controller.signal).catch(() => null),
        ]);

        if (cancelled) return;
        setSetupStatus(statusRes);
        if (versionRes) {
          setVersionInfo(versionRes);
        }

        if (!statusRes.initialized) {
          setBootState('setup');
          return;
        }

        const stored = getStoredToken();
        if (!stored) {
          setToken(null);
          setBootState('unauthenticated');
          return;
        }

        try {
          const me = await fetchMe(controller.signal);
          if (cancelled) return;
          setToken(stored);
          setUser(me.user);
          setOrg(me.org);
          setSessionExpired(false);
          setBootState('ready');
          void refreshAll();
        } catch (meErr) {
          if (cancelled) return;
          if (meErr instanceof ApiRequestError && meErr.status === 401) {
            clearStoredToken();
            setToken(null);
            setSessionExpired(true);
            setBootState('unauthenticated');
          } else {
            setBootError(humanizeApiError(meErr));
            setBootState('unauthenticated');
          }
        }
      } catch (err) {
        if (cancelled) return;
        setBootError(humanizeApiError(err));
        setBootState('unauthenticated');
      }
    };

    void bootstrap();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    bootEpoch,
    isEmbeddedDesktop,
    isLocalWorkspaceRef,
    refreshAll,
    setActiveWorkspaceId,
    setBootError,
    setBootState,
    setOrg,
    setSessionExpired,
    setSetupStatus,
    setToken,
    setUser,
    setVersionInfo,
    setWorkspaces,
  ]);
}
