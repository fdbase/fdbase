import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  apiClient,
  ApiRequestError,
  clearStoredToken,
  closeAllActiveEventStreams,
  ensureDesktopApiReady,
  getStoredToken,
  humanizeApiError,
  onUnauthorized,
  refreshDesktopApiBaseUrl,
  setStoredToken,
  subscribeSystemEvents,
} from '../api/client';
import {
  desktopBridge,
  isEmbeddedDesktopMode,
  type WorkspaceServerEntry,
} from '../api/desktopBridge';
import {
  checkUpdates,
  fetchMe,
  fetchSetupStatus,
  fetchVersion,
  listApprovals,
  listConversations,
  listSpaces,
  listTools,
  logout,
} from '../api/endpoints';
import type {
  ApprovalSummary,
  AttentionDot,
  AuthResponse,
  CollabActivityEvent,
  ConversationSummary,
  OrgSummary,
  PluginSummary,
  SetupInitResponse,
  SetupStatusResponse,
  SpaceId,
  SpaceSummary,
  SystemEvent,
  ToolDescriptor,
  UpdateCheckResponse,
  UserSummary,
  VersionInfo,
} from '../api/types';

export type BootState =
  | 'loading'
  | 'local_starting'
  | 'local_failed'
  | 'setup'
  | 'unauthenticated'
  | 'ready';
export type ThemePreference = 'system' | 'light' | 'dark';
export type PluginScope = 'org' | 'space';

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

const THEME_STORAGE_KEY = 'fdbase_theme';
const DEFAULT_ENABLED_CORE_PLUGINS = new Set<string>([
  'core.chat',
  'core.kb',
  'core.tables',
  'core.calendar',
  'core.meetings',
  'core.projects',
  'core.collab',
  'core.refinery',
  'core.gitkb',
  'core.workflows',
  'core.ontology',
  'core.connectors',
  'core.channels',
  'core.devstudio',
]);

function readStoredTheme(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      return raw;
    }
  } catch {
    // Ignore storage errors.
  }
  return 'system';
}

function writeStoredTheme(theme: ThemePreference): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors.
  }
}

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (idx === -1) {
    return [item, ...list];
  }
  const next = list.slice();
  next[idx] = item;
  return next;
}

function sortConversationsByUpdated(
  list: ConversationSummary[],
): ConversationSummary[] {
  return list.slice().sort((a, b) => {
    const aTime = Date.parse(a.last_message_at ?? a.updated_at);
    const bTime = Date.parse(b.last_message_at ?? b.updated_at);
    return bTime - aTime;
  });
}

export interface AppStateContextValue {
  bootState: BootState;
  bootError: string | null;
  sessionExpired: boolean;
  isEmbeddedDesktop: boolean;
  activeWorkspaceId: string | null;
  workspaces: readonly WorkspaceServerEntry[];
  setupStatus: SetupStatusResponse | null;
  versionInfo: VersionInfo | null;
  user: UserSummary | null;
  org: OrgSummary | null;
  token: string | null;
  spaces: SpaceSummary[];
  activeSpaceId: SpaceId | null;
  setActiveSpaceId: (spaceId: SpaceId | null) => void;
  plugins: PluginSummary[];
  enabledPlugins: Record<string, boolean>;
  tools: ToolDescriptor[];
  isPluginEnabled: (pluginId: string) => boolean;
  refreshPlugins: (spaceId?: SpaceId | null) => Promise<void>;
  setPluginEnabled: (
    pluginId: string,
    enabled: boolean | null,
    scope: PluginScope,
    spaceId?: SpaceId | null,
  ) => Promise<PluginSummary>;
  conversations: ConversationSummary[];
  approvals: ApprovalSummary[];
  attentionDots: Record<string, AttentionDot>;
  collabEventSeq: number;
  lastCollabEvent: CollabActivityEvent | null;
  resyncEpoch: number;
  updateCheck: UpdateCheckResponse | null;
  theme: ThemePreference;
  resolvedTheme: 'light' | 'dark';
  pendingApprovalCount: number;
  setTheme: (theme: ThemePreference) => void;
  toggleTheme: () => void;
  refreshAll: () => Promise<void>;
  refreshSpaces: () => Promise<void>;
  refreshConversations: (spaceId?: SpaceId, q?: string) => Promise<void>;
  refreshApprovals: () => Promise<void>;
  clearConversationPendingApproval: (conversationId: string) => void;
  refreshUpdates: () => Promise<void>;
  refreshWorkspaces: () => Promise<void>;
  retryLocalWorkspace: () => Promise<void>;
  switchToWorkspace: (serverId: string) => Promise<boolean>;
  openTeamServerLauncher: () => Promise<boolean>;
  completeSetup: (res: SetupInitResponse) => void;
  completeLogin: (res: AuthResponse) => void;
  signOut: () => Promise<void>;
}

