# ADR-0012: 全端崩溃自动捕获反馈、常驻帮助支持与透明可控产品遥测（`ingest.fdbase.com`）

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：`docs/DECISIONS.md` #34
- **影响范围**：`fdbase`（`server/` · `web/` · `deploy/` · `docs/`）· `fdbase-desktop`（`edge/` · `desktop/`）· `fdbase-mobile`（`android/` · `ios/` · `shared/`）· `fdbase-site`（`ingest-worker/` · `src/pages/SecurityPage.tsx`）

---

## 1. 背景与要解决的问题

FDBase 已完成三层架构封版与「1 底座 + 2 客户端 + 生态仓 + 官网/边缘网关」多仓布局，但在真实交付与社区使用中仍缺少一条端到端的**质量闭环与用户反馈通道**：

1. **崩溃黑盒**：服务端 `panic`、Web 渲染崩溃（`ErrorBoundary` 目前仅 `console.error`）、桌面端 Electron/Rust `fdbase-edge` 意外退出、以及移动端原生崩溃均无法自动落盘并引导用户一键反馈，问题定位完全依赖口头复述。
2. **帮助与 Bug 反馈摩擦大**：用户遇到问题时缺少应用内常驻入口，无法一键附带截图与已脱敏的环境诊断信息，离线/内网企业也缺乏快捷导出脱敏反馈包的闭环。
3. **产品演进盲飞**：缺乏匿名、可控的版本分布、部署形态、官方插件渗透与崩溃率聚合遥测，难以客观评估稳定性与优先级。

同时，FDBase 的零信任与企业私有化定位要求任何反馈与遥测机制必须严守**隐私透明、强脱敏、可预览、可关闭、断网物理零出网**的底线。

---

## 2. 决策结论

确立 FDBase **「崩溃自动捕获引导反馈 + 常驻帮助/Bug 反馈 + 透明 Opt-out 匿名遥测」**三位一体体系，基于统一轻量协议 `L2 Telemetry & Feedback Wire v1`，由自建 Cloudflare 边缘网关 `https://ingest.fdbase.com` 统一承接。

### 2.1 隐私与默认策略（Transparent Opt-out + `OFFLINE_MODE` 物理熔断）

1. **默认开启、显式可取消**：
   - 首次初始化向导（Server / Desktop / Mobile）明确展示勾选框（默认勾选），用户可直接取消；
   - 设置页提供两个独立开关（**自动发送崩溃报告**、**发送匿名产品遥测**），随时可一键关闭，并提供「预览将要发送的脱敏内容」与「重置匿名安装 ID」。
   - **主动「帮助与反馈」**不受遥测开关影响，仅在用户主动点击提交时发送。
2. **`FDBASE_OFFLINE_MODE=true` 物理熔断**：
   - 一旦启用离线模式（Server `FDBASE_OFFLINE_MODE=true` 或 Desktop/Mobile `offlineMode=true`），全链路构造期熔断为 `NoopSender`（0 次 DNS、0 字节出网）；主动反馈自动降级为**一键导出脱敏反馈包（`.zip`）**。
3. **严格采集白名单与永久禁止黑名单**：
   - **允许**：随机不可逆 `install_id`（UUIDv4）、版本、OS/Arch、部署形态、`profile`、官方插件 slug 列表、非官方插件计数、分桶规模与性能桶、脱敏后的崩溃堆栈与近 20 条脱敏操作面包屑、用户主动填写的反馈内容与可选附件。
   - **永久禁止**：任何知识库正文/表格数据/文件名/Space 名称、任何 LLM Prompt/输出、密码/密钥/Token/JWT/DSN/Cookie、真实明文 IP 落盘、完整内存 Minidump、本机绝对路径用户名片段（统一归一化为 `<HOME>`）。
4. **更新源继续 100% 零遥测**：
   - `fdbase.com/releases/*` 与 `fdbase.com/registry/*`（`releases-worker`）保持永久零遥测不变；官网 `SecurityPage.tsx` 同步更新为透明声明「更新源零遥测 + 可审计可关闭的独立诊断遥测通道」。

