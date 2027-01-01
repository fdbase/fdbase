import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_HARNESS_ENGINE,
  executeCancelBotThreadRun,
  extractModelOverrideFromKey,
  formatHarnessEngineLabel,
  normalizeBotBinding,
  normalizeBotHarnessStatus,
  normalizeBotSummary,
  normalizeBotTeamTask,
  normalizeBotThreadMessage,
  normalizeHarnessEngineValue,
  normalizeLocalHarnessBinding,
  normalizePostMessageResponse,
  toBotBindingInput,
  toCreateBotPayload,
  toCreateTeamTaskPayload,
  toPostBotThreadMessagePayload,
  toUpdateBotPayload,
} from '../src/api/botsContract.ts';
import {
  BOT_ROLE_PRESETS,
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_PRESETS,
  PLUGIN_COPY,
  applyMentionCandidate,
  buildMentionCandidates,
  buildQuoteExcerpt,
  countDiffPatchStats,
  deriveBotHandle,
  extractMentions,
  extractSopGraphPreview,
  findDirectThreadForBot,
  formatHarnessRoutingLabel,
  formatQuotedReply,
  getActiveMentionQuery,
  isImeComposing,
  parseBotMessageTrace,
  parseDiffPatchBlocks,
  parseHarnessStatusBlocks,
  parseSopGraphJsonInput,
  validateCronExpr,
} from '../src/hooks/botsWorkbenchHelpers.ts';
import {
  INITIAL_BOTS_REALTIME_STATE,
  clearTargetAttentionDots,
  mergeBotAttentionDot,
  reduceBotsRealtimeEvent,
} from '../src/hooks/botsRealtimeReducer.ts';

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

  const directCandidates = buildMentionCandidates(sampleBots, '', { includeAll: false });
  assert.equal(directCandidates.some((c) => c.handle === 'all'), false);
  assert.equal(directCandidates.length, 2);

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
        tool_name: 'core.workspace.search',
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
  assert.equal(parsed.steps[0].tool_name, 'core.workspace.search');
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
  assert.equal(updateResetEngine.harness_engine, DEFAULT_HARNESS_ENGINE);
  assert.equal(updateResetEngine.enabled, false);

  // ADR-0007 zeroclaw default + legacy builtin/react normalization
  const createZeroclaw = toCreateBotPayload({
    handle: 'zc-bot',
    display_name: '内置助手',
    model_hint: 'zeroclaw',
  });
  assert.equal(createZeroclaw.harness_engine, 'zeroclaw');
  assert.equal(createZeroclaw.model, undefined);

  const createLegacyBuiltin = toCreateBotPayload({
    handle: 'legacy-bot',
    display_name: '旧版助手',
    harness_engine: 'builtin',
  });
  assert.equal(createLegacyBuiltin.harness_engine, 'zeroclaw');

  const normalizedBuiltin = normalizeBotSummary({
    id: 'b-2',
    space_id: 'sp-1',
    slug: 'legacy',
    name: '旧内置',
    harness_engine: 'builtin',
    enabled: true,
  });
  assert.equal(normalizedBuiltin.harness_engine, 'zeroclaw');
  assert.equal(normalizedBuiltin.model_hint, undefined);

  const normalizedReact = normalizeBotSummary({
    id: 'b-3',
    space_id: 'sp-1',
    slug: 'lite',
    name: '轻量助手',
    harness_engine: 'react',
    enabled: true,
  });
  assert.equal(normalizedReact.harness_engine, 'react');
  assert.equal(normalizedReact.model_hint, 'react');

  assert.equal(normalizeHarnessEngineValue('builtin'), 'zeroclaw');
  assert.equal(normalizeHarnessEngineValue(''), 'zeroclaw');
  assert.equal(formatHarnessEngineLabel('zeroclaw'), '内置 ZeroClaw');
  assert.equal(formatHarnessEngineLabel('builtin'), '内置 ZeroClaw');
  assert.equal(formatHarnessEngineLabel('react'), '轻量 ReAct');
});

