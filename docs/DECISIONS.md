# FDBase 架构与产品决策总账（DECISIONS）

> **使用铁律（Append-Only）**：本文件只往后追加，**不篡改、不删除旧条目**。推翻或修正旧决定时新增一条记录，在「状态 / 取代关系」列显式标注 `取代 #N`。
> **适用对象**：所有人类贡献者与 AI 编程助手。开工前按需扫读本表，即可快速对齐项目已经拍板的方向与红线，避免反复讨论已定案问题或重走被否决的路线。
> **深度设计书**：涉及复杂架构权衡与接口契约的决策，在 [docs/adr/](adr/) 下沉淀独立 ADR，并在此表建立索引链接。

---

## 状态说明

| 状态 | 含义 |
| :--- | :--- |
| `Accepted` | 已拍板生效，后续设计与代码必须遵守 |
| `Proposed` | 设计方案已成型，等待 Maintainer 最终拍板或社区 RFC 评审 |
| `Superseded` | 已被后续更新的决策取代（详见对应新条目） |
| `Deprecated` | 因环境变化不再适用，仅作历史溯源保留 |

---

## 决策记录表

| # | 日期 | 状态 | 决定 | 为什么 / 取代关系 | 详细文档 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | 2026-12 | `Accepted` | **极薄不可变安全微核 + 无特权第一方插件**：将 Auth/RBAC、Space ACL、Vault、双 UID 隔离、HITL 审批、审计账本与 `fdb://` 寻址固化进微核；其余知识形态、通道、工作流与索引能力统一按无特权插件演进，采用 Cordis 风格 `Token[T]` + `Scope` LIFO 生命周期与 `extsdk v2`。 | 避免“全家桶单体耦合失控”与“自由脚本宿主击穿多租户安全边界”两类极端，让同一静态 Go 二进制可通过 `Profile` + `Bundle` + `Patch` 自由伸缩。 | [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) |
| **2** | 2026-12 | `Accepted` | **标准 PostgreSQL 17 优先，`pgvector` 降级为可选插件**：纯微核与 `minimal` Profile 零 `pgvector` 硬依赖；`document_chunks` 全部 SQL 收敛至可选第一方插件 `ext-rag-pgvector`，在纯 PG17 下优雅降级为原生 Tool + 全文检索。 | 降低自托管与企业既有 PG17 集群接入成本，消除跨业务模块直写 `document_chunks` 带来的耦合蔓延。 | [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) |
| **3** | 2026-12 | `Accepted` | **四态同源交付与双 UID 安全基线**：核心控制面始终为纯 Go 静态二进制（`CGO_ENABLED=0`）+ 前端静态产物 + PG17，同源覆盖 Docker Compose / 应用商店、`systemd` + Pigsty、Kubernetes Helm、OEM 一体机；桌面端严禁内嵌数据库；容器保持非 root 双 UID（`10001`/`10002`）、`cap_drop: [ALL]`、零 `docker.sock`。 | 保证个人、团队与政企私有机房零分叉交付，守住企业级最小权限与防 RCE 安全底线。 | [AGENTS.md](../AGENTS.md) |
| **4** | 2026-12 | `Accepted` | **解耦更新控制面与执行面 + 双轨零信任签名**：通过静态边缘 `manifest.json` + 双层 Ed25519 离线验签（含 `seq` 防回滚与 `expires_at` 防冻结）+ Cosign/SLSA 发布；严禁 `fdbased` 进程在容器或 `ProtectSystem=strict` 内自我覆写二进制，按 5 种部署形态分流原子升级与回滚。 | 彻底规避非 root 容器自覆盖失败、GitHub API 限流断连、以及多表 PG17 盲目回滚写坏数据库的风险。 | [UPDATE_AND_RELEASE_ARCHITECTURE.md](UPDATE_AND_RELEASE_ARCHITECTURE.md) |
| **5** | 2026-12 | `Accepted` | **前端与 HCI 宪法 v2.0（L0/L1/L2 渐进式披露 + 全栈人话边界）**：L0 默认面向普通用户零技术黑话（表单 ≤ 4 项、隐藏 `slug`/端口/原始枚举），全部高级工程参数与诊断能力 100% 保留于 L2 默认折叠区，全栈错误经 `human-error` 边界转译并由单测棘轮守卫。 | 在不阉割任何专业能力的前提下，消除普通用户首屏认知过载与原始报错泄漏。 | [FRONTEND_DESIGN_PRINCIPLES.md](FRONTEND_DESIGN_PRINCIPLES.md) |
| **6** | 2026-12 | `Accepted` | **中立基座 + 默认开箱即用最佳实践（Batteries-Included）**：核心代码坚持协议中立、高内聚低耦合；同时在官方部署编排与默认 `FDBASE_PROFILE=enterprise` 中提供开箱即用的最佳实践组合，用户零配置即可运行，亦可通过配置/Patch 无痛替换任意组件。 | 避免把拼装基础设施的负担转嫁给 90% 的自托管用户，同时确保企业级客户零厂商锁定。 | [COLLABORATION.md](COLLABORATION.md) |
| **7** | 2026-12-23 | `Accepted` | **建立仓库级决策留痕（`DECISIONS.md` + `docs/adr/`）与 Issue/PR AI 协作规范**：所有架构拍板追加记录至此账本并按需附 ADR；团队与多路 AI 协作统一通过 GitHub Issue / PR 结构化流转，实行「写代码的 AI 不审自己」独立交叉审查与防 Prompt Injection 安全护栏。 | 让每次架构演进对人类与后续 AI 会话永久可追溯，把多 Agent 协作收敛到可审计、可验证的仓库状态机中。 | [COLLABORATION.md](COLLABORATION.md) |
| **8** | 2026-12-23 | `Accepted` | **引入中立 `BlobStore` 抽象（`s3` / `local`），并以 RustFS 作为官方默认开箱即用对象存储最佳实践**：PG17 保持目录树与元数据真源；文件内容、全量历史版本、音视频大文件与备份归档经 `drivers.BlobStore` 落入内容寻址对象存储；Docker Compose / 应用商店 / Helm 默认提供零配置 RustFS（Apache-2.0），支持一键切换 AWS S3 / R2 / OSS / COS 或回退 `local` 裸机盘。 | 补齐存储层与数据库/插件层的架构一致性：解决多副本 HA 强依赖 NFS/RWX、大文件合并写放大、历史版本 10 MiB 拷贝上限与 `adapter_s3` 内存缓冲隐患，同时通过本地 CAS 热缓存与按需水合保住 Agent POSIX 工具体验。 | [ADR-0001](adr/ADR-0001-blobstore-and-rustfs-default.md) |
| **9** | 2026-12-23 | `Accepted` | **双阶段研发提交节奏（快速开发期直推 `main`，稳健期切 PR 合入）**：当前快速迭代期，Maintainer 与受信任本地 AI 在通过本地门禁后可直接向 `main` 提交并推送（以 Issue 留任务、Commit 关联 `#N`、重大取舍记 `DECISIONS.md`/`ADR`）；待架构稳健或引入多名高频协作者后，再开启 `main` 强制 PR + 独立 AI 交叉审查合入模式。 | 在单主力快速演进期保持最高迭代速度，同时保留完整的 GitHub Issue/ADR/门禁可追溯基建，避免过早引入繁重审批流拖慢开发。 | [COLLABORATION.md](COLLABORATION.md) |
| **10** | 2026-12-23 | `Accepted` | **Wave 2 微核永久瘦身与 Cordis `Token[T]` 依赖反转收口**：`server/internal/core/` 永久锁定为 5 个不可变微核原语（`approvals` / `auth` / `brand` / `gateway` / `ops`），原 5 个业务域包（`samples` / `tables` / `channels` / `kb` / `conversations`）整体迁移至 `server/internal/modules/` 并斩断 3 条跨层依赖边；`ext-refinery` 收敛为 Cordis 可选插件（`minimal` profile 不实例化、不激活）；`builtinBootstrapState` 移除全部集中式模块输出字段，统一通过类型化 Cordis `Token[T]`（`Provide`/`Inject`/`LookupOne`）完成响应式装配与 LIFO 回收。 | 落地 #1 决策的后端最终态：由 Go AST 边界棘轮（`TestCoreSubpackageAllowlist` + `TestArchitectureBoundaryScan`）与 SQL 归属棘轮永久焊死微核体积，杜绝业务域回流微核与静态中心化服务指针蔓延。 | [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) |
| **11** | 2026-12-24 | `Accepted` | **确立三层自由度定界架构（锁死稳固 · 锁死协议 · 自由积木）、全仓文档门禁与自底向上 TDD 封版路线**：① 第一层锁死稳固层（标准 PG17、双 UID/Vault/Auth/Space、LLM 网关、HITL 审批、审计与签名升级、Cordis 容器母板、官方 Tone UI 安全壳与 Electron 防 RCE 薄壳）0% 替换自由且对业务积木零认知；② 第二层锁死协议层仅维护单一标准契约（标准 S3 + `local`、OIDC、`fdb://`、`ManifestV2`、`ext/wire` v2、`ui-manifest` 及天然支持 Headless 无头换壳的 OpenAPI 3.1），100% 放开背后供应商与实现语言；③ 第三层完全自由积木层统一为垂直自包含切片与 `Base ← Fit-Out Bundle ← Tenant Overlay` 三层叠合（外部行业精装严禁 Fork 重编译 `fdbased`）；④ 采用不推倒重写的自底向上 TDD 封版（`TestBareKernel` → `NewTestKernel`），并启用 `make check-docs` 守护全仓文档与决策总账。 | 在控制研发维护矩阵不爆炸与守住多租户零信任底线的前提下，为 FDE 行业精装团队与私有化客户提供跨存储/模型/SSO/多语言积木及无头前端的 100% 组合自由度，消除水平散装胶水与文档腐化。 | [ARCHITECTURE.md](ARCHITECTURE.md) · [ADR-0002](adr/ADR-0002-three-tier-freedom-and-tdd-sealing.md) |
| **12** | 2026-12-24 | `Accepted` | **全面启用 GitHub 多 AI 协同六泳道状态机、结构化 Issue Forms 与服务端安全铁闸**：① 开启仓库级 `Secret Scanning + Push Protection` 与 `main-safety-guardrails` Ruleset（服务端硬拒明文密钥推送、禁止 `main` 强推 `--force` 与删分支）；② 将 Project #3 升级为 6 列 AI 状态机泳道（`Ready` / `In Progress` / `AI Review` / `Blocked` / `Needs Human` / `Done`）+ `Layer（L1/L2/L3）` + `Active Agent` 防撞车锁，配合原生 `Sub-issues` 支持多 AI 并行拆卡；③ 升级 `.github/ISSUE_TEMPLATE/*.yml` 结构化表单与 `scripts/board.sh`（支持 `claim`/`review`/`block`/`escalate`/`done`/`subissue` 原子联动），确立 Discussions（脑暴）→ ADR/DECISIONS（立宪）→ Issues/Sub-issues（施工）→ 独立 AI Review（审查）四权分立。 | 榨干 GitHub 公开仓原生能力，给多 AI 并行开发提供防撞车锁、独立交叉审查泳道与两轮熔断上报人类队列，并补齐服务端防泄密与防篡改主干底线。 | [COLLABORATION.md](COLLABORATION.md) |
| **13** | 2026-12-24 | `Accepted` | **确立「人类只管入与出，AI 全自动驱动状态机闭环」第零权责铁律**：将人机分工固化至 `AGENTS.md` §0 与 `COLLABORATION.md`——人类仅负责自然语言提需求/纠偏（入）以及在升级选项间拍板和验收最终结果（出）；严禁教人类敲流程命令或让人类手工建卡/切泳道/搬运审查；从查决策/看板、建卡/拆 `Sub-issues`、`claim` 锁泳道、TDD 施工、主动唤起独立上下文 AI 交叉挑刺到提交推送与 `done --close` 关单，全程由 AI 静默自动完成。 | 彻底解放人类心智，消除人肉驱动工程流程的摩擦，让 GitHub 状态机与多 AI 交叉审查真正成为全自动运转的后台基础设施。 | [AGENTS.md](../AGENTS.md) · [COLLABORATION.md](COLLABORATION.md) |
| **14** | 2026-12-24 | `Accepted` | **Layer 3 积木全面封版收口（`ext-vfs`/`ext-refinery` 解耦、零跨积木 SQL/FK、`cmd/fdbased` 362 LOC 声明式薄壳与三层 Fit-Out 叠合）**：① 完成 `#7` `ext-vfs` 与可选 `ext-refinery` 彻底解耦分家；② 完成 `#8` 清零全仓跨积木 SQL 与物理外键（`sql_ownership_lint_test` 零豁免），将 `cmd/fdbased` 瘦身为 362 LOC 声明式 CLI 薄壳（`internal/bootstrap` 组合根 + `internal/compose/*` 无 `pgx` 编排包 + 递归 `< 2,500 LOC` 棘轮 + 禁止逆向 `import internal/bootstrap` 边界守卫），前端同步落地 `ShellProvider` 细粒度切片 Hooks 与视图拆分；③ 完成 `#9` `Base ← Fit-Out Bundle ← Tenant Overlay` RFC 7396 三层叠合引擎（`internal/ext/overlay`）、`app_<slug>` 独立 PG Schema/Role 隔离及外部精装样板插件 `ext-fitout-acme` Gold 认证。 | 标志着三层自由度定界架构（#11）由底板封版正式进入全三层封版就绪态：内置积木与外部 FDE 行业精装包共享同一套零特权卡扣，核心二进制零分叉、零业务粘连，且每层均由自动化 `-race` 回归与静态棘轮永久焊死。 | [ARCHITECTURE.md](ARCHITECTURE.md) · [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) |
