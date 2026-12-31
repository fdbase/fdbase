import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ApprovalId,
  ConversationId,
  DocumentId,
  SpaceId,
  TableId,
} from './api/types';
import {
  DesktopInspectorDrawer,
  type DesktopInspectorTab,
} from './components/DesktopInspectorDrawer';
import { TooltipProvider } from './primitives';
import { NavRail, type NavSection } from './shell/NavRail';
import { SplitCard } from './shell/SplitCard';
import { WhatsNewSheet } from './shell/WhatsNewSheet';
import { WindowBar } from './shell/WindowBar';
import { useAppState } from './state/app-store';
import { ChatCanvas } from './views/ChatCanvas';
import { LoginView } from './views/LoginView';
import { SetupView } from './views/SetupView';
import './styles/app.css';

const ApprovalsView = lazy(() =>
  import('./views/ApprovalsView').then((m) => ({ default: m.ApprovalsView })),
);
const BotsMatrixView = lazy(() =>
  import('./views/BotsMatrixView').then((m) => ({ default: m.BotsMatrixView })),
);
const KbView = lazy(() =>
  import('./views/KbView').then((m) => ({ default: m.KbView })),
);
const TablesView = lazy(() =>
  import('./views/TablesView').then((m) => ({ default: m.TablesView })),
);
const CalendarView = lazy(() =>
  import('./views/CalendarView').then((m) => ({ default: m.CalendarView })),
);
const MeetingsView = lazy(() =>
  import('./views/MeetingsView').then((m) => ({ default: m.MeetingsView })),
);
const ProjectsView = lazy(() =>
  import('./views/ProjectsView').then((m) => ({ default: m.ProjectsView })),
);
const WorkflowsView = lazy(() =>
  import('./views/WorkflowsView').then((m) => ({ default: m.WorkflowsView })),
);
const DevStudioView = lazy(() =>
  import('./views/DevStudioView').then((m) => ({ default: m.DevStudioView })),
);
const ExtensionsView = lazy(() =>
  import('./views/ExtensionsView').then((m) => ({ default: m.ExtensionsView })),
);
const SettingsView = lazy(() =>
  import('./views/SettingsView').then((m) => ({ default: m.SettingsView })),
);
const PublicShareView = lazy(() =>
  import('./views/PublicShareView').then((m) => ({
    default: m.PublicShareView,
  })),
);
const CommandPalette = lazy(() =>
  import('./shell/CommandPalette').then((m) => ({
    default: m.CommandPalette,
  })),
);
const MemoryInspectorDrawer = lazy(() =>
  import('./components/MemoryInspectorDrawer').then((m) => ({
    default: m.MemoryInspectorDrawer,
  })),
);

const PUBLIC_SHARE_PATH_RE = /^\/share\/([^/]+)$/;

