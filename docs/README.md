# FDBase 仓库文档总目录与治理规范

> **核心原则**：**稳定边界进文档，动态进度进 GitHub Issue，能让机器拦的绝不靠人记。**
> 人类开发者与 AI 编程助手开工时**按需查阅 1–2 份对应文档，严禁全量盲扫**。全仓文档死链、体积红线、`DECISIONS.md` 只追加完整性与公开仓脱敏由 `make check-docs` 自动守护。

---

## 一、全仓受 Git 管理文档五层全景图

| 层级 | 文档路径 | 职责定位（放什么） | 何时阅读 / 何时修改 |
| :--- | :--- | :--- | :--- |
| **L0 常驻总入口**<br>*（≤ 100 行 / ≤ 8 KB）* | [AGENTS.md](../AGENTS.md)<br>[CLAUDE.md](../CLAUDE.md) | 5 条基础设施硬红线、「要做什么 → 先读哪份」按需路由表、日常开发命令与提交前必跑门禁 | 每次新会话自动加载；仅在核心红线或文档路由变更时修改（重大变更先记 `DECISIONS.md`） |
| **L1 顶层宪法与决策总账**<br>*（全局方向唯一真源）* | **[docs/ARCHITECTURE.md](ARCHITECTURE.md)**<br>[docs/DECISIONS.md](DECISIONS.md)<br>[docs/adr/](adr/README.md) | **顶层系统架构总纲**（三层自由度定界模型、全系统组件归位表、反目标、自底向上 TDD 封版方法论）、**Append-Only 决策总账**及深度 ADR | 做架构评审、跨层重构、新增/拆分模块或遇到技术选型争议时必读；`DECISIONS.md` **只追加不改旧行** |
| **L2 领域专题架构宪法**<br>*（子系统深水区规范）* | [docs/EXTENSION_STANDARD.md](EXTENSION_STANDARD.md)<br>[docs/FITOUT_STANDARD.md](FITOUT_STANDARD.md)<br>[docs/PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)<br>[docs/FRONTEND_DESIGN_PRINCIPLES.md](FRONTEND_DESIGN_PRINCIPLES.md)<br>[docs/UPDATE_AND_RELEASE_ARCHITECTURE.md](UPDATE_AND_RELEASE_ARCHITECTURE.md) | 外部与官方扩展生态开发与准入标准（一物一插件、`icon.svg`+`README` 统一目录、商店人话文案）、Layer 4 精装房工程体系标准、插件开放协议与知识库减法细节、前端 HCI v2.0 与 Tone UI v1.3、双层 Ed25519 签名与五态升级架构 | 开发官方/第三方插件、模板或主题，或修改精装包、运行时协议、前端交互、更新发版链路时按需下钻阅读 |
| **L3 工程手册、契约与分册**<br>*（实操 SOP 与子目录说明）* | [docs/COLLABORATION.md](COLLABORATION.md)<br>[docs/DEV_AND_RELEASE.md](DEV_AND_RELEASE.md)<br>[docs/openapi.json](openapi.json)<br>[docs/contracts/mobile/](contracts/mobile/README.md) | 多 AI / GitHub Issue 协作规范与公开仓安全护栏、本地开发与发版 SOP、OpenAPI 3.1 机器接口真源、纯原生 iOS/Android 共享契约真源（Tone Tokens / Tone IR Golden / Diagnostics Redaction Golden） | 发起 Issue/PR 协作、执行版本发布、改动 HTTP API（改路由必跑 `make openapi`）或演进移动端共享契约时查阅 |
| **L3 子工程与组件分册** | [README.md](../README.md) · [README.zh-CN.md](../README.zh-CN.md)<br>[plugins/README.md](../plugins/README.md) · [fdbase/desktop](https://github.com/fdbase/desktop) · [fdbase/ios](https://github.com/fdbase/ios) · [fdbase/android](https://github.com/fdbase/android) · [fdbase/plugins](https://github.com/fdbase/plugins) · [fdbase/templates](https://github.com/fdbase/templates) · [fdbase/registry](https://github.com/fdbase/registry) · [fdbase/site](https://github.com/fdbase/site)<br>[brand/BRAND_GUIDELINES.md](../brand/BRAND_GUIDELINES.md)<br>[deploy/helm/fdbase/README.md](../deploy/helm/fdbase/README.md) · [deploy/oem/README.md](../deploy/oem/README.md)<br>[fdbase/site `releases-worker/README.md`](https://github.com/fdbase/site/blob/main/releases-worker/README.md) | 面向开源用户的项目总览、官方生态多仓（桌面端/iOS 与 Android 纯原生端/插件/模板主题/签名源/官网与边缘网关）、品牌白标规范、Helm / OEM / 边缘发布 Worker 部署说明 | 改动对应子目录或对外交付形态时随代码同步维护 |
| **L4 动态进度与任务状态机**<br>*（严禁手抄进 Markdown）* | **GitHub Milestones & Issues / PRs**<br>（运行 `make board` 实时查看） | 当前正在做什么、5 处架构归位施工单、RFC 讨论、阻塞项与真实测试验收证据 | 每次开工跑 `make board` 拉取实时状态；**严禁在任何 Markdown 文档中记录每日进度日记** |

---

## 二、按任务场景速查路由（要做什么 → 读哪份）

| 你现在要做什么 | 先读哪 1–2 份文档 | 关联机器门禁 |
| :--- | :--- | :--- |
| **1 分钟看懂 FDBase 整体架构、什么锁死/什么自由、积木怎么划界** | [docs/ARCHITECTURE.md](ARCHITECTURE.md) | `make check-arch` |
| **搞清插件（代码）vs 模板（表/流程/Skill）vs 主题 vs 无头的边界与多仓规划** | [docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md](adr/ADR-0005-four-species-extensibility-and-repo-topology.md)、[docs/ARCHITECTURE.md](ARCHITECTURE.md) §2.4 | `make check-docs` |
| **开发或演进可生长企业知识库（入库即洗、L0 词典、AI 园丁 S1–S5 安全铁闸、对外阅读门户）** | [docs/adr/ADR-0007-living-enterprise-kb.md](adr/ADR-0007-living-enterprise-kb.md)、[docs/FRONTEND_DESIGN_PRINCIPLES.md](FRONTEND_DESIGN_PRINCIPLES.md) | `make check-docs`、`make check` |
| **查某个方向之前为什么这么定、有没有现成规矩** | [docs/DECISIONS.md](DECISIONS.md) → 对应 [docs/adr/](adr/README.md) | `make check-docs` |
| **开发或上架一个 FDBase 插件、行业模板或主题** | [docs/EXTENSION_STANDARD.md](EXTENSION_STANDARD.md)、[docs/ARCHITECTURE.md](ARCHITECTURE.md) §2–§3（深水区查 [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)） | `make conformance`、`make check-docs` |
| **构建、验签、安装、升级或回滚 Layer 4 行业精装包（`.fdbpkg`）** | [docs/FITOUT_STANDARD.md](FITOUT_STANDARD.md)、[docs/adr/ADR-0003-layer4-turnkey-fitout-standard.md](adr/ADR-0003-layer4-turnkey-fitout-standard.md)、[docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md](adr/ADR-0005-four-species-extensibility-and-repo-topology.md) | `make conformance`、`make check-docs` |
| **改 Web / Desktop / 官网界面、文案或后端对外报错** | [docs/FRONTEND_DESIGN_PRINCIPLES.md](FRONTEND_DESIGN_PRINCIPLES.md) | `make check-web` |
| **改 Dockerfile / Compose / systemd / Helm / OEM 部署配置** | [AGENTS.md](../AGENTS.md) §3.3、[docs/DEV_AND_RELEASE.md](DEV_AND_RELEASE.md) | `make verify-deploy` |
| **改安全升级、离线 `.fdbpkg` 或签名发布流水线** | [docs/UPDATE_AND_RELEASE_ARCHITECTURE.md](UPDATE_AND_RELEASE_ARCHITECTURE.md)、[docs/DEV_AND_RELEASE.md](DEV_AND_RELEASE.md) §5 | `make verify-deploy` |
| **领任务、开 Issue 或多 AI 并行协作** | [docs/COLLABORATION.md](COLLABORATION.md) | `make board` |

---

## 三、文档防腐化硬规则（由 `make check-docs` 强制执行）

1. **禁止进度污染静态文档**：Markdown 文档只记录稳定的架构边界、协议契约、目录归属与操作 SOP；阶段排期、任务认领与完成百分比一律放在 GitHub Milestones / Issues。
2. **决策总账只追加不篡改**：[docs/DECISIONS.md](DECISIONS.md) 编号必须严格连续递增（`#1, #2, ..., #N`），历史条目禁止删改；推翻旧结论必须新增条目并标注 `取代 #K`。
3. **入口常驻文件严控体积**：根级 [AGENTS.md](../AGENTS.md) 严格控制在 `≤ 100 行` 且 `≤ 8 KB`，新增细节一律下沉至 `docs/` 专题文档并在路由表挂接。
4. **全仓零死链与零隐私泄漏**：所有受 Git 跟踪的 `.md` 相对路径链接必须真实存在（含 `.github/CODEOWNERS` 中的受保护路径）；严禁出现开发者本机绝对路径（如 `/Users/...`、`/home/...`）或任何疑似明文密钥。
