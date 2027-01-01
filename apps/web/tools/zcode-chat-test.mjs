import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createStreamDeltaCoalescer,
  dequeueComposerMessage,
  enqueueComposerMessage,
  removeQueuedComposerMessage,
} from '../src/hooks/streamCoalescer.ts';
import { computeScrollAnchorMode } from '../src/hooks/useSmartScrollAnchor.ts';
import {
  INITIAL_BOTS_REALTIME_STATE,
  reduceBotsRealtimeEvent,
} from '../src/hooks/botsRealtimeReducer.ts';
import {
  createInitialReasoningState,
  extractReasoningPreviewLine,
  formatReasoningDuration,
  toggleReasoningPanel,
  transitionReasoningStreaming,
} from '../src/views/chat/reasoningState.ts';
import {
  classifyToolStep,
  formatReadGroupLabel,
  formatToolDuration,
  groupToolTraceSteps,
} from '../src/views/chat/toolGrouping.ts';
import {
  computeContextUsage,
  cycleThoughtEffort,
  encodeModelKey,
  findSelectedModel,
  formatCompactTokens,
  groupModelsByProvider,
  loadRecentModelKeys,
  providersToGatewayModels,
  recordRecentModelKey,
  syncEffortWithModel,
} from '../src/views/chat/modelCatalog.ts';
import {
  normalizeStreamingMarkdown,
  parseMarkdownBlocks,
} from '../src/views/chat/streamingMarkdown.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(__dirname, '../src');

test('delta coalescer batches rapid text and thinking chunks into one rAF flush', () => {
  const scheduled = [];
  const flushes = [];
  const coalescer = createStreamDeltaCoalescer(
    (batch) => flushes.push(batch),
    (cb) => {
      scheduled.push(cb);
      return scheduled.length;
    },
    () => {},
  );

  coalescer.pushThinking('先分析', 120);
  coalescer.pushThinking('问题结构', 280);
  coalescer.pushText('结论：');
  coalescer.pushText('已完成。');

  assert.equal(scheduled.length, 1);
  assert.equal(coalescer.hasPending(), true);
  assert.equal(flushes.length, 0);

  scheduled[0]();
  assert.equal(flushes.length, 1);
  assert.deepEqual(flushes[0], {
    text: '结论：已完成。',
    thinking: '先分析问题结构',
    thinkingElapsedMs: 280,
  });
  assert.equal(coalescer.hasPending(), false);

  coalescer.pushText('尾段');
  coalescer.flush();
  assert.equal(flushes.length, 2);
  assert.equal(flushes[1].text, '尾段');

  coalescer.pushText('取消内容');
  coalescer.cancel();
  assert.equal(coalescer.hasPending(), false);
});

test('reasoning state machine auto-expands while streaming, auto-collapses on finish, and respects user toggle', () => {
  let state = createInitialReasoningState(true, 1000, 0);
  assert.equal(state.isOpen, true);
  assert.equal(state.wasStreaming, true);

  state = transitionReasoningStreaming(state, true, 2400);
  assert.equal(state.isOpen, true);
  assert.equal(state.elapsedMs, 1400);
  assert.equal(formatReasoningDuration(state.elapsedMs), '1.4s');

  // Finish streaming -> auto-collapses because user never toggled
  state = transitionReasoningStreaming(state, false, 4400);
  assert.equal(state.isOpen, false);
  assert.equal(state.elapsedMs, 3400);
  assert.equal(formatReasoningDuration(state.elapsedMs), '3.4s');

  // User clicks to expand -> auto-collapse must NOT override after interaction
  let interactive = createInitialReasoningState(true, 1000, 0);
  interactive = toggleReasoningPanel(interactive);
  assert.equal(interactive.isOpen, false);
  assert.equal(interactive.userInteracted, true);

  interactive = transitionReasoningStreaming(interactive, true, 2000);
  assert.equal(interactive.isOpen, false);

  interactive = toggleReasoningPanel(interactive);
  assert.equal(interactive.isOpen, true);
  interactive = transitionReasoningStreaming(interactive, false, 3500);
  assert.equal(interactive.isOpen, true);

  assert.equal(extractReasoningPreviewLine('第一行\n\n第二行思考\n   '), '第二行思考');
});

