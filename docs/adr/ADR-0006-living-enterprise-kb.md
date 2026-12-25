# ADR-0006: 确立「入库即洗 × 双净源 Git 化底座 × 零黑话活手册」可生长企业知识库架构

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #27
- **演进关系**：承接并细化 [DECISIONS.md](../DECISIONS.md) `#5`（HCI v2.0 渐进式披露）、`#20`（公开频道最小可见交集零泄密）、`#25`（分层开源许可与品牌标识边界）、`#26`（Office 插件生态矩阵与零硬编码通用文件预览/流式数据面）及 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md)（Office 协同反目标）
- **影响范围**：`docs/` · `server/internal/modules/kb/` · `server/internal/modules/tables/` · `server/internal/modules/workflows/` · `server/internal/api/` · `web/`

---

## 1. 背景与要解决的问题

传统企业知识库长期陷入“**治理越严越没人用，越自由越快变死库**”的死循环。结合现网代码逐行审计与一线业务场景对抗验证，推进 FDBase「可生长企业知识库（Living Enterprise KB）」前必须先在架构宪法层面解决四类根本问题：

1. **二进制原件无法 Git 化，直接堆文件或纯黑盒 RAG 都会让“持续生长”沦为伪命题**：
   - 绝大多数企业存量知识是排版混乱的 Word、PDF、PPT 与多表头/含合计行的 Excel 台账。二进制文件天然无法做行级 Diff 与局部增量更新；纯机器死脚本硬转会把页眉、断行、合并单元格噪声原样灌入库，纯向量切片黑盒又让人类完全不可读也不可治；反之若放任 LLM 盲洗直写，又会引入数字幻觉与静默脏数据。
2. **底层工程严谨性与普通员工日常心智存在剧烈断层**：
   - FDBase 现网已完成约 80% 底座（`kb_doc_governance` 双轨版本、`approvals.BatchDecide`、`WriteFileWithExpectedSHA256`、`EnforcePublicChannelPathACL`、`SweepReviewSLA`、`refinery.extract_markdown`、`tables` 导入导出及 `bulk_staging`/`ai_extract`/`diff_undo`、沉睡表 `kb_knowledge_gaps` / `share_links` v2），但表层仍存在空白文件预览态、密集治理徽章与 `README.md` / `chunks` / `Git` 等工程术语泄漏，极易劝退销售、HR、财务、运营等非技术员工。
3. **AI 后台自治与对外分享引入 5 类高危安全侧信道**：
   - 逐行审计 `acl.go`、`approvals/batch.go` 与 `router.go` 后实证暴露出五处致命隐患：无人类身份的后台 AI 园丁可能将受限文件洗白进公开首页击穿 `#20`；`BatchDecide` 未验跨 Space 归属且 AI 代提可能绕过自审禁令；知识缺口池直接记录私密问句或跨权探查会制造泄密与存在性盲注 Oracle；`PublicRouteDeclarer` 仅支持精确路径匹配且 URL 携带 Token 会泄露并诱发匿名 AI 问答刷费；外部附件间接 Prompt Injection 若结合自动直写将污染正式知识。
4. **产品边界与研发节奏防滑坡**：
   - 必须通过明确的 Kill List 与最小增量约束，守住“零新增中间件、零破 AST/SQL/包体棘轮、不自研协同文档/Office 引擎”的底线，避免项目陷入无休止的伪复杂度膨胀。

---

## 2. 决策结论

### 2.1 核心定位与全站唯一 L0 人话词典（SSOT）

**架构总定型**：**底层坚持企业级 Git 语义（双轨正式/草稿 + 提案审批 + S3 CAS 不可变凭证 + 乐观锁）× 表层面向普通用户零黑话心智**。

- **核心心智隐喻**：「**知识馆 = 前面活手册 & 在线表（双净源工作底座）+ 后面原件凭证柜**」。普通员工日常只需理解 3 个词：**分类首页/活手册（含在线表）、原件凭证、更新建议**。
- **全站唯一受控 L0 词典（SSOT，前后端与文档强制统一）**：遵循 [FRONTEND_DESIGN_PRINCIPLES.md](../FRONTEND_DESIGN_PRINCIPLES.md)（HCI v2.0），S0 全员日常区**严禁出现** `Git`、`Repo`、`Branch`、`Commit`、`PR`、`Merge`、`Diff`、`README.md`、`Slug`、`fdb://`、`Refinery`、`Chunks`、`RAG`、`CAS`、`SHA256`、`ACL`、`SLA`、`WOPI` 等工程黑话；全部高阶工程参数与诊断视图 100% 收敛至 L2 默认折叠区。

