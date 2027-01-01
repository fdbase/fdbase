import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ApprovalId,
  CalendarEventId,
  ConversationId,
  DocumentId,
  MeetingId,
  SpaceId,
  TableId,
} from './api/types';
import {
  DesktopInspectorDrawer,
  type DesktopInspectorTab,
} from './components/DesktopInspectorDrawer';
import type { LiveSettingsSection } from './hooks/useSettings';
import { TooltipProvider } from './primitives';
import { NavRail, type NavDotKind, type NavSection } from './shell/NavRail';
import { SplitCard } from './shell/SplitCard';
import { WhatsNewSheet } from './shell/WhatsNewSheet';
import { WindowBar } from './shell/WindowBar';
import {
  useAppActions,
  useAppApprovals,
  useAppConversations,
  useAppSession,
  useAppWorkspace,
} from './state/app-store';
import { ChatCanvas } from './views/ChatCanvas';
import { LoginView } from './views/LoginView';
import { matchRouteMeetingLink } from './views/meetings/formatters';
import { SetupView } from './views/SetupView';
import './styles/app.css';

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
const WorkflowsView = lazy(() =>
  import('./views/WorkflowsView').then((m) => ({ default: m.WorkflowsView })),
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
const SPACE_PATH_RE = /^\/spaces\/([^/]+)(?:\/|$)/;

function matchRouteSpaceSegment(pathname: string): string | null {
  const match = SPACE_PATH_RE.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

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
  kb: 'core.workspace',
  tables: 'core.tables',
  meetings: 'core.meetings',
  workflows: 'core.workflows',
  calendar: 'core.calendar',
};

const CORE_PLUGIN_SECTIONS: NavSection[] = [
  'chat',
  'bots',
  'kb',
  'tables',
  'meetings',
  'workflows',
  'calendar',
];

const MAX_NAV_HISTORY = 50;

interface FdbUriNavigationTarget {
  spaceSegment: string;
  section: NavSection;
  documentId?: DocumentId;
  tableId?: TableId;
  conversationId?: ConversationId;
  approvalId?: ApprovalId;
  meetingId?: MeetingId;
  calendarEventId?: CalendarEventId;
}

function hasUnsafeUriChars(value: string): boolean {
  if (/[\\<>"';`]/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function resolveFdbUriNavigation(rawUri: string): FdbUriNavigationTarget | null {
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('fdb://')) return null;
  if (hasUnsafeUriChars(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('%2e') ||
    lower.includes('%2f') ||
    lower.includes('%5c') ||
    lower.includes('..')
  ) {
    return null;
  }

  const [pathPart] = trimmed.slice('fdb://'.length).split('#', 2);
  const segs = pathPart.split('/').filter(Boolean);
  if (segs.length < 3) return null;

  const spaceSegment = segs[0];
  const provider = segs[1].toLowerCase();
  const kind = (segs.length >= 4 ? segs[2] : segs[1]).toLowerCase();
  const rawId = (segs.length >= 4 ? segs.slice(3) : segs.slice(2)).join('/');
  const cleanId = rawId.replace(/^\/+|\/+$/g, '');
  if (!cleanId) return null;
  if (provider === 'manual' || kind === 'manual') return null;

  if (
    provider === 'workspace' ||
    provider === 'kb' ||
    provider === 'doc' ||
    provider === 'docs' ||
    provider === 'page' ||
    provider === 'pages' ||
    provider === 'file' ||
    provider === 'files' ||
    kind === 'workspace' ||
    kind === 'kb' ||
    kind === 'doc' ||
    kind === 'page' ||
    kind === 'document' ||
    kind === 'file'
  ) {
    return {
      spaceSegment,
      section: 'kb',
      documentId: cleanId as DocumentId,
    };
  }
  if (
    provider === 'table' ||
    provider === 'tables' ||
    kind === 'table' ||
    kind === 'record'
  ) {
    return {
      spaceSegment,
      section: 'tables',
      tableId: cleanId.split('/')[0] as TableId,
    };
  }
  if (
    provider === 'chat' ||
    provider === 'conversation' ||
    provider === 'conversations' ||
    provider === 'agent' ||
    kind === 'chat' ||
    kind === 'conversation'
  ) {
    return {
      spaceSegment,
      section: 'chat',
      conversationId: cleanId as ConversationId,
    };
  }
  if (
    provider === 'meeting' ||
    provider === 'meetings' ||
    kind === 'meeting' ||
    kind === 'meetings'
  ) {
    return {
      spaceSegment,
      section: 'meetings',
      meetingId: cleanId.split('/')[0] as MeetingId,
    };
  }
  if (provider === 'calendar' || kind === 'calendar') {
    const isEventTarget =
      kind === 'event' || kind === 'events' || segs.length === 3;
    const calendarEventId = isEventTarget
      ? (cleanId.split('/')[0] as CalendarEventId)
      : undefined;
    return {
      spaceSegment,
      section: 'calendar',
      calendarEventId: calendarEventId || undefined,
    };
  }
  if (provider === 'bot' || provider === 'bots' || kind === 'bot') {
    return { spaceSegment, section: 'bots' };
  }
  if (
    provider === 'workflow' ||
    provider === 'workflows' ||
    kind === 'workflow'
  ) {
    return { spaceSegment, section: 'workflows' };
  }
  if (
    provider === 'approval' ||
    provider === 'approvals' ||
    kind === 'approval'
  ) {
    return {
      spaceSegment,
      section: 'approvals',
      approvalId: cleanId as ApprovalId,
    };
  }
  return null;
}

interface NavHistoryEntry {
  section: NavSection;
  conversationId: ConversationId | null;
}

interface NavHistoryState {
  entries: NavHistoryEntry[];
  index: number;
}

interface DesktopOsCommandBridge {
  onOsCommand?: (
    listener: (ev: { command?: string }) => void,
  ) => (() => void) | void;
}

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
  const { pendingApprovalCount } = useAppApprovals();
  const {
    setActiveSpaceId,
    toggleTheme,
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
    useState<LiveSettingsSection>('spaces');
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

  const handleNavigateSection = useCallback(
    (next: NavSection) => {
      const target = isSectionEnabled(next) ? next : fallbackSection;
      if (target === 'approvals') {
        setActiveSettingsSection('approvals');
      } else if (target === 'settings') {
        setActiveSettingsSection((prev) =>
          prev === 'approvals' ? 'spaces' : prev,
        );
      }
      setActiveSection(target);
      pushNavHistory(
        target,
        target === 'chat' ? selectedConversationId : null,
      );
    },
    [fallbackSection, isSectionEnabled, pushNavHistory, selectedConversationId],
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

  const canGoBack = navHistory.index > 0;
  const canGoForward = navHistory.index < navHistory.entries.length - 1;

  const handleGoBack = useCallback(() => {
    if (navHistory.index <= 0) return;
    const nextIndex = navHistory.index - 1;
    const target = navHistory.entries[nextIndex];
    setNavHistory((prev) => ({
      ...prev,
      index: Math.max(0, prev.index - 1),
    }));
    if (target) {
      const resolvedSec = isSectionEnabled(target.section)
        ? target.section
        : fallbackSection;
      if (resolvedSec === 'approvals') {
        setActiveSettingsSection('approvals');
      } else if (resolvedSec === 'settings') {
        setActiveSettingsSection((prev) =>
          prev === 'approvals' ? 'spaces' : prev,
        );
      }
      setActiveSection(resolvedSec);
      if (resolvedSec === 'chat') {
        setSelectedConversationId(target.conversationId);
      }
    }
  }, [fallbackSection, isSectionEnabled, navHistory]);

  const handleGoForward = useCallback(() => {
    if (navHistory.index >= navHistory.entries.length - 1) return;
    const nextIndex = navHistory.index + 1;
    const target = navHistory.entries[nextIndex];
    setNavHistory((prev) => ({
      ...prev,
      index: Math.min(prev.entries.length - 1, prev.index + 1),
    }));
    if (target) {
      const resolvedSec = isSectionEnabled(target.section)
        ? target.section
        : fallbackSection;
      if (resolvedSec === 'approvals') {
        setActiveSettingsSection('approvals');
      } else if (resolvedSec === 'settings') {
        setActiveSettingsSection((prev) =>
          prev === 'approvals' ? 'spaces' : prev,
        );
      }
      setActiveSection(resolvedSec);
      if (resolvedSec === 'chat') {
        setSelectedConversationId(target.conversationId);
      }
    }
  }, [fallbackSection, isSectionEnabled, navHistory]);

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

  // Global IME-safe shortcuts: Cmd/Ctrl+K, Cmd/Ctrl+[, Cmd/Ctrl+], Cmd/Ctrl+,, Cmd/Ctrl+Shift+S
  useEffect(() => {
    if (bootState !== 'ready') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        setOverlay((prev) =>
          prev.kind === 'command_palette'
            ? { kind: 'none' }
            : { kind: 'command_palette' },
        );
        return;
      }

      if (key === '[' && !event.shiftKey) {
        event.preventDefault();
        handleGoBack();
        return;
      }

      if (key === ']' && !event.shiftKey) {
        event.preventDefault();
        handleGoForward();
        return;
      }

      if (key === ',' && !event.shiftKey) {
        event.preventDefault();
        handleNavigateSection('settings');
        return;
      }

      if (key === 's' && event.shiftKey && showRosterToggle) {
        event.preventDefault();
        handleToggleRoster();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    bootState,
    handleGoBack,
    handleGoForward,
    handleNavigateSection,
    handleToggleRoster,
    showRosterToggle,
  ]);

  // Subscribe defensively to Electron OS commands (safe no-op in regular browsers).
  useEffect(() => {
    if (bootState !== 'ready' || typeof window === 'undefined') return;
    const g = window as unknown as {
      fdbaseDesktop?: DesktopOsCommandBridge;
      fdbaseRemote?: DesktopOsCommandBridge;
    };
    const onOsCommand =
      g.fdbaseDesktop?.onOsCommand ?? g.fdbaseRemote?.onOsCommand;
    if (typeof onOsCommand !== 'function') return;

    const unsubscribe = onOsCommand((ev) => {
      const cmd = ev?.command;
      switch (cmd) {
        case 'toggle-command-palette':
          setOverlay((prev) =>
            prev.kind === 'command_palette'
              ? { kind: 'none' }
              : { kind: 'command_palette' },
          );
          break;
        case 'go-home':
          handleNavigateSection('chat');
          break;
        case 'focus-search':
          if (effectiveSection === 'chat') {
            setRosterLayout('expanded');
            setRosterSearchFocusSeq((prev) => prev + 1);
          } else {
            setOverlay({ kind: 'command_palette' });
          }
          break;
        case 'nav-back':
          handleGoBack();
          break;
        case 'nav-forward':
          handleGoForward();
          break;
        case 'toggle-zen-mode':
          handleToggleRoster();
          break;
        default:
          break;
      }
    });

    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [
    bootState,
    effectiveSection,
    handleGoBack,
    handleGoForward,
    handleNavigateSection,
    handleToggleRoster,
  ]);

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

  // Compute highest-priority Three Dots indicator for the Chat NavRail icon.
  const chatNavDot = useMemo<NavDotKind | null>(() => {
    let best: NavDotKind | null = null;
    for (const conv of conversations) {
      const dot = attentionDots[conv.id];
      if (conv.pending_approval_count > 0 || dot === 'pending_approval') {
        return 'needs-you';
      }
      if (dot === 'failed') {
        best = 'failed';
      } else if (dot === 'unread' && best === null) {
        best = 'unread';
      }
    }
    return best;
  }, [attentionDots, conversations]);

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
    (tableId: TableId) => {
      if (!isSectionEnabled('tables')) {
        setActiveSection(fallbackSection);
        return;
      }
      setSelectedTableId(tableId);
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
        handleOpenTable(target.tableId);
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

  const contextTitle =
    effectiveSection === 'chat'
      ? selectedConversation?.title || '对话工作台'
      : effectiveSection === 'approvals'
        ? '系统设置 · 审批记录'
        : effectiveSection === 'bots'
          ? '多 Bot 协作'
          : effectiveSection === 'kb'
            ? '知识工作区'
            : effectiveSection === 'tables'
              ? '多维表格'
              : effectiveSection === 'calendar'
                ? '日程日历'
                : effectiveSection === 'meetings'
                  ? '会议录音与纪要'
                  : effectiveSection === 'workflows'
                    ? '工作流引擎'
                    : effectiveSection === 'extensions'
                      ? '扩展中心'
                      : '系统设置';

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
      <div className="app-shell">
        <WindowBar
          siteName={siteName}
          contextTitle={contextTitle}
          contextAvatarSeed={contextAvatarSeed}
          hasAttention={hasAttention}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onGoBack={handleGoBack}
          onGoForward={handleGoForward}
          onOpenCommandPalette={() => setOverlay({ kind: 'command_palette' })}
          onOpenApprovalLog={() => handleNavigateSection('approvals')}
          onJumpToConversation={(convId) => {
            handleSelectConversationWithHistory(convId);
          }}
          desktopInspectorOpen={overlay.kind === 'desktop_inspector'}
          onOpenDesktopInspector={() =>
            setOverlay((prev) =>
              prev.kind === 'desktop_inspector'
                ? { kind: 'none' }
                : { kind: 'desktop_inspector', tab: 'worktree' },
            )
          }
          showRosterToggle={showRosterToggle}
          rosterCollapsed={rosterCollapsed}
          onToggleRoster={handleToggleRoster}
        />

        <div className="app-body">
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

          <SplitCard
            showRoster={effectiveSection === 'chat'}
            rosterCollapsed={rosterCollapsed}
            isLocalWorkspace={isLocalWorkspace}
            spaces={spaces}
            conversations={conversations}
            attentionDots={attentionDots}
            selectedConversationId={selectedConversation?.id ?? null}
            onSelectConversation={(id) => {
              const matched = conversations.find((c) => c.id === id);
              handleSelectConversationWithHistory(id, matched?.space_id);
            }}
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
                <ChatCanvas
                  conversation={selectedConversation}
                  onCreateConversation={() => handleOpenNewConversation()}
                  onJumpToApprovals={(approvalId) => {
                    if (approvalId) {
                      setSelectedApprovalId(approvalId);
                    }
                    handleNavigateSection('approvals');
                  }}
                  onOpenDocument={handleOpenDocument}
                  onNavigateSection={handleNavigateSection}
                  onNavigateFdbUri={handleNavigateFdbUri}
                />
              ) : (
                <Suspense
                  fallback={
                    <div className="app-route-loading" role="status">
                      正在加载视图…
                    </div>
                  }
                >
                  {effectiveSection === 'bots' ? (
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
              spaceId={resolvedSpaceId}
              spaceName={
                resolvedSpaceId ? spaceNameMap.get(resolvedSpaceId) : undefined
              }
              onNavigateFdbUri={handleNavigateFdbUri}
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
          spaceId={resolvedSpaceId}
          spaceName={
            resolvedSpaceId ? spaceNameMap.get(resolvedSpaceId) : undefined
          }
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
