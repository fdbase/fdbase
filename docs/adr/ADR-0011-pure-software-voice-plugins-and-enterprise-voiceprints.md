# ADR-0011: 100% 纯软件四层全插件化语音架构、`ext-local-asr` 与企业声纹策略治理

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #33
- **演进关系**：承接 [ADR-0004](ADR-0004-open-enterprise-ontology.md)（`DECISIONS #19` 可选 `workspace` 套件与 `base`/`fde` 零污染）、[ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md)（`DECISIONS #21` 四物种正交定界与七仓拓扑）、`DECISIONS #26`（`scoped-ticket` 与 `/api/v1/ext/vfs-stream/{ticket}` 零拷贝数据面）、[ADR-0006](ADR-0006-workspace-suite-extraction-assessment.md)（`DECISIONS #27` L3 零跨模块依赖与 `external_owned` 演进路径）及 [ADR-0008](ADR-0008-pure-plugin-project-management.md)（`DECISIONS #29` 外部插件标准）
- **影响范围**：`docs/` · `server/internal/ext/contracts/` · `server/internal/modules/kb/` · `server/internal/modules/meetings/` · `server/internal/api/meetings/` · `server/internal/compose/` · `server/internal/platform/jobs/` · `github.com/fdbase/plugins`（`ext-local-asr`） · `github.com/fdbase/desktop`（`edge-audio`）

---

## 1. 背景与要解决的问题

企业级会议录音、离线高精度转写、跨会议说话人识别与活记忆沉淀，长期存在四类结构性痛点：

1. **硬件/固件重资产陷阱**：若自研硬件或维护闭源厂商固件，会背上射频认证、电池续航、OTA 漂移与封闭许可的沉重包袱，违背 FDBase 作为开源企业软件基座的第一性定位。
2. **异步转写可靠性与 L3 边界冲突**：原 `mod-meetings` 异步转写使用裸 `go func()` + 5 分钟硬超时，进程重启即丢任务；若后台 Worker 需动态签发 `scoped-ticket` 供外部 ASR 插件零拷贝拉取音频，直接 import `api/kb` 或 `modules/kb` 会击穿 [arch_boundary_test.go](../../server/internal/arch_boundary_test.go) 的 L3 隔离红线；同时 `.meetings/` 音频落入 `mod-kb` VFS 若误触 `RefineryTrigger` 会浪费文档解析算力。
3. **企业私有部署下的声纹治理刚需 vs. 一刀切禁令**：原 `mod-meetings` 以硬编码 `ErrVoiceprintForbidden` 禁止一切跨会声纹匹配，满足了最严苛公有云合规基线，却让私有部署企业无法使用多原型声纹库与 0.1s 零 GPU 认领重渲染能力。合规的本质不是一刀切禁用，而是租户级策略开关、租户硬隔离、显式录入/认领、一键物理注销与不可篡改审计日志。
4. **中文会议检索与高成熟度本地 ASR 引擎接入**：PG17 默认 `simple` 分词对中文连续文本 0 命中且原始逐字稿易触及 `tsvector` 1 MiB 上限；同时既有 `local-asr`（MLX `Qwen3-ASR-1.7B-8bit` + CoreML/ANE `senko` `CAM++` 192d，实测 RTF ~0.32、0.06s 零 GPU 重处理、零常驻显存）需要以标准 `fdbase.asr/v1` 契约接入并与 OpenAI Whisper API 平权互换。

---

## 2. 决策结论

正式确立 FDBase **100% 纯软件、四层全插件化企业语音与活记忆架构**，并锁定三项关键拍板结论（**1A / 2A / 3A**）：

### 2.1 四层全插件化架构（零硬件制造、零锁定、零污染微核）

| 插件层级 | 形态与落位 | 官方王牌/默认实现 | 开放平权替代与隔离边界 |
| :--- | :--- | :--- | :--- |
| **Layer 1：核心语音编排与记忆** | Tier B 可选 `workspace` 模块（`server/internal/modules/meetings`） | `mod-meetings`（转写任务队列、声纹策略治理、词库进化、预分词中文检索、级联阅后即焚、Cordis v2） | 按 `DECISIONS #19` 不安装时对 `base`/`fde` 零代码污染、`TestBareKernel` 全绿；卸载绝不 `DROP TABLE` |
| **Layer 2：语音 AI + 声纹 + 词库进化** | Tier C Sidecar / Tier D OCI（`fdbase/plugins`，`ext/wire` v2 + `scoped-ticket`） | **`ext-local-asr`**（形态 A：Mac 零常驻显存；形态 B：企业 Linux GPU OCI） | 遵循统一 `fdbase.asr/v1`（`asr.transcribe`/`asr.reprocess`/`asr.extract_voiceprint`/`asr.evolve_diff`），与既有 `OpenAICompatibleASRClient`（Whisper API）100% 平权互换 |
| **Layer 3：纯软件音源与外设适配** | 端侧原生底座 + Tier 1 纯 JSON 设备说明卡 + Tier C 外部桥接插件 | 桌面 `edge-audio` 真双轨（L=本人 / R=远端）+ USB 目录监听 + 移动纯原生收音（主包零 ORT）+ Tier 1 Omi 设备卡 + 通用 `ext-webhook-ingest` | **不造硬件、不写固件、不开硬件仓**；商业外设逆向桥接隔离于外部插件仓并标 `Experimental` |
| **Layer 4：企业业务闭环模板包** | Tier 1 零代码 `template`（`fdbase/templates`） | `meeting-ontology-pack`（Ontology 实体 + L1 HITL 审批 + L1 Tone IR 四端看板） | 100% 零代码可复制替换 |

