import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  MemoryCitationItem,
  MemoryDreamProposalView,
  MemoryDreamRunView,
} from '../../hooks/useMemoryHub';
import type { ToolTraceStep } from '../../views/chat/ThinkingRow';
import { MemoryBookkeepingFold } from './MemoryBookkeepingFold';
import {
  MemoryBookkeepingSlot,
  MemoryCitationsSlot,
  MemoryDreamStreamSlot,
} from './MemoryChatSlotBridge';
import { MemoryInlineCitations } from './MemoryInlineCitations';
import { MemoryInlineDreamApprovalCard } from './MemoryInlineDreamApprovalCard';
import { MemoryInlineSavePopover } from './MemoryInlineSavePopover';
import {
  buildDreamBatchDecisionPayload,
  buildSuggestedMemoryDraft,
  extractMemoryCitations,
  humanizeDreamTriggerReason,
  isBookkeepingMemoryTool,
  isImeComposingKeyEvent,
  partitionToolSteps,
  rankInlineMemoryCitations,
  shouldSubmitMemorySaveKeyEvent,
  stripMarkdownForMemoryDraft,
  type MemoryBookkeepingStep,
} from './memoryInlineHelpers';

describe('MemoryInlineCitations', () => {
  it('折叠态渲染计数胶囊，展开态呈现 entry_id、摘要、tier、topic_path、fdb:// 与纠偏入口', () => {
    const citations: MemoryCitationItem[] = [
      {
        entry_id: 'mem-001',
        summary_line: '旧版本重复命中',
        tier: 'hot_index',
        topic_path: 'decisions/pg17',
        source_uri: 'fdb://space-a/kb/doc-1',
        score: 0.4,
      },
      {
        entry_id: 'mem-001',
        summary_line: '统一采用 PG17 作为唯一真源数据库',
        tier: 'hot_index',
        topic_path: 'decisions/pg17',
        source_uri: 'fdb://space-a/kb/doc-1',
        score: 0.96,
      },
      {
        entry_id: 'mem-002',
        summary_line: '客户审批流程需要二级复核',
        tier: 'cold_note',
        topic_path: 'procedures/approval',
        source_uri: 'fdb://space-a/meetings/m-9',
        score: 0.72,
        stale: true,
        stale_reason: '关联会议纪要已修订',
      },
    ];

    const ranked = rankInlineMemoryCitations(citations);
    expect(ranked).toHaveLength(2);
    expect(ranked[0].entry_id).toBe('mem-001');
    expect(ranked[0].summary_line).toBe('统一采用 PG17 作为唯一真源数据库');

    const collapsedHtml = renderToStaticMarkup(
      <MemoryInlineCitations citations={citations} defaultExpanded={false} />,
    );
    expect(collapsedHtml).toContain('参考 2 条记忆');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).toContain('mem-citation-stale-dot');
    expect(collapsedHtml).not.toContain('memory-inline-citations-panel');

    const expandedHtml = renderToStaticMarkup(
      <MemoryInlineCitations
        citations={citations}
        defaultExpanded={true}
        onNavigateFdbUri={() => {}}
        onCorrectMemory={() => {}}
      />,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('mem-001');
    expect(expandedHtml).toContain('mem-002');
    expect(expandedHtml).toContain('decisions/pg17');
    expect(expandedHtml).toContain('procedures/approval');
    expect(expandedHtml).toContain('热层');
    expect(expandedHtml).toContain('冷层');
    expect(expandedHtml).toContain('fdb://space-a/kb/doc-1');
    expect(expandedHtml).toContain('源已变更');
    expect(expandedHtml).toContain('纠偏');
  });
});

