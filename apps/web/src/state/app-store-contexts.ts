import { createContext, useContext, useMemo } from 'react';
import type { WorkspaceServerEntry } from '../api/desktopBridge';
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

export type BootState =
  | 'loading'
  | 'local_starting'
  | 'local_failed'
  | 'setup'
  | 'unauthenticated'
  | 'ready';
export type ThemePreference = 'system' | 'light' | 'dark';
export type PluginScope = 'org' | 'space';

/** Low-churn auth, boot lifecycle, desktop workspace list, theme & update status. */
export interface AppSessionContextValue {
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
  theme: ThemePreference;
  resolvedTheme: 'light' | 'dark';
  updateCheck: UpdateCheckResponse | null;
}

/** Space selection, plugin enablement map, and registered agent tools. */
export interface AppWorkspaceContextValue {
  spaces: SpaceSummary[];
  activeSpaceId: SpaceId | null;
  plugins: PluginSummary[];
  enabledPlugins: Record<string, boolean>;
  tools: ToolDescriptor[];
  isPluginEnabled: (pluginId: string) => boolean;
}

/** Chat conversation list and per-resource attention dots. */
export interface AppConversationsContextValue {
  conversations: ConversationSummary[];
  attentionDots: Record<string, AttentionDot>;
}

/** Approval inbox items and pending approval counter. */
export interface AppApprovalsContextValue {
  approvals: ApprovalSummary[];
  pendingApprovalCount: number;
}

/** High-frequency realtime collab activity and SSE resync epoch ticks. */
export interface AppRealtimeContextValue {
  collabEventSeq: number;
  lastCollabEvent: CollabActivityEvent | null;
  resyncEpoch: number;
}

/** Referentially stable imperative actions across all domains. */
export interface AppActionsContextValue {
  setActiveSpaceId: (spaceId: SpaceId | null) => void;
  setTheme: (theme: ThemePreference) => void;
  toggleTheme: () => void;
  refreshPlugins: (spaceId?: SpaceId | null) => Promise<void>;
  setPluginEnabled: (
    pluginId: string,
    enabled: boolean | null,
    scope: PluginScope,
    spaceId?: SpaceId | null,
  ) => Promise<PluginSummary>;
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

export type AppStateContextValue = AppSessionContextValue &
  AppWorkspaceContextValue &
  AppConversationsContextValue &
  AppApprovalsContextValue &
  AppRealtimeContextValue &
  AppActionsContextValue;

export const AppSessionContext = createContext<AppSessionContextValue | null>(
  null,
);
export const AppWorkspaceContext =
  createContext<AppWorkspaceContextValue | null>(null);
export const AppConversationsContext =
  createContext<AppConversationsContextValue | null>(null);
export const AppApprovalsContext =
  createContext<AppApprovalsContextValue | null>(null);
export const AppRealtimeContext = createContext<AppRealtimeContextValue | null>(
  null,
);
export const AppActionsContext = createContext<AppActionsContextValue | null>(
  null,
);

function requireContext<T>(ctx: T | null, hookName: string): T {
  if (!ctx) {
    throw new Error(`${hookName} must be used within an AppProvider`);
  }
  return ctx;
}

export function useAppSession(): AppSessionContextValue {
  return requireContext(useContext(AppSessionContext), 'useAppSession');
}

export function useAppWorkspace(): AppWorkspaceContextValue {
  return requireContext(useContext(AppWorkspaceContext), 'useAppWorkspace');
}

export function useAppConversations(): AppConversationsContextValue {
  return requireContext(
    useContext(AppConversationsContext),
    'useAppConversations',
  );
}

export function useAppApprovals(): AppApprovalsContextValue {
  return requireContext(useContext(AppApprovalsContext), 'useAppApprovals');
}

export function useAppRealtime(): AppRealtimeContextValue {
  return requireContext(useContext(AppRealtimeContext), 'useAppRealtime');
}

export function useAppActions(): AppActionsContextValue {
  return requireContext(useContext(AppActionsContext), 'useAppActions');
}

/**
 * Backwards-compatible aggregate hook combining all 6 domain contexts.
 * Prefer narrow domain hooks (`useAppSession`, `useAppWorkspace`,
 * `useAppConversations`, `useAppApprovals`, `useAppRealtime`, `useAppActions`)
 * in new and performance-sensitive components to avoid unnecessary re-renders.
 */
export function useAppState(): AppStateContextValue {
  const session = useAppSession();
  const workspace = useAppWorkspace();
  const conversations = useAppConversations();
  const approvals = useAppApprovals();
  const realtime = useAppRealtime();
  const actions = useAppActions();

  return useMemo<AppStateContextValue>(
    () => ({
      ...session,
      ...workspace,
      ...conversations,
      ...approvals,
      ...realtime,
      ...actions,
    }),
    [session, workspace, conversations, approvals, realtime, actions],
  );
}

export const useAppStore = useAppState;
