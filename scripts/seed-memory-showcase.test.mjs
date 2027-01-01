import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MEMORY_SHOWCASE_CONSTANTS,
  buildDryRunSummary,
  buildMemoryShowcaseEntries,
  buildPersonalDreamTriggerPayload,
  buildShowcaseChatMessage,
  buildTeamHitlDreamTriggerPayload,
  parseArgs,
  seedMemoryShowcase,
} from './seed-memory-showcase.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'seed-memory-showcase.mjs');
const EMOJI_RE =
  /[\p{Extended_Pictographic}\u{1F517}\u{2606}\u{2605}\u{263A}\u{1F5BC}\u{2610}\u{275D}\u{2715}\u{22EE}]/u;

/**
 * Stateful in-memory FDBase mock server covering Memory Hub P1/P2 endpoints:
 * - Auth / setup bootstrap & Spaces
 * - Memory ingest (with synthetic secret redaction & strict policy 422), list, CAS PATCH
 * - M1 policy GET/PUT & builtin templates
 * - M2/M3 plugins PATCH, dream-runs GET/trigger (personal completed + team pending HITL)
 * - M4 workspace/memory-projection (memory/MEMORY.md + memory/topics/*.md)
 * - Chat conversations & messages/stream
 * - E4 search-history, E5 forget-subject (SHA-256 RTBF proof), E7 5 North-Star metrics
 * - M3 preference-opt-in GET
 */
