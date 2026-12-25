# FDBase 前端与人机交互宪法（Frontend & HCI Design Principles · v2.0）

> 本文件适用于主仓 `web/`、Go 控制面错误出口（`server/internal/api/httpx/`）以及独立仓 [`fdbase/desktop`](https://github.com/fdbase/desktop) 与品牌站点 [`fdbase/site`](https://github.com/fdbase/site) 的全栈交互与呈现层，是面向团队成员与 AI 编程助手的**产品美学与工程化人机交互（HCI）宪法**。
> 底层设计系统真源为 **Tone UI v1.3**（`web/src/styles/tone-tokens.css`、`tone-theme-override.css`），品牌资产规范见 [brand/BRAND_GUIDELINES.md](../brand/BRAND_GUIDELINES.md)。
>
> **核心信条**：在不增加资源、不牺牲任何功能/正确性/稳定性/可维护性的前提下，**第一眼永远说人话；所有工程复杂性由系统吸收，并精准收纳于可按需触达的专业层**。

---

## 1. 第一支柱：三层信息披露模型（L0 / L1 / L2 硬契约）

每一屏、每一张卡片、每一个弹窗与抽屉，必须明确每个视觉元素的披露层级；**底层实现越级闯入 L0 即视为缺陷**。

| 层级 | 受众与默认状态 | 允许呈现的内容 | 硬性约束 |
| :--- | :--- | :--- | :--- |
| **L0 心智首层** | 90% 普通用户与团队管理员；**默认可见** | 业务语义、人类命名、当前核心状态、下一步可执行动作 | 入口卡片 **≤ 2 行**；非纯开发者表单默认可见字段 **≤ 4 项**；**0 技术黑话、0 协议头/IP/端口、0 毫秒延迟、0 原始枚举、0 `slug`/`UUID`/`fdb://`、0 多段点号串烧** |
| **L1 上下文按需层** | 需要确认细节的业务用户；**悬停 / 点击「更多」展开** | 解释「为什么」与次要业务上下文（可读时间、人类位置面包屑、可选筛选、扫描件增强识别引导、快捷说明） | 仍以业务自然语言表达，不直接甩出机器协议字符串或原始堆栈 |
| **L2 工程诊断与高级配置层** | 管理员排障、IT 与开发者；**默认折叠（`ToneL2Disclosure` / 原生 `<details>`）或独立开发者入口** | **100% 完整保留全部高级与诊断能力（零功能删减）**：SPKI 指纹、OIDC Issuer/Callback/JWKS/PKCE、Cron 5 段、Misfire、HMAC cURL、Raw JSON、Refinery/Chunks/Token、PG17/Go Heap/Prometheus/UID、CLI 命令、`slug`/`field_key` 自定义、原始错误与一键「复制诊断信息」 | 默认折叠且 Web 端按需挂载 DOM（不增加首屏开销）；非空自定义项可通过温和角标提示（如 `高级 (2)`） |

**标识符默认隐身原则（Identifier-Invisible）**：
- 所有面向普通用户/管理员的创建表单（空间、数据表、字段、项目、AI 员工、消息通道、企业登录源、本机节点、工作流步骤）**L0 只填人类名称**，严禁把 `slug` / `field_key` 排在名称前或设为 L0 必填。
- 自动派生器必须保证正确性与稳定性：**内置中文/非 ASCII 兜底（语义前缀 + 短随机后缀）+ 409 冲突自动重试/后缀递增 + 创建后锁定稳定**；并在 L2「高级标识」中保留只读复制（供表格公式、API 与 CLI 引用）及创建期可选自定义入口。

---

## 2. 第二支柱：受控人话词汇表与角色边界矩阵（Controlled Lexicon）

禁止“一刀切阉割专业工具”，而是按**界面受众域（Scope）**精准划定词汇边界：

| 视野域 | 覆盖界面 | L0 严禁出现的底层词（禁词表） | 允许的专业边界 |
| :--- | :--- | :--- | :--- |
| **S0 全员日常区** | Desktop（[`fdbase/desktop`](https://github.com/fdbase/desktop)）启动页/托盘/顶栏/速记、Web 登录/初始化/AI 指挥中心/资料库/会议/数据表/项目/审批/老板看板/搜索/协作抽屉/账号安全、官网（[`fdbase/site`](https://github.com/fdbase/site)）Hero 与 Modules 卡片 | `localhost`、`127.0.0.1`、`http(s)://`、`wss://`、`fdb://`、`SPKI`、`TLS`、`OIDC`、`SSO`、`JWKS`、`PKCE`、`PAT`、`PG17`、`Go Heap`、`goroutines`、`Sidecar`、`边车`、`fdbase-edge`、`Refinery`、`Kreuzberg`、`pgvector`、`Chunk`、`分块`、`Token(s)`、`tok`、`SLA`、`死信队列`、`Harness`、`MCP`、`ACP`、`Slug`、`Cron`、`Misfire`、`Dry-Run`、`Webhook`、`HMAC`、`PWA`、`getUserMedia`、`tsnet`、`OPC`、`反链`、`入链`、`HTTP 4xx/5xx`、`ms` 延迟 | 仅允许人类业务术语与可执行动作描述 |
| **S1 团队日常设置** | Web 设置中心「日常管理」分组（工作区/成员与登录/AI 助手/用量/系统更新）、Desktop 偏好设置（通用/工作台/本地同步） | 底层基础设施与协议细节（PG17 延迟、Go 内存、Linux UID、Commit 哈希、JWKS/PKCE 探活、Driver/Transport、Base URL 实时端点预览、CLI 升级命令） | 允许通用管理词（API 密钥、企业登录、消息通道、版本更新），协议与参数细节统一折入 L2 |
| **S2 专业开发与运维区** | `DevStudio` 开发者工具箱（API/MCP/Webhook/L2-L3/ERP/SQPKG）、`SettingsOps` L2 系统诊断、Desktop「高级/本地引擎」L2、官网（[`fdbase/site`](https://github.com/fdbase/site)）架构与部署章节 | 仍严禁**原始未翻译堆栈直接替代人话标题**、严禁**3 段以上无结构点号串烧**、严禁**品牌站与实测包体/架构事实漂移** | **完整放行**全部协议、开发与运维专业术语和参数 |

**统一术语真源（中英词典强制对齐，消除同义分裂）**：
- `OPC 极速单人` → **个人使用**；`空间标识 (Slug)` → **L0 隐身**（L2 称「自定义短链接标识」）
- `反链 / 双链 / 入链` → **关联内容 / 被谁引用**；`后台死信队列` → **异常待处理任务**
- `PG17 备份状态` → **数据备份**；`审批 SLA 水位` → **审批时效**
- `本机算力节点 / 边车 / Harness` → **本机协作助手**；`路由槽位` → **按任务自动选模型**
- `执行轨迹 · N 步 · 820ms` → **已查阅 N 份资料**（原始工具名、`tok`、`MCP:`、`ms` 入 L2）
- `上下文已压缩：X → Y tokens` → **已整理对话记忆**；`Dry-Run 模拟模式` → **模拟运行**

**信息架构分层纪律**：
- Web 设置中心按心智分为「日常管理」与可折叠「高级运维与开发」；`DevStudioView` 将全员可用的「插件市场」与开发者专用工具箱清晰隔离；Desktop 偏好设置将本地引擎与外部 CLI 同步收拢至「高级」分组。
- 品牌站（独立仓 [`fdbase/site`](https://github.com/fdbase/site) `src/content.ts`）面向访客的 `hero` / `modulesSection` 说业务价值，面向技术决策者的 `architectureSection` / `deploySection` 保留工程深度且**核心指标必须与实测产物一致**（禁止过期数据漂移）。

---

## 3. 第三支柱：全栈中央错误人话翻译协议（Error-to-Human Boundary）

**铁律**：任何 Web 组件或 Desktop 渲染壳**严禁**将 `err.message`、`res.error`、`HTTP ${status}`、Go 原文错误或 Chromium `net::ERR_*` 直接写入 `toneToast`、`ToneAlert`、`setError`、`showToast` 或 JSX 文本。

1. **Go 控制面错误出口（`server/internal/api/httpx/errors.go`，向后兼容 RFC 9457）**：
   - 保持 RFC 9457 `application/problem+json` 契约兼容（完整保留 `title`、`status`、`detail` 与现有 `errors_test.go`/OpenAPI/CLI 行为），通过统一 `MapErrCode(err)` 附加稳定机器错误码 `code`（与可选 `params`）。
   - 逐步收敛 `server/internal/api/` 中绕过 `MapErr()` 的高频直抛 `huma.NewError` / `WriteRawErr`。
2. **Web 中央错误边界（`web/src/lib/human-error.ts` + `web/src/components/ui/l2-disclosure.tsx`）**：
   - `ApiError` 保留 `code`、`status`、`params`、`rawMessage` 及 Huma 422 `errors[]` 仅供内部映射与 L2 诊断。
   - 统一出口 `presentError(err, t, fallbackKey) -> { title, hint?, action?, retryable, diagnostic? }` 按优先级解析：
     1. **Huma 422 表单校验错误**：专门解析 `errors: [{ location, message }]`，将字段路径（如 `body.space_slug` / `body.name`）映射为人类业务字段名，并将长度/格式/必填约束翻译为具体可纠错人话（**严禁把 422 笼统吞成“操作失败”导致校验正确性退化**）；
     2. **稳定错误码 `code`** → 精确人话原因与建议动作；
     3. **HTTP 状态桶**（401 / 403 / 404 / 408 / 409 / 413 / 429 / 5xx）与 **网络离线/取消**（`Failed to fetch` / `AbortError`）→ 温和人话；
     4. **`diagnostic` 隔离**：原始错误细节、状态码与请求标识仅通过 `ToneL2Disclosure` 在 L2「查看技术详情 / 复制诊断信息」按需展开（含 `ErrorBoundary`）。
   - **i18n 懒加载保护红线**：`web/src/lib/i18n.tsx` 通过动态 `import()` 懒加载 `locales/zh-CN.ts` 与 `locales/en.ts`（独立 chunk）。`human-error.ts` 与语义格式化模块**只保留轻逻辑并返回 `TranslationKey` + 参数（由调用方注入 `t`）**，严禁把双语长文案表静态写死进同步主包 `index-*.js`；同时确保 `i18n.tsx` 的 `BOOT_FALLBACK` 无冷硬工程术语。
3. **Desktop IPC 错误契约（独立仓 [`fdbase/desktop`](https://github.com/fdbase/desktop)）**：
   - 主进程（`main.ts`、`edge-supervisor.ts`、`oidc-loopback.ts`）统一返回结构化 `{ ok: false, errorCode, rawDetail? }`，停止拼装硬编码英文 UI 提示句。
   - 渲染壳（`launcher.js`、`chrome.js`、`quick-capture.js`）经由统一错误翻译器映射 `errorCode` 与 Chromium `net::ERR_*` 为本地化 L0 人话指引，并把 `rawDetail` 收纳进原生 `<details>` 诊断折叠区。

---

## 4. 第四支柱：减法克制、硬件化单信号与 Tone UI v1.3 美学对齐

### 4.1 减法优先与单信号状态模型（Calm Hardware State）
1. **默认即正常，异常才打扰**：健康在线是默认预期。严禁常驻“自夸型”遥测条或胶囊（如常驻顶栏「算力已连」绿点胶囊、全健康时的设置中心基建遥测条、满屏 `正常 / 10ms`）；仅在正在活跃执行、存在异常或需要用户行动时温和呈现。
2. **严禁点号串烧偷懒**：禁止把地址、版本号、延迟、计数、状态用 `·` 或 `/` 拼接成一长串灰小字（反例：`http://127.0.0.1:18080 · 0.3.0-dev · 9ms`、`slug · driver · transport · mask`）。允许在单一人类语义短语中使用至多 1 个 `·`（如 `rowLabel · fieldName`）。
3. **状态信号单一锚点**：同一实体只用一个克制的状态信号表达在线/离线（如硬件轮廓内的单颗状态灯），严禁在标题、图标角标、侧栏版本与徽章上重复叠圆点。
4. **删除废话元信息与多余按钮**：列表仅 1 项时不显示 `(1)` / `1 台就绪`；整卡可点击的入口优先用整卡交互 + 极简右向箭头（`→`）。

### 4.2 Tone UI v1.3 工业建筑美学（Anti-AI-Slop）
1. **单源 Token 覆盖全部壳层**：主仓 `web/` 与独立仓 `fdbase/desktop` 的 `launcher/{index,chrome,quick-capture}.html` / `oidc-loopback.ts` 必须消费同一套 Tone UI v1.3 CSS 变量（`/tone-tokens.css`、`/tone-theme-override.css`）与自托管字体（`Instrument Sans`、`InterVariable`、`MiSans VF`、`IBM Plex Mono`）。严禁硬编码 `#hex` / `rgba()`（`TONE-015`）、严禁 JS 动态拼装 `<style>` 覆盖主题色、严禁字号 `< 12px`（`TONE-009`）、严禁未定义 `--tone-*` 变量（`TONE-017`）。
2. **纯净画布与克制语义表面（P0-01 / P0-04 / P0-05）**：
   - 严禁卡片套卡片、严禁页面主标题前加带底框的图标前缀、严禁品牌画布压贴悬浮白胶囊（落款使用无框工业激光丝印底栏，状态文案必须本地化人话）。
   - 内联告警与关键提示统一使用中性纸面底色（`--tone-bg-subtle`）配语义细边框（`--tone-danger-border` / `--tone-warning-border`），严禁粉红/浅黄大块柔底与 `border-left: 3px` 粗左彩条。
   - 分段切换控件默认使用零底槽 `floating` 变体。
3. **品牌图形与静息零噪音（Craft & Ritual）**：
   - 延续 `FdbaseMark` 双弧同心核与 Monolith 硬件轮廓；**静息态严禁任何持续呼吸、闪烁、旋转或隐藏态 `infinite` 动效（Zero Idle Noise）**；仅在用户动作或状态跃迁时触发克制物理动效，并 100% 响应 `@media (prefers-reduced-motion: reduce)`。

---

## 5. 第五支柱：工程硬红线与零开销静态机审守卫（CI Guardrails）

### 5.1 零抖动、零闪烁与体积/代码量红线
1. **零布局偏移（Zero Layout Shift）**：分段控件/Tab 切换用隐藏粗体占位（sizer）锁宽；表单模式切换锁定容器与底栏高度（`0px` 偏移）。
2. **零主题闪烁（Zero-FOUC）**：`web/` 与独立仓 `fdbase/desktop` 所有壳层（含 `chrome.html`、`quick-capture.html`）必须在首帧前同步执行 `theme-init.js` 确定 `data-theme` 与 `.dark`，消除暗色冷启动闪白/闪灰。
3. **技术栈与规模硬红线**：
   - `web/`：严禁引入 `@radix-ui`（统一使用 `@base-ui/react`），严禁 `transition-all`，生产主 JS 包（`dist/assets/index-*.js`）gzip 体积必须 **≤ 200 KB**（当前实测基线 **~60 KB gzip**，i18n `zh-CN`/`en` 保持独立懒加载 chunk）。
   - `fdbase/desktop`（独立仓）：**桌面主进程非测试代码严格 `< 3,000 LOC`**，严禁在桌面端引入重型前端框架或内嵌数据库。
   - **Desktop 原生 ESM 安全边界（独立仓）**：`fdb-app://shell` 启用严格同源 `corsEnabled: true`（严禁输出 `Access-Control-Allow-Origin: *`，由 `fdbase/desktop` 内的 `security.test.ts` 与 `hci-guardrails.test.ts` 锁死同源约束与原生 ESM 导入完整性）。

### 5.2 零运行开销的静态机审守卫（随 `pnpm test` 运行，生产包增量 = 0 B）
所有原则必须由自动化单测固化，使用**严格词边界 + 命名空间白名单（`*.l2.*` / `*.advanced.*` / `*.dev.*`）+ 棘轮基线（只降不升）**防止误报与回退：

- **Web 静态门禁**（`pnpm --dir web test`）：
  - `web/src/__tests__/tone-ui-compliance.test.ts`：零 `@radix-ui`、零 `transition-all`、零 `< 12px` 字号、零外链字体、Tone v1.1+ Token 合规；
  - `web/src/__tests__/i18n-parity.test.ts`：中英词典 100% 键对齐、插值变量对齐、零未解析 `t()`；
  - `web/src/__tests__/hci-guardrails.test.ts`：锁死全仓 UI 出口（`toneToast.*`/`setError`/`<ToneAlert`）`err.message` 直透棘轮 = **`0`**（不误伤 `console.error` 与 L2 `diagnostic`）、覆盖 `human-error.ts`（含 Huma 422 与 Go `MapErrCode`）及 `human-format.ts` 懒加载保护、校验 S0/S1 i18n 命名空间禁词（豁免 `*.l2.*`/`*.advanced.*`）、以及非 L2/非 DevStudio 视图多段机器点号串烧静态守卫（保留 `SourceBboxViewer.tsx` 合法单点作为负样本防误杀）。
- **Desktop 静态门禁**（位于独立仓 [`fdbase/desktop`](https://github.com/fdbase/desktop) CI）：
  - `hci-guardrails.test.ts`：拦截 `launcher/*.{html,css,js}` 硬编码 `#hex`、`border-left: 3px`、系统字体回退、静息 `infinite` 动画、`tray.ts` 裸 URL 与英文状态枚举、`chrome.js` 常驻健康绿点胶囊、报错直透与禁词回退；
  - 配合 `tone.mjs audit` 维持 **`MUST: 0, SHOULD: 0`**。

---

## 6. 演进路线图与终态闭环（Wave 1 → Wave 2 → Wave 3 · 全部已完成）

- **Wave 1（立即止血 · 已完成）**：建立宪法 v2.0 与 `hci-guardrails` 静态门禁；Web 上线 `human-error.ts`（含 Huma 422 校验翻译）与 `l2-disclosure.tsx`，清理入口/高频视图与业务设置 P0 首屏黑话及报错穿透；Desktop `chrome`/`quick-capture` 统一接入 Tone Tokens + `theme-init.js`，清理托盘/首屏/配对/离线页 P0 违例与 `.switch` 损坏开关；`site/` 修正过期包体口径并柔化首屏表达。
- **Wave 2（架构收口 · 已完成）**：Go `httpx/errors.go` 落地 `MapErrCode` 与 RFC 9457 兼容 `ProblemError`，Web `http.ts` 结构化透传 Huma 422 `validationErrors`；Web 拆解 `DevStudioView` 双视野（扩展与插件 vs 开发者工具箱）、重构 `SettingsView` 导航分组与健康静默顶栏，并将全仓 `err.message` 直透从 272 压降至 6；Desktop 在验证 `fdb-app://shell` 严格同源 `corsEnabled: true` 后完成 `launcher.js` 原生 ESM 模块化拆解，严守 `desktop/src/*.ts < 3,000 LOC`。
- **Wave 3（零回退终态锁定 · 已完成）**：
  - Web 上线纯函数语义格式化器 `web/src/lib/human-format.ts`（Cron / 状态枚举 / 实体类型 / 审计动作 / 关联关系，零双语硬编码、严格保护懒加载），全仓 UI `err.message` 直透彻底清零并将 `hci-guardrails.test.ts` 棘轮锁死为 **`0`**，同时上线多段机器点号串烧静态守卫；
  - Go `server/internal/api/**` 高频英文直抛 `huma.NewError` 经由 `httpx.NewCodedError` / `httpx.MapErr` 收敛为稳定机器码；
  - Desktop 主进程 IPC 全量切至结构化 `errorCode`（严守 `desktop/src/*.ts < 3,000 LOC`），渲染层按 `errorCode` 精准查表，全栈形成零黑话、零报错直透、零回退的闭环工程体系。

---

## 7. 交付前 UI 自检清单

每次修改或新增 `web/` 或错误出口前（桌面端与官网分别在独立仓 [`fdbase/desktop`](https://github.com/fdbase/desktop) 与 [`fdbase/site`](https://github.com/fdbase/site) 同步执行），必须逐项确认：

- [ ] **L0/L1/L2 分层**：首屏是否 0 黑话、0 `localhost`/端口/协议头/毫秒延迟/原始枚举/`slug`？非纯开发者表单 L0 字段是否 ≤ 4 项？高级参数是否 100% 完整保留在 L2 折叠区？
- [ ] **错误边界**：是否全部走 `presentError` / `humanizeError`？是否支持 Huma 422 字段级人话纠错？原始技术报错是否仅在 L2 折叠诊断区可见？
- [ ] **减法与单信号**：是否消除多段 `·` 串烧、重复状态圆点、常驻健康自夸条与单条废话计数？
- [ ] **Tone UI & 零闪烁**：是否 100% 使用 `--tone-*` Token、字号 ≥ `12px`、无卡片嵌套/粉红柔底/粗左彩条/标题框图标？暗色模式冷启动是否零闪灰？Tab 切换是否 `0px` 偏移？
- [ ] **动效与红线**：静息态是否完全安静（无 `infinite` 呼吸）？是否满足 `prefers-reduced-motion`？是否严守 `web ≤ 200 KB gzip` 与 i18n 懒加载不退化？
- [ ] **门禁全绿**：`pnpm --dir web test && pnpm --dir web build` 及 `tone.mjs audit` 是否全部通过？
