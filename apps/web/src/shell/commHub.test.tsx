import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotSummary } from '../api/botsTypes';
import type { CommIdentityView, ConversationSummary, SpaceSummary } from '../api/types';
import { installMiniDom } from '../test/miniDom';

const NODE_FS = 'node:fs';
const { readFileSync } = (await import(NODE_FS)) as {
  readFileSync(path: URL | string, encoding: 'utf8'): string;
};

const mocks = vi.hoisted(() => ({
  listConversations: vi.fn(async () => []),
  createConversation: vi.fn(),
  updateConversation: vi.fn(),
  deleteConversation: vi.fn(async () => {}),
  listCommIdentities: vi.fn(),
  createCommIdentity: vi.fn(),
  updateCommIdentity: vi.fn(),
  mergeCommIdentities: vi.fn(),
  addChannelBinding: vi.fn(),
  deleteChannelBinding: vi.fn(async () => {}),
  listConversationParticipants: vi.fn(async () => []),
  addConversationParticipant: vi.fn(),
  removeConversationParticipant: vi.fn(async () => {}),
  listBots: vi.fn(async (): Promise<BotSummary[]> => []),
}));

vi.mock('../api/endpoints', () => ({
  listConversations: mocks.listConversations,
  createConversation: mocks.createConversation,
  updateConversation: mocks.updateConversation,
  deleteConversation: mocks.deleteConversation,
}));

vi.mock('../api/comm', () => ({
  listCommIdentities: mocks.listCommIdentities,
  createCommIdentity: mocks.createCommIdentity,
  updateCommIdentity: mocks.updateCommIdentity,
  mergeCommIdentities: mocks.mergeCommIdentities,
  addChannelBinding: mocks.addChannelBinding,
  deleteChannelBinding: mocks.deleteChannelBinding,
  listConversationParticipants: mocks.listConversationParticipants,
  addConversationParticipant: mocks.addConversationParticipant,
  removeConversationParticipant: mocks.removeConversationParticipant,
}));

vi.mock('../api/bots', () => ({
  listBots: mocks.listBots,
  formatHarnessEngineLabel: (engine?: string | null) => (engine === 'claude' ? '本机 Claude Code' : '云端 ZeroClaw'),
}));

vi.mock('../primitives', () => {
  const Pass = ({ children, className, ...rest }: Record<string, unknown> & { children?: ReactNode; className?: string }) => {
    const clean = Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith('data-') || k.startsWith('aria-') || k === 'role'));
    return <div className={className} {...clean}>{children}</div>;
  };
  return {
    ActionTooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Popover: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) => (
        <div data-popover-open={open ? 'true' : 'false'}>{children}</div>
      ),
      Trigger: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => (
        <button type="button" {...rest}>{children}</button>
      ),
      Portal: ({ children }: { children?: ReactNode }) => <>{children}</>,
      Positioner: Pass,
      Popup: Pass,
    },
    Dialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
      Portal: ({ children }: { children?: ReactNode }) => <>{children}</>,
      Backdrop: Pass,
      Popup: Pass,
      Title: ({ children, className }: { children?: ReactNode; className?: string }) => <h2 className={className}>{children}</h2>,
      Description: ({ children, className }: { children?: ReactNode; className?: string }) => <p className={className}>{children}</p>,
      Close: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => <button type="button" {...rest}>{children}</button>,
    },
    Select: ({
      value, onChange, options, ariaLabel,
    }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; ariaLabel?: string }) => (
      <div data-mock-select={ariaLabel} data-value={value}>
        {options.map((o) => (
          <button key={o.value} type="button" data-select-option={o.value} onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    ),
  };
});

import { AgentHubSidebarFooter, AgentHubSidebarTop } from './AgentHubSidebarSections';
import { SplitCard } from './SplitCard';

type DomRec = Record<string, unknown>;

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const rec = node as DomRec;
  if (rec.nodeType === 3) return String(rec.nodeValue ?? '');
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  if (children.length === 0 && typeof rec.textContent === 'string') return rec.textContent;
  return children.map(collectText).join('');
}

function findAllNodes(node: unknown, predicate: (n: DomRec) => boolean, out: DomRec[] = []): DomRec[] {
  if (!node || typeof node !== 'object') return out;
  const rec = node as DomRec;
  if (predicate(rec)) out.push(rec);
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  for (const child of children) findAllNodes(child, predicate, out);
  return out;
}

function getAttr(node: DomRec, name: string): string | null {
  return (node.attributes as Map<string, string> | undefined)?.get(name) ?? null;
}

function getReactProps(node: DomRec): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node[key] as Record<string, unknown>) : {};
}

const SPACES: SpaceSummary[] = [
  {
    id: 'sp-1', org_id: 'org-1', name: '核心产品', slug: 'core', description: '',
    accent_color: 'neutral', is_default: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  },
];