function createMockMemoryServer({ initialized = true, failMode = null } = {}) {
  let idSeq = 1;
  const nextId = (prefix) => `${prefix}-${String(idSeq++).padStart(4, '0')}`;

  const state = {
    initialized,
    user: {
      id: 'user-0001',
      email: 'owner@fdbase.test',
      display_name: '记忆中枢负责人',
      role: 'owner',
    },
    org: { id: 'org-0001', slug: 'fdbase', name: 'FDBase Org' },
    spaces: initialized
      ? [
          {
            id: 'space-0001',
            name: '默认空间',
            slug: 'default',
            is_default: true,
          },
        ]
      : [],
    pluginsEnabled: new Map([
      ['core.memory_dreamer', false],
      ['core.gitkb', false],
    ]),
    policyBySpace: new Map(),
    entries: [],
    dreamRuns: [],
    conversations: [],
    messagesByConv: new Map(),
    optInEnabled: false,
    calls: [],
  };

  function jsonResponse(status, payload) {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
    };
  }

  function redactContent(text) {
    const tokenRe = /sk-proj-[A-Za-z0-9_-]{16,}/g;
    let count = 0;
    const redacted = text.replace(tokenRe, () => {
      count += 1;
      return '[REDACTED:openai_api_key]';
    });
    return { text: redacted, count };
  }

  function getPolicy(spaceId) {
    const slug = state.policyBySpace.get(spaceId) || 'memory-default-personal';
    const templates =
      failMode === 'missing-policy-template'
        ? [{ slug: 'memory-default-personal', title: 'Personal Default' }]
        : [
            { slug: 'memory-default-personal', title: 'Personal Default' },
            { slug: 'memory-enterprise-strict', title: 'Enterprise Strict' },
          ];
    return {
      space_id: spaceId,
      policy_slug: slug,
      require_source_uri: slug === 'memory-enterprise-strict',
      write_mode: slug === 'memory-enterprise-strict' ? 'hitl_batch' : 'auto',
      builtin_templates: templates,
    };
  }

  async function fetchImpl(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    const route = parsed.pathname;
    state.calls.push({ method, route, query: parsed.search });

    const body =
      typeof init.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : null;

    // Auth & setup
    if (method === 'GET' && route === '/api/v1/setup/status') {
      return jsonResponse(200, { initialized: state.initialized, site_name: 'FDBase Test' });
    }
    if (method === 'POST' && route === '/api/v1/setup/init') {
      state.initialized = true;
      const defaultSpace = {
        id: nextId('space'),
        name: body.default_space_name,
        slug: 'memory-showcase',
        is_default: true,
      };
      state.spaces.push(defaultSpace);
      return jsonResponse(201, {
        token: 'setup-jwt-token',
        user: state.user,
        org: state.org,
        default_space: defaultSpace,
      });
    }
    if (method === 'POST' && route === '/api/v1/auth/login') {
      return jsonResponse(200, {
        token: 'login-jwt-token',
        user: state.user,
        org: state.org,
      });
    }
    if (method === 'GET' && route === '/api/v1/auth/me') {
      return jsonResponse(200, { user: state.user, org: state.org });
    }

    // Spaces
    if (method === 'GET' && route === '/api/v1/spaces') {
      return jsonResponse(200, state.spaces);
    }
    if (method === 'POST' && route === '/api/v1/spaces') {
      const space = {
        id: nextId('space'),
        name: body.name,
        description: body.description || '',
      };
      state.spaces.push(space);
      return jsonResponse(201, space);
    }

    // Plugins
    if (method === 'PATCH' && route === '/api/v1/plugins') {
      state.pluginsEnabled.set(body.plugin_id, Boolean(body.enabled));
      return jsonResponse(200, {
        id: body.plugin_id,
        enabled: Boolean(body.enabled),
      });
    }

    // M1 Policy
    const policyMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/policy$/.exec(route);
    if (policyMatch) {
      const spaceId = policyMatch[1];
      if (method === 'GET') {
        return jsonResponse(200, getPolicy(spaceId));
      }
      if (method === 'PUT') {
        state.policyBySpace.set(spaceId, body.policy_slug);
        return jsonResponse(200, getPolicy(spaceId));
      }
    }

    // Memory list / ingest / CAS patch
    const memListMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory$/.exec(route);
    if (method === 'GET' && memListMatch) {
      const spaceId = memListMatch[1];
      return jsonResponse(
        200,
        state.entries.filter((e) => e.space_id === spaceId && !e.forgotten),
      );
    }

    const memIngestMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/ingest$/.exec(route);
    if (method === 'POST' && memIngestMatch) {
      const spaceId = memIngestMatch[1];
      const policy = getPolicy(spaceId);
      if (
        policy.require_source_uri &&
        (!body.source_uri || String(body.source_uri).trim() === '') &&
        failMode !== 'skip-strict-422'
      ) {
        return jsonResponse(422, { error: 'source_uri is required by memory-enterprise-strict' });
      }
      const { text, count } =
        failMode === 'no-redaction' ? { text: body.content, count: 0 } : redactContent(body.content);
      const entry = {
        id: nextId('mem'),
        org_id: state.org.id,
        space_id: spaceId,
        provider_id: 'builtin.space',
        strategy_skill_slug: policy.policy_slug,
        kind: body.kind || 'fact',
        tier: body.tier || 'cold_note',
        topic_path: body.topic_path || '',
        summary_line: body.summary_line || '',
        content_fingerprint: crypto.createHash('sha256').update(text).digest('hex'),
        author_kind: body.author_kind || 'user',
        token_estimate: Math.max(1, Math.ceil(text.length / 4)),
        redaction_count: count,
        version_rev: 1,
        content: text,
        source_uri: body.source_uri || '',
        source_label: body.source_label || '',
        tags: Array.isArray(body.tags) ? [...body.tags] : [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        forgotten: false,
      };
      state.entries.push(entry);
      return jsonResponse(201, entry);
    }

    const memPatchMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/([^/]+)$/.exec(route);
    if (method === 'PATCH' && memPatchMatch) {
      const [, spaceId, entryId] = memPatchMatch;
      const entry = state.entries.find(
        (e) => e.space_id === spaceId && e.id === entryId && !e.forgotten,
      );
      if (!entry) return jsonResponse(404, { error: 'entry not found' });
      if (body.expected_rev !== undefined && body.expected_rev !== entry.version_rev) {
        return jsonResponse(409, {
          error: 'version conflict',
          expected_rev: body.expected_rev,
          current_rev: entry.version_rev,
          latest: entry,
        });
      }
      if (body.content !== undefined) entry.content = body.content;
      if (body.summary_line !== undefined) entry.summary_line = body.summary_line;
      if (body.tags !== undefined) entry.tags = [...body.tags];
      entry.version_rev += 1;
      entry.updated_at = new Date().toISOString();
      return jsonResponse(200, entry);
    }

    // M2/M3 Dream runs
    const dreamListMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/dream-runs$/.exec(route);
    if (method === 'GET' && dreamListMatch) {
      const spaceId = dreamListMatch[1];
      return jsonResponse(
        200,
        state.dreamRuns.filter((r) => r.space_id === spaceId),
      );
    }

    const dreamTriggerMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/dream-runs\/trigger$/.exec(
      route,
    );
    if (method === 'POST' && dreamTriggerMatch) {
      const spaceId = dreamTriggerMatch[1];
      if (!state.pluginsEnabled.get('core.memory_dreamer')) {
        return jsonResponse(200, {
          skipped: true,
          skip_reason: 'core.memory_dreamer disabled',
          llm_calls: 0,
          approval_id: null,
          sanitize_stats: null,
          run: null,
        });
      }
      const runId = nextId('drun');
      const isTeam = body.governance_tier === 'team_shared';
      const approvalId = isTeam ? nextId('appr') : null;
      const proposals = (body.proposals || []).map((p) => ({
        id: nextId('dprop'),
        run_id: runId,
        action: p.action,
        target_entry_id: p.target_entry_id ?? null,
        content: p.content,
        summary_line: p.summary_line,
        kind: p.kind,
        tier: p.tier,
        topic_path: p.topic_path,
        source_uri: p.source_uri,
        verbatim_quote: p.verbatim_quote,
        status: isTeam ? 'pending_approval' : 'applied',
        reason: null,
      }));
      const run = {
        id: runId,
        space_id: spaceId,
        trigger_reason: body.trigger_reason || 'manual',
        status: isTeam ? 'pending_approval' : 'completed',
        created_at: new Date().toISOString(),
        finished_at: isTeam ? null : new Date().toISOString(),
        applied_count: isTeam ? 0 : proposals.length,
        proposed_count: proposals.length,
        rejected_count: 0,
        trip_reason: null,
        approval_id: approvalId,
        undo_applied_at: null,
        proposals,
      };
      state.dreamRuns.push(run);

      const turnsText = (body.evidence_turns || []).map((t) => t.content).join('\n');
      const sanitizeStats = {
        turns_total: (body.evidence_turns || []).length,
        turns_dropped: 0,
        code_blocks_stripped: (turnsText.match(/```/g) || []).length >= 2 ? 1 : 0,
        quoted_lines_stripped: /^>/m.test(turnsText) ? 1 : 0,
        long_blocks_stripped: 0,
        cleaned_evidence_chars: turnsText.length,
      };
      return jsonResponse(200, {
        skipped: false,
        skip_reason: null,
        llm_calls: 0,
        approval_id: approvalId,
        sanitize_stats: sanitizeStats,
        run,
      });
    }

    // M4 Obsidian projection
    const projMatch = /^\/api\/v1\/spaces\/([^/]+)\/workspace\/memory-projection$/.exec(route);
    if (method === 'GET' && projMatch) {
      const spaceId = projMatch[1];
      if (failMode === 'empty-projection') {
        return jsonResponse(200, { nodes: [] });
      }
      const active = state.entries.filter((e) => e.space_id === spaceId && !e.forgotten);
      const nodes = [];
      if (active.some((e) => e.tier === 'hot_index')) {
        nodes.push({
          id: nextId('vnode'),
          space_id: spaceId,
          node_kind: 'memory_projection_file',
          title_cache: 'MEMORY.md',
          target_uri: `fdb://${spaceId}/memory-projection/memory/MEMORY.md`,
        });
      }
      const coldTopics = [
        ...new Set(active.filter((e) => e.tier === 'cold_note').map((e) => e.topic_path)),
      ];
      for (const topic of coldTopics) {
        nodes.push({
          id: nextId('vnode'),
          space_id: spaceId,
          node_kind: 'memory_projection_file',
          title_cache: `${topic}.md`,
          target_uri: `fdb://${spaceId}/memory-projection/memory/topics/${topic}.md`,
        });
      }
      return jsonResponse(200, { nodes });
    }

    // Chat conversations & messages
    if (method === 'GET' && route === '/api/v1/conversations') {
      const spaceId = parsed.searchParams.get('space_id');
      return jsonResponse(
        200,
        state.conversations.filter((c) => !spaceId || c.space_id === spaceId),
      );
    }
    if (method === 'POST' && route === '/api/v1/conversations') {
      const conv = {
        id: nextId('conv'),
        space_id: body.space_id,
        title: body.title || 'Untitled',
      };
      state.conversations.push(conv);
      state.messagesByConv.set(conv.id, []);
      return jsonResponse(201, conv);
    }
    const msgsMatch = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(route);
    if (method === 'GET' && msgsMatch) {
      return jsonResponse(200, state.messagesByConv.get(msgsMatch[1]) || []);
    }
    const msgStreamMatch = /^\/api\/v1\/conversations\/([^/]+)\/messages\/stream$/.exec(route);
    if (method === 'POST' && msgStreamMatch) {
      const convId = msgStreamMatch[1];
      const list = state.messagesByConv.get(convId) || [];
      const msg = {
        id: nextId('msg'),
        conversation_id: convId,
        role: 'user',
        author_name: state.user.display_name,
        content: body.content,
        created_at: new Date().toISOString(),
      };
      list.push(msg);
      state.messagesByConv.set(convId, list);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        text: async () => 'event: chat\ndata: {"type":"done"}\n\n',
      };
    }

    // E4 search-history
    const searchHistMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/search-history$/.exec(route);
    if (method === 'POST' && searchHistMatch) {
      const spaceId = searchHistMatch[1];
      const kw = String(body.keyword || '').toLowerCase();
      const snippets = [];
      for (const conv of state.conversations.filter((c) => c.space_id === spaceId)) {
        if (body.conversation_id && conv.id !== body.conversation_id) continue;
        for (const msg of state.messagesByConv.get(conv.id) || []) {
          if (!kw || msg.content.toLowerCase().includes(kw)) {
            snippets.push({
              message_id: msg.id,
              conversation_id: conv.id,
              role: msg.role,
              author_name: msg.author_name,
              snippet: msg.content.slice(0, 120),
              source_uri: `fdb://${spaceId}/chat/message/${msg.id}`,
              created_at: msg.created_at,
            });
          }
        }
      }
      return jsonResponse(200, { snippets, total: snippets.length });
    }

    // E5 forget-subject (RTBF)
    const forgetSubjMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/forget-subject$/.exec(route);
    if (method === 'POST' && forgetSubjMatch) {
      const spaceId = forgetSubjMatch[1];
      const needle = String(body.subject_identifier || '').toLowerCase();
      let purged = 0;
      for (const entry of state.entries) {
        if (
          entry.space_id === spaceId &&
          !entry.forgotten &&
          entry.content.toLowerCase().includes(needle)
        ) {
          entry.forgotten = true;
          purged += 1;
        }
      }
      const checksum =
        failMode === 'bad-rtbf-checksum'
          ? 'invalid'
          : crypto
              .createHash('sha256')
              .update(`${spaceId}:${body.subject_identifier}:${purged}`)
              .digest('hex');
      return jsonResponse(200, {
        schema_version: 1,
        proof_id: nextId('rtbf'),
        org_id: state.org.id,
        space_id: spaceId,
        subject_identifier: body.subject_identifier,
        operator_id: state.user.id,
        window_start: new Date().toISOString(),
        window_end: new Date().toISOString(),
        generated_at: new Date().toISOString(),
        purged_entry_count: purged,
        purged_version_count: purged,
        tombstone_fingerprint_count: purged,
        tombstone_fingerprints_digest: checksum,
        sha256_checksum: checksum,
      });
    }

    // E7 metrics
    const metricsMatch = /^\/api\/v1\/spaces\/([^/]+)\/memory\/metrics$/.exec(route);
    if (method === 'GET' && metricsMatch) {
      return jsonResponse(200, {
        recall_top5_hit_rate: 0.92,
        follow_up_reask_rate: 0.06,
        prewrite_false_reject_rate: 0.01,
        avg_hot_tier_utilization: 0.42,
        max_hot_tier_utilization: 0.42,
        hot_tier_over_cap_spaces: 0,
        hot_tier_truncation_events: 0,
        prompt_cache_hit_rate: 0.87,
        dream_proposal_acceptance_rate: 0.75,
        dream_run_undo_rate: 0.0,
      });
    }

    // M3 preference-opt-in
    if (method === 'GET' && route === '/api/v1/me/memory/preference-opt-in') {
      return jsonResponse(200, {
        opt_in_enabled: state.optInEnabled,
        allowed_kind: 'preference',
        updated_at: null,
      });
    }

    return jsonResponse(404, { error: `Unhandled mock route: ${method} ${route}` });
  }

  return { state, fetchImpl };
}

