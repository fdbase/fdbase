import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalId,
  CalendarEventId,
  ConversationId,
  DocumentId,
  MeetingId,
  RecordId,
  SpaceId,
  TableId,
} from './api/types';
import { AgentHubMainContent } from './components/agent-hub/AgentHubMainContent';
import { useAgentHub } from './hooks/useAgentHub';
import { useAppShortcuts } from './hooks/useAppShortcuts';
import type { LiveSettingsSection } from './hooks/useSettings';
import { TooltipProvider } from './primitives';
import {
  AgentHubSidebarFooter,
  AgentHubSidebarTop,
} from './shell/AgentHubSidebarSections';
import { NavRail, type NavDotKind, type NavSection } from './shell/NavRail';
import { SplitCard } from './shell/SplitCard';
import { WhatsNewSheet } from './shell/WhatsNewSheet';
import {
  SidePaneAppFrame,
  SidePaneProvider,
  type SidePaneNavigationBridge,
} from './shell/sidepane';
import {
  useAppActions,
  useAppApprovals,
  useAppConversations,
  useAppSession,
  useAppWorkspace,
} from './state/app-store';
import { AppBootGate } from './components/AppBootGate';
import {
  CORE_PLUGIN_SECTIONS,
  matchRouteSpaceSegment,
  MAX_NAV_HISTORY,
  resolveSectionContextTitle,
  SECTION_PLUGIN_MAP,
} from './lib/appSectionConfig';
import { resolvePublicShareGate } from './components/PublicShareGate';
import { resolveFdbUriNavigation } from './lib/fdbUriNavigation';
import { matchRouteMeetingLink } from './views/meetings/formatters';
import './styles/app.css';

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
const WorkflowsView = lazy(() =>
  import('./views/WorkflowsView').then((m) => ({ default: m.WorkflowsView })),
);
const ExtensionsView = lazy(() =>
  import('./views/ExtensionsView').then((m) => ({ default: m.ExtensionsView })),
);
const SettingsView = lazy(() =>
  import('./views/SettingsView').then((m) => ({ default: m.SettingsView })),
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

interface NavHistoryEntry {
  section: NavSection;
  conversationId: ConversationId | null;
}

interface NavHistoryState {
  entries: NavHistoryEntry[];
  index: number;
}

type OverlayState =
  | { kind: 'none' }
  | { kind: 'command_palette' }
  | { kind: 'memory_inspector' }
  | { kind: 'whats_new' }
  | { kind: 'new_conversation'; defaultSpaceId: SpaceId | null };

type RosterLayout = 'expanded' | 'collapsed';

export function App() {
  const publicGate = resolvePublicShareGate(window.location.pathname);
  if (publicGate) return publicGate;
  return <WorkspaceApp />;
}

function WorkspaceApp() {
  const {
    bootState,
    bootError,
    sessionExpired,
    isEmbeddedDesktop,
    activeWorkspaceId,
    setupStatus,
    versionInfo,
    user,
    org,
    updateCheck,
    resolvedTheme,
  } = useAppSession();
  const { spaces, activeSpaceId, enabledPlugins, isPluginEnabled } =
    useAppWorkspace();
  const { conversations, attentionDots } = useAppConversations();
  const { approvals, pendingApprovalCount } = useAppApprovals();
  const {
    setActiveSpaceId,
    toggleTheme,
    refreshApprovals,
    refreshConversations,
    refreshUpdates,
    retryLocalWorkspace,
    openTeamServerLauncher,
    completeSetup,
    completeLogin,
    signOut,
  } = useAppActions();

  const initialRouteMeeting = useMemo(
    () =>
      typeof window !== 'undefined'
        ? matchRouteMeetingLink(window.location.pathname)
        : null,
    [],
  );

  const [activeSection, setActiveSection] = useState<NavSection>(() =>
    initialRouteMeeting ? 'meetings' : 'chat',
  );
  const [activeSettingsSection, setActiveSettingsSection] =
    useState<LiveSettingsSection>('general');
  const lastWorkspaceSectionRef = useRef<NavSection>(
    initialRouteMeeting ? 'meetings' : 'chat',
  );
  const [selectedConversationId, setSelectedConversationId] =
    useState<ConversationId | null>(null);
  const [navHistory, setNavHistory] = useState<NavHistoryState>(() => ({
    entries: [
      {
        section: initialRouteMeeting ? 'meetings' : 'chat',
        conversationId: null,
      },
    ],
    index: 0,
  }));
  const [selectedApprovalId, setSelectedApprovalId] =
    useState<ApprovalId | null>(null);
  const [selectedDocumentId, setSelectedDocumentId] =
    useState<DocumentId | null>(null);
  const [selectedTableId, setSelectedTableId] = useState<TableId | null>(null);
  const [selectedTableRecordId, setSelectedTableRecordId] =
    useState<RecordId | null>(null);
  const [selectedMeetingId, setSelectedMeetingId] = useState<MeetingId | null>(
    () => initialRouteMeeting?.meetingId ?? null,
  );
  const [syncedMeetingSpaceId, setSyncedMeetingSpaceId] =
    useState<SpaceId | null>(null);
  const [selectedCalendarEventId, setSelectedCalendarEventId] =
    useState<CalendarEventId | null>(null);

  useEffect(() => {
    if (!initialRouteMeeting || syncedMeetingSpaceId || spaces.length === 0) {
      return;
    }
    const matched = spaces.find(
      (s) =>
        s.id === initialRouteMeeting.spaceSegment ||
        s.slug === initialRouteMeeting.spaceSegment,
    );
    if (matched) {
      setSyncedMeetingSpaceId(matched.id);
      setActiveSpaceId(matched.id);
    }
  }, [initialRouteMeeting, setActiveSpaceId, spaces, syncedMeetingSpaceId]);
  const [rosterLayout, setRosterLayout] = useState<RosterLayout>('expanded');
  const [overlay, setOverlay] = useState<OverlayState>({ kind: 'none' });
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<
    string | null
  >(null);
  const [filterSpaceId, setFilterSpaceId] = useState<SpaceId | null>(null);
  const [rosterSearchFocusSeq, setRosterSearchFocusSeq] = useState(0);

  const rosterCollapsed = rosterLayout === 'collapsed';
  const isLocalWorkspace =
    isEmbeddedDesktop && (!activeWorkspaceId || activeWorkspaceId === 'local');

  const isSectionEnabled = useCallback(
    (section: NavSection): boolean => {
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
  const isSettingsMode =
    effectiveSection === 'settings' || effectiveSection === 'approvals';

  useEffect(() => {
    if (!isSettingsMode) lastWorkspaceSectionRef.current = effectiveSection;
  }, [effectiveSection, isSettingsMode]);

  const pushNavHistory = useCallback(
    (section: NavSection, conversationId: ConversationId | null) => {
      setNavHistory((prev) => {
        const current = prev.entries[prev.index];
        if (
          current &&
          current.section === section &&
          current.conversationId === conversationId
        ) {
          return prev;
        }
        const trimmed = prev.entries.slice(0, prev.index + 1);
        const nextEntries = [...trimmed, { section, conversationId }].slice(
          -MAX_NAV_HISTORY,
        );
        return {
          entries: nextEntries,
          index: nextEntries.length - 1,
        };
      });
    },
    [],
  );

  const handleSelectConversationWithHistory = useCallback(
    (convId: ConversationId, spaceId?: SpaceId) => {
      if (!isSectionEnabled('chat')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedConversationId(convId);
      const targetSpaceId =
        spaceId ?? conversations.find((c) => c.id === convId)?.space_id;
      if (targetSpaceId) {
        setActiveSpaceId(targetSpaceId);
      }
      setActiveSection('chat');
      pushNavHistory('chat', convId);
    },
    [
      conversations,
      fallbackSection,
      isSectionEnabled,
      pushNavHistory,
      setActiveSpaceId,
    ],
  );

  const botsChildEnabled = isSectionEnabled('bots');
  const workflowsChildEnabled = isSectionEnabled('workflows');
  const agentHub = useAgentHub({
    activeSpaceId,
    conversations,
    approvals,
    attentionDots,
    botsEnabled: botsChildEnabled,
    workflowsEnabled: workflowsChildEnabled,
    onSelectConversation: handleSelectConversationWithHistory,
    onRefreshConversations: () => refreshConversations(),
  });

  const handleNavigateSection = useCallback(
    (next: NavSection) => {
      if (next === 'bots' && botsChildEnabled && isSectionEnabled('chat')) {
        setActiveSection('chat');
        agentHub.setHubMode('chat');
        agentHub.setRoleDrawerOpen(true);
        pushNavHistory('chat', selectedConversationId);
        return;
      }
      if (next === 'workflows' && workflowsChildEnabled && isSectionEnabled('chat')) {
        setActiveSection('chat');
        agentHub.setHubMode('workflows');
        pushNavHistory('chat', selectedConversationId);
        return;
      }
      const target = isSectionEnabled(next) ? next : fallbackSection;
      if (target === 'chat') {
        agentHub.setHubMode('chat');
      } else if (target === 'approvals') {
        setActiveSettingsSection('approvals');
      } else if (target === 'settings') {
        setActiveSettingsSection((prev) =>
          prev === 'approvals' ? 'general' : prev,
        );
      }
      setActiveSection(target);
      pushNavHistory(
        target,
        target === 'chat' ? selectedConversationId : null,
      );
    },
    [
      agentHub,
      botsChildEnabled,
      fallbackSection,
      isSectionEnabled,
      pushNavHistory,
      selectedConversationId,
      workflowsChildEnabled,
    ],
  );

  const handleSelectSettingsSection = useCallback(
    (next: LiveSettingsSection) => {
      setActiveSettingsSection(next);
      const targetNav: NavSection =
        next === 'approvals' ? 'approvals' : 'settings';
      if (effectiveSection !== targetNav) {
        const resolved = isSectionEnabled(targetNav)
          ? targetNav
          : fallbackSection;
        setActiveSection(resolved);
        pushNavHistory(resolved, null);
      }
    },
    [effectiveSection, fallbackSection, isSectionEnabled, pushNavHistory],
  );

  const handleBackToWorkspace = useCallback(() => {
    const prev = lastWorkspaceSectionRef.current;
    const resolved =
      prev !== 'settings' && prev !== 'approvals' && isSectionEnabled(prev)
        ? prev
        : fallbackSection;
    setActiveSection(resolved);
    pushNavHistory(resolved, resolved === 'chat' ? selectedConversationId : null);
  }, [fallbackSection, isSectionEnabled, pushNavHistory, selectedConversationId]);

  const canGoBack = navHistory.index > 0;
  const canGoForward = navHistory.index < navHistory.entries.length - 1;

  const stepNavHistory = useCallback(
    (delta: -1 | 1) => {
      const nextIndex = navHistory.index + delta;
      if (nextIndex < 0 || nextIndex >= navHistory.entries.length) return;
      const target = navHistory.entries[nextIndex];
      setNavHistory((prev) => ({
        ...prev,
        index: Math.max(0, Math.min(prev.entries.length - 1, prev.index + delta)),
      }));
      if (!target) return;
      const resolvedSec = isSectionEnabled(target.section)
        ? target.section
        : fallbackSection;
      if (resolvedSec === 'approvals') {
        setActiveSettingsSection('approvals');
      } else if (resolvedSec === 'settings') {
        setActiveSettingsSection((prev) => (prev === 'approvals' ? 'general' : prev));
      }
      setActiveSection(resolvedSec);
      if (resolvedSec === 'chat') {
        setSelectedConversationId(target.conversationId);
      }
    },
    [fallbackSection, isSectionEnabled, navHistory],
  );

  const handleGoBack = useCallback(() => stepNavHistory(-1), [stepNavHistory]);
  const handleGoForward = useCallback(() => stepNavHistory(1), [stepNavHistory]);

  const showRosterToggle =
    effectiveSection === 'chat' ||
    effectiveSection === 'kb' ||
    effectiveSection === 'tables' ||
    effectiveSection === 'workflows';

  const handleToggleRoster = useCallback(() => {
    setRosterLayout((prev) =>
      prev === 'collapsed' ? 'expanded' : 'collapsed',
    );
  }, []);

  // Smoothly fall back when the currently active core plugin is disabled.
  useEffect(() => {
    if (!isSectionEnabled(activeSection)) {
      setActiveSection(fallbackSection);
    }
  }, [activeSection, fallbackSection, isSectionEnabled]);

  useAppShortcuts({
    bootState,
    effectiveSection,
    showRosterToggle,
    onToggleCommandPalette: () =>
      setOverlay((prev) =>
        prev.kind === 'command_palette'
          ? { kind: 'none' }
          : { kind: 'command_palette' },
      ),
    onGoBack: handleGoBack,
    onGoForward: handleGoForward,
    onNavigateSection: handleNavigateSection,
    onToggleRoster: handleToggleRoster,
    onExpandRosterAndFocusSearch: () => {
      setRosterLayout('expanded');
      setRosterSearchFocusSeq((prev) => prev + 1);
    },
  });

  // Keep selected conversation valid when conversations load or change
  const selectedConversation = useMemo(() => {
    if (conversations.length === 0) return null;
    if (selectedConversationId) {
      const found = conversations.find((c) => c.id === selectedConversationId);
      if (found) return found;
    }
    return conversations[0];
  }, [conversations, selectedConversationId]);

  const routeSpaceId = useMemo<SpaceId | null>(() => {
    if (typeof window === 'undefined') return null;
    const seg = matchRouteSpaceSegment(window.location.pathname);
    if (!seg) return null;
    const matched = spaces.find((s) => s.id === seg || s.slug === seg);
    return matched ? matched.id : (seg as SpaceId);
  }, [spaces]);

  const resolvedSpaceId = useMemo<SpaceId | null>(() => {
    if (effectiveSection === 'chat' && selectedConversation?.space_id) {
      return selectedConversation.space_id;
    }
    if (routeSpaceId && !(initialRouteMeeting && syncedMeetingSpaceId)) {
      return routeSpaceId;
    }
    return activeSpaceId;
  }, [
    activeSpaceId,
    effectiveSection,
    initialRouteMeeting,
    routeSpaceId,
    selectedConversation,
    syncedMeetingSpaceId,
  ]);

  useEffect(() => {
    if (resolvedSpaceId && resolvedSpaceId !== activeSpaceId) {
      setActiveSpaceId(resolvedSpaceId);
    }
  }, [activeSpaceId, resolvedSpaceId, setActiveSpaceId]);

  // Compute highest-priority Three Dots indicator for the unified AI Hub NavRail icon.
  const chatNavDot = useMemo<NavDotKind | null>(() => {
    if (agentHub.needsYouCount > 0 || agentHub.supervisorDot === 'needs_you') {
      return 'needs-you';
    }
    let best: NavDotKind | null =
      agentHub.supervisorDot === 'failed'
        ? 'failed'
        : agentHub.supervisorDot === 'unread'
          ? 'unread'
          : null;
    for (const conv of conversations) {
      const dot = attentionDots[conv.id];
      if (
        conv.pending_approval_count > 0 ||
        conv.attention_dot === 'needs_you' ||
        dot === 'pending_approval'
      ) {
        return 'needs-you';
      }
      if (conv.attention_dot === 'failed' || dot === 'failed') {
        best = 'failed';
      } else if ((conv.attention_dot === 'unread' || dot === 'unread') && best === null) {
        best = 'unread';
      }
    }
    return best;
  }, [agentHub.needsYouCount, agentHub.supervisorDot, attentionDots, conversations]);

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
      handleNavigateSection('kb');
    },
    [fallbackSection, handleNavigateSection, isSectionEnabled],
  );

  const handleOpenTable = useCallback(
    (tableId: TableId, recordId?: RecordId) => {
      if (!isSectionEnabled('tables')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedTableId(tableId);
      setSelectedTableRecordId(recordId ?? null);
      handleNavigateSection('tables');
    },
    [fallbackSection, handleNavigateSection, isSectionEnabled],
  );

  const handleOpenMeeting = useCallback(
    (meetingId: MeetingId) => {
      if (!isSectionEnabled('meetings')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedMeetingId(meetingId);
      handleNavigateSection('meetings');
    },
    [fallbackSection, handleNavigateSection, isSectionEnabled],
  );

  const handleOpenCalendarEvent = useCallback(
    (eventId: CalendarEventId) => {
      if (!isSectionEnabled('calendar')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedCalendarEventId(eventId);
      handleNavigateSection('calendar');
    },
    [fallbackSection, handleNavigateSection, isSectionEnabled],
  );

  const handleNavigateFdbUri = useCallback(
    (sourceUri: string) => {
      const target = resolveFdbUriNavigation(sourceUri);
      if (!target) return;

      const matchedSpace = spaces.find(
        (s) => s.id === target.spaceSegment || s.slug === target.spaceSegment,
      );
      if (matchedSpace) {
        setActiveSpaceId(matchedSpace.id);
      }

      if (target.section === 'kb' && target.documentId) {
        handleOpenDocument(target.documentId);
      } else if (target.section === 'tables' && target.tableId) {
        handleOpenTable(target.tableId, target.recordId);
      } else if (target.section === 'meetings' && target.meetingId) {
        handleOpenMeeting(target.meetingId);
      } else if (target.section === 'calendar' && target.calendarEventId) {
        handleOpenCalendarEvent(target.calendarEventId);
      } else if (target.section === 'chat' && target.conversationId) {
        handleSelectConversationWithHistory(
          target.conversationId,
          matchedSpace?.id,
        );
      } else {
        if (target.section === 'approvals' && target.approvalId) {
          setSelectedApprovalId(target.approvalId);
        }
        handleNavigateSection(target.section);
      }
      setOverlay({ kind: 'none' });
    },
    [
      handleNavigateSection,
      handleOpenCalendarEvent,
      handleOpenDocument,
      handleOpenMeeting,
      handleOpenTable,
      handleSelectConversationWithHistory,
      setActiveSpaceId,
      spaces,
    ],
  );

  const sidePaneNavigation = useMemo<SidePaneNavigationBridge>(
    () => ({
      openDocumentInWorkspace: handleOpenDocument,
      openTableInWorkspace: handleOpenTable,
      openMeetingInWorkspace: handleOpenMeeting,
      openCalendarEventInWorkspace: handleOpenCalendarEvent,
      openConversationInWorkspace: handleSelectConversationWithHistory,
      openWorkflowInWorkspace: () => handleNavigateSection('workflows'),
      navigateFdbUri: handleNavigateFdbUri,
    }),
    [
      handleNavigateFdbUri,
      handleNavigateSection,
      handleOpenCalendarEvent,
      handleOpenDocument,
      handleOpenMeeting,
      handleOpenTable,
      handleSelectConversationWithHistory,
    ],
  );

  if (
    bootState === 'loading' ||
    bootState === 'local_starting' ||
    bootState === 'local_failed' ||
    bootState === 'setup' ||
    bootState === 'unauthenticated'
  ) {
    return (
      <AppBootGate
        bootState={bootState}
        siteName={setupStatus?.site_name}
        versionLabel={versionLabel}
        sessionExpired={sessionExpired}
        bootError={bootError}
        resolvedTheme={resolvedTheme}
        onToggleTheme={toggleTheme}
        onCompleteSetup={completeSetup}
        onCompleteLogin={completeLogin}
        onRetryLocalWorkspace={retryLocalWorkspace}
        onOpenTeamServerLauncher={openTeamServerLauncher}
      />
    );
  }

  const contextTitle = resolveSectionContextTitle(
    effectiveSection,
    selectedConversation?.title,
  );

  const contextAvatarSeed =
    effectiveSection === 'chat' && selectedConversation
      ? selectedConversation.agent_name ||
        selectedConversation.title ||
        selectedConversation.id
      : null;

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
      <SidePaneProvider
        activeSpaceId={resolvedSpaceId}
        activeSection={effectiveSection}
        activeConversationId={selectedConversation?.id ?? null}
        isLocalRuntime={isEmbeddedDesktop}
        navigation={sidePaneNavigation}
      >
        <div className="app-shell">
          <SidePaneAppFrame
            isSettingsMode={isSettingsMode}
            windowBarProps={{
              siteName,
              contextTitle,
              contextAvatarSeed,
              hasAttention,
              canGoBack,
              canGoForward,
              onGoBack: handleGoBack,
              onGoForward: handleGoForward,
              onOpenCommandPalette: () =>
                setOverlay({ kind: 'command_palette' }),
              onOpenApprovalLog: () => handleNavigateSection('approvals'),
              onJumpToConversation: handleSelectConversationWithHistory,
              showRosterToggle,
              rosterCollapsed,
              onToggleRoster: handleToggleRoster,
            }}
            navRail={
              !isSettingsMode ? (
                <NavRail
                  activeSection={effectiveSection}
                  onSelectSection={handleNavigateSection}
                  enabledPlugins={enabledPlugins}
                  chatDot={chatNavDot}
                  updateCheck={updateCheck}
                  versionLabel={versionLabel}
                  resolvedTheme={resolvedTheme}
                  onToggleTheme={toggleTheme}
                  onOpenMemoryInspector={() =>
                    setOverlay((prev) =>
                      prev.kind === 'memory_inspector'
                        ? { kind: 'none' }
                        : { kind: 'memory_inspector' },
                    )
                  }
                  onOpenWhatsNew={() => setOverlay({ kind: 'whats_new' })}
                  onCheckUpdates={handleCheckUpdatesFromMenu}
                  user={user}
                  org={org}
                  onSignOut={() => void signOut()}
                />
              ) : null
            }
            mainStage={
              <SplitCard
            showRoster={effectiveSection === 'chat'}
            rosterCollapsed={rosterCollapsed}
            isLocalWorkspace={isLocalWorkspace}
            spaces={spaces}
            conversations={conversations}
            hiddenConversationIds={agentHub.hiddenFromRegularListIds}
            attentionDots={attentionDots}
            selectedConversationId={
              agentHub.hubMode === 'chat' ? (selectedConversation?.id ?? null) : null
            }
            onSelectConversation={(id) => {
              agentHub.setHubMode('chat');
              const matched = conversations.find((c) => c.id === id);
              handleSelectConversationWithHistory(id, matched?.space_id);
            }}
            agentHubTop={
              <AgentHubSidebarTop
                hubMode={agentHub.hubMode}
                selectedConversationId={selectedConversation?.id ?? null}
                supervisorConversationId={agentHub.supervisorConversation?.id ?? null}
                supervisorDot={agentHub.supervisorDot}
                supervisorCapsule={agentHub.supervisorCapsule}
                openingSupervisor={agentHub.openingSupervisor}
                needsYouCount={agentHub.needsYouCount}
                activeWorkers={agentHub.activeWorkers}
                onOpenSupervisor={() => void agentHub.openSupervisor()}
                onOpenNeedsYou={agentHub.openNeedsYou}
                onOpenWorker={agentHub.openWorkerConversation}
              />
            }
            agentHubFooter={
              <AgentHubSidebarFooter
                botsEnabled={botsChildEnabled}
                workflowsEnabled={workflowsChildEnabled}
                roleDrawerOpen={agentHub.roleDrawerOpen}
                workflowsActive={agentHub.hubMode === 'workflows'}
                onToggleRoleDrawer={() => agentHub.setRoleDrawerOpen((prev) => !prev)}
                onToggleWorkflows={() =>
                  agentHub.setHubMode((prev) =>
                    prev === 'workflows' ? 'chat' : 'workflows',
                  )
                }
              />
            }
            onConversationCreated={(created) => {
              handleSelectConversationWithHistory(created.id, created.space_id);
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
            searchFocusTrigger={rosterSearchFocusSeq}
            mainContent={
              effectiveSection === 'chat' ? (
                <AgentHubMainContent
                  agentHub={agentHub}
                  selectedConversation={selectedConversation}
                  resolvedSpaceId={resolvedSpaceId}
                  botsChildEnabled={botsChildEnabled}
                  workflowsChildEnabled={workflowsChildEnabled}
                  onCreateConversation={() => handleOpenNewConversation()}
                  onSelectConversation={handleSelectConversationWithHistory}
                  onOpenDocument={handleOpenDocument}
                  onOpenTable={handleOpenTable}
                  onNavigateSection={handleNavigateSection}
                  onNavigateFdbUri={handleNavigateFdbUri}
                  onSelectApproval={setSelectedApprovalId}
                  onRefreshAfterResolve={() => {
                    void refreshApprovals();
                    void refreshConversations();
                    agentHub.refreshHub();
                  }}
                  onRefreshConversations={() => void refreshConversations()}
                />
              ) : (
                <Suspense
                  fallback={
                    <div className="app-route-loading" role="status">
                      正在加载视图…
                    </div>
                  }
                >
                  {effectiveSection === 'kb' ? (
                    <KbView
                      selectedDocumentId={selectedDocumentId}
                      onSelectDocument={setSelectedDocumentId}
                      onSelectTable={handleOpenTable}
                      rosterCollapsed={rosterCollapsed}
                    />
                  ) : effectiveSection === 'tables' ? (
                    <TablesView
                      selectedTableId={selectedTableId}
                      onSelectTable={(id) => { setSelectedTableId(id); setSelectedTableRecordId(null); }}
                      initialRecordId={selectedTableRecordId}
                      onConsumeInitialRecordId={() => setSelectedTableRecordId(null)}
                      rosterCollapsed={rosterCollapsed}
                    />
                  ) : effectiveSection === 'calendar' ? (
                    <CalendarView
                      initialEventId={selectedCalendarEventId}
                      onConsumeInitialEventId={() =>
                        setSelectedCalendarEventId(null)
                      }
                      onNavigateFdbUri={handleNavigateFdbUri}
                    />
                  ) : effectiveSection === 'meetings' ? (
                    <MeetingsView
                      selectedMeetingId={selectedMeetingId}
                      onSelectMeeting={setSelectedMeetingId}
                      onNavigateFdbUri={handleNavigateFdbUri}
                    />
                  ) : effectiveSection === 'workflows' ? (
                    <WorkflowsView rosterCollapsed={rosterCollapsed} />
                  ) : effectiveSection === 'extensions' ? (
                    <ExtensionsView
                      onOpenApprovals={() => handleNavigateSection('approvals')}
                    />
                  ) : (
                    <SettingsView
                      section={
                        effectiveSection === 'approvals'
                          ? 'approvals'
                          : activeSettingsSection
                      }
                      onSectionChange={handleSelectSettingsSection}
                      onBackToWorkspace={handleBackToWorkspace}
                      selectedApprovalId={selectedApprovalId}
                      onSelectApproval={setSelectedApprovalId}
                      onJumpToConversation={(convId) => {
                        handleSelectConversationWithHistory(convId);
                      }}
                      onOpenWhatsNew={() => setOverlay({ kind: 'whats_new' })}
                    />
                  )}
                </Suspense>
              )
            }
          />
            }
          />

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
                handleSelectConversationWithHistory(conv.id, conv.space_id);
              }}
              onSelectConversationId={(convId) => {
                handleSelectConversationWithHistory(convId);
              }}
              onSelectSpace={(space) => {
                setFilterSpaceId(space.id);
                setActiveSpaceId(space.id);
                const firstInSpace = conversations.find(
                  (c) => c.space_id === space.id,
                );
                if (firstInSpace) {
                  setSelectedConversationId(firstInSpace.id);
                }
                handleNavigateSection('chat');
                setRosterLayout('expanded');
              }}
              onSelectDocument={handleOpenDocument}
              onSelectTable={handleOpenTable}
              onSelectCalendarEvent={handleOpenCalendarEvent}
              onCreateConversation={(spaceId) =>
                handleOpenNewConversation(spaceId)
              }
              onNavigate={handleNavigateSection}
              onToggleTheme={toggleTheme}
              onOpenMemoryInspector={() =>
                setOverlay({ kind: 'memory_inspector' })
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
              spaceId={resolvedSpaceId}
              spaceName={
                resolvedSpaceId ? spaceNameMap.get(resolvedSpaceId) : undefined
              }
              onNavigateFdbUri={handleNavigateFdbUri}
            />
          </Suspense>
        ) : null}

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
      </SidePaneProvider>
    </TooltipProvider>
  );
}
