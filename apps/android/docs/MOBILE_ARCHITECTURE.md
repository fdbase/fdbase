# FDBase 原生 Android 客户端架构总纲（`github.com/fdbase/android`）

> **文档定位**：本规范承接 `fdbase/fdbase` 的 [ADR-0005](https://github.com/fdbase/fdbase/blob/main/docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md) 与 `docs/DECISIONS.md` 移动端双纯原生独立仓决策（`fdbase/android` 与兄弟仓 [`fdbase/ios`](https://github.com/fdbase/ios) 各自独立构建与发版，共享契约 SSOT 统一收敛在 `fdbase/fdbase:docs/contracts/mobile/`），定义 `github.com/fdbase/android` 仓库的系统边界、真实 FDBase L2 服务端契约映射、安全与数据主权红线，以及与上游 `fdbase/fdbase` 的契约一致性 CI 门禁。
>
> **上游真源**：
> - OpenAPI 3.1.0 契约：`fdbase/fdbase:docs/openapi.json`（实测 343 条路径、48 个路由分组）
> - 共享移动契约 SSOT：`fdbase/fdbase:docs/contracts/mobile/`（经 [upstream-lock.json](../contracts/upstream-lock.json) 锁定 SHA 与 SHA-256）
> - 架构总纲：`fdbase/fdbase:docs/ARCHITECTURE.md`、`docs/DECISIONS.md`、`docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md`
> - 人机交互宪法：`fdbase/fdbase:docs/FRONTEND_DESIGN_PRINCIPLES.md`（v2.0）
> - 视觉与交互设计真源：[TONE_UI_MOBILE_SPEC.md](TONE_UI_MOBILE_SPEC.md) · [DECISIONS.md](DECISIONS.md) · [tone-tokens.json](../contracts/tone-tokens.json) · [tone-ir-golden.json](../contracts/tone-ir-golden.json)

---

## 1. 为什么采用「独立纯原生 Android 仓 + 上游契约 SSOT 锁」

FDBase 官方移动端采用 **Android（`github.com/fdbase/android`）与 iOS（`github.com/fdbase/ios`）双纯原生独立仓 + 上游 `fdbase/fdbase:docs/contracts/mobile/` 共享声明式契约 SSOT** 的拓扑：两端彻底消除 CI Runner / 版本号 / Issue 队列 / 依赖生态的互相干扰，同时通过 `contracts/upstream-lock.json` 保持 100% 协议与视觉零漂移。在技术路线选择上，我们做出如下不可动摇的架构拍板：

1. **100% 纯原生 UI 与平台运行时（零跨端 UI 折中）**：
   - **Android（`github.com/fdbase/android`）**：100% **Kotlin 2 + Jetpack Compose**（OpenJDK 21 / `compileSdk = targetSdk = 36` / `minSdk = 26`，自定义 `ToneTheme` 剥离默认 Material 3 色彩与水波纹污染、Kotlin Coroutines / Flow、Room SQLite WAL 离线缓存、**Android Keystore + Google Tink + Proto DataStore**（禁用已废弃的 `EncryptedSharedPreferences`）、OkHttp 5 + SSE、Chrome Custom Tabs OIDC PKCE）。
   - **兄弟原生客户端（`github.com/fdbase/ios`）**：100% **Swift 6 + SwiftUI**，消费同一份上游 `fdbase/fdbase:docs/contracts/mobile/` 契约真源。
   - **明确拒绝 React Native / Flutter / KMP Compose Multiplatform UI**：
     - 避免 JS Bridge / Skia / Impeller 渲染管线在中文 IME 选词（`isComposing`）、系统级安全键盘、Biometric Prompt、后台音频录制/上传、Display P3 广色域与 120Hz 物理弹簧阻尼上产生次等体验；
     - 规避跨端框架升级滞后于 Android 新系统特性（如系统级 Predictive Back、Android 16 Edge-to-Edge、硬件级 Keystore/StrongBox 绑定）的长期维护税。
2. **用「上游声明式契约锁（`contracts/`）」而非「共享渲染引擎」消除双端漂移**：
   - `contracts/tone-tokens.json`：同步自 `fdbase/fdbase:docs/contracts/mobile/tone-tokens.json` 的 Tone UI v1.3 (`TN-BRAND-111`) 唯一语义 Token 真源，通过 `scripts/generate-tone-tokens.py` 确定性生成 `contracts/generated/ToneTokens.kt`；
   - `contracts/tone-ir-golden.json`：同步自 `fdbase/fdbase:docs/contracts/mobile/tone-ir-golden.json` 的 14 种 L1 Tone IR 积木、9 种图表、12 标准槽位、XSS 负样本及 `platforms` 移动端降级黄金校验向量；
   - `contracts/diagnostics-redaction-golden.json`：同步自 `fdbase/fdbase:docs/contracts/mobile/diagnostics-redaction-golden.json` 的 ADR-0009 确定性脱敏黄金向量；
   - `contracts/upstream-lock.json`：锁定上游 `fdbase/fdbase` Commit SHA 与三份契约文件的 SHA-256，由 `scripts/check-android-repo.py` 在每次 CI 强校验。
3. **绝对无状态薄客户端定位（Zero Embedded Backend）**：
   - 与 `fdbase/desktop`（仅 Electron 薄壳 + 本地 Rust `edge/` 算力节点，零内嵌 PG）一脉相承，`fdbase/android` **绝不内嵌 PostgreSQL、绝不内嵌 Docker/S3、绝不在手机端运行服务端云端插件代码**。所有业务真源留在客户私有化部署的 `fdbased` 控制面与 PG17 / S3 中。

```text
github.com/fdbase/android
├── app/                                      # 薄 Android 应用壳（Hilt KSP、Nav3、play/foss 双轨、零泄露推送、BaselineProfile、>=600dp ToneNavigationRail）与宪法测试
├── baselineprofile/                          # ART Baseline Profile 生成器模块（com.android.test）
├── benchmark/                                # Macrobenchmark 性能门禁模块（com.android.test，TTID < 400ms & < 1% 掉帧）
├── build-logic/                              # Gradle Convention Plugins
├── core/                                     # 9 个核心模块（model/common/tone/toneir/security/network/database/diagnostics/voicecapture）
├── feature/                                  # 11 个垂直 Feature（onboarding/hub/chat/approvals/spaces/settings/voicecapture/kb/tables/calendar/ontology）
├── gradle/                                   # Gradle Wrapper + libs.versions.toml（23-module Gradle DAG）
├── contracts/
│   ├── tone-tokens.json                      # Tone UI v1.3 (TN-BRAND-111) SSOT -> ToneTokens.kt
│   ├── tone-ir-golden.json                   # L1 Tone IR (14 blocks + 9 charts) + ui-manifest 黄金向量
│   ├── diagnostics-redaction-golden.json     # ADR-0009 诊断脱敏黄金向量
│   ├── upstream-lock.json                    # 锁定 fdbase/fdbase Commit SHA 与 SHA-256
│   └── generated/ToneTokens.kt               # 确定性生成的 Compose Token 文件（禁止手改）
├── docs/                                     # 架构总纲、ADR（DECISIONS.md）、Tone UI 移动规范、Android 原生宪法
└── scripts/                                  # Kotlin Token Codegen、单测、仓内契约锁门禁（check-android-repo.py）与静态宪法门禁（check-android-constitution.py）
```

---

## 2. FDBase L2 服务端真实契约清单（基于 `docs/openapi.json`）

以下所有路径、字段与行为均经 `fdbase/fdbase:docs/openapi.json`（OpenAPI `3.1.0`，共 **343 条路径 / 48 个路由分组**）及对应 Go 处理器实码核验。

### 2.1 多服务器接入、能力握手与版本偏移门禁（Multi-Server Onboarding & Version Skew）

企业私有化用户常同时连接多个 FDBase 实例（如「公司生产环境」「部门测试环境」「个人自托管节点」）。移动端采用 **Profile-Per-Server 隔离模型**（独立 `serverId` 隔离本地缓存库、Keychain/Keystore 凭据槽、TLS Pin 与 Brand 皮肤），每次接入或冷启动必须执行 **2 步握手**：

1. **Step 1：公开能力与版本偏移握手 —— `GET /api/v1/capabilities`**（支持 `ETag` / `If-None-Match` → `304 Not Modified`）
   - 响应结构（`CapabilitiesOutputBody`）：
     - `server_version`、`api_version`、`ws_protocol_version`
     - `min_desktop_version`、`hard_block_below`（版本偏移硬阻断下限；移动端按语义版本校验，若服务端低于客户端最低兼容协议基线或客户端低于服务端 `hard_block_below`，弹出 L0 人话升级提示并阻断写入）
     - `setup_required`、`setup_token_required`（若实例尚未完成初始化，引导管理员在 Web 端完成 `/api/v1/setup/bootstrap`，不在移动端堆砌初始化运维表单）
     - `password_login_enabled`、`oidc_enabled`（动态决定登录页展示账号密码、企业 SSO 还是配对码入口）
     - `features[]`（如 `capabilities`、`password_lifecycle`、`sessions`、`pair_codes` 等功能开关）
2. **Step 2：1-RTT 壳层引导聚合 —— `GET /api/v1/shell/bootstrap`**（支持 `ETag` / `304`，认证后调用）
   - 一次网络往返即可取回：`setup`、`brand`（白标名称/文案/色板 `BrandPalette`）、`me`（当前用户与组织）、`spaces[]`、`pending_approvals_count`、`capabilities` 及经 RBAC 预过滤的 `ui_manifest`（含 12 标准槽位与 L1 Tone IR 载荷）。
   - 若遇到旧版服务端返回 `404`/`405`，自动优雅降级为并发调用 `GET /api/v1/brand`、`GET /api/v1/auth/me`、`GET /api/v1/spaces`、`GET /api/v1/approvals/count?status=pending` 与 `GET /api/v1/extensions/ui-manifest`。

### 2.2 免密扫码配对契约（`fdb://pair` Deep Link & QR Pairing）

完全复用 FDBase 现有 120 秒一次性配对码安全状态机（`server/internal/api/auth/lifecycle.go`）：

1. **生成（Web / Desktop 已登录端）**：`POST /api/v1/auth/pair-codes`（Cookie-only）产出：
   ```text
   fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example&code=<SINGLE_USE_CODE>
   ```
2. **扫码 / 唤起后先做防 CSRF 非消耗预览**：
   - 客户端解析 `origin` 与 `code`，先对 `origin` 做 HTTPS / 私有局域网白名单与 TLS 校验；
   - 调用 `POST {origin}/api/v1/auth/pair-codes/preview`（Body: `{"code": "..."}`，公开且受 IP 限流）；
   - 响应 `PairCodePreview`：`org_name`、`origin`、`username`、`display_name`、`expires_at`。
   - **强制二次确认**：客户端在原生 Bottom Sheet 中以 L0 人话展示「即将登录到 `{org_name}`（账号：`{display_name}`）」与剩余有效期，待用户点击主按钮「确认登录」后才真正消耗配对码（防恶意扫码 CSRF）。
3. **原子兑换凭据**：
   - 调用 `POST {origin}/api/v1/auth/pair-codes/redeem`，Body：`{"code": "...", "device_id": "<stable-app-uuid>", "device_name": "iPhone 16 Pro / Pixel 9", "enroll_node": false}`（移动端默认 `enroll_node: false`，避免把手机误注册为桌面常驻算力节点）。
   - 响应 `PairCodeRedeemOutputBody` 同时签发：
     - `Set-Cookie: fdbase_session=...; HttpOnly; SameSite=...`
     - `desktop_token`（作用域受控的 Bearer Token，`fdb_...`）、`desktop_token_id`、`desktop_token_expires_at`、`desktop_token_scopes`、`session_id`、`user`、`org`。

### 2.3 认证方式、OIDC PKCE 与会话全生命周期

FDBase OpenAPI `securitySchemes` 声明两套并列标准凭据：
- **`bearerAuth`（移动端首选）**：`Authorization: Bearer fdb_<token>`（来自 `pair-codes/redeem`、`auth/desktop/exchange` 或用户 `POST /api/v1/auth/tokens` 签发的 scoped PAT），天然免疫移动端 WebView/Cookie Jar 进程回收与跨线程同步问题；
- **`cookieAuth`（兼容兜底）**：`fdbase_session` HttpOnly Cookie（由 `POST /api/v1/auth/login` 签发，需配合原生安全 Cookie 存储并隔离每个 `serverId`）。

完整登录与会话生命周期端点：
| 场景 | L2 服务端端点 | 移动端执行契约 |
| :--- | :--- | :--- |
| 账号密码登录 | `POST /api/v1/auth/login` | 仅当 `capabilities.password_login_enabled == true` 显示；提交后立即持久化安全会话并拉取 `/api/v1/shell/bootstrap` |
| 企业 OIDC / SSO（PKCE） | `GET /api/v1/auth/oidc/providers`<br>`GET /api/v1/auth/oidc/{slug}/login`<br>`GET /api/v1/auth/oidc/{slug}/callback`<br>`POST /api/v1/auth/desktop/exchange` | iOS 使用 `ASWebAuthenticationSession`、Android 使用 Chrome Custom Tabs（严禁内嵌 `WKWebView`/`WebView` 跑 OIDC，防范凭据窃取与 IdP 拒绝）；生成 S256 `code_verifier` / `code_challenge`，回调后调用 `POST /api/v1/auth/desktop/exchange` 以 `code + code_verifier + device_name` 换取 Bearer Token |
| 当前身份与会话自检 | `GET /api/v1/auth/me`<br>`GET /api/v1/auth/sessions` | 展示当前账号与已登录设备列表 |
| 令牌轮换与远端踢线 | `POST /api/v1/auth/tokens/{id}/rotate`<br>`DELETE /api/v1/auth/sessions/{id}`<br>`POST /api/v1/auth/sessions/revoke-others`<br>`POST /api/v1/auth/logout` | 退出登录立即销毁该 `serverId` 的 Keychain/Keystore 凭据、清空 ETag 缓存与本地离线数据库、取消全部 SSE 连接 |
| 实时吊销监听（控制面 SSE） | `GET /api/v1/auth/events` | 后台保活/前台长连监听 `auth_revoked` / `session_revoked`；一旦收到立即清除本地凭据并平滑切回登录页（附温和人话提示，零报错弹窗轰炸） |

### 2.4 SSE 流式传输与断线续传协议

FDBase 服务端核心实时推送均基于标准 HTTP SSE（`text/event-stream`，带 `X-Accel-Buffering: no` 与 `: ping` 心跳），移动端**不依赖非标准私有长连接框架**：

1. **AI 对话与多 Agent 实时轨迹流（经 `ui-manifest` 发现的 `workspace-hub-chat` 插件代理 + 宿主 Headless Agent Run API）**：
   - 能力发现：客户端先检查 `GET /api/v1/extensions/ui-manifest`（或 `/api/v1/shell/bootstrap` 内嵌 `ui_manifest`）中的 `extensions[]` / `slots[]` / `capabilities`，确认 `workspace-hub-chat`（能力标识 `cap.workspace.hub-chat/v1`）已安装并启用；若在精简 `fde` 服务端未安装该插件，移动端自动隐藏/降级对话入口，绝不请求遗留内置路径；
   - 发送消息与触发推理：
     - `POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages`（请求体携带 `content_md`，严禁客户端伪造 `sender_type`/`sender_id`/`run_id`/`status`）→ 返回 `201 Created`（`Message`）；
     - `POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/trigger-run`（或直接调用宿主 Headless Agent Run API `POST /api/v1/agent/runs`）→ 返回 `202 Accepted`（`{ run, visibility_scope, message }`，遵循 `DECISIONS #20` 公开频道最小可见性交集）；
   - 订阅实时流：`GET /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events`（等价别名 `/stream`），支持 `Last-Event-ID` 请求头、`X-Last-Event-ID` 响应头以及 `?after_seq=<seq>&run_id=<id>&wait_ms=<ms>` 断点续传；若返回 HTTP `404`/`501`（插件未挂载），SSE 客户端立即终止不重试并通知 UI 优雅降级；
   - 真实事件枚举（`workspace-hub-chat/sse.go` 与宿主 Agent Kernel）：
     - 消息与运行生命周期：`message.created`、`message.updated`、`message.retracted`、`run.started`、`run.completed`、`run.aborted`、`run.failed`、`status`、`context_compacted`
     - 增量输出与工具轨迹：`thinking_delta`、`text_delta`、`tool_start`、`tool_update`、`tool_end`（L0 界面按《人机交互宪法》聚合为「已查阅 N 份资料」，原始工具名与耗时收拢入 L2 折叠层）
     - 安全控制事件：`auth_revoked`、`kill_switch`、`plugin_unavailable`
   - 停止与中止：`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/stop`（或 `/room-stop` / `/abort`）以及宿主 Headless Agent Run 取消端点 `POST /api/v1/agent/runs/{run_id}/cancel`。
2. **其他标准 SSE 端点**：
   - `GET /api/v1/auth/events`：账号/会话吊销实时推送；
   - `GET /api/v1/system/update/events`（管理员，支持 `Last-Event-ID`）：系统升级进度流；
   - `GET /api/v1/apps/{id}/logs?stream=1`（开发者 L2 视图）：构建/部署日志流。
3. **移动端 SSE 重连状态机（铁律）**：
   - 维护持久化 `lastEventSeq`；断网、切换 Wi-Fi/5G 或 App 切回前台时，携带 `Last-Event-ID` + `?after_seq=` 自动无缝续传；
   - 指数退避 + 全抖动（Full Jitter）：`min(30s, 1s * 2^attempt) * random(0.5..1.0)`；
   - 遇到 `401 Unauthorized` / `403 Forbidden` / `event: auth_revoked` 立即停止重试并触发鉴权失效边界；
   - App 退入后台超过 OS 宽限期（iOS ~25s / Android Process Lifecycle `ON_STOP` 后延迟 15s）主动挂起 SSE，切回前台 100ms 内按 `after_seq` 增量补齐，兼顾省电与消息零丢失。

### 2.5 移动端分期域矩阵（MVP → V1 → V2，100% 对齐真实 OpenAPI）

| 阶段 | 核心业务域 | 真实 FDBase L2 API 路由 | 移动端产品职责 |
| :--- | :--- | :--- | :--- |
| **MVP（核心闭环）** | 接入、白标与壳层 | `GET /api/v1/capabilities`<br>`GET /api/v1/shell/bootstrap`<br>`GET /api/v1/brand`<br>`GET /api/v1/extensions/ui-manifest` | 多服务器管理、版本偏移检查、企业白标与个人皮肤加载、12 槽位与 L1 Tone IR 发现 |
| **MVP** | 认证与会话安全 | `POST /api/v1/auth/pair-codes/{preview,redeem}`<br>`POST /api/v1/auth/login`<br>`GET /api/v1/auth/oidc/{providers,{slug}/login,{slug}/callback}`<br>`POST /api/v1/auth/desktop/exchange`<br>`GET /api/v1/auth/events` · `POST /api/v1/auth/logout` | 扫码免密登录、OIDC PKCE、账号密码、设备会话管理与实时吊销 |
| **MVP** | AI 指挥中心与会话（插件代理 + 无头运行核） | `GET\|POST /api/v1/ext/routes/workspace-hub-chat/conversations`<br>`GET /api/v1/ext/routes/workspace-hub-chat/conversations/unread-summary`<br>`GET\|POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages`<br>`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/{trigger-run,stop,read,compact}`<br>`GET /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events`<br>`GET\|POST /api/v1/agent/runs` · `GET /api/v1/agent/runs/{run_id}` · `POST /api/v1/agent/runs/{run_id}/cancel` | 经 `ui-manifest` 发现 `workspace-hub-chat` 后启用流式 AI 对话、群组频道、未读汇总与随时中止；插件未安装时优雅隐藏/降级，无头推理直连宿主 `/api/v1/agent/runs` |
| **MVP** | HITL 人工审批总闸 | `GET /api/v1/approvals` · `GET /api/v1/approvals/count`<br>`GET /api/v1/approvals/inbox-summary`<br>`GET /api/v1/approvals/{id}` · `.../timeline`<br>`POST /api/v1/approvals/{id}/decide` · `/cancel`<br>`POST /api/v1/approvals/batch-decide` | 移动最高频刚需：L0–L3 高危动作差异预览、一键批准/拒绝与备注、时间线审计 |
| **MVP** | 空间、文件与全局检索 | `GET /api/v1/spaces` · `GET /api/v1/spaces/{slug}/tree`<br>`GET\|PUT /api/v1/spaces/{slug}/file`<br>`POST /api/v1/spaces/{slug}/uploads/{init,{upload_id}/complete}`<br>`GET /api/v1/search` · `GET /api/v1/resources/resolve` | 空间浏览、文档/图片只读预览与相册拍照直传（分片/预签名）、`fdb://` 统一门牌跳转、跨全库权限优先检索 |
| **V1（专业工作台）** | L1 Tone IR 原生积木 & 本体行动 | `POST /api/v1/ontology/spaces/{slug}/namespaces/{ns}/objects/{type}/query`<br>`GET /api/v1/ontology/spaces/{slug}/namespaces/{ns}/objects/{type}/{id}`<br>`POST /api/v1/ontology/spaces/{slug}/namespaces/{ns}/actions/{action}/execute`<br>`GET /api/v1/ontology/spaces/{slug}/actions/executions`<br>`GET /api/v1/dashboard/{overview,brief,widgets}` | 完整渲染全部 **14 种 L1 Tone IR 积木 + 9 种原生图表**，直绑 `ontology://` 对象（自动处理 PSP 掩码 `••••`）与 `action://` 行动（含 Dry-Run 模拟与 HITL 审批跳转） |
| **V1** | 多维表移动视图 | `GET /api/v1/spaces/{slug}/tables`<br>`GET /api/v1/tables/{id}`<br>`POST /api/v1/tables/{id}/records/query`<br>`GET\|POST\|PATCH\|DELETE /api/v1/tables/{id}/records/{record_id}`<br>`GET /api/v1/spaces/{slug}/preview/sheet` | 卡片流/列表式多维表查阅、单条记录编辑、扫码录入与电子表格只读分页预览 |
| **V1** | 语音会议与移动端录音（插件代理 + ADR-0011 录制） | `GET\|POST /api/v1/ext/routes/workspace-meetings/*`（经 `ui-manifest` 发现）<br>原生采集同步：`POST /api/v1/meetings/capture-sessions*`（ADR-0011 Step 2） | 原生后台录音（抗来电中断、本地落盘断点续传）、转写纪要查阅与待办推送；未安装 `workspace-meetings` 时自动隐藏/降级 |
| **V2（全场景协同）** | 扩展工作区套件（日历 / 项目）、协作与只读运维 | `GET\|POST /api/v1/ext/routes/workspace-calendar/*`（经 `ui-manifest` + Tone IR 发现）<br>`GET\|POST /api/v1/ext/routes/workspace-projects/*`（经 `ui-manifest` + Tone IR 发现）<br>`GET /api/v1/collab/mentions` · `GET\|POST /api/v1/spaces/{slug}/comments`<br>`GET /api/v1/dashboard/governance-health` · `GET /api/v1/system/info` | 所有可选办公套件统一通过 `/api/v1/ext/routes/<slug>/*` 与 L1 Tone IR 消费（零遗留内置路由耦合）；支持 @提及收件箱、管理员只读健康总览与移动端快捷触发工作流（`POST /api/v1/workflows/{id}/trigger`） |

---

## 3. 安全、隐私与数据主权红线（不可妥协）

1. **零内嵌服务端与零静态代码执行**：
   - 客户端永不内嵌 PG17 / Docker / S3；
   - 严禁下载并执行任何远程 JS/DEX/Mach-O 补丁；云端插件在移动端仅通过 **L1 声明式 Tone IR（JSON）** 原生渲染，且每份载荷必须经过与 `pkg/extsdk/tone_ir.go` 等价的强校验器（白名单 14 积木 + 9 图表 + `fld_*` + `ontology://`/`action://` + `depth ≤ 16` + `count ≤ 200` + `size ≤ 512 KiB` + 零 XSS 键值扫描）。
2. **硬件级凭据隔离（Keystore / Keychain）**：
   - **iOS**：所有 Bearer Token、Session Cookie、SPKI Pin 均存入 Keychain Services，属性固定 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`（严禁同步至 iCloud Keychain 泄露企业内网凭据）；支持可选 Face ID / Touch ID 本地生物识别锁（`LAContext`）。
   - **Android**：使用 Android Keystore（优先 StrongBox / TEE 硬件背书 AES-256-GCM 密钥）加密凭据存储，禁用 `android:allowBackup="true"` 及云端 Auto Backup 导出凭据与缓存库，敏感审批/密钥页按租户策略支持 `FLAG_SECURE` 防截屏。
   - **按 `serverId` 严格物理隔离**：不同 FDBase 实例的 Token、缓存数据库与文件预览沙箱目录严格分桶，切服时内存状态全量清零。
3. **传输安全与私有局域网 TLS / SPKI Pinning**：
   - 公网实例强制 HTTPS（TLS 1.2+），拒绝明文 HTTP；
   - 企业内网自签证书或私有 CA 场景：严禁「全局关闭证书校验（`TrustAllCerts`）」！采用 **TOFU + SPKI SHA-256 指纹固定（Pinning）**：首次接入私有自签服务器时，在原生 L2 安全确认页展示证书主题与 SPKI SHA-256 指纹，经用户显式信任后将其持久化绑定至该 `serverId`；后续若指纹变更立即硬阻断并告警（防中间人攻击）。
   - **仅在明确开发调试模式且指向本机回环（`127.0.0.1` / `10.0.2.2`）时**允许明文连接，Release 构建编译期剥离明文放行开关。
4. **离线优先读缓存 vs 服务端强权威写入（Offline-First Read, Server-Authoritative Write）**：
   - **只读离线可用**：已访问的空间目录树、最近会话消息、文档预览缓存（受 LRU 容量与租户 TTL 管控）、已批准/待审快照、Tone IR 静态视图与 `brand.json` 落盘加密缓存，地铁/弱网下首帧秒开（Zero Blank Screen）。
   - **写操作严格服务端权威**：
     - 普通草稿（未发出的聊天输入、会议录音音频分片、笔记本地草稿）可本地暂存并断点续传；
     - **所有高危与治理写入（HITL `approvals/{id}/decide`、Ontology `actions/{type}/execute`、权限/会话变更）严禁离线乐观假成功**，必须实时在线获得服务端 2xx 审计回执后才变更 UI 终态，并携带幂等键防弱网重复提交；
     - 离线只读态下统一遵循《人机交互宪法》：仅在断网时于顶栏温和提示「当前离线，已显示缓存内容」，网络恢复正常即自动静默消失（严禁常驻「在线」绿点自夸条）。
5. **L2 iframe 槽位移动端优雅降级（`ADR-0005 §2.4`）**：
   - `GET /api/v1/extensions/ui-manifest` 返回的每个槽位，若 `render_tier == "l2_iframe"` 或 `"l3_iframe"`：
     - 首先检查 `meta.platforms`（默认若未声明则保守视为 `["web", "desktop"]`）；
     - 若不含 `"mobile"`：按 `meta.mobile_fallback.mode` 执行确定性降级——`"hide"` 直接隐藏入口，`"summary_card"` 渲染原生 Tone 摘要卡片并附安全外链按钮（调用系统浏览器 `SFSafariViewController` / Custom Tabs 打开，且 `entry_url` 必须通过 `allowed_entry_origins` 白名单校验，拒绝 `javascript:`/`data:`/`http:`/`..` 路径穿越）；
     - 即使某 L2 槽位显式声明支持 `"mobile"`，也禁止授予其宿主 Token 访问权，仅允许隔离的零特权视图承载。
6. **全栈错误人话边界（Error-to-Human Boundary）**：
   - 移动端 HTTP 层统一解析 RFC 9457 `application/problem+json`（含 `code`、`status`、`detail` 与 Huma 422 字段级 `errors[]`），通过中央 `HumanErrorPresenter` 映射为本地化 L0 人话与可恢复动作；
   - **绝对红线**：严禁将原始 `Throwable.message`、`NSError.localizedDescription`、`HTTP 500` 或 Go 原文错误直出到 Toast / Alert / 页面正文；原始诊断信息仅收纳于可折叠的 L2「查看技术详情 / 复制诊断信息」披露区。

---

## 4. 与上游 `fdbase/fdbase` 的契约同步与 CI/CD 流水线

为确保 `fdbase/android` 独立高频发版且永远不与 `fdbase/fdbase` 发生协议或设计漂移，CI 设立 4 条硬门禁：

1. **上游契约锁校验（`contracts/upstream-lock.json`）**：
   - 锁定上游 `fdbase/fdbase:docs/contracts/mobile/` 的精确 Commit SHA 与 SHA-256；每次 PR 与主干构建由 `scripts/check-android-repo.py` 自动核验零篡改与零漂移。
2. **Tone IR 黄金向量测试（`contracts/tone-ir-golden.json`）**：
   - Android JUnit 5 在每次 PR 上必须用 `contracts/tone-ir-golden.json` 跑绿：
     - 14 种合法积木 + 9 种合法图表全量解析通过；
     - 全部 9 类安全负样本（XSS / 非 `fld_*` / 非法 `ontology://` / 非法 `action://` / 非法 `chart_type` / 非法 `paper_size`）100% 拒绝；
     - 全部 `ui-manifest` 移动端 `platforms` 降级用例行为完全一致。
3. **Tone UI v1.3 Token Codegen & 静态设计门禁（`TONE-ANDROID-001..012`）**：
   - 从 `contracts/tone-tokens.json` 生成 `contracts/generated/ToneTokens.kt` 并执行 `python3 scripts/generate-tone-tokens.py --check` 与 `python3 -m unittest scripts/test_generate_tone_tokens.py -v` 漂移与单测检查（禁止手改生成文件）；
   - 运行 `python3 scripts/check-android-constitution.py` 静态规则扫描（详见 [TONE_UI_MOBILE_SPEC.md §6](TONE_UI_MOBILE_SPEC.md)）：拦截硬编码颜色、Material 3 渗漏、`< 12sp` 字号、静息无限动画、跨 Feature 互引、L0 黑话与原始报错直透。
4. **纯 `ubuntu-latest` Android 独立构建、Roborazzi 截图回归与 `play`/`foss` 双轨分发**：
   - Gradle 9 + OpenJDK 21 执行 `./gradlew check :app:assembleFossDebug :app:assemblePlayDebug :app:assembleFossRelease :app:assemblePlayRelease :app:assembleFossDebugAndroidTest :baselineprofile:assemble :benchmark:assemble :core:tone:verifyRoborazziDebug :core:toneir:verifyRoborazziDebug :app:verifyRoborazziFossDebug :app:verifyRoborazziPlayDebug --stacktrace`（23-module DAG 全量 JVM/Robolectric/Roborazzi/宪法单测 + 双轨 Release R8 Full Mode + ShrinkResources + `<= 18 MiB` 预算门禁），并由 Tag 驱动的 `.github/workflows/release.yml` 产出双轨签名 APK 与 `SHA256SUMS.txt`。
