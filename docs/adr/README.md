# Architecture Decision Records (ADR)

本目录存放 FDBase 重大架构与基础设施决策的完整设计记录。

- **全局索引**：所有已生效、待拍板与被取代的决策摘要统一维护在 [docs/DECISIONS.md](../DECISIONS.md)（Append-Only 总账）。
- **命名规则**：`ADR-XXXX-<short-kebab-slug>.md`（四位递增编号，与 `docs/DECISIONS.md` 对应条目相互链接）。
- **不可变原则**：已 `Accepted` 的 ADR 不直接抹去历史结论；如后续推翻或演进，新建后续 ADR 并将旧 ADR 顶部状态改为 `Superseded by ADR-YYYY`。

## ADR 目录索引

| 编号 | 状态 | 决策索引 | 文档 |
| :--- | :--- | :--- | :--- |
| **ADR-0001** | `Accepted` | `DECISIONS.md` #8 | [ADR-0001: 中立 `BlobStore` 抽象与默认 RustFS](ADR-0001-blobstore-and-rustfs-default.md) |
| **ADR-0002** | `Accepted` | `DECISIONS.md` #11 | [ADR-0002: 三层自由度定界架构与自底向上 TDD 封版路线](ADR-0002-three-tier-freedom-and-tdd-sealing.md) |
| **ADR-0003** | `Accepted` | `DECISIONS.md` #15 | [ADR-0003: Layer 4 行业中立精装房工程体系标准](ADR-0003-layer4-turnkey-fitout-standard.md) |
| **ADR-0004** | `Accepted` | `DECISIONS.md` #19 | [ADR-0004: 开源企业数据本体与行动基座（Open Enterprise Ontology × Supabase）](ADR-0004-open-enterprise-ontology.md) |
| **ADR-0005** | `Accepted` | `DECISIONS.md` #21 | [ADR-0005: 可定制「四物种正交定界」、三档打包规范与多仓独立演进拓扑](ADR-0005-four-species-extensibility-and-repo-topology.md) |
| **ADR-0006** | `Accepted` | `DECISIONS.md` #27 | [ADR-0006: 战略冻结办公套件与外部通道模块抽离独立扩展仓架构评估](ADR-0006-workspace-suite-extraction-assessment.md) |
| **ADR-0007** | `Accepted` | `DECISIONS.md` #28 | [ADR-0007: 「入库即洗 × 双净源 Git 化底座 × 零黑话活手册」可生长企业知识库架构](ADR-0007-living-enterprise-kb.md) |
| **ADR-0008** | `Accepted` | `DECISIONS.md` #29 | [ADR-0008: 100% 纯外置官方项目管理插件（`ext-pm`）、外部 PM 生态矩阵与 L2 通用重型应用插件底座](ADR-0008-pure-plugin-project-management.md) |
| **ADR-0009** | `Accepted` | `DECISIONS.md` #30 | [ADR-0009: 多维表格升格为 Open Enterprise Ontology 官方旗舰可视化工作台插件（100x 架构重构）](ADR-0009-100x-tables-official-plugin.md) |
| **ADR-0010** | `Accepted` | `DECISIONS.md` #32 | [ADR-0010: Workflow v2 原生 Go DAG 内核、三层沙盒与 Dify / Activepieces / n8n 生态兼容架构](ADR-0010-workflow-v2-and-ecosystem-compat.md) |
| **ADR-0011** | `Accepted` | `DECISIONS.md` #33 | [ADR-0011: 100% 纯软件四层全插件化语音架构、`ext-local-asr` 与企业声纹策略治理](ADR-0011-pure-software-voice-plugins-and-enterprise-voiceprints.md) |
| **ADR-0012** | `Accepted` | `DECISIONS.md` #35 | [ADR-0012: 全端崩溃自动捕获反馈、常驻帮助支持与透明可控产品遥测（`ingest.fdbase.com`）](ADR-0012-feedback-crash-reporting-and-transparent-telemetry.md) |
| **ADR-0013** | `Accepted` | `DECISIONS.md` #36 | [ADR-0013: 双栖开源办公引擎仓（`open-office-kit`）、双向转换器与 70/20/10 合规分流架构](ADR-0013-open-office-kit-and-bidirectional-converter.md) |
| **ADR-0014** | `Accepted` | `DECISIONS.md` #37 | [ADR-0014: 个人/企业 AI-Native 双模式模块化数字化底座与 4 项架构裁决](ADR-0014-dual-mode-modular-ai-base.md) |
| **ADR-0015** | `Accepted` | `DECISIONS.md` #38 | [ADR-0015: 100% 纯外置「百倍优化（100x）」企业邮件归档与行动双插件架构及主仓行业中立 `L2-CAS-01` 数据面](ADR-0015-100x-mail-archive-and-action-plugins.md) |
| **ADR-0016** | `Accepted` | `DECISIONS.md` #39 | [ADR-0016: FDBase 百倍第一性原理性能优化立宪（对标 Palantir · 512 MB 单二进制 + PG17 + S3）](ADR-0016-first-principles-100x-performance.md) |

## 标准模板

```markdown
# ADR-XXXX: <简明决策标题>

- **状态**：`Proposed` | `Accepted` | `Superseded by ADR-YYYY` | `Deprecated`
- **日期**：YYYY-MM-DD
- **决策索引**：`docs/DECISIONS.md` #N
- **影响范围**：`server/` · `deploy/` · `web/` · `docs/`

## 1. 背景与要解决的问题
## 2. 决策结论
## 3. 备选方案与权衡
## 4. 架构边界与不变量（红线）
## 5. 分阶段落地与迁移路径
## 6. 风险、验收标准与回滚/推翻条件
```
