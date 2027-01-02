import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalSummary, ConversationSummary, PluginSummary } from '../../api/types';

vi.mock('../../primitives', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  ActionTooltip: ({ children }: { children: ReactNode }) => children,
  Popover: {
    Root: ({ children }: { children: ReactNode }) => children,
    Trigger: ({ children, className, 'aria-label': ariaLabel }: { children: ReactNode; className?: string; 'aria-label'?: string }) => (
      <button type="button" className={className} aria-label={ariaLabel}>{children}</button>
    ),
    Portal: () => null,
    Positioner: () => null,
    Popup: () => null,
  },
  Dialog: {
    Root: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    Portal: ({ children }: { children?: ReactNode }) => children,
    Backdrop: () => null,
    Popup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Title: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Description: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    Close: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  },
  Select: () => null,
}));
import {
  applyOptimisticPluginToggle,
  groupCorePluginsTwoLayer,
} from '../../plugins/pluginHierarchy';
import { TooltipProvider } from '../../primitives';
import {
  AgentHubSidebarFooter,
  AgentHubSidebarTop,
} from '../../shell/AgentHubSidebarSections';
import { NavRail } from '../../shell/NavRail';
import { SplitCard } from '../../shell/SplitCard';
import { installMiniDom } from '../../test/miniDom';
import { InlineApprovalCard } from '../../views/chat/InlineApprovalCard';
import { ZCodeComposer } from '../../views/chat/ZCodeComposer';
import { DiffPatchArtifactCard } from '../DiffPatchArtifactCard';
import { ParentChildPluginCards } from '../plugins/ParentChildPluginCards';

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { nodeValue?: string | null; textContent?: string; childNodes?: unknown[] };
  if (typeof n.nodeValue === 'string') return n.nodeValue;
  const children = Array.isArray(n.childNodes) ? n.childNodes : [];
  return children.length > 0 ? children.map(collectText).join('') : (n.textContent ?? '');
}

function findNodes(
  node: unknown,
  predicate: (rec: Record<string, unknown>) => boolean,
  acc: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (!node || typeof node !== 'object') return acc;
  const rec = node as Record<string, unknown>;
  if (predicate(rec)) acc.push(rec);
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  for (const child of children) findNodes(child, predicate, acc);
  return acc;
}

function getReactProps<T = Record<string, unknown>>(node: Record<string, unknown>): T {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  expect(key).toBeDefined();
  return node[key!] as T;
}

function makePlugin(overrides: Partial<PluginSummary> & { id: string; name: string }): PluginSummary {
  return {
    module_id: overrides.id.replace('core.', ''),
    description: `${overrides.name}描述`,
    category: 'core',
    default_enabled: true,
    org_enabled: true,
    space_override: null,
    enabled: true,
    updated_at: null,
    ...overrides,
  };
}

