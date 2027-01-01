import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  apiClient,
  clearStoredToken,
  closeAllActiveEventStreams,
  getStoredToken,
  refreshDesktopApiBaseUrl,
  setStoredToken,
} from '../api/client';
import {
  desktopBridge,
  isEmbeddedDesktopMode,
  type WorkspaceServerEntry,
} from '../api/desktopBridge';
import {
  checkUpdates,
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
  ToolDescriptor,
  UpdateCheckResponse,
  UserSummary,
  VersionInfo,
} from '../api/types';
import {
  AppActionsContext,
  AppApprovalsContext,
  AppConversationsContext,
  AppRealtimeContext,
  AppSessionContext,
  AppWorkspaceContext,
  type AppActionsContextValue,
  type AppApprovalsContextValue,
  type AppConversationsContextValue,
  type AppRealtimeContextValue,
  type AppSessionContextValue,
  type AppWorkspaceContextValue,
  type BootState,
  type PluginScope,
} from './app-store-contexts';
import { useAppBootstrap } from './useAppBootstrap';
import {
  sortConversationsByUpdated,
  useAppSystemEvents,
} from './useAppSystemEvents';
import { useAppTheme } from './useAppTheme';

/* eslint-disable react-refresh/only-export-components -- Store module exports provider + domain hooks. */
export {
  useAppActions,
  useAppApprovals,
  useAppConversations,
  useAppRealtime,
  useAppSession,
  useAppState,
  useAppStore,
  useAppWorkspace,
  type AppActionsContextValue,
  type AppApprovalsContextValue,
  type AppConversationsContextValue,
  type AppRealtimeContextValue,
  type AppSessionContextValue,
  type AppStateContextValue,
  type AppWorkspaceContextValue,
  type BootState,
  type PluginScope,
  type ThemePreference,
} from './app-store-contexts';
/* eslint-enable react-refresh/only-export-components */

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
  const pluginsRef = useRef<PluginSummary[]>([]);
  const isLocalWorkspaceRef = useRef<boolean>(isEmbeddedDesktop);

  const { theme, resolvedTheme, setTheme, toggleTheme } = useAppTheme();

  const activeSpaceId = useMemo<SpaceId | null>(() => {
    if (selectedSpaceId && spaces.some((s) => s.id === selectedSpaceId)) {
      return selectedSpaceId;
    }
    return spaces.find((s) => s.is_default)?.id ?? spaces[0]?.id ?? null;
  }, [selectedSpaceId, spaces]);

  useEffect(() => {
    activeSpaceIdRef.current = activeSpaceId;
  }, [activeSpaceId]);

  useEffect(() => {
    pluginsRef.current = plugins;
  }, [plugins]);

  const setActiveSpaceId = useCallback((spaceId: SpaceId | null) => {
    setSelectedSpaceId(spaceId);
  }, []);

  const refreshSpaces = useCallback(async () => {
    setSpaces(await listSpaces());
  }, []);

  const refreshPlugins = useCallback(async (spaceId?: SpaceId | null) => {
    const targetSpaceId =
      spaceId === undefined ? activeSpaceIdRef.current : spaceId;
    try {
      const res = await apiClient.listPlugins(targetSpaceId ?? undefined);
      setPlugins(res.plugins);
    } catch {
      // Keep existing plugin state on transient network failure.
    }
  }, []);

  const refreshTools = useCallback(async () => {
    try {
      setTools(await listTools());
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
      const currentSpaceId = activeSpaceIdRef.current;
      const targetSpaceId =
        scope === 'space' ? (spaceId ?? currentSpaceId ?? null) : null;
      const affectsCurrent =
        scope === 'org' || targetSpaceId === currentSpaceId;
      const previousPlugins = pluginsRef.current;

      if (affectsCurrent && previousPlugins.length > 0) {
        setPlugins((prev) =>
          prev.map((item) => {
            if (item.id !== pluginId) return item;
            if (scope === 'org' && typeof enabled === 'boolean') {
              return {
                ...item,
                org_enabled: enabled,
                enabled: enabled && (item.space_override ?? true),
              };
            }
            return {
              ...item,
              space_override: enabled,
              enabled: item.org_enabled && (enabled ?? true),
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
        await Promise.all([
          refreshPlugins(activeSpaceIdRef.current),
          refreshTools(),
        ]);
        return updated;
      } catch (err) {
        if (affectsCurrent) setPlugins(previousPlugins);
        throw err;
      }
    },
    [refreshPlugins, refreshTools],
  );

  const refreshConversations = useCallback(
    async (spaceId?: SpaceId, q?: string) => {
      const next = await listConversations({ space_id: spaceId, q });
      setConversations(sortConversationsByUpdated(next));
    },
    [],
  );

  const refreshApprovals = useCallback(async () => {
    setApprovals(await listApprovals());
  }, []);

  const clearConversationPendingApproval = useCallback(
    (conversationId: string) => {
      setConversations((prev) =>
        prev.map((item) =>
          item.id === conversationId
            ? { ...item, pending_approval_count: 0, pending_approval_title: null }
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
      setUpdateCheck(await checkUpdates());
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

  useEffect(() => {
    if (bootState !== 'ready' || !token) return;
    const controller = new AbortController();
    let cancelled = false;
    apiClient
      .listPlugins(activeSpaceId ?? undefined, controller.signal)
      .then((res) => {
        if (!cancelled) setPlugins(res.plugins);
      })
      .catch(() => {});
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

  const openTeamServerLauncher = useCallback(
    () => desktopBridge.openWorkspaceLauncher(),
    [],
  );

  useAppBootstrap({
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
  });

  useAppSystemEvents({
    bootState,
    token,
    versionLabel: versionInfo?.version,
    lastEventRevRef,
    activeSpaceIdRef,
    setApprovals,
    setConversations,
    setAttentionDots,
    setLastCollabEvent,
    setCollabEventSeq,
    setResyncEpoch,
    setPlugins,
    setUpdateCheck,
    refreshAll,
    refreshSpaces,
    refreshUpdates,
  });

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
    try {
      await logout();
    } catch {
      // Always clear local session even if server revocation fails.
    }
    clearStoredToken();
    resetSessionData();
    setSessionExpired(false);
    setBootState('unauthenticated');
  }, [resetSessionData]);

  const enabledPlugins = useMemo<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {};
    for (const id of DEFAULT_ENABLED_CORE_PLUGINS) map[id] = true;
    for (const plugin of plugins) map[plugin.id] = plugin.enabled;
    return map;
  }, [plugins]);

  const isPluginEnabled = useCallback(
    (pluginId: string): boolean => {
      if (plugins.length === 0) return DEFAULT_ENABLED_CORE_PLUGINS.has(pluginId);
      const match = plugins.find((item) => item.id === pluginId);
      return match ? match.enabled : DEFAULT_ENABLED_CORE_PLUGINS.has(pluginId);
    },
    [plugins],
  );

  const pendingApprovalCount = useMemo(
    () => approvals.filter((item) => item.status === 'pending').length,
    [approvals],
  );

  const sessionValue = useMemo<AppSessionContextValue>(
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
      theme,
      resolvedTheme,
      updateCheck,
    }),
    [
      activeWorkspaceId,
      bootError,
      bootState,
      isEmbeddedDesktop,
      org,
      resolvedTheme,
      sessionExpired,
      setupStatus,
      theme,
      token,
      updateCheck,
      user,
      versionInfo,
      workspaces,
    ],
  );

  const workspaceValue = useMemo<AppWorkspaceContextValue>(
    () => ({
      spaces,
      activeSpaceId,
      plugins,
      enabledPlugins,
      tools,
      isPluginEnabled,
    }),
    [activeSpaceId, enabledPlugins, isPluginEnabled, plugins, spaces, tools],
  );

  const conversationsValue = useMemo<AppConversationsContextValue>(
    () => ({ conversations, attentionDots }),
    [attentionDots, conversations],
  );

  const approvalsValue = useMemo<AppApprovalsContextValue>(
    () => ({ approvals, pendingApprovalCount }),
    [approvals, pendingApprovalCount],
  );

  const realtimeValue = useMemo<AppRealtimeContextValue>(
    () => ({ collabEventSeq, lastCollabEvent, resyncEpoch }),
    [collabEventSeq, lastCollabEvent, resyncEpoch],
  );

  const actionsValue = useMemo<AppActionsContextValue>(
    () => ({
      setActiveSpaceId,
      setTheme,
      toggleTheme,
      refreshPlugins,
      setPluginEnabled,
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
      clearConversationPendingApproval,
      completeLogin,
      completeSetup,
      openTeamServerLauncher,
      refreshAll,
      refreshApprovals,
      refreshConversations,
      refreshPlugins,
      refreshSpaces,
      refreshUpdates,
      refreshWorkspaces,
      retryLocalWorkspace,
      setActiveSpaceId,
      setPluginEnabled,
      setTheme,
      signOut,
      switchToWorkspace,
      toggleTheme,
    ],
  );

  return (
    <AppActionsContext.Provider value={actionsValue}>
      <AppSessionContext.Provider value={sessionValue}>
        <AppWorkspaceContext.Provider value={workspaceValue}>
          <AppConversationsContext.Provider value={conversationsValue}>
            <AppApprovalsContext.Provider value={approvalsValue}>
              <AppRealtimeContext.Provider value={realtimeValue}>
                {children}
              </AppRealtimeContext.Provider>
            </AppApprovalsContext.Provider>
          </AppConversationsContext.Provider>
        </AppWorkspaceContext.Provider>
      </AppSessionContext.Provider>
    </AppActionsContext.Provider>
  );
}
