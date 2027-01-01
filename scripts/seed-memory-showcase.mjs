#!/usr/bin/env node
/**
 * FDBase Memory Hub Showcase Seeder & E2E Verifier (ADR-0006 P1/P2).
 *
 * Pure Node 20+ ESM, zero external dependencies, built-in fetch only, zero hardcoded credentials.
 *
 * Usage:
 *   node scripts/seed-memory-showcase.mjs --dry-run
 *   node scripts/seed-memory-showcase.mjs --api-url http://127.0.0.1:8080 --token <jwt> --verify --json
 *   node scripts/seed-memory-showcase.mjs --api-url http://127.0.0.1:8080 --email <e> --password <p> --verify
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MEMORY_SHOWCASE_CONSTANTS = Object.freeze({
  defaultApiUrl: 'http://127.0.0.1:8080',
  defaultSpaceName: 'FDBase 记忆中枢体验空间',
  defaultSpaceDescription:
    'ADR-0006 分层记忆中枢、SKILL.md 策略、Dream 梦境治理、Obsidian 投影与 RTBF 合规端到端体验空间',
  conversationTitle: '记忆中枢联调演示会话',
  personalDreamReason: 'showcase_personal_dream',
  teamHitlDreamReason: 'showcase_team_hitl_dream',
  builtinPolicySlugs: Object.freeze(['memory-default-personal', 'memory-enterprise-strict']),
  requiredTopicPaths: Object.freeze([
    'architecture/pg17',
    'architecture/memory',
    'ops/backup',
    'team/release',
    'product/tone-ui',
    'legacy/rag',
  ]),
  requiredKinds: Object.freeze(['fact', 'preference', 'decision', 'procedure', 'episode']),
});

const USAGE_TEXT = `Usage: node scripts/seed-memory-showcase.mjs [options]

Options:
  --api-url <url>           Target FDBase server base URL (default: http://127.0.0.1:8080)
  --token <jwt>             Bearer JWT or API token (or env FDBASE_TOKEN)
  --email <email>           Login / setup admin email (or env FDBASE_EMAIL)
  --password <password>     Login / setup admin password (or env FDBASE_PASSWORD)
  --bootstrap-token <tok>   Local desktop bootstrap token (or env FDBASE_BOOTSTRAP_TOKEN)
  --space-id <uuid>         Target space UUID (default: reuse or create showcase space)
  --dry-run                 Print full showcase plan summary without HTTP calls
  --verify                  Run full M1/M2/M3/M4/E4/E5/E7 API assertions after seeding
  --json                    Emit compact structured JSON summary to stdout
  -h, --help                Show this help message
`;

/**
 * Parses CLI flags with environment variable fallbacks. Never uses hardcoded credentials.
 */