| 底层工程机制（Git 语义） | 全站唯一 L0 中文词 | L0 英文词 | 普通用户的实际体验 |
| :--- | :--- | :--- | :--- |
| Space / Repository | **知识馆** | Knowledge Space | 按部门或项目划分的知识空间（如“销售知识馆”“人事制度”） |
| Folder + 隐形 `README.md` | **分类首页** | Topic Home | 点开任何分类即见清晰总览与要点，隐藏 `README.md` 裸文件名 |
| Markdown Wiki Page | **手册页** | Handbook Page | 干净可编辑、可精确对比与持续生长的在线活文档 |
| Raw Files（PDF/XLSX/PPT/音视频） | **资料柜 / 原件** | Source Files | 拖入后自动存底留痕，同名覆盖自动叠代历史版本，仅供出处溯源 |
| `published_version_no` / `candidate_version_no` | **正式版 / 修改中** | Live / Draft | 正式版默认静默无灰框干扰；未审批草稿绝不误导全员与 AI |
| AI 或同事发起的 Proposal（PR） | **更新建议** | Update Suggestion | 先展示 1–3 条人话变化要点 + 原件出处 + 红绿对照，点一下采纳 |
| `kb:doc_publish` / `kb:proposal_apply` | **采用并发布 / 提交审核** | Apply & Publish | 普通备忘改完即生效；正式制度与核心报价走主管一键审批 |
| `WikiConflictMerge` 乐观锁冲突 | **同事刚更新了这一页** | Updated by a teammate | 默认推荐「另存为我的更新建议」，消除覆盖同事修改的焦虑 |
| 受控对外分享站 | **对外阅读门户** | Public Portal | 一键生成免登录或口令只读网页，仅含正式版与零 Token 全文检索 |

**5 项交互铁律**：
1. **内部空间不设「阅读态 vs 维护工作台」两态割裂**：进入即见安静清爽的正式版页面（健康正式版零灰色治理横条），有权限者右上角静置「编辑」入口；仅正式制度/核心报价走审批，普通备忘直接保存生效。
2. **「更新建议」先人话要点、再红绿对照**：禁止把大段代码式 `unified_diff` 直接糊给业务主管；园丁强制执行最小局部修改（Surgical Edit），采用鼠标大按钮显式确认，**严禁单按 `Enter` 键直接触发正式发布**。
3. **「趁热确认 + 周度体检」双节奏**：主动上传新政策或点击「存入知识馆」在 1 分钟内以轻角标提示 5 秒确认（消除业务滞后）；过期复审、高频缺口与连接器例行同步统一折叠进周度批量决策包。
4. **现网 5 处工程味就地收口**：消除 `SpacesFilePreview` 默认空态（改为直接渲染分类首页）、精简 `DocGovernanceHeader` 满屏徽章、将 `chunks` 收入 L2 `ToneL2Disclosure`、将「Git 知识库管理」改称为「外部同步来源」。
5. **入库清洗优先 + Office 插件兜底**：90% 常规文档与业务台账在入库时经 AI 辅助清洗为 Markdown 活手册与原生多维表（对外分发时随时一键导出 `.xlsx` / PDF）；仅对 10% 不可表化的异形财务报表或红头盖章排版件，提供默认只读预览并按 `DECISIONS #26` 挂载可选 `ext-office-preview` / `ext-office-wopi` 至 `space.previewTab` 槽位。

---

### 2.2 核心架构基石：「入库即洗（Wash-on-Ingest）」三段式人机协同清洗管线

Git 化治理与 AI 持续更新的第一性前提，是工作介质必须**文本化、结构化、可精准 Diff**。所有外部脏文件进入知识馆时，必须通过**「确定性粗提 → AI 语义精洗与分诊 → 人类 3 秒确认」**三段式闸口转化为双净源，原件自动沉底为只读凭证：

