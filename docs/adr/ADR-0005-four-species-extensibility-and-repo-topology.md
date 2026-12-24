# ADR-0005: 确立可定制「四物种正交定界」、三档打包规范与多仓独立演进拓扑

- **状态**：`Accepted`
- **日期**：2026-12-24
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #21
- **演进关系**：细化并补齐 [ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md) 与 [ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md)（不推翻 L1–L5 房屋模型、`.fdbpkg` 离线签名与 L5 软装保护不变量）
- **影响范围**：`docs/` · `server/` · `web/` · `plugins/` · `sdk/` · `github.com/fdbase/*`

---

## 1. 背景与要解决的问题

随着 L1–L4 底座在 `v0.7.0` 全面封版收口，FDBase 正式进入「主仓瘦身 + 独立仓生态演进 + 管理员自助扩展管理」阶段。在规划 Office 在线协同边界、插件管理中心、签名源分发及多仓拆分时，暴露出四个必须先立宪定界的根本性架构问题：

1. **概念混同风险（代码插件 vs 业务数据蓝图 vs 外观皮肤）**：
   - 多维表格结构（Schema）、拖拽编排的工作流（Workflow）、自然语言编写的 `SKILL.md` 本质上属于**零代码的数据层面蓝图**，运行在平台既有能力之上；换皮肤/企业白标本质上是**纯声明式 CSS Token 与品牌配置**；而 IM 通道、Office WOPI 预览、ERP 连接器、高阶 OCR 解析器才是**代码层面的系统能力扩展**。
   - 若将四者统称为“插件”并硬塞进同一套生命周期，会导致严重的心智混淆与工程过重（例如：普通用户担心“卸载模板会不会删掉业务数据”、系统被迫为无代码表单维护复杂进程沙箱、或因允许 JS 皮肤脚本而破坏安全微核）。
2. **`.fdbpkg` 对轻量二进制与重型运行时的分发边界不清**：
   - FDBase 的核心优势之一是**解耦 Docker**（同等支持裸机 `systemd` / OEM 一体机 / 容器 / K8s）。若一刀切禁止轻量 Go/Rust 二进制进 `.fdbpkg`，非 Docker 环境将丧失“管理员一键装好通道/连接器”的体验；反之若把多架构二进制打成胖包、或把数百 MB 的 Python/ONLYOFFICE 运行时塞进 `.fdbpkg`，又会击穿传输上限与运维边界。
3. **主仓与插件/模板紧耦合，阻碍独立演进**：
   - 当前主仓 `plugins/` 同时承载了协议回归基准、7 路官方 IM 通道与 2 个行业套件；`plugins/go.mod` 通过 `replace => ../server` 强绑整个服务端重依赖且沿用旧路径；前端插件目录（`DevStudio`）与精装中心（`Settings`）入口割裂，且依赖静态扫描本地磁盘 `plugins/` 目录。
4. **文档解析 vs 协同办公套件边界需明文防滑坡**：
   - 企业 AI 落地强依赖对 Word/Excel/PPT/PDF/云文档的精准解析与双向数据流转，但不应诱发“自研飞书文档/腾讯文档/Office 在线编辑”的产品失焦。

---

## 2. 决策结论

### 2.1 确立「可定制四物种正交定界（Four-Species Customization Taxonomy）」

将 FDBase 上所有定制能力按**“是否含可执行代码 × 定制维度 × 安全生命周期”**严格划分为四个互不重叠的物种：

