# ADR-0002: 确立三层自由度定界架构（锁死稳固 · 锁死协议 · 自由积木）与自底向上 TDD 封版路线

- **状态**：`Accepted`
- **日期**：2026-12-24
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #11
- **影响范围**：`docs/` · `AGENTS.md` · `.github/CODEOWNERS` · `server/` · `web/` · `desktop/` · `edge/` · `plugins/`

---

## 1. 背景与要解决的问题

在完成 Wave 2 微核五原语锁定（`DECISIONS.md` #10）、前端 `ui-manifest` 能力裁剪以及中立 `BlobStore` / 默认 RustFS 落地（`ADR-0001`）之后，FDBase 面向「FDE（Forward Deployed Engineering）行业标准基础设施」的长期演进面临三个根本性的战略与工程边界问题：

1. **自由度与维护成本的边界在哪里？**
   - 如果追求“全栈无限制可插拔”（例如多数据库兼容、多套对象存储私有 SDK、允许插件任意改写安全微核或官方 Web 主壳 DOM、维护多套前端 UI 框架），测试矩阵将呈指数爆炸，单团队维护成本失控且无法守住企业多租户零信任底线。
   - 反之，若缺乏清晰的标准协议缓冲与外部独立仓扩展规范，FDE 交付团队面对不同客户环境（如客户机房要求使用自有 OSS/Ceph 而非内置 RustFS、要求对接已有 SSO/模型、或要求在独立仓库定制行业套件甚至采用无头前端）时，只能通过 Fork 主仓改源码交付，直接破坏双层 Ed25519 官方签名更新链与长期升级能力。
2. **水平胶水层偏厚，积木尚未完全“垂直自包含”**：
   - 虽然 `internal/core/` 已永久锁死为 5 个微核原语且 `internal/modules/*` 之间禁止横向 `import`，但单个业务模块的实现仍横跨 `modules/`、`compose/`、`api/` 与 `cmd/fdbased/`（约 7.4k LOC）四处目录；同时底板层（如 `api/httpx`、`storage/spaces_ext.go`）仍残留少量对上层业务模块/业务表的反向感知，个别业务模块（`kb` 混装 VFS 与 Refinery、`agentrooms`/`meetings`/`projects` 跨表引用）尚未彻底解耦。
3. **如何在 46 万行现网代码上稳妥打牢地基？**
   - 推倒重写会导致严重的“第二系统综合征”；需要一套在现有代码基线上自底向上逐层检验、逐层焊死、并支持上层积木大规模并行开发的 TDD 工程方法论。

---

## 2. 决策结论

### 2.1 确立全系统「三层自由度定界模型」（详见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)）

将全栈所有模块与基础设施明确划分为三个自由度等级：

1. **🔴 第一层：锁死稳固层（The Locked Solid Core — 0% 替换自由，100% 专制与 TDD 焊死）**
   - **锁死范围**：标准 PostgreSQL 17（双 DSN，不含 `pgvector`）、`os.Root` 目录沙箱、Auth/RBAC/Space 隔离、`.master.key` Vault 密钥保险箱、双 UID（`10001`/`10002`）与 `netsec` 防 SSRF 围栏、LLM 网关计费与隐私核、HITL 审批总闸、不可篡改审计账本、双层 Ed25519 签名更新核、Cordis `Container`/`Scope`（LIFO 自动回收）母板运行时、官方 Tone UI v1.3 安全主壳核与 Electron 防 RCE 薄壳（零内嵌 DB）。
   - **硬约束**：第一层对第三层业务积木**零认知、零反向引用**；任何外部积木均不可覆写或绕过第一层安全切面。