```mermaid
flowchart TD
    IN["外部脏文件<br/>(Word / PDF / PPT / Excel / CSV / 纪要 / 外部云文档)"] --> S1["第 1 段 · 确定性粗提 (0 幻觉保真)<br/>ext-refinery 抽取结构坐标 / tables 流式读取表头与样本"]
    S1 --> S2["第 2 段 · AI 语义精洗与智能分诊<br/>文档去噪重构 / 表格规则推断 / 异形表识别"]
    S2 -->|"常规文档 / 制度 / 方案 / PPT"| M1["精洗为白盒 Markdown 活手册<br/>(去页眉断行 / 重建标题 / 修补跨页表 / 挂页码出处)<br/>+ Go 确定性数字零篡改校对"]
    S2 -->|"规整台账 / 报价 / 清单 Excel"| T1["AI 仅读前 20 行样本输出清洗规则<br/>(去标题行 / 拍平双层表头 / 归一化日期金额 / 去合计行)<br/>-> Go 代码毫秒级确定性批量执行万行数据入多维表"]
    S2 -->|"异形复杂财务表 / 盖章扫描件"| A1["洗出结构化 Markdown 摘要卡<br/>(不强行塞入脏多维表)"]
    M1 --> S3["第 3 段 · 人类 3 秒确认卡<br/>(排版预览 / 数字校验摘要 / 前 5 行清洗前后对照)"]
    T1 --> S3
    A1 --> S3
    S3 --> LIVE1["净源 1: 白盒 Markdown 活手册<br/>(Git 双轨 / 行级 Diff / 更新建议 / 门户站)"]
    S3 --> LIVE2["净源 2: 强类型多维表<br/>(行级 Diff 与撤销 / 公式 / 权限 / 一键导出 .xlsx)"]
    IN -. "自动沉底" .-> RAW["只读原件凭证归档 (S3 CAS)<br/>合规留底与页码/Sheet 出处溯源，绝不参与日常编辑生长"]
```

**清洗管线 4 条防翻车硬约束**：
1. **Excel 清洗采用「AI 生成规则、Go 执行批量」**：面对万行级 Excel 报价表或台账，**严禁将全量数据行塞给 LLM**。仅将前 20 行样本与工作表结构喂给 AI，由 AI 产出确定性的结构化清洗规则（跳过说明行、定位并拍平双层表头、字段强类型映射、日期/金额/单位正则归一化、剔除合计行），再由 **Go 代码以 100% 确定性毫秒级执行全量数据转换**并经现网 `tables/bulk_staging.go` 预审批次入库（零算错、极低 Token 消耗）。
2. **文档精洗硬守“数字零篡改”校对**：AI 将 `refinery.extract_markdown` 粗提稿精洗为清爽 Markdown 时（去除水印/页眉/乱断行、重建 H1–H3 骨架、修补跨页表），Go 确定性校验器自动比对粗提原文与精洗稿中的**金额、百分比、日期、条款编号**是否出现无根据增删，并在 3 秒确认卡中显式标出校对摘要。
3. **异形表与重排版 PPT 优雅分流**：遇到满屏合并单元格、跨表宏公式的复杂财务报表或盖章扫描件，AI 自动判定为非标准二维台账，**绝不强行写入脏多维表**，而是分流生成核心指标 Markdown 摘要卡 + 原件留底（按需通过可选 `space.previewTab` 插件打开）；PPT 精洗为文字大纲与关键结论进入活手册，原始 `.pptx` 挂凭证供宣讲下载。
4. **单文件趁热 3 秒确认 + 批量迁移异步队列**：日常拖入单个文件在 5–10 秒内弹出轻量「清洗确认卡」一键入库；一次性迁移数十份历史文件时自动转入后台异步队列批洗，由负责人集中几分钟批量点选确认入库。

---

### 2.3 AI 可生长引擎（Knowledge Gardener）与解耦编排

聚焦最高 ROI 的 **2+1 触发器** 驱动知识馆持续演化：
- **触发 1**：新净源入库或外部连接器同步（复用 PG17 `fdbase_jobs` `DedupeKey` + `RunAt` 实现 5 分钟防抖合并，同时在界面提供「立即扫描影响」跳过防抖）；
- **触发 2**：用户在对话中显式点击「存入知识馆」；
- **触发 3**：复用现网 SLA 巡检事件（`kb.doc.review_due` / `kb.doc.review_overdue`）。

**L2 阳光通道解耦**：`server/internal/modules/kb` 严禁硬编码 LLM Prompt 或跨包依赖其他 L3 业务模块；AI 知识园丁通过 `ext.kb.gardener` 异步队列、`kb.create_proposal` Cordis Tool 与 `workflows/module.go` 事件订阅（`kb.doc.*`、`kb.gap.detected`、`vfs.entry.moved`）完成编排，并经 Go 确定性硬验真（URI 实存 + SHA-256 匹配 + ACL 支配校验 + 防注入扫描）后落盘 `kb_proposals`（含 `quarantined` 隔离态在内的 8 态机与局部唯一防重索引）。