test('parseArgs handles all CLI flags and env fallbacks without hardcoded credentials', () => {
  const opts = parseArgs(
    [
      '--api-url',
      'http://127.0.0.1:18089/',
      '--email',
      'dev@example.com',
      '--password',
      'test-pass',
      '--space-id',
      'space-99',
      '--dry-run',
      '--verify',
      '--json',
    ],
    {},
  );
  assert.equal(opts.apiUrl, 'http://127.0.0.1:18089');
  assert.equal(opts.email, 'dev@example.com');
  assert.equal(opts.password, 'test-pass');
  assert.equal(opts.spaceId, 'space-99');
  assert.equal(opts.dryRun, true);
  assert.equal(opts.verify, true);
  assert.equal(opts.json, true);

  const defaults = parseArgs([], {});
  assert.equal(defaults.apiUrl, 'http://127.0.0.1:8080');
  assert.equal(defaults.token, '');
  assert.equal(defaults.email, '');
  assert.equal(defaults.password, '');
  assert.equal(defaults.json, false);
});

test('dry-run outputs full memory showcase plan with zero HTTP calls and zero Emoji', async () => {
  let fetchCalled = false;
  const result = await seedMemoryShowcase(
    { apiUrl: 'http://127.0.0.1:8080', dryRun: true, verify: true },
    {
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('fetch must not be called in --dry-run');
      },
    },
  );
  assert.equal(fetchCalled, false);
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.entry_count, 12);
  assert.equal(result.plan.tier_counts.hot_index, 4);
  assert.equal(result.plan.tier_counts.cold_note, 8);
  assert.equal(result.plan.pinned_count >= 1, true);
  assert.equal(result.plan.cas_v2_count >= 1, true);
  assert.equal(result.plan.redaction_sample_count, 1);
  assert.equal(result.plan.stale_demo_count >= 2, true);

  for (const kind of MEMORY_SHOWCASE_CONSTANTS.requiredKinds) {
    assert.ok(result.plan.kind_counts[kind] >= 1, `missing kind ${kind}`);
  }
  for (const topic of MEMORY_SHOWCASE_CONSTANTS.requiredTopicPaths) {
    assert.ok(result.plan.topic_paths.includes(topic), `missing topic_path ${topic}`);
  }

  // Zero Emoji across all generated payloads
  const combined = JSON.stringify({
    result,
    entries: buildMemoryShowcaseEntries('sp-1'),
    personalDream: buildPersonalDreamTriggerPayload('sp-1'),
    teamDream: buildTeamHitlDreamTriggerPayload('sp-1'),
    msg: buildShowcaseChatMessage({ spaceId: 'sp-1', anchorEntryId: 'mem-1' }),
  });
  assert.equal(EMOJI_RE.test(combined), false, 'Memory showcase payloads must contain ZERO Emoji');

  // CLI subprocess invocation with --dry-run --json
  const cliOut = execFileSync(process.execPath, [SCRIPT_PATH, '--dry-run', '--json'], {
    encoding: 'utf8',
  });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.mode, 'dry-run');
  assert.equal(cliJson.entry_count, 12);
});