test('backend BotPluginBindingDto, ThreadMessage, and TeamTask normalization', () => {
  const input = toBotBindingInput({
    plugin_id: 'core.workspace',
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

  const sopPreview = extractSopGraphPreview({
    nodes: [
      { step: 0, title: '每日触发', kind: 'trigger' },
      { step: 2, title: '推送总结', kind: 'action' },
      { step: 1, title: '读取昨日进展', kind: 'action' },
    ],
    wires: [{ from_step: 1, to_step: 2 }],
  });
  assert.deepEqual(sopPreview, {
    stepCount: 2,
    stepTitles: ['读取昨日进展', '推送总结'],
  });
  assert.equal(extractSopGraphPreview(null), null);
  assert.deepEqual(parseSopGraphJsonInput('   '), { ok: true, value: null });
  assert.equal(parseSopGraphJsonInput('not json').ok, false);
  assert.equal(parseSopGraphJsonInput('[]').ok, false);
  assert.equal(parseSopGraphJsonInput('{"nodes":[{"step":1,"title":"巡检"}]}').ok, true);
});

test('presets and 9 capability plugin copy entries are complete', () => {
  assert.equal(BOT_ROLE_PRESETS.length, 3);
  assert.equal(Object.keys(PLUGIN_COPY).length, 9);
});

test('parseBotMessageTrace extracts approval_id and formatQuotedReply formats quotes', () => {
  const raw = [
    '```tool_trace',
    JSON.stringify([
      {
        tool_name: 'core.tables.update_record',
        status: 'pending_approval',
        summary: '更新报价表第 3 行金额',
        approval_id: 'apr-9001',
      },
    ]),
    '```',
    '',
    '等待审批通过后继续执行。',
  ].join('\n');

  const parsed = parseBotMessageTrace(raw);
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.steps[0].approval_id, 'apr-9001');
  assert.equal(parsed.steps[0].status, 'pending_approval');
  assert.equal(parsed.cleanContent, '等待审批通过后继续执行。');

  const excerpt = buildQuoteExcerpt('  第一行\n第二行   正文  ');
  assert.equal(excerpt, '第一行 第二行 正文');
  const quoted = formatQuotedReply(
    { id: 'm-1', senderName: '架构审查员', excerpt },
    '请补充边界测试',
  );
  assert.equal(quoted, '> 架构审查员：第一行 第二行 正文\n\n请补充边界测试');
  assert.equal(formatQuotedReply(null, '  纯文本  '), '纯文本');
});

test('useBotsRealtime reducer handles bot_reply_delta, bot_tool_step, and bot_activity', () => {
  const ctx = { spaceId: 'sp-1', activeThreadId: 'th-1', now: 1000 };

  let res = reduceBotsRealtimeEvent(
    INITIAL_BOTS_REALTIME_STATE,
    {
      type: 'bot_reply_delta',
      space_id: 'sp-1',
      thread_id: 'th-1',
      bot_id: 'b-1',
      bot_slug: 'reviewer',
      bot_name: '架构审查员',
      delta: '你好，',
      done: false,
    },
    ctx,
  );
  res = reduceBotsRealtimeEvent(
    res.state,
    {
      type: 'bot_reply_delta',
      space_id: 'sp-1',
      thread_id: 'th-1',
      bot_id: 'b-1',
      bot_slug: 'reviewer',
      bot_name: '架构审查员',
      delta: '已完成检查。',
      done: false,
    },
    ctx,
  );
  assert.equal(res.state.draftsByKey['th-1:b-1'].content, '你好，已完成检查。');

  res = reduceBotsRealtimeEvent(
    res.state,
    {
      type: 'bot_tool_step',
      space_id: 'sp-1',
      thread_id: 'th-1',
      bot_id: 'b-1',
      bot_slug: 'reviewer',
      tool_name: 'core.workspace.write',
      summary: '准备写入架构评审纪要',
      status: 'pending_approval',
      approval_id: 'apr-42',
    },
    ctx,
  );
  assert.equal(res.state.draftsByKey['th-1:b-1'].steps.length, 1);
  assert.equal(res.state.draftsByKey['th-1:b-1'].steps[0].approval_id, 'apr-42');
  assert.equal(res.state.dotByBotId['b-1'], 'pending_approval');
  assert.equal(res.state.dotByThreadId['th-1'], 'pending_approval');

  res = reduceBotsRealtimeEvent(
    res.state,
    {
      type: 'bot_reply_delta',
      space_id: 'sp-1',
      thread_id: 'th-1',
      bot_id: 'b-1',
      bot_slug: 'reviewer',
      bot_name: '架构审查员',
      delta: '',
      done: true,
    },
    ctx,
  );
  assert.equal(res.state.draftsByKey['th-1:b-1'], undefined);
  assert.equal(res.shouldRefreshThreadId, 'th-1');

  res = reduceBotsRealtimeEvent(
    res.state,
    {
      type: 'bot_activity',
      space_id: 'sp-1',
      thread_id: 'th-2',
      bot_id: 'b-2',
      action: 'trigger.completed',
      summary: '每日早报已发布',
      attention_dot: 'unread',
    },
    ctx,
  );
  assert.equal(res.state.dotByBotId['b-2'], 'unread');
  assert.equal(res.state.dotByThreadId['th-2'], 'unread');
  assert.equal(res.shouldRefreshThreads, true);
  assert.equal(mergeBotAttentionDot('unread', 'failed'), 'failed');
  assert.equal(mergeBotAttentionDot('pending_approval', 'unread'), 'pending_approval');

  const afterOpen = clearTargetAttentionDots(res.state, { botId: 'b-2', threadId: 'th-2' });
  assert.equal(afterOpen.dotByBotId['b-2'], undefined);
  assert.equal(afterOpen.dotByThreadId['th-2'], undefined);
  const keptApproval = clearTargetAttentionDots(afterOpen, { botId: 'b-1', threadId: 'th-1' });
  assert.equal(keptApproval.dotByBotId['b-1'], 'pending_approval');
  const clearedApproval = clearTargetAttentionDots(keptApproval, {
    botId: 'b-1',
    threadId: 'th-1',
    includePendingApproval: true,
  });
  assert.equal(clearedApproval.dotByBotId['b-1'], undefined);
});

test('LocalHarnessBinding and BotHarnessStatus available_nodes normalization', () => {
  const binding = normalizeLocalHarnessBinding({
    harness: 'codex',
    compute_node_id: ' desktop-mac ',
    workspace_dir: ' /Users/dev/fdbase ',
    fallback_to_cloud: false,
    worktree_mode: 'always',
    max_concurrent_tasks: 6,
  });
  assert.deepEqual(binding, {
    harness: 'codex',
    compute_node_id: 'desktop-mac',
    workspace_dir: '/Users/dev/fdbase',
    fallback_to_cloud: false,
    worktree_mode: 'always',
    max_concurrent_tasks: 6,
  });

  const clamped = normalizeLocalHarnessBinding({
    harness: 'claude',
    worktree_mode: 'invalid_mode',
    max_concurrent_tasks: 99,
  });
  assert.equal(clamped?.worktree_mode, undefined);
  assert.equal(clamped?.max_concurrent_tasks, 16);

  const status = normalizeBotHarnessStatus({
    bot_id: 'bot-1',
    bot_slug: 'reviewer',
    harness_engine: 'codex',
    local_harness_binding: binding,
    node_online: true,
    routing_mode: 'local_ready',
    status_message: '本地节点在线',
    node_capabilities: ['node.task.run'],
    available_nodes: [
      {
        slug: 'desktop-mac',
        name: 'Mac Studio',
        online: true,
        capabilities: ['node.task.run', 'git.worktree'],
        allowed_roots: ['/Users/dev/fdbase', '  '],
        installed_harnesses: ['Codex', 'Claude'],
        last_seen_at: '2026-06-01T10:00:00Z',
      },
      { slug: '   ', name: 'Ignored invalid node', online: false },
      {
        slug: 'linux-box',
        online: false,
        capabilities: [],
        allowed_roots: ['/srv/repo'],
        installed_harnesses: ['pi'],
      },
    ],
  });
  assert.equal(status.available_nodes?.length, 2);
  assert.deepEqual(status.available_nodes?.[0], {
    slug: 'desktop-mac',
    name: 'Mac Studio',
    online: true,
    capabilities: ['node.task.run', 'git.worktree'],
    allowed_roots: ['/Users/dev/fdbase'],
    installed_harnesses: ['codex', 'claude'],
    last_seen_at: '2026-06-01T10:00:00Z',
  });
  assert.equal(status.available_nodes?.[1].name, 'linux-box');
  assert.equal(status.available_nodes?.[1].online, false);
});

test('model override extraction, post payload building, and cancelBotThreadRun 404 fallback', async () => {
  assert.equal(extractModelOverrideFromKey(''), undefined);
  assert.equal(extractModelOverrideFromKey('prov-anthropic::claude-sonnet-4'), 'claude-sonnet-4');
  assert.equal(extractModelOverrideFromKey('gpt-4.1'), 'gpt-4.1');

  const payload = toPostBotThreadMessagePayload({
    content: '@reviewer 检查代码',
    reasoning_effort: 'high',
    model: extractModelOverrideFromKey('prov-1::claude-sonnet-4'),
    attachments: [
      { name: 'spec.md', mime_type: 'text/markdown', size_bytes: 120, excerpt: '# Spec' },
    ],
  });
  assert.equal(payload.content, '@reviewer 检查代码');
  assert.equal(payload.reasoning_effort, 'high');
  assert.equal(payload.model, 'claude-sonnet-4');
  assert.equal(Array.isArray(payload.attachments), true);

  const autoPayload = toPostBotThreadMessagePayload({
    content: '你好',
    model: extractModelOverrideFromKey(''),
  });
  assert.equal('model' in autoPayload, false);

  let calledPath = '';
  const okRes = await executeCancelBotThreadRun('sp/1', 'th-9', async (p) => {
    calledPath = p;
    return { cancelled: true, thread_id: 'th-9' };
  });
  assert.equal(calledPath, '/api/v1/spaces/sp%2F1/bots/threads/th-9/cancel');
  assert.deepEqual(okRes, { cancelled: true, thread_id: 'th-9' });

  const notFoundRes = await executeCancelBotThreadRun('sp-1', 'th-old', async () => {
    const err = Object.assign(new Error('not found'), { status: 404 });
    throw err;
  });
  assert.deepEqual(notFoundRes, { cancelled: false, thread_id: 'th-old' });

  await assert.rejects(
    executeCancelBotThreadRun('sp-1', 'th-err', async () => {
      throw Object.assign(new Error('server error'), { status: 500 });
    }),
    /server error/,
  );

  const botsApiSrc = fs.readFileSync(path.join(webSrcDir, 'api/bots.ts'), 'utf8');
  assert.match(botsApiSrc, /export function cancelBotThreadRun\(/);
  assert.match(botsApiSrc, /executeCancelBotThreadRun/);
});

test('parseHarnessStatusBlocks and parseBotMessageTrace strip raw harness_status JSON cleanly', () => {
  const statusMsg = '本地算力节点「mac-studio」当前离线，已自动降级为云端执行。';
  const raw = [
    '```harness_status',
    JSON.stringify({
      routing_mode: 'fallback_to_cloud',
      harness: 'codex',
      compute_node_id: 'mac-studio',
      node_online: false,
      fallback_to_cloud: true,
      message: statusMsg,
    }),
    '```',
    '',
    `> ${statusMsg}`,
    '',
    '这是云端生成的回复正文。',
  ].join('\n');

  const parsed = parseBotMessageTrace(raw);
  assert.equal(parsed.harnessStatuses.length, 1);
  assert.equal(parsed.harnessStatuses[0].routing_mode, 'fallback_to_cloud');
  assert.equal(parsed.harnessStatuses[0].compute_node_id, 'mac-studio');
  assert.equal(parsed.harnessStatuses[0].node_online, false);
  assert.equal(parsed.harnessStatuses[0].message, statusMsg);
  assert.equal(parsed.cleanContent, '这是云端生成的回复正文。');
  assert.equal(parsed.cleanContent.includes('harness_status'), false);
  assert.equal(formatHarnessRoutingLabel('fallback_to_cloud'), '已回退云端');
  assert.equal(formatHarnessRoutingLabel('local_ready'), '本机就绪');

  const malformed = parseHarnessStatusBlocks('```harness_status\n{not-json}\n```\n\n继续回答');
  assert.equal(malformed.harnessStatuses.length, 1);
  assert.equal(malformed.harnessStatuses[0].message, '{not-json}');
  assert.equal(malformed.cleanContent, '继续回答');
});

test('parseDiffPatchBlocks parses JSON diff_patches and unified diffs with +/- line counts', () => {
  const sampleDiff = [
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
  ].join('\n');
  assert.deepEqual(countDiffPatchStats(sampleDiff), { added: 2, deleted: 1 });

  const jsonRaw = [
    '已完成代码修改：',
    '',
    '```diff_patch',
    JSON.stringify({
      node_slug: 'mac-studio',
      harness: 'codex',
      summary: '修复超时配置',
      diff_patches: [{ path: 'src/app.ts', diff: sampleDiff }],
    }),
    '```',
  ].join('\n');

  const parsed = parseBotMessageTrace(jsonRaw);
  assert.equal(parsed.cleanContent, '已完成代码修改：');
  assert.equal(parsed.diffPatches.length, 1);
  assert.equal(parsed.diffPatches[0].node_slug, 'mac-studio');
  assert.equal(parsed.diffPatches[0].summary, '修复超时配置');
  assert.equal(parsed.diffPatches[0].patches.length, 1);
  assert.equal(parsed.diffPatches[0].patches[0].path, 'src/app.ts');
  assert.equal(parsed.diffPatches[0].patches[0].added, 2);
  assert.equal(parsed.diffPatches[0].patches[0].deleted, 1);

  const unifiedMulti = parseDiffPatchBlocks(
    [
      '```diff_patch',
      'diff --git a/a.ts b/a.ts',
      '@@ -1 +1 @@',
      '-oldA',
      '+newA',
      'diff --git a/b.ts b/b.ts',
      '@@ -1 +1,2 @@',
      ' keep',
      '+addB',
      '```',
    ].join('\n'),
  );
  assert.equal(unifiedMulti.cleanContent, '');
  assert.equal(unifiedMulti.diffPatches.length, 1);
  assert.equal(unifiedMulti.diffPatches[0].patches.length, 2);
  assert.equal(unifiedMulti.diffPatches[0].patches[0].path, 'a.ts');
  assert.equal(unifiedMulti.diffPatches[0].patches[1].path, 'b.ts');
  assert.equal(unifiedMulti.diffPatches[0].patches[1].added, 1);
});

test('thin-view architecture constraints: all bots files <= 400 lines', () => {
  const files = [
    'api/botsTypes.ts',
    'api/botsContract.ts',
    'api/bots.ts',
    'hooks/botsWorkbenchHelpers.ts',
    'hooks/botsRealtimeReducer.ts',
    'hooks/useBotsRealtime.ts',
    'hooks/useBotTriggers.ts',
    'hooks/useBotsWorkbench.ts',
    'views/BotsMatrixView.tsx',
    'views/bots/BotsRosterSidebar.tsx',
    'views/bots/BotThreadStream.tsx',
    'views/bots/BotInlineApprovalCard.tsx',
    'views/bots/BotComposer.tsx',
    'views/bots/BotHarnessBindingSection.tsx',
    'views/bots/BotInspectorDrawer.tsx',
    'views/bots/BotRichBlocks.tsx',
    'views/bots/botRichBlocksParser.ts',
    'views/bots/BotTriggersPanel.tsx',
    'views/bots/BotTriggerCreateForm.tsx',
    'views/bots/CreateBotDialog.tsx',
  ];
  for (const rel of files) {
    const abs = path.join(webSrcDir, rel);
    const lines = fs.readFileSync(abs, 'utf8').split('\n').length;
    assert.ok(lines <= 400, `${rel} has ${lines} lines (limit 400)`);
  }
  const realtimeLines = fs
    .readFileSync(path.join(webSrcDir, 'hooks/useBotsRealtime.ts'), 'utf8')
    .split('\n').length;
  assert.ok(realtimeLines <= 260, `useBotsRealtime.ts has ${realtimeLines} lines (limit 260)`);
  const approvalCardLines = fs
    .readFileSync(path.join(webSrcDir, 'views/bots/BotInlineApprovalCard.tsx'), 'utf8')
    .split('\n').length;
  assert.ok(approvalCardLines <= 180, `BotInlineApprovalCard.tsx has ${approvalCardLines} lines (limit 180)`);
  const triggerLines = fs
    .readFileSync(path.join(webSrcDir, 'views/bots/BotTriggersPanel.tsx'), 'utf8')
    .split('\n').length;
  assert.ok(triggerLines <= 360, `BotTriggersPanel.tsx has ${triggerLines} lines (limit 360)`);
});
