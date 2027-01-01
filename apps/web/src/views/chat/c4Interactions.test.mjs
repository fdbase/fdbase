import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeHistoryPrependCompensation,
  computeScrollAnchorMode,
  computeToggledRowMaxScrollTop,
  DEFAULT_SCROLL_THRESHOLD_PX,
  resolveScrollYieldState,
} from '../../hooks/useSmartScrollAnchor.ts';
import {
  APPROVAL_PAYLOAD_MAX_BYTES,
  classifyClipboardPaste,
  collapseAdjacentSettledApprovals,
  ComposerDraftStore,
  createDoubleEscController,
  formatApprovalPayloadPreview,
  formatSettledOutcomeLabel,
  redactSensitiveText,
  REDACTION_MASK,
  truncateApprovalPayload,
} from './approvalCopy.ts';

test('sensitive keys are redacted to •••• in structured JSON and raw text', () => {
  const preview = formatApprovalPayloadPreview({
    command: 'curl -H "Authorization: Bearer super-secret-jwt" https://api.example.com',
    api_key: 'sk-live-123456',
    nested: {
      password: 'my-password',
      client_secret: 'sec-999',
      cookie: 'sid=abcdef',
      safe: 'visible-value',
    },
  });
  assert.ok(preview);
  assert.ok(preview.text.includes(REDACTION_MASK));
  assert.ok(!preview.text.includes('sk-live-123456'));
  assert.ok(!preview.text.includes('my-password'));
  assert.ok(!preview.text.includes('sec-999'));
  assert.ok(!preview.text.includes('sid=abcdef'));
  assert.ok(!preview.text.includes('super-secret-jwt'));
  assert.ok(preview.text.includes('visible-value'));

  const raw = redactSensitiveText('export TOKEN=abc123 && api_key=xyz987');
  assert.ok(!raw.includes('abc123'));
  assert.ok(!raw.includes('xyz987'));
  assert.ok(raw.includes(REDACTION_MASK));
});

test('approval payload exceeding 64 KiB is truncated with omitted bytes and lines notice', () => {
  const line = `${'a'.repeat(120)}\n`;
  const huge = line.repeat(700); // > 84 KiB
  const res = truncateApprovalPayload(huge, APPROVAL_PAYLOAD_MAX_BYTES);
  assert.equal(res.truncated, true);
  assert.ok(res.omittedBytes > 0);
  assert.ok(res.omittedLines > 0);
  assert.ok(res.text.includes('已省略'));
  assert.ok(res.text.includes('64 KiB'));
});

test('adjacent 2+ settled approvals collapse into a single summary entry and allow_once omits normal status', () => {
  assert.equal(formatSettledOutcomeLabel('allow_once'), null);
  assert.equal(formatSettledOutcomeLabel('denied'), '已拒绝');
  assert.equal(formatSettledOutcomeLabel('failed'), '失败');

  const collapsed = collapseAdjacentSettledApprovals([
    { id: 'a1', title: '写入文件 A', outcome: 'allow_once' },
    { id: 'a2', title: '写入文件 B', outcome: 'allow_once' },
    { id: 'a3', title: '执行脚本 C', outcome: 'denied' },
    { id: 'a4', title: '更新表 D', outcome: 'allow_once' },
  ]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].kind, 'group');
  if (collapsed[0].kind === 'group') {
    assert.equal(collapsed[0].items.length, 4);
    assert.equal(collapsed[0].headline, '已执行 4 项审批操作');
    assert.equal(collapsed[0].summaryOutcome, 'denied');
    assert.equal(collapsed[0].summaryStatusLabel, '已拒绝');
  }
});

test('double-Esc stops streaming within 500ms and is blocked while overlays are open or repeating', () => {
  const esc = createDoubleEscController(500);

  // Blocked while an overlay/dialog/popover is open
  assert.equal(
    esc.handleEscape({ nowMs: 1000, isStreaming: true, hasBlockingOverlay: true }),
    'ignored',
  );
  assert.equal(
    esc.handleEscape({ nowMs: 1100, isStreaming: true, hasBlockingOverlay: true }),
    'ignored',
  );

  // First Esc arms; key-repeat is ignored
  assert.equal(
    esc.handleEscape({ nowMs: 2000, isStreaming: true, hasBlockingOverlay: false }),
    'armed',
  );
  assert.equal(
    esc.handleEscape({ nowMs: 2100, isStreaming: true, hasBlockingOverlay: false, repeat: true }),
    'ignored',
  );
  // Second Esc within 500ms stops generation
  assert.equal(
    esc.handleEscape({ nowMs: 2450, isStreaming: true, hasBlockingOverlay: false }),
    'stop',
  );

  // Second Esc after >500ms re-arms instead of stopping
  assert.equal(
    esc.handleEscape({ nowMs: 3000, isStreaming: true, hasBlockingOverlay: false }),
    'armed',
  );
  assert.equal(
    esc.handleEscape({ nowMs: 3600, isStreaming: true, hasBlockingOverlay: false }),
    'armed',
  );
});

test('useSmartScrollAnchor 12px threshold, >1px upward yield, history offsetTop & toggled row protection', () => {
  assert.equal(DEFAULT_SCROLL_THRESHOLD_PX, 12);
  assert.equal(
    computeScrollAnchorMode({ scrollTop: 888, scrollHeight: 1500, clientHeight: 600 }),
    'pinned',
  );
  assert.equal(
    computeScrollAnchorMode({ scrollTop: 887, scrollHeight: 1500, clientHeight: 600 }),
    'detached',
  );

  // Upward scroll > 1px immediately yields even near bottom
  assert.equal(
    resolveScrollYieldState({
      currentMode: 'pinned',
      lastScrollTop: 898,
      scrollTop: 895,
      scrollHeight: 1500,
      clientHeight: 600,
      programmatic: false,
    }),
    'detached',
  );

  // Programmatic scroll never detaches
  assert.equal(
    resolveScrollYieldState({
      currentMode: 'pinned',
      lastScrollTop: 900,
      scrollTop: 850,
      scrollHeight: 1500,
      clientHeight: 600,
      programmatic: true,
    }),
    'pinned',
  );

  // History prepend offsetTop compensation
  assert.equal(computeHistoryPrependCompensation(40, 540, 10), 510);

  // Toggled tall row top-edge clamp
  assert.equal(computeToggledRowMaxScrollTop(420, 8), 412);
});

test('smart paste routes image+text to text and isolates drafts per target key', () => {
  assert.equal(classifyClipboardPaste({ hasImage: true, hasPlainText: true }), 'text');
  assert.equal(classifyClipboardPaste({ hasImage: true, hasPlainText: false }), 'image');

  const store = new ComposerDraftStore();
  store.set('conv-1', '草稿 A');
  store.set('conv-2', '草稿 B');
  assert.equal(store.get('conv-1'), '草稿 A');
  assert.equal(store.get('conv-2'), '草稿 B');
});