test('full seeding + --verify passes all M1/M2/M3/M4/E4/E5/E7 assertions and is strictly idempotent', async () => {
  const mock = createMockMemoryServer({ initialized: true });
  const opts = parseArgs(
    ['--api-url', 'http://127.0.0.1:18089', '--token', 'test-jwt', '--verify', '--json'],
    {},
  );

  // First run: creates showcase space, 12 entries, CAS v2, redaction, dream runs, conversation, and verifies all
  const first = await seedMemoryShowcase(opts, { fetchImpl: mock.fetchImpl });
  assert.equal(first.mode, 'live');
  assert.equal(first.space_name, MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName);
  assert.equal(first.entry_count, 12);
  assert.equal(first.dream_run_ids.length, 2);
  assert.ok(first.approval_id);
  assert.ok(first.conversation_id);
  assert.ok(first.metrics);
  assert.equal(first.verification.passed, true);
  assert.equal(first.verification.checks.length, 5);

  // Policy must be restored to memory-default-personal after strict 422 check
  assert.equal(mock.state.policyBySpace.get(first.space_id), 'memory-default-personal');

  // Main showcase entries remain intact after ephemeral RTBF purge
  const activeEntriesAfterFirst = mock.state.entries.filter(
    (e) => e.space_id === first.space_id && !e.forgotten,
  );
  assert.equal(activeEntriesAfterFirst.length, 12);

  // Redaction entry was automatically masked
  const redacted = activeEntriesAfterFirst.find((e) => e.id === first.details.redacted_entry_id);
  assert.ok(redacted);
  assert.ok(redacted.redaction_count > 0);
  assert.match(redacted.content, /\[REDACTED:openai_api_key\]/);

  // CAS entry is at v2
  const casEntry = activeEntriesAfterFirst.find((e) => e.id === first.details.cas_entry_id);
  assert.ok(casEntry);
  assert.equal(casEntry.version_rev, 2);

  // Team HITL dream run remains pending_approval with 3 verbatim-quoted proposals
  const teamRun = mock.state.dreamRuns.find((r) => r.id === first.dream_run_ids[1]);
  assert.equal(teamRun.status, 'pending_approval');
  assert.equal(teamRun.proposals.length, 3);
  assert.ok(teamRun.proposals.every((p) => p.verbatim_quote.length > 0));

  // Second run: strictly idempotent (zero duplicate spaces, entries, CAS bumps, dream runs, or conversations)
  const second = await seedMemoryShowcase(opts, { fetchImpl: mock.fetchImpl });
  assert.equal(second.verification.passed, true);
  assert.equal(second.space_id, first.space_id);
  assert.equal(second.conversation_id, first.conversation_id);
  assert.deepEqual(second.dream_run_ids, first.dream_run_ids);
  assert.equal(second.approval_id, first.approval_id);
  assert.equal(second.details.created_entries, 0);
  assert.equal(second.details.reused_entries, 12);
  assert.equal(second.details.cas_updated_entries, 0);

  const activeEntriesAfterSecond = mock.state.entries.filter(
    (e) => e.space_id === second.space_id && !e.forgotten,
  );
  assert.equal(activeEntriesAfterSecond.length, 12);
  assert.equal(
    activeEntriesAfterSecond.find((e) => e.id === second.details.cas_entry_id).version_rev,
    2,
  );
  assert.equal(mock.state.dreamRuns.length, 2);
  assert.equal(mock.state.conversations.length, 1);
  assert.equal(mock.state.messagesByConv.get(second.conversation_id).length, 1);
});

