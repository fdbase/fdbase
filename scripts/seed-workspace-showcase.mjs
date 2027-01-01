#!/usr/bin/env node
/**
 * FDBase Knowledge Workspace & Multi-Dimensional Tables Showcase Seeder + E2E Verifier.
 *
 * Pure Node 20+ ESM, zero external dependencies, built-in fetch only, zero hardcoded credentials.
 *
 * Usage:
 *   node scripts/seed-workspace-showcase.mjs --dry-run
 *   node scripts/seed-workspace-showcase.mjs --api-url http://127.0.0.1:8080 --token <jwt> --verify
 *   node scripts/seed-workspace-showcase.mjs --api-url http://127.0.0.1:8080 --email <e> --password <p> --verify
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHOWCASE_CONSTANTS = Object.freeze({
  defaultApiUrl: 'http://127.0.0.1:8080',
  defaultSpaceName: 'FDBase 知识工作区体验空间',
  defaultSpaceDescription: 'FDBase 统一知识工作区、多维表与受控知识流端到端体验空间',
  feedbackTableName: '客户原声需求池',
  roadmapTableName: 'Q1 核心交付路线图',
  flagshipPageTitle: 'FDBase Q1 产品路线与知识中枢',
  flagshipCoverPreset: 'preset:sage',
  flagshipIcon: 'tone:rocket',
  architecturePageTitle: '架构设计评审纪要',
  architecturePageIcon: 'tone:layers',
  emptyDraftPageTitle: '新想法草稿',
  emptyDraftPageIcon: 'tone:lightbulb',
  embeddedFileName: 'FDBase-Q1-Architecture-Brief.md',
  embeddedFileTitle: 'FDBase Q1 架构白皮书原件',
  embeddedFileIcon: 'tone:paperclip',
  embeddedMeetingTitle: 'Q1 知识工作区验收评审会',
  feedbackTableIcon: 'tone:inbox',
  roadmapTableIcon: 'tone:compass',
  trashSamples: Object.freeze([
    Object.freeze({
      title: '旧版季度复盘草稿（待清理）',
      icon: 'tone:archive',
      content: '# 旧版季度复盘草稿\n\n此草稿已归档至工作区回收站，用于演示 W12 一键还原与彻底清理能力。\n',
    }),
    Object.freeze({
      title: '临时需求调研便签（已归档）',
      icon: 'tone:file',
      content: '# 临时需求调研便签\n\n此便签已软删除至工作区回收站，支持随时恢复并自动处理父节点提升。\n',
    }),
  ]),
});

const USAGE_TEXT = `Usage: node scripts/seed-workspace-showcase.mjs [options]

Options:
  --api-url <url>           Target FDBase server base URL (default: http://127.0.0.1:8080)
  --token <jwt>             Bearer JWT or API token (or env FDBASE_TOKEN)
  --email <email>           Login / setup admin email (or env FDBASE_EMAIL)
  --password <password>     Login / setup admin password (or env FDBASE_PASSWORD)
  --bootstrap-token <tok>   Local desktop bootstrap token (or env FDBASE_BOOTSTRAP_TOKEN)
  --space-id <uuid>         Target space UUID (default: first space or create showcase space)
  --dry-run                 Print full showcase payload summary without HTTP calls
  --verify                  Run full E2E API assertions after seeding
  -h, --help                Show this help message
`;

/**
 * Parses CLI flags with environment variable fallbacks. Never uses hardcoded credentials.
 */