---

### 2.4 5 大 P0 安全侧信道物理铁闸（S1–S5）

以下五项安全机制必须**100% 写入 Go 硬代码并配齐自动化单测棘轮，严禁依赖 LLM Prompt 软约束**：

| 编号 | 侧信道隐患（源码实证） | 物理阻断方案（Go 硬代码强制执行） |
| :--- | :--- | :--- |
| **S1** | **AI 园丁“上帝视角”击穿 `DECISIONS #20` 零泄密铁闸**：后台异步队列任务无人类身份，扫公开目录生成 `README.md` 时可能把目录内 `restricted` 受限文件洗白编译进公开首页。 | **编译期安全格（Security Lattice）**：目标路径公开时，喂给 LLM 前 Go 代码必须物理调用 `FilterTreeEntriesForPublicChannel` 剔除全部受限文件；受限目标强制校验 `AllowedSet(target) ⊆ AllowedSet(source)`；`CreateProposal` 与审批落盘双次校验 `CheckACLDominance`；事后收紧某文件 ACL 时，自动作废关联 `pending` 提案并在健康面板对引用它的更宽权限公开页标红「脱敏复核告警」。 |
| **S2** | **`BatchDecide` 跨 Space 越权 + 借 AI 绕过自审 + 缺省风险过松**：`core/approvals/batch.go` 原逻辑仅验 `OrgID` 未验 `SpaceID`，缺省风险默认 `RiskMedium`；AI 园丁代填 `RequestedBy` 可绕过 `ErrSelfApprovalForbidden`。 | ① `POST .../proposals/batch-decide` 调用 `BatchDecide` 前必先在 DB 核查全部 `approval_id` 归属当前 `space_id` 且操作者具 `PermAdmin`；② `kb_proposals` 强制落盘真实人类触发者 `origin_actor_id`，高危审批强制 `DecidedBy != OriginActorID`；③ `risk_level` **100% 由确定性 Go 代码计算且 Fail-Closed 缺省 `RiskHigh`**（`canonical` 文档与删除操作强制单审），严禁采信 LLM 置信度降级审批门槛。 |
| **S3** | **`kb_knowledge_gaps` 私密查询裸奔与存在性盲注 Oracle**：私聊/搜索框敏感零命中写入公共缺口池会泄露商业意图；若改为“存在受限命中就不记录”，反成探测机密文档是否存在的盲注预言机。 | ① 仅采集**公开频道 / 公开浏览上下文**的零命中查询；② 采集时**零跨权受限探测**（绝不因后台存在受限匹配而改变采集行为）；③ 记录去重 `unique_askers` 哈希集，**仅当 `unique_askers >= 3`（k-匿名门槛）** 时才向 `PermAdmin` 解锁展示原问句。 |
| **S4** | **`PublicRouteDeclarer` 401 死穴 + URL 令牌泄露 + 匿名刷费**：`router.go` 的 `PublicRoute` 仅支持精确路径等值匹配（通配路由必 401）；URL 携带 Token 会泄露至代理日志与 `Referer`；匿名 AI 问答易被脚本刷爆账单。 | ① 暴露 **4 个固定精确路径** `/api/v1/public/portal/{meta,tree,doc,unlock}`（零修改 `router.go`），令牌仅走 **`X-Portal-Token` Header 或短效 `HttpOnly` Cookie**；② 四重物理锁定：`published_only` ∧ `EnforcePublicChannelPathACL` ∧ 目标目录前缀锁定 ∧ 剥离越界/受限 `[[...]]` 与 `fdb://` 内链；③ **对外门户彻底砍掉匿名 AI 问答**，仅提供零 Token 的 PG17 全文检索。 |
| **S5** | **外部附件间接 Prompt Injection 投毒与无审核直写**：外部 PDF/邮件/云文档中夹带恶意指令诱导 AI 园丁篡改制度或外泄数据。 | ① **彻底砍掉任何自动直写正式版（`AUTO_APPLIED_META`）**，所有变更必须经人显式确认；② 外部文本送入园丁前执行确定性注入特征扫描，命中立即发射 `extsdk.EventKBSecurityInjectionFlagged` 并将提案置为 `quarantined` 隔离态。 |