export function parseArgs(argv = [], env = process.env) {
  const opts = {
    apiUrl: env.FDBASE_API_URL || MEMORY_SHOWCASE_CONSTANTS.defaultApiUrl,
    token: env.FDBASE_TOKEN || '',
    email: env.FDBASE_EMAIL || '',
    password: env.FDBASE_PASSWORD || '',
    bootstrapToken: env.FDBASE_BOOTSTRAP_TOKEN || '',
    spaceId: env.FDBASE_SPACE_ID || '',
    dryRun: false,
    verify: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--api-url' && argv[i + 1]) {
      opts.apiUrl = argv[++i];
    } else if (arg.startsWith('--api-url=')) {
      opts.apiUrl = arg.slice('--api-url='.length);
    } else if (arg === '--token' && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg.startsWith('--token=')) {
      opts.token = arg.slice('--token='.length);
    } else if (arg === '--email' && argv[i + 1]) {
      opts.email = argv[++i];
    } else if (arg.startsWith('--email=')) {
      opts.email = arg.slice('--email='.length);
    } else if (arg === '--password' && argv[i + 1]) {
      opts.password = argv[++i];
    } else if (arg.startsWith('--password=')) {
      opts.password = arg.slice('--password='.length);
    } else if (arg === '--bootstrap-token' && argv[i + 1]) {
      opts.bootstrapToken = argv[++i];
    } else if (arg.startsWith('--bootstrap-token=')) {
      opts.bootstrapToken = arg.slice('--bootstrap-token='.length);
    } else if (arg === '--space-id' && argv[i + 1]) {
      opts.spaceId = argv[++i];
    } else if (arg.startsWith('--space-id=')) {
      opts.spaceId = arg.slice('--space-id='.length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  opts.apiUrl = opts.apiUrl.replace(/\/+$/, '');
  return opts;
}

/**
 * Constructs a synthetic non-real test token string that triggers the backend redactor
 * (`[REDACTED:openai_api_key]`) without embedding a real credential.
 */
function buildSyntheticRedactionSampleToken() {
  return ['sk', 'proj', 'SyntheticDemoToken00000000000000000001'].join('-');
}

/**
 * Returns 12 realistic bilingual showcase memory entries:
 * - 4 hot_index + 8 cold_note
 * - All 5 kinds: fact, preference, decision, procedure, episode
 * - All 6 topic_paths: architecture/pg17, architecture/memory, ops/backup,
 *   team/release, product/tone-ui, legacy/rag
 * - Pinned entries (`pinned` tag)
 * - CAS v1 -> v2 revision entries (`casUpdateV2`)
 * - 1 synthetic secret redaction entry (`expectRedaction: true`)
 * - 2 stale-marked demo entries (`staleDemo: true`)
 */
export function buildMemoryShowcaseEntries(spaceId) {
  const syntheticToken = buildSyntheticRedactionSampleToken();

  return [
    // ---- 4 hot_index entries ----
    {
      key: 'pg17-single-ssot',
      kind: 'decision',
      tier: 'hot_index',
      topic_path: 'architecture/pg17',
      summary_line: 'PG17 单引擎真源（零 SQLite）',
      content:
        'ADR-0002 v1：FDBase 服务端坚持 PostgreSQL 17 单引擎存储，禁止引入 SQLite 双引擎。',
      casUpdateV2: {
        summary_line: 'PG17 单引擎真源（零 SQLite / 零前端 Wasm）',
        content:
          'ADR-0002 v2（CAS 修订）：FDBase 服务端严格坚持 PostgreSQL 17 单引擎真源，禁止任何 SQLite / libsqlite3 依赖与前端 Wasm 状态镜像，所有记忆版本与审计流均落地 PG17。',
        tags: ['pinned', 'architecture', 'pg17', 'ssot', 'v2'],
      },
      source_uri: `fdb://${spaceId}/kb/doc/adr-0002-pg17-ssot`,
      source_label: 'ADR-0002 架构宪法',
      tags: ['pinned', 'architecture', 'pg17', 'ssot'],
      author_kind: 'user',
      pinned: true,
    },
    {
      key: 'memory-tiered-hub',
      kind: 'fact',
      tier: 'hot_index',
      topic_path: 'architecture/memory',
      summary_line: 'ADR-0006 热冷双层记忆中枢预算',
      content:
        'MemoryHub 采用 hot_index（默认 1200 tokens 硬预算）与 cold_note（按 topic_path 分片检索）双层架构，召回时优先注入热层索引并按需下钻冷层笔记。',
      source_uri: `fdb://${spaceId}/kb/doc/adr-0006-memory-hub`,
      source_label: 'ADR-0006 记忆中枢设计',
      tags: ['pinned', 'architecture', 'memory', 'tiered'],
      author_kind: 'user',
      pinned: true,
    },
    {
      key: 'tone-ui-preference',
      kind: 'preference',
      tier: 'hot_index',
      topic_path: 'product/tone-ui',
      summary_line: '单色 ToneIcon 规范与简洁中文要点风格',
      content:
        '桌面端与网页端统一使用单色 ToneIcon（零彩色 Emoji 图标），技术方案与评审回复优先使用结构化中文要点并附可追溯 fdb:// 引用。',
      source_uri: `fdb://${spaceId}/kb/doc/visual-language`,
      source_label: 'Visual Language 规范',
      tags: ['preference', 'tone-ui', 'design'],
      author_kind: 'user',
      pinned: false,
    },
    {
      key: 'release-cadence-decision',
      kind: 'decision',
      tier: 'hot_index',
      topic_path: 'team/release',
      summary_line: '每周三 16:00 固定发版与增量门禁',
      content:
        '团队约定每周三 16:00 (UTC+8) 执行主干发版窗口，合并前必须通过 make smart-fast 增量门禁与零警告 Clippy 检查。',
      source_uri: `fdb://${spaceId}/meeting/weekly-release-sync`,
      source_label: '周例会发版决议',
      tags: ['team', 'release', 'cadence'],
      author_kind: 'agent_hitl',
      pinned: false,
    },

    // ---- 8 cold_note entries ----
    {
      key: 'pg17-backup-procedure',
      kind: 'procedure',
      tier: 'cold_note',
      topic_path: 'ops/backup',
      summary_line: 'PG17 夜间 WAL 增量归档与恢复演练 SOP',
      content:
        '每晚 23:00 触发 pg_basebackup + WAL 归档至加密对象存储；每月第一个周五执行 PITR 时间点恢复演练并核验校验和。',
      source_uri: `fdb://${spaceId}/kb/doc/ops-pg17-backup-sop`,
      source_label: '运维备份手册',
      tags: ['ops', 'backup', 'pg17', 'sop'],
      author_kind: 'user',
      pinned: false,
    },
    {
      key: 'memory-cas-projection',
      kind: 'fact',
      tier: 'cold_note',
      topic_path: 'architecture/memory',
      summary_line: 'Obsidian 投影只读渲染与 CAS 写回保护',
      content:
        'core.gitkb 与 core.workspace 将活跃记忆投影为 memory/MEMORY.md 与 memory/topics/<topic>.md；外部编辑写回必须携带 expected_rev，版本冲突时返回 HTTP 409 MemoryConflictBody。',
      source_uri: `fdb://${spaceId}/kb/doc/adr-0006-obsidian-projection`,
      source_label: 'M4 投影写回契约',
      tags: ['architecture', 'memory', 'obsidian', 'cas'],
      author_kind: 'user',
      pinned: false,
    },
    {
      key: 'release-hotfix-procedure',
      kind: 'procedure',
      tier: 'cold_note',
      topic_path: 'team/release',
      summary_line: 'P0 线上故障热修复与回滚流程',
      content:
        '1) 从最新 release tag 拉出 hotfix 分支；2) 补充回归单测并执行反向验证；3) 通过双人评审后发布补丁包并同步更新 docs/STATUS.md。',
      source_uri: `fdb://${spaceId}/kb/doc/release-hotfix-sop`,
      source_label: '发布应急手册',
      tags: ['team', 'release', 'hotfix'],
      author_kind: 'user',
      pinned: false,
    },
    {
      key: 'tone-ui-drawer-episode',
      kind: 'episode',
      tier: 'cold_note',
      topic_path: 'product/tone-ui',
      summary_line: 'Q1 记忆抽屉验收：修复引用徽标截断问题',
      content:
        '2026-02-18 桌面端联调发现长 topic_path 在 MemoryInspectorDrawer 中挤压版本号徽标，通过 tabular-nums 与单行省略号样式修复并通过跨端截图验收。',
      source_uri: `fdb://${spaceId}/chat/message/tone-ui-qa-episode`,
      source_label: '联调验收记录',
      tags: ['product', 'tone-ui', 'episode', 'qa'],
      author_kind: 'user',
      pinned: false,
    },
    {
      key: 'redaction-demo-fact',
      kind: 'fact',
      tier: 'cold_note',
      topic_path: 'ops/backup',
      summary_line: '合成脱敏演示：网关测试凭据自动掩码',
      content: `合成测试记录：演示网关轮换流程时检测到测试前缀凭据 ${syntheticToken}，入库时应由 MemoryHub 自动脱敏为 [REDACTED:...] 并累计 redaction_count。`,
      source_uri: `fdb://${spaceId}/kb/doc/security-redaction-drill`,
      source_label: '安全脱敏演练记录',
      tags: ['ops', 'security', 'redaction-demo'],
      author_kind: 'import',
      pinned: false,
      expectRedaction: true,
    },
    {
      key: 'memory-dream-governance',
      kind: 'preference',
      tier: 'cold_note',
      topic_path: 'architecture/memory',
      summary_line: '团队空间 Dream 提案强制走 HITL 批量审批',
      content:
        '在团队共享 Space 中，core.memory_dreamer 产出的所有新增/修订提案必须附带逐字原话 verbatim_quote 并进入 pending_approval 批量审批队列，禁止静默自动落库。',
      source_uri: `fdb://${spaceId}/kb/doc/adr-0006-dream-governance`,
      source_label: 'M2/M3 梦境治理准则',
      tags: ['architecture', 'memory', 'hitl', 'dream'],
      author_kind: 'user',
      pinned: false,
    },
    {
      key: 'legacy-rag-stale-1',
      kind: 'episode',
      tier: 'cold_note',
      topic_path: 'legacy/rag',
      summary_line: '[STALE] 旧版向量切块 RAG 管线退役记录',
      content:
        '历史遗留记录（已标脏待复核）：早期原型曾采用独立外部向量库切片检索，现已由 PG17 FTS + 分层 MemoryHub 完全取代，关联源文档已归档。',
      source_uri: `fdb://${spaceId}/kb/doc/legacy-rag-v0-deprecated`,
      source_label: '已归档 RAG 原型文档',
      tags: ['legacy', 'rag', 'stale'],
      author_kind: 'system',
      pinned: false,
      staleDemo: true,
      staleReason: '关联旧版 RAG 架构文档已归档，请核验后退役该记忆条目',
    },
    {
      key: 'legacy-rag-stale-2',
      kind: 'fact',
      tier: 'cold_note',
      topic_path: 'legacy/rag',
      summary_line: '[STALE] 旧版 Embedding 维度 1536 索引配置',
      content:
        '历史遗留配置（已标脏待清理）：旧版离线脚本仍声明 1536 维稠密索引定时全量重建，与当前零外部向量库策略冲突，待 Dream 整理或人工归档。',
      source_uri: `fdb://${spaceId}/kb/doc/legacy-embedding-config`,
      source_label: '旧版检索配置快照',
      tags: ['legacy', 'rag', 'stale'],
      author_kind: 'import',
      pinned: false,
      staleDemo: true,
      staleReason: '源配置文件已废弃，策略与现行 ADR-0006 冲突',
    },
  ];
}

/**
 * Builds the M2/M3 personal Space dream run trigger payload (with code block + quote sanitization).
 */
export function buildPersonalDreamTriggerPayload(spaceId) {
  return {
    trigger_reason: MEMORY_SHOWCASE_CONSTANTS.personalDreamReason,
    governance_tier: 'personal_private',
    evidence_turns: [
      {
        role: 'user',
        content: [
          '经过本周压测确认，个人开发空间每晚 23:30 自动执行一次记忆冷热分层巡检。',
          '> 引用旧讨论：之前计划在凌晨 02:00 运行，但容易与备份窗口重叠。',
          '```rust',
          'fn ignored_debug_snippet() { println!("strip me"); }',
          '```',
        ].join('\n'),
        source_uri: `fdb://${spaceId}/chat/message/showcase-personal-dream-turn-1`,
      },
    ],
    proposals: [
      {
        action: 'add',
        target_entry_id: null,
        kind: 'procedure',
        tier: 'cold_note',
        topic_path: 'ops/backup',
        summary_line: '个人空间每晚 23:30 记忆分层巡检',
        content: '个人开发空间每晚 23:30 自动执行一次记忆冷热分层巡检，避开备份窗口。',
        source_uri: `fdb://${spaceId}/chat/message/showcase-personal-dream-turn-1`,
        verbatim_quote: '个人开发空间每晚 23:30 自动执行一次记忆冷热分层巡检',
      },
    ],
  };
}

/**
 * Builds the M3 team shared Space batch HITL dream run trigger payload (3 verbatim-quoted proposals,
 * intentionally kept in `pending_approval` status for live Web/NSH approval showcase).
 */
export function buildTeamHitlDreamTriggerPayload(spaceId) {
  return {
    trigger_reason: MEMORY_SHOWCASE_CONSTANTS.teamHitlDreamReason,
    governance_tier: 'team_shared',
    evidence_turns: [
      {
        role: 'user',
        content: [
          '团队共识 1：所有涉及 PG17 Schema 变更的 PR 必须在合并前附上向前兼容迁移脚本与回滚说明。',
          '团队共识 2：每周五 15:00 开展跨端（Web + NSH + iOS）视觉一致性走查，统一使用 ToneIcon 令牌。',
          '团队共识 3：MemoryHub 企业严格模式下，所有写入记忆必须携带可点击的 fdb:// 溯源链接。',
        ].join('\n'),
        source_uri: `fdb://${spaceId}/chat/message/showcase-team-hitl-turn-1`,
      },
    ],
    proposals: [
      {
        action: 'add',
        target_entry_id: null,
        kind: 'procedure',
        tier: 'cold_note',
        topic_path: 'architecture/pg17',
        summary_line: 'PG17 迁移 PR 需附兼容脚本与回滚说明',
        content: '所有涉及 PG17 Schema 变更的 PR 必须在合并前附上向前兼容迁移脚本与回滚说明。',
        source_uri: `fdb://${spaceId}/chat/message/showcase-team-hitl-turn-1`,
        verbatim_quote: '所有涉及 PG17 Schema 变更的 PR 必须在合并前附上向前兼容迁移脚本与回滚说明',
      },
      {
        action: 'add',
        target_entry_id: null,
        kind: 'decision',
        tier: 'cold_note',
        topic_path: 'product/tone-ui',
        summary_line: '每周五 15:00 跨端视觉与 ToneIcon 走查',
        content: '每周五 15:00 开展跨端（Web + NSH + iOS）视觉一致性走查，统一使用 ToneIcon 令牌。',
        source_uri: `fdb://${spaceId}/chat/message/showcase-team-hitl-turn-1`,
        verbatim_quote: '每周五 15:00 开展跨端（Web + NSH + iOS）视觉一致性走查，统一使用 ToneIcon 令牌',
      },
      {
        action: 'add',
        target_entry_id: null,
        kind: 'decision',
        tier: 'cold_note',
        topic_path: 'architecture/memory',
        summary_line: '企业严格模式强制 fdb:// 溯源链接',
        content: 'MemoryHub 企业严格模式下，所有写入记忆必须携带可点击的 fdb:// 溯源链接。',
        source_uri: `fdb://${spaceId}/chat/message/showcase-team-hitl-turn-1`,
        verbatim_quote: 'MemoryHub 企业严格模式下，所有写入记忆必须携带可点击的 fdb:// 溯源链接',
      },
    ],
  };
}

/**
 * Builds the sample conversation message referencing real `fdb://` URIs for ChatCanvas Slot 4.
 */
export function buildShowcaseChatMessage({ spaceId, anchorEntryId }) {
  const entryUri = `fdb://${spaceId}/memory/${anchorEntryId}`;
  const projectionUri = `fdb://${spaceId}/memory-projection/memory/MEMORY.md`;
  return [
    '请结合当前空间的 MemoryHub 分层记忆回答以下联调核验问题：',
    `1. 核对核心存储决策引用：${entryUri}`,
    `2. 核对 Obsidian 热层投影入口：${projectionUri}`,
    '3. 总结 PG17 单引擎真源、每周三发版节奏与待审批的团队 Dream 提案要点。',
  ].join('\n');
}

/**
 * Builds a complete dry-run summary payload without performing any HTTP requests.
 */
export function buildDryRunSummary(options = {}) {
  const placeholderSpaceId = options.spaceId || '00000000-0000-0000-0000-000000000001';
  const placeholderConvId = '00000000-0000-0000-0000-000000000002';
  const entries = buildMemoryShowcaseEntries(placeholderSpaceId);
  const personalDream = buildPersonalDreamTriggerPayload(placeholderSpaceId);
  const teamDream = buildTeamHitlDreamTriggerPayload(placeholderSpaceId);

  const kindCounts = {};
  const tierCounts = { hot_index: 0, cold_note: 0 };
  const topicPaths = new Set();
  let pinnedCount = 0;
  let casV2Count = 0;
  let redactionSampleCount = 0;
  let staleDemoCount = 0;

  for (const item of entries) {
    kindCounts[item.kind] = (kindCounts[item.kind] || 0) + 1;
    tierCounts[item.tier] = (tierCounts[item.tier] || 0) + 1;
    topicPaths.add(item.topic_path);
    if (item.pinned) pinnedCount += 1;
    if (item.casUpdateV2) casV2Count += 1;
    if (item.expectRedaction) redactionSampleCount += 1;
    if (item.staleDemo) staleDemoCount += 1;
  }

  return {
    mode: 'dry-run',
    api_url: options.apiUrl || MEMORY_SHOWCASE_CONSTANTS.defaultApiUrl,
    space_id: placeholderSpaceId,
    space_name: MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName,
    conversation_id: placeholderConvId,
    conversation_title: MEMORY_SHOWCASE_CONSTANTS.conversationTitle,
    entry_count: entries.length,
    dream_run_ids: ['dry-run-personal-dream', 'dry-run-team-hitl-dream'],
    approval_id: 'dry-run-approval-id',
    metrics: null,
    verify_enabled: Boolean(options.verify),
    plan: {
      tier_counts: tierCounts,
      kind_counts: kindCounts,
      topic_paths: [...topicPaths],
      pinned_count: pinnedCount,
      cas_v2_count: casV2Count,
      redaction_sample_count: redactionSampleCount,
      stale_demo_count: staleDemoCount,
      policies_to_check: [...MEMORY_SHOWCASE_CONSTANTS.builtinPolicySlugs],
      dream_runs: [
        {
          trigger_reason: personalDream.trigger_reason,
          governance_tier: personalDream.governance_tier,
          proposal_count: personalDream.proposals.length,
          expected_status: 'completed',
        },
        {
          trigger_reason: teamDream.trigger_reason,
          governance_tier: teamDream.governance_tier,
          proposal_count: teamDream.proposals.length,
          expected_status: 'pending_approval',
        },
      ],
      projection_expected_paths: ['memory/MEMORY.md', 'memory/topics/*.md'],
      checks: [
        'GET /api/v1/spaces/{space_id}/memory/policy',
        'PUT /api/v1/spaces/{space_id}/memory/policy (strict 422 -> restore personal)',
        'POST /api/v1/spaces/{space_id}/memory/dream-runs/trigger (personal + team HITL)',
        'GET /api/v1/spaces/{space_id}/workspace/memory-projection',
        'POST /api/v1/spaces/{space_id}/memory/search-history',
        'GET /api/v1/spaces/{space_id}/memory/metrics',
        'GET /api/v1/me/memory/preference-opt-in',
        'POST /api/v1/spaces/{space_id}/memory/forget-subject (ephemeral RTBF SHA-256 proof)',
      ],
    },
  };
}

/**
 * Creates a lightweight HTTP JSON API client using built-in fetch.
 */
export function createApiClient({ apiUrl, token = '', fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Built-in fetch is unavailable; Node 20+ is required.');
  }
  const base = apiUrl.replace(/\/+$/, '');
  let authToken = token;

  async function request(method, routePath, { body, headers = {}, allowStatus = [], timeoutMs = 15000 } = {}) {
    const reqHeaders = { ...headers };
    if (authToken) {
      reqHeaders.Authorization = `Bearer ${authToken}`;
    }
    let payload;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const url = `${base}${routePath}`;
      const res = await fetchImpl(url, {
        method,
        headers: reqHeaders,
        body: payload,
        signal: controller.signal,
      });

      const contentType = res.headers?.get?.('content-type') || '';
      const text = await res.text();
      let data = null;
      if (text) {
        if (
          contentType.includes('application/json') ||
          text.startsWith('{') ||
          text.startsWith('[')
        ) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        } else {
          data = text;
        }
      }

      if (!res.ok && !allowStatus.includes(res.status)) {
        const detail = typeof data === 'string' ? data : JSON.stringify(data);
        const err = new Error(`HTTP ${res.status} ${method} ${routePath}: ${detail}`);
        err.status = res.status;
        err.body = data;
        throw err;
      }

      return { status: res.status, ok: res.ok, data, headers: res.headers };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    setToken(next) {
      authToken = next;
    },
    getToken() {
      return authToken;
    },
    request,
    get(routePath, opts) {
      return request('GET', routePath, opts);
    },
    post(routePath, body, opts = {}) {
      return request('POST', routePath, { ...opts, body });
    },
    put(routePath, body, opts = {}) {
      return request('PUT', routePath, { ...opts, body });
    },
    patch(routePath, body, opts = {}) {
      return request('PATCH', routePath, { ...opts, body });
    },
    del(routePath, opts = {}) {
      return request('DELETE', routePath, opts);
    },
  };
}

function isLoopbackUrl(apiUrl) {
  try {
    const parsed = new URL(apiUrl);
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Resolves authentication token via --token, --bootstrap-token, --email/--password,
 * or uninitialized local setup bootstrap (/api/v1/setup/init).
 */
export async function authenticate({
  apiUrl,
  token,
  email,
  password,
  bootstrapToken,
  fetchImpl = globalThis.fetch,
}) {
  const client = createApiClient({ apiUrl, token, fetchImpl });

  if (token) {
    const me = await client.get('/api/v1/auth/me');
    return { client, token, user: me.data.user, org: me.data.org, authMethod: 'token' };
  }

  if (bootstrapToken) {
    const boot = await client.post('/api/v1/local/bootstrap-session', undefined, {
      headers: { 'x-fdbase-bootstrap-token': bootstrapToken },
    });
    const issued = boot.data?.token;
    if (!issued) {
      throw new Error('Local bootstrap-session succeeded but returned no token.');
    }
    client.setToken(issued);
    return {
      client,
      token: issued,
      user: boot.data.user,
      org: boot.data.org,
      authMethod: 'bootstrap-token',
    };
  }

  const setupStatusRes = await client.get('/api/v1/setup/status', { allowStatus: [404] });
  const isUninitialized = setupStatusRes.ok && setupStatusRes.data?.initialized === false;

  if (isUninitialized) {
    if (!email && !isLoopbackUrl(apiUrl)) {
      throw new Error(
        'Server is uninitialized. Provide --email and --password (or run against a loopback dev server) to initialize.',
      );
    }
    const adminEmail = email || 'owner@fdbase.local';
    const adminPassword = password || `Fdb_${crypto.randomBytes(12).toString('base64url')}!9`;
    const initRes = await client.post('/api/v1/setup/init', {
      site_name: 'FDBase Memory Showcase',
      admin_email: adminEmail,
      admin_display_name: 'Memory Showcase Owner',
      admin_password: adminPassword,
      default_space_name: MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName,
    });
    const issued = initRes.data?.token;
    if (!issued) {
      throw new Error('POST /api/v1/setup/init returned no token.');
    }
    client.setToken(issued);
    return {
      client,
      token: issued,
      user: initRes.data.user,
      org: initRes.data.org,
      defaultSpace: initRes.data.default_space,
      authMethod: 'setup-init',
    };
  }

  if (email && password) {
    const loginRes = await client.post('/api/v1/auth/login', { email, password });
    const issued = loginRes.data?.token;
    if (!issued) {
      throw new Error('POST /api/v1/auth/login returned no token.');
    }
    client.setToken(issued);
    return {
      client,
      token: issued,
      user: loginRes.data.user,
      org: loginRes.data.org,
      authMethod: 'password-login',
    };
  }

  throw new Error(
    'Authentication required: pass --token <jwt>, --email <e> --password <p>, or --bootstrap-token <tok> (or set FDBASE_TOKEN / FDBASE_EMAIL / FDBASE_PASSWORD).',
  );
}

async function resolveOrCreateShowcaseSpace(client, requestedSpaceId, defaultSpaceFromInit) {
  const spacesRes = await client.get('/api/v1/spaces');
  const spaces = Array.isArray(spacesRes.data) ? spacesRes.data : [];

  if (requestedSpaceId) {
    const found = spaces.find((s) => s.id === requestedSpaceId);
    if (!found) {
      throw new Error(`Requested --space-id '${requestedSpaceId}' was not found in visible spaces.`);
    }
    return found;
  }

  const byName = spaces.find((s) => s.name === MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName);
  if (byName) {
    return byName;
  }

  if (
    defaultSpaceFromInit &&
    defaultSpaceFromInit.name === MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName
  ) {
    return defaultSpaceFromInit;
  }

  const created = await client.post('/api/v1/spaces', {
    name: MEMORY_SHOWCASE_CONSTANTS.defaultSpaceName,
    description: MEMORY_SHOWCASE_CONSTANTS.defaultSpaceDescription,
  });
  return created.data;
}

async function ensurePluginEnabled(client, spaceId, pluginId, { optional = false } = {}) {
  // Enable at org level first (default_enabled=false plugins require org_enabled=true before space override takes effect)
  await client.patch(
    '/api/v1/plugins',
    {
      plugin_id: pluginId,
      enabled: true,
      space_id: null,
    },
    { allowStatus: optional ? [400, 403, 404] : [403] },
  );
  const res = await client.patch(
    '/api/v1/plugins',
    {
      plugin_id: pluginId,
      enabled: true,
      space_id: spaceId,
    },
    { allowStatus: optional ? [400, 404] : [] },
  );
  return { plugin_id: pluginId, enabled: res.ok };
}

function findExistingMemoryEntry(existingEntries, spec) {
  const targetSummaryV2 = spec.casUpdateV2?.summary_line;
  return (
    existingEntries.find(
      (e) =>
        e.source_uri === spec.source_uri &&
        e.topic_path === spec.topic_path &&
        (e.summary_line === spec.summary_line ||
          (targetSummaryV2 && e.summary_line === targetSummaryV2)),
    ) ||
    existingEntries.find(
      (e) =>
        e.topic_path === spec.topic_path &&
        (e.summary_line === spec.summary_line ||
          (targetSummaryV2 && e.summary_line === targetSummaryV2)),
    ) ||
    null
  );
}

async function ensureShowcaseMemoryEntries(client, spaceId) {
  const listRes = await client.get(`/api/v1/spaces/${spaceId}/memory?limit=200`);
  const existingEntries = Array.isArray(listRes.data) ? [...listRes.data] : [];
  const specs = buildMemoryShowcaseEntries(spaceId);

  const syncedEntries = [];
  let createdCount = 0;
  let reusedCount = 0;
  let casUpdatedCount = 0;
  let redactedEntryId = null;
  let casEntryId = null;

  for (const spec of specs) {
    let entry = findExistingMemoryEntry(existingEntries, spec);
    if (!entry) {
      const ingestRes = await client.post(`/api/v1/spaces/${spaceId}/memory/ingest`, {
        kind: spec.kind,
        content: spec.content,
        source_uri: spec.source_uri,
        source_label: spec.source_label,
        tags: spec.tags,
        tier: spec.tier,
        topic_path: spec.topic_path,
        summary_line: spec.summary_line,
        author_kind: spec.author_kind,
      });
      entry = ingestRes.data;
      existingEntries.push(entry);
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    if (spec.casUpdateV2) {
      if ((entry.version_rev ?? 1) < 2 || entry.content !== spec.casUpdateV2.content) {
        const patchedRes = await client.patch(
          `/api/v1/spaces/${spaceId}/memory/${entry.id}`,
          {
            content: spec.casUpdateV2.content,
            summary_line: spec.casUpdateV2.summary_line,
            tags: spec.casUpdateV2.tags,
            expected_rev: entry.version_rev ?? 1,
          },
        );
        entry = patchedRes.data;
        casUpdatedCount += 1;
      }
      casEntryId = entry.id;
    }

    if (spec.expectRedaction) {
      redactedEntryId = entry.id;
    }

    syncedEntries.push(entry);
  }

  return {
    entries: syncedEntries,
    createdCount,
    reusedCount,
    casUpdatedCount,
    casEntryId,
    redactedEntryId,
  };
}

async function ensureDreamRuns(client, spaceId) {
  await ensurePluginEnabled(client, spaceId, 'core.memory_dreamer');

  const existingRunsRes = await client.get(
    `/api/v1/spaces/${spaceId}/memory/dream-runs?limit=50`,
  );
  const existingRuns = Array.isArray(existingRunsRes.data) ? existingRunsRes.data : [];

  // 1. Personal Space Dream run (keep completed so 1-click undo can be demonstrated in UI)
  let personalRun =
    existingRuns.find(
      (r) =>
        r.trigger_reason === MEMORY_SHOWCASE_CONSTANTS.personalDreamReason &&
        r.status === 'completed',
    ) || null;
  let personalSanitizeStats = null;
  if (!personalRun) {
    const triggerRes = await client.post(
      `/api/v1/spaces/${spaceId}/memory/dream-runs/trigger`,
      buildPersonalDreamTriggerPayload(spaceId),
    );
    if (triggerRes.data?.skipped || !triggerRes.data?.run) {
      throw new Error(
        `Personal dream run unexpectedly skipped: ${JSON.stringify(triggerRes.data)}`,
      );
    }
    personalRun = triggerRes.data.run;
    personalSanitizeStats = triggerRes.data.sanitize_stats || null;
  }

  // 2. Team shared Space batch HITL Dream run (keep pending_approval with 3 verbatim-quoted proposals)
  let teamRun =
    existingRuns.find(
      (r) =>
        r.trigger_reason === MEMORY_SHOWCASE_CONSTANTS.teamHitlDreamReason &&
        r.status === 'pending_approval',
    ) || null;
  if (!teamRun) {
    const triggerRes = await client.post(
      `/api/v1/spaces/${spaceId}/memory/dream-runs/trigger`,
      buildTeamHitlDreamTriggerPayload(spaceId),
    );
    if (triggerRes.data?.skipped || !triggerRes.data?.run) {
      throw new Error(
        `Team HITL dream run unexpectedly skipped: ${JSON.stringify(triggerRes.data)}`,
      );
    }
    teamRun = triggerRes.data.run;
  }

  return {
    personalRun,
    personalSanitizeStats,
    teamRun,
    dreamRunIds: [personalRun.id, teamRun.id],
    approvalId: teamRun.approval_id || null,
  };
}

async function ensureShowcaseConversation(client, spaceId, anchorEntryId) {
  const listRes = await client.get(
    `/api/v1/conversations?space_id=${encodeURIComponent(spaceId)}`,
    { allowStatus: [404] },
  );
  if (!listRes.ok) {
    return { id: null, title: MEMORY_SHOWCASE_CONSTANTS.conversationTitle, messageCount: 0, skipped: true };
  }

  const conversations = Array.isArray(listRes.data) ? listRes.data : [];
  let conv =
    conversations.find((c) => c.title === MEMORY_SHOWCASE_CONSTANTS.conversationTitle) || null;
  if (!conv) {
    const created = await client.post('/api/v1/conversations', {
      space_id: spaceId,
      title: MEMORY_SHOWCASE_CONSTANTS.conversationTitle,
    });
    conv = created.data;
  }

  const msgsRes = await client.get(`/api/v1/conversations/${conv.id}/messages?limit=20`);
  let messages = Array.isArray(msgsRes.data) ? msgsRes.data : [];

  if (messages.length === 0) {
    const content = buildShowcaseChatMessage({ spaceId, anchorEntryId });
    // Stream endpoint persists the user turn immediately even if no external LLM is configured.
    try {
      await client.post(
        `/api/v1/conversations/${conv.id}/messages/stream`,
        {
          content,
          referenced_doc_ids: [],
        },
        { allowStatus: [400, 422, 503], timeoutMs: 8000 },
      );
    } catch (err) {
      if (err?.name !== 'AbortError') {
        throw err;
      }
    }
    const refreshed = await client.get(`/api/v1/conversations/${conv.id}/messages?limit=20`);
    messages = Array.isArray(refreshed.data) ? refreshed.data : [];
  }

  return {
    id: conv.id,
    title: conv.title,
    messageCount: messages.length,
    skipped: false,
  };
}

async function verifyRtbfEphemeralEntry(client, spaceId) {
  const uniqueTag = crypto.randomBytes(6).toString('hex');
  const subjectIdentifier = `rtbf-showcase-${uniqueTag}@ephemeral.local`;

  await client.post(`/api/v1/spaces/${spaceId}/memory/ingest`, {
    kind: 'fact',
    content: `Temporary compliance probe for ${subjectIdentifier} (auto-purged immediately).`,
    source_uri: `fdb://${spaceId}/kb/doc/rtbf-probe-${uniqueTag}`,
    source_label: 'RTBF Ephemeral Probe',
    tags: ['compliance', 'rtbf-probe'],
    tier: 'cold_note',
    topic_path: 'compliance/rtbf-probe',
    summary_line: `RTBF Probe ${uniqueTag}`,
    author_kind: 'user',
  });

  const proofRes = await client.post(`/api/v1/spaces/${spaceId}/memory/forget-subject`, {
    subject_identifier: subjectIdentifier,
    keywords: [],
  });
  const proof = proofRes.data;
  if (
    !proof ||
    typeof proof.sha256_checksum !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(proof.sha256_checksum) ||
    Number(proof.purged_entry_count || 0) < 1
  ) {
    throw new Error(
      `Verify failed: POST /memory/forget-subject returned invalid RTBF proof: ${JSON.stringify(proof)}`,
    );
  }

  return {
    proof_id: proof.proof_id,
    subject_identifier: proof.subject_identifier,
    purged_entry_count: proof.purged_entry_count,
    sha256_checksum: proof.sha256_checksum,
  };
}

/**
 * Runs M1/M2/M3/M4/E4/E5/E7 verification assertions against the seeded Memory Hub space.
 */
export async function verifyMemoryShowcase({
  client,
  spaceId,
  conversationId,
  entries,
  casEntryId,
  redactedEntryId,
  dreamResult,
  policyData,
  projectionData,
  historyData,
  metricsData,
  optInData,
  rtbfProof,
}) {
  const checks = [];

  // 1. Entry coverage: >= 12 entries, all 5 kinds, hot_index >= 4, cold_note >= 8, all 6 topic_paths
  if (!Array.isArray(entries) || entries.length < 12) {
    throw new Error(`Verify failed: expected >= 12 memory entries, got ${entries?.length ?? 0}`);
  }
  const kinds = new Set(entries.map((e) => e.kind));
  for (const kind of MEMORY_SHOWCASE_CONSTANTS.requiredKinds) {
    if (!kinds.has(kind)) {
      throw new Error(`Verify failed: missing required memory kind '${kind}'`);
    }
  }
  const hotCount = entries.filter((e) => e.tier === 'hot_index').length;
  const coldCount = entries.filter((e) => e.tier === 'cold_note').length;
  if (hotCount < 4 || coldCount < 8) {
    throw new Error(
      `Verify failed: expected >= 4 hot_index and >= 8 cold_note, got hot=${hotCount} cold=${coldCount}`,
    );
  }
  const topics = new Set(entries.map((e) => e.topic_path));
  for (const topic of MEMORY_SHOWCASE_CONSTANTS.requiredTopicPaths) {
    if (!topics.has(topic)) {
      throw new Error(`Verify failed: missing required topic_path '${topic}'`);
    }
  }
  const staleCount = entries.filter(
    (e) =>
      Boolean(e.stale) ||
      (Array.isArray(e.tags) && e.tags.includes('stale')) ||
      String(e.summary_line || '').includes('[STALE]'),
  ).length;
  if (staleCount < 2) {
    throw new Error(`Verify failed: expected >= 2 stale demo entries, got ${staleCount}`);
  }
  const redactedEntry = entries.find((e) => e.id === redactedEntryId);
  if (
    !redactedEntry ||
    Number(redactedEntry.redaction_count || 0) < 1 ||
    !String(redactedEntry.content || '').includes('[REDACTED:')
  ) {
    throw new Error(
      `Verify failed: redaction demo entry must have redaction_count > 0 and [REDACTED:...] content`,
    );
  }
  const casEntry = entries.find((e) => e.id === casEntryId);
  if (!casEntry || Number(casEntry.version_rev || 1) < 2) {
    throw new Error(
      `Verify failed: CAS demo entry expected version_rev >= 2, got ${casEntry?.version_rev ?? 'missing'}`,
    );
  }
  checks.push({
    name: 'Memory Entries Coverage (12+, 5 kinds, hot/cold, CAS v2, redaction, stale)',
    entry_count: entries.length,
    hot_count: hotCount,
    cold_count: coldCount,
    stale_count: staleCount,
    redaction_count: redactedEntry.redaction_count,
    cas_version_rev: casEntry.version_rev,
  });

  // 2. M1 Policy templates + strict mode 422 missing source_uri + restore personal
  const templates = Array.isArray(policyData?.builtin_templates)
    ? policyData.builtin_templates
    : [];
  for (const slug of MEMORY_SHOWCASE_CONSTANTS.builtinPolicySlugs) {
    if (!templates.some((t) => t.slug === slug)) {
      throw new Error(`Verify failed: GET /memory/policy missing builtin template '${slug}'`);
    }
  }
  let strictMissingUriStatus = null;
  await client.put(`/api/v1/spaces/${spaceId}/memory/policy`, {
    policy_slug: 'memory-enterprise-strict',
  });
  try {
    const strictIngest = await client.post(
      `/api/v1/spaces/${spaceId}/memory/ingest`,
      {
        kind: 'decision',
        content: 'Strict policy verification entry without source_uri.',
        source_uri: '',
        tier: 'cold_note',
        topic_path: 'architecture/memory',
        summary_line: 'Strict 422 probe',
        author_kind: 'user',
      },
      { allowStatus: [422] },
    );
    strictMissingUriStatus = strictIngest.status;
    if (strictMissingUriStatus !== 422) {
      throw new Error(
        `Verify failed: expected HTTP 422 for missing source_uri under memory-enterprise-strict, got ${strictMissingUriStatus}`,
      );
    }
  } finally {
    await client.put(`/api/v1/spaces/${spaceId}/memory/policy`, {
      policy_slug: 'memory-default-personal',
    });
  }
  checks.push({
    name: 'M1 Policy Templates & Strict 422 Gate',
    builtin_templates: templates.map((t) => t.slug),
    strict_missing_source_uri_status: strictMissingUriStatus,
    restored_policy: 'memory-default-personal',
  });

  // 3. M2/M3 Dream runs
  if (dreamResult.personalRun?.status !== 'completed') {
    throw new Error(
      `Verify failed: personal dream run expected status='completed', got '${dreamResult.personalRun?.status}'`,
    );
  }
  if (
    dreamResult.teamRun?.status !== 'pending_approval' ||
    !dreamResult.teamRun?.approval_id ||
    !Array.isArray(dreamResult.teamRun?.proposals) ||
    dreamResult.teamRun.proposals.length < 3 ||
    !dreamResult.teamRun.proposals.every(
      (p) => typeof p.verbatim_quote === 'string' && p.verbatim_quote.trim().length > 0,
    )
  ) {
    throw new Error(
      `Verify failed: team HITL dream run must remain pending_approval with approval_id and >= 3 verbatim_quote proposals`,
    );
  }
  checks.push({
    name: 'M2/M3 Dream Runs (Personal Undoable + Team Pending HITL)',
    personal_run_id: dreamResult.personalRun.id,
    team_run_id: dreamResult.teamRun.id,
    approval_id: dreamResult.teamRun.approval_id,
    team_proposal_count: dreamResult.teamRun.proposals.length,
  });

  // 4. M4 Obsidian projection
  const projNodes = Array.isArray(projectionData?.nodes) ? projectionData.nodes : [];
  const hasHotMd = projNodes.some(
    (n) =>
      String(n.target_uri || '').includes('memory/MEMORY.md') ||
      String(n.title_cache || '') === 'MEMORY.md' ||
      String(n.title_cache || '').includes('memory/MEMORY.md'),
  );
  const hasTopicMd = projNodes.some(
    (n) =>
      (String(n.target_uri || '').includes('memory/topics/') &&
        String(n.target_uri || '').endsWith('.md')) ||
      String(n.title_cache || '').endsWith('.md') &&
        String(n.title_cache || '') !== 'MEMORY.md',
  );
  if (!hasHotMd || !hasTopicMd) {
    throw new Error(
      `Verify failed: GET /workspace/memory-projection missing memory/MEMORY.md or memory/topics/*.md (nodes=${projNodes.length})`,
    );
  }
  checks.push({
    name: 'M4 Obsidian Memory Projection',
    node_count: projNodes.length,
    has_memory_md: hasHotMd,
    has_topic_md: hasTopicMd,
  });

  // 5. E4/E5/E7 + preference-opt-in
  if (!Array.isArray(historyData?.snippets)) {
    throw new Error('Verify failed: POST /memory/search-history missing snippets array');
  }
  if (
    !metricsData ||
    typeof metricsData.recall_top5_hit_rate !== 'number' ||
    typeof metricsData.follow_up_reask_rate !== 'number' ||
    typeof metricsData.prewrite_false_reject_rate !== 'number' ||
    typeof metricsData.avg_hot_tier_utilization !== 'number' ||
    typeof metricsData.prompt_cache_hit_rate !== 'number' ||
    typeof metricsData.dream_run_undo_rate !== 'number'
  ) {
    throw new Error(
      `Verify failed: GET /memory/metrics missing expected 5 North-Star metrics fields: ${JSON.stringify(metricsData)}`,
    );
  }
  if (typeof optInData?.opt_in_enabled !== 'boolean') {
    throw new Error(
      `Verify failed: GET /api/v1/me/memory/preference-opt-in missing boolean opt_in_enabled`,
    );
  }
  if (!rtbfProof || !/^[0-9a-f]{64}$/i.test(rtbfProof.sha256_checksum)) {
    throw new Error('Verify failed: E5 RTBF proof missing valid SHA-256 checksum');
  }
  checks.push({
    name: 'E4/E5/E7 Search History, RTBF SHA-256 Proof, 5 North-Star Metrics & Opt-In',
    conversation_id: conversationId,
    history_total: historyData.total ?? historyData.snippets.length,
    opt_in_enabled: optInData.opt_in_enabled,
    rtbf_purged_entry_count: rtbfProof.purged_entry_count,
  });

  return { passed: true, checks };
}

/**
 * Main idempotent Memory Hub showcase seeding + optional verification entrypoint.
 */
export async function seedMemoryShowcase(options, { fetchImpl = globalThis.fetch } = {}) {
  if (options.dryRun) {
    return buildDryRunSummary(options);
  }

  const auth = await authenticate({
    apiUrl: options.apiUrl,
    token: options.token,
    email: options.email,
    password: options.password,
    bootstrapToken: options.bootstrapToken,
    fetchImpl,
  });
  const { client } = auth;

  const space = await resolveOrCreateShowcaseSpace(client, options.spaceId, auth.defaultSpace);
  const spaceId = space.id;

  // Ensure gitkb is enabled when available so M4 Obsidian projection returns virtual nodes.
  await ensurePluginEnabled(client, spaceId, 'core.gitkb', { optional: true });

  // Ensure baseline policy is readable and active before seeding.
  const policyRes = await client.get(`/api/v1/spaces/${spaceId}/memory/policy`);
  const policyData = policyRes.data;
  if (policyData?.policy_slug && policyData.policy_slug !== 'memory-default-personal') {
    await client.put(`/api/v1/spaces/${spaceId}/memory/policy`, {
      policy_slug: 'memory-default-personal',
    });
  }

  // 1. Seed 12 realistic bilingual memories (4 hot + 8 cold, 5 kinds, 6 topic_paths, CAS v2, redaction, stale)
  const memorySeed = await ensureShowcaseMemoryEntries(client, spaceId);

  // 2. M2/M3 Dream runs (enable core.memory_dreamer, personal completed + team pending HITL)
  const dreamResult = await ensureDreamRuns(client, spaceId);

  // 3. M4 Obsidian projection read
  const projectionRes = await client.get(
    `/api/v1/spaces/${spaceId}/workspace/memory-projection`,
  );
  const projectionData = projectionRes.data;

  // 4. Showcase conversation with fdb:// citations for ChatCanvas Slot 4
  const anchorEntryId = memorySeed.entries[0]?.id || '00000000-0000-0000-0000-000000000000';
  const conversation = await ensureShowcaseConversation(client, spaceId, anchorEntryId);

  // 5. E4/E5/E7 & cross-space preference opt-in checks
  const historyRes = await client.post(`/api/v1/spaces/${spaceId}/memory/search-history`, {
    keyword: 'MemoryHub',
    conversation_id: conversation.id || undefined,
    limit: 10,
  });
  const historyData = historyRes.data;

  const optInRes = await client.get('/api/v1/me/memory/preference-opt-in');
  const optInData = optInRes.data;

  const rtbfProof = await verifyRtbfEphemeralEntry(client, spaceId);

  const metricsRes = await client.get(`/api/v1/spaces/${spaceId}/memory/metrics`);
  const metricsData = metricsRes.data;

  let verification = null;
  if (options.verify) {
    verification = await verifyMemoryShowcase({
      client,
      spaceId,
      conversationId: conversation.id,
      entries: memorySeed.entries,
      casEntryId: memorySeed.casEntryId,
      redactedEntryId: memorySeed.redactedEntryId,
      dreamResult,
      policyData,
      projectionData,
      historyData,
      metricsData,
      optInData,
      rtbfProof,
    });
  }

  return {
    mode: 'live',
    api_url: options.apiUrl,
    auth_method: auth.authMethod,
    space_id: spaceId,
    space_name: space.name,
    conversation_id: conversation.id,
    conversation_title: conversation.title,
    entry_count: memorySeed.entries.length,
    dream_run_ids: dreamResult.dreamRunIds,
    approval_id: dreamResult.approvalId,
    metrics: metricsData,
    details: {
      created_entries: memorySeed.createdCount,
      reused_entries: memorySeed.reusedCount,
      cas_updated_entries: memorySeed.casUpdatedCount,
      cas_entry_id: memorySeed.casEntryId,
      redacted_entry_id: memorySeed.redactedEntryId,
      policy_templates: (policyData?.builtin_templates || []).map((t) => t.slug),
      projection_node_count: Array.isArray(projectionData?.nodes) ? projectionData.nodes.length : 0,
      history_snippet_count: historyData?.total ?? historyData?.snippets?.length ?? 0,
      preference_opt_in_enabled: optInData?.opt_in_enabled ?? false,
      rtbf_proof: rtbfProof,
      conversation_message_count: conversation.messageCount,
    },
    verification,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2), process.env);
  if (options.help) {
    process.stdout.write(USAGE_TEXT);
    return;
  }

  const summary = await seedMemoryShowcase(options);
  const formatted = options.json ? JSON.stringify(summary) : JSON.stringify(summary, null, 2);
  process.stdout.write(`${formatted}\n`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`seed-memory-showcase error: ${err.message}\n`);
    process.exit(1);
  });
}
