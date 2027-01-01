import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SHOWCASE_CONSTANTS,
  buildDryRunSummary,
  buildFeedbackTableSpec,
  buildFlagshipPageRevisions,
  buildRoadmapTableSpec,
  parseArgs,
  seedWorkspaceShowcase,
} from './seed-workspace-showcase.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'seed-workspace-showcase.mjs');
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F517}\u{2606}\u{2605}\u{263A}\u{1F5BC}\u{2610}\u{275D}\u{2715}\u{22EE}]/u;

/**
 * Stateful in-memory FDBase mock server for testing seeding, idempotency, and --verify assertions.
 */
function createMockFdbaseServer({ initialized = true, failMode = null } = {}) {
  let idSeq = 1;
  const nextId = (prefix) => `${prefix}-${String(idSeq++).padStart(4, '0')}`;

  const state = {
    initialized,
    user: {
      id: 'user-0001',
      email: 'owner@fdbase.test',
      display_name: '测试负责人',
      role: 'owner',
    },
    org: { id: 'org-0001', slug: 'fdbase', name: 'FDBase Org' },
    spaces: initialized
      ? [{ id: 'space-0001', name: '默认体验空间', slug: 'default', is_default: true }]
      : [],
    tables: [],
    fieldsByTable: new Map(),
    recordsByTable: new Map(),
    docs: [],
    versionsByDoc: new Map(),
    nodes: [],
    meetings: [],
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

  function enrichRecords(tableId, rawRecords) {
    const fields = state.fieldsByTable.get(tableId) || [];
    const relField = fields.find((f) => f.options_json?.semantic_type === 'relation');
    const targetTableId = relField?.options_json?.target_table_id;
    const targetMap = new Map(
      (state.recordsByTable.get(targetTableId) || []).map((r) => [r.id, r.data]),
    );

    return rawRecords.map((rec) => {
      const data = { ...rec.data };
      if (relField && failMode !== 'missing-computed') {
        const linkedIds = Array.isArray(data[relField.key]) ? data[relField.key] : [];
        const linkedRows = linkedIds.map((id) => targetMap.get(id)).filter(Boolean);
        const count = linkedRows.length;
        const impactSum = linkedRows.reduce((acc, row) => acc + Number(row.impact_score || 0), 0);
        data.feedback_count = count;
        data.linked_impact_sum = impactSum;
        const statusBonus = data.status === '进行中' ? 15 : 0;
        data.priority_score = Math.round((impactSum * 0.6 + Number(data.effort_points || 0) * 4 + statusBonus) * 10) / 10;
      }
      return { ...rec, data };
    });
  }

  async function fetchImpl(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    const route = parsed.pathname;
    state.calls.push({ method, route, query: parsed.search });

    const body =
      typeof init.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : null;

    if (method === 'GET' && route === '/api/v1/setup/status') {
      return jsonResponse(200, { initialized: state.initialized, site_name: 'FDBase Test' });
    }
    if (method === 'POST' && route === '/api/v1/setup/init') {
      state.initialized = true;
      const defaultSpace = {
        id: nextId('space'),
        name: body.default_space_name,
        slug: 'showcase',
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
    if (method === 'POST' && route === '/api/v1/local/bootstrap-session') {
      return jsonResponse(200, {
        token: 'bootstrap-jwt-token',
        user: state.user,
        org: state.org,
      });
    }
    if (method === 'GET' && route === '/api/v1/auth/me') {
      return jsonResponse(200, { user: state.user, org: state.org });
    }

    if (method === 'GET' && route === '/api/v1/spaces') {
      return jsonResponse(200, state.spaces);
    }
    if (method === 'POST' && route === '/api/v1/spaces') {
      const space = { id: nextId('space'), name: body.name, description: body.description || '' };
      state.spaces.push(space);
      return jsonResponse(201, space);
    }
    if (method === 'GET' && /^\/api\/v1\/spaces\/[^/]+\/members$/.test(route)) {
      return jsonResponse(200, [
        {
          user_id: state.user.id,
          email: state.user.email,
          display_name: state.user.display_name,
          role: 'owner',
        },
      ]);
    }

    // Tables
    if (method === 'GET' && /^\/api\/v1\/spaces\/[^/]+\/tables$/.test(route)) {
      const spaceId = route.split('/')[4];
      return jsonResponse(200, state.tables.filter((t) => t.space_id === spaceId));
    }
    if (method === 'POST' && route === '/api/v1/tables') {
      const id = nextId('tbl');
      const table = {
        id,
        space_id: body.space_id,
        name: body.name,
        description: body.description || '',
        icon: body.icon || 'tone:table-2',
        views_json: [],
      };
      const fields = (body.fields || []).map((f, idx) => ({
        id: nextId('fld'),
        table_id: id,
        key: f.key,
        name: f.name,
        field_type: f.field_type,
        required: Boolean(f.required),
        options_json: f.options_json || {},
        position: f.position ?? idx,
        width_px: f.width_px ?? 180,
      }));
      state.tables.push(table);
      state.fieldsByTable.set(id, fields);
      state.recordsByTable.set(id, []);
      return jsonResponse(201, { table, fields });
    }
    const tableMatch = /^\/api\/v1\/tables\/([^/]+)$/.exec(route);
    if (tableMatch) {
      const tableId = tableMatch[1];
      const table = state.tables.find((t) => t.id === tableId);
      if (!table) return jsonResponse(404, { error: 'table not found' });
      if (method === 'GET') {
        return jsonResponse(200, { table, fields: state.fieldsByTable.get(tableId) || [] });
      }
      if (method === 'PATCH') {
        if (body.description !== undefined) table.description = body.description;
        if (body.icon !== undefined) table.icon = body.icon;
        return jsonResponse(200, table);
      }
    }
    const tableViewsMatch = /^\/api\/v1\/tables\/([^/]+)\/views$/.exec(route);
    if (method === 'PATCH' && tableViewsMatch) {
      const table = state.tables.find((t) => t.id === tableViewsMatch[1]);
      table.views_json = body.views;
      return jsonResponse(200, { table_id: table.id, views: body.views });
    }
    const tableRecordsMatch = /^\/api\/v1\/tables\/([^/]+)\/records$/.exec(route);
    if (tableRecordsMatch) {
      const tableId = tableRecordsMatch[1];
      const list = state.recordsByTable.get(tableId) || [];
      if (method === 'GET') {
        const enriched = enrichRecords(tableId, list);
        return jsonResponse(200, { records: enriched, total: enriched.length });
      }
      if (method === 'POST') {
        const rec = {
          id: nextId('rec'),
          table_id: tableId,
          data: { ...body.data },
          body_markdown: body.body_markdown || '',
        };
        list.push(rec);
        state.recordsByTable.set(tableId, list);
        return jsonResponse(201, rec);
      }
    }
    const tableRecordMatch = /^\/api\/v1\/tables\/([^/]+)\/records\/([^/]+)$/.exec(route);
    if (method === 'PATCH' && tableRecordMatch) {
      const [, tableId, recId] = tableRecordMatch;
      const list = state.recordsByTable.get(tableId) || [];
      const rec = list.find((r) => r.id === recId);
      rec.data = { ...rec.data, ...body.data };
      if (body.body_markdown !== undefined) rec.body_markdown = body.body_markdown;
      return jsonResponse(200, rec);
    }
    const tableAggMatch = /^\/api\/v1\/tables\/([^/]+)\/aggregate$/.exec(route);
    if (method === 'POST' && tableAggMatch) {
      if (failMode === 'bad-aggregate') {
        return jsonResponse(200, { table_id: tableAggMatch[1], rows: [], total_groups: 0 });
      }
      const list = state.recordsByTable.get(tableAggMatch[1]) || [];
      const groups = new Map();
      for (const rec of list) {
        const key = body.group_by?.field ? String(rec.data[body.group_by.field] ?? '') : 'all';
        const entry = groups.get(key) || { row_count: 0, total_effort: 0 };
        entry.row_count += 1;
        entry.total_effort += Number(rec.data.effort_points || 0);
        groups.set(key, entry);
      }
      const rows = [...groups.entries()].map(([group, metrics]) => ({ group, metrics }));
      return jsonResponse(200, { table_id: tableAggMatch[1], rows, total_groups: rows.length });
    }

    // KB documents + upload + page versions
    if (method === 'GET' && route === '/api/v1/kb/documents') {
      const spaceId = parsed.searchParams.get('space_id');
      return jsonResponse(200, state.docs.filter((d) => !spaceId || d.space_id === spaceId));
    }
    if (method === 'POST' && route === '/api/v1/kb/documents') {
      const doc = {
        id: nextId('doc'),
        space_id: body.space_id,
        title: body.title,
        kind: 'markdown',
        content_md: body.content_md || '',
        version: 1,
      };
      state.docs.push(doc);
      const versions = [];
      if (doc.content_md.trim().length > 0) {
        versions.push({
          id: nextId('ver'),
          page_id: doc.id,
          version_num: 1,
          title: doc.title,
          content_md: doc.content_md,
        });
      }
      state.versionsByDoc.set(doc.id, versions);
      return jsonResponse(201, doc);
    }
    if (method === 'POST' && route === '/api/v1/kb/upload') {
      const spaceId = init.body.get('space_id');
      const file = init.body.get('file');
      const content = await file.text();
      const doc = {
        id: nextId('file'),
        space_id: spaceId,
        title: file.name,
        kind: 'file',
        content_md: content,
        version: 1,
      };
      state.docs.push(doc);
      return jsonResponse(201, doc);
    }
    const docMatch = /^\/api\/v1\/kb\/documents\/([^/]+)$/.exec(route);
    if (docMatch) {
      const doc = state.docs.find((d) => d.id === docMatch[1]);
      if (!doc) return jsonResponse(404, { error: 'doc not found' });
      if (method === 'GET') return jsonResponse(200, doc);
      if (method === 'PATCH') {
        const changed =
          (body.title !== undefined && body.title !== doc.title) ||
          (body.content_md !== undefined && body.content_md !== doc.content_md);
        if (body.title !== undefined) doc.title = body.title;
        if (body.content_md !== undefined) doc.content_md = body.content_md;
        if (changed) {
          doc.version += 1;
          const versions = state.versionsByDoc.get(doc.id) || [];
          versions.unshift({
            id: nextId('ver'),
            page_id: doc.id,
            version_num: versions.length + 1,
            title: doc.title,
            content_md: doc.content_md,
          });
          state.versionsByDoc.set(doc.id, versions);
        }
        return jsonResponse(200, doc);
      }
    }
    const versionsMatch = /^\/api\/v1\/spaces\/[^/]+\/kb\/pages\/([^/]+)\/versions$/.exec(route);
    if (method === 'GET' && versionsMatch) {
      const versions = state.versionsByDoc.get(versionsMatch[1]) || [];
      return jsonResponse(200, {
        versions: failMode === 'few-versions' ? versions.slice(0, 1) : versions,
      });
    }

    // Meetings
    if (method === 'GET' && route === '/api/v1/meetings') {
      const spaceId = parsed.searchParams.get('space_id');
      return jsonResponse(200, state.meetings.filter((m) => !spaceId || m.space_id === spaceId));
    }
    if (method === 'POST' && route === '/api/v1/meetings') {
      const meeting = { id: nextId('mtg'), space_id: body.space_id, title: body.title };
      state.meetings.push(meeting);
      return jsonResponse(201, { meeting });
    }

    // Workspace nodes + Trash + Knowledge Flow
    const nodesRouteMatch = /^\/api\/v1\/spaces\/([^/]+)\/workspace\/nodes$/.exec(route);
    if (nodesRouteMatch) {
      const spaceId = nodesRouteMatch[1];
      if (method === 'GET') {
        return jsonResponse(200, {
          nodes: state.nodes.filter((n) => n.space_id === spaceId && !n.archived_at),
        });
      }
      if (method === 'POST') {
        const node = {
          id: nextId('node'),
          space_id: spaceId,
          parent_id: body.parent_id ?? null,
          position: body.position ?? 1000,
          provider_plugin: body.provider_plugin,
          node_kind: body.node_kind,
          target_uri: body.target_uri,
          title_cache: body.title_cache || '',
          icon: body.icon ?? null,
          cover_url: body.cover_url ?? null,
          cover_position: body.cover_position ?? 0.5,
          is_pinned: false,
          archived_at: null,
        };
        state.nodes.push(node);
        return jsonResponse(201, node);
      }
    }
    const trashRouteMatch = /^\/api\/v1\/spaces\/([^/]+)\/workspace\/nodes\/trash$/.exec(route);
    if (method === 'GET' && trashRouteMatch) {
      const spaceId = trashRouteMatch[1];
      const trashed = state.nodes.filter((n) => n.space_id === spaceId && n.archived_at);
      return jsonResponse(200, {
        nodes: failMode === 'few-trash' ? trashed.slice(0, 1) : trashed,
      });
    }
    const nodeMatch = /^\/api\/v1\/workspace\/nodes\/([^/]+)$/.exec(route);
    if (nodeMatch) {
      const node = state.nodes.find((n) => n.id === nodeMatch[1]);
      if (!node) return jsonResponse(404, { error: 'node not found' });
      if (method === 'PATCH') {
        if ('parent_id' in body) node.parent_id = body.parent_id;
        if ('position' in body) node.position = body.position;
        if ('title_cache' in body) node.title_cache = body.title_cache;
        if ('icon' in body) node.icon = body.icon;
        if ('cover_url' in body) node.cover_url = body.cover_url;
        if ('cover_position' in body) node.cover_position = body.cover_position;
        if ('is_pinned' in body) node.is_pinned = body.is_pinned;
        return jsonResponse(200, node);
      }
      if (method === 'DELETE') {
        node.archived_at = new Date().toISOString();
        return jsonResponse(200, { deleted: true });
      }
    }
    const flowMatch = /^\/api\/v1\/spaces\/([^/]+)\/workspace\/knowledge-flow$/.exec(route);
    if (method === 'POST' && flowMatch) {
      return jsonResponse(200, {
        status: failMode === 'bad-flow' ? 'completed' : body.hitl_approved ? 'completed' : 'pending_approval',
        space_id: flowMatch[1],
        plan: {
          extraction: { source_node_id: body.source_node_id, title: SHOWCASE_CONSTANTS.flagshipPageTitle },
          proposed_table_id: body.target_table_id,
          proposed_rows: [{ title: SHOWCASE_CONSTANTS.flagshipPageTitle }],
        },
        execution: null,
      });
    }

    return jsonResponse(404, { error: `Unhandled mock route: ${method} ${route}` });
  }

  return { state, fetchImpl };
}

test('parseArgs handles all CLI flags and environment defaults without hardcoded credentials', () => {
  const opts = parseArgs(
    [
      '--api-url',
      'http://127.0.0.1:18089/',
      '--email',
      'dev@example.com',
      '--password',
      'secret-pass',
      '--space-id',
      'space-42',
      '--dry-run',
      '--verify',
    ],
    {},
  );
  assert.equal(opts.apiUrl, 'http://127.0.0.1:18089');
  assert.equal(opts.email, 'dev@example.com');
  assert.equal(opts.password, 'secret-pass');
  assert.equal(opts.spaceId, 'space-42');
  assert.equal(opts.dryRun, true);
  assert.equal(opts.verify, true);

  const defaults = parseArgs([], {});
  assert.equal(defaults.apiUrl, 'http://127.0.0.1:8080');
  assert.equal(defaults.token, '');
  assert.equal(defaults.email, '');
  assert.equal(defaults.password, '');
});

test('dry-run builds complete showcase summary with zero HTTP calls and zero Emoji', async () => {
  let fetchCalled = false;
  const result = await seedWorkspaceShowcase(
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
  assert.equal(result.tables.length, 2);
  assert.equal(result.tables[0].recordCount, 5);
  assert.equal(result.tables[1].recordCount, 8);
  assert.equal(result.tables[1].savedViews.length, 5);
  assert.equal(result.tables[1].savedViews[4].name, '仪表盘');
  assert.equal(result.tables[1].savedViews[4].kind, 'dashboard');
  assert.equal(result.trashEntries.length, 2);

  // Zero Emoji across all specs, markdown revisions, and dry-run summary
  const feedback = buildFeedbackTableSpec();
  const roadmap = buildRoadmapTableSpec({ feedbackTableId: 'tbl-fb', feedbackRecordIds: ['r1'] });
  const revisions = buildFlagshipPageRevisions({
    spaceId: 'sp-1',
    roadmapTableId: 'tbl-rm',
    fileDocId: 'file-1',
    meetingId: 'mtg-1',
  });
  const combined = JSON.stringify({ result, feedback, roadmap, revisions });
  assert.equal(EMOJI_RE.test(combined), false, 'Showcase payloads must contain ZERO Emoji');

  // Verify flagship markdown contains all required W15/W16/W17/W25/W26 constructs
  const finalMd = revisions[revisions.length - 1];
  assert.match(finalMd, /^> \[!NOTE\]/m);
  assert.match(finalMd, /<details>[\s\S]*<summary>[\s\S]*<\/details>/);
  assert.match(finalMd, /\$P = 0\.6/);
  assert.match(finalMd, /\$\$[\s\S]*\\operatorname\{round\}[\s\S]*\$\$/);
  assert.match(finalMd, /```mermaid[\s\S]*flowchart LR[\s\S]*```/);
  assert.match(finalMd, /!\[[^\]]*\|width=640\|align=center\]\(https:\/\//);
  const embedMatches = finalMd.match(/```fdb-embed/g) || [];
  assert.equal(embedMatches.length, 3);

  // Also test CLI invocation with --dry-run
  const cliOut = execFileSync(process.execPath, [SCRIPT_PATH, '--dry-run'], { encoding: 'utf8' });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.mode, 'dry-run');
  assert.equal(cliJson.tables[1].savedViews.length, 5);
});

test('full seeding + --verify succeeds and second run is strictly idempotent', async () => {
  const mock = createMockFdbaseServer({ initialized: true });
  const opts = parseArgs(
    ['--api-url', 'http://127.0.0.1:18089', '--token', 'test-jwt', '--verify'],
    {},
  );

  // First run: creates everything and passes all E2E assertions
  const first = await seedWorkspaceShowcase(opts, { fetchImpl: mock.fetchImpl });
  assert.equal(first.mode, 'live');
  assert.equal(first.authMethod, 'token');
  assert.equal(first.tables.feedback.recordCount, 5);
  assert.equal(first.tables.roadmap.recordCount, 8);
  assert.equal(first.tables.roadmap.savedViewCount, 5);
  assert.equal(first.pages.flagship.updatesApplied, 3);
  assert.equal(first.verification.passed, true);
  assert.equal(first.verification.checks.length, 6);

  // Verify empty draft page has empty body for W4 EmptyPageStarter
  const emptyDoc = mock.state.docs.find((d) => d.id === first.pages.emptyDraft.id);
  assert.equal(emptyDoc.content_md, '');

  // Verify flagship node cover preset, monochrome icon, and pinned favorite
  const flagshipNode = mock.state.nodes.find((n) => n.id === first.pages.flagship.nodeId);
  assert.equal(flagshipNode.icon, 'tone:rocket');
  assert.equal(flagshipNode.cover_url, 'preset:sage');
  assert.equal(flagshipNode.is_pinned, true);

  // Snapshot counts after run 1
  const countsAfterFirst = {
    tables: mock.state.tables.length,
    feedbackRecords: mock.state.recordsByTable.get(first.tables.feedback.id).length,
    roadmapRecords: mock.state.recordsByTable.get(first.tables.roadmap.id).length,
    docs: mock.state.docs.length,
    activeNodes: mock.state.nodes.filter((n) => !n.archived_at).length,
    trashNodes: mock.state.nodes.filter((n) => n.archived_at).length,
    flagshipVersions: mock.state.versionsByDoc.get(first.pages.flagship.id).length,
  };
  assert.equal(countsAfterFirst.tables, 2);
  assert.equal(countsAfterFirst.feedbackRecords, 5);
  assert.equal(countsAfterFirst.roadmapRecords, 8);
  assert.equal(countsAfterFirst.trashNodes, 2);
  assert.ok(countsAfterFirst.flagshipVersions >= 3);

  // Second run: must reuse all resources cleanly with zero duplicates and zero extra snapshots
  const second = await seedWorkspaceShowcase(opts, { fetchImpl: mock.fetchImpl });
  assert.equal(second.verification.passed, true);
  assert.equal(second.tables.feedback.id, first.tables.feedback.id);
  assert.equal(second.tables.roadmap.id, first.tables.roadmap.id);
  assert.equal(second.pages.flagship.id, first.pages.flagship.id);
  assert.equal(second.pages.flagship.updatesApplied, 0);
  assert.deepEqual(
    second.trash.map((t) => t.status),
    ['reused-in-trash', 'reused-in-trash'],
  );

  assert.equal(mock.state.tables.length, countsAfterFirst.tables);
  assert.equal(
    mock.state.recordsByTable.get(second.tables.feedback.id).length,
    countsAfterFirst.feedbackRecords,
  );
  assert.equal(
    mock.state.recordsByTable.get(second.tables.roadmap.id).length,
    countsAfterFirst.roadmapRecords,
  );
  assert.equal(mock.state.docs.length, countsAfterFirst.docs);
  assert.equal(mock.state.nodes.filter((n) => !n.archived_at).length, countsAfterFirst.activeNodes);
  assert.equal(mock.state.nodes.filter((n) => n.archived_at).length, countsAfterFirst.trashNodes);
  assert.equal(
    mock.state.versionsByDoc.get(second.pages.flagship.id).length,
    countsAfterFirst.flagshipVersions,
  );
});

test('auto-initializes uninitialized local dev server and creates default showcase space', async () => {
  const mock = createMockFdbaseServer({ initialized: false });
  const opts = parseArgs(['--api-url', 'http://127.0.0.1:18089', '--verify'], {});

  const result = await seedWorkspaceShowcase(opts, { fetchImpl: mock.fetchImpl });
  assert.equal(result.authMethod, 'setup-init');
  assert.equal(result.space.name, SHOWCASE_CONSTANTS.defaultSpaceName);
  assert.equal(result.verification.passed, true);
});

test('--verify fails loudly when backend assertions are violated', async () => {
  const cases = [
    { failMode: 'few-trash', expected: /workspace\/nodes\/trash expected >= 2/ },
    { failMode: 'few-versions', expected: /kb\/pages\/\{id\}\/versions expected >= 3/ },
    { failMode: 'missing-computed', expected: /computed rollup\/formula values/ },
    { failMode: 'bad-flow', expected: /status="pending_approval"/ },
    { failMode: 'bad-aggregate', expected: /aggregate \(group_by status\) expected 200 \+ >= 2 grouped buckets/ },
  ];

  for (const tc of cases) {
    const mock = createMockFdbaseServer({ initialized: true, failMode: tc.failMode });
    const opts = parseArgs(['--token', 'test-jwt', '--verify'], {});
    await assert.rejects(
      () => seedWorkspaceShowcase(opts, { fetchImpl: mock.fetchImpl }),
      tc.expected,
    );
  }
});

test('buildDryRunSummary includes all W20 strong field types and W21/W24 view features', () => {
  const summary = buildDryRunSummary({});
  const roadmap = summary.tables.find((t) => t.name === SHOWCASE_CONSTANTS.roadmapTableName);
  assert.ok(roadmap);
  for (const strongType of ['multi_select', 'date_range', 'member', 'relation', 'rollup', 'formula']) {
    assert.ok(roadmap.strongTypes.includes(strongType), `missing strong type ${strongType}`);
  }
  const activeGrid = roadmap.savedViews.find((v) => v.id === 'view_grid_active');
  assert.equal(activeGrid.hasFilterGroup, true);
  assert.ok(activeGrid.sortCount >= 2);
  assert.equal(activeGrid.hasGroupBy, true);
});
