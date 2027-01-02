import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Dialog } from '../primitives';
import {
  Activity,
  Blocks,
  BookOpen,
  Bot,
  Brain,
  CalendarDays,
  Folder,
  GitBranch,
  Laptop,
  LayoutPanelLeft,
  MessageSquare,
  Mic,
  Moon,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Table2,
  Users,
  Workflow,
} from 'lucide-react';
import { globalSearch } from '../api/endpoints';
import type {
  CalendarEventId,
  ConversationId,
  ConversationSummary,
  DocumentId,
  GlobalSearchHit,
  SpaceId,
  SpaceSummary,
  TableId,
} from '../api/types';
import type { DesktopInspectorTab } from '../components/DesktopInspectorDrawer';
import { PLUGIN_DRIVER_LABELS } from '../plugins/slotRegistry';
import {
  resolvePluginPaletteTarget,
  useCommandPalettePlugins,
} from '../plugins/useCommandPalettePlugins';
import {
  useAppActions,
  useAppApprovals,
  useAppConversations,
  useAppSession,
  useAppWorkspace,
} from '../state/app-store';
import { buildSidePaneDescriptorForInspectorTab, useSidePaneOptional } from './sidepane';
import {
  buildSearchHitEntries,
  groupPaletteEntries,
  type PaletteEntry,
} from './commandPaletteHelpers';
import type { NavSection } from './NavRail';
import './command-palette.css';

export interface CommandPaletteProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelectConversation?: (conversation: ConversationSummary) => void;
  onSelectConversationId?: (conversationId: ConversationId) => void;
  onSelectSpace?: (space: SpaceSummary) => void;
  onSelectDocument?: (documentId: DocumentId) => void;
  onSelectTable?: (tableId: TableId) => void;
  onSelectCalendarEvent?: (eventId: CalendarEventId) => void;
  onCreateConversation?: (spaceId?: SpaceId) => void;
  onNavigate?: (section: NavSection) => void;
  onToggleTheme?: () => void;
  onOpenMemoryInspector?: () => void;
  onOpenDesktopInspector?: (tab?: DesktopInspectorTab) => void;
  botsEnabled?: boolean;
}