export function parseArgs(argv = [], env = process.env) {
  const opts = {
    apiUrl: env.FDBASE_API_URL || SHOWCASE_CONSTANTS.defaultApiUrl,
    token: env.FDBASE_TOKEN || '',
    email: env.FDBASE_EMAIL || '',
    password: env.FDBASE_PASSWORD || '',
    bootstrapToken: env.FDBASE_BOOTSTRAP_TOKEN || '',
    spaceId: env.FDBASE_SPACE_ID || '',
    dryRun: false,
    verify: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--verify') {
      opts.verify = true;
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
 * Returns schema and 5 realistic customer feedback records for「客户原声需求池」.
 */
export function buildFeedbackTableSpec() {
  return {
    name: SHOWCASE_CONSTANTS.feedbackTableName,
    description: '汇总企业客户访谈、工单与内测共创群的真实原声需求，作为路线图关联数据源。',
    icon: SHOWCASE_CONSTANTS.feedbackTableIcon,
    fields: [
      {
        key: 'title',
        name: '需求标题',
        field_type: 'text',
        required: true,
        options_json: {},
        position: 0,
        width_px: 280,
      },
      {
        key: 'source',
        name: '来源渠道',
        field_type: 'select',
        required: true,
        options_json: {
          options: [
            { label: '企业客户访谈', color: 'blue' },
            { label: '工单反馈', color: 'amber' },
            { label: '社区论坛', color: 'green' },
            { label: '内测共创群', color: 'purple' },
          ],
        },
        position: 1,
        width_px: 150,
      },
      {
        key: 'impact_score',
        name: '影响分值',
        field_type: 'number',
        required: true,
        options_json: {},
        position: 2,
        width_px: 120,
      },
      {
        key: 'urgency',
        name: '紧急维度',
        field_type: 'multi_select',
        required: false,
        options_json: {
          options: [
            { label: '核心阻断', color: 'red' },
            { label: '高频体验', color: 'orange' },
            { label: '企业合规', color: 'blue' },
            { label: '增长杠杆', color: 'green' },
          ],
        },
        position: 3,
        width_px: 210,
      },
      {
        key: 'reported_date',
        name: '反馈日期',
        field_type: 'date',
        required: false,
        options_json: {},
        position: 4,
        width_px: 140,
      },
    ],
    records: [
      {
        data: {
          title: '大文档检索与大纲定位响应优化',
          source: '企业客户访谈',
          impact_score: 92,
          urgency: ['高频体验', '核心阻断'],
          reported_date: '2026-01-08',
        },
        body_markdown: '客户在万字技术方案中高频使用页内查找与右侧大纲跳读，期望实时同步章节高亮。',
      },
      {
        data: {
          title: '多维表跨表关联与自动汇总公式',
          source: '内测共创群',
          impact_score: 95,
          urgency: ['核心阻断', '增长杠杆'],
          reported_date: '2026-01-12',
        },
        body_markdown: '产品与研发团队需要直接从路线图关联客户原声，并自动计算影响分总和与优先级。',
      },
      {
        data: {
          title: '文档误删后树内回收站一键还原',
          source: '工单反馈',
          impact_score: 84,
          urgency: ['企业合规', '高频体验'],
          reported_date: '2026-01-15',
        },
        body_markdown: '协作空间成员误删节点后需在左侧树内直接查看回收站并一键恢复原层级位置。',
      },
      {
        data: {
          title: '合同原件解析后经人工审批写入台账',
          source: '企业客户访谈',
          impact_score: 88,
          urgency: ['企业合规', '增长杠杆'],
          reported_date: '2026-01-19',
        },
        body_markdown: '法务与交付希望文件入库后先经 Refinery 提炼摘要，在 HITL 审批确认后再落表。',
      },
      {
        data: {
          title: '文档内直接嵌入活多维表与会议纪要卡',
          source: '社区论坛',
          impact_score: 90,
          urgency: ['高频体验', '增长杠杆'],
          reported_date: '2026-01-23',
        },
        body_markdown: '评审文档需要原地筛选多维表并切换文件双面视图，避免多窗口来回跳转。',
      },
    ],
  };
}

/**
 * Returns schema (all W20 strong field types), 8 realistic records, and 5 Saved Views
 * (W21 recursive filter_group + multi-level sorts + group_by + W24 Dashboard) for「Q1 核心交付路线图」.
 */
export function buildRoadmapTableSpec({
  feedbackTableId,
  feedbackRecordIds = [],
  ownerMember = { id: 'owner-showcase', name: '产品架构负责人' },
}) {
  const fb = (idx) => {
    if (feedbackRecordIds.length === 0) return [];
    return [feedbackRecordIds[idx % feedbackRecordIds.length]];
  };
  const fbPair = (a, b) => {
    if (feedbackRecordIds.length === 0) return [];
    const first = feedbackRecordIds[a % feedbackRecordIds.length];
    const second = feedbackRecordIds[b % feedbackRecordIds.length];
    return first === second ? [first] : [first, second];
  };

  return {
    name: SHOWCASE_CONSTANTS.roadmapTableName,
    description: '覆盖 W20 强类型字段、跨表 Relation/Rollup/Formula 与 W21/W24 五大视图的 Q1 交付主表。',
    icon: SHOWCASE_CONSTANTS.roadmapTableIcon,
    fields: [
      {
        key: 'title',
        name: '交付项',
        field_type: 'text',
        required: true,
        options_json: {},
        position: 0,
        width_px: 260,
      },
      {
        key: 'status',
        name: '交付状态',
        field_type: 'select',
        required: true,
        options_json: {
          options: [
            { label: '规划中', color: 'slate' },
            { label: '进行中', color: 'blue' },
            { label: '评审中', color: 'amber' },
            { label: '已完成', color: 'green' },
          ],
        },
        position: 1,
        width_px: 130,
      },
      {
        key: 'tags',
        name: '模块标签',
        field_type: 'multi_select',
        required: false,
        options_json: {
          options: [
            { label: '编辑器', color: 'blue' },
            { label: '多维表', color: 'purple' },
            { label: '知识树', color: 'green' },
            { label: 'AI 闭环', color: 'amber' },
            { label: '桌面体验', color: 'slate' },
          ],
        },
        position: 2,
        width_px: 190,
      },
      {
        key: 'schedule',
        name: '排期区间',
        field_type: 'date',
        required: false,
        options_json: {
          semantic_type: 'date_range',
          include_time: false,
          reminder_at: '2026-02-15T09:00:00Z',
        },
        position: 3,
        width_px: 220,
      },
      {
        key: 'owner',
        name: '负责人',
        field_type: 'text',
        required: false,
        options_json: {
          semantic_type: 'member',
          multiple: false,
        },
        position: 4,
        width_px: 150,
      },
      {
        key: 'effort_points',
        name: '工作量点',
        field_type: 'number',
        required: true,
        options_json: {},
        position: 5,
        width_px: 110,
      },
      {
        key: 'done',
        name: '已验收',
        field_type: 'boolean',
        required: false,
        options_json: {},
        position: 6,
        width_px: 90,
      },
      {
        key: 'customer_feedback',
        name: '关联原声',
        field_type: 'text',
        required: false,
        options_json: {
          semantic_type: 'relation',
          target_table_id: feedbackTableId,
          display_field: 'title',
          multiple: true,
        },
        position: 7,
        width_px: 200,
      },
      {
        key: 'feedback_count',
        name: '原声条数',
        field_type: 'text',
        required: false,
        options_json: {
          semantic_type: 'rollup',
          relation_field: 'customer_feedback',
          target_field: 'title',
          agg: 'count',
        },
        position: 8,
        width_px: 110,
      },
      {
        key: 'linked_impact_sum',
        name: '原声影响总分',
        field_type: 'text',
        required: false,
        options_json: {
          semantic_type: 'rollup',
          relation_field: 'customer_feedback',
          target_field: 'impact_score',
          agg: 'sum',
        },
        position: 9,
        width_px: 130,
      },
      {
        key: 'priority_score',
        name: '综合优先级分',
        field_type: 'text',
        required: false,
        options_json: {
          semantic_type: 'formula',
          expression: 'ROUND({linked_impact_sum} * 0.6 + {effort_points} * 4 + IF({status} == "进行中", 15, 0), 1)',
        },
        position: 10,
        width_px: 130,
      },
    ],
    records: [
      {
        data: {
          title: 'W11–W12 知识树真拖拽排序与树内回收站闭环',
          status: '已完成',
          tags: ['知识树', '桌面体验'],
          schedule: { start: '2026-01-10', end: '2026-01-24', reminder_at: '2026-01-23T09:00:00Z' },
          owner: ownerMember,
          effort_points: 8,
          done: true,
          customer_feedback: fb(2),
        },
        body_markdown: '完成左侧知识树拖拽重排、防环校验、全局快捷键导航与树内回收站一键还原。',
      },
      {
        data: {
          title: 'W15–W17 块级 Callout、Toggle、公式、Mermaid 与图片缩放',
          status: '已完成',
          tags: ['编辑器', '桌面体验'],
          schedule: { start: '2026-01-18', end: '2026-02-02', reminder_at: '2026-02-01T09:00:00Z' },
          owner: ownerMember,
          effort_points: 10,
          done: true,
          customer_feedback: fbPair(0, 4),
        },
        body_markdown: '所有富媒体块均保持纯 Markdown/HTML 无损投影，导出 Obsidian 零丢失。',
      },
      {
        data: {
          title: 'W18 页内查找替换、大纲联动高亮与 DiffView 版本回溯',
          status: '评审中',
          tags: ['编辑器', '知识树'],
          schedule: { start: '2026-02-01', end: '2026-02-14', reminder_at: '2026-02-13T09:00:00Z' },
          owner: ownerMember,
          effort_points: 9,
          done: false,
          customer_feedback: fbPair(0, 2),
        },
        body_markdown: '接入 kb_page_versions 去重快照表，支持按版本对比正文差异与可逆回滚。',
      },
      {
        data: {
          title: 'W20 多维表强类型字段与跨表 Relation/Rollup/Formula 引擎',
          status: '进行中',
          tags: ['多维表'],
          schedule: { start: '2026-02-05', end: '2026-02-22', reminder_at: '2026-02-20T09:00:00Z' },
          owner: ownerMember,
          effort_points: 13,
          done: false,
          customer_feedback: fbPair(1, 3),
        },
        body_markdown: '纯 Rust 安全公式求值器与跨表 Rollup 聚合，100% 兼容既有 PG17 表结构。',
      },
      {
        data: {
          title: 'W21 高级 AND/OR 组合筛选组、多级排序与分组折叠持久化',
          status: '进行中',
          tags: ['多维表', '桌面体验'],
          schedule: { start: '2026-02-12', end: '2026-02-28', reminder_at: '2026-02-26T09:00:00Z' },
          owner: ownerMember,
          effort_points: 8,
          done: false,
          customer_feedback: fb(1),
        },
        body_markdown: '支持递归 filter_group、多级 sorts 与 group_by 折叠状态写入 views_json 跨端同步。',
      },
      {
        data: {
          title: 'W24 仪表盘第 5 视图与多维聚合 Bento 指标卡',
          status: '评审中',
          tags: ['多维表', 'AI 闭环'],
          schedule: { start: '2026-02-20', end: '2026-03-06', reminder_at: '2026-03-05T09:00:00Z' },
          owner: ownerMember,
          effort_points: 7,
          done: false,
          customer_feedback: fbPair(1, 4),
        },
        body_markdown: '复用 ADR-0004 Bento 网格与 tables/aggregate 接口，在表内一键切出统计仪表盘。',
      },
      {
        data: {
          title: 'W25–W26 fdb-embed 原生实时多维表、双面文件卡与会议卡',
          status: '进行中',
          tags: ['编辑器', '多维表'],
          schedule: { start: '2026-02-24', end: '2026-03-14', reminder_at: '2026-03-12T09:00:00Z' },
          owner: ownerMember,
          effort_points: 11,
          done: false,
          customer_feedback: fbPair(4, 3),
        },
        body_markdown: '正文 fdb-embed 代码块原地渲染活表视图、原件/Refinery 双面卡及会议行动项卡。',
      },
      {
        data: {
          title: 'W28 受控知识流管道与 HITL 审批写表及主页钉选',
          status: '规划中',
          tags: ['AI 闭环', '知识树'],
          schedule: { start: '2026-03-08', end: '2026-03-25', reminder_at: '2026-03-22T09:00:00Z' },
          owner: ownerMember,
          effort_points: 12,
          done: false,
          customer_feedback: fbPair(3, 4),
        },
        body_markdown: '通过 knowledge-flow 路由先产出 pending_approval 预览计划，确认后自动写表建页钉主页。',
      },
    ],
    views: [
      {
        id: 'view_grid_active',
        name: '核心推进总览',
        kind: 'grid',
        viewMode: 'grid',
        filterField: '__all__',
        filterValue: '',
        filter_group: {
          op: 'and',
          conditions: [
            { field: 'title', op: 'is_not_empty' },
            {
              op: 'or',
              conditions: [
                { field: 'status', op: 'in', value: ['进行中', '评审中'] },
                { field: 'effort_points', op: 'gte', value: 8 },
              ],
            },
          ],
        },
        sorts: [
          { field: 'effort_points', dir: 'desc' },
          { field: 'title', dir: 'asc' },
        ],
        group_by: {
          field: 'status',
          collapsed_groups: ['规划中'],
        },
        sort_field: 'effort_points',
        sort_dir: 'desc',
        sortKey: 'effort_points',
        sortDirection: 'descending',
      },
      {
        id: 'view_kanban_status',
        name: '状态看板',
        kind: 'kanban',
        viewMode: 'kanban',
        group_by_field: 'status',
        group_by: {
          field: 'status',
          collapsed_groups: [],
        },
        sorts: [{ field: 'effort_points', dir: 'desc' }],
        filterField: '__all__',
        filterValue: '',
      },
      {
        id: 'view_gallery_modules',
        name: '模块画廊',
        kind: 'gallery',
        viewMode: 'gallery',
        sorts: [{ field: 'title', dir: 'asc' }],
        group_by: {
          field: 'status',
          collapsed_groups: [],
        },
        filterField: '__all__',
        filterValue: '',
      },
      {
        id: 'view_calendar_schedule',
        name: '排期日历',
        kind: 'calendar',
        viewMode: 'calendar',
        date_field: 'schedule',
        sorts: [{ field: 'schedule', dir: 'asc' }],
        filterField: '__all__',
        filterValue: '',
      },
      {
        id: 'view_dashboard_kpi',
        name: '仪表盘',
        kind: 'dashboard',
        viewMode: 'dashboard',
        group_by: {
          field: 'status',
          collapsed_groups: [],
        },
        dashboard: {
          layout: 'bento',
          widgets: [
            { id: 'kpi_total', type: 'metric', title: '交付项总数', op: 'count' },
            {
              id: 'kpi_effort_by_status',
              type: 'bar',
              title: '各状态工作量分布',
              group_by: 'status',
              metric: { alias: 'total_effort', op: 'sum', field: 'effort_points' },
            },
          ],
        },
        filterField: '__all__',
        filterValue: '',
      },
    ],
  };
}

/**
 * Builds 4 sequential meaningful Markdown revisions (initial v1 + 3 sequential updates)
 * for the flagship page so W18 version history has >= 3 distinct snapshots ready for DiffView.
 */
export function buildFlagshipPageRevisions({
  spaceId,
  roadmapTableId,
  fileDocId,
  meetingId,
}) {
  const tableEmbed = JSON.stringify({
    kind: 'table',
    id: roadmapTableId,
    spaceId,
    uri: `fdb://${spaceId}/table/${roadmapTableId}`,
    view: 'view_grid_active',
    title: SHOWCASE_CONSTANTS.roadmapTableName,
  });

  const fileEmbed = JSON.stringify({
    kind: 'file',
    id: fileDocId,
    spaceId,
    uri: `fdb://${spaceId}/file/${fileDocId}`,
    title: SHOWCASE_CONSTANTS.embeddedFileTitle,
    pluginId: 'core.kb',
  });

  const meetingEmbed = JSON.stringify({
    kind: 'meeting',
    id: meetingId,
    spaceId,
    uri: `fdb://${spaceId}/meeting/${meetingId}`,
    title: SHOWCASE_CONSTANTS.embeddedMeetingTitle,
    pluginId: 'core.meetings',
  });

  const v1 = [
    `# ${SHOWCASE_CONSTANTS.flagshipPageTitle}`,
    '',
    '> [!NOTE]',
    '> v1 初稿：建立 Q1 统一知识工作区与多维表交付总览框架，待补充数学优先级模型与实时互嵌画布。',
    '',
    '## 一、季度核心目标',
    '',
    '- 统一知识树：实现页面、多维表与原件文件在同一层级树中自由嵌套与收藏置顶。',
    '- 强类型多维表：补全跨表关联、聚合汇总、安全公式与五大视图持久化。',
    '- 受控知识流：验证 HITL 预览审批与自动化沉淀闭环。',
  ].join('\n');

  const v2 = [
    `# ${SHOWCASE_CONSTANTS.flagshipPageTitle}`,
    '',
    '> [!NOTE]',
    '> v2 架构演进：补充系统知识流拓扑图与优先级量化公式，明确跨模块数据流向。',
    '',
    '## 一、系统知识流架构',
    '',
    '```mermaid',
    'flowchart LR',
    '  File["原件文件 (core.kb)"] --> Refinery["文档精炼 (core.refinery)"]',
    '  Refinery --> HITL["HITL 审批预览 (knowledge-flow)"]',
    '  HITL --> Table["Q1 核心交付路线图 (core.tables)"]',
    '  Table --> Page["知识中枢页面 (fdb-embed)"]',
    '  Page --> Home["主页 Bento 仪表盘 (core.home)"]',
    '```',
    '',
    '## 二、优先级量化模型',
    '',
    '每个交付项的综合优先级分按行内公式 $P = 0.6 \\cdot S_{\\text{impact}} + 4 \\cdot E + B_{\\text{active}}$ 实时求值：',
    '',
    '$$',
    'P_i = \\operatorname{round}\\!\\left(0.6 \\sum_{j \\in R_i} \\text{impact}_j + 4 \\cdot \\text{effort}_i + 15 \\cdot \\mathbb{I}[\\text{status}_i = \\text{进行中}],\\; 1\\right)',
    '$$',
  ].join('\n');

  const v3 = [
    v2,
    '',
    '## 三、可视化拓扑与折叠验收清单',
    '',
    '![FDBase 统一知识工作区与文表互嵌拓扑|width=640|align=center](https://fdbase.dev/assets/workspace-architecture-diagram.png)',
    '',
    '<details>',
    '<summary>展开查看 W1–W30 知识工作区验收要点</summary>',
    '',
    '- 统一知识树：支持拖拽排序、置顶收藏与树内回收站一键还原（W11/W12）。',
    '- 富文本块级体验：支持 Callout、Toggle、行内/块级公式、Mermaid 与图片缩放（W15–W17）。',
    '- 强类型多维表：支持 Relation、Rollup、Formula、AND/OR 筛选组与仪表盘视图（W20–W24）。',
    '',
    '</details>',
  ].join('\n');

  const v4 = [
    `# ${SHOWCASE_CONSTANTS.flagshipPageTitle}`,
    '',
    '> [!NOTE]',
    '> 本中枢页集中呈现 FDBase Q1 知识工作区全链路能力：多级标题大纲、Callout、Toggle、LaTeX 公式、Mermaid 架构图、带对齐指令的插图与 3 枚实时 `fdb-embed` 活画布卡片。',
    '',
    '## 一、季度交付架构总览',
    '',
    '### 1.1 受控知识流端到端拓扑',
    '',
    '```mermaid',
    'flowchart LR',
    '  File["原件文件 (core.kb)"] --> Refinery["文档精炼 (core.refinery)"]',
    '  Refinery --> HITL["HITL 审批预览 (knowledge-flow)"]',
    '  HITL --> Table["Q1 核心交付路线图 (core.tables)"]',
    '  Table --> Page["知识中枢页面 (fdb-embed)"]',
    '  Page --> Home["主页 Bento 仪表盘 (core.home)"]',
    '```',
    '',
    '![FDBase 统一知识工作区与文表互嵌拓扑|width=640|align=center](https://fdbase.dev/assets/workspace-architecture-diagram.png)',
    '',
    '### 1.2 优先级动态公式模型',
    '',
    '路线图综合优先级分由行内公式 $P = 0.6 \\cdot S_{\\text{impact}} + 4 \\cdot E + B_{\\text{active}}$ 驱动，并与「客户原声需求池」通过 Rollup 实时联动：',
    '',
    '$$',
    'P_i = \\operatorname{round}\\!\\left(0.6 \\sum_{j \\in R_i} \\text{impact}_j + 4 \\cdot \\text{effort}_i + 15 \\cdot \\mathbb{I}[\\text{status}_i = \\text{进行中}],\\; 1\\right)',
    '$$',
    '',
    '<details>',
    '<summary>展开查看 W1–W30 知识工作区核心验收项</summary>',
    '',
    '- 统一知识树：支持多层级父子嵌套、置顶收藏与树内回收站还原（W11/W12）。',
    '- 版本回溯：本页包含多轮真实历史快照，可直接通过 DiffView 对比恢复（W18）。',
    '- 多维表五视图：涵盖核心推进总览、状态看板、模块画廊、排期日历与仪表盘（W20–W24）。',
    '- 受控知识流：通过 `knowledge-flow` 接口在落库前提供 HITL 审批预览（W28）。',
    '',
    '</details>',
    '',
    '## 二、实时互嵌画布（fdb-embed）',
    '',
    '### 2.1 活多维表视图：Q1 核心交付路线图',
    '',
    '```fdb-embed',
    tableEmbed,
    '```',
    '',
    '### 2.2 双面文件卡片：原件预览与 Refinery 结构化摘要',
    '',
    '```fdb-embed',
    fileEmbed,
    '```',
    '',
    '### 2.3 会议与日程卡片：Q1 验收评审会',
    '',
    '```fdb-embed',
    meetingEmbed,
    '```',
    '',
    '## 三、子页面导航',
    '',
    `- [[${SHOWCASE_CONSTANTS.architecturePageTitle}]]：记录架构关键决策与跨端契约评审结论。`,
    `- [[${SHOWCASE_CONSTANTS.emptyDraftPageTitle}]]：空白文档节点，用于直接体验 W4 空页面起步器。`,
  ].join('\n');

  return [v1, v2, v3, v4];
}

export function buildArchitectureReviewMarkdown() {
  return [
    `# ${SHOWCASE_CONSTANTS.architecturePageTitle}`,
    '',
    '> [!NOTE]',
    '> 评审结论已同步回「FDBase Q1 产品路线与知识中枢」，所有数据契约均保持向后兼容。',
    '',
    '## 核心评审结论',
    '',
    '1. `workspace_nodes` 仅保存轻量树骨架与 `target_uri`，不引入跨模块 SQL 外键。',
    '2. 多维表 W20 强类型字段通过 `options_json.semantic_type` 声明，保持既有列类型稳定。',
    '3. 文档版本历史按内容指纹去重写入 `kb_page_versions`，每次还原均可逆。',
  ].join('\n');
}

export function buildEmbeddedFileMarkdown() {
  return [
    '# FDBase Q1 架构白皮书原件',
    '',
    '## 核心摘要',
    '',
    '- 架构宪法：PG17 单真源 + 统一知识树 + 插件化核心模块。',
    '- 互嵌标准：所有 `fdb-embed` 块使用标准 JSON/URI 契约，插件停用时降级为统一锁态卡。',
    '- 知识流治理：File -> Refinery -> HITL Approval -> Tables -> Summary Page -> Home Bento。',
  ].join('\n');
}

/**
 * Builds a complete dry-run summary payload without performing any HTTP requests.
 */
export function buildDryRunSummary(options = {}) {
  const placeholderSpaceId = options.spaceId || '00000000-0000-0000-0000-000000000001';
  const placeholderFeedbackId = '00000000-0000-0000-0000-000000000101';
  const placeholderRoadmapId = '00000000-0000-0000-0000-000000000102';
  const placeholderFileId = '00000000-0000-0000-0000-000000000103';
  const placeholderMeetingId = '00000000-0000-0000-0000-000000000104';

  const feedbackTable = buildFeedbackTableSpec();
  const feedbackRecordIds = feedbackTable.records.map(
    (_, idx) => `00000000-0000-0000-0000-00000000020${idx + 1}`,
  );
  const roadmapTable = buildRoadmapTableSpec({
    feedbackTableId: placeholderFeedbackId,
    feedbackRecordIds,
  });
  const revisions = buildFlagshipPageRevisions({
    spaceId: placeholderSpaceId,
    roadmapTableId: placeholderRoadmapId,
    fileDocId: placeholderFileId,
    meetingId: placeholderMeetingId,
  });

  return {
    mode: 'dry-run',
    apiUrl: options.apiUrl || SHOWCASE_CONSTANTS.defaultApiUrl,
    targetSpace: options.spaceId || SHOWCASE_CONSTANTS.defaultSpaceName,
    verifyEnabled: Boolean(options.verify),
    tables: [
      {
        name: feedbackTable.name,
        icon: feedbackTable.icon,
        fieldCount: feedbackTable.fields.length,
        fieldKeys: feedbackTable.fields.map((f) => f.key),
        recordCount: feedbackTable.records.length,
      },
      {
        name: roadmapTable.name,
        icon: roadmapTable.icon,
        fieldCount: roadmapTable.fields.length,
        fieldKeys: roadmapTable.fields.map((f) => f.key),
        strongTypes: roadmapTable.fields.map(
          (f) => f.options_json?.semantic_type || f.field_type,
        ),
        recordCount: roadmapTable.records.length,
        savedViews: roadmapTable.views.map((v) => ({
          id: v.id,
          name: v.name,
          kind: v.kind,
          hasFilterGroup: Boolean(v.filter_group),
          sortCount: Array.isArray(v.sorts) ? v.sorts.length : 0,
          hasGroupBy: Boolean(v.group_by),
        })),
      },
    ],
    workspaceTree: [
      {
        title: SHOWCASE_CONSTANTS.flagshipPageTitle,
        kind: 'page',
        icon: SHOWCASE_CONSTANTS.flagshipIcon,
        cover_url: SHOWCASE_CONSTANTS.flagshipCoverPreset,
        is_pinned: true,
        sequentialRevisions: revisions.length,
        embedKinds: ['table', 'file', 'meeting'],
        children: [
          {
            title: SHOWCASE_CONSTANTS.architecturePageTitle,
            kind: 'page',
            icon: SHOWCASE_CONSTANTS.architecturePageIcon,
          },
          {
            title: SHOWCASE_CONSTANTS.emptyDraftPageTitle,
            kind: 'page',
            icon: SHOWCASE_CONSTANTS.emptyDraftPageIcon,
            emptyBody: true,
          },
          {
            title: SHOWCASE_CONSTANTS.embeddedFileTitle,
            kind: 'file',
            icon: SHOWCASE_CONSTANTS.embeddedFileIcon,
          },
        ],
      },
      {
        title: SHOWCASE_CONSTANTS.roadmapTableName,
        kind: 'table',
        icon: SHOWCASE_CONSTANTS.roadmapTableIcon,
        is_pinned: true,
        children: [
          {
            title: SHOWCASE_CONSTANTS.feedbackTableName,
            kind: 'table',
            icon: SHOWCASE_CONSTANTS.feedbackTableIcon,
          },
        ],
      },
    ],
    trashEntries: SHOWCASE_CONSTANTS.trashSamples.map((s) => ({
      title: s.title,
      icon: s.icon,
    })),
    flagshipFinalMarkdownPreviewBytes: Buffer.byteLength(revisions[revisions.length - 1], 'utf8'),
  };
}

/**
 * Creates a lightweight HTTP JSON/FormData API client using built-in fetch.
 */
export function createApiClient({ apiUrl, token = '', fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Built-in fetch is unavailable; Node 20+ is required.');
  }
  const base = apiUrl.replace(/\/+$/, '');
  let authToken = token;

  async function request(method, routePath, { body, formData, headers = {}, allowStatus = [] } = {}) {
    const reqHeaders = { ...headers };
    if (authToken) {
      reqHeaders.Authorization = `Bearer ${authToken}`;
    }
    let payload;
    if (formData !== undefined) {
      payload = formData;
    } else if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const url = `${base}${routePath}`;
    const res = await fetchImpl(url, {
      method,
      headers: reqHeaders,
      body: payload,
    });

    const contentType = res.headers?.get?.('content-type') || '';
    const text = await res.text();
    let data = null;
    if (text) {
      if (contentType.includes('application/json') || text.startsWith('{') || text.startsWith('[')) {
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

    return { status: res.status, ok: res.ok, data };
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
 * or local uninitialized setup bootstrap.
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

  // Check first-run setup status so uninitialized local dev servers work out of the box.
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
      site_name: 'FDBase Showcase',
      admin_email: adminEmail,
      admin_display_name: 'Workspace Owner',
      admin_password: adminPassword,
      default_space_name: SHOWCASE_CONSTANTS.defaultSpaceName,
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

async function resolveOrCreateSpace(client, requestedSpaceId, defaultSpaceFromInit) {
  if (requestedSpaceId) {
    const spacesRes = await client.get('/api/v1/spaces');
    const found = (spacesRes.data || []).find((s) => s.id === requestedSpaceId);
    if (!found) {
      throw new Error(`Requested --space-id '${requestedSpaceId}' was not found in visible spaces.`);
    }
    return found;
  }

  const spacesRes = await client.get('/api/v1/spaces');
  const spaces = Array.isArray(spacesRes.data) ? spacesRes.data : [];
  if (spaces.length > 0) {
    return spaces[0];
  }
  if (defaultSpaceFromInit) {
    return defaultSpaceFromInit;
  }

  const created = await client.post('/api/v1/spaces', {
    name: SHOWCASE_CONSTANTS.defaultSpaceName,
    description: SHOWCASE_CONSTANTS.defaultSpaceDescription,
  });
  return created.data;
}

async function ensureTableAndRecords(client, spaceId, spec, existingTables) {
  let tableSummary = existingTables.find((t) => t.name === spec.name) || null;
  let detail;

  if (!tableSummary) {
    const created = await client.post('/api/v1/tables', {
      space_id: spaceId,
      name: spec.name,
      description: spec.description,
      icon: spec.icon,
      fields: spec.fields,
    });
    detail = created.data;
    tableSummary = detail.table;
  } else {
    await client.patch(`/api/v1/tables/${tableSummary.id}`, {
      description: spec.description,
      icon: spec.icon,
    });
    detail = (await client.get(`/api/v1/tables/${tableSummary.id}`)).data;
    const existingFieldsByKey = new Map((detail.fields || []).map((f) => [f.key, f]));

    for (const desired of spec.fields) {
      const curr = existingFieldsByKey.get(desired.key);
      if (!curr) {
        await client.post(`/api/v1/tables/${tableSummary.id}/fields`, desired);
      } else {
        const currOpts = JSON.stringify(curr.options_json || {});
        const desiredOpts = JSON.stringify(desired.options_json || {});
        if (
          curr.name !== desired.name ||
          curr.field_type !== desired.field_type ||
          currOpts !== desiredOpts
        ) {
          await client.patch(`/api/v1/tables/${tableSummary.id}/fields/${curr.id}`, {
            name: desired.name,
            field_type: desired.field_type,
            required: desired.required,
            options_json: desired.options_json,
            position: desired.position,
            width_px: desired.width_px,
          });
        }
      }
    }
    detail = (await client.get(`/api/v1/tables/${tableSummary.id}`)).data;
  }

  const existingRecordsRes = await client.get(`/api/v1/tables/${tableSummary.id}/records?limit=200`);
  const existingRecords = existingRecordsRes.data?.records || [];
  const byTitle = new Map();
  for (const rec of existingRecords) {
    const t = rec?.data?.title;
    if (typeof t === 'string' && !byTitle.has(t)) {
      byTitle.set(t, rec);
    }
  }

  const syncedRecords = [];
  for (const item of spec.records) {
    const existing = byTitle.get(item.data.title);
    if (existing) {
      const updated = await client.patch(
        `/api/v1/tables/${tableSummary.id}/records/${existing.id}`,
        {
          data: item.data,
          body_markdown: item.body_markdown,
        },
      );
      syncedRecords.push(updated.data);
    } else {
      const created = await client.post(`/api/v1/tables/${tableSummary.id}/records`, {
        data: item.data,
        body_markdown: item.body_markdown,
      });
      syncedRecords.push(created.data);
    }
  }

  if (Array.isArray(spec.views) && spec.views.length > 0) {
    await client.patch(`/api/v1/tables/${tableSummary.id}/views`, {
      views: spec.views,
    });
  }

  return {
    table: detail.table,
    fields: detail.fields,
    records: syncedRecords,
  };
}

async function ensureEmbeddedFile(client, spaceId, existingDocs) {
  const existing = existingDocs.find(
    (d) => d.title === SHOWCASE_CONSTANTS.embeddedFileName || d.title === SHOWCASE_CONSTANTS.embeddedFileTitle,
  );
  if (existing) {
    return existing;
  }

  const form = new FormData();
  form.append('space_id', spaceId);
  const blob = new Blob([buildEmbeddedFileMarkdown()], { type: 'text/markdown' });
  form.append('file', blob, SHOWCASE_CONSTANTS.embeddedFileName);

  const uploaded = await client.request('POST', '/api/v1/kb/upload', { formData: form });
  return uploaded.data;
}

async function ensureEmbeddedMeeting(client, spaceId) {
  const listRes = await client.get(`/api/v1/meetings?space_id=${encodeURIComponent(spaceId)}`, {
    allowStatus: [404],
  });
  if (!listRes.ok) {
    // core.meetings plugin may be disabled; keep deterministic showcase reference ID.
    return {
      id: '00000000-0000-4000-8000-000000000901',
      title: SHOWCASE_CONSTANTS.embeddedMeetingTitle,
      created: false,
      pluginDisabled: true,
    };
  }

  const existing = (listRes.data || []).find(
    (m) => m.title === SHOWCASE_CONSTANTS.embeddedMeetingTitle,
  );
  if (existing) {
    return { id: existing.id, title: existing.title, created: false, pluginDisabled: false };
  }

  const created = await client.post('/api/v1/meetings', {
    space_id: spaceId,
    title: SHOWCASE_CONSTANTS.embeddedMeetingTitle,
    status: 'scheduled',
    started_at: '2026-03-18T06:00:00Z',
    ended_at: '2026-03-18T07:00:00Z',
    location: 'FDBase 会议室 A / 线上同步',
    participants: ['产品负责人', '桌面端架构师', '后端核心研发'],
    summary_md: '核验 W1–W30 知识工作区全链路功能、多维表强类型字段与 HITL 知识流审批。',
    notes_md: '- 确认首页与知识树零 Emoji 规范。\n- 复核版本历史 DiffView 对比恢复路径。',
  });
  const meeting = created.data?.meeting || created.data;
  return { id: meeting.id, title: meeting.title, created: true, pluginDisabled: false };
}

async function ensureFlagshipPageWithHistory(client, spaceId, existingDocs, revisions) {
  const existing = existingDocs.find(
    (d) => d.title === SHOWCASE_CONSTANTS.flagshipPageTitle && d.kind === 'markdown',
  );

  let doc;
  let updatesApplied = 0;

  if (!existing) {
    const created = await client.post('/api/v1/kb/documents', {
      space_id: spaceId,
      folder_id: null,
      title: SHOWCASE_CONSTANTS.flagshipPageTitle,
      content_md: revisions[0],
    });
    doc = created.data;

    for (let i = 1; i < revisions.length; i += 1) {
      const updated = await client.patch(`/api/v1/kb/documents/${doc.id}`, {
        title: SHOWCASE_CONSTANTS.flagshipPageTitle,
        content_md: revisions[i],
      });
      doc = updated.data;
      updatesApplied += 1;
    }
  } else {
    const fullDoc = (await client.get(`/api/v1/kb/documents/${existing.id}`)).data;
    doc = fullDoc;
    const versionsRes = await client.get(
      `/api/v1/spaces/${spaceId}/kb/pages/${doc.id}/versions`,
      { allowStatus: [404] },
    );
    const currentVersions = versionsRes.ok ? versionsRes.data?.versions || [] : [];
    const finalContent = revisions[revisions.length - 1];

    if (currentVersions.length < 3) {
      const startIndex = Math.max(0, revisions.length - (3 - currentVersions.length) - 1);
      for (let i = startIndex; i < revisions.length; i += 1) {
        if (doc.content_md !== revisions[i]) {
          const updated = await client.patch(`/api/v1/kb/documents/${doc.id}`, {
            title: SHOWCASE_CONSTANTS.flagshipPageTitle,
            content_md: revisions[i],
          });
          doc = updated.data;
          updatesApplied += 1;
        }
      }
    } else if (doc.content_md !== finalContent) {
      const updated = await client.patch(`/api/v1/kb/documents/${doc.id}`, {
        title: SHOWCASE_CONSTANTS.flagshipPageTitle,
        content_md: finalContent,
      });
      doc = updated.data;
      updatesApplied += 1;
    }
  }

  return { doc, updatesApplied };
}

async function ensureMarkdownDocument(client, spaceId, existingDocs, { title, contentMd }) {
  const existing = existingDocs.find((d) => d.title === title && d.kind === 'markdown');
  if (!existing) {
    const created = await client.post('/api/v1/kb/documents', {
      space_id: spaceId,
      folder_id: null,
      title,
      content_md: contentMd,
    });
    return created.data;
  }

  const fullDoc = (await client.get(`/api/v1/kb/documents/${existing.id}`)).data;
  if (fullDoc.content_md !== contentMd) {
    const updated = await client.patch(`/api/v1/kb/documents/${fullDoc.id}`, {
      title,
      content_md: contentMd,
    });
    return updated.data;
  }
  return fullDoc;
}

async function ensureWorkspaceNode(client, spaceId, activeNodes, spec) {
  let node =
    activeNodes.find((n) => n.target_uri === spec.targetUri) ||
    activeNodes.find(
      (n) => n.node_kind === spec.nodeKind && n.title_cache === spec.titleCache,
    ) ||
    null;

  if (!node) {
    const created = await client.post(`/api/v1/spaces/${spaceId}/workspace/nodes`, {
      parent_id: spec.parentId ?? null,
      position: spec.position,
      provider_plugin: spec.providerPlugin,
      node_kind: spec.nodeKind,
      target_uri: spec.targetUri,
      title_cache: spec.titleCache,
      icon: spec.icon ?? null,
      cover_url: spec.coverUrl ?? null,
      cover_position: spec.coverPosition ?? 0.5,
    });
    node = created.data;
    activeNodes.push(node);
  }

  const needsPatch =
    (node.parent_id ?? null) !== (spec.parentId ?? null) ||
    node.position !== spec.position ||
    node.title_cache !== spec.titleCache ||
    (node.icon ?? null) !== (spec.icon ?? null) ||
    (node.cover_url ?? null) !== (spec.coverUrl ?? null) ||
    Boolean(node.is_pinned) !== Boolean(spec.isPinned);

  if (needsPatch) {
    const patched = await client.patch(`/api/v1/workspace/nodes/${node.id}`, {
      parent_id: spec.parentId ?? null,
      position: spec.position,
      title_cache: spec.titleCache,
      icon: spec.icon ?? null,
      cover_url: spec.coverUrl ?? null,
      cover_position: spec.coverPosition ?? 0.5,
      is_pinned: Boolean(spec.isPinned),
    });
    node = patched.data;
    const idx = activeNodes.findIndex((n) => n.id === node.id);
    if (idx >= 0) activeNodes[idx] = node;
  }

  return node;
}

async function ensureTrashSampleNodes(client, spaceId, activeNodes, existingDocs) {
  const trashRes = await client.get(`/api/v1/spaces/${spaceId}/workspace/nodes/trash`);
  const trashNodes = Array.isArray(trashRes.data?.nodes) ? [...trashRes.data.nodes] : [];
  const results = [];

  for (let i = 0; i < SHOWCASE_CONSTANTS.trashSamples.length; i += 1) {
    const sample = SHOWCASE_CONSTANTS.trashSamples[i];
    const alreadyTrashed = trashNodes.find((n) => n.title_cache === sample.title);
    if (alreadyTrashed) {
      results.push({ id: alreadyTrashed.id, title: sample.title, status: 'reused-in-trash' });
      continue;
    }

    const activeExisting = activeNodes.find((n) => n.title_cache === sample.title);
    if (activeExisting) {
      await client.del(`/api/v1/workspace/nodes/${activeExisting.id}`);
      results.push({ id: activeExisting.id, title: sample.title, status: 'archived-existing' });
      continue;
    }

    const doc = await ensureMarkdownDocument(client, spaceId, existingDocs, {
      title: sample.title,
      contentMd: sample.content,
    });
    const createdNode = await client.post(`/api/v1/spaces/${spaceId}/workspace/nodes`, {
      parent_id: null,
      position: 9000 + i * 100,
      provider_plugin: 'core.kb',
      node_kind: 'page',
      target_uri: `fdb://${spaceId}/page/${doc.id}`,
      title_cache: sample.title,
      icon: sample.icon,
    });
    await client.del(`/api/v1/workspace/nodes/${createdNode.data.id}`);
    results.push({ id: createdNode.data.id, title: sample.title, status: 'created-and-archived' });
  }

  return results;
}

/**
 * Runs full E2E API assertions against the seeded workspace.
 */
export async function verifyWorkspaceShowcase({
  client,
  spaceId,
  flagshipPageId,
  flagshipNodeId,
  roadmapTableId,
}) {
  const checks = [];

  // 1. Active workspace nodes
  const nodesRes = await client.get(`/api/v1/spaces/${spaceId}/workspace/nodes`);
  const activeNodes = nodesRes.data?.nodes;
  if (nodesRes.status !== 200 || !Array.isArray(activeNodes)) {
    throw new Error(`Verify failed: GET workspace/nodes expected 200 + nodes[], got ${nodesRes.status}`);
  }
  const requiredTitles = [
    SHOWCASE_CONSTANTS.flagshipPageTitle,
    SHOWCASE_CONSTANTS.architecturePageTitle,
    SHOWCASE_CONSTANTS.emptyDraftPageTitle,
    SHOWCASE_CONSTANTS.roadmapTableName,
    SHOWCASE_CONSTANTS.feedbackTableName,
  ];
  for (const title of requiredTitles) {
    if (!activeNodes.some((n) => n.title_cache === title)) {
      throw new Error(`Verify failed: active workspace tree missing expected node '${title}'`);
    }
  }
  const pinnedCount = activeNodes.filter((n) => n.is_pinned).length;
  if (pinnedCount < 1) {
    throw new Error('Verify failed: expected at least 1 pinned favorite workspace node');
  }
  checks.push({
    name: 'GET /api/v1/spaces/{space_id}/workspace/nodes',
    status: nodesRes.status,
    activeNodeCount: activeNodes.length,
    pinnedCount,
  });

  // 2. Workspace Trash (>= 2 recoverable entries)
  const trashRes = await client.get(`/api/v1/spaces/${spaceId}/workspace/nodes/trash`);
  const trashNodes = trashRes.data?.nodes;
  if (trashRes.status !== 200 || !Array.isArray(trashNodes) || trashNodes.length < 2) {
    throw new Error(
      `Verify failed: GET workspace/nodes/trash expected >= 2 items, got status=${trashRes.status} count=${trashNodes?.length ?? 'invalid'}`,
    );
  }
  checks.push({
    name: 'GET /api/v1/spaces/{space_id}/workspace/nodes/trash',
    status: trashRes.status,
    trashCount: trashNodes.length,
  });

  // 3. KB Page Versions (>= 3 snapshots)
  const versionsRes = await client.get(
    `/api/v1/spaces/${spaceId}/kb/pages/${flagshipPageId}/versions`,
  );
  const versions = versionsRes.data?.versions;
  if (versionsRes.status !== 200 || !Array.isArray(versions) || versions.length < 3) {
    throw new Error(
      `Verify failed: GET kb/pages/{id}/versions expected >= 3 snapshots, got status=${versionsRes.status} count=${versions?.length ?? 'invalid'}`,
    );
  }
  checks.push({
    name: 'GET /api/v1/spaces/{space_id}/kb/pages/{page_id}/versions',
    status: versionsRes.status,
    versionCount: versions.length,
  });

  // 4. Roadmap Table Records with computed Rollup & Formula values
  const recordsRes = await client.get(`/api/v1/tables/${roadmapTableId}/records?limit=50`);
  const records = recordsRes.data?.records;
  if (recordsRes.status !== 200 || !Array.isArray(records) || records.length < 8) {
    throw new Error(
      `Verify failed: GET tables/{id}/records expected >= 8 records, got status=${recordsRes.status} count=${records?.length ?? 'invalid'}`,
    );
  }
  const computedValidCount = records.filter((rec) => {
    const d = rec?.data || {};
    return (
      typeof d.feedback_count === 'number' &&
      d.feedback_count > 0 &&
      typeof d.linked_impact_sum === 'number' &&
      d.linked_impact_sum > 0 &&
      typeof d.priority_score === 'number' &&
      Number.isFinite(d.priority_score) &&
      d.priority_score > 0
    );
  }).length;
  if (computedValidCount < 8) {
    throw new Error(
      `Verify failed: expected >= 8 records with computed rollup/formula values (feedback_count, linked_impact_sum, priority_score), got ${computedValidCount}/${records.length}`,
    );
  }
  checks.push({
    name: 'GET /api/v1/tables/{id}/records',
    status: recordsRes.status,
    recordCount: records.length,
    computedValidCount,
    sampleComputed: {
      title: records[0].data.title,
      feedback_count: records[0].data.feedback_count,
      linked_impact_sum: records[0].data.linked_impact_sum,
      priority_score: records[0].data.priority_score,
    },
  });

  // 5. W28 Knowledge Flow HITL Preview (`hitl_approved: false` -> `pending_approval`)
  const flowRes = await client.post(`/api/v1/spaces/${spaceId}/workspace/knowledge-flow`, {
    source_node_id: flagshipNodeId,
    target_table_id: roadmapTableId,
    create_summary_page: true,
    pin_to_home: true,
    hitl_approved: false,
  });
  if (flowRes.status !== 200 || flowRes.data?.status !== 'pending_approval') {
    throw new Error(
      `Verify failed: POST workspace/knowledge-flow expected 200 + status="pending_approval", got status=${flowRes.status} body=${JSON.stringify(flowRes.data)}`,
    );
  }
  checks.push({
    name: 'POST /api/v1/spaces/{space_id}/workspace/knowledge-flow',
    status: flowRes.status,
    flowStatus: flowRes.data.status,
    proposedRowCount: flowRes.data?.plan?.proposed_rows?.length ?? 0,
  });

  // 6. W24 Dashboard Aggregation API (grouped by custom field `status`)
  const aggRes = await client.post(`/api/v1/tables/${roadmapTableId}/aggregate`, {
    group_by: { field: 'status' },
    metrics: [
      { alias: 'row_count', op: 'count' },
      { alias: 'total_effort', op: 'sum', field: 'effort_points' },
    ],
  });
  const aggRows = aggRes.data?.rows;
  if (aggRes.status !== 200 || !Array.isArray(aggRows) || aggRows.length < 2) {
    throw new Error(
      `Verify failed: POST tables/{id}/aggregate (group_by status) expected 200 + >= 2 grouped buckets, got status=${aggRes.status} count=${aggRows?.length ?? 'invalid'}`,
    );
  }
  const groupedRowTotal = aggRows.reduce(
    (acc, row) => acc + Number(row?.metrics?.row_count || 0),
    0,
  );
  if (groupedRowTotal < 8) {
    throw new Error(
      `Verify failed: POST tables/{id}/aggregate grouped row_count sum expected >= 8, got ${groupedRowTotal}`,
    );
  }
  checks.push({
    name: 'POST /api/v1/tables/{id}/aggregate (group_by status)',
    status: aggRes.status,
    groupCount: aggRows.length,
    groupedRowTotal,
    groups: aggRows.map((r) => ({ group: r.group, ...r.metrics })),
  });

  return { passed: true, checks };
}

/**
 * Main idempotent showcase seeding + optional verification entrypoint.
 */
export async function seedWorkspaceShowcase(options, { fetchImpl = globalThis.fetch } = {}) {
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

  const space = await resolveOrCreateSpace(client, options.spaceId, auth.defaultSpace);
  const spaceId = space.id;

  // Resolve real member for W20 member field
  let ownerMember = {
    id: auth.user?.id || 'owner-showcase',
    name: auth.user?.display_name || auth.user?.email || 'Workspace Owner',
  };
  const membersRes = await client.get(`/api/v1/spaces/${spaceId}/members`, {
    allowStatus: [403, 404],
  });
  if (membersRes.ok && Array.isArray(membersRes.data) && membersRes.data.length > 0) {
    const firstMember = membersRes.data[0];
    ownerMember = {
      id: firstMember.user_id || ownerMember.id,
      name: firstMember.display_name || firstMember.email || ownerMember.name,
    };
  }

  // (a) Seed two linked tables
  const existingTables = (await client.get(`/api/v1/spaces/${spaceId}/tables`)).data || [];
  const feedbackSpec = buildFeedbackTableSpec();
  const feedbackResult = await ensureTableAndRecords(client, spaceId, feedbackSpec, existingTables);
  const feedbackRecordIds = feedbackResult.records.map((r) => r.id);

  const roadmapSpec = buildRoadmapTableSpec({
    feedbackTableId: feedbackResult.table.id,
    feedbackRecordIds,
    ownerMember,
  });
  const roadmapResult = await ensureTableAndRecords(client, spaceId, roadmapSpec, existingTables);

  // (b) Seed KB documents, embedded file, meeting, version history, workspace tree, and Trash
  const existingDocs = (
    await client.get(`/api/v1/kb/documents?space_id=${encodeURIComponent(spaceId)}`)
  ).data || [];
  const embeddedFile = await ensureEmbeddedFile(client, spaceId, existingDocs);
  const embeddedMeeting = await ensureEmbeddedMeeting(client, spaceId);

  const revisions = buildFlagshipPageRevisions({
    spaceId,
    roadmapTableId: roadmapResult.table.id,
    fileDocId: embeddedFile.id,
    meetingId: embeddedMeeting.id,
  });
  const flagshipPageResult = await ensureFlagshipPageWithHistory(
    client,
    spaceId,
    existingDocs,
    revisions,
  );
  const architecturePage = await ensureMarkdownDocument(client, spaceId, existingDocs, {
    title: SHOWCASE_CONSTANTS.architecturePageTitle,
    contentMd: buildArchitectureReviewMarkdown(),
  });
  const emptyDraftPage = await ensureMarkdownDocument(client, spaceId, existingDocs, {
    title: SHOWCASE_CONSTANTS.emptyDraftPageTitle,
    contentMd: '',
  });

  const activeNodesRes = await client.get(`/api/v1/spaces/${spaceId}/workspace/nodes`);
  const activeNodes = Array.isArray(activeNodesRes.data?.nodes)
    ? [...activeNodesRes.data.nodes]
    : [];

  const flagshipNode = await ensureWorkspaceNode(client, spaceId, activeNodes, {
    parentId: null,
    position: 1000,
    providerPlugin: 'core.kb',
    nodeKind: 'page',
    targetUri: `fdb://${spaceId}/page/${flagshipPageResult.doc.id}`,
    titleCache: SHOWCASE_CONSTANTS.flagshipPageTitle,
    icon: SHOWCASE_CONSTANTS.flagshipIcon,
    coverUrl: SHOWCASE_CONSTANTS.flagshipCoverPreset,
    coverPosition: 0.45,
    isPinned: true,
  });

  const architectureNode = await ensureWorkspaceNode(client, spaceId, activeNodes, {
    parentId: flagshipNode.id,
    position: 1000,
    providerPlugin: 'core.kb',
    nodeKind: 'page',
    targetUri: `fdb://${spaceId}/page/${architecturePage.id}`,
    titleCache: SHOWCASE_CONSTANTS.architecturePageTitle,
    icon: SHOWCASE_CONSTANTS.architecturePageIcon,
    isPinned: false,
  });

  const emptyDraftNode = await ensureWorkspaceNode(client, spaceId, activeNodes, {
    parentId: flagshipNode.id,
    position: 2000,
    providerPlugin: 'core.kb',
    nodeKind: 'page',
    targetUri: `fdb://${spaceId}/page/${emptyDraftPage.id}`,
    titleCache: SHOWCASE_CONSTANTS.emptyDraftPageTitle,
    icon: SHOWCASE_CONSTANTS.emptyDraftPageIcon,
    isPinned: false,
  });

  const embeddedFileNode = await ensureWorkspaceNode(client, spaceId, activeNodes, {
    parentId: flagshipNode.id,
    position: 3000,
    providerPlugin: 'core.kb',
    nodeKind: 'file',
    targetUri: `fdb://${spaceId}/file/${embeddedFile.id}`,
    titleCache: SHOWCASE_CONSTANTS.embeddedFileTitle,
    icon: SHOWCASE_CONSTANTS.embeddedFileIcon,
    isPinned: false,
  });

  const roadmapNode = await ensureWorkspaceNode(client, spaceId, activeNodes, {
    parentId: null,
    position: 2000,
    providerPlugin: 'core.tables',
    nodeKind: 'table',
    targetUri: `fdb://${spaceId}/table/${roadmapResult.table.id}`,
    titleCache: SHOWCASE_CONSTANTS.roadmapTableName,
    icon: SHOWCASE_CONSTANTS.roadmapTableIcon,
    isPinned: true,
  });

  const feedbackNode = await ensureWorkspaceNode(client, spaceId, activeNodes, {
    parentId: roadmapNode.id,
    position: 1000,
    providerPlugin: 'core.tables',
    nodeKind: 'table',
    targetUri: `fdb://${spaceId}/table/${feedbackResult.table.id}`,
    titleCache: SHOWCASE_CONSTANTS.feedbackTableName,
    icon: SHOWCASE_CONSTANTS.feedbackTableIcon,
    isPinned: false,
  });

  const trashResults = await ensureTrashSampleNodes(client, spaceId, activeNodes, existingDocs);

  let verification = null;
  if (options.verify) {
    verification = await verifyWorkspaceShowcase({
      client,
      spaceId,
      flagshipPageId: flagshipPageResult.doc.id,
      flagshipNodeId: flagshipNode.id,
      roadmapTableId: roadmapResult.table.id,
    });
  }

  return {
    mode: 'live',
    apiUrl: options.apiUrl,
    authMethod: auth.authMethod,
    space: { id: space.id, name: space.name },
    tables: {
      feedback: {
        id: feedbackResult.table.id,
        name: feedbackResult.table.name,
        recordCount: feedbackResult.records.length,
        nodeId: feedbackNode.id,
      },
      roadmap: {
        id: roadmapResult.table.id,
        name: roadmapResult.table.name,
        recordCount: roadmapResult.records.length,
        savedViewCount: roadmapSpec.views.length,
        nodeId: roadmapNode.id,
      },
    },
    pages: {
      flagship: {
        id: flagshipPageResult.doc.id,
        nodeId: flagshipNode.id,
        updatesApplied: flagshipPageResult.updatesApplied,
      },
      architecture: { id: architecturePage.id, nodeId: architectureNode.id },
      emptyDraft: { id: emptyDraftPage.id, nodeId: emptyDraftNode.id },
      embeddedFile: { id: embeddedFile.id, nodeId: embeddedFileNode.id },
      embeddedMeeting,
    },
    trash: trashResults,
    verification,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2), process.env);
  if (options.help) {
    process.stdout.write(USAGE_TEXT);
    return;
  }

  const summary = await seedWorkspaceShowcase(options);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`seed-workspace-showcase error: ${err.message}\n`);
    process.exit(1);
  });
}