test('auto-initializes uninitialized local dev server via /api/v1/setup/init', async () => {
  const mock = createMockMemoryServer({ initialized: false });
  const opts = parseArgs(['--api-url', 'http://127.0.0.1:18089', '--verify'], {});

  const result = await seedMemoryShowcase(opts, { fetchImpl: mock.fetchImpl });
  assert.equal(result.auth_method, 'setup-init');
  assert.equal(result.space_name, MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName);
  assert.equal(result.verification.passed, true);
});

test('--verify fails loudly when backend invariants are violated', async () => {
  const cases = [
    { failMode: 'missing-policy-template', expected: /missing builtin template 'memory-enterprise-strict'/ },
    { failMode: 'skip-strict-422', expected: /expected HTTP 422 for missing source_uri/ },
    { failMode: 'no-redaction', expected: /redaction_count > 0/ },
    { failMode: 'empty-projection', expected: /memory-projection missing memory\/MEMORY\.md/ },
    { failMode: 'bad-rtbf-checksum', expected: /invalid RTBF proof/ },
  ];

  for (const tc of cases) {
    const mock = createMockMemoryServer({ initialized: true, failMode: tc.failMode });
    const opts = parseArgs(['--token', 'test-jwt', '--verify'], {});
    await assert.rejects(
      () => seedMemoryShowcase(opts, { fetchImpl: mock.fetchImpl }),
      tc.expected,
    );
  }
});

test('buildDryRunSummary returns required top-level JSON summary keys', () => {
  const summary = buildDryRunSummary({});
  for (const key of [
    'space_id',
    'conversation_id',
    'entry_count',
    'dream_run_ids',
    'approval_id',
    'metrics',
  ]) {
    assert.ok(key in summary, `missing top-level summary key '${key}'`);
  }
});