| 物种 | 是否含可执行代码 | 定制内容 | 生命周期与安全边界 | 管理主体 |
| :--- | :---: | :--- | :--- | :--- |
| **1. 插件（Plugin）** | **是（纯代码扩展）** | 给系统新增原子能力：L3 内置积木（`vfs`/`tables`/`refinery`/`meetings`/`rag-pgvector`）与外部进程/容器（IM 通道、Office WOPI 预览、腾讯文档/ERP 连接器、高阶解析器） | **安装 → 启用/停用 → 升级 → 卸载**；强制 Ed25519 验签、双 UID (`10002`) 或容器沙箱隔离、出网域名白名单与 Cordis `Scope` LIFO 回收 | **仅管理员（Org Owner / Admin）**；支持按 Space 授权开启 |
| **2. 业务模板（Template / Blueprint）** | **否（零代码蓝图）** | 多维表 Schema（稳定 `fld_*`）、Workflow 拖拽流、`SKILL.md`、Prompt、Tone IR 看板视图 | **一键导入（克隆创建） / 一键导出分享**；导入后即变为 Space 内普通可自由编辑资产，与原模板解耦，**绝不含真实业务行数据与可执行代码**（仅过 `SKILL.md` 防注入扫描） | **人人可用**（普通用户/团队在 L5 自建与导出；官方/FDE 沉淀行业模板） |
| **3. 主题 / 白标（Theme / Brand）** | **否（纯外观配置）** | Tone UI `--tone-*` CSS Token、明暗色板、字体/圆角/密度、经 XSS 净化的 Logo/壁纸与品牌文案 | 纯 JSON 导入导出与实时切换，**严禁任意可执行 JS 注入**；分「企业白标（租户级）」与「个人皮肤（用户偏好）」双作用域 | 企业白标归**管理员**；个人皮肤归**每个用户** |
| **4. 无头换壳（Headless Client）** | **外部独立项目** | 彻底替换整套前端界面、布局与交互壳 | 消费 L2 标准 OpenAPI 3.1 + SSE + MCP 由外部独立维护；官方仅守一套 Tone UI 安全主壳 | 外部重度定制研发团队 |

**组合交付联动机制（声明引用，物理不混装）**：
- 当一个行业精装交付同时需要“业务模板（表 + 流程 + Skill）”与“代码插件（如飞书通道 + ERP 连接器）”时，**两者在物理包与生命周期上保持彻底分离**；
- 业务模板清单中仅通过声明字段 `requiresPlugins: ["channel-feishu", "plugin-erp-sync"]`（含兼容版本约束）指明所需代码插件；管理员应用模板时，由控制面自动检测缺失插件并引导从「管理员插件中心」按安全流程一键安装。

### 2.2 确立三档打包与分发规范（细化 `.fdbpkg` 边界）

保留 [ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md) 定义的确定性 `tar.gz` + `checksums.json` + Ed25519 离线签名作为统一安全信封，但按载体清晰分为 **3 档**：

| 档位 | 适用对象 | 打包形态与体积约束 | 运行与交付方式 |
| :--- | :--- | :--- | :--- |
| **1 档：纯声明式蓝图 / 模板 / 主题** | 业务模板（多维表 + Workflow + `SKILL.md` + Tone IR）、精装配置 Overlay、主题包 | 单一跨平台轻量包：`<slug>-<ver>.fdbpkg`（或轻量 `.json`/`.zip` 模板，通常 `< 16 MiB`） | 零进程开销，一键验签导入并幂等物化到目标 Space；L5 客户定制永不被升级/回滚覆盖。 |
| **2 档：轻量自包含代码插件（Tier C）** | Go / Rust 编译的单一静态二进制（如 IM 通道、轻连接器、轻算子，通常 `≤ 50 MiB`） | **按 OS/Arch 分别打包的平台专属 `.fdbpkg`**（对标 VS Code Platform-Specific `.vsix` / Grafana 插件）：`<slug>-<ver>-linux-amd64.fdbpkg`、`-linux-arm64.fdbpkg`、`-darwin-arm64.fdbpkg`（**单包仅含当前架构 1 份二进制，严禁多架构胖包**） | **零 Docker 一键安装**：强制信任公钥 Ed25519 验签 → 流式 `multipart/form-data` 上传 → 宿主机 `PluginProcessSupervisor` 自动签发 Wire Token 并降权以 UID `10002`（`no-new-privileges`）拉起托管；停用即杀进程并 LIFO 回收。同时可并行发布 OCI 镜像供容器用户选用。 |
| **3 档：重型运行时 / 强隔离代码插件（Tier D）** | ONLYOFFICE / Collabora、Docling / PyTorch OCR、浏览器自动化、多语言大生态或不可信/非宽松协议第三方插件 | 轻量 `.fdbpkg` 控制面契约（声明权限、UI 槽位、`egressDomains` 与**固定 `@sha256` OCI 镜像指针**）＋ **OCI 容器镜像（`ghcr.io/fdbase/...`）** | 严禁把数百 MB/GB 运行时塞进 `.fdbpkg`；通过 Docker / K8s 容器强隔离运行并经 `ext/wire` v2 接入；气隙机房通过 CLI 导出 `.fdbpkg` + `docker save` 离线合集包交付。 |

### 2.3 确立 `github.com/fdbase` 组织「1 底座 + 2 客户端 + 3 生态仓」独立仓库拓扑与主仓瘦身