2. **🟡 第二层：锁死协议层（Protocol-Locked, Implementation-Free — 维护 1 套标准协议，100% 放开背后实现）**
   - **对象存储**：代码层只维护 **标准 S3 协议**（+ `LocalCAS` 本地盘兜底），零厂商私有绑定；默认部署配 **RustFS** 开箱即用，客户可零代码切换任意兼容 S3 的云/机房存储或本地盘。
   - **模型、身份与算力**：锁死网关推理契约、标准 **OIDC** 契约与 Harness/Compute Node 监督协议，放开背后模型供应商、企业 IdP 与本地/远端算力节点。
   - **积木卡扣与跨语言总线**：锁死 `fdb://` 统一 URI、`ManifestV2` 六大能力接口与 `ext/wire` v2 JSON-RPC 2.0 进程外总线，放开积木实现语言（Go / Python / TypeScript / Rust / 纯声明式 YAML）。
   - **界面扩展与无头接入**：壳内锁死 `ui-manifest` 12 标准槽位、`brand.json` 白标与 L1 Tone IR / L2 Sandboxed iframe 协议；壳外锁死 **OpenAPI 3.1**（天然支持重度定制团队以 **Headless 无头模式**自建前端壳，官方绝不维护第二套 UI 壳），并由 `fdbase-conformance` 执行自动化合规验房。
3. **🟢 第三层：完全自由积木层（100% Pluggable & Composable Bricks）**
   - **统一同构积木**：除第一层底板与第二层协议外，所有知识形态（`vfs`、`tables`、`conversations`、`projects`、`collab`、`gitkb`、`meetings`、`cloudassets`）、可选下游增强（独立的 `ext-refinery`、唯一持有 `pgvector`/`document_chunks` 的 `ext-rag-pgvector`）、全渠道 IM 连接器、编排与行业套件均为平权无特权积木。
   - **垂直自包含与三层叠合（Overlay）**：每块积木在自身边界内闭环管理 `[表迁移 + 逻辑 + HTTP 路由 + Tool + Search/Resolver + UI 槽位]`，积木间 **0 直接 import、0 跨表 SQL**（仅走 `fdb://` URI、`CloudEvents`、受控 `Tool/Token` 三条标准通道）；交付装配遵循 **`Base Profile（毛坯） ← Fit-Out Bundle（外部独立仓行业精装包，严禁 Fork 重编译 fdbased） ← Tenant Overlay（客户软装差量）`** 三层叠合，确保底座与精装升级永不冲毁客户软装。

### 2.2 采用「自底向上逐层契约封版 TDD（Bottom-Up Layer Sealing）」

不推倒重写现有代码，按以下两阶 TDD 标尺推进收敛：
1. **底板封版标尺（`TestBareKernel`）**：清理底板对上层模块的残余反向引用（`api/httpx`、`storage/spaces_ext.go`）并将 `compute_nodes` 沉回底板后，建立**零业务积木挂载的裸底板 TDD 验收套件**——验证裸核独立启动、鉴权、跨 Space 隔离拦截、网关代理、HITL 审批与审计全绿，并由 AST + SQL 门禁永久焊死。
2. **单积木沙箱 TDD 标尺（`NewTestKernel`）**：建立仅含第一、二层底板的轻量测试台，每块第三层积木独立挂载测试（拆分 `ext-vfs` 与 `ext-refinery`、收拢散装胶水至 `NewPlugin()`、消除残余跨表引用），支持多工程师/多 AI 子代理零冲突并行推进。

### 2.3 全仓受 Git 管理文档分层与机器门禁治理

