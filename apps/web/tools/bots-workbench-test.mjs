import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOT_ROLE_PRESETS,
  PLUGIN_COPY,
  applyMentionCandidate,
  buildMentionCandidates,
  deriveBotHandle,
  extractMentions,
  findDirectThreadForBot,
  getActiveMentionQuery,
  isImeComposing,
  parseBotMessageTrace,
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
  assert.equal(allCandidates.length, 3); // @all + 2 enabled bots (paused bot excluded)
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

test('presets and 8 capability plugin copy entries are complete', () => {
  assert.equal(BOT_ROLE_PRESETS.length, 3);
  assert.equal(Object.keys(PLUGIN_COPY).length, 8);
});

test('thin-view architecture constraints: all refactored bots files <= 400 lines', () => {
  const files = [
    'hooks/botsWorkbenchHelpers.ts',
    'hooks/useBotsWorkbench.ts',
    'views/BotsMatrixView.tsx',
    'views/bots/BotsRosterSidebar.tsx',
    'views/bots/BotThreadStream.tsx',
    'views/bots/BotComposer.tsx',
    'views/bots/BotInspectorDrawer.tsx',
    'views/bots/CreateBotDialog.tsx',
  ];
  for (const rel of files) {
    const abs = path.join(webSrcDir, rel);
    const lines = fs.readFileSync(abs, 'utf8').split('\n').length;
    assert.ok(lines <= 400, `${rel} has ${lines} lines (limit 400)`);
  }
});