为实现服务端核心稳定、原生端侧重基建独立发版与插件/模板高频演进，在 `github.com/fdbase` 组织下确立极致对称的多仓分工：

1. **服务端核心底座 —— `fdbase/fdbase`（瘦身主仓 · 100% 行业中立）**：
   - 保留：L1 锁死微核 + L2 开放协议与三语言 SDK（**将 `server/pkg/extsdk` 抽为独立零服务端重依赖的 Go 子模块 `github.com/fdbase/fdbase/server/pkg/extsdk`**，并全仓迁正旧个人路径 `github.com/realchendahuang/fdbase/...` → `github.com/fdbase/fdbase/...`）+ Web OS 主壳 + L3 官方 Tier B 毛坯积木 + L4 控制面 + `fdbase-conformance`。
   - 彻底瘦身：移出 7 路具体 IM 通道、垂直行业包以及端侧客户端代码，`plugins/` **仅保留 3 个最小协议回归基准**（`ext-reference`、`ext-fitout-acme`、`packs/fitout-starter-acme`）。
2. **官方端侧客户端（跨平台独立发版，绝不按 OS 拆碎仓）**：
   - **`fdbase/desktop`（`desktop/` + `edge/` 合体迁出）**：单一跨平台仓覆盖 macOS / Windows / Linux（统一产出 `.dmg` / `.exe` / `.AppImage`）；专攻重型端侧原生基建（本机离线大模型与语音 ASR、系统双轨录音、大目录离线同步、本机软件 RPA、离线优先缓存），通过 L2 `Compute Node` 与 `desktop-bridge` 协议对接服务端，独立高频发版，零拖累服务端 CI；
   - **`fdbase/mobile`（未来原生移动端）**：单一跨平台仓覆盖 iOS / Android，纯消费 L2 OpenAPI 3.1 + SSE + `ui-manifest` + 14 种 L1 Tone IR 原生积木渲染。
3. **官方生态资产（3 仓解耦）**：
   - **`fdbase/plugins`（官方云端代码插件集合仓）**：收纳官方维护的所有 Tier C/D 独立进程代码插件（首批迁入 `fdbase-channel-plugin` + 7 路 IM 通道，后续新增 `#121` 外部知识库连接器、Office WOPI 预览、腾讯文档/企微同步插件、高阶解析器等）；子目录独立语义化 Tag 发版（如 `channel-slack/v1.0.0`），CI 执行黑盒 Gold 验房并产出 2 档分架构 `.fdbpkg` 与 3 档 OCI 镜像；
   - **`fdbase/templates`（官方零代码行业模板与主题库）**：收纳官方维护的纯数据蓝图（如外贸报价模板、销售 CRM 模板）与官方主题 JSON（零可执行代码；商业授权或客户专属私有行业包另按 `fdbase/fitout-<industry>` 建立私有仓）；
   - **`fdbase/registry`（轻量零代码签名源清单仓）**：不存任何插件业务源码，仅维护全生态登记清单 JSON，CI 校验 SHA-256 与 Gold 认证后产出带 Ed25519 签名的 `https://fdbase.com/registry/index.json`（CF R2），支持默认官方源、企业内网私有源与气隙离线模式。

### 2.4 多端兼容与端侧重基建边界（云端插件全端通用 · 硬件能力按端隔离）

1. **云端插件 100% 全端通用**：所有装在服务端的云端插件（IM 通道、文档解析、Office WOPI、ERP/云盘连接器、AI Tool、业务模板、主题 JSON）天然兼容 Web、Mac/Windows 桌面端与未来 iOS/Android 移动端；客户端不运行云端插件代码，优先通过 **L1 声明式 Tone IR（14 种积木 + 9 种图表）** 实现全端原生级渲染。
2. **重型 L2 iframe 槽位按端优雅降级**：在 `ui-manifest` 槽位契约中预留 `platforms: ["web", "desktop", "mobile"]`（及移动端降级提示），不适合手机小屏的重型 L2 iframe 面板（如复杂在线表格编辑）在移动端自动隐藏或降级为摘要卡片。
3. **端侧重基建归位 Rust `edge/` + `Compute Node` 协议**：未来桌面端的重型原生能力（本地离线推理、系统级双轨录音、大目录监听、本机 RPA）一律下沉至 `fdbase/desktop` 的 Rust `edge/` 守护进程（保持 Electron 壳轻量与零内嵌数据库），通过 L2 `Compute Node` 协议向上暴露为标准能力供云端 Agent 与插件调用；强绑定单 OS 硬件的本地插件显式标注 `target: edge` 与 `os/arch` 隔离，不强求假跨端。