### 2.2 统一接收网关（`fdbase-site/ingest-worker/` → `https://ingest.fdbase.com`）

与 `releases-worker` 同构、物理隔离的独立 Cloudflare Worker（Zero VPS，国内低延迟直达）：

- **绑定资源**：Cloudflare D1（`fdbase-ingest-db`：`crash_groups`、`crash_events`、`feedback_tickets`、`telemetry_daily`）+ Cloudflare R2（`fdbase-ingest-artifacts`，配置 90 天生命周期自动清理截图与诊断 ZIP）。
- **核心端点（Schema v1）**：
  - `POST /v1/crashes`：接收结构化脱敏崩溃，按 `fingerprint` 聚合计数并支持同 `crash_id` 补写 `user_note`/`contact`。
  - `POST /v1/feedback`：支持 JSON 或 `multipart/form-data`（最多 3 张校验 Magic Bytes 的图片 + 1 份脱敏诊断 ZIP，总附件 ≤ `8 MiB`），返回 `ticket_code`（如 `FB-20261225-XXXX`）。
  - `POST /v1/telemetry`：按 `(day, install_id, client)` 幂等 Upsert 日聚合遥测快照，单次 ≤ `32 KiB`。
  - `GET /v1/healthz`：健康探针。
  - `/admin/*`：受独立高强度 `INGEST_ADMIN_TOKEN`（常量时间比对）保护的内部查询、状态流转、附件下载与按 `install_id` 删除接口及极简内部运维看板。
- **实时通知与安全护栏**：
  - 通过 Worker Secrets 配置飞书 Webhook（`FEISHU_WEBHOOK_URL`）、可选邮件转发 Webhook/API 与私有 GitHub Triage 仓按指纹去重建 Issue（`GITHUB_TRIAGE_TOKEN` + `GITHUB_TRIAGE_REPO`）。
  - 网关强制执行二次敏感信息脱敏、基于日轮换盐哈希的内存限流（不落盘明文 IP）、体积硬限，并将所有外部提交内容标记为 **Untrusted Data**（防 Prompt Injection）。

### 2.3 四端职责边界与红线守卫

| 端侧 | 落位与实现约束 | 核心能力 |
| :--- | :--- | :--- |
| **Server (`fdbased`)** | `server/internal/core/ops/{diagnostics,telemetry}.go` + `server/internal/api/ops/diagnostics_routes.go`（遵守 L1 五原语 AST 守卫，零跨模块表 SQL） | HTTP/后台 `panic` 脱敏捕获与环形缓冲；每 24h 匿名遥测（Cordis `TelemetryMetricProvider` 回调注入）；持久化开关与环境变量优先级；Web 经服务端代理提交反馈/崩溃与 `OFFLINE_MODE` ZIP 降级 |
| **Web (`fdbase/web`)** | `web/src/lib/crash-capture.ts` + `ErrorBoundary.tsx` 升级 + `React.lazy()` 反馈弹窗与设置页卡片（零重型第三方 SDK，主包 ≤ `200 KB gzip`） | 全局错误与 `ErrorBoundary` 崩溃当场引导反馈（L0 极简 + L2 脱敏载荷预览）；侧边栏常驻「帮助与反馈」弹窗（L0 ≤ 4 项、支持贴图）；初始化向导默认勾选与设置页分项开关 |
| **Desktop (`fdbase-desktop`)** | 重逻辑下沉 Rust `edge/crates/edge-core/src/diagnostics.rs`（panic hook、同源脱敏、持久化退避重试队列）；Electron `desktop/src/` 增量严格控制，死守 `< 3,000 LOC` | Electron 主/渲染进程崩溃与 Rust sidecar 异常退出落盘；下次启动自动弹出非阻塞崩溃恢复反馈横幅；菜单栏/托盘反馈入口与偏好设置开关 |
| **Mobile (`fdbase-mobile`)** | 100% 纯原生零闭源 SDK：`android/core/diagnostics`（`UncaughtExceptionHandler` + `ApplicationExitInfo`）+ `ios/Sources/FDBDiagnostics`（`MetricKit` + 异常落盘） | 冷启动检测未报崩溃弹出 Tone UI 恢复 Sheet；设置页「帮助与反馈」与「崩溃报告 / 匿名遥测」双开关；消费共享脱敏黄金测试向量 |

