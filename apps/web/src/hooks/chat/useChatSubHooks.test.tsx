import { act, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApprovalSummary,
  ConversationSummary,
  DocumentSummary,
  SkillSummary,
} from '../../api/types';
import { installMiniDom } from '../../test/miniDom';

const mockApi = vi.hoisted(() => ({
  decideApproval: vi.fn(),
  markRecentModel: vi.fn(),
}));

vi.mock('../../api/endpoints', () => ({
  decideApproval: mockApi.decideApproval,
}));

vi.mock('../../api/client', () => ({
  humanizeApiError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
}));

vi.mock('../useGatewayModels', () => ({
  useGatewayModels: () => ({
    models: [
      {
        id: 'claude-sonnet-4',
        provider_id: 'prov-1',
        provider_name: 'Anthropic',
        display_name: 'Claude Sonnet 4',
        context_window: 200000,
        capabilities: { thinking: true, vision: true, tools: true },
        supported_effort_levels: ['low', 'medium', 'high'],
      },
    ],
    recentKeys: ['prov-1::claude-sonnet-4'],
    markRecentModel: mockApi.markRecentModel,
  }),
}));

import { useChatApprovals } from './useChatApprovals';
import { useChatModels } from './useChatModels';
import { useChatPopovers } from './useChatPopovers';
import type { MentionResourceItem } from '../../views/chat/types';

function makeConv(id = 'conv-1'): ConversationSummary {
  return {
    id,
    org_id: 'org-1',
    space_id: 'space-1',
    title: 'Test Conv',
    agent_name: 'Agent',
    agent_color: 'neutral',
    provider_id: 'prov-1',
    model_override: 'claude-sonnet-4',
    last_message_preview: '',
    pending_approval_count: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

describe('useChatCanvas Slice 1 extracted sub-hooks', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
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
  });

  it('useChatModels syncs conversation defaults, derives contextWindow, and marks recent on change', async () => {
    let latest: ReturnType<typeof useChatModels> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      latest = useChatModels(conv, { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConv()} />);
    });

    expect(latest!.selectedProviderId).toBe('prov-1');
    expect(latest!.selectedModel).toBe('claude-sonnet-4');
    expect(latest!.usedTokens).toBe(150);
    expect(latest!.contextWindow).toBe(200000);
    expect(latest!.modelOptions).toHaveLength(1);

    await act(async () => {
      latest!.handleModelSelectChange('prov-1::claude-sonnet-4');
    });
    expect(mockApi.markRecentModel).toHaveBeenCalledWith('prov-1::claude-sonnet-4');
  });

  it('useChatApprovals filters unattached pending approvals and clears pending status on inline decide', async () => {
    const approval: ApprovalSummary = {
      id: 'appr-1',
      org_id: 'org-1',
      space_id: 'space-1',
      conversation_id: 'conv-1',
      action_kind: 'tables.delete',
      title: 'Delete row',
      summary: 'Delete row',
      payload_json: {},
      risk_level: 'high',
      status: 'pending',
      created_at: '2026-01-01T00:00:00Z',
    };
    mockApi.decideApproval.mockResolvedValueOnce({ ...approval, status: 'approved' });
    const loadHistory = vi.fn(async () => {});
    const refreshApprovals = vi.fn(async () => {});
    const refreshConversations = vi.fn(async () => {});
    const clearPending = vi.fn();

    let latest: ReturnType<typeof useChatApprovals> | null = null;
    function Harness() {
      const convIdRef = useRef<string | null>('conv-1');
      const loadRef = useRef(loadHistory);
      latest = useChatApprovals({
        conversation: makeConv('conv-1'),
        conversationIdRef: convIdRef,
        messages: [],
        approvals: [approval],
        loadHistoryRef: loadRef,
        refreshApprovals,
        refreshConversations,
        clearConversationPendingApproval: clearPending,
      });
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });
    expect(latest!.unattachedApprovals).toHaveLength(1);

    await act(async () => {
      await latest!.handleDecideInline('appr-1', 'approve');
    });
    expect(mockApi.decideApproval).toHaveBeenCalledWith('appr-1', { decision: 'approve' });
    expect(clearPending).toHaveBeenCalledWith('conv-1');
    expect(loadHistory).toHaveBeenCalledWith('conv-1', undefined, true);
    expect(refreshApprovals).toHaveBeenCalledTimes(1);
    expect(refreshConversations).toHaveBeenCalledTimes(1);
  });

  it('useChatPopovers guards Enter during CJK IME composition and opens/navigates slash commands', async () => {
    const onSubmit = vi.fn();
    const onLocalSlash = vi.fn();
    const docs: DocumentSummary[] = [];
    const skills: SkillSummary[] = [];

    let latest: ReturnType<typeof useChatPopovers> | null = null;
    let currentDraft = '';
    function Harness() {
      const [draft, setDraft] = useState('');
      const [citedDocs, setCitedDocs] = useState<DocumentSummary[]>([]);
      const [citedResources, setCitedResources] = useState<MentionResourceItem[]>([]);
      const [, setActiveSkill] = useState<SkillSummary | null>(null);
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const localRef = useRef<((a: 'new' | 'compact' | 'clear' | 'search') => void) | undefined>(
        onLocalSlash,
      );
      const submitRef = useRef(onSubmit);
      currentDraft = draft;
      latest = useChatPopovers({
        draft,
        setDraft,
        textareaRef,
        spaceDocs: docs,
        spaceTables: [],
        spaceSkills: skills,
        availableTools: [],
        citedDocs,
        setCitedDocs,
        citedResources,
        setCitedResources,
        setActiveSkill,
        onLocalSlashCommandRef: localRef,
        onSubmitRef: submitRef,
      });
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    // IME composing Enter MUST NOT submit.
    await act(async () => {
      latest!.handleComposerKeyDown({
        key: 'Enter',
        shiftKey: false,
        altKey: false,
        keyCode: 229,
        nativeEvent: { isComposing: true },
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent<HTMLTextAreaElement>);
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Typing "/new" opens slash popover and Enter invokes onLocalSlash('new').
    await act(async () => {
      latest!.handleComposerChange({
        target: { value: '/new', selectionStart: 4 },
      } as unknown as ChangeEvent<HTMLTextAreaElement>);
    });
    expect(latest!.slashOpen).toBe(true);
    expect(latest!.filteredSlashOptions[0]?.localAction).toBe('new');

    await act(async () => {
      latest!.handleComposerKeyDown({
        key: 'Enter',
        shiftKey: false,
        altKey: false,
        keyCode: 13,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent<HTMLTextAreaElement>);
    });
    expect(onLocalSlash).toHaveBeenCalledWith('new');
    expect(currentDraft).toBe('');
  });
});
