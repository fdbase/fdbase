import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../primitives', () => {
  const Pass = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  );
  return {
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

import { SplitCard } from './SplitCard';

type DomRec = Record<string, unknown>;

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const rec = node as DomRec;
  if (rec.nodeType === 3) return String(rec.nodeValue ?? '');
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  if (children.length === 0 && typeof rec.textContent === 'string') {
    return rec.textContent;
  }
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
  const attrs = node.attributes as Map<string, string> | undefined;
  return attrs?.get(name) ?? null;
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

describe('ADR-0012 Web Communication Hub (SplitCard three sub-views & implicit visuals)', () => {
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

  it('switches between 消息, 话题, and 联系人 sub-tabs and filters #topic channels cleanly', async () => {
    const convs: ConversationSummary[] = [
      makeConv({ id: 'conv-ai', title: '研发助手', agent_name: '研发助手', pinned: true, worker_status: 'running' }),
      makeConv({ id: 'conv-group', title: '发布协作群', space_kind: 'group' }),
      makeConv({ id: 'conv-topic', title: '架构评审', space_kind: 'topic', topic_slug: 'arch-review' }),
      makeConv({ id: 'conv-folded', title: '系统账单通知', muted_folded: true }),
    ];

    await act(async () => {
      root!.render(
        <SplitCard spaces={SPACES} conversations={convs} selectedConversationId="conv-ai" mainContent={<div>canvas</div>} />,
      );
    });

    const tabs = findAllNodes(container, (n) => getAttr(n, 'role') === 'tab');
    expect(tabs.map(collectText)).toEqual(['消息', '话题', '联系人']);

    // Messages view: pinned AI (circular breathing), group (3x3), topic (#), folded hidden until toggled
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'agent' && getAttr(n, 'data-thinking') === 'true')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'group')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'topic')).toHaveLength(1);
    expect(collectText(container)).not.toContain('系统账单通知');

    // Expand folded low-frequency section
    const foldToggle = findAllNodes(container, (n) => getAttr(n, 'data-comm-folded-toggle') !== null)[0];
    expect(foldToggle).toBeDefined();
    await act(async () => { (getReactProps(foldToggle).onClick as () => void)(); });
    expect(collectText(container)).toContain('系统账单通知');

    // Zero raw text tags assertion across messages
    const msgText = collectText(container);
    for (const forbidden of ['[AI]', '[外部]', '[微信]', '[飞书]', '[邮件]']) {
      expect(msgText).not.toContain(forbidden);
    }

    // Switch to 话题 tab: only space_kind === 'topic' appears
    const topicsTab = findAllNodes(container, (n) => getAttr(n, 'data-comm-subtab') === 'topics')[0];
    await act(async () => { (getReactProps(topicsTab).onClick as () => void)(); });
    const topicRows = findAllNodes(container, (n) => getAttr(n, 'data-comm-topic-id') !== null);
    expect(topicRows).toHaveLength(1);
    expect(collectText(topicRows[0])).toContain('架构评审');
  });

  it('allows freely unpinning AI conversations and folding conversations via updateConversation PATCH', async () => {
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

  it('renders Contacts holographic card with channel bindings, ai_profile_json save, and quick message with zero text tags', async () => {
    mocks.updateCommIdentity.mockResolvedValueOnce({
      ...IDENTITIES[0],
      ai_profile_json: { tone: 'warm' },
    });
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

    // Switch to 联系人 tab
    const contactsTab = findAllNodes(container, (n) => getAttr(n, 'data-comm-subtab') === 'contacts')[0];
    await act(async () => {
      (getReactProps(contactsTab).onClick as () => void)();
      await Promise.resolve();
    });

    expect(mocks.listCommIdentities).toHaveBeenCalledWith('sp-1', { q: null }, expect.any(AbortSignal));
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-channel') === 'email')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'human')).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-avatar-kind') === 'agent')).toHaveLength(1);

    // Click contact to open holographic card
    const humanRowBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('林客户'))[0];
    await act(async () => { (getReactProps(humanRowBtn).onClick as () => void)(); });

    const card = findAllNodes(container, (n) => getAttr(n, 'data-comm-contact-card') === 'id-human')[0];
    expect(card).toBeDefined();
    const cardText = collectText(card);
    expect(cardText).toContain('lin@partner.example');
    for (const forbidden of ['[AI]', '[外部]', '[微信]']) {
      expect(cardText).not.toContain(forbidden);
    }

    // Save ai_profile_json
    const profileTextarea = findAllNodes(card, (n) => n.tagName === 'TEXTAREA')[0];
    await act(async () => {
      (getReactProps(profileTextarea).onChange as (e: { target: { value: string } }) => void)({
        target: { value: '{"tone":"warm"}' },
      });
    });
    const saveBtn = findAllNodes(card, (n) => getAttr(n, 'data-comm-save-profile') !== null)[0];
    await act(async () => {
      (getReactProps(saveBtn).onClick as () => void)();
      await Promise.resolve();
    });
    expect(mocks.updateCommIdentity).toHaveBeenCalledWith('sp-1', 'id-human', { ai_profile_json: { tone: 'warm' } });

    // One-click send message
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

  it('creates a #topic channel and manages its participants via /conversations/{id}/participants', async () => {
    const topicConv = makeConv({ id: 'conv-topic-1', title: '发布协调', space_kind: 'topic', topic_slug: 'release' });
    mocks.listConversationParticipants.mockResolvedValueOnce([]);
    mocks.addConversationParticipant.mockResolvedValueOnce({
      conversation_id: 'conv-topic-1', identity_id: 'id-agent', org_id: 'org-1', space_id: 'sp-1',
      member_role: 'agent', display_name: '研发助手', identity_kind: 'agent', joined_at: '2026-01-01T00:00:00Z',
    });

    await act(async () => {
      root!.render(
        <SplitCard spaces={SPACES} conversations={[topicConv]} mainContent={<div>canvas</div>} />,
      );
    });

    const topicsTab = findAllNodes(container, (n) => getAttr(n, 'data-comm-subtab') === 'topics')[0];
    await act(async () => { (getReactProps(topicsTab).onClick as () => void)(); });

    const membersBtn = findAllNodes(container, (n) => getAttr(n, 'aria-label') === '发布协调 成员管理')[0];
    expect(membersBtn).toBeDefined();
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

    expect(mocks.addConversationParticipant).toHaveBeenCalledWith('conv-topic-1', {
      identity_id: 'id-agent',
      member_role: 'agent',
    });
    expect(collectText(container)).toContain('研发助手');
  });

  it('enforces visual-language.md in comm-hub.css (zero gradients, dashed outline with transparent fill for internal_only)', () => {
    const css = readFileSync(new URL('./comm-hub.css', import.meta.url), 'utf8');
    expect(css).not.toMatch(/gradient\s*\(/i);
    expect(css).toContain('border: 1px dashed var(--outline)');
    expect(css).toContain('background-color: transparent');
    expect(css).toContain('border-radius: 50%');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });
});