---

### 2.5 战略取舍与「斩首清单（Kill List K1–K10）」

为守住极简架构与高 ROI 交付，以下 10 项伪复杂度经裁决正式砍掉、修正或推迟：

| 编号 | 裁剪 / 修正项 | 裁决 | 极简替代方案 |
| :--- | :--- | :---: | :--- |
| **K1** | 后台无人确认盲目将任意静态 Markdown 表格重构为复杂 Ontology `ObjectTypeDef` Schema | **修正边界** | 禁止无确认后台盲建脏 Ontology Schema；常规 Excel 升级为入库闸口「AI 生成清洗规则 + Go 批量执行 + 人类 3 秒确认」洗入强类型多维表 |
| **K2** | Wiki 合规条款修改自动派生 L5 安全审批阈值补丁 | **砍掉** | 安全阈值一律由管理员显式配置，严禁自然语言歧义改动安全红线 |
| **K3** | 反橡皮图章毫秒级耗时监控与连续告密剥夺批量通过权 | **砍掉** | 依靠 S2 硬护栏（高危强制单审、防自审，中低危允许快速批阅） |
| **K4** | 每次发布 SOP 自动派生影子 `fdbase eval run` 评测用例 | **砍掉** | 遵循 `DECISIONS #23` 教训，Eval 仅用于人工精选回归与发版验证 |
| **K5** | 4 档动态 TTL + 每次读文档写 DB 记访问量 + 离职汇报链转交 | **砍掉** | 零写放大：直接复用现网 `review_interval_days` + `SweepReviewSLA`（6h 巡检） |
| **K6** | `AUTO_APPLIED_META` 自动直写正式版 + 独立 `.abstract.md`/`.overview.md` 副车文件 | **砍掉并合并** | 三合一零冗余：`space_folders.summary` = L0 摘要、`README.md` = L1 分类首页、原件 = L2 凭证 |
| **K7** | Go 逐字 Verbatim 子串校验 + 前端任意 PDF 精确段落高亮抽屉 | **降维** | 后端做「URI 实存 + SHA-256 + ACL 支配」校验；前端跳转原件预览（PDF 跳页 / Excel 切 Sheet） |
| **K8** | 桌面端双向托管编辑软锁 + Web 文件名模糊相似度弹窗 | **推迟** | P0/P1 走 Web 同名覆盖叠代版本 + 可选 WOPI 插件；桌面端回传延后至后续阶段 |
| **K9** | 群聊被动识高手自动沉淀 + 语音时间戳 + SOP↔`SKILL.md` 联动 + `llms.txt` | **推迟** | P1 聚焦零误报的显式「存入知识馆」；其余待真实客户验证后再议 |
| **K10** | 对外公开阅读门户内置匿名访客 AI 问答框 | **砍掉** | 对外门户仅提供极速、零 Token 的 PG17 全文检索 |

同时重申 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 与 `DECISIONS #26` 的产品反目标：**绝不自研块级协同文档或浏览器 Office 编辑引擎**，亦不在内部知识空间拆分「阅读态 vs 维护工作台」两套割裂界面。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **A. 原件不做入库清洗，直接存盘并切片塞入向量库（纯黑盒 RAG）** | 接入零摩擦，几乎无前端交互改造成本 | 脏排版/合并表头导致检索幻觉频发；二进制原件无法行级 Diff 与局部更新，人工无法校正，“可生长”彻底落空。 |
| **B. 全量交给 LLM 重写文档与万行 Excel，并开启 `AUTO_APPLIED_META` 自动发布** | 表面全自动化、零人工点击 | 万行 Excel 塞给 LLM 成本极高且必然算错漏行；外部附件间接 Prompt Injection 可直接污染正式制度，违反企业零信任底线。 |
| **C. 在主仓内置富文本协同编辑器 / Office 渲染内核，并划分「阅读门户 vs 管理后台」双壳** | 形态接近传统 SaaS 办公套件 | 击穿 `≤ 130 KiB` 主包棘轮与 2C4G 轻量基线，破坏 `os.Root` 白盒 Markdown 与多维表双净源，且割裂员工阅读与随手修订动线。 |
| **D. 对外门户采用 `/portal/{token}/*` 通配路径并开放匿名 AI 问答** | 路由写法直观、演示显“智能” | 撞碎 `PublicRouteDeclarer` 精确匹配规则（401），URL Token 必泄至代理日志与 `Referer`，匿名 AI 问答会成为零成本刷费黑洞。 |