const AppStateContext = createContext<AppStateContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const isEmbeddedDesktop = isEmbeddedDesktopMode();
  const [bootState, setBootState] = useState<BootState>('loading');
  const [bootError, setBootError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [bootEpoch, setBootEpoch] = useState<number>(0);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(
    isEmbeddedDesktop ? 'local' : null,
  );
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceServerEntry[]>(
    [],
  );

  const [setupStatus, setSetupStatus] = useState<SetupStatusResponse | null>(
    null,
  );
  const [versionInfo, setVersionInfo] = useState<VersionInfo | null>(null);
  const [user, setUser] = useState<UserSummary | null>(null);
  const [org, setOrg] = useState<OrgSummary | null>(null);
  const [token, setToken] = useState<string | null>(() => getStoredToken());

  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<SpaceId | null>(null);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [tools, setTools] = useState<ToolDescriptor[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [approvals, setApprovals] = useState<ApprovalSummary[]>([]);
  const [attentionDots, setAttentionDots] = useState<
    Record<string, AttentionDot>
  >({});
  const [collabEventSeq, setCollabEventSeq] = useState<number>(0);
  const [lastCollabEvent, setLastCollabEvent] =
    useState<CollabActivityEvent | null>(null);
  const [resyncEpoch, setResyncEpoch] = useState<number>(0);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResponse | null>(
    null,
  );

  const lastEventRevRef = useRef<number>(0);
  const activeSpaceIdRef = useRef<SpaceId | null>(null);
  const isLocalWorkspaceRef = useRef<boolean>(isEmbeddedDesktop);

  const [theme, setThemeState] = useState<ThemePreference>(readStoredTheme);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);

  const activeSpaceId = useMemo<SpaceId | null>(() => {
    if (selectedSpaceId && spaces.some((s) => s.id === selectedSpaceId)) {
      return selectedSpaceId;
    }
    return spaces.find((s) => s.is_default)?.id ?? spaces[0]?.id ?? null;
  }, [selectedSpaceId, spaces]);

  useEffect(() => {
    activeSpaceIdRef.current = activeSpaceId;
  }, [activeSpaceId]);

  const setActiveSpaceId = useCallback((spaceId: SpaceId | null) => {
    setSelectedSpaceId(spaceId);
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => {
      setSystemDark(event.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      delete root.dataset.theme;
    } else {
      root.dataset.theme = theme;
    }
    writeStoredTheme(theme);
  }, [theme]);

  const resolvedTheme: 'light' | 'dark' =
    theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;

  const setTheme = useCallback((next: ThemePreference) => {
    setThemeState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState(resolvedTheme === 'dark' ? 'light' : 'dark');
  }, [resolvedTheme]);

  const refreshSpaces = useCallback(async () => {
    const next = await listSpaces();
    setSpaces(next);
  }, []);

  const refreshPlugins = useCallback(
    async (spaceId?: SpaceId | null) => {
      const targetSpaceId = spaceId === undefined ? activeSpaceId : spaceId;
      try {
        const res = await apiClient.listPlugins(targetSpaceId ?? undefined);
        setPlugins(res.plugins);
      } catch {
        // Keep existing plugin state on transient network failure.
      }
    },
    [activeSpaceId],
  );

  const refreshTools = useCallback(async () => {
    try {
      const next = await listTools();
      setTools(next);
    } catch {
      // Tool list refresh is non-critical.
    }
  }, []);

  const setPluginEnabled = useCallback(
    async (
      pluginId: string,
      enabled: boolean | null,
      scope: PluginScope,
      spaceId?: SpaceId | null,
    ): Promise<PluginSummary> => {
      const targetSpaceId =
        scope === 'space' ? (spaceId ?? activeSpaceId ?? null) : null;

      // Optimistic local state update when mutating org or active space.
      const affectsCurrent =
        scope === 'org' || targetSpaceId === activeSpaceId;
      const previousPlugins = plugins;
      if (affectsCurrent && previousPlugins.length > 0) {
        setPlugins((prev) =>
          prev.map((item) => {
            if (item.id !== pluginId) return item;
            if (scope === 'org' && typeof enabled === 'boolean') {
              const nextOrgEnabled = enabled;
              const nextEnabled =
                nextOrgEnabled && (item.space_override ?? true);
              return {
                ...item,
                org_enabled: nextOrgEnabled,
                enabled: nextEnabled,
              };
            }
            const nextOverride = enabled;
            const nextEnabled = item.org_enabled && (nextOverride ?? true);
            return {
              ...item,
              space_override: nextOverride,
              enabled: nextEnabled,
            };
          }),
        );
      }

      try {
        const updated = await apiClient.updatePluginState({
          plugin_id: pluginId,
          space_id: targetSpaceId,
          enabled,
        });
        await Promise.all([refreshPlugins(activeSpaceId), refreshTools()]);
        return updated;
      } catch (err) {
        if (affectsCurrent) {
          setPlugins(previousPlugins);
        }
        throw err;
      }
    },
    [activeSpaceId, plugins, refreshPlugins, refreshTools],
  );

  const refreshConversations = useCallback(
    async (spaceId?: SpaceId, q?: string) => {
      const next = await listConversations({ space_id: spaceId, q });
      setConversations(sortConversationsByUpdated(next));
    },
    [],
  );

  const refreshApprovals = useCallback(async () => {
    const next = await listApprovals();
    setApprovals(next);
  }, []);

  const clearConversationPendingApproval = useCallback(
    (conversationId: string) => {
      setConversations((prev) =>
        prev.map((item) =>
          item.id === conversationId
            ? {
                ...item,
                pending_approval_count: 0,
                pending_approval_title: null,
              }
            : item,
        ),
      );
      setAttentionDots((prev) => {
        if (prev[conversationId] !== 'pending_approval') return prev;
        const next = { ...prev };
        delete next[conversationId];
        return next;
      });
    },
    [],
  );

  const refreshUpdates = useCallback(async () => {
    try {
      const next = await checkUpdates();
      setUpdateCheck(next);
    } catch {
      // Updater check is non-critical; preserve existing state on transient errors.
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      refreshSpaces(),
      refreshConversations(),
      refreshApprovals(),
      refreshUpdates(),
      refreshTools(),
    ]);
  }, [
    refreshApprovals,
    refreshConversations,
    refreshSpaces,
    refreshTools,
    refreshUpdates,
  ]);

  // Automatically fetch plugins whenever authenticated session or active space changes.
  useEffect(() => {
    if (bootState !== 'ready' || !token) return;
    const controller = new AbortController();
    let cancelled = false;

    apiClient
      .listPlugins(activeSpaceId ?? undefined, controller.signal)
      .then((res) => {
        if (!cancelled) {
          setPlugins(res.plugins);
        }
      })
      .catch(() => {
        // Keep current/default enabled state on transient errors.
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeSpaceId, bootState, token]);

  const refreshWorkspaces = useCallback(async () => {
    if (!isEmbeddedDesktop) return;
    const listed = await desktopBridge.listWorkspaces();
    if (listed) {
      setWorkspaces(listed.servers);
      setActiveWorkspaceId(listed.activeServerId ?? 'local');
      isLocalWorkspaceRef.current =
        !listed.activeServerId || listed.activeServerId === 'local';
    }
  }, [isEmbeddedDesktop]);

  const resetSessionData = useCallback(() => {
    lastEventRevRef.current = 0;
    closeAllActiveEventStreams();
    setToken(null);
    setUser(null);
    setOrg(null);
    setSpaces([]);
    setSelectedSpaceId(null);
    setPlugins([]);
    setTools([]);
    setConversations([]);
    setApprovals([]);
    setAttentionDots({});
    setCollabEventSeq(0);
    setLastCollabEvent(null);
    setResyncEpoch(0);
    setUpdateCheck(null);
  }, []);

  const retryLocalWorkspace = useCallback(async () => {
    setBootError(null);
    setBootState('local_starting');
    await desktopBridge.startLocalInstance();
    setBootEpoch((prev) => prev + 1);
  }, []);

  const switchToWorkspace = useCallback(
    async (serverId: string): Promise<boolean> => {
      const trimmed = serverId.trim();
      if (!trimmed) return false;
      const switched = await desktopBridge.switchWorkspace(trimmed);
      if (!switched) return false;
      clearStoredToken();
      resetSessionData();
      setSessionExpired(false);
      setBootError(null);
      setActiveWorkspaceId(trimmed);
      isLocalWorkspaceRef.current = trimmed === 'local';
      await refreshDesktopApiBaseUrl();
      await refreshWorkspaces();
      setBootState(trimmed === 'local' ? 'local_starting' : 'loading');
      setBootEpoch((prev) => prev + 1);
      return true;
    },
    [refreshWorkspaces, resetSessionData],
  );

  const openTeamServerLauncher = useCallback(async (): Promise<boolean> => {
    return desktopBridge.openWorkspaceLauncher();
  }, []);

  // Listen to global 401 unauthorized events from apiFetch / streamChatMessage.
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
  }, [isEmbeddedDesktop, resetSessionData]);

  // Initial boot sequence: desktop ready -> local zero-login OR standard setup/auth hydration.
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
            localStatus = (await desktopBridge.startLocalInstance()) ?? localStatus;
            if (cancelled) return;
          }

          if (localStatus && isLocalFailedState(localStatus.state)) {
            setBootState('local_failed');
            return;
          }

          if (localStatus && !isLocalReadyState(localStatus.state)) {
            setBootState('local_starting');
            let ready = false;
            for (let attempt = 0; attempt < LOCAL_POLL_MAX_ATTEMPTS; attempt += 1) {
              await sleepWithSignal(LOCAL_POLL_INTERVAL_MS, controller.signal);
              if (cancelled) return;
              const polled = await desktopBridge.getLocalInstanceStatus();
              if (cancelled) return;
              if (!polled) {
                ready = true;
                break;
              }
              if (isLocalReadyState(polled.state)) {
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
  }, [bootEpoch, isEmbeddedDesktop, refreshAll]);

  // Subscribe to realtime SSE system events while authenticated.
  useEffect(() => {
    if (bootState !== 'ready' || !token) return;

    const updateAttentionDot = (
      resourceId: string,
      dot?: AttentionDot,
    ): void => {
      if (dot === undefined) return;
      setAttentionDots((prev) => {
        if (dot === 'none') {
          if (!(resourceId in prev)) return prev;
          const next = { ...prev };
          delete next[resourceId];
          return next;
        }
        if (prev[resourceId] === dot) return prev;
        return { ...prev, [resourceId]: dot };
      });
    };

    const clearAttentionDot = (resourceId: string): void => {
      setAttentionDots((prev) => {
        if (!(resourceId in prev)) return prev;
        const next = { ...prev };
        delete next[resourceId];
        return next;
      });
    };

    const handleSystemEvent = (ev: SystemEvent) => {
      switch (ev.type) {
        case 'approval_created':
        case 'approval_decided':
          setApprovals((prev) => upsertById(prev, ev.approval));
          updateAttentionDot(ev.approval.id, ev.attention_dot);
          break;
        case 'conversation_updated':
          setConversations((prev) =>
            sortConversationsByUpdated(upsertById(prev, ev.conversation)),
          );
          updateAttentionDot(ev.conversation.id, ev.attention_dot);
          break;
        case 'collab_activity':
          setLastCollabEvent(ev);
          setCollabEventSeq((prev) => prev + 1);
          break;
        case 'removed':
          clearAttentionDot(ev.resource_id);
          if (ev.resource_kind === 'conversation') {
            setConversations((prev) =>
              prev.filter((item) => item.id !== ev.resource_id),
            );
          } else if (ev.resource_kind === 'approval') {
            setApprovals((prev) =>
              prev.filter((item) => item.id !== ev.resource_id),
            );
          } else if (ev.resource_kind === 'space') {
            void refreshSpaces();
          }
          break;
        case 'resync_required':
          lastEventRevRef.current = Math.max(
            lastEventRevRef.current,
            ev.current_rev,
          );
          setResyncEpoch((prev) => prev + 1);
          void Promise.all([
            refreshAll(),
            apiClient
              .listPlugins(activeSpaceIdRef.current ?? undefined)
              .then((res) => {
                setPlugins(res.plugins);
              })
              .catch(() => {
                // Keep existing plugin state on transient network failure.
              }),
          ]);
          break;
        case 'update_available':
          setUpdateCheck((prev) => ({
            current_version:
              prev?.current_version ?? versionInfo?.version ?? '0.1.0',
            latest_version: ev.version,
            update_available: true,
            notes_md: prev?.notes_md ?? '',
            channel: prev?.channel ?? 'stable',
            published_at: prev?.published_at ?? null,
          }));
          void refreshUpdates();
          break;
        case 'heartbeat':
          break;
      }
    };

    return subscribeSystemEvents(token, handleSystemEvent, {
      initialRev: lastEventRevRef.current,
      onRev: (rev) => {
        lastEventRevRef.current = Math.max(lastEventRevRef.current, rev);
      },
    });
  }, [bootState, refreshAll, refreshSpaces, refreshUpdates, token, versionInfo?.version]);

  const completeSetup = useCallback(
    (res: SetupInitResponse) => {
      setStoredToken(res.token);
      setToken(res.token);
      setUser(res.user);
      setOrg(res.org);
      setSetupStatus({ initialized: true, site_name: res.org.name });
      setSpaces([res.default_space]);
      setSelectedSpaceId(res.default_space.id);
      setSessionExpired(false);
      setBootError(null);
      setBootState('ready');
      void refreshAll();
    },
    [refreshAll],
  );

  const completeLogin = useCallback(
    (res: AuthResponse) => {
      setStoredToken(res.token);
      setToken(res.token);
      setUser(res.user);
      setOrg(res.org);
      setSessionExpired(false);
      setBootError(null);
      setBootState('ready');
      void refreshAll();
    },
    [refreshAll],
  );

  const signOut = useCallback(async () => {
    lastEventRevRef.current = 0;
    closeAllActiveEventStreams();
    try {
      await logout();
    } catch {
      // Always clear local session even if server revocation fails.
    }
    clearStoredToken();
    setToken(null);
    setUser(null);
    setOrg(null);
    setSpaces([]);
    setSelectedSpaceId(null);
    setPlugins([]);
    setTools([]);
    setConversations([]);
    setApprovals([]);
    setAttentionDots({});
    setCollabEventSeq(0);
    setLastCollabEvent(null);
    setResyncEpoch(0);
    setUpdateCheck(null);
    setSessionExpired(false);
    setBootState('unauthenticated');
  }, []);

  const enabledPlugins = useMemo<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {
      'core.chat': true,
      'core.kb': true,
      'core.tables': true,
      'core.calendar': true,
      'core.meetings': true,
      'core.projects': true,
      'core.collab': true,
      'core.refinery': true,
      'core.gitkb': true,
      'core.workflows': true,
      'core.ontology': true,
      'core.connectors': true,
      'core.channels': true,
      'core.devstudio': true,
    };
    for (const plugin of plugins) {
      map[plugin.id] = plugin.enabled;
    }
    return map;
  }, [plugins]);

  const isPluginEnabled = useCallback(
    (pluginId: string): boolean => {
      if (plugins.length === 0) {
        return DEFAULT_ENABLED_CORE_PLUGINS.has(pluginId);
      }
      const match = plugins.find((item) => item.id === pluginId);
      if (!match) {
        return DEFAULT_ENABLED_CORE_PLUGINS.has(pluginId);
      }
      return match.enabled;
    },
    [plugins],
  );

  const pendingApprovalCount = useMemo(
    () => approvals.filter((item) => item.status === 'pending').length,
    [approvals],
  );

  const value = useMemo<AppStateContextValue>(
    () => ({
      bootState,
      bootError,
      sessionExpired,
      isEmbeddedDesktop,
      activeWorkspaceId,
      workspaces,
      setupStatus,
      versionInfo,
      user,
      org,
      token,
      spaces,
      activeSpaceId,
      setActiveSpaceId,
      plugins,
      enabledPlugins,
      tools,
      isPluginEnabled,
      refreshPlugins,
      setPluginEnabled,
      conversations,
      approvals,
      attentionDots,
      collabEventSeq,
      lastCollabEvent,
      resyncEpoch,
      updateCheck,
      theme,
      resolvedTheme,
      pendingApprovalCount,
      setTheme,
      toggleTheme,
      refreshAll,
      refreshSpaces,
      refreshConversations,
      refreshApprovals,
      clearConversationPendingApproval,
      refreshUpdates,
      refreshWorkspaces,
      retryLocalWorkspace,
      switchToWorkspace,
      openTeamServerLauncher,
      completeSetup,
      completeLogin,
      signOut,
    }),
    [
      activeSpaceId,
      activeWorkspaceId,
      approvals,
      attentionDots,
      bootError,
      bootState,
      clearConversationPendingApproval,
      collabEventSeq,
      completeLogin,
      completeSetup,
      conversations,
      enabledPlugins,
      isEmbeddedDesktop,
      isPluginEnabled,
      lastCollabEvent,
      openTeamServerLauncher,
      org,
      pendingApprovalCount,
      plugins,
      refreshAll,
      refreshApprovals,
      refreshConversations,
      refreshPlugins,
      refreshSpaces,
      refreshUpdates,
      refreshWorkspaces,
      resolvedTheme,
      resyncEpoch,
      retryLocalWorkspace,
      sessionExpired,
      setActiveSpaceId,
      setPluginEnabled,
      setTheme,
      setupStatus,
      signOut,
      spaces,
      switchToWorkspace,
      theme,
      toggleTheme,
      token,
      tools,
      updateCheck,
      user,
      versionInfo,
      workspaces,
    ],
  );

  return (
    <AppStateContext.Provider value={value}>
      {children}
    </AppStateContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAppState(): AppStateContextValue {
  const ctx = useContext(AppStateContext);
  if (!ctx) {
    throw new Error('useAppState must be used within an AppProvider');
  }
  return ctx;
}