新增 [docs/README.md](../README.md) 与 [docs/ARCHITECTURE.md](../ARCHITECTURE.md) 作为文档总索引与顶层架构总纲，同步建立 `scripts/check-docs.py`（`make check-docs`，并入 `make check`），对全仓 Markdown 相对死链、`AGENTS.md` 体积上限、`DECISIONS.md` 连续性与只追加规则、`.github/CODEOWNERS` 路径有效性及公开仓脱敏实施自动化硬拦截；动态施工进度统一收归 GitHub Milestones / Issues（`make board`）。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **A. 全栈无限可插拔（多数据库 + 多存储私有 SDK + 可替换 UI 框架 + 可覆盖鉴权核）** | 理论上宣传自由度最高 | 测试与维护矩阵指数爆炸，抽象降级迫使引入 Redis/MQ，且外部插件可轻易击穿企业多租户安全与合规底线。 |
| **B. 允许 FDE 行业项目通过 Fork `fdbase` 主仓改源码做行业精装** | 初期首个定制项目改起来最快 | 破坏双层 Ed25519 官方签名更新链与四态同源交付，N 个行业客户裂变为 N 个无法同步升级安全补丁的孤岛分支。 |
| **C. 维持“全仓从底到顶水平切层”（`modules` + `compose` + `api` + `cmd` 分离）** | 延续历史目录惯性 | 每改一块业务积木需跨 4–5 个顶层目录做“散弹式修改”，积木无法真正独立测试与拔插，主程序装配层持续膨胀。 |
| **D. 推倒现有 46 万行代码从零按新分层重写** | 无历史包袱 | 典型“第二系统综合征”，丢弃已验证的 187 项前端测试、10/10 Gold Conformance 与生产稳定性；现有底板已完成 85%+，通过自底向上 TDD 封版 + 5 处定点归位即可平滑抵达终态。 |

---

## 4. 架构边界与不变量（红线）

1. 第一层锁死稳固层严禁 import 或在 SQL 中引用任何第三层业务积木（清空历史豁免后由 `arch_boundary_test.go` 与 `sql_ownership_lint_test.go` 零容忍拦截）。
2. 第三层积木严禁绕过第一层鉴权、Space ACL、Vault 密钥代注入、LLM 网关计费与 HITL 审批门禁；停用/卸载积木严禁自动 `DROP TABLE`。
3. 外部行业精装项目必须通过标准声明式 Bundle（`.fdbpkg`）或 `ext/wire` v2 进程外积木（配 `app_<slug>` 独立 PG Schema）接入官方不可变 `fdbased` 二进制，并通过 `fdbase-conformance` 自动验房。
4. 所有受 Git 跟踪的文档必须通过 `make check-docs` 校验，动态进度只进 GitHub Issues，不写入静态架构文档。

---

## 5. 分阶段落地路径

1. **阶段 0（本次交付）**：落地 `docs/ARCHITECTURE.md`、`docs/README.md`、`ADR-0002`、`DECISIONS.md` #11、`CODEOWNERS` 底板保护清单与 `make check-docs` 自动化文档门禁，并在 GitHub Issues 建立归位与 TDD 封版任务卡。
2. **阶段 1（第一、二层底板 TDD 封版）**：拔除 `api/httpx` 与 `storage/spaces_ext.go` 对上层模块的反向依赖，将 `compute_nodes` 沉回底板，跑通并焊死 `TestBareKernel` 零积木裸核验收测试。
3. **阶段 2（黄金样板积木与并行垂直收拢）**：拆分 `ext-vfs` 与 `ext-refinery`，落地 `NewTestKernel` 单积木 TDD 底座与首个自包含 `NewPlugin()` 样板；并行收拢其余内置积木、消除 `agentrooms`/`meetings`/`projects` 跨表引用，将 `cmd/fdbased` 削薄为纯声明式装配壳。
4. **阶段 3（FDE 精装标准闭环）**：完善 `ext/wire` v2 跨语言 SDK 样板、三层 Overlay 装配与 `fdbase-conformance` 精装验房套件，在不改主仓一行代码的前提下跑通外部独立仓行业精装样板间。

---

## 6. 验收标准与推翻条件

- **验收标准**：
  1. `make check-docs`、`make check-arch`、`make conformance` 全绿；
  2. 阶段 1 达成时，0 业务积木挂载的 `TestBareKernel` 独立编译与全套安全治理测试 100% 通过；
  3. 阶段 2–3 达成时，任意第三层积木可在 `NewTestKernel` 中独立运行 TDD，且通过 Profile 禁用后后端零路由残留、前端零 404。
- **回滚 / 推翻条件**：仅当未来出现标准 S3 或标准 PG17 无法满足的极端专有硬件政企合规强约束时，方可通过新 ADR 评审是否在第二层新增受控驱动协议，第一层安全微核红线永不退让。
