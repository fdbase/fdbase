import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeBotBinding,
  normalizeBotSummary,
  normalizeBotTeamTask,
  normalizeBotThreadMessage,
  normalizePostMessageResponse,
  toBotBindingInput,
  toCreateBotPayload,
  toCreateTeamTaskPayload,
  toUpdateBotPayload,
} from '../src/api/botsContract.ts';
import {
  BOT_ROLE_PRESETS,
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_PRESETS,
  PLUGIN_COPY,
  applyMentionCandidate,
  buildMentionCandidates,
  deriveBotHandle,
  extractMentions,
  findDirectThreadForBot,
  getActiveMentionQuery,
  isImeComposing,
  parseBotMessageTrace,
  validateCronExpr,
} from '../src/hooks/botsWorkbenchHelpers.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(__dirname, '../src');

const sampleBots = [
  {
    id: 'bot-1',
    space_id: 'space-1',
    handle: 'reviewer',
    display_name: '架构审查员',
    description: '评审架构与代码变更',
    enabled: true,
  },
  {
    id: 'bot-2',
    space_id: 'space-1',
    handle: 'kb-helper',
    display_name: '知识研究员',
    description: '检索空间文档',
    enabled: true,
  },
  {
    id: 'bot-3',
    space_id: 'space-1',
    handle: 'paused-bot',
    display_name: '停用助手',
    enabled: false,
  },
];

test('IME guard blocks both nativeEvent.isComposing and keyCode 229', () => {
  assert.equal(isImeComposing({ nativeEvent: { isComposing: true }, keyCode: 13 }), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false }, keyCode: 229 }), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false }, keyCode: 13 }), false);
});

test('@mention query detection, filtering, and insertion work accurately', () => {
  const query = getActiveMentionQuery('请 @rev 看看', 6);
  assert.deepEqual(query, { start: 2, end: 6, query: 'rev' });

  assert.equal(getActiveMentionQuery('email@domain.com', 16), null);

  const allCandidates = buildMentionCandidates(sampleBots, '');
  assert.equal(allCandidates.length, 3);
  assert.equal(allCandidates[0].handle, 'all');

  const filtered = buildMentionCandidates(sampleBots, 'rev');
  assert.deepEqual(
    filtered.map((c) => c.handle),
    ['reviewer'],
  );

  const applied = applyMentionCandidate('请 @rev 看看', query, 'reviewer');
  assert.equal(applied.nextText, '请 @reviewer  看看');
  assert.equal(applied.nextCursor, 12);
  assert.deepEqual(extractMentions(applied.nextText), ['reviewer']);
});

test('deriveBotHandle generates clean slugs and fallbacks for CJK names', () => {
  assert.equal(deriveBotHandle('Code Reviewer'), 'code-reviewer');
  assert.equal(deriveBotHandle('研发搭子', 'dev_partner'), 'dev_partner');
  assert.match(deriveBotHandle('研发搭子'), /^bot-[a-z0-9]+$/);
});

test('findDirectThreadForBot locates 1-on-1 threads only', () => {
  const threads = [
    {
      id: 't-group',
      space_id: 'space-1',
      title: '发布群',
      participant_bot_ids: ['bot-1', 'bot-2'],
    },
    {
      id: 't-direct',
      space_id: 'space-1',
      title: '与 架构审查员 的直聊',
      participant_bot_ids: ['bot-1'],
    },
  ];
  assert.equal(findDirectThreadForBot(threads, 'bot-1')?.id, 't-direct');
  assert.equal(findDirectThreadForBot(threads, 'bot-2'), null);
});

test('parseBotMessageTrace extracts structured tool_trace blocks cleanly', () => {
  const raw = [
    '```tool_trace',
    JSON.stringify([
      {
        tool_name: 'core.kb.search',
        status: 'completed',
        summary: '检索了 3 篇空间文档',
        duration_ms: 420,
      },
    ]),
    '```',
    '',
    '已完成核对，关键结论如下。',
  ].join('\n');

  const parsed = parseBotMessageTrace(raw);
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.steps[0].tool_name, 'core.kb.search');
  assert.equal(parsed.steps[0].status, 'completed');
  assert.equal(parsed.cleanContent, '已完成核对，关键结论如下。');
});

test('backend BotSummary and Create/Update payload contract normalization', () => {
  const normalized = normalizeBotSummary({
    id: 'b-1',
    space_id: 'sp-1',
    slug: 'architect',
    name: '架构师',
    description: '负责方案评审',
    harness_engine: 'claude',
    model: null,
    enabled: true,
  });
  assert.equal(normalized.handle, 'architect');
  assert.equal(normalized.display_name, '架构师');
  assert.equal(normalized.model_hint, 'claude');

  const createPayload = toCreateBotPayload({
    handle: 'ops-bot',
    display_name: '运维值班',
    model_hint: 'codex',
  });
  assert.equal(createPayload.slug, 'ops-bot');
  assert.equal(createPayload.name, '运维值班');
  assert.equal(createPayload.harness_engine, 'codex');

  const createWithModel = toCreateBotPayload({
    handle: 'qa-bot',
    display_name: 'QA 助手',
    model_hint: 'gpt-4o',
  });
  assert.equal(createWithModel.harness_engine, undefined);
  assert.equal(createWithModel.model, 'gpt-4o');

  const updateResetEngine = toUpdateBotPayload({ model_hint: '', enabled: false });
  assert.equal(updateResetEngine.harness_engine, 'react');
  assert.equal(updateResetEngine.enabled, false);
});