### 2.2 三项核心拍板结论（1A / 2A / 3A）

1. **决策 1A（租户级声纹治理策略，保守默认 `disabled`）**：
   - 将一刀切的 `ErrVoiceprintForbidden` 演进为租户级三档策略 `voiceprint_policy: disabled | personal_only | org_opt_in`，持久化于 `org_voiceprint_policies`（新部署租户默认 **`disabled`**，100% 保持既有 `ErrVoiceprintForbidden` HTTP 403 `MEETINGS_VOICEPRINT_FORBIDDEN` 零破坏契约与强合规基线）。
   - 管理员可在设置中切换策略并强制写入不可篡改 `audit_logs`；`personal_only` 严格限定本人 `owner_user_id` 私有域；`org_opt_in` 按 `org_id` 严格隔离，仅支持显式录入（`enroll`）或会后一键认领（`claim`）入库，严禁未经确认静默对陌生人建档；提供一键物理硬删注销（主向量 + 全部最多 12 条跨环境原型）与完整 `audit_logs`。
2. **决策 2A（单源核心引擎抽象 + 薄插件壳）**：
   - 在独立核心包 `local-asr` 内抽离后端无关的 `ASRBackend` / `DiarizerBackend` 接口与严格无状态服务层（`local_asr.service`），100% 保持个人 CLI 零破坏；
   - `fdbase/plugins/ext-local-asr`（纯 Apache-2.0）作为极薄的 `ext/wire` v2 适配壳按版本依赖核心算法包，实现 Mac Tier C 零常驻显存（形态 A）与 Linux GPU Tier D OCI（形态 B）共享同一套 12 原型多环境声纹匹配、并查集防误拆、0.1s 零 GPU `reprocess` 与 `pypinyin`/词库进化飞轮。
3. **决策 3A（Step 2 纯软件优先范围）**：
   - 官方优先交付桌面真双轨 + USB 通用目录同步 + 手机纯原生收音 + Tier 1 Ed25519 纯 JSON 设备说明卡（Omi）+ 通用 `ext-webhook-ingest`（兼容第三方录音 App 与 Omi Webhook）；商业外设桥接插件（如 D3200 / 声云录音卡）按需在 `fdbase/plugins` 独立增量落地，不阻塞主线。

### 2.3 FDBase 控制面 Step 1 关键工程落地

1. **L2 极薄接口解耦与 `.meetings/` 过滤**：
   - 在 `server/internal/ext/contracts/` 新增 `VFSFilePathResolver`、`ScopedFileTicketIssuer` 与只读 `CalendarMeetingPriorProvider`，由 `server/internal/compose/meetingswire/` 装配并经 Cordis Scope 注入 `mod-meetings`；
   - 后台 `fdbase_jobs` Worker 每次执行或重启重试时实时重验 Space ACL 动态签发只读 `scoped-ticket`（默认 5m，支持 `30s..900s`），零 `.master.key` 暴露、零跨模块 import；
   - `mod-kb` 对 `.meetings/` 路径前缀显式跳过 `RefineryTrigger`。
2. **持久化任务队列与中文预分词检索**：
   - 新增 `QueueMeetingsTranscribe`（`meetings_transcribe`）接入 PG17 `fdbase_jobs`（`FOR UPDATE SKIP LOCKED` + 指数退避重试），彻底移除 `api/meetings` 中的裸 `go func()` 与 5 分钟硬超时；
   - `mod-meetings` 增量迁移 `0004_voice_plugins_and_voiceprints.sql` 建表 `org_voiceprint_policies`、`speaker_voiceprints`、`voiceprint_prototypes`、`asr_glossary_terms`、`asr_evolution_candidates`，并在 `meetings` 新增 `search_tokens TSVECTOR`（GIN 索引，Go 侧 CJK bigram + 英文预分词，严格截断 `< 512 KiB` 防 PG 1 MiB 上限报错）、`raw_segments_json`、`speaker_centroids_json`、`speaker_matches_json`；
   - 强化 `PurgeExpiredRaw` 级联清空 `raw_segments_json` / `speaker_centroids_json` / `speaker_matches_json` 并重算 `search_tokens` + 写审计日志；补齐 Cordis v2 `transcript_query` 与 `transcript_seek` 工具。

---

## 3. 备选方案与权衡