### 2.5 明确 Office 解析 vs 协同文档的产品边界

1. **必须强支持（AI 基座本职）**：文档内容解析（`ext-refinery` Tier 0 纯 Go 解析 DOCX/PPTX/XLSX/PDF + Tier 1 Kreuzberg/Docling/MarkItDown OCR 边车）、Excel 分页只读预览、多维表 `.xlsx`/`.csv` 双向导入导出、以及外部云文档（飞书云盘 / Google Drive / 未来腾讯文档）同步导出。
2. **绝不内置微核，归位可选 3 档代码插件**：若客户需要在浏览器内原样排版预览或在线编辑 Word/Excel/PPT，一律通过可选 Tier D 代码插件（WOPI 协议对接 ONLYOFFICE / Collabora / WPS WebOffice）经由 L2 Sandboxed iframe 槽位挂载，零侵入主二进制与前端首包预算（`≤ 200 KB gzip`）。
3. **明文反目标**：**坚决不自研飞书文档 / 腾讯文档式块级多人协同云文档或私有富文本数据库格式**，始终坚守 `os.Root` 透明目录 + 纯 Markdown + 强类型多维表 + 白盒记忆的 AI 原生数据形态。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **A. 把多维表/流程/Skill/皮肤全部统称为插件并混装在同一个重型包内** | 对外只有单一术语“插件” | 严重混同代码与数据生命周期：用户担心卸载删表、无代码资产被迫背负沙箱与复杂合并机制、普通用户无法安全分享模板。 |
| **B. 严禁 `.fdbpkg` 包含任何二进制，所有带代码插件一律强制 Docker 容器** | 控制面无需子进程托管器 | 破坏 FDBase“解耦 Docker、裸机 `systemd`/一体机一等公民”的基因，把 8 MB 轻量 Go 通道插件的一键安装体验退化为手工运维。 |
| **C. 一个官方插件建一个独立 Git 仓库（20+ 碎仓）** | 每个插件仓库历史完全独立 | 造成严重的 CI 模板与 SDK 升级同步地狱，大幅拉低多 Agent 并行维护效率；采用 `fdbase/plugins` 集合仓 + 子目录独立 Tag 兼得独立发版与集中治理。 |
| **D. 自研重型中心化 SaaS 插件商城（入驻后台、评论、结算）** | 看起来像成熟应用商店 | 在生态未达 30+ 高价值插件前沦为空货架且引入巨大审核/安全成本；采用 `fdbase/registry` 静态签名 `index.json` 零运维起步，未来可在官网无缝外挂展示页平滑升级。 |

---

## 4. 架构边界与不变量（红线）

1. **代码与数据严格分界**：只有「插件（Plugin）」允许包含可执行代码并申请出网白名单/系统权限；「业务模板（Template）」与「主题（Theme）」严禁携带任何可执行二进制、脚本或 JS 逻辑。
2. **模板零数据污染与自由主权**：模板导入等同于幂等克隆创建 Space 资产，创建后归租户自由修改；导出模板严禁夹带真实业务行数据、凭据或个人隐私文件。
3. **2 档二进制强安全准入**：含可执行二进制的平台专属 `.fdbpkg` 必须满足三项硬门槛——(a) 单包单架构（禁止多架构胖包）；(b) 强制通过受信任 Ed25519 公钥验签（缺省不可跳过）；(c) 宿主机仅允许经双 UID（`10002` + `no-new-privileges`）监督器降权拉起，对 `.master.key` 零访问权限。
4. **外仓零 Fork 契约试金石**：`fdbase/plugins` 与所有外部插件仓仅允许通过公开版本的 `github.com/fdbase/fdbase/server/pkg/extsdk`（或 `sdk/ts`、`sdk/python`）与独立发布的 `fdbase-conformance` 二进制进行黑盒构建与验房，严禁依赖主仓 `internal/*`。
5. **非重型协同反目标红线**：L1/L2 核心与官方 Web 主壳永不内置 Office 渲染编辑引擎、永不引入私有块级协同文档库、永不开放皮肤任意 JS 注入。

---

## 5. 现网缺口审计与分阶段落地路径（Phase 0 → Phase 3）