test('backend BotPluginBindingDto, ThreadMessage, and TeamTask normalization', () => {
  const input = toBotBindingInput({
    plugin_id: 'core.kb',
    role: 'write',
    require_hitl: true,
    enabled: true,
  });
  assert.equal(input.plugin_driver, 'core');
  assert.equal(input.required_role, 'member');
  assert.equal(input.hitl_required, true);
  assert.deepEqual(input.allowed_capabilities, ['read', 'search', 'write']);

  const binding = normalizeBotBinding({
    id: 'bind-1',
    bot_id: 'b-1',
    plugin_id: 'core.tables',
    plugin_driver: 'core',
    allowed_capabilities: ['*'],
    required_role: 'admin',
    hitl_required: false,
    enabled: true,
  });
  assert.equal(binding.role, 'admin');
  assert.equal(binding.require_hitl, false);

  const postResp = normalizePostMessageResponse({
    user_message: {
      id: 'm-1',
      thread_id: 'th-1',
      sender_type: 'user',
      sender_user_id: 'u-1',
      content: '@architect 看下',
      mentioned_bot_slugs: ['architect'],
      is_summary: false,
      rev: 1,
      created_at: '2026-01-01T00:00:00Z',
    },
    dispatched_bot_replies: [
      {
        id: 'm-2',
        thread_id: 'th-1',
        sender_type: 'bot',
        sender_bot_id: 'b-1',
        content: '收到',
        mentioned_bot_slugs: [],
        is_summary: false,
        rev: 2,
        created_at: '2026-01-01T00:00:01Z',
      },
    ],
    summary_message: null,
    rev: 2,
  });
  assert.equal(postResp.length, 2);
  assert.equal(postResp[0].sender_kind, 'user');
  assert.deepEqual(postResp[0].mentions, ['architect']);
  assert.equal(postResp[1].sender_kind, 'bot');
  assert.equal(postResp[1].sender_id, 'b-1');

  const singleMsg = normalizeBotThreadMessage({
    id: 'm-3',
    thread_id: 'th-1',
    sender_type: 'system',
    content: '触发器已执行',
    created_at: '2026-01-01T00:00:02Z',
  });
  assert.equal(singleMsg.sender_kind, 'system');

  const taskPayload = toCreateTeamTaskPayload({
    from_bot_id: 'b-1',
    to_bot_id: 'b-2',
    title: '核对数据表',
    instructions: '检查空值',
  });
  assert.deepEqual(taskPayload.payload, { instructions: '检查空值' });

  const task = normalizeBotTeamTask({
    id: 'tk-1',
    space_id: 'sp-1',
    from_bot_id: null,
    to_bot_id: 'b-2',
    title: '核对数据表',
    status: 'pending',
    created_at: '2026-01-01T00:00:03Z',
  });
  assert.equal(task.from_bot_id, '');
  assert.equal(task.status, 'pending');
});

test('trigger presets, event labels, and Cron expression validation', () => {
  assert.equal(BOT_TRIGGER_PRESETS.length, 4);
  assert.equal(BOT_TRIGGER_PRESETS[0].cronExpr, '0 9 * * *');
  assert.equal(BOT_TRIGGER_PRESETS[1].cronExpr, '0 * * * *');
  assert.equal(BOT_TRIGGER_PRESETS[2].eventType, 'file.ingested');
  assert.equal(BOT_TRIGGER_PRESETS[3].eventType, 'webhook.received');
  assert.equal(Object.keys(BOT_TRIGGER_EVENT_LABELS).length, 4);

  assert.equal(validateCronExpr('0 9 * * *').valid, true);
  assert.equal(validateCronExpr('*/15 * * * 1-5').valid, true);
  assert.equal(validateCronExpr('').valid, false);
  assert.equal(validateCronExpr('0 9 * *').valid, false);
  assert.equal(validateCronExpr('0 9 * * MON').valid, false);
});

test('presets and 8 capability plugin copy entries are complete', () => {
  assert.equal(BOT_ROLE_PRESETS.length, 3);
  assert.equal(Object.keys(PLUGIN_COPY).length, 8);
});

test('thin-view architecture constraints: all bots files <= 400 lines', () => {
  const files = [
    'api/botsTypes.ts',
    'api/botsContract.ts',
    'api/bots.ts',
    'hooks/botsWorkbenchHelpers.ts',
    'hooks/useBotTriggers.ts',
    'hooks/useBotsWorkbench.ts',
    'views/BotsMatrixView.tsx',
    'views/bots/BotsRosterSidebar.tsx',
    'views/bots/BotThreadStream.tsx',
    'views/bots/BotComposer.tsx',
    'views/bots/BotInspectorDrawer.tsx',
    'views/bots/BotTriggersPanel.tsx',
    'views/bots/BotTriggerCreateForm.tsx',
    'views/bots/CreateBotDialog.tsx',
  ];
  for (const rel of files) {
    const abs = path.join(webSrcDir, rel);
    const lines = fs.readFileSync(abs, 'utf8').split('\n').length;
    assert.ok(lines <= 400, `${rel} has ${lines} lines (limit 400)`);
  }
  const triggerLines = fs
    .readFileSync(path.join(webSrcDir, 'views/bots/BotTriggersPanel.tsx'), 'utf8')
    .split('\n').length;
  assert.ok(triggerLines <= 360, `BotTriggersPanel.tsx has ${triggerLines} lines (limit 360)`);
});