export function CommandPalette({
  open: controlledOpen,
  onOpenChange,
  onSelectConversation,
  onSelectConversationId,
  onSelectSpace,
  onSelectDocument,
  onSelectTable,
  onSelectCalendarEvent,
  onCreateConversation,
  onNavigate,
  onToggleTheme,
  onOpenMemoryInspector,
  onOpenDesktopInspector,
  botsEnabled = false,
}: CommandPaletteProps) {
  const { user, resolvedTheme, isEmbeddedDesktop } = useAppSession();
  const { spaces, activeSpaceId, isPluginEnabled } = useAppWorkspace();
  const { conversations } = useAppConversations();
  const { pendingApprovalCount } = useAppApprovals();
  const { toggleTheme, switchToWorkspace, openTeamServerLauncher } =
    useAppActions();
  const sidePane = useSidePaneOptional();

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const [query, setQuery] = useState('');
  const [effectiveQuery, setEffectiveQuery] = useState('');
  const [searchHits, setSearchHits] = useState<GlobalSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const isComposingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pluginActions = useCommandPalettePlugins(
    isOpen,
    activeSpaceId,
    user?.role,
  );

  // Global Cmd+K / Ctrl+K shortcut when uncontrolled (IME-safe).
  useEffect(() => {
    if (controlledOpen !== undefined) return;
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        setOpen(!isOpen);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [controlledOpen, isOpen, setOpen]);

  // Reset search & focus input whenever palette opens.
  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setEffectiveQuery('');
    setSearchHits([]);
    setSearching(false);
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [isOpen]);

  // Debounced unified fdb:// global search (180ms) via GET /api/v1/search.
  useEffect(() => {
    const trimmed = effectiveQuery.trim();
    if (!isOpen || !trimmed) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      globalSearch(trimmed, undefined, 24, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setSearchHits(res.hits);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchHits([]);
            setSearching(false);
          }
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [effectiveQuery, isOpen]);

  const spaceNameMap = useMemo(() => {
    const map = new Map<SpaceId, string>();
    for (const s of spaces) {
      map.set(s.id, s.name);
    }
    return map;
  }, [spaces]);

  const conversationById = useMemo(() => {
    const map = new Map<ConversationId, ConversationSummary>();
    for (const c of conversations) {
      map.set(c.id, c);
    }
    return map;
  }, [conversations]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const trimmed = effectiveQuery.trim();
    const q = trimmed.toLowerCase();
    const result: PaletteEntry[] = [];

    const quickActions: Array<{
      id: string;
      title: string;
      subtitle: string;
      keywords: string;
      badge?: string;
      hasAttention?: boolean;
      icon: ReactNode;
      run: () => void;
    }> = [
      ...(isPluginEnabled('core.chat')
        ? [
            {
              id: 'action-chat',
              title: '打开沟通',
              subtitle: '进入统一沟通中枢与会话列表',
              keywords: 'chat agent communication hub 沟通 对话 ai 中枢 会话',
              icon: <MessageSquare size={15} strokeWidth={1.75} />,
              run: () => onNavigate?.('chat'),
            },
            {
              id: 'action-new-chat',
              title: '新建对话',
              subtitle: '在当前空间发起新沟通会话',
              keywords: 'new chat conversation communication 新建 沟通 对话 会话',
              icon: <Plus size={15} strokeWidth={1.75} />,
              run: () => {
                onCreateConversation?.();
                onNavigate?.('chat');
              },
            },
          ]
        : []),
      {
        id: 'action-approvals',
        title: '前往审批记录',
        subtitle: '审批事项与历史记录',
        keywords: 'approvals hitl 审批 审批记录 中心 待审批',
        badge:
          pendingApprovalCount > 0 ? `${pendingApprovalCount} 待审批` : undefined,
        hasAttention: pendingApprovalCount > 0,
        icon: <ShieldCheck size={15} strokeWidth={1.75} />,
        run: () => onNavigate?.('approvals'),
      },
      ...(isPluginEnabled('core.workspace')
        ? [
            {
              id: 'action-kb',
              title: '打开知识',
              subtitle: '目录树、Markdown 文档与基础文件',
              keywords: 'workspace kb knowledge base docs files 知识 知识库 知识工作区 文档 文件',
              icon: <BookOpen size={15} strokeWidth={1.75} />,
              run: () => onNavigate?.('kb'),
            },
          ]
        : []),
      ...(isPluginEnabled('core.tables')
        ? [
            {
              id: 'action-tables',
              title: '打开表格',
              subtitle: '结构化数据表与记录',
              keywords: 'tables spreadsheet database grid crm 表格 多维表格 数据表 多维表',
              icon: <Table2 size={15} strokeWidth={1.75} />,
              run: () => onNavigate?.('tables'),
            },
          ]
        : []),
      ...(isPluginEnabled('core.calendar')
        ? [
            {
              id: 'action-calendar',
              title: '打开日历',
              subtitle: '查看日程安排与时间表',
              keywords: 'calendar schedule 日历 日程 日程日历 排期',
              icon: <CalendarDays size={15} strokeWidth={1.75} />,
              run: () => onNavigate?.('calendar'),
            },
          ]
        : []),
      ...(isPluginEnabled('core.meetings')
        ? [
            {
              id: 'action-meetings',
              title: '打开会议',
              subtitle: '录音转写、会议总结与待办提取',
              keywords: 'meetings notes minutes 会议 会议录音 纪要 录音',
              icon: <Mic size={15} strokeWidth={1.75} />,
              run: () => onNavigate?.('meetings'),
            },
          ]
        : []),
      ...(isPluginEnabled('core.workflows')
        ? [
            {
              id: 'action-workflows',
              title: '打开工作流引擎',
              subtitle: '编排自动化流程与审批检查点',
              keywords: 'workflows automation 工作流 工作流引擎 自动化 流程',
              icon: <Workflow size={15} strokeWidth={1.75} />,
              run: () => onNavigate?.('workflows'),
            },
          ]
        : []),
      {
        id: 'action-extensions',
        title: '打开插件',
        subtitle: '浏览、安装与按空间启停插件能力',
        keywords: 'extensions plugins marketplace store 插件 插件市场 扩展 扩展中心 中心',
        icon: <Blocks size={15} strokeWidth={1.75} />,
        run: () => onNavigate?.('extensions'),
      },
      {
        id: 'action-settings',
        title: '打开系统设置',
        subtitle: '空间、成员、模型与更新',
        keywords: 'settings preferences 设置 系统 模型 更新',
        icon: <Settings size={15} strokeWidth={1.75} />,
        run: () => onNavigate?.('settings'),
      },
      ...(onOpenMemoryInspector
        ? [
            {
              id: 'action-memory-hub',
              title: '打开记忆',
              subtitle: '查看与管理空间记忆',
              keywords: 'memory memoryhub recall forget skill mcp 记忆 空间记忆 召回 遗忘 溯源',
              icon: <Brain size={15} strokeWidth={1.75} />,
              run: () => onOpenMemoryInspector(),
            },
          ]
        : []),
      ...(onOpenDesktopInspector || sidePane
        ? [
            {
              id: 'action-sidepane-toggle',
              title: '切换全局右侧副屏 (⌘J)',
              subtitle: '在主舞台旁展开或收起多标签副屏',
              keywords: 'sidepane side pane companion 副屏 侧栏 对比 ⌘J',
              icon: <LayoutPanelLeft size={15} strokeWidth={1.75} />,
              run: () => (sidePane ? sidePane.toggleSidePane() : onOpenDesktopInspector?.('worktree')),
            },
            {
              id: 'action-worktree-diff',
              title: '查看代码变更 Diff',
              subtitle: '在副屏查看代码变更与差异',
              keywords: 'worktree git diff patch 代码 变更 分支 差异',
              icon: <GitBranch size={15} strokeWidth={1.75} />,
              run: () => (sidePane ? sidePane.openSidePaneTab(buildSidePaneDescriptorForInspectorTab('worktree')) : onOpenDesktopInspector?.('worktree')),
            },
            {
              id: 'action-usage-fallback',
              title: '查看运行态与诊断',
              subtitle: '在副屏查看生效模型、引擎与能力状态',
              keywords: 'usage limits fallback health cooldown ssh 额度 降级 冷却 健康 诊断',
              icon: <Activity size={15} strokeWidth={1.75} />,
              run: () => (sidePane ? sidePane.openSidePaneTab(buildSidePaneDescriptorForInspectorTab('limits')) : onOpenDesktopInspector?.('limits')),
            },
          ]
        : []),
      ...(isEmbeddedDesktop
        ? [
            {
              id: 'action-switch-local-workspace',
              title: '切换到我的本机',
              subtitle: '打开本机工作区，仅存本机 · 离线可用',
              keywords: 'local workspace 本机 工作区 切换 我的本机',
              icon: <Laptop size={15} strokeWidth={1.75} />,
              run: () => {
                void switchToWorkspace('local');
              },
            },
            {
              id: 'action-connect-team-server',
              title: '连接团队服务器',
              subtitle: '连接或切换团队工作空间',
              keywords: 'team server workspace launcher 团队 服务器 连接 切换',
              icon: <Users size={15} strokeWidth={1.75} />,
              run: () => {
                void openTeamServerLauncher();
              },
            },
          ]
        : []),
      ...(botsEnabled
        ? [
            {
              id: 'action-bots-matrix',
              title: '打开多 Bot 协作矩阵',
              subtitle: '管理 Bot、权限与群聊协作',
              keywords: 'bots matrix team mention rbac 机器人 协作 权限 群聊',
              icon: <Bot size={15} strokeWidth={1.75} />,
              run: () => {
                onNavigate?.('bots');
              },
            },
          ]
        : []),
      {
        id: 'action-theme',
        title:
          resolvedTheme === 'dark' ? '切换浅色主题' : '切换深色主题',
        subtitle: '',
        keywords: 'theme dark light 主题 浅色 深色 切换',
        icon:
          resolvedTheme === 'dark' ? (
            <Sun size={15} strokeWidth={1.75} />
          ) : (
            <Moon size={15} strokeWidth={1.75} />
          ),
        run: () => {
          if (onToggleTheme) {
            onToggleTheme();
          } else {
            toggleTheme();
          }
        },
      },
    ];

    for (const action of quickActions) {
      if (
        !q ||
        action.title.toLowerCase().includes(q) ||
        action.subtitle.toLowerCase().includes(q) ||
        action.keywords.toLowerCase().includes(q)
      ) {
        result.push({
          id: action.id,
          group: 'actions',
          title: action.title,
          subtitle: action.subtitle,
          badge: action.badge,
          hasAttention: action.hasAttention,
          icon: action.icon,
          onSelect: action.run,
        });
      }
    }

    for (const plugin of pluginActions) {
      const driverLabel = PLUGIN_DRIVER_LABELS[plugin.driver] ?? plugin.driver;
      const matches =
        !q ||
        plugin.name.toLowerCase().includes(q) ||
        plugin.id.toLowerCase().includes(q) ||
        (plugin.description ?? '').toLowerCase().includes(q) ||
        plugin.grade.toLowerCase().includes(q) ||
        driverLabel.toLowerCase().includes(q);
      if (!matches) continue;

      const targetSection = resolvePluginPaletteTarget(plugin);
      result.push({
        id: `plugin-${plugin.id}`,
        group: 'plugins',
        title: plugin.name,
        subtitle: plugin.description || plugin.id,
        gradeBadge: plugin.grade,
        badge: driverLabel,
        icon: <Blocks size={15} strokeWidth={1.75} />,
        onSelect: () => {
          onNavigate?.(targetSection);
        },
      });
    }

    if (trimmed) {
      result.push(
        ...buildSearchHitEntries({
          searchHits,
          spaceNameMap,
          conversationById,
          onSelectConversation,
          onSelectConversationId,
          onSelectTable,
          onSelectCalendarEvent,
          onSelectDocument,
          onNavigate,
        }),
      );
    } else {
      // When query is empty, show recent conversations for quick switching.
      for (const conv of conversations.slice(0, 8)) {
        const spaceName = spaceNameMap.get(conv.space_id) ?? '默认空间';
        result.push({
          id: `conv-${conv.id}`,
          group: 'conversations',
          title: conv.title || '未命名对话',
          subtitle: conv.last_message_preview || spaceName,
          badge: spaceName,
          hasAttention: conv.pending_approval_count > 0,
          icon: <MessageSquare size={15} strokeWidth={1.75} />,
          onSelect: () => {
            onSelectConversation?.(conv);
            onNavigate?.('chat');
          },
        });
      }
    }

    for (const space of spaces) {
      const matches =
        !q ||
        space.name.toLowerCase().includes(q) ||
        space.slug.toLowerCase().includes(q) ||
        space.description.toLowerCase().includes(q);
      if (!matches) continue;

      result.push({
        id: `space-${space.id}`,
        group: 'spaces',
        title: space.name,
        subtitle: space.description || space.slug,
        badge: space.is_default ? '默认空间' : undefined,
        icon: <Folder size={15} strokeWidth={1.75} />,
        onSelect: () => {
          onSelectSpace?.(space);
        },
      });
    }

    return result;
  }, [
    conversationById,
    conversations,
    effectiveQuery,
    isEmbeddedDesktop,
    isPluginEnabled,
    onCreateConversation,
    botsEnabled,
    onNavigate,
    onOpenDesktopInspector,
    onOpenMemoryInspector,
    onSelectConversation,
    onSelectConversationId,
    onSelectDocument,
    onSelectCalendarEvent,
    onSelectSpace,
    onSelectTable,
    onToggleTheme,
    openTeamServerLauncher,
    sidePane,
    pendingApprovalCount,
    pluginActions,
    resolvedTheme,
    searchHits,
    spaceNameMap,
    spaces,
    switchToWorkspace,
    toggleTheme,
  ]);

  const clampedActiveIndex =
    entries.length === 0 ? 0 : Math.min(activeIndex, entries.length - 1);

  // Ensure active item stays visible during keyboard navigation.
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      `[data-palette-index="${clampedActiveIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [clampedActiveIndex]);

  const executeEntry = useCallback(
    (entry: PaletteEntry) => {
      handleClose();
      entry.onSelect();
    },
    [handleClose],
  );

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (
      isComposingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229
    ) {
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (entries.length > 0) {
        setActiveIndex((prev) => (prev + 1) % entries.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (entries.length > 0) {
        setActiveIndex((prev) => (prev - 1 + entries.length) % entries.length);
      }
      return;
    }

    if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      const target = entries[clampedActiveIndex];
      if (target) {
        executeEntry(target);
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      handleClose();
    }
  };

  // Group entries in display order while preserving flat index for keyboard nav.
  const groupedSections = useMemo(
    () => groupPaletteEntries(entries, Boolean(effectiveQuery.trim())),
    [effectiveQuery, entries],
  );

  return (
    <Dialog.Root open={isOpen} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="cmd-palette-backdrop" />
        <Dialog.Popup
          className="cmd-palette-popup"
          aria-label="全局命令搜索"
        >
          <Dialog.Title className="cmd-palette-sr-only">
            全局命令面板
          </Dialog.Title>

          <div className="cmd-palette-input-row">
            <Search
              size={15}
              strokeWidth={1.75}
              className="cmd-palette-search-icon"
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="text"
              className="cmd-palette-input"
              value={query}
              placeholder="全局搜索沟通、知识、表格或快捷操作…"
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
                if (!isComposingRef.current) {
                  setEffectiveQuery(e.target.value);
                }
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                setEffectiveQuery(e.currentTarget.value);
              }}
              onKeyDown={handleInputKeyDown}
            />
            <kbd className="cmd-palette-kbd">Esc</kbd>
          </div>

          <div
            ref={listRef}
            className="cmd-palette-list"
            role="listbox"
            aria-label="搜索结果"
          >
            {groupedSections.length === 0 ? (
              <div className="cmd-palette-empty">
                {searching
                  ? '正在全局检索对话、知识工作区与多维表格…'
                  : '未找到匹配的对话、知识工作区、多维表格或操作'}
              </div>
            ) : (
              groupedSections.map((section) => (
                <div key={section.group} className="cmd-palette-group">
                  <div className="cmd-palette-group-label">{section.label}</div>
                  {section.items.map(({ entry, flatIndex }) => {
                    const isActive = flatIndex === clampedActiveIndex;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        data-palette-index={flatIndex}
                        className={`cmd-palette-item ${isActive ? 'is-active' : ''}`}
                        onMouseEnter={() => setActiveIndex(flatIndex)}
                        onClick={() => executeEntry(entry)}
                      >
                        <span className="cmd-palette-item-icon" aria-hidden="true">
                          {entry.icon}
                        </span>
                        <span className="cmd-palette-item-body">
                          <span className="cmd-palette-item-title">
                            {entry.title}
                          </span>
                          {entry.subtitle ? (
                            <span className="cmd-palette-item-sub">
                              {entry.subtitle}
                            </span>
                          ) : null}
                        </span>
                        {entry.hasAttention ? (
                          <span
                            className="cmd-palette-attention-dot"
                            aria-hidden="true"
                          />
                        ) : null}
                        {entry.uriBadge ? (
                          <span
                            className="cmd-palette-uri-badge"
                            title={entry.uriBadge}
                          >
                            {entry.uriBadge}
                          </span>
                        ) : entry.gradeBadge || entry.badge ? (
                          <span className="cmd-palette-badges">
                            {entry.gradeBadge ? (
                              <span className="cmd-palette-grade-badge">
                                {entry.gradeBadge}
                              </span>
                            ) : null}
                            {entry.badge ? (
                              <span className="cmd-palette-item-badge">
                                {entry.badge}
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <div className="cmd-palette-footer">
            <span className="cmd-palette-hint">
              <kbd className="cmd-palette-kbd">↑</kbd>
              <kbd className="cmd-palette-kbd">↓</kbd>
              <span>选择</span>
            </span>
            <span className="cmd-palette-hint">
              <kbd className="cmd-palette-kbd">Enter</kbd>
              <span>确认</span>
            </span>
            <span className="cmd-palette-hint">
              <kbd className="cmd-palette-kbd">⌘K</kbd>
              <span>切换面板</span>
            </span>
            {searching ? (
              <span className="cmd-palette-searching-hint">检索中…</span>
            ) : null}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