function makeConv(overrides: Partial<ConversationSummary>): ConversationSummary {
  return {
    id: 'conv-1', org_id: 'org-1', space_id: 'sp-1', title: '常规会话',
    agent_name: '', agent_color: 'neutral', last_message_preview: '最新消息',
    pending_approval_count: 0, space_kind: 'direct', pinned: false, muted_folded: false,
    created_at: '2026-01-01T09:00:00Z', updated_at: '2026-01-01T10:00:00Z',
    ...overrides,
  };
}

const IDENTITIES: CommIdentityView[] = [
  {
    id: 'id-human', org_id: 'org-1', space_id: 'sp-1', kind: 'external',
    display_name: '林客户', bio: '华东渠道合作方', ai_profile_json: { tone: 'formal' },
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    channel_bindings: [
      {
        id: 'bind-1', org_id: 'org-1', space_id: 'sp-1', identity_id: 'id-human',
        protocol: 'email', adapter_id: 'imap', external_handle: 'lin@partner.example',
        display_label: '商务邮箱', is_primary: true, metadata_json: {}, created_at: '2026-01-01T00:00:00Z',
      },
    ],
  },
  {
    id: 'id-agent', org_id: 'org-1', space_id: 'sp-1', kind: 'agent',
    display_name: '研发助手', bio: '代码评审与发布核对', ai_profile_json: {},
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    channel_bindings: [],
  },
];

const BOTS: BotSummary[] = [
  {
    id: 'bot-sec', space_id: 'sp-1', handle: 'sec-auditor', display_name: '安全审计官',
    description: '代码安全与依赖巡检', harness_engine: 'claude', enabled: true,
  },
];