describe('MemoryInlineSavePopover', () => {
  it('一键沉淀自动预填内容、建议 tier/topic_path、fdb:// 来源与中文 IME isComposing 防护', () => {
    const draft = buildSuggestedMemoryDraft({
      spaceId: 'space-eng',
      conversationId: 'conv-42',
      messageId: 'msg-99',
      content: '  我们决定所有前端弹窗统一走 Base UI 原语，禁用原生 alert。  ',
    });
    expect(draft.content).toBe(
      '我们决定所有前端弹窗统一走 Base UI 原语，禁用原生 alert。',
    );
    expect(draft.kind).toBe('decision');
    expect(draft.tier).toBe('hot_index');
    expect(draft.topicPath).toBe('decisions/chat');
    expect(draft.sourceUri).toBe(
      'fdb://space-eng/conversations/conv-42/messages/msg-99',
    );

    // Chinese / CJK IME guard assertions
    expect(
      isImeComposingKeyEvent({
        key: 'Enter',
        metaKey: true,
        nativeEvent: { isComposing: true },
      }),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent({
        key: 'Enter',
        ctrlKey: true,
        keyCode: 229,
      }),
    ).toBe(true);
    expect(
      shouldSubmitMemorySaveKeyEvent({
        key: 'Enter',
        metaKey: true,
        nativeEvent: { isComposing: true },
      }),
    ).toBe(false);
    expect(
      shouldSubmitMemorySaveKeyEvent({
        key: 'Enter',
        ctrlKey: true,
        keyCode: 229,
      }),
    ).toBe(false);
    expect(
      shouldSubmitMemorySaveKeyEvent({
        key: 'Enter',
        metaKey: true,
        nativeEvent: { isComposing: false },
        keyCode: 13,
      }),
    ).toBe(true);

    const triggerHtml = renderToStaticMarkup(
      <MemoryInlineSavePopover
        spaceId="space-eng"
        conversationId="conv-42"
        messageId="msg-99"
        initialContent="我们决定统一使用 Tone Tokens"
        onSave={async () => true}
      />,
    );
    expect(triggerHtml).toContain('沉淀为记忆');
  });

  it('自动清洗预填草稿中的 Markdown 符号并以视口居中模态对话框渲染', () => {
    expect(
      stripMarkdownForMemoryDraft(
        '**核心决定**：采用 `PG17` 并参考 [架构文档](fdb://space-eng/kb/arch)，保留 `snake_case_id`',
      ),
    ).toBe('核心决定：采用 PG17 并参考 架构文档，保留 snake_case_id');

    const draft = buildSuggestedMemoryDraft({
      spaceId: 'space-eng',
      conversationId: 'conv-42',
      messageId: 'msg-100',
      content: '## 架构决定\n**统一采用** `PG17` 并参考 [设计说明](fdb://space-eng/kb/spec)',
    });
    expect(draft.content).toBe('架构决定\n统一采用 PG17 并参考 设计说明');

    const openModalHtml = renderToStaticMarkup(
      <MemoryInlineSavePopover
        spaceId="space-eng"
        conversationId="conv-42"
        messageId="msg-100"
        initialContent="**重要决策**：参考 [设计说明](fdb://space-eng/kb/spec) 使用 `PG17`"
        defaultOpen={true}
        onSave={async () => true}
      />,
    );
    expect(openModalHtml).toContain('memory-inline-save-backdrop');
    expect(openModalHtml).toContain('role="dialog"');
    expect(openModalHtml).toContain('aria-modal="true"');
    expect(openModalHtml).toContain('重要决策：参考 设计说明 使用 PG17');
    expect(openModalHtml).not.toContain('**重要决策**');
  });
});