---

## 4. 架构边界与不变量（红线）

1. **双净源与原件只读归档不变量**：日常协作、Diff 审阅、AI 园丁更新与对外展示仅作用于白盒 Markdown 活手册与强类型多维表；上传原件永久沉底 S3 CAS 只读凭证柜，禁止在原件与手册之间制造双写同步地狱。
2. **SQL 归属与根路径防自循环不变量**：增量迁移 `server/internal/modules/kb/migrations/0003_kb_living_storefront_proposals.sql` 严格归属 `internal/modules/kb`（零跨积木物理外键，并同步登记至 `sql_ownership_lint_test.go`、`core_migrations_purity_test.go`、`bare_kernel_test.go`）；**严禁向 `space_folders` 插入 `rel_path=''` 根目录行**（防止现网 `parent_path` 生成列触发自循环，根目录门面直接复用 `spaces.name`/`description` + 根目录 `README.md`）；幂等扩展 `share_links` 约束 `chk_share_links_target_type` 追加 `'space'` 支持整馆分享。
3. **L2 阳光通道解耦不变量**：`internal/modules/kb` 严禁直接调用 LLM 或反向依赖其他 L3 业务模块，AI 编排全部经由 `ext.kb.gardener` 异步队列、`kb.create_proposal` Tool 与事件总线流转。
4. **S1–S5 物理安全铁闸不变量**：安全格过滤、跨 Space 与 `origin_actor_id` 防自审 + Fail-Closed、缺口 k-匿名防盲注、4 固定精确门户路径 + Header/Cookie Token + 零匿名 AI、禁自动直写 + 注入隔离 `quarantined` 必须全部在 Go 服务端硬执行，并由专项单测永久守护。
5. **全站唯一 L0 词典与零黑话不变量**：S0 全员日常界面强制使用 §2.1 词典，绝不暴露 Git/RAG/CAS 等工程术语；全部专业工程细节保留于 L2 默认折叠区。
6. **前端零膨胀与 130 KiB 棘轮不变量**：严守 `App.tsx` ≤ 750 LOC（识别 `#/p/{token}` 仅增 ≤ 8 行）、`SpacesView.tsx` ≤ 1100 LOC（抽离顶栏确保净增 ≤ 15 LOC）、主包 `index-*.js` gzip ≤ 130 KiB；5 个新视图（`FolderStorefrontView`、`KbProposalsDrawer`、`KbHealthPanel`、`PublicPortalView`、`SharePortalDialog`）全部走独立 `React.lazy()` chunk，复用现有 `SafeMarkdown`/`LazyToneDiffViewer`/`ToneInlineReview`，**零新增 npm 依赖**。
7. **开源与商业边界不变量（锚定 `DECISIONS #25`）**：单企业内部活知识库与对外只读门户永久免费开源，`PublicPortalView` 单测硬锁不可通过常规配置关闭的 **`Powered by FDBase`** 版权标识；去标白标、独立品牌域名门户、多租户商业托管与闭源深度行业精装 `.fdbpkg` 归商业授权。

---

## 5. 分阶段落地路线图（约 4 周 / 20–26 人日）

本架构零新增数据库或容器中间件，最大化复用现网 80% 底座并激活 `kb_knowledge_gaps` 与 `share_links` v2 两张沉睡表，分四阶段推进：

