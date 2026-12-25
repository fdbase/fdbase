# ADR-0014: 100% 纯外置「百倍优化（100x）」企业邮件归档与行动双插件架构及主仓行业中立 `L2-CAS-01` 数据面

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #37
- **演进关系**：严格承接 [DECISIONS.md](../DECISIONS.md) `#1`（不可变微核 + 无特权插件）、`#2`（标准 PG17 优先，`pgvector` 可选解耦）、`#3`（`CGO_ENABLED=0` + 双 UID `10001/10002`）、`#5`（HCI v2.0 渐进披露）、`#8`（[ADR-0001](ADR-0001-blobstore-and-rustfs-default.md) 中立 `BlobStore` / 默认 RustFS）、`#19`（[ADR-0004](ADR-0004-open-enterprise-ontology.md) Open Enterprise Ontology）、`#20`（公开 `#频道` 物理零泄密）、`#21`（[ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 四物种正交定界）、`#24`（一物一插件）、`#25`（分层开源与商业边界）、`#26`（L2 通用预览与流式数据面）、`#28`（[ADR-0007](ADR-0007-living-enterprise-kb.md) Living KB 入库即洗与 S1–S5 安全铁闸）、`#29`（[ADR-0008](ADR-0008-pure-plugin-project-management.md) 纯外置插件 `app_<slug>` 与 `L2-01`–`L2-10`）、`#30`（[ADR-0009](ADR-0009-100x-tables-official-plugin.md) Tables 100x）、`#32`（[ADR-0010](ADR-0010-workflow-v2-and-ecosystem-compat.md) Workflow v2 Go DAG）、`#33`（[ADR-0011](ADR-0011-pure-software-voice-plugins-and-enterprise-voiceprints.md) 语音活记忆与预分词中文检索）、`#34`（iOS/Android 纯原生独立仓）与 `#36`（[ADR-0013](ADR-0013-open-office-kit-and-bidirectional-converter.md) 100% 宽松许可白名单与 4 步 Clean-Room SOP）
- **影响范围**：`docs/` · `server/internal/platform/drivers/blobstore.go` · `server/internal/api/extensions/` · `server/internal/bootstrap/` · `github.com/fdbase/plugins`（`ext-mail-archive`、`channel-email`） · `github.com/fdbase/templates`

---

## 1. 背景与要解决的问题

FDBase 已完成三根企业数据支柱的架构封版：文档与制度活手册（[ADR-0007](ADR-0007-living-enterprise-kb.md) / [ADR-0013](ADR-0013-open-office-kit-and-bidirectional-converter.md)）、结构化台账与本体（[ADR-0004](ADR-0004-open-enterprise-ontology.md) / [ADR-0009](ADR-0009-100x-tables-official-plugin.md)）及企业会议语音活记忆（[ADR-0011](ADR-0011-pure-software-voice-plugins-and-enterprise-voiceprints.md)）。然而在外贸、B2B 制造、供应链与专业服务企业中，**70% 以上具有法律效力的外部商业承诺**（询盘 RFQ、正式报价、PI/PO、交期与账期约定、船期变更、客诉索赔、电汇水单）沉淀在往来邮件中。

逐行审计现网 `fdbase/plugins/channel-email` v0.9.0 与主仓 L2 数据面后，暴露出五类结构性瓶颈：

1. **现网 `channel-email` 定位为单箱审批通知通道，存在 8 处企业级归档硬天花板**：仅支持单邮箱静态配置；硬编码 `SELECT INBOX` + `UID SEARCH UNSEEN` 永久漏采 `Sent` 与已读邮件；每 30s 重建 TCP/TLS 触发企业邮封禁；进程内 4,096 条 map 重启即失；整封 `[]byte` + Base64 过 JSON-RPC 导致 4–5x 内存放大并撞穿 16 MiB 帧上限；不保留 `.eml` 原件；忽略 `quoted-printable` 与 `GBK`/`GB18030`/`Big5`/`Shift-JIS` 乱码；外发契约缺失 `references[]`/`cc[]`/流式附件与终态审批哈希复核。
2. **传统归档与早期 AI 邮件工具的双重死路**：传统外贸 CRM 按员工邮箱重复存盘（5 人抄送存 5 份）、历史冷启动阻塞新信数小时且数据锁死；早期 AI 工具全量邮件含 10 层历史引用盲喂 LLM，80%–95% Token 烧在噪音与重复引用上，且极易被外部钓鱼邮件或附件白字触发间接 Prompt Injection。
3. **企业邮件最高敏权限与真实邮件工程陷阱**：同一封多抄送邮件需实现「单存多权」与 BCC 五重防泄露，且必须破解「先收 Inbox 后收 Sent 丢 BCC」「先收 Sent 后收 Inbox 存残缺无 DKIM 原件」「跨 Space 抄送切裂线程」「`qq.com`/`gmail.com` 公域误合并为同一客户」「动态月度分区锁死 `default` 分区」与「CAS GC TOCTOU 误删」等工程深坑。
4. **主仓 L2 对象数据面实测缺口**：`server/internal/ext/supervisor/env.go` 正确禁止向插件进程注入 S3 密钥；但 `server/internal/ext/wire/host_rpc.go` 现有 `host.file.presign_upload` 在默认 L0 内网 RustFS 或 `local` 盘模式（无公网 `FDBASE_S3_PUBLIC_ENDPOINT`）下直接报 `ErrPresignUnavailable`、写非去重 `staging-*` 键、缺 `HEAD` 去重短路且强绑 Workflow `RunToken`，导致所有重数据外置插件无法流式直写 CAS。
5. **主仓宪法与反目标红线**：必须死守主仓 **0 行邮件业务代码、0 张 `public` 业务表、Web 主包 `0 B` 增量**、零 Redis/Kafka/ES、100% 宽松开源许可白名单与「坚决不做 Webmail」的产品边界。

---

## 2. 决策结论

正式确立 FDBase 第四根非结构化数据支柱的「百倍优化（100x）」架构，并固化 Maintainer 拍板的四项核心决策（**1A / 2A / 3A / 4A**）：

> **以「100% 纯外置双插件（`ext-mail-archive` 只读记忆主干 + `channel-email` 唯一受控外发出口）× 主仓唯一行业中立原语 `L2-CAS-01` × PG17 `app_ext_mail_archive` 与 S3 CAS 零中间件底座 × 三段式『入库即洗』零浪费管线 × 单存多权零信任安全」落地企业级邮件归档与行动闭环。**

### 2.1 四项正式拍板结论（1A / 2A / 3A / 4A）

| 编号 | 决策主题 | 正式拍板结论 | 核心工程约束 |
| :-: | :--- | :--- | :--- |
| **1A** | 主仓 L2 CAS 数据面 | **在 Phase 0 于主仓合入行业中立原语 `L2-CAS-01`（Plugin Scoped CAS Data Plane）** | `HEAD/PUT/GET/DELETE /api/v1/ext/cas/{org_id}/{sha256}`，零邮件硬编码，强绑插件 Token `org_id` + `slug` 前缀隔离（`blobs/<org_id>/ext/<slug>/<sha[0:2]>/<sha>`），流式校验 `sha256`（篡改 `400`）、单对象硬限 128 MiB（超限 `413`）、零 S3 密钥暴露，同源兼容 RustFS/S3/OSS/R2/`local`，同时惠及 `ext-mail-archive`/`ext-doc`/`ext-local-asr` 等全生态重数据插件。 |
| **2A** | 开源版默认 `.eml` 存证策略 | **策略自适应默认（标准 CAS + 含 DKIM/命中合规规则自动升级全量 `.eml.zst`）** | 默认 44 GB/百万封（相对传统 CRM 压降 84.7%），对带 `DKIM-Signature` 或命中客户/合规规则邮件自动保留完整原始 `.eml.zst`；租户设置提供一键切换全量 WORM 模式（76.7 GB/百万封）。 |
| **3A** | Stage 2 AI 语义提纯默认级别 | **分层按需默认（VIP/询盘・报价・客诉词/商业附件 5 分钟防抖实时提纯，其余 75%–85% 走 Lazy On-Query）** | 100 人外贸企业日均 1 万封邮件 Token 消耗从 2,400 万降至 `< 100 万`（实测压降 88%–95.8%），且高价值客户询盘秒级触发 Workflow v2。 |
| **4A** | 历史遗留 `.pst` / `.ost` 离线导入 | **纯进程外黑盒隔离转换（核心二进制 100% 宽松许可零 GPL 链接）** | `ext-mail-archive` 2 档 `.fdbpkg`（`≤ 50 MiB`）永久保持 `CGO_ENABLED=0` 与 L1 宽松许可白名单，原生直导 `.eml`/`.mbox`；遗留 `.pst` 仅通过进程外一次性独立转换工具或可选 3 档临时容器转为 `.eml`/`.mbox` 后导入，严禁链接 `libpst`/`readpst`（GPLv2）。 |

### 2.2 「百倍优化（100x）」量化目标基线

基准模型：100 人外贸/B2B 企业、100 万邮箱副本（42 万去重逻辑邮件，日均 1 万封）、4C8G 单机 + 标准 PG17 + RustFS：

| 优化维度 | 现状基线 | 100x 目标 | 核心杠杆 |
| :--- | :--- | :--- | :--- |
| **单实例纳管邮箱数** | 1 邮箱 / 进程 | **100–500 邮箱 / 单 Go 实例**（RSS `< 128 MiB`） | 域级并发信号量 + Sticky 连接池 |
| **单并发峰值内存** | 60–250 MiB / 封（>16 MiB 失败） | **≤ 4 MiB / Worker**（支持 128 MiB 单封） | 单趟 `io.TeeReader` + >512 KiB 临时溢写 → `L2-CAS-01` |
| **批量入库吞吐** | ~1–3 封/秒 | **150–300 封/秒**（MBOX 离线 300–500 封/秒） | 并发管道 + PG17 Batch/COPY + CAS `HEAD` 短路 |
| **新邮箱上线 TTFV** | 数小时–数天 | **≤ 30 秒**（最近 30 天热轨秒级上线） | PG17 `SKIP LOCKED` 热冷双轨（P100/P80/P20 链式单切片） |
| **百万封磁盘占用** | 288 GB（传统 CRM）/ 180 GB（原始 `.eml`） | **44.0 GB（标准 CAS）/ 76.7 GB（全量 WORM）** | 跨人单存 + 全局附件 SHA-256 去重 + zstd |
| **百万封带 ACL 检索** | 3–15s 或部署 4–8 GB ES | **P99 ≤ 80 ms**（实体侧栏 `< 10 ms`，零 ES） | 动态月分区裁剪 + ACL 联合索引 + Go CJK `TSVECTOR` |
| **日均 AI Token 消耗** | 24,000,000 Tok/天 | **~994,000 Tok/天**（压降 **88%–95.8%**） | Stage 0 去噪 + Stage 1 增量净正文 + Stage 2 分层按需 |
| **主仓代码与前端增量** | 若内置增数万行与重库 | **0 行邮件业务代码 / 0 `public` 表 / 主包 `0 B` 增量** | 纯外置双插件 + Sandboxed iframe + 移动端零 WebView |

### 2.3 双插件正交拓扑与 L2-CAS-01 架构

```mermaid
flowchart TB
    subgraph EXT_SRC["外部邮件数据源 (覆盖 99% 企业邮箱)"]
        S_IMAP["国内/自建邮局 IMAP4rev1/v2\n(腾讯/阿里/网易/263/Coremail)"]
        S_M365["Microsoft 365\n(Graph Delta + Subscription)"]
        S_GMAIL["Google Workspace\n(Gmail History + Pub/Sub)"]
        S_JRN["被动归档 SMTP Journaling\n(归档抄送箱 / 内网 SMTP Sink)"]
        S_OFF["离线导入 (.eml / .mbox / 进程外转 .pst)"]
    end

    subgraph HOST["FDBase 主仓控制面: fdbase/fdbase (UID 10001 · 0 行邮件业务代码 · 0 张 public 表)"]
        L1["L1 不可变微核\nAuth/Principal · Vault · core/approvals · audit_logs · LLM Gateway"]
        L2["L2 通用协议底座\nSupervisor(L2-01) · app_schema(L2-02) · api_proxy(L2-03) · wire_provider(L2-04)\nCallbacks(L2-05) · 公开频道降权(L2-06) · Webhooks(L2-09) · L2-CAS-01"]
        L3["L3 业务编排\nmodules/ontology · Workflow v2 DAG · Living KB · mod-tables"]
        BLOB["中立 BlobStore\n(默认 RustFS / S3 / OSS / R2 / local)"]
    end

    subgraph P_ARCH["外置只读记忆插件: ext-mail-archive (UID 10002 · 纯 Apache-2.0 · 零发信权)"]
        DRV["MailSourceDriver 采集池\n(热冷双轨 P100/P80/P20 + 域级限流)"]
        PIPE["流式 MIME 引擎 + 入库即洗三段管线\n(Stage 0 规则初筛 -> Stage 1 JWZ/净正文 -> Stage 2 分层 AI)"]
        SEC["Go 零信任防线\n单存多权 ACL · BCC 五重剥离 · 全量防注入扫描 · bluemonday"]
        DB["PG17 独占 Schema: app_ext_mail_archive\n(role_app_ext_mail_archive · 18 张表 · 动态月分区 · SKIP LOCKED)"]
        UI["go:embed 轻量工作台 (<= 35 KB gz)"]
    end

    subgraph P_ECO["生态协同外置插件 (UID 10002 · 纯 Apache-2.0)"]
        P_CHAN["channel-email (唯一受控外发出口)\n验 approved_payload_hash -> TLS SMTP/Graph 发信"]
        P_CAP["ext-ambient-capture\nPO/PI/报价单预检草稿"]
        P_HAND["ext-atomic-handover\n离职客户交接手册与 ACL 移交"]
        P_PREV["ext-office-preview\n禁用宏安全附件预览"]
    end

    EXT_SRC --> DRV
    DRV --> PIPE
    PIPE --> SEC
    SEC --> DB
    PIPE <-->|"L2-CAS-01 HEAD/PUT/GET/DELETE"| L2
    L2 <--> BLOB
    P_ARCH <-->|"ext/wire v2"| L2
    L2 <--> L1
    L2 <--> L3
    L3 <--> P_CHAN
    L3 <--> P_CAP
    L3 <--> P_HAND
    L2 <--> P_PREV
```

- **读写物理分离（CQRS，对齐 `#24`）**：
  - `fdbase/plugins/ext-mail-archive`（`slug: "ext-mail-archive"`，独占 Schema `app_ext_mail_archive` 与角色 `role_app_ext_mail_archive`，100% 匹配主仓 `manifest/validator.go` 校验）：只读采集、归档、清洗、本体 `wire_provider` 与时间轴工作台，**物理零 SMTP 发信能力**；
  - `fdbase/plugins/channel-email`：就地实施 5 项最小增量升级（`channel_email.send_reply` 支持 `in_reply_to`/`references[]`/`cc[]`/流式附件 URI；强验 L1 审批终态 `approved_payload_hash` 与收件人白名单；注入 `X-FDBase-Outbound-ID` + 出站防循环熔断 `>5 封/10m` + `References` 环检测；发射 `ext.channel-email.message.sent`；启用 `ext-mail-archive` 后关闭粗糙 `UNSEEN` 轮询改为消费 `ext.ext-mail-archive.approval_command.detected`）。

### 2.4 核心采集、存储与多副本安全合并设计

1. **五大流式采集驱动**：IMAP4rev1/rev2（`emersion/go-imap/v2` MIT，`QRESYNC`/`CONDSTORE`/`UIDVALIDITY+UID` 三层协商 + `UIDVALIDITY` 零正文自愈 + `SPECIAL-USE`/UTF-7 多语言文件夹探测 + 网易 `ID`/腾讯双连接限制/阿里 `500-UID` 分段/263 `BODY.PEEK[]` 不改未读）、M365 Graph Delta + `/$value` 原件直拉 + Subscription Webhook（`L2-09`）、Gmail History + Pub/Sub、SMTP Journaling（解包 `X-MS-Journal-Report` 保留真实 BCC 入隔离表，根治员工发完即删）、离线 `.eml`/`.mbox`（纯 Go `emersion/go-mbox`）及进程外隔离 `.pst`。
2. **反伪造碰撞 & 补全 BCC & 升级 WORM 原件的多副本合并协议**：
   - `canonical_dedup_key = sha256(norm_rfc_msg_id || '|' || norm_from_address)`，碰撞时校验 `stable_content_fp`（剔除易变传输头与网关页脚后的净文本 + 排序附件 SHA-256），不匹配即判定为伪造 `Message-ID` 蹭权碰撞，独立入库并置 `auth_warning`（绝不合并 ACL）；
   - 合法命中同封副本时跳过重复附件上传，但必执行轻量合并：① 新副本来自 `sent`/`journal` 时补提 `Bcc` 写入 `mail_message_bcc_secrets` 与 `mail_acl_principals`（解「先 Inbox 后 Sent」丢 BCC）；② 既有原件为 `sent_only` 而新副本含完整 `DKIM-Signature`/`Received` 时原子升级主存证引用为 `full_dkim`（解「先 Sent 后 Inbox」存残缺原件）。
3. **PG17 `app_ext_mail_archive` 18 表与动态分区**：
   - 18 张表（`mail_accounts`、`mail_folders`、`mail_threads`、`mail_message_dedup`、`mail_messages`、`mail_message_refs`、`mail_attachments`、`mail_acl_principals`、`mail_message_bcc_secrets`、`mail_delegated_grants`、`mail_exclusion_rules`、`mail_commitments`、`mail_entity_links`、`mail_domain_directory`、`mail_blob_ledger`、`mail_evidence_receipts`、`mail_legal_holds`、`mail_sync_jobs`），0 跨 Schema FK；
   - `mail_threads` 唯一键为 `(org_id, root_message_id_hash)`，`origin_space_id` 仅作来源溯源绝不切裂跨 Space 抄送对话；
   - 内置 `PartitionManager` 在写前经事务咨询锁按 `sent_at` 月份自动 `CREATE TABLE IF NOT EXISTS`，严禁业务数据误落 `mail_messages_default`；
   - `mail_sync_jobs` 对同 `folder_id` 的 `cold_backfill` 采用**链式单切片续排**（每完成 500-UID 再入队下一片）；
   - `mail_blob_ledger` 采用 **24h 冷静期 + `gc_state ('active'|'deleting')` + `FOR UPDATE SKIP LOCKED`** 防 CAS GC TOCTOU 误删竞态（新写撞见 `deleting` 强制跳过 `HEAD` 重传 `PUT` 并恢复 `active`）；
   - 主检索路径 100% 依赖 PG17 内置 `pg_catalog` + Go 侧 CJK 2-gram 预分词 `TSVECTOR`（`< 512 KiB`）与结构化语义字段混合检索；可选 `ext-rag-pgvector` 严守 `DECISIONS #2` 仅经标准 `resource.upserted`/`resource.deleted` 异步事件投递，零跨表直写 `document_chunks`。

### 2.5 「入库即洗」三段管线、Ontology `mail` 本体与生态闭环

1. **三段式管线**：Stage 0 商业单据白名单前置（防误杀银行水单/船司运单/外贸平台询盘）+ 规则滤退信/OOO/EDM/noreply（-68%，0 LLM）→ Stage 1 JWZ + M365 `Thread-Index` + 护栏主题归一化（`>=6` 字 + 30 天窗 + 外部参与者交集防串线）+ 剥历史引用/签名聚类/隐藏 CSS 留增量净正文（单封 -82.5%，0 LLM）→ Stage 2 分层按需轻量提纯（`host.llm.invoke` + `tools=[]` + 128-bit Nonce 定界 + 长线程 O(1) 滚雪球摘要 + Go 行锚点与金额/日期零篡改硬校验）。
2. **Open Enterprise Ontology `mail` 命名空间**：4 个 `backing.kind: wire_provider` 对象（`email_thread`/`email_message`/`email_attachment`/`mail_commitment`）+ 多态接口 `communication_record`，统一 URI `fdb://<space>/ext:ext-mail-archive/{thread|message|attachment|commitment}/<id>`；合规 `extsdk/policy` OSP 表达式严格使用 `&&`/`||` 与 `DerivePublicChannelPrincipal` 真实保留键 `principal.attrs.public_space_id` 及非公开分支 `authorized_reader_ids`（由插件 SQL 先审计后合入，彻底消除穿透/交接死锁且在公开 `#频道` 物理返回 0 条私有邮件）：
   ```text
   (principal.role == "channel_public" && object.visibility_scope == "space_shared" && object.shared_space_id == principal.attrs.public_space_id) || (principal.role != "channel_public" && principal.user_id in object.authorized_reader_ids)
   ```
3. **公私域名三层治理 + 四级归集**：内置 1,500+ `freemail_denylist` 物理禁走域级归集（根治 `qq.com`/`gmail.com` 误合客户），依序执行 P1 单号正则（0.98）→ P2 精确邮箱（0.95）→ P3 非公域 eTLD+1（0.85，公域跳过）→ P4 纯 Go 内存 Jaro-Winkler/Dice 签名档匹配（≥0.78，仅写 `suggested` 待确认，零 `pg_trgm` 依赖）。
4. **跨插件与双向闭环**：商业附件经 `ext-refinery` 粗提 + 防注入扫描直连 `ext-ambient-capture` `capture.ingest`（绝不自动确认）；手册/合同走 [ADR-0007](ADR-0007-living-enterprise-kb.md) Living KB 入库即洗；离职交接通过 `mail.export_handover_bundle` + `mail.grant_handover_access` 原生映射 `ext-atomic-handover` `PlaybookRequest`；询盘自动拟稿经 Workflow v2 DAG + L1 0-RAM `ApprovalActionCard`（支持行内微调并由 L1 固化终态 `approved_payload_hash`，新增外域二次确认）→ `channel_email.send_reply` 外发 → 幂等合拢。事件命名严格遵守 `ext.<slug>.*`（`ext.ext-mail-archive.*` / `ext.channel-email.*`，载荷 `<= 2,048 B`，`MaxEventDepth = 3`）。

### 2.6 零信任安全、宽松许可与四端极简 HCI

- **单存多权与 BCC 五重防线**：无权统一返回 `404 MAIL_NOT_FOUND` 反盲注；BCC 独立落 `mail_message_bcc_secrets`，`To/Cc` 返回 `null` 零 `bcc_count`，非发件人/审计员下载 `.eml` 经流式 `SafeEMLRedactor` 剥离密送头；主管穿透/离职交接强制 L1 审批 + 绑定客户域/实体 + 有效期 + Fail-Closed 先写 `audit_logs` 再读（失败 `503`）；Legal Hold 最高优先级硬返 `409 MAIL_UNDER_LEGAL_HOLD`。
- **防 Prompt Injection 与 HTML 安全渲染**：注入扫描全覆盖 `Subject`/`FromName`/文件名/净正文及 `ext-refinery` 附件粗提，命中即置 `quarantined`/`injection_quarantined` 阻断下游 AI/Workflow；HTML 经 `bluemonday` 净化 + 默认阻断外链追踪像素 + 内层正文 `srcdoc` 零脚本 iframe（`default-src 'none'; img-src data: blob:`）；内联 `cid:` 仅放行安全位图（`png`/`jpeg`/`webp`/`gif`，**严禁 `image/svg+xml`**）；压缩包硬限单件 `≤ 50 MiB`、压缩比 `≤ 20:1`、总解压 `≤ 100 MiB`、深度 `≤ 3` 层；附件预览复用 `scoped-ticket` + `ext-office-preview`。
- **100% 宽松许可白名单 & 商业边界（`#25` / `#36`）**：核心二进制仅允许 MIT/Apache-2.0/BSD-3（`emersion/*`、`x/text`、`bluemonday`、`klauspost/zstd`、`pgx/v5`），CI `go-licenses` + `pnpm licenses` 硬拦截并产 CycloneDX SBOM；开源版纯 Apache-2.0 覆盖单企业完整归档与外发闭环，跨法人 eDiscovery、WORM Compliance/DLP、万人级集群迁移网关与行业精装以闭源商业 `.fdbpkg` 黑盒挂载。
- **四端极简 HCI（不做 Webmail · 主包 0 B 增量）**：L0 强制业务词典（「客户邮件档案」「往来记录」「AI 回复草稿」「原始凭证」），严禁 IMAP/UIDVALIDITY/RFC5322 等黑话入 L0（全折入 L2），接入表单 ≤ 4 项；Web/Desktop 走同源 `SandboxedSlotIframe`（`≤ 35 KB gz` 独立内嵌前端，零 `allow-same-origin`）；iOS/Android 纯原生零 WebView，复用既有 14 种 L1 Tone IR 积木主打 3 秒移动审批外发。

---

## 3. 备选方案与权衡

| 决策维度 | 否决方案 | 采纳方案（本 ADR） | 核心权衡 |
| :--- | :--- | :--- | :--- |
| **主仓定位** | 在 `fdbase/fdbase` 主仓新增 `modules/mail` 与 Webmail 视图 | 100% 纯外置双插件（`ext-mail-archive` + `channel-email`）+ 唯一通用 `L2-CAS-01` | 守死主仓 0 业务代码、0 `public` 表与 Web 主包 `0 B` 增量红线，同时用 250 LOC 中立数据面反哺全生态插件 |
| **对象数据面** | 强推 `host.file.presign_upload` 或向插件注入 S3 密钥（1B） | 主仓新增 `L2-CAS-01` 受控流式代理（1A） | 既不向 UID `10002` 暴露 S3 密钥，又解决默认 L0 内网 RustFS/`local` 不可用与缺少 `HEAD` 去重短路的硬伤 |
| **检索与队列** | 引入 Redis + Kafka + Elasticsearch 集群 | 纯 PG17 动态月分区 + `SKIP LOCKED` 队列 + Go CJK `TSVECTOR` + 可选 `ext-rag-pgvector` | 守住单二进制 + 标准 PG17 + S3 极简第一性原理，单机 4C8G 即可承载百万封 P99 ≤ 80 ms |
| **遗留 `.pst`** | 静态链接 `libpst`（GPLv2）或首期从零重写 MS-PST（4B/4C） | 进程外黑盒隔离转换，核心仅认 `.eml`/`.mbox`（4A） | 100% 守住 `CGO_ENABLED=0` 与零 GPL 传染合规红线，同时不拖慢主线交付 |

---

## 4. 架构边界与不变量（红线）

1. **主仓极净与棘轮守恒不变量**：`fdbase/fdbase` 保持 0 行邮件业务代码、0 张 `public` 业务表、0 B Web 主包增量；`L2-CAS-01` 严格保持行业中立零邮件硬编码，`TestArchitectureBoundaryScan`、`TestBootstrapSlimmingRatchet`、`TestCoreMigrationsZeroL3Tables` 与 `TestBareKernel` 永久全绿。
2. **`L2-CAS-01` 物理隔离与完整性不变量**：仅接受已鉴权插件 Token（`h.Auth == nil` Fail-Closed 返 `503`），强制路由 `{org_id} == Principal.User.OrgID`（跨租户 `403`）与插件 `slug` 绑定（跨插件 `403`），存储键硬锁 `blobs/<org_id>/ext/<slug>/<sha[0:2]>/<sha>` 永不与 `mod-kb` 或其他插件重叠；`PUT` 必须验证真实流式 `sha256` 一致（篡改 `400`）与大小上限（超限 `413`）后方可落盘 `BlobStore`。
3. **单存多权与零泄密不变量**：无权读取统一返回 `404`；BCC 物理隔离且非发件人/审计员零泄露；公开 `#频道` 经 `DerivePublicChannelPrincipal` 物理返回 0 条个人私信；任何跨人查阅必先写 `audit_logs` 失败即 `503`；Active Legal Hold 硬返 `409`。
4. **防注入与不可绕过 HITL 不变量**：外部邮件头/正文/附件文本全量前置注入扫描，命中即 `quarantined`；阶段 2 抽取强制 `tools=[]`；`channel_email.send_reply` 必须向 L1 核验终态 `approved_payload_hash`，物理禁止 AI 绕过审批自动外发、自动确认订单或直写 Living KB 正式版。
5. **100% 宽松许可与双 UID 不变量**：插件仓 CI 强制 `go-licenses` + `pnpm licenses` 白名单拦截与 CycloneDX SBOM，运行于 UID `10002` + `role_app_ext_mail_archive`（`REVOKE ALL ON SCHEMA public`），卸载仅 `NOLOGIN` 绝不 `DROP TABLE`。

---

## 5. 分阶段落地与迁移路径

- **Phase 0（立宪与 `L2-CAS-01` 定基）**：合入 `DECISIONS #37` 与本 ADR，主仓 TDD 落地 `L2-CAS-01`（`HEAD/PUT/GET/DELETE /api/v1/ext/cas/{org_id}/{sha256}`）并同步 `docs/openapi.json`。
- **Phase 1（核心存储、采集与零信任安全 MVP）**：并发交付 `channel-email` 5 项增量升级、`ext-mail-archive` 18 表迁移 + 动态分区 + 流式 MIME→CAS + IMAP/离线驱动 + `security/` 零信任套件 + `ui/` 极简内嵌工作台（`≤ 35 KB gz`）。
- **Phase 2（多云驱动、AI 提纯与双向闭环）**：补齐 M365 Graph / Gmail / SMTP Journaling、Stage 2 分层按需提纯、四级 Ontology 归集与 Workflow v2 / `ext-ambient-capture` / Living KB / `ext-atomic-handover` 联动。
- **Phase 3（四端打磨与行业样板发布）**：交付 iOS/Android 纯原生 L1 Tone IR 视图与 3 秒移动审批闭环，在 `fdbase/templates` 发布外贸/销售零代码模板并完成 `fdbase/registry` Ed25519 签名上架。

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：邮局限流由域级令牌桶 + 链式冷回填让路 + 指数退避兜底；CAS GC 竞态由 24h 冷静期 + `deleting` 状态机兜底；外部钓鱼与附件注入由全输入面扫描 + `tools=[]` + L1 终态 `approved_payload_hash` 四重锁死；跨 Space/跨副本乱序由全租户单存键 + BCC 补全与 `full_dkim` 升级协议兜底。
- **Phase 0 机验验收标准**：
  1. `make check-docs` 与 `make openapi` 零漂移全绿；
  2. `L2-CAS-01` 全套 `-race` 单测覆盖 `LocalCASBlobStore` 与模拟 S3/RustFS 后端的 `HEAD`/`PUT`/`GET`/`Range`/`DELETE`、跨租户 `403`、跨插件 `403`、SHA-256 篡改 `400`、超限 `413`、Scope 拒绝 `403` 与跨插件物理前缀隔离；
  3. 主仓 `make check`（全部 Go 单测、AST 边界、SQL 归属、Bootstrap 棘轮、BareKernel 与 Web 门禁）全绿。
- **回滚 / 推翻条件**：`ext-mail-archive` 与 `channel-email` 均为独立可卸载外置插件，停用仅撤销 `role_app_ext_mail_archive` 登录权并保留全部数据，对主仓与其他业务零波及；`L2-CAS-01` 为纯新增行业中立 L2 端点，向后 100% 兼容既有接口且不修改任何现有行为。