| 维度 | 否决方案 | 采纳方案（本 ADR） | 核心权衡 |
| :--- | :--- | :--- | :--- |
| 声纹默认策略 | 私有化实例默认开 `personal_only`（1B） | 全部新租户默认 `disabled`（1A） | 100% 零破坏既有 BIPA/GDPR/PIPL 契约测试，管理员一键显式开启并落审计 |
| `local-asr` 集成 | 拷贝算法代码至插件仓分叉演进（2B） | 核心包抽离无状态 API + 插件仓极薄 Wire 壳（2A） | 单源维护避免多原型声纹与词库算法两头漂移，个人 CLI 零破坏 |
| 音频数据面 | HTTP 路由直接把音频字节塞进 JSON-RPC / `go func()` | `fdbase_jobs` + L2 `ScopedFileTicketIssuer` 动态签票 + `/api/v1/ext/vfs-stream/{ticket}` | 零拷贝流式拉取、进程重启重试零丢任务且自动重验 Space ACL |
| 外设兼容 | 自研硬件固件或把厂商驱动写进主仓 | 纯软件桌面双轨/移动原生 + Tier 1 JSON 设备卡 + 外部插件仓桥接（3A） | 守住纯软件第一性原理、Go `CGO_ENABLED=0` 与移动端 `<= 18/25 MB` 红线 |

---

## 4. 架构边界与不变量（红线）

1. **Go `CGO_ENABLED=0` 与 L1 零膨胀**：`server/internal/core/` 永久锁死 5 原语（`approvals`/`auth`/`brand`/`gateway`/`ops`），绝不因语音/声纹能力向 L1 塞入业务表或模块依赖。
2. **L3 零跨模块 import / SQL / FK**：`internal/modules/meetings` 严禁 import `modules/kb`、`api/kb`、`modules/calendar` 或直接写 `audit_logs`；所有跨模块交互均经 `internal/ext/contracts/` + `internal/compose/` 注入；所有新增表仅单向 FK 至 L1 `organizations`/`spaces`/`users` 或模块内表，同步登记 [sql_ownership_lint_test.go](../../server/internal/sql_ownership_lint_test.go) 与 [core_migrations_purity_test.go](../../server/internal/storage/core_migrations_purity_test.go)。
3. **可选隔离与卸载安全**：`TestBareKernel`、`base`/`fde` Profile 零污染；卸载绝不 `DROP TABLE`。
4. **合规零静默与物理注销**：默认 `disabled` 保持 403 `MEETINGS_VOICEPRINT_FORBIDDEN`；声纹仅允许显式录入或会后认领入库；注销必须事务内物理硬删主向量与全部原型并记入 `audit_logs`；`burn_24h`/`burn_7d` 必须级联清空全部原始分段与声纹中心缓存。

---

## 5. 分阶段落地与迁移路径

- **Step 1（本期交付）**：控制面 L2 契约、`.meetings/` 跳过 Refinery、`mod-meetings` 0004 迁移、声纹策略治理、词库管理、持久化 `fdbase_jobs` 异步转写、`ext/wire` v2 `fdbase.asr/v1` 调用、日历闭集先验、CJK 预分词全文检索与 Cordis v2 工具；同步交付 `local-asr` 无状态抽象、`fdbase/plugins/ext-local-asr` 与 `fdbase-desktop` `edge-audio` 真双轨修复。
- **Step 2**：移动纯原生 6 重抗干扰收音、跨端三层去重（`capture_sessions`/`audio_segments`）、`personal-*` 显式晋升闸门、Tier 1 Omi 纯 JSON 设备卡与 `ext-webhook-ingest`。
- **Step 3**：7 态诚实检索（`no_coverage`）、毫秒原话证据锚点直连 Ontology + L1 HITL 审批卡与 `meeting-ontology-pack` 零代码模板包。

---

## 6. 风险、验收标准与回滚/推翻条件

- **验收标准**：
  1. `make check-docs`、`make openapi`、`make check`（含 `go vet`、`go test -race`、`TestArchitectureBoundaryScan`、`TestModuleSQLTableOwnershipRatchet`、`TestCoreMigrationsZeroL3Tables`、`TestBareKernel`、`TestBootstrapSlimmingRatchet`）全部绿灯；
  2. 新租户默认 `voiceprint_policy=disabled` 返回 403 `MEETINGS_VOICEPRINT_FORBIDDEN`；切换 `org_opt_in` 后录入/认领/0 GPU `asr.reprocess`/物理注销全链路落盘 `audit_logs` 且物理 0 残留；
  3. 异步转写走 `fdbase_jobs` 重试动态重签 `scoped-ticket`，且 `OpenAICompatibleASRClient` 100% 平权兼容；
  4. CJK 预分词 `search_tokens` 严格截断 `< 512 KiB` 且中文检索精确命中。
- **回滚/推翻条件**：管理员可随时将 `voiceprint_policy` 切回 `disabled` 立即熔断全部跨会声纹操作；若外部 `ext-local-asr` 插件离线，自动平滑回退至 OpenAI Whisper API / 人工重命名模式；数据库迁移严格向前追加，绝不破坏既有 `meetings` 行数据。