注：L2 `AssetMaterializer` 与 `fitoutwire.Materializer`（Spaces / Tables `fld_*` + 公式 / Workflows / Skills / Tone IR 幂等物化）已落地（PR `#100`）。在此基线上，落地本 ADR 需按以下 4 个阶段依次清偿剩余 5 项工程缺口：

1. **Phase 0（SDK 独立与模块路径迁正 — P0）**：
   - 将主仓 Go module 路径统一从 `github.com/realchendahuang/fdbase/...` 迁正为 `github.com/fdbase/fdbase/...`；
   - 在 `server/pkg/extsdk/` 独立 `go.mod`（零 `pgx`/服务端依赖）并打版，同步发布 `sdk/ts`、`sdk/python` 与独立 `fdbase-conformance` 制品。
2. **Phase 1（双向模板导出 + 2 档二进制托管 + 统一管理员扩展中心 — P0/P1）**：
   - 基于既有 `AssetMaterializer` 补齐**反向导出（L5 Space → 零代码模板一键导出）**与 **`requiresPlugins` 声明校验联动**，彻底退役遗留 `sqpkg`；
   - 合并 `DevStudio → PluginCenterTab` 与 `Settings → FitoutCenterTab` 为统一的**管理员插件中心**，补齐 L3 内置积木持久化运行时启停、3 档外部插件自助注册与 Wire Token 签发/吊销；
   - 补齐 2 档轻量二进制 `.fdbpkg` 的 **流式 `multipart/form-data` 上传**与 **双 UID `PluginProcessSupervisor`**。
3. **Phase 2（多仓迁出与签名源上线 — P0/P2）**：
   - 使用 `git subtree split` 保历史执行四向迁出：`desktop/` + `edge/` 合体迁入 `fdbase/desktop`（将 `compute_node_wire_golden.json` 升级为协议契约共享校验向量），7 路通道迁入 `fdbase/plugins`，外贸与销售 CRM 套件迁入 `fdbase/templates`；
   - 建 `fdbase/registry` 并上线带 Ed25519 签名的 `https://fdbase.com/registry/index.json`，服务端 [catalog_loader.go](../../server/internal/api/extensions/catalog_loader.go) 升级为「已安装实例 + 可配置签名源（支持私有源与气隙关闭）+ 本地目录兜底」三源聚合。
4. **Phase 3（主仓彻底瘦身与标杆实弹验收 — P1/P2）**：
   - 主仓 `plugins/` 仅保留 3 个最小协议回归基准；`Dockerfile` / `Makefile` / `release.yml` 彻底解耦外部通道编译，Docker Compose 通过可选 `--profile channels` 拉取 `ghcr.io/fdbase/channel-plugin`；
   - 以 1 档行业模板（外贸）+ 2 档分架构二进制（通道）+ 3 档 OCI 容器插件（如可选 ONLYOFFICE WOPI 预览）走通全链路黑盒验收。

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：
  - *Go module 路径全局切换影响现有未合入 PR*：选择 `0 Open Issues / 0 Open PRs` 窗口期一次性原子切换并走完 CI 全量回归；
  - *2 档宿主机拉起子进程引入 RCE 攻击面*：强制信任公钥验签 + UID `10002` 降权 + `cap_drop: [ALL]` + 显式管理员权限门控，且允许企业通过配置开关禁用本地二进制托管（纯容器模式）；
  - *`registry` 源不可达影响离线部署*：服务端默认容错降级且提供气隙模式开关，完全离线环境仍 100% 可用本地上传导入。
- **验收标准**：
  1. **文档定宪阶段**：`make check-docs`（含 `--base HEAD` 只追加校验）全绿，主架构文档与索引零冲突、零死链；
  2. **工程落地阶段**：独立外部仓零主仓源码完成黑盒编译与 `conformance Gold` 认证；模板一键导入真正物化多维表/流程/Skill 且可一键反向导出；2 档通道包零 Docker 验签拉起并经停用 LIFO 零残留回收；主仓移除 7 路通道与行业包后全栈 CI 与 `-race` E2E 全绿。
- **回滚 / 推翻条件**：代码插件、业务模板、主题白标、无头换壳四物种正交定界与“模板/主题零可执行代码”属于长期宪法红线，原则上不退让；若未来社区生态规模突破百级独立插件，可在保持 `registry/index.json` 协议兼容的前提下，于官网侧叠加动态检索与认证门户。