test('tool grouping merges consecutive read/search tools and keeps write/approval/failed steps prominent', () => {
  const steps = [
    { id: '1', tool_name: 'core.workspace.search', status: 'completed', duration_ms: 120 },
    { id: '2', tool_name: 'core.workspace.read', status: 'completed', duration_ms: 80 },
    { id: '3', tool_name: 'core.tables.query', status: 'completed', duration_ms: 220 },
    { id: '4', tool_name: 'core.tables.update_record', status: 'pending_approval', approval_id: 'apr-1' },
    { id: '5', tool_name: 'core.meetings.search', status: 'running' },
    { id: '6', tool_name: 'core.workspace.get', status: 'failed', output: 'not found' },
  ];

  assert.equal(classifyToolStep(steps[0]), 'read_search');
  assert.equal(classifyToolStep(steps[3]), 'prominent');
  assert.equal(classifyToolStep(steps[5]), 'prominent');

  const grouped = groupToolTraceSteps(steps);
  assert.equal(grouped.length, 4);

  assert.equal(grouped[0].kind, 'read_group');
  assert.equal(grouped[0].steps.length, 3);
  assert.equal(grouped[0].totalDurationMs, 420);
  assert.equal(formatReadGroupLabel(grouped[0].steps, false), '已查阅 3 项');
  assert.equal(formatToolDuration(420), '420ms');

  assert.equal(grouped[1].kind, 'single');
  assert.equal(grouped[1].prominent, true);
  assert.equal(grouped[1].step.tool_name, 'core.tables.update_record');

  // Isolated single read step stays single; failed read step stays prominent
  assert.equal(grouped[2].kind, 'single');
  assert.equal(grouped[2].step.tool_name, 'core.meetings.search');
  assert.equal(grouped[3].kind, 'single');
  assert.equal(grouped[3].prominent, true);
  assert.equal(grouped[3].step.status, 'failed');
});

test('model catalog groups by provider, persists recents, and syncs thought effort with model capabilities', () => {
  const models = providersToGatewayModels([
    {
      id: 'prov-anth',
      org_id: 'org-1',
      name: 'Anthropic',
      kind: 'anthropic',
      base_url: 'https://api.anthropic.com',
      default_model: 'claude-sonnet-4-5',
      models: ['claude-sonnet-4-5', 'claude-3-5-haiku'],
      has_api_key: true,
      is_default: true,
      enabled: true,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'prov-ds',
      org_id: 'org-1',
      name: 'DeepSeek',
      kind: 'openai_compatible',
      base_url: 'https://api.deepseek.com',
      default_model: 'deepseek-reasoner',
      models: ['deepseek-reasoner', 'deepseek-chat'],
      has_api_key: true,
      is_default: false,
      enabled: true,
      created_at: '',
      updated_at: '',
    },
  ]);

  assert.equal(models.length, 4);
  const groups = groupModelsByProvider(models, '');
  assert.equal(groups.length, 2);

  const filtered = groupModelsByProvider(models, 'reasoner');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].models[0].id, 'deepseek-reasoner');

  const sonnet = findSelectedModel(models, encodeModelKey('prov-anth', 'claude-sonnet-4-5'));
  assert.ok(sonnet);
  assert.equal(sonnet.capabilities.thinking, true);
  const syncThink = syncEffortWithModel('high', sonnet);
  assert.equal(syncThink.visible, true);
  assert.equal(syncThink.effectiveEffort, 'high');
  assert.equal(cycleThoughtEffort('high', syncThink.supportedLevels), 'off');
  assert.equal(cycleThoughtEffort('off', syncThink.supportedLevels), 'low');

  // Non-thinking model hides thought level control and resets effort cleanly
  const dsChat = findSelectedModel(models, encodeModelKey('prov-ds', 'deepseek-chat'));
  assert.ok(dsChat);
  const syncNoThink = syncEffortWithModel('high', dsChat);
  assert.equal(syncNoThink.visible, false);
  assert.deepEqual(syncNoThink.supportedLevels, []);
  assert.equal(syncNoThink.effectiveEffort, 'off');

  // Recent persistence with in-memory storage mock
  const map = new Map();
  const mockStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  };
  recordRecentModelKey('prov-anth::claude-sonnet-4-5', mockStorage);
  recordRecentModelKey('prov-ds::deepseek-reasoner', mockStorage);
  assert.deepEqual(loadRecentModelKeys(mockStorage), [
    'prov-ds::deepseek-reasoner',
    'prov-anth::claude-sonnet-4-5',
  ]);

  assert.equal(formatCompactTokens(200000), '200k');
  assert.deepEqual(computeContextUsage(12400, 200000), {
    percent: 6,
    label: '12.4k / 200k',
  });
});

