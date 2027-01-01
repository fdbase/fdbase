import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCAL_HARNESS_KINDS,
  normalizeBotHarnessStatus,
  normalizeLocalHarnessBinding,
  toCreateBotPayload,
  toUpdateBotPayload,
} from '../src/api/botsContract.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(__dirname, '../src');

function readSrc(rel) {
  return fs.readFileSync(path.join(WEB_SRC, rel), 'utf8');
}

test('P0-2: ChatCanvas.tsx stays strictly <= 400 lines', () => {
  const lines = readSrc('views/ChatCanvas.tsx').split('\n').length;
  assert.ok(lines <= 400, `ChatCanvas.tsx has ${lines} lines (limit 400)`);
});

test('P0-2: api/types.ts matches Rust chat_p02 & chat attachment/workspace_refs contracts', () => {
  const typesSrc = readSrc('api/types.ts');
  assert.match(
    typesSrc,
    /export type ChatAttachmentKind = 'image' \| 'pdf' \| 'code' \| 'document';/,
    'ChatAttachmentKind must match Rust ChatAttachmentKindDto (image|pdf|code|document)',
  );
  assert.match(typesSrc, /blob_key\?: string \| null;/);
  assert.match(typesSrc, /extracted_text\?: string \| null;/);
  assert.match(typesSrc, /workspace_refs\?: string\[\];/);
  assert.doesNotMatch(
    typesSrc,
    /referenced_uris\?:/,
    'Stale referenced_uris field must be replaced with workspace_refs',
  );
  assert.match(typesSrc, /anchor_message_id\?: MessageId \| null;/);
  assert.match(typesSrc, /tokens_before\?: number \| null;/);
  assert.match(typesSrc, /rank: number;/);
  assert.match(typesSrc, /type: 'compaction';/);
});

test('P0-2: useChatCanvas wires real edit, regenerate, attachments, workspace_refs, and compaction SSE', () => {
  const hookSrc = readSrc('hooks/useChatCanvas.ts');
  assert.match(hookSrc, /editMessageAndResend\(/, 'editAndResendMessage must call real editMessageAndResend API');
  assert.match(hookSrc, /regenerateMessage\(/, 'regenerateAssistantMessage must call real regenerateMessage API');
  assert.match(hookSrc, /workspace_refs:/, 'streamChatMessage/editMessageAndResend must send workspace_refs');
  assert.match(hookSrc, /attachments:/, 'streamChatMessage/editMessageAndResend must send attachments');
  assert.match(hookSrc, /case 'compaction':/, 'SSE stream must handle server compaction events');
});

test('P0-2: useChatSessionController & ChatSessionSidebar wire auto-title, compactions, search, and diff approval', () => {
  const ctrlSrc = readSrc('views/chat/useChatSessionController.ts');
  assert.match(ctrlSrc, /autoTitleConversation\(/, 'must call POST /api/v1/conversations/{id}/auto-title');
  assert.match(ctrlSrc, /listConversationCompactions\(/, 'must call GET /api/v1/conversations/{id}/compactions');
  assert.match(ctrlSrc, /createApproval\(/, 'DiffPatch decision must record real approval via API');
  assert.match(ctrlSrc, /decideApproval\(/, 'DiffPatch decision must finalize real approval decision via API');

  const sidebarSrc = readSrc('views/chat/ChatSessionSidebar.tsx');
  assert.match(sidebarSrc, /searchChatMessages\(/, 'ChatSessionSidebar must call GET /api/v1/chat/search');
  assert.match(sidebarSrc, /isComposing \|\| e\.keyCode === 229/, 'ChatSessionSidebar must guard CJK IME');
});

test('P1-1: bots local harness binding contract & BotHarnessStatus normalization', () => {
  assert.deepEqual([...LOCAL_HARNESS_KINDS], ['zeroclaw', 'claude', 'codex', 'pi', 'acp']);

  const binding = normalizeLocalHarnessBinding({
    harness: 'claude',
    compute_node_id: 'desktop-mac-studio',
    workspace_dir: '/Users/dev/project',
    fallback_to_cloud: false,
  });
  assert.deepEqual(binding, {
    harness: 'claude',
    compute_node_id: 'desktop-mac-studio',
    workspace_dir: '/Users/dev/project',
    fallback_to_cloud: false,
  });

  const status = normalizeBotHarnessStatus({
    bot_id: 'bot-1',
    bot_slug: 'dev-bot',
    harness_engine: 'zeroclaw',
    local_harness_binding: binding,
    node_online: true,
    routing_mode: 'local_preferred',
    status_message: '节点在线',
    node_capabilities: ['pty', 'fs'],
    node_protocol_version: '2.0',
    node_last_seen_at: '2026-01-01T00:00:00Z',
  });
  assert.equal(status.bot_id, 'bot-1');
  assert.equal(status.node_online, true);
  assert.equal(status.local_harness_binding?.harness, 'claude');

  const createPayload = toCreateBotPayload({
    handle: 'dev-bot',
    display_name: '研发助手',
    local_harness_binding: binding,
  });
  assert.deepEqual(createPayload.local_harness_binding, binding);

  const updatePayload = toUpdateBotPayload({
    local_harness_binding: null,
  });
  assert.equal(updatePayload.local_harness_binding, null);

  const botsApiSrc = readSrc('api/bots.ts');
  assert.match(
    botsApiSrc,
    /export async function updateBotHarnessBinding[\s\S]*?Promise<BotHarnessStatus>[\s\S]*?return normalizeBotHarnessStatus\(raw\);/,
    'PUT /harness must parse response with normalizeBotHarnessStatus',
  );
});

test('Tone UI 11 & IME guards: zero bare enum labels or mixed Reject/Accept copy in P0-2/P1/P2 views', () => {
  const splitSrc = readSrc('views/chat/ChatArtifactSplitPane.tsx');
  assert.doesNotMatch(splitSrc, /Reject 拒绝|Accept 接受变更/);
  assert.match(splitSrc, /event\.isComposing \|\| event\.keyCode === 229/);

  const settingsSrc = readSrc('views/SettingsView.tsx');
  assert.doesNotMatch(settingsSrc, /binary（原生二进制）|docker（容器镜像）|verify_only（|restore（/);
  assert.match(settingsSrc, /e\.nativeEvent\.isComposing \|\| e\.keyCode === 229/);

  const setupSrc = readSrc('views/SetupView.tsx');
  assert.doesNotMatch(setupSrc, /OpenAI 兼容 \(openai_compatible\)|HITL 写入审批/);

  const createBotSrc = readSrc('views/bots/CreateBotDialog.tsx');
  assert.doesNotMatch(createBotSrc, /\(compute_node_id\)|\(workspace_dir\)/);
});