function matchPublicShareToken(pathname: string): string | null {
  const match = PUBLIC_SHARE_PATH_RE.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

const SECTION_PLUGIN_MAP: Partial<Record<NavSection, string>> = {
  chat: 'core.chat',
  bots: 'core.bots',
  kb: 'core.kb',
  tables: 'core.tables',
  calendar: 'core.calendar',
  meetings: 'core.meetings',
  projects: 'core.projects',
  workflows: 'core.workflows',
  devstudio: 'core.devstudio',
};

const CORE_PLUGIN_SECTIONS: NavSection[] = [
  'chat',
  'bots',
  'kb',
  'tables',
  'calendar',
  'meetings',
  'projects',
  'workflows',
  'devstudio',
];

type OverlayState =
  | { kind: 'none' }
  | { kind: 'command_palette' }
  | { kind: 'memory_inspector' }
  | { kind: 'desktop_inspector'; tab: DesktopInspectorTab }
  | { kind: 'whats_new' }
  | { kind: 'new_conversation'; defaultSpaceId: SpaceId | null };

type RosterLayout = 'expanded' | 'collapsed';

export function App() {
  const publicShareToken = matchPublicShareToken(window.location.pathname);
  if (publicShareToken) {
    return (
      <Suspense
        fallback={
          <div className="app-boot-loading" role="status" aria-live="polite">
            <span className="app-boot-mark" aria-hidden="true">
              F
            </span>
            <p className="app-boot-text">正在加载分享内容…</p>
          </div>
        }
      >
        <PublicShareView token={publicShareToken} />
      </Suspense>
    );
  }

  return <WorkspaceApp />;
}

function WorkspaceApp() {
  const {
    bootState,
    bootError,
    sessionExpired,
    setupStatus,
    versionInfo,
    user,
    org,
    spaces,
    activeSpaceId,
    setActiveSpaceId,
    enabledPlugins,
    isPluginEnabled,
    conversations,
    updateCheck,
    resolvedTheme,
    pendingApprovalCount,
    toggleTheme,
    refreshConversations,
    refreshUpdates,
    retryLocalWorkspace,
    openTeamServerLauncher,
    completeSetup,
    completeLogin,
    signOut,
  } = useAppState();

  const [activeSection, setActiveSection] = useState<NavSection>('chat');
  const [selectedConversationId, setSelectedConversationId] =
    useState<ConversationId | null>(null);
  const [selectedApprovalId, setSelectedApprovalId] =
    useState<ApprovalId | null>(null);
  const [selectedDocumentId, setSelectedDocumentId] =
    useState<DocumentId | null>(null);
  const [selectedTableId, setSelectedTableId] = useState<TableId | null>(null);
  const [rosterLayout, setRosterLayout] = useState<RosterLayout>('expanded');
  const [overlay, setOverlay] = useState<OverlayState>({ kind: 'none' });
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<
    string | null
  >(null);
  const [filterSpaceId, setFilterSpaceId] = useState<SpaceId | null>(null);

  const rosterCollapsed = rosterLayout === 'collapsed';

  const isSectionEnabled = useCallback(
    (section: NavSection): boolean => {
      if (section === 'workflows') {
        return (
          isPluginEnabled('core.workflows') || isPluginEnabled('core.ontology')
        );
      }
      if (section === 'devstudio') {
        return (
          isPluginEnabled('core.devstudio') ||
          isPluginEnabled('core.connectors') ||
          isPluginEnabled('core.channels')
        );
      }
      const pluginId = SECTION_PLUGIN_MAP[section];
      return !pluginId || isPluginEnabled(pluginId);
    },
    [isPluginEnabled],
  );

  const fallbackSection = useMemo<NavSection>(() => {
    for (const sec of CORE_PLUGIN_SECTIONS) {
      if (isSectionEnabled(sec)) {
        return sec;
      }
    }
    return 'approvals';
  }, [isSectionEnabled]);

  const effectiveSection: NavSection = isSectionEnabled(activeSection)
    ? activeSection
    : fallbackSection;

  const handleNavigateSection = useCallback(
    (next: NavSection) => {
      setActiveSection(isSectionEnabled(next) ? next : fallbackSection);
    },
    [fallbackSection, isSectionEnabled],
  );

  // Smoothly fall back when the currently active core plugin is disabled.
  useEffect(() => {
    if (!isSectionEnabled(activeSection)) {
      setActiveSection(fallbackSection);
    }
  }, [activeSection, fallbackSection, isSectionEnabled]);

  // Global Cmd+K / Ctrl+K listener (IME-safe) when authenticated
  useEffect(() => {
    if (bootState !== 'ready') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        setOverlay((prev) =>
          prev.kind === 'command_palette'
            ? { kind: 'none' }
            : { kind: 'command_palette' },
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bootState]);

  // Keep selected conversation valid when conversations load or change
  const selectedConversation = useMemo(() => {
    if (conversations.length === 0) return null;
    if (selectedConversationId) {
      const found = conversations.find((c) => c.id === selectedConversationId);
      if (found) return found;
    }
    return conversations[0];
  }, [conversations, selectedConversationId]);

  const handleFilterSpaceChange = useCallback(
    (spaceId: SpaceId | null) => {
      setFilterSpaceId(spaceId);
      if (spaceId) {
        setActiveSpaceId(spaceId);
      }
    },
    [setActiveSpaceId],
  );

  const spaceNameMap = useMemo(() => {
    const map = new Map<SpaceId, string>();
    for (const s of spaces) {
      map.set(s.id, s.name);
    }
    return map;
  }, [spaces]);

  const versionLabel = useMemo(() => {
    const raw = versionInfo?.version ?? updateCheck?.current_version ?? '0.1.0';
    return raw.startsWith('v') ? raw : `v${raw}`;
  }, [updateCheck?.current_version, versionInfo?.version]);

  const siteName = setupStatus?.site_name?.trim() || org?.name || 'FDBase';

  const handleOpenNewConversation = useCallback(
    (spaceId?: SpaceId) => {
      if (!isSectionEnabled('chat')) {
        setActiveSection(fallbackSection);
        return;
      }
      if (spaceId) {
        setActiveSpaceId(spaceId);
      }
      setActiveSection('chat');
      setRosterLayout('expanded');
      setOverlay({
        kind: 'new_conversation',
        defaultSpaceId: spaceId ?? null,
      });
    },
    [fallbackSection, isSectionEnabled, setActiveSpaceId],
  );

  const handleCheckUpdatesFromMenu = useCallback(() => {
    void refreshUpdates();
    setOverlay({ kind: 'whats_new' });
  }, [refreshUpdates]);

  const handleOpenDocument = useCallback(
    (docId: DocumentId) => {
      if (!isSectionEnabled('kb')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedDocumentId(docId);
      setActiveSection('kb');
    },
    [fallbackSection, isSectionEnabled],
  );

  const handleOpenTable = useCallback(
    (tableId: TableId) => {
      if (!isSectionEnabled('tables')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedTableId(tableId);
      setActiveSection('tables');
    },
    [fallbackSection, isSectionEnabled],
  );

  if (bootState === 'loading' || bootState === 'local_starting') {
    return (
      <div className="app-boot-loading" role="status" aria-live="polite">
        <span className="app-boot-mark" aria-hidden="true">
          F
        </span>
        <p className="app-boot-text">
          {bootState === 'local_starting'
            ? '正在准备本机工作区…'
            : '正在连接 FDBase…'}
        </p>
      </div>
    );
  }

  if (bootState === 'local_failed') {
    return (
      <div className="app-boot-loading" role="alert" aria-live="assertive">
        <div className="app-boot-retry-card">
          <span className="app-boot-mark" aria-hidden="true">
            F
          </span>
          <h1 className="app-boot-retry-title">无法启动本机工作区</h1>
          <p className="app-boot-retry-desc">
            请稍后重试，或直接连接团队服务器继续工作。
          </p>
          <div className="app-boot-retry-actions">
            <button
              type="button"
              className="app-boot-retry-btn is-primary"
              onClick={() => void retryLocalWorkspace()}
            >
              重试
            </button>
            <button
              type="button"
              className="app-boot-retry-btn"
              onClick={() => void openTeamServerLauncher()}
            >
              连接团队服务器
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (bootState === 'setup') {
    return (
      <TooltipProvider>
        <SetupView
          versionLabel={versionLabel}
          resolvedTheme={resolvedTheme}
          onToggleTheme={toggleTheme}
          onComplete={completeSetup}
        />
      </TooltipProvider>
    );
  }

  if (bootState === 'unauthenticated') {
    return (
      <TooltipProvider>
        <LoginView
          siteName={setupStatus?.site_name}
          versionLabel={versionLabel}
          sessionExpired={sessionExpired}
          initialError={bootError}
          resolvedTheme={resolvedTheme}
          onToggleTheme={toggleTheme}
          onComplete={completeLogin}
        />
      </TooltipProvider>
    );
  }

  const activeSpaceName = selectedConversation
    ? spaceNameMap.get(selectedConversation.space_id)
    : undefined;

  const contextTitle =
    effectiveSection === 'chat'
      ? selectedConversation?.title || '对话工作台'
      : effectiveSection === 'approvals'
        ? '审批中心'
        : effectiveSection === 'bots'
          ? '多 Bot 协作'
          : effectiveSection === 'kb'
          ? '知识库'
          : effectiveSection === 'tables'
            ? '数据表'
            : effectiveSection === 'calendar'
              ? '日程日历'
              : effectiveSection === 'meetings'
                ? '会议纪要'
                : effectiveSection === 'projects'
                  ? '项目管理'
                  : effectiveSection === 'workflows'
                    ? '工作流'
                    : effectiveSection === 'devstudio'
                      ? '开发台'
                      : effectiveSection === 'extensions'
                        ? '扩展中心'
                        : '系统设置';

  const contextSubtitle =
    effectiveSection === 'chat'
      ? activeSpaceName
      : effectiveSection === 'approvals'
        ? pendingApprovalCount > 0
          ? `${pendingApprovalCount} 待审批`
          : org?.name
        : org?.name;

  const hasAttention =
    effectiveSection === 'chat'
      ? Boolean(
          selectedConversation &&
            selectedConversation.pending_approval_count > 0,
        )
      : effectiveSection === 'approvals' && pendingApprovalCount > 0;

  const updateDismissed = Boolean(
    updateCheck?.latest_version &&
      dismissedUpdateVersion === updateCheck.latest_version,
  );

  return (
    <TooltipProvider>
      <div className="app-shell">
        <WindowBar
          siteName={siteName}
          contextTitle={contextTitle}
          contextSubtitle={contextSubtitle}
          hasAttention={hasAttention}
          versionLabel={versionLabel}
          resolvedTheme={resolvedTheme}
          onToggleTheme={toggleTheme}
          onOpenCommandPalette={() => setOverlay({ kind: 'command_palette' })}
          memoryInspectorOpen={overlay.kind === 'memory_inspector'}
          onOpenMemoryInspector={() =>
            setOverlay((prev) =>
              prev.kind === 'memory_inspector'
                ? { kind: 'none' }
                : { kind: 'memory_inspector' },
            )
          }
          desktopInspectorOpen={overlay.kind === 'desktop_inspector'}
          onOpenDesktopInspector={() =>
            setOverlay((prev) =>
              prev.kind === 'desktop_inspector'
                ? { kind: 'none' }
                : { kind: 'desktop_inspector', tab: 'worktree' },
            )
          }
          showRosterToggle={
            effectiveSection === 'chat' ||
            effectiveSection === 'kb' ||
            effectiveSection === 'tables' ||
            effectiveSection === 'workflows' ||
            effectiveSection === 'devstudio'
          }
          rosterCollapsed={rosterCollapsed}
          onToggleRoster={() =>
            setRosterLayout((prev) =>
              prev === 'collapsed' ? 'expanded' : 'collapsed',
            )
          }
        />

        <div className="app-body">
          <NavRail
            activeSection={effectiveSection}
            onSelectSection={handleNavigateSection}
            enabledPlugins={enabledPlugins}
            pendingApprovalCount={pendingApprovalCount}
            updateCheck={updateCheck}
            onOpenWhatsNew={() => setOverlay({ kind: 'whats_new' })}
            onCheckUpdates={handleCheckUpdatesFromMenu}
            user={user}
            org={org}
            onSignOut={() => void signOut()}
          />

          <SplitCard
            showRoster={effectiveSection === 'chat'}
            rosterCollapsed={rosterCollapsed}
            spaces={spaces}
            conversations={conversations}
            selectedConversationId={selectedConversation?.id ?? null}
            onSelectConversation={(id) => {
              if (!isSectionEnabled('chat')) {
                setActiveSection(fallbackSection);
                return;
              }
              setSelectedConversationId(id);
              const matched = conversations.find((c) => c.id === id);
              if (matched) {
                setActiveSpaceId(matched.space_id);
              }
              setActiveSection('chat');
            }}
            onConversationCreated={(created) => {
              setSelectedConversationId(created.id);
              setActiveSpaceId(created.space_id);
              void refreshConversations();
            }}
            onConversationUpdated={() => {
              void refreshConversations();
            }}
            onConversationDeleted={(deletedId) => {
              if (selectedConversationId === deletedId) {
                setSelectedConversationId(null);
              }
              void refreshConversations();
            }}
            updateCheck={updateCheck}
            updateDismissed={updateDismissed}
            onDismissUpdate={() => {
              if (updateCheck?.latest_version) {
                setDismissedUpdateVersion(updateCheck.latest_version);
              }
            }}
            onOpenWhatsNew={() => setOverlay({ kind: 'whats_new' })}
            newDialogOpen={overlay.kind === 'new_conversation'}
            onNewDialogOpenChange={(open) =>
              setOverlay((prev) =>
                open
                  ? {
                      kind: 'new_conversation',
                      defaultSpaceId:
                        prev.kind === 'new_conversation'
                          ? prev.defaultSpaceId
                          : null,
                    }
                  : prev.kind === 'new_conversation'
                    ? { kind: 'none' }
                    : prev,
              )
            }
            newDialogDefaultSpaceId={
              overlay.kind === 'new_conversation'
                ? overlay.defaultSpaceId
                : null
            }
            filterSpaceId={filterSpaceId}
            onFilterSpaceIdChange={handleFilterSpaceChange}
            mainContent={
              effectiveSection === 'chat' ? (
                <ChatCanvas
                  conversation={selectedConversation}
                  onCreateConversation={() => handleOpenNewConversation()}
                  onJumpToApprovals={(approvalId) => {
                    if (approvalId) {
                      setSelectedApprovalId(approvalId);
                    }
                    setActiveSection('approvals');
                  }}
                  onOpenDocument={handleOpenDocument}
                  onNavigateSection={handleNavigateSection}
                />
              ) : (
                <Suspense
                  fallback={
                    <div className="app-route-loading" role="status">
                      正在加载视图…
                    </div>
                  }
                >
                  {effectiveSection === 'approvals' ? (
                    <ApprovalsView
                      selectedApprovalId={selectedApprovalId}
                      onSelectApproval={setSelectedApprovalId}
                      onJumpToConversation={(convId) => {
                        if (!isSectionEnabled('chat')) {
                          setActiveSection(fallbackSection);
                          return;
                        }
                        setSelectedConversationId(convId);
                        setActiveSection('chat');
                      }}
                    />
                  ) : effectiveSection === 'bots' ? (
                    <BotsMatrixView />
                  ) : effectiveSection === 'kb' ? (
                    <KbView
                      selectedDocumentId={selectedDocumentId}
                      onSelectDocument={setSelectedDocumentId}
                      onSelectTable={handleOpenTable}
                      rosterCollapsed={rosterCollapsed}
                    />
                  ) : effectiveSection === 'tables' ? (
                    <TablesView
                      selectedTableId={selectedTableId}
                      onSelectTable={setSelectedTableId}
                      rosterCollapsed={rosterCollapsed}
                    />
                  ) : effectiveSection === 'calendar' ? (
                    <CalendarView />
                  ) : effectiveSection === 'meetings' ? (
                    <MeetingsView />
                  ) : effectiveSection === 'projects' ? (
                    <ProjectsView />
                  ) : effectiveSection === 'workflows' ? (
                    <WorkflowsView rosterCollapsed={rosterCollapsed} />
                  ) : effectiveSection === 'devstudio' ? (
                    <DevStudioView rosterCollapsed={rosterCollapsed} />
                  ) : effectiveSection === 'extensions' ? (
                    <ExtensionsView
                      onOpenApprovals={() => handleNavigateSection('approvals')}
                    />
                  ) : (
                    <SettingsView
                      onOpenWhatsNew={() => setOverlay({ kind: 'whats_new' })}
                    />
                  )}
                </Suspense>
              )
            }
          />
        </div>

        {overlay.kind === 'command_palette' ? (
          <Suspense fallback={null}>
            <CommandPalette
              open
              onOpenChange={(open) =>
                setOverlay((prev) =>
                  open
                    ? { kind: 'command_palette' }
                    : prev.kind === 'command_palette'
                      ? { kind: 'none' }
                      : prev,
                )
              }
              onSelectConversation={(conv) => {
                if (!isSectionEnabled('chat')) {
                  setActiveSection(fallbackSection);
                  return;
                }
                setSelectedConversationId(conv.id);
                setActiveSpaceId(conv.space_id);
                setActiveSection('chat');
              }}
              onSelectConversationId={(convId) => {
                if (!isSectionEnabled('chat')) {
                  setActiveSection(fallbackSection);
                  return;
                }
                setSelectedConversationId(convId);
                setActiveSection('chat');
              }}
              onSelectSpace={(space) => {
                setFilterSpaceId(space.id);
                setActiveSpaceId(space.id);
                handleNavigateSection('chat');
                setRosterLayout('expanded');
              }}
              onSelectDocument={handleOpenDocument}
              onSelectTable={handleOpenTable}
              onCreateConversation={(spaceId) =>
                handleOpenNewConversation(spaceId)
              }
              onNavigate={handleNavigateSection}
              onToggleTheme={toggleTheme}
              onOpenMemoryInspector={() =>
                setOverlay({ kind: 'memory_inspector' })
              }
              onOpenDesktopInspector={(tab = 'worktree') =>
                setOverlay({ kind: 'desktop_inspector', tab })
              }
              botsEnabled={isSectionEnabled('bots')}
            />
          </Suspense>
        ) : null}

        {overlay.kind === 'memory_inspector' ? (
          <Suspense fallback={null}>
            <MemoryInspectorDrawer
              open
              onOpenChange={(open) =>
                setOverlay((prev) =>
                  open
                    ? { kind: 'memory_inspector' }
                    : prev.kind === 'memory_inspector'
                      ? { kind: 'none' }
                      : prev,
                )
              }
              spaceId={activeSpaceId}
              spaceName={
                activeSpaceId ? spaceNameMap.get(activeSpaceId) : undefined
              }
            />
          </Suspense>
        ) : null}

        <DesktopInspectorDrawer
          open={overlay.kind === 'desktop_inspector'}
          onOpenChange={(open) =>
            setOverlay((prev) =>
              open
                ? {
                    kind: 'desktop_inspector',
                    tab:
                      prev.kind === 'desktop_inspector'
                        ? prev.tab
                        : 'worktree',
                  }
                : prev.kind === 'desktop_inspector'
                  ? { kind: 'none' }
                  : prev,
            )
          }
          initialTab={
            overlay.kind === 'desktop_inspector' ? overlay.tab : 'worktree'
          }
          spaceId={activeSpaceId}
          spaceName={activeSpaceId ? spaceNameMap.get(activeSpaceId) : undefined}
          botsEnabled={isSectionEnabled('bots')}
        />

        <WhatsNewSheet
          open={overlay.kind === 'whats_new'}
          onOpenChange={(open) =>
            setOverlay((prev) =>
              open
                ? { kind: 'whats_new' }
                : prev.kind === 'whats_new'
                  ? { kind: 'none' }
                  : prev,
            )
          }
          updateCheck={updateCheck}
          onRefreshCheck={refreshUpdates}
        />
      </div>
    </TooltipProvider>
  );
}