test('message queue enqueues, dequeues FIFO, removes by id, and rejects blank input', () => {
  let q = enqueueComposerMessage([], '   ');
  assert.equal(q.length, 0);

  q = enqueueComposerMessage(q, '第一条追问', { id: 'q1', now: 100 });
  q = enqueueComposerMessage(q, '第二条追问', { id: 'q2', now: 200 });
  q = enqueueComposerMessage(q, '第三条追问', { id: 'q3', now: 300 });
  assert.equal(q.length, 3);

  q = removeQueuedComposerMessage(q, 'q2');
  assert.deepEqual(q.map((x) => x.id), ['q1', 'q3']);

  const first = dequeueComposerMessage(q);
  assert.equal(first.next?.text, '第一条追问');
  assert.equal(first.remaining.length, 1);
  assert.equal(first.remaining[0].text, '第三条追问');
});

test('streaming markdown stabilizes unclosed fences and partial table rows cleanly', () => {
  const partialTable = '| 指标 | 数值 |\n| --- | --';
  const stabilized = normalizeStreamingMarkdown(partialTable, true);
  assert.equal(stabilized, '| 指标 | 数值 |');

  const fullTable = '| 指标 | 数值 |\n| :--- | ---: |\n| 延迟 | 120ms |';
  const tableBlocks = parseMarkdownBlocks(fullTable, false);
  assert.equal(tableBlocks.length, 1);
  assert.equal(tableBlocks[0].type, 'table');
  assert.deepEqual(tableBlocks[0].alignments, ['left', 'right']);
  assert.deepEqual(tableBlocks[0].rows, [['延迟', '120ms']]);

  const unclosedCode = '```ts\nconst x = 1;';
  const codeBlocks = parseMarkdownBlocks(unclosedCode, true);
  assert.equal(codeBlocks.length, 1);
  assert.equal(codeBlocks[0].type, 'code');
  assert.equal(codeBlocks[0].unclosed, true);
  assert.equal(codeBlocks[0].code, 'const x = 1;');
});

test('smart scroll anchor mode and bots bot_thinking_delta reducer work cleanly', () => {
  assert.equal(
    computeScrollAnchorMode({ scrollTop: 950, scrollHeight: 1500, clientHeight: 500, thresholdPx: 56 }),
    'pinned',
  );
  assert.equal(
    computeScrollAnchorMode({ scrollTop: 700, scrollHeight: 1500, clientHeight: 500, thresholdPx: 56 }),
    'detached',
  );

  const ctx = { spaceId: 'sp-1', activeThreadId: 'room-1', now: 1000 };
  let res = reduceBotsRealtimeEvent(
    INITIAL_BOTS_REALTIME_STATE,
    {
      type: 'bot_thinking_delta',
      space_id: 'sp-1',
      room_id: 'room-1',
      bot_id: 'bot-1',
      message_id: 'msg-1',
      delta: '正在梳理任务依赖…',
      done: false,
    },
    ctx,
  );
  const draft = res.state.draftsByKey['room-1:bot-1'];
  assert.equal(draft.thinking, '正在梳理任务依赖…');
  assert.equal(draft.isThinking, true);

  res = reduceBotsRealtimeEvent(
    res.state,
    {
      type: 'bot_thinking_delta',
      space_id: 'sp-1',
      room_id: 'room-1',
      bot_id: 'bot-1',
      message_id: 'msg-1',
      delta: '完成分析。',
      done: true,
    },
    { ...ctx, now: 2800 },
  );
  assert.equal(res.state.draftsByKey['room-1:bot-1'].isThinking, false);
  assert.equal(res.state.draftsByKey['room-1:bot-1'].thinkingElapsedMs, 1800);
});

test('all new and refactored ZCode .tsx views stay <= 400 lines', () => {
  const newViews = [
    'views/chat/MarkdownText.tsx',
    'views/chat/ReasoningBlock.tsx',
    'views/chat/ToolGroupBlock.tsx',
    'views/chat/ThinkingRow.tsx',
    'views/chat/ZCodeModelSelector.tsx',
    'views/chat/ThoughtLevelControl.tsx',
    'views/chat/ZCodeComposer.tsx',
    'views/bots/BotThreadStream.tsx',
    'views/bots/BotComposer.tsx',
    'views/BotsMatrixView.tsx',
  ];
  for (const rel of newViews) {
    const abs = path.join(webSrcDir, rel);
    const lines = fs.readFileSync(abs, 'utf8').split('\n').length;
    assert.ok(lines <= 400, `${rel} has ${lines} lines (limit 400)`);
  }
});
