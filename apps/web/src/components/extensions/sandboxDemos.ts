import type {
  DeclarativeCardSpec,
  UnifiedExtensionEntry,
} from '../../plugins/types';
import type {
  FdbpkgUiBundle,
  SandboxArtifactDocument,
} from '../../plugins/uiBridge';

export function buildStarterDemoCardSpec(
  spaceId: string,
): DeclarativeCardSpec {
  const safeSpace = spaceId || 'default';
  return {
    id: 'card-starter-demo-q4',
    pluginId: 'ext.starter-plugin',
    slot: 'chat_artifact',
    title: 'starter-plugin · G1 声明式卡片写入提案示例',
    subtitle: '零出站 Sidecar 算力完成 14 份文档摘要整理，等待宿主 HITL 审批后写入目标多维表格。',
    sourceUri: `fdb://${safeSpace}/file/doc-q4-vendor-contracts`,
    badges: [
      { label: 'G1 声明式 UI', tone: 'neutral' },
      { label: 'sidecar', mono: true },
      { label: 'network: none', mono: true, tone: 'ok' },
      { label: '待 HITL 写入审批', tone: 'attention' },
    ],
    metrics: [
      { label: '处理文档', value: '14', hint: '全部命中溯源坐标' },
      { label: '候选行记录', value: '42', hint: '字段校验通过率 100%' },
      { label: '置信度均值', value: '96.4%', hint: '低置信项 0 条' },
    ],
    rows: [
      {
        label: '目标多维表格',
        value: `fdb://${safeSpace}/table/vendor_contracts_2026`,
        mono: true,
      },
      {
        label: '写入权限模式',
        value: 'write_via_hitl (强制人工确认，禁止静默落库)',
      },
      {
        label: '挂载 UI 槽位',
        value: 'context_action · chat_artifact · inspector',
        mono: true,
      },
    ],
    actions: [
      {
        id: 'inspect_provenance',
        label: '查看溯源坐标',
        intent: 'secondary',
        payload: {
          sourceUri: `fdb://${safeSpace}/file/doc-q4-vendor-contracts`,
        },
      },
      {
        id: 'propose_table_commit',
        label: '提交 HITL 写入提案 (42 行)',
        intent: 'hitl_write',
        payload: {
          targetTable: `fdb://${safeSpace}/table/vendor_contracts_2026`,
          rowCount: 42,
          mode: 'upsert',
        },
      },
    ],
  };
}