function makeConv(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 'conv-1',
    org_id: 'org-1',
    space_id: 'space-1',
    title: '普通对话',
    agent_name: '助手',
    agent_color: 'neutral',
    last_message_preview: '',
    pending_approval_count: 0,
    created_at: '2027-01-01T00:00:00Z',
    updated_at: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeApproval(overrides: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    id: 'appr-1',
    org_id: 'org-1',
    space_id: 'space-1',
    conversation_id: 'conv-1',
    title: '写入数据表记录',
    summary: '插入 1 条记录',
    action_kind: 'table_create_record',
    risk_level: 'medium',
    status: 'pending',
    payload_json: {},
    created_at: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('ADR-0008 Web Frontend (Parent-Child Plugins, Unified AI Hub, 5-Constitution Chat)', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let container: HTMLElement | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    (document.body as unknown as { classList?: { add: () => void; remove: () => void } }).classList = {
      add: () => {},
      remove: () => {},
    };
    container = dom.container;
    teardownDom = dom.teardown;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
    container = null;
  });

  it('groups two-layer parent-child plugins, dims children on parent off, and preserves child self_enabled', async () => {
    const basePlugins: PluginSummary[] = [
      makePlugin({ id: 'core.chat', name: '统一 AI 中枢', parent_id: null, self_enabled: true, effective_enabled: true }),
      makePlugin({ id: 'core.bots', name: '专职岗位', parent_id: 'core.chat', self_enabled: true, effective_enabled: true }),
      makePlugin({ id: 'core.workflows', name: '自动化', parent_id: 'core.chat', self_enabled: false, effective_enabled: false, enabled: false }),
      makePlugin({ id: 'core.agent.harness', name: '本机算力', parent_id: 'core.chat', self_enabled: true, effective_enabled: true }),
      makePlugin({ id: 'core.workspace', name: '知识工作区', parent_id: null, self_enabled: true, effective_enabled: true }),
      makePlugin({ id: 'core.tables', name: '多维表格', parent_id: 'core.workspace', self_enabled: true, effective_enabled: true }),
    ];

    // Toggle parent core.chat OFF -> children effective_enabled becomes false while core.bots self_enabled stays true
    const afterOff = applyOptimisticPluginToggle(basePlugins, 'core.chat', false, 'space');
    const groups = groupCorePluginsTwoLayer(afterOff, 'space');
    expect(groups).toHaveLength(2);
    expect(groups[0].parent.id).toBe('core.chat');
    expect(groups[0].effectiveEnabled).toBe(false);
    expect(groups[0].children).toHaveLength(3);

    const botsChild = groups[0].children.find((c) => c.plugin.id === 'core.bots')!;
    expect(botsChild.selfEnabled).toBe(true);
    expect(botsChild.effectiveEnabled).toBe(false);
    expect(botsChild.inheritedOff).toBe(true);

    // Toggle parent back ON -> core.bots restores effective_enabled = true automatically
    const afterOn = applyOptimisticPluginToggle(afterOff, 'core.chat', true, 'space');
    const restoredGroups = groupCorePluginsTwoLayer(afterOn, 'space');
    expect(restoredGroups[0].children.find((c) => c.plugin.id === 'core.bots')?.effectiveEnabled).toBe(true);
    expect(restoredGroups[0].children.find((c) => c.plugin.id === 'core.workflows')?.effectiveEnabled).toBe(false);

    // Render ParentChildPluginCards when parent is OFF
    await act(async () => {
      root!.render(
        <ParentChildPluginCards
          groups={groups}
          scope="space"
          canEdit
          onToggle={vi.fn()}
        />,
      );
    });

    const text = collectText(container);
    expect(text).toContain('随父插件「统一 AI 中枢」关闭（子配置已保留）');
    const childRow = findNodes(container, (n) => {
      const attrs = n.attributes as Map<string, string> | undefined;
      return attrs?.get('data-plugin-child') === 'core.bots';
    })[0];
    expect(childRow).toBeDefined();
    const childSwitch = findNodes(childRow, (n) => {
      const attrs = n.attributes as Map<string, string> | undefined;
      return attrs?.get('role') === 'switch';
    })[0];
    const switchProps = getReactProps<{ disabled?: boolean; 'aria-checked'?: boolean }>(childSwitch);
    expect(switchProps.disabled).toBe(true);
    expect(switchProps['aria-checked']).toBe(true);
  });

  it('converges NavRail into ONE unified AI Hub entry without split Bots/Workflows top-level nav', async () => {
    await act(async () => {
      root!.render(
        <TooltipProvider>
          <NavRail
            activeSection="chat"
            onSelectSection={vi.fn()}
            enabledPlugins={{
              'core.chat': true,
              'core.bots': true,
              'core.workflows': true,
              'core.workspace': true,
              'core.tables': true,
            }}
            chatDot="needs-you"
            updateCheck={null}
            resolvedTheme="light"
            onToggleTheme={vi.fn()}
            onOpenWhatsNew={vi.fn()}
            onCheckUpdates={vi.fn()}
            user={null}
            onSignOut={vi.fn()}
          />
        </TooltipProvider>,
      );
    });

    const buttons = findNodes(container, (n) => n.tagName === 'BUTTON');
    const ariaLabels = buttons.map((b) => (b.attributes as Map<string, string> | undefined)?.get('aria-label') ?? '');
    expect(ariaLabels).toContain('沟通');
    expect(ariaLabels).toContain('知识');
    expect(ariaLabels).toContain('表格');
    expect(ariaLabels).not.toContain('AI 中枢');
    expect(ariaLabels).not.toContain('多 Bot 协作');
    expect(ariaLabels).not.toContain('工作流引擎');
  });

  it('routes unified AI Hub signals into SplitCard 48px WeChat Icon Rail without legacy stacked rows', async () => {
    const onOpenSupervisor = vi.fn();
    const onOpenNeedsYou = vi.fn();
    const onOpenWorker = vi.fn();

    // Case A: 0 needsYou & workflows disabled -> quiet 待处理 (no amber dot), no 工作流 icon, zero legacy stacked bars
    await act(async () => {
      root!.render(
        <SplitCard
          spaces={[]}
          conversations={[]}
          agentHubTop={
            <AgentHubSidebarTop
              hubMode="chat"
              selectedConversationId={null}
              supervisorConversationId="sup-1"
              supervisorDot={null}
              supervisorCapsule={null}
              needsYouCount={0}
              activeWorkers={[]}
              onOpenSupervisor={onOpenSupervisor}
              onOpenNeedsYou={onOpenNeedsYou}
              onOpenWorker={onOpenWorker}
            />
          }
          agentHubFooter={
            <AgentHubSidebarFooter
              botsEnabled
              workflowsEnabled={false}
              roleDrawerOpen={false}
              workflowsActive={false}
              onToggleRoleDrawer={vi.fn()}
              onToggleWorkflows={vi.fn()}
            />
          }
          mainContent={<div>canvas</div>}
        />,
      );
    });

    let text = collectText(container);
    expect(text).not.toContain('总管（Super Agent）');
    expect(text).not.toContain('需要我处理');
    expect(text).not.toContain('专职岗位');
    expect(findNodes(container, (n) => (n.attributes as Map<string, string> | undefined)?.get('data-comm-needs-you-dot') !== undefined)).toHaveLength(0);
    expect(findNodes(container, (n) => (n.attributes as Map<string, string> | undefined)?.get('data-comm-rail') === 'workflows')).toHaveLength(0);

    // Case B: needsYou > 0 & active worker -> amber dot lights up on 待处理 rail icon and worker lives in flat Messages list
    const workerConv = makeConv({ id: 'wrk-1', title: '修复登录鉴权 Bug', conversation_kind: 'worker', worker_status: 'running' });
    await act(async () => {
      root!.render(
        <SplitCard
          spaces={[]}
          conversations={[workerConv]}
          agentHubTop={
            <AgentHubSidebarTop
              hubMode="chat"
              selectedConversationId={null}
              supervisorConversationId="sup-1"
              supervisorDot="needs_you"
              supervisorCapsule={null}
              needsYouCount={2}
              activeWorkers={[
                {
                  conversation: workerConv,
                  parent_conversation_id: 'sup-1',
                  status: 'running',
                  dot_priority: 'needs_you',
                },
              ]}
              onOpenSupervisor={onOpenSupervisor}
              onOpenNeedsYou={onOpenNeedsYou}
              onOpenWorker={onOpenWorker}
            />
          }
          agentHubFooter={
            <AgentHubSidebarFooter
              botsEnabled
              workflowsEnabled
              roleDrawerOpen={false}
              workflowsActive={false}
              onToggleRoleDrawer={vi.fn()}
              onToggleWorkflows={vi.fn()}
            />
          }
          mainContent={<div>canvas</div>}
        />,
      );
    });

    text = collectText(container);
    expect(text).toContain('修复登录鉴权 Bug');
    expect(text).not.toContain('[2]');
    expect(findNodes(container, (n) => (n.attributes as Map<string, string> | undefined)?.get('data-comm-needs-you-dot') !== undefined)).toHaveLength(1);
    expect(findNodes(container, (n) => (n.attributes as Map<string, string> | undefined)?.get('data-comm-rail') === 'workflows')).toHaveLength(1);
  });

  it('collapses settled InlineApprovalCard into muted 1-line confirmation and DiffPatchArtifactCard by default', async () => {
    const approved = makeApproval({ status: 'approved', title: '更新生产配置' });
    const rejected = makeApproval({ id: 'appr-2', status: 'rejected', title: '删除数据表' });

    await act(async () => {
      root!.render(
        <>
          <InlineApprovalCard approval={approved} busy={false} error={null} onDecide={vi.fn()} />
          <InlineApprovalCard approval={rejected} busy={false} error={null} onDecide={vi.fn()} />
          <DiffPatchArtifactCard
            path="src/auth.ts"
            diff={'@@ -1,2 +1,3 @@\n-const ok = false;\n+const ok = true;\n+export { ok };'}
          />
        </>,
      );
    });

    const text = collectText(container);
    expect(text).toContain('✓ 已允许 · 更新生产配置');
    expect(text).toContain('✕ 已拒绝 · 删除数据表');
    expect(text).toContain('src/auth.ts');
    expect(text).toContain('+2');
    expect(text).toContain('-1');
    // Diff body is collapsed by default (hidden until user expands)
    expect(text).not.toContain('const ok = true;');
  });

  it('recalls interrupted prompt on ArrowUp in empty composer right after Stop', async () => {
    const onConsume = vi.fn();
    function Harness() {
      const [val, setVal] = useState('');
      return (
        <ZCodeComposer
          value={val}
          placeholder="输入…"
          isStreaming={false}
          recalledInterruptedPrompt="帮我排查登录 500 报错"
          onConsumeInterruptedPrompt={onConsume}
          onChange={(e) => setVal(e.target.value)}
          onSubmit={vi.fn()}
        />
      );
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    const textarea = findNodes(container, (n) => n.tagName === 'TEXTAREA')[0];
    const props = getReactProps<{ onKeyDown: (e: unknown) => void }>(textarea);
    let prevented = false;
    await act(async () => {
      props.onKeyDown({
        key: 'ArrowUp',
        keyCode: 38,
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        repeat: false,
        nativeEvent: { isComposing: false, keyCode: 38 },
        currentTarget: { value: '', selectionStart: 0, selectionEnd: 0 },
        get defaultPrevented() { return prevented; },
        preventDefault() { prevented = true; },
      });
    });

    expect(prevented).toBe(true);
    expect(onConsume).toHaveBeenCalledTimes(1);
    const updatedTextarea = findNodes(container, (n) => n.tagName === 'TEXTAREA')[0];
    const updatedProps = getReactProps<{ value: string }>(updatedTextarea);
    expect(updatedProps.value).toBe('帮我排查登录 500 报错');
  });
});