| 阶段 | 工期 | 核心交付内容 | 阶段验收里程碑 |
| :--- | :---: | :--- | :--- |
| **Phase 0**<br>立宪与词典 | **0.5 天** | 落地 [DECISIONS.md](../DECISIONS.md) `#27` 与本 ADR，锁定全站唯一 L0 词典 SSOT 与 S1–S5 物理红线。 | 前后端术语零冲突，`make check-docs` 全绿。 |
| **P0（第 1 周）**<br>零黑话活手册 + 分类首页 + 缺口激活 | **5–7 人日** | ① 落 `0003` 迁移（绝不插根路径行）并登记 3 处架构测试；<br>② 交付 `GET /folders/storefront` 与懒加载 `FolderStorefrontView.tsx`；<br>③ 精简 `DocGovernanceHeader`，就地收口 `chunks`/Git 工程黑话；<br>④ 交付 `GET /kb/health`、激活 `kb_knowledge_gaps`（落实 **S3 k-匿名阻断**）与 `KbHealthPanel.tsx`。 | 消除网盘空态与 S0 工程黑话；`SpacesView` 净增 ≤ 15 LOC、主包 ≤ 130 KiB gz；支持标准文档/表格展示与公开群零泄密演示。 |
| **P1（第 2–3 周）**<br>入库即洗管线 + 防越权园丁 + 5 秒审阅 | **10–13 人日** | ① **打通入库即洗三段式管线**：串联 `refinery.extract_markdown` → AI 语义精洗 + Go 数字零篡改校验 → 3 秒确认落地 Markdown 活手册（原件沉底凭证）；串联 `tables` `/import/preview` + `bulk_staging.go` + AI 前 20 行规则推断 → Go 确定性批量洗入多维表（异形表自动分流摘要卡）；<br>② 落 `kb/proposals.go` + `kb:proposal_apply` 审批钩子 + `kb.create_proposal` Tool；<br>③ 焊死 **S1 / S2 / S5** 全套安全单测棘轮；<br>④ 交付 2+1 触发器（5 分钟防抖 +「立即扫描影响」、显式「存入知识馆」、SLA 预检）与 `KbProposalsDrawer.tsx`（1–3 条人话要点 + 红绿对照 + 禁单按 `Enter` 直发）。 | 跑通「脏 Word/PDF/Excel 入库 → 3 秒洗入双净源 → 零越权园丁持续提建议 → 5 秒确认发布」完整闭环。 |
| **P2（第 4 周）**<br>零泄露对外门户 + 首批行业样板 | **5–6 人日** | ① 激活 `share_links` 与 `api/kb/portal_routes.go`（落实 **S4 4 个固定精确路径 + Header/Cookie Token**，零改 `router.go`）及 `TestPublicPortalZeroLeak` 渗透单测；<br>② 交付懒加载 `PublicPortalView.tsx`（锁死 `Powered by FDBase`）与 `SharePortalDialog.tsx`；<br>③ 在 `fdbase/templates` 首发外贸报价知识馆与研发 Wiki（Confluence 平替）2 套 1 档 `.fdbpkg` 模板。 | 对外只读门户与零 Token 全文检索上线；全套 `make check` 与 Web 单测全绿。 |

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：
  - *AI 文档精洗发生数字幻觉或条款错漏*：由 Go 确定性数字/日期/条号校对器强制比对并在 3 秒确认卡高亮差异，未获人工确认绝不落入正式版；
  - *超大 Excel 清洗引发 Token 爆炸或 OOM*：严格执行“仅喂前 20 行样本让 AI 生成规则、Go 流式批量执行并走 `bulk_staging`”机制，单文件设置行数与内存上限；
  - *管理员事后收紧文件 ACL 导致已发布公开首页残留敏感摘要*：由 S1 自动作废关联 `pending` 提案并在 `KbHealthPanel` 标红「脱敏复核告警」，引导 Owner 立即复查更新；
  - *新视图导致前端主包击穿 130 KiB gzip 红线*：全部 5 个新视图强制 `React.lazy()` 独立分包、复用现有基础组件并零新增 npm 依赖，由 `intelligence-fabric.test.ts` 在 CI 硬守。
- **验收标准**：
  1. **立宪阶段**：`make check-docs` 与 `python3 scripts/check-docs.py --base HEAD` 全绿（顺序编号连续、Strictly Append-Only、全仓零死链、零本地路径与密钥泄露）；
  2. **工程阶段**：`make check`（Go 单测 + AST/SQL 归属棘轮 + Web 单测与 130 KiB 包体门禁）全绿，且 S1–S5 专项安全回归（含 `TestPublicPortalZeroLeak`、跨 Space `BatchDecide` 拒绝、借 AI 自审拦截、缺口 k-匿名 `<3` 隐藏、注入 `quarantined` 隔离与 `Powered by FDBase` 强制渲染）全部通过。
- **回滚 / 推翻条件**：
  - 「入库即洗双净源」、L0 零黑话词典与 S1–S5 物理安全铁闸属于长期架构宪法，原则上不退让；
  - 如未来商业客户确需在对外门户开放受控 AI 问答，须以独立商业插件形态叠加租户 Token 预算熔断、访问鉴权与防滥用网关，不得回流破坏开源默认对外门户的零 Token 全文检索与最小攻击面基线。
