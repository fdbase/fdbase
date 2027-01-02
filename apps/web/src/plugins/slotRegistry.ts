import type {
  PluginCapabilitySlot,
  PluginDriver,
  PluginGrade,
  UiSlot,
  UnifiedExtensionEntry,
} from './types';

export interface UiSlotMeta {
  id: UiSlot;
  index: number;
  label: string;
  shortLabel: string;
  mountPoint: string;
  description: string;
}

export const UI_SLOT_ORDER: readonly UiSlot[] = [
  'context_action',
  'file_renderer',
  'table_view',
  'chat_artifact',
  'inspector',
  'standalone_page',
  'home_widget',
  'workspace_node',
  'editor_embed',
] as const;

const CANONICAL_UI_SLOT_SET: ReadonlySet<string> = new Set(UI_SLOT_ORDER);

export function isCanonicalUiSlot(value: string): value is UiSlot {
  return CANONICAL_UI_SLOT_SET.has(value);
}

export const UI_SLOT_METADATA: Record<UiSlot, UiSlotMeta> = {
  context_action: {
    id: 'context_action',
    index: 1,
    label: '上下文动作 / ⌘K 命令',
    shortLabel: '上下文 / ⌘K',
    mountPoint: '节点菜单、选中工具条、CommandPalette',
    description: '受当前 Space RBAC 过滤，无感融入日常工作流。',
  },
  file_renderer: {
    id: 'file_renderer',
    index: 2,
    label: 'File 渲染 / 编辑器槽',
    shortLabel: 'File 渲染',
    mountPoint: 'File 节点主画布',
    description: '按 MIME 类型接管预览、双面卡片或 WOPI 精修。',
  },
  table_view: {
    id: 'table_view',
    index: 3,
    label: 'Table 自定义视图槽',
    shortLabel: 'Table 视图',
    mountPoint: 'Table 视图切换栏',
    description: '在表格、看板、日历、画廊之外注册领域专属视图。',
  },
  chat_artifact: {
    id: 'chat_artifact',
    index: 4,
    label: 'Chat Artifact 交互卡片槽',
    shortLabel: 'Chat 卡片',
    mountPoint: '对话消息流内联区域',
    description: '渲染结构化摘要、Diff、审批单与局部交互。',
  },
  inspector: {
    id: 'inspector',
    index: 5,
    label: '右侧 Inspector 抽屉槽',
    shortLabel: 'Inspector',
    mountPoint: '工作区右侧抽屉',
    description: '展示溯源校对、记忆命中、Worktree 状态或插件详情。',
  },
  standalone_page: {
    id: 'standalone_page',
    index: 6,
    label: '受控独立页面 / 设置页槽',
    shortLabel: '独立页面',
    mountPoint: '导航次级入口 / 插件设置页',
    description: '仅重型插件可申请，关闭插件即静默消失，不留死入口。',
  },
  home_widget: {
    id: 'home_widget',
    index: 7,
    label: '主页 Bento 小组件槽',
    shortLabel: '主页组件',
    mountPoint: '个人/空间主页 Bento 画布',
    description: '按声明式 ToneIR 或受控规格渲染实时 KPI、快捷入口与摘要卡。',
  },
  workspace_node: {
    id: 'workspace_node',
    index: 8,
    label: '知识工作区树节点槽',
    shortLabel: '工作区节点',
    mountPoint: '知识库目录树与 + 新建菜单',
    description: '在统一知识工作区中注册领域专属资源节点类型。',
  },
  editor_embed: {
    id: 'editor_embed',
    index: 9,
    label: '文档编辑器内嵌卡片槽',
    shortLabel: '文档互嵌',
    mountPoint: 'Markdown / 块编辑器 /slash 互嵌区',
    description: '通过 fdb-embed 在文档正文中内嵌结构化动态视图与交互块。',
  },
};

export const PLUGIN_DRIVER_ORDER: readonly PluginDriver[] = [
  'builtin',
  'sidecar',
  'mcp',
  'skill',
  'harness',
  'wasm',
] as const;

export const PLUGIN_DRIVER_LABELS: Record<PluginDriver, string> = {
  builtin: '内置',
  sidecar: 'Sidecar',
  mcp: 'MCP',
  skill: 'Skill',
  harness: 'Harness',
  wasm: 'Wasm',
};

export const PLUGIN_CAPABILITY_LABELS: Record<PluginCapabilitySlot, string> = {
  data: 'Data 数据',
  tools: 'Tools 工具',
  agent: 'Agent 执行器',
  memory: 'Memory 记忆',
  ui: 'UI 槽位',
  connect_transport: 'Connect 传输通道',
};

export const PLUGIN_GRADE_META: Record<
  PluginGrade,
  { label: string; summary: string; adminOnly: boolean }
> = {
  G0: {
    label: 'G0 零代码声明',
    summary: '模板、主题、SKILL.md、MCP 配方，免代码审计',
    adminOnly: false,
  },
  G1: {
    label: 'G1 声明式 UI',
    summary: '零出站沙箱算力 + 宿主原生 Tone UI 卡片',
    adminOnly: false,
  },
  G2: {
    label: 'G2 沙箱自由画布',
    summary: 'iframe / WebView 物理隔离 + @fdbase/ui-bridge',
    adminOnly: false,
  },
  G3: {
    label: 'G3 基础设施驱动',
    summary: '高权限底层驱动与本地 CLI Harness，仅系统管理员可见',
    adminOnly: true,
  },
};

export function filterExtensionsForRole(
  entries: readonly UnifiedExtensionEntry[],
  isAdmin: boolean,
): UnifiedExtensionEntry[] {
  if (isAdmin) {
    return entries.slice();
  }
  return entries.filter((entry) => entry.grade !== 'G3' && !entry.admin_only);
}

export function groupExtensionsByUiSlot(
  entries: readonly UnifiedExtensionEntry[],
  isAdmin: boolean,
): Record<UiSlot, UnifiedExtensionEntry[]> {
  const grouped: Record<UiSlot, UnifiedExtensionEntry[]> = {
    context_action: [],
    file_renderer: [],
    table_view: [],
    chat_artifact: [],
    inspector: [],
    standalone_page: [],
    home_widget: [],
    workspace_node: [],
    editor_embed: [],
  };
  const visible = filterExtensionsForRole(entries, isAdmin);
  for (const entry of visible) {
    for (const slot of entry.ui_slots) {
      if (slot in grouped) {
        grouped[slot].push(entry);
      }
    }
  }
  return grouped;
}

export function countExtensionsByDriver(
  entries: readonly UnifiedExtensionEntry[],
): Record<PluginDriver, number> {
  const counts: Record<PluginDriver, number> = {
    builtin: 0,
    sidecar: 0,
    mcp: 0,
    skill: 0,
    harness: 0,
    wasm: 0,
  };
  for (const entry of entries) {
    if (entry.driver in counts) {
      counts[entry.driver] += 1;
    }
  }
  return counts;
}