---

## 3. 备选方案与权衡

- **备选 A（自托管 Sentry / GlitchTip + PostHog）**：功能丰富但需要常驻 VPS、独立 PostgreSQL/ClickHouse/Kafka/Redis，维护成本与资源占用远超 FDBase 轻量定位，且端侧需引入百 KB 级重型第三方 SDK，违背 Web `≤ 200 KB gzip` 与 Mobile 纯原生红线。
- **备选 B（仅做离线导出，不建接收端）**：无法形成崩溃自动感知与版本健康度反馈闭环。
- **采用方案（自建 Cloudflare Worker + D1 + R2）**：与 `fdbase-site`/`releases-worker` 技术栈完全一致、零 VPS、边缘高可用、数据 100% 自主掌控，且开放 `FDBASE_INGEST_URL` 允许私有化企业对接自有接收端。

---

## 4. 架构边界与不变量（红线）

1. **L1 微核边界**：Go 实现只能位于 `server/internal/core/ops/`，严禁新建 `internal/core/*` 子包或直接查询 L3 业务表（必须通过 Cordis Provider 注册采集指标）。
2. **脱敏一致性**：五端（Go Server、Web TS、Desktop Rust、Mobile Android/iOS、Ingest Worker）共同通过 [docs/contracts/diagnostics-redaction-golden.json](../contracts/diagnostics-redaction-golden.json) 黄金测试向量校验。
3. **体量与代码预算**：Web 反馈弹窗与截图预览必须 `React.lazy()` 懒加载，不得突破 `≤ 200 KB gzip`；Desktop `desktop/src/*.ts` 总计必须严格 `< 3,000 LOC`。
4. **安全隔离**：`OFFLINE_MODE=true` 必须 100% 物理阻断所有外呼；外部反馈文本永不作为 AI 执行指令。

---

## 5. 分阶段落地与迁移路径

1. **Wave 0**：落盘 `ADR-0012`、`DECISIONS.md #34` 与跨端脱敏黄金向量 `docs/contracts/diagnostics-redaction-golden.json`。
2. **Wave 1（`fdbase-site`）**：实现并测试 `ingest-worker/`（Worker + D1 Schema + R2 + 限流 + 脱敏 + 告警 + 内部管理台）及更新 `SecurityPage.tsx`。
3. **Wave 2（`fdbase`）**：实现服务端 `core/ops` + `api/ops` + OpenAPI + 四态部署联动，完成 Web 端崩溃引导、常驻反馈抽屉、初始化向导与设置开关。
4. **Wave 3（`fdbase-desktop` & `fdbase-mobile`）**：并行完成 Rust `edge-core` + Electron 薄钩子、Android Kotlin + iOS Swift 原生闭环。

---

## 6. 风险、验收标准与回滚/推翻条件

- **风险与缓释**：恶意刷接口由日轮换哈希限流 + 字节上限 + `INGEST_PAUSE_ATTACHMENTS` 熔断保护；敏感数据泄漏由客户端 + 服务端 + 网关三层同源脱敏防线兜底。
- **验收标准**：各仓确定性 CI 门禁 100% 全绿（`make check`、`make verify-deploy`、Web `test` & `build`、Desktop `check-repo-hygiene.py` & `cargo test` & `pnpm test`、Mobile `check-mobile-repo.py` & 平台构建测试、Site `ingest-worker` 单测 & `build`）。
- **回滚条件**：端侧可通过 `FDBASE_TELEMETRY_ENABLED=false` / `FDBASE_CRASH_REPORT_ENABLED=false` 或 `FDBASE_OFFLINE_MODE=true` 零停机关闭；网关独立于官网与升级源，可独立回滚或下线不影响任何核心业务。
