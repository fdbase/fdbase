import { renderToStaticMarkup } from 'react-dom/server';
import type {
  MemoryCitationItem,
  MemoryDreamProposalView,
  MemoryDreamRunView,
} from '../../hooks/useMemoryHub';
import {
  MemoryInlineCitations,
  rankInlineMemoryCitations,
} from './MemoryInlineCitations';
import {
  MemoryInlineSavePopover,
  buildSuggestedMemoryDraft,
  isImeComposingKeyEvent,
  shouldSubmitMemorySaveKeyEvent,
} from './MemoryInlineSavePopover';
import {
  MemoryInlineDreamApprovalCard,
  buildDreamBatchDecisionPayload,
} from './MemoryInlineDreamApprovalCard';
import {
  MemoryBookkeepingFold,
  isBookkeepingMemoryTool,
  type MemoryBookkeepingStep,
} from './MemoryBookkeepingFold';

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
    );
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(`Assertion failed: ${message} (expected ${b}, got ${a})`);
  }
}

export interface MemoryInlineTestCase {
  name: string;
  run: () => void;
}

export const memoryInlineTestCases: ReadonlyArray<MemoryInlineTestCase> = [
  {
    name: 'MemoryInlineCitations: 折叠态渲染计数胶囊，展开态呈现 entry_id、摘要、tier、topic_path、fdb:// 与纠偏入口',
    run: () => {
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
      assertEqual(ranked.length, 2, 'duplicates by entry_id must be removed');
      assertEqual(ranked[0].entry_id, 'mem-001', 'highest score must rank first');
      assertEqual(
        ranked[0].summary_line,
        '统一采用 PG17 作为唯一真源数据库',
        'highest-scoring duplicate summary must win',
      );

      const collapsedHtml = renderToStaticMarkup(
        <MemoryInlineCitations citations={citations} defaultExpanded={false} />,
      );
      assert(
        collapsedHtml.includes('参考 2 条记忆'),
        'collapsed pill must show deduplicated count',
      );
      assert(
        collapsedHtml.includes('aria-expanded="false"'),
        'collapsed pill must have aria-expanded=false',
      );
      assert(
        collapsedHtml.includes('mem-citation-stale-dot'),
        'collapsed pill must show amber stale dot when any citation is stale',
      );
      assert(
        !collapsedHtml.includes('memory-inline-citations-panel'),
        'panel must stay hidden while collapsed',
      );

      const expandedHtml = renderToStaticMarkup(
        <MemoryInlineCitations
          citations={citations}
          defaultExpanded={true}
          onNavigateFdbUri={() => {}}
          onCorrectMemory={() => {}}
        />,
      );
      assert(
        expandedHtml.includes('aria-expanded="true"'),
        'expanded pill must have aria-expanded=true',
      );
      assert(
        expandedHtml.includes('mem-001') && expandedHtml.includes('mem-002'),
        'expanded panel must render entry_id values',
      );
      assert(
        expandedHtml.includes('decisions/pg17') &&
          expandedHtml.includes('procedures/approval'),
        'expanded panel must render topic_path',
      );
      assert(
        expandedHtml.includes('热层') && expandedHtml.includes('冷层'),
        'expanded panel must render tier badges',
      );
      assert(
        expandedHtml.includes('fdb://space-a/kb/doc-1'),
        'expanded panel must render fdb:// provenance link',
      );
      assert(
        expandedHtml.includes('源已变更'),
        'expanded panel must show stale badge',
      );
      assert(
        expandedHtml.includes('纠偏'),
        'expanded panel must render quick correction action',
      );
    },
  },
  {
    name: 'MemoryInlineSavePopover: 一键沉淀自动预填内容、建议 tier/topic_path、fdb:// 来源与中文 IME isComposing 防护',
    run: () => {
      const draft = buildSuggestedMemoryDraft({
        spaceId: 'space-eng',
        conversationId: 'conv-42',
        messageId: 'msg-99',
        content: '  我们决定所有前端弹窗统一走 Base UI 原语，禁用原生 alert。  ',
      });
      assertEqual(
        draft.content,
        '我们决定所有前端弹窗统一走 Base UI 原语，禁用原生 alert。',
        'content should be trimmed',
      );
      assertEqual(draft.kind, 'decision', 'decision keywords should infer decision kind');
      assertEqual(
        draft.tier,
        'hot_index',
        'short decision should default to hot_index tier',
      );
      assertEqual(
        draft.topicPath,
        'decisions/chat',
        'decision should suggest decisions/chat topic_path',
      );
      assertEqual(
        draft.sourceUri,
        'fdb://space-eng/conversations/conv-42/messages/msg-99',
        'sourceUri should point to current conversation message fdb:// URI',
      );

      // Chinese / CJK IME guard assertions
      assertEqual(
        isImeComposingKeyEvent({
          key: 'Enter',
          metaKey: true,
          nativeEvent: { isComposing: true },
        }),
        true,
        'nativeEvent.isComposing=true must be blocked',
      );
      assertEqual(
        isImeComposingKeyEvent({
          key: 'Enter',
          ctrlKey: true,
          keyCode: 229,
        }),
        true,
        'keyCode=229 must be blocked',
      );
      assertEqual(
        shouldSubmitMemorySaveKeyEvent({
          key: 'Enter',
          metaKey: true,
          nativeEvent: { isComposing: true },
        }),
        false,
        'Cmd+Enter during IME composition must NOT submit',
      );
      assertEqual(
        shouldSubmitMemorySaveKeyEvent({
          key: 'Enter',
          ctrlKey: true,
          keyCode: 229,
        }),
        false,
        'Ctrl+Enter with keyCode=229 must NOT submit',
      );
      assertEqual(
        shouldSubmitMemorySaveKeyEvent({
          key: 'Enter',
          metaKey: true,
          nativeEvent: { isComposing: false },
          keyCode: 13,
        }),
        true,
        'Cmd+Enter after IME composition ends should submit',
      );

      const triggerHtml = renderToStaticMarkup(
        <MemoryInlineSavePopover
          spaceId="space-eng"
          conversationId="conv-42"
          messageId="msg-99"
          initialContent="我们决定统一使用 Tone Tokens"
          onSave={async () => true}
        />,
      );
      assert(
        triggerHtml.includes('沉淀为记忆'),
        'trigger button must render 沉淀为记忆 label',
      );
    },
  },
  {
    name: 'MemoryInlineDreamApprovalCard: 展示逐字原话证据 verbatim_quote 并支持全选/部分勾选审批与全部拒收',
    run: () => {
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
      assertDeepEqual(
        partialPayload,
        {
          approved_proposal_ids: ['prop-1', 'prop-3'],
          rejected_proposal_ids: ['prop-2'],
        },
        'partial selection must split approved and rejected IDs accurately',
      );

      const rejectAllPayload = buildDreamBatchDecisionPayload(
        proposals,
        new Set(['prop-1', 'prop-2', 'prop-3']),
        'reject_all',
      );
      assertDeepEqual(
        rejectAllPayload,
        {
          approved_proposal_ids: [],
          rejected_proposal_ids: ['prop-1', 'prop-2', 'prop-3'],
        },
        'reject_all must reject every proposal regardless of checkbox state',
      );

      const cardHtml = renderToStaticMarkup(
        <MemoryInlineDreamApprovalCard
          run={run}
          onDecide={async () => true}
        />,
      );
      assert(
        cardHtml.includes('memory-dream-approval-card'),
        'pending run must render approval card',
      );
      assert(
        cardHtml.includes('以后每周五下午 4 点后不再合入发布分支'),
        'card must display verbatim_quote evidence',
      );
      assert(
        cardHtml.includes('role="checkbox"'),
        'card must render accessible checkboxes for each proposal',
      );
      assert(
        cardHtml.includes('合入已选 (3/3)') && cardHtml.includes('全部拒收'),
        'card must display partial/full apply and reject-all actions',
      );

      const settledHtml = renderToStaticMarkup(
        <MemoryInlineDreamApprovalCard
          run={{ ...run, status: 'completed', applied_count: 2 }}
          onDecide={async () => true}
        />,
      );
      assert(
        settledHtml.includes('memory-dream-approval-settled') &&
          settledHtml.includes('已合入 2 条，拒收 1 条'),
        'completed run must fold into settled single-line summary',
      );
    },
  },
  {
    name: 'MemoryBookkeepingFold: 默认静默折叠为单行微提示，点击后展开记账明细',
    run: () => {
      assertEqual(
        isBookkeepingMemoryTool('memory_bookkeeping'),
        true,
        'memory_bookkeeping must be classified as bookkeeping tool',
      );
      assertEqual(
        isBookkeepingMemoryTool('memory_warm_patch'),
        true,
        'memory_warm_patch must be classified as bookkeeping tool',
      );
      assertEqual(
        isBookkeepingMemoryTool('memory_recall'),
        false,
        'user-facing memory_recall must NOT be classified as silent bookkeeping',
      );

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
      assert(
        foldedHtml.includes('已静默记录 2 项记忆维护'),
        'folded state must render concise single-line micro-hint',
      );
      assert(
        foldedHtml.includes('aria-expanded="false"'),
        'folded state must expose aria-expanded=false',
      );
      assert(
        !foldedHtml.includes('memory-bookkeeping-list'),
        'folded state must hide detailed tool list by default',
      );

      const expandedHtml = renderToStaticMarkup(
        <MemoryBookkeepingFold steps={steps} defaultExpanded={true} />,
      );
      assert(
        expandedHtml.includes('aria-expanded="true"') &&
          expandedHtml.includes('memory-bookkeeping-list') &&
          expandedHtml.includes('memory_access_log') &&
          expandedHtml.includes('memory_warm_patch'),
        'expanded state must show all bookkeeping tool rows',
      );
    },
  },
];

export function runMemoryInlineTests(): { passed: number; total: number } {
  let passed = 0;
  for (const tc of memoryInlineTestCases) {
    tc.run();
    passed += 1;
  }
  return { passed, total: memoryInlineTestCases.length };
}