describe('ADR-0012 Web WeChat 3-Column Communication Hub', () => {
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
    teardownDom = dom.teardown;
    container = dom.container;
    root = createRoot(dom.container);
    mocks.listCommIdentities.mockResolvedValue(IDENTITIES);
    mocks.listBots.mockResolvedValue(BOTS);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root?.unmount(); });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
    container = null;
  });

  it('renders 48px WeChat Icon Rail, 52px search+[+] header, 64px rows, and removes all legacy stacked bars', async () => {
    const convs: ConversationSummary[] = [
      makeConv({ id: 'conv-ai', title: '研发助手', agent_name: '研发助手', pinned: true, worker_status: 'running' }),
      makeConv({ id: 'conv-group', title: '发布协作群', space_kind: 'group' }),
      makeConv({ id: 'conv-topic', title: '架构评审', space_kind: 'topic', topic_slug: 'arch-review' }),
      makeConv({ id: 'conv-folded', title: '系统账单通知', muted_folded: true }),
    ];
    const onOpenNeedsYou = vi.fn();
    const onToggleWorkflows = vi.fn();

    await act(async () => {
      root!.render(
        <SplitCard
          spaces={SPACES} conversations={convs} selectedConversationId="conv-ai"
          agentHubTop={
            <AgentHubSidebarTop
              hubMode="chat" selectedConversationId="conv-ai" supervisorConversationId={null}
              supervisorDot={null} supervisorCapsule={null} needsYouCount={2} activeWorkers={[]}
              onOpenSupervisor={vi.fn()} onOpenNeedsYou={onOpenNeedsYou} onOpenWorker={vi.fn()}
            />
          }
          agentHubFooter={
            <AgentHubSidebarFooter
              botsEnabled workflowsEnabled roleDrawerOpen={false} workflowsActive={false}
              onToggleRoleDrawer={vi.fn()} onToggleWorkflows={onToggleWorkflows}
            />
          }
          mainContent={<div>canvas</div>}
        />,
      );
    });

    // 48px Icon Rail: top 消息 / 联系人 / 话题 + bottom 待处理 (with amber dot) & 工作流
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-icon-rail') !== null)).toHaveLength(1);
    const tabs = findAllNodes(container, (n) => getAttr(n, 'role') === 'tab');
    expect(tabs.map((t) => getAttr(t, 'aria-label'))).toEqual(['消息', '联系人', '话题']);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-needs-you-dot') !== null)).toHaveLength(1);

    // 52px single-row header with Search + [+] menu actions
    expect(findAllNodes(container, (n) => getAttr(n, 'data-wechat-list-header') !== null)).toHaveLength(1);
    const plusMenuText = collectText(findAllNodes(container, (n) => getAttr(n, 'data-wechat-plus-menu') !== null)[0]);
    expect(plusMenuText).toContain('新建沟通');
    expect(plusMenuText).toContain('建群');
    expect(plusMenuText).toContain('建话题');
    expect(plusMenuText).toContain('加联系人');

    // Legacy stacked bars & time headers completely absent
    expect(findAllNodes(container, (n) => (getAttr(n, 'class') ?? '').includes('comm-subnav'))).toHaveLength(0);
    const fullText = collectText(container);
    for (const removed of ['总管（Super Agent）', '需要我处理', '专职岗位', '昨天', '近 7 天', '返回总管', '返回对话', '[AI]', '[外部]', '[微信]']) {
      expect(fullText).not.toContain(removed);
    }

    // Pinned zone, avatar shapes, and single 64px folded row
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-pinned-zone') !== null)).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'agent' && getAttr(n, 'data-thinking') === 'true')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'group')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'topic')).toHaveLength(1);
    expect(fullText).toContain('折叠的沟通');
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-conv-id') === 'conv-folded')).toHaveLength(0);

    // Expand folded row
    const foldToggle = findAllNodes(container, (n) => getAttr(n, 'data-comm-folded-toggle') !== null)[0];
    await act(async () => { (getReactProps(foldToggle).onClick as () => void)(); });
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-conv-id') === 'conv-folded')).toHaveLength(1);

    // Bottom rail actions invoke callbacks
    const needsYouBtn = findAllNodes(container, (n) => getAttr(n, 'data-comm-rail') === 'needs_you')[0];
    const workflowsBtn = findAllNodes(container, (n) => getAttr(n, 'data-comm-rail') === 'workflows')[0];
    await act(async () => { (getReactProps(needsYouBtn).onClick as () => void)(); });
    await act(async () => { (getReactProps(workflowsBtn).onClick as () => void)(); });
    expect(onOpenNeedsYou).toHaveBeenCalledTimes(1);
    expect(onToggleWorkflows).toHaveBeenCalledTimes(1);

    // Switch to 话题 tab
    const topicsTab = findAllNodes(container, (n) => getAttr(n, 'data-comm-subtab') === 'topics')[0];
    await act(async () => { (getReactProps(topicsTab).onClick as () => void)(); });
    const topicRows = findAllNodes(container, (n) => getAttr(n, 'data-comm-topic-id') !== null);
    expect(topicRows).toHaveLength(1);
    expect(collectText(topicRows[0])).toContain('架构评审');
  });

  it('allows freely unpinning AI conversations via updateConversation PATCH', async () => {
    const aiConv = makeConv({ id: 'conv-ai', title: '小微助手', agent_name: '小微助手', pinned: true });
    mocks.updateConversation.mockResolvedValueOnce({ ...aiConv, pinned: false });
    const onUpdated = vi.fn();

    await act(async () => {
      root!.render(
        <SplitCard spaces={SPACES} conversations={[aiConv]} onConversationUpdated={onUpdated} mainContent={<div>canvas</div>} />,
      );
    });

    const unpinBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('取消置顶'))[0];
    expect(unpinBtn).toBeDefined();
    await act(async () => {
      (getReactProps(unpinBtn).onClick as () => void)();
      await Promise.resolve();
    });

    expect(mocks.updateConversation).toHaveBeenCalledWith('conv-ai', { pinned: false });
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-ai', pinned: false }));
  });

  it('unifies Supervisor, specialist Bots, and human/external contacts into Contacts with centered holographic card', async () => {
    mocks.updateCommIdentity.mockResolvedValueOnce({ ...IDENTITIES[0], ai_profile_json: { tone: 'warm' } });
    const createdDm = makeConv({ id: 'conv-dm-lin', title: '林客户' });
    mocks.createConversation.mockResolvedValueOnce(createdDm);
    mocks.addConversationParticipant.mockResolvedValueOnce({
      conversation_id: 'conv-dm-lin', identity_id: 'id-human', org_id: 'org-1', space_id: 'sp-1',
      member_role: 'member', display_name: '林客户', identity_kind: 'external', joined_at: '2026-01-01T00:00:00Z',
    });
    const onSelect = vi.fn();

    await act(async () => {
      root!.render(
        <SplitCard spaces={SPACES} conversations={[]} onSelectConversation={onSelect} mainContent={<div>canvas</div>} />,
      );
    });

    const contactsTab = findAllNodes(container, (n) => getAttr(n, 'data-comm-subtab') === 'contacts')[0];
    await act(async () => {
      (getReactProps(contactsTab).onClick as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.listCommIdentities).toHaveBeenCalledWith('sp-1', { q: null }, expect.any(AbortSignal));
    expect(mocks.listBots).toHaveBeenCalledWith('sp-1', expect.any(AbortSignal));

    // Supervisor + Specialist Bot + External Human + AI Identity all coexist as equals
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-contact-kind') === 'supervisor')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-contact-kind') === 'bot')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-channel') === 'email')).toHaveLength(1);
    expect(collectText(container)).toContain('总管');
    expect(collectText(container)).toContain('安全审计官');

    // Click specialist bot -> centered holographic profile card shows engine & 发消息
    const botBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('安全审计官'))[0];
    await act(async () => { (getReactProps(botBtn).onClick as () => void)(); });
    const botCard = findAllNodes(container, (n) => getAttr(n, 'data-comm-contact-card') === 'bot:bot-sec')[0];
    expect(botCard).toBeDefined();
    expect(collectText(botCard)).toContain('@sec-auditor');
    expect(collectText(botCard)).toContain('发消息');

    // Click external human contact -> centered card with bindings, AI config save & quick DM
    const humanBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('林客户'))[0];
    await act(async () => { (getReactProps(humanBtn).onClick as () => void)(); });
    const card = findAllNodes(container, (n) => getAttr(n, 'data-comm-contact-card') === 'id-human')[0];
    expect(card).toBeDefined();
    const cardText = collectText(card);
    expect(cardText).toContain('lin@partner.example');
    for (const forbidden of ['[AI]', '[外部]', '[微信]', '返回总管', '返回对话']) {
      expect(cardText).not.toContain(forbidden);
    }

    const profileTextarea = findAllNodes(card, (n) => n.tagName === 'TEXTAREA')[0];
    await act(async () => {
      (getReactProps(profileTextarea).onChange as (e: { target: { value: string } }) => void)({ target: { value: '{"tone":"warm"}' } });
    });
    const saveBtn = findAllNodes(card, (n) => getAttr(n, 'data-comm-save-profile') !== null)[0];
    await act(async () => {
      (getReactProps(saveBtn).onClick as () => void)();
      await Promise.resolve();
    });
    expect(mocks.updateCommIdentity).toHaveBeenCalledWith('sp-1', 'id-human', { ai_profile_json: { tone: 'warm' } });

    const dmBtn = findAllNodes(card, (n) => getAttr(n, 'data-comm-send-dm') !== null)[0];
    await act(async () => {
      (getReactProps(dmBtn).onClick as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.createConversation).toHaveBeenCalledWith(expect.objectContaining({ space_id: 'sp-1', title: '林客户' }));
    expect(mocks.addConversationParticipant).toHaveBeenCalledWith('conv-dm-lin', expect.objectContaining({ identity_id: 'id-human' }));
    expect(onSelect).toHaveBeenCalledWith('conv-dm-lin');
  });

  it('manages #topic participants cleanly via /conversations/{id}/participants', async () => {
    const topicConv = makeConv({ id: 'conv-topic-1', title: '发布协调', space_kind: 'topic', topic_slug: 'release' });
    mocks.listConversationParticipants.mockResolvedValueOnce([]);
    mocks.addConversationParticipant.mockResolvedValueOnce({
      conversation_id: 'conv-topic-1', identity_id: 'id-agent', org_id: 'org-1', space_id: 'sp-1',
      member_role: 'agent', display_name: '研发助手', identity_kind: 'agent', joined_at: '2026-01-01T00:00:00Z',
    });

    await act(async () => {
      root!.render(<SplitCard spaces={SPACES} conversations={[topicConv]} mainContent={<div>canvas</div>} />);
    });

    const topicsTab = findAllNodes(container, (n) => getAttr(n, 'data-comm-subtab') === 'topics')[0];
    await act(async () => { (getReactProps(topicsTab).onClick as () => void)(); });
    const membersBtn = findAllNodes(container, (n) => getAttr(n, 'aria-label') === '发布协调 成员管理')[0];
    await act(async () => {
      (getReactProps(membersBtn).onClick as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.listConversationParticipants).toHaveBeenCalledWith('conv-topic-1');
    const agentOption = findAllNodes(container, (n) => getAttr(n, 'data-select-option') === 'id-agent')[0];
    await act(async () => { (getReactProps(agentOption).onClick as () => void)(); });
    const addBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('添加'))[0];
    await act(async () => {
      (getReactProps(addBtn).onClick as () => void)();
      await Promise.resolve();
    });

    expect(mocks.addConversationParticipant).toHaveBeenCalledWith('conv-topic-1', { identity_id: 'id-agent', member_role: 'agent' });
  });

  it('enforces WeChat 3-column geometry and visual-language.md guardrails in comm-hub.css', () => {
    const css = readFileSync(new URL('./comm-hub.css', import.meta.url), 'utf8');
    expect(css).not.toMatch(/gradient\s*\(/i);
    expect(css).not.toContain('.comm-subnav');
    expect(css).toContain('width: 48px');
    expect(css).toContain('height: 52px');
    expect(css).toContain('height: 64px');
    expect(css).toContain('width: 40px; height: 40px');
    expect(css).toContain('border: 1px dashed var(--outline)');
    expect(css).toContain('background-color: transparent');
    expect(css).toContain('border-radius: 50%');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });
});