describe('MemoryInlineDreamApprovalCard', () => {
  it('展示逐字原话证据 verbatim_quote 并支持全选/部分勾选审批与全部拒收', () => {
    const proposals: MemoryDreamProposalView[] = [
      {
        id: 'prop-1',
        run_id: 'run-7',
        action: 'add',
        content: '每周五下午 4 点冻结发布窗口',
        tier: 'hot_index',
        topic_path: 'procedures/release',
        verbatim_quote: '以后每周五下午 4 点后不再合入发布分支',
        status: 'pending',
      },
      {
        id: 'prop-2',
        run_id: 'run-7',
        action: 'move_cold',
        target_entry_id: 'mem-old-9',
        content: '旧版网关压测数据迁入冷层归档',
        tier: 'cold_note',
        topic_path: 'reference/perf',
        verbatim_quote: '这份压测报告先归档到冷层，平时不用占热层额度',
        status: 'pending',
      },
      {
        id: 'prop-3',
        run_id: 'run-7',
        action: 'retire',
        target_entry_id: 'mem-legacy-3',
        content: '废弃旧 SQLite 方案说明',
        tier: 'cold_note',
        topic_path: 'decisions/storage',
        verbatim_quote: '旧的 SQLite 方案已经彻底废除了，直接归档吧',
        status: 'pending',
      },
    ];

    const run: MemoryDreamRunView = {
      id: 'run-7',
      space_id: 'space-team',
      trigger_reason: 'idle_window',
      status: 'pending_approval',
      created_at: '2027-01-01T02:00:00Z',
      applied_count: 0,
      proposed_count: 3,
      proposals,
    };

    const partialPayload = buildDreamBatchDecisionPayload(
      proposals,
      new Set(['prop-1', 'prop-3']),
      'apply_selected',
    );
    expect(partialPayload).toEqual({
      approved_proposal_ids: ['prop-1', 'prop-3'],
      rejected_proposal_ids: ['prop-2'],
    });

    const rejectAllPayload = buildDreamBatchDecisionPayload(
      proposals,
      new Set(['prop-1', 'prop-2', 'prop-3']),
      'reject_all',
    );
    expect(rejectAllPayload).toEqual({
      approved_proposal_ids: [],
      rejected_proposal_ids: ['prop-1', 'prop-2', 'prop-3'],
    });

    expect(humanizeDreamTriggerReason('showcase_team_hitl_dream')).toBe(
      '团队批量整理',
    );
    expect(humanizeDreamTriggerReason('team_batch')).toBe('团队批量整理');
    expect(humanizeDreamTriggerReason('showcase_personal_dream')).toBe(
      '个人静默整理',
    );
    expect(humanizeDreamTriggerReason('personal')).toBe('个人静默整理');
    expect(humanizeDreamTriggerReason('idle_window')).toBe('空闲窗口整理');

    const teamUuidRun: MemoryDreamRunView = {
      ...run,
      space_id: '8ab5ce4a-1234-4567-89ab-cdef01234567',
      trigger_reason: 'showcase_team_hitl_dream',
    };
    const cardHtml = renderToStaticMarkup(
      <MemoryInlineDreamApprovalCard
        run={teamUuidRun}
        onDecide={async () => true}
      />,
    );
    expect(cardHtml).toContain('memory-dream-approval-card');
    expect(cardHtml).toContain('以后每周五下午 4 点后不再合入发布分支');
    expect(cardHtml).toContain('role="checkbox"');
    expect(cardHtml).toContain('合入已选 (3/3)');
    expect(cardHtml).toContain('全部拒收');
    expect(cardHtml).toContain('团队批量整理');
    expect(cardHtml).not.toContain('showcase_team_hitl_dream');
    expect(cardHtml).not.toContain('8ab5ce4a-1234-4567-89ab-cdef01234567');
    expect(cardHtml).toContain('mem-dream-toggle-all-btn');

    const settledHtml = renderToStaticMarkup(
      <MemoryInlineDreamApprovalCard
        run={{ ...run, status: 'completed', applied_count: 2 }}
        onDecide={async () => true}
      />,
    );
    expect(settledHtml).toContain('memory-dream-approval-settled');
    expect(settledHtml).toContain('已合入 2 条，拒收 1 条');
  });
});