export const SANDBOX_BRIDGE_DEMO_SRCDOC = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';" />
<title>FDBase G2 Sandbox Bridge Demo</title>
<style>
  :root {
    --bg: Canvas;
    --surface: Canvas;
    --ink: CanvasText;
    --ink-muted: GrayText;
    --border: currentColor;
    --accent: CanvasText;
    --type-base: 14px;
    --type-callout: max(11px, calc(var(--type-base) - 1px));
    --type-caption: max(10px, calc(var(--type-base) - 2px));
    --type-micro: max(10px, calc(var(--type-base) - 3px));
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    background: var(--bg);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif;
    font-size: var(--type-callout);
    line-height: 1.5;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .title {
    font-weight: 600;
    font-size: var(--type-base);
  }
  .pill {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: var(--type-micro);
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
    color: var(--ink-muted);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 10px;
  }
  button {
    cursor: pointer;
    font: inherit;
    font-size: var(--type-caption);
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
  }
  button:hover {
    border-color: var(--accent);
  }
  .log {
    margin: 0;
    padding: 10px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: var(--type-micro);
    min-height: 136px;
    max-height: 168px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
</head>
<body>
  <div class="head">
    <span class="title">G2 隔离沙箱画布 · @fdbase/ui-bridge 协议实测</span>
    <span id="theme-pill" class="pill">theme: syncing...</span>
  </div>
  <div class="actions">
    <button type="button" id="btn-theme">1. theme.get</button>
    <button type="button" id="btn-context">2. context.get</button>
    <button type="button" id="btn-forbidden">3. 尝试越权 vault.read</button>
    <button type="button" id="btn-hitl">4. 提交 hitl.proposeWrite</button>
  </div>
  <pre id="rpc-log" class="log">等待沙箱初始化...</pre>
  <script>
    (function () {
      var seq = 1;
      var pending = Object.create(null);
      var logEl = document.getElementById('rpc-log');
      var pillEl = document.getElementById('theme-pill');
      var lines = [];

      function appendLog(line) {
        lines.unshift(line);
        if (lines.length > 12) lines.length = 12;
        logEl.textContent = lines.join('\\n');
      }

      function applyTheme(tokens) {
        if (!tokens || typeof tokens !== 'object') return;
        var root = document.documentElement;
        ['--bg', '--surface', '--ink', '--ink-muted', '--border', '--accent'].forEach(function (k) {
          if (tokens[k]) root.style.setProperty(k, tokens[k]);
        });
        if (tokens.resolvedTheme) {
          pillEl.textContent = 'theme: ' + tokens.resolvedTheme;
        }
      }

      function rpc(method, params) {
        var id = 'req-' + (seq++);
        return new Promise(function (resolve, reject) {
          pending[id] = { resolve: resolve, reject: reject };
          window.parent.postMessage({
            jsonrpc: '2.0',
            id: id,
            method: method,
            params: params || {}
          }, '*');
        });
      }

      window.addEventListener('message', function (ev) {
        var msg = ev.data;
        if (!msg || msg.jsonrpc !== '2.0') return;
        if (msg.method === 'theme.updated') {
          applyTheme(msg.params);
          appendLog('[event] theme.updated -> ' + (msg.params && msg.params.resolvedTheme));
          return;
        }
        if (msg.id && pending[msg.id]) {
          var slot = pending[msg.id];
          delete pending[msg.id];
          if (msg.error) {
            slot.reject(msg.error);
          } else {
            slot.resolve(msg.result);
          }
        }
      });

      document.getElementById('btn-theme').addEventListener('click', function () {
        rpc('theme.get').then(function (res) {
          applyTheme(res);
          appendLog('[ok] theme.get -> resolvedTheme=' + res.resolvedTheme);
        });
      });

      document.getElementById('btn-context').addEventListener('click', function () {
        rpc('context.get').then(function (res) {
          appendLog('[ok] context.get -> ' + JSON.stringify(res));
        });
      });

      document.getElementById('btn-forbidden').addEventListener('click', function () {
        rpc('vault.read', { key: 'OPENAI_API_KEY' }).then(
          function (res) {
            appendLog('[unexpected] vault.read -> ' + JSON.stringify(res));
          },
          function (err) {
            appendLog('[blocked ' + err.code + '] vault.read -> ' + err.message);
          }
        );
      });

      document.getElementById('btn-hitl').addEventListener('click', function () {
        rpc('hitl.proposeWrite', {
          action: 'table.records.append',
          targetUri: 'fdb://default/table/vendor_contracts_2026',
          summary: '沙箱校对台申请写回 3 条已核验条款',
          payload: { verifiedRows: 3, reviewer: 'sandbox-canvas' }
        }).then(function (res) {
          appendLog('[hitl] hitl.proposeWrite -> ' + JSON.stringify(res));
        });
      });

      rpc('theme.get').then(function (res) {
        applyTheme(res);
        appendLog('[init] theme.get -> Tone UI 令牌同步完成');
        return rpc('context.get');
      }).then(function (ctx) {
        appendLog('[init] context.get -> ' + ctx.pluginId + ' @ ' + ctx.slot);
      });
    })();
  </script>
</body>
</html>`;

export const DEMO_FDBPKG_UI_BUNDLE: FdbpkgUiBundle = {
  pluginId: 'ext.provenance-canvas',
  version: '0.2.0',
  title: 'PDF 逐格溯源校对台 (.fdbpkg ui/)',
  entry: 'index.html',
  summary: '从 .fdbpkg ui/ 目录离线组装前端静态资产，支持零外链 CSP、主题同步与 HITL 提案。',
  fallbackMarkdown: '### PDF 逐格溯源校对台 (v0.2.0)\n\n- 核验条款：3 条已定位页码坐标，0 条冲突\n- NSH/iOS 零 WebView 自动降级为此摘要',
  files: {
    'index.html': '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><link rel="stylesheet" href="./styles/canvas.css" /></head><body><header class="hdr"><strong>.fdbpkg ui/ 溯源校对台</strong><span id="bundle-theme" class="tag">theme</span></header><div class="row"><button type="button" id="emit-btn">触发 action.emit</button><button type="button" id="propose-btn">提交 HITL 写回提案</button></div><pre id="bundle-out" class="out">ready</pre><script src="./scripts/app.js"></script></body></html>',
    'styles/canvas.css': ':root{--type-base:14px;--type-caption:max(10px,calc(var(--type-base) - 2px));}body{margin:0;padding:14px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;font-size:var(--type-base);}.hdr{display:flex;justify-content:space-between;margin-bottom:8px;}.tag,.out{font-family:ui-monospace,monospace;font-size:var(--type-caption);color:var(--ink-muted);}.row{display:flex;gap:8px;margin-bottom:10px;}button{padding:5px 10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--ink);cursor:pointer;}.out{margin:0;padding:8px;border-radius:8px;background:var(--surface);}',
    'scripts/app.js': '(function(){var b=window.fdbaseUiBridge,o=document.getElementById("bundle-out"),t=document.getElementById("bundle-theme");if(!b)return;b.onThemeChange(function(x){t.textContent="theme: "+x.resolvedTheme;});document.getElementById("emit-btn").addEventListener("click",function(){b.emitAction("provenance.highlight",{page:4,cell:"B12"}).then(function(r){o.textContent=JSON.stringify(r);});});document.getElementById("propose-btn").addEventListener("click",function(){b.proposeWrite({action:"table.records.append",targetUri:"fdb://default/table/vendor_contracts_2026",summary:".fdbpkg ui/ 校对台申请写回核验行",payload:{rows:3}}).then(function(r){o.textContent=JSON.stringify(r);});});})();',
  },
};

export const DEMO_MULTI_VERSION_ARTIFACT: SandboxArtifactDocument = {
  artifactId: 'artifact-grill-insights-q4',
  pluginId: 'fdbase.grill',
  title: '动态问询分析画布（多版本 HTML/SVG Artifact）',
  activeVersion: 2,
  versions: [
    {
      version: 1,
      label: 'v1 · 主题分布图 (SVG)',
      kind: 'svg',
      createdAt: '2027-01-01T10:00:00Z',
      changeNote: 'v1 初版：生成纯矢量 SVG 访谈议题分布柱状图',
      summary: '共回收 28 份匿名访谈，聚焦交付效率（42%）与跨组协作（31%）。',
      fallbackMarkdown: '### 动态问询分析画布 (v1 · SVG)\n\n- 交付效率：42%\n- 跨组协作：31%\n- 工具碎片化：27%',
      content: '<svg viewBox="0 0 420 120" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="420" height="120" rx="10" fill="var(--surface)" /><text x="16" y="26" fill="var(--ink)" font-size="13">Q4 访谈议题分布（v1 SVG）</text><text x="16" y="56" fill="var(--ink-muted)" font-size="11">交付效率</text><rect x="92" y="45" width="210" height="14" rx="4" fill="var(--accent)" /><text x="310" y="56" fill="var(--ink)" font-size="11">42%</text><text x="16" y="86" fill="var(--ink-muted)" font-size="11">跨组协作</text><rect x="92" y="75" width="155" height="14" rx="4" fill="var(--ink-muted)" /><text x="255" y="86" fill="var(--ink)" font-size="11">31%</text></svg>',
    },
    {
      version: 2,
      label: 'v2 · 交互洞察卡片 (HTML)',
      kind: 'html',
      createdAt: '2027-01-02T07:00:00Z',
      changeNote: 'v2 迭代：升级为支持维度筛选与 HITL 结论落盘的 HTML 交互画布',
      summary: '新增一键向宿主提交 HITL 知识库结论落盘提案能力。',
      fallbackMarkdown: '### 动态问询分析画布 (v2 · HTML)\n\n- 核心结论：研发与产品对「审批响应 SLA」存在显著预期差\n- 建议动作：经宿主 HITL 审批后写入 Space 知识库子页面',
      content: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><style>body{margin:0;padding:14px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;}.card{padding:12px;border-radius:10px;background:var(--surface);border:1px solid var(--border);}.btn{margin-top:10px;padding:6px 12px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--ink);cursor:pointer;}</style></head><body><div class="card"><div><strong>v2 交互洞察画布</strong></div><p>识别出 2 项高置信行动项，点击按钮经宿主 HITL 审批写回知识库。</p><button type="button" class="btn" id="commit-btn">申请 HITL 写回知识库</button></div><script>document.getElementById("commit-btn").addEventListener("click",function(){if(window.fdbaseUiBridge){window.fdbaseUiBridge.emitAction("kb.writeInsights",{pageTitle:"Q4 访谈洞察结论 (v2)"},{requiresApproval:true,summary:"将 v2 分析画布结论写入 Space 知识库"});}});</script></body></html>',
    },
  ],
};

export const FALLBACK_UNIFIED_CATALOG: readonly UnifiedExtensionEntry[] = [
  {
    id: 'core.tables',
    name: '多维数据表引擎',
    description: 'PG17 强类型字段、Row-as-Page 与多视图承载底座。',
    version: '0.1.0',
    grade: 'G1',
    driver: 'builtin',
    capabilities: ['data', 'tools', 'ui'],
    ui_slots: ['table_view', 'inspector', 'standalone_page'],
    enabled: true,
    status: 'online',
  },
  {
    id: 'ext.starter-plugin',
    name: '本地开发模板插件 (starter-plugin)',
    description: '零出站 Sidecar 开发模板，演示 G1 声明式卡片输出与 HITL 审批写库。',
    version: '0.1.0',
    grade: 'G1',
    driver: 'sidecar',
    capabilities: ['tools', 'ui'],
    ui_slots: ['context_action', 'chat_artifact', 'inspector'],
    enabled: true,
    status: 'online',
  },
  {
    id: 'ext.provenance-canvas',
    name: 'PDF 逐格溯源校对台',
    description: '运行于严格隔离 iframe 与 @fdbase/ui-bridge 的 G2 自由画布。',
    version: '0.1.0',
    grade: 'G2',
    driver: 'wasm',
    capabilities: ['data', 'ui'],
    ui_slots: ['file_renderer', 'inspector'],
    enabled: true,
    status: 'online',
  },
  {
    id: 'skill.memory-distill',
    name: '空间记忆提炼剧本 (SKILL.md)',
    description: '零代码声明式记忆提炼与遗忘策略，配合 MemoryHub 落盘与溯源。',
    version: '0.1.0',
    grade: 'G0',
    driver: 'skill',
    capabilities: ['memory'],
    ui_slots: ['context_action'],
    enabled: true,
    status: 'active',
  },
  {
    id: 'mcp.external-memory',
    name: '外部 MCP 记忆与工具连接器',
    description: '通过 Streamable HTTP / STDIO 接入外部工具与可替换记忆库。',
    version: '0.1.0',
    grade: 'G0',
    driver: 'mcp',
    capabilities: ['tools', 'memory'],
    ui_slots: ['chat_artifact'],
    enabled: true,
    status: 'online',
  },
  {
    id: 'harness.claude-code',
    name: 'Claude Code 本地执行器 (Harness)',
    description: 'ADR-0001 / ADR-0002 收编进统一插件身份的本地 CLI Agent 执行器。',
    version: '0.1.0',
    grade: 'G3',
    driver: 'harness',
    capabilities: ['agent', 'tools'],
    ui_slots: ['chat_artifact', 'inspector'],
    enabled: true,
    status: 'online',
    admin_only: true,
  },
];