describe('MemoryBookkeepingFold & MemoryChatSlotBridge', () => {
  it('默认静默折叠为单行微提示，点击后展开记账明细', () => {
    expect(isBookkeepingMemoryTool('memory_bookkeeping')).toBe(true);
    expect(isBookkeepingMemoryTool('memory_warm_patch')).toBe(true);
    expect(isBookkeepingMemoryTool('memory_recall')).toBe(false);

    const steps: MemoryBookkeepingStep[] = [
      {
        id: 'bk-1',
        tool_name: 'memory_access_log',
        summary: '异步刷新 3 条命中记忆访问计数（不递增 memory_rev）',
        status: 'completed',
      },
      {
        id: 'bk-2',
        tool_name: 'memory_warm_patch',
        summary: '同步会话级增量热层补丁',
        status: 'completed',
      },
    ];

    const foldedHtml = renderToStaticMarkup(
      <MemoryBookkeepingFold steps={steps} defaultExpanded={false} />,
    );
    expect(foldedHtml).toContain('已静默记录 2 项记忆维护');
    expect(foldedHtml).toContain('aria-expanded="false"');
    expect(foldedHtml).not.toContain('memory-bookkeeping-list');

    const expandedHtml = renderToStaticMarkup(
      <MemoryBookkeepingFold steps={steps} defaultExpanded={true} />,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('memory-bookkeeping-list');
    expect(expandedHtml).toContain('memory_access_log');
    expect(expandedHtml).toContain('memory_warm_patch');
  });

  it('MemoryChatSlotBridge 正确拆分 bookkeeping 工具、提取消息记忆溯源并渲染待审批 Dream 卡', () => {
    const rawSteps: ToolTraceStep[] = [
      {
        id: 't-1',
        tool_name: 'kb_search',
        status: 'completed',
        summary: '检索知识库',
      },
      {
        id: 't-2',
        tool_name: 'memory_access_log',
        status: 'completed',
        summary: '记录命中计数',
      },
    ];
    const { visibleSteps, bookkeepingSteps } = partitionToolSteps(rawSteps);
    expect(visibleSteps).toHaveLength(1);
    expect(visibleSteps[0].tool_name).toBe('kb_search');
    expect(bookkeepingSteps).toHaveLength(1);
    expect(bookkeepingSteps[0].tool_name).toBe('memory_access_log');

    const extracted = extractMemoryCitations({
      memory_citations: [
        {
          entry_id: 'mem-10',
          summary_line: '默认使用简体中文回复',
          tier: 'hot_index',
          topic_path: 'preferences/language',
          source_uri: 'fdb://space-1/kb/doc/doc-1',
          score: 0.91,
        },
      ],
    });
    expect(extracted).toHaveLength(1);
    expect(extracted[0].entry_id).toBe('mem-10');

    const citationsSlotHtml = renderToStaticMarkup(
      <MemoryCitationsSlot
        metadata={{ memory_citations: extracted }}
      />,
    );
    expect(citationsSlotHtml).toContain('参考 1 条记忆');

    const bookkeepingSlotHtml = renderToStaticMarkup(
      <MemoryBookkeepingSlot steps={bookkeepingSteps} />,
    );
    expect(bookkeepingSlotHtml).toContain('已静默记录 1 项记忆维护');

    const pendingRun: MemoryDreamRunView = {
      id: 'run-slot4',
      space_id: 'space-1',
      trigger_reason: 'scheduled_idle',
      status: 'pending_approval',
      created_at: '2027-01-01T03:00:00Z',
      applied_count: 0,
      proposed_count: 1,
      proposals: [
        {
          id: 'p-1',
          run_id: 'run-slot4',
          action: 'add',
          content: '测试前先跑 typecheck',
          tier: 'hot_index',
          verbatim_quote: '每次提交前记得先跑 typecheck',
          status: 'pending',
        },
      ],
    };
    const dreamSlotHtml = renderToStaticMarkup(
      <MemoryDreamStreamSlot
        spaceId="space-1"
        runs={[pendingRun]}
        onDecideRun={async () => true}
      />,
    );
    expect(dreamSlotHtml).toContain('memory-dream-approval-card');
    expect(dreamSlotHtml).toContain('每次提交前记得先跑 typecheck');
  });
});
