# FDBase 原生 iOS 客户端架构总纲（`github.com/fdbase/ios`）

> **文档定位**：本规范落地 `fdbase/fdbase` 的 [ADR-0005](https://github.com/fdbase/fdbase/blob/main/docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md) 与 `docs/DECISIONS.md`（独立纯原生移动仓拆分决策：[`fdbase/ios`](https://github.com/fdbase/ios) + 姊妹仓 [`fdbase/android`](https://github.com/fdbase/android)，共享契约 SSOT 统一收归上游 `fdbase/fdbase:docs/contracts/mobile/` 并以 `contracts/upstream-lock.json` 锁定 SHA-256），定义 `github.com/fdbase/ios` 的系统边界、真实 FDBase L2 服务端契约映射、安全与数据主权红线，以及契约一致性 CI 门禁。
>
> **上游真源**：
> - OpenAPI 3.1.0 契约：`fdbase/fdbase:docs/openapi.json`（实测 343 条路径、48 个路由分组）
> - 架构总纲：`fdbase/fdbase:docs/ARCHITECTURE.md`、`docs/DECISIONS.md`、`docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md`
> - 人机交互宪法：`fdbase/fdbase:docs/FRONTEND_DESIGN_PRINCIPLES.md`（v2.0）
> - 视觉与契约真源：[TONE_UI_MOBILE_SPEC.md](TONE_UI_MOBILE_SPEC.md) · [tone-tokens.json](../contracts/tone-tokens.json) · [tone-ir-golden.json](../contracts/tone-ir-golden.json) · [diagnostics-redaction-golden.json](../contracts/diagnostics-redaction-golden.json) · [upstream-lock.json](../contracts/upstream-lock.json)

---

## 1. 为什么采用「独立纯原生仓 + 上游契约 SSOT 锁」

FDBase 移动端拆分为独立纯原生仓 **`github.com/fdbase/ios`**（Swift 6 + SwiftUI）与 **`github.com/fdbase/android`**（Kotlin 2 + Jetpack Compose），共享契约 SSOT 统一收归主仓 `fdbase/fdbase:docs/contracts/mobile/`，客户端通过 `contracts/upstream-lock.json` 锁定上游 Commit SHA 与 SHA-256 校验和。在技术路线选择上，我们坚持如下架构拍板：

1. **100% 纯原生 UI 与平台运行时（零跨端 UI 折中）**：
   - **iOS（本仓 `github.com/fdbase/ios`）**：100% **Swift 6（Strict Concurrency，Xcode 27.3 / Swift 6.4.4 基线）+ SwiftUI**（零第三方 SwiftPM 依赖、原生 `.rect(cornerRadius:, style: .continuous)` G² 连续圆角、WHATWG §9.2.6 分块 `Data` SSE、零依赖 C `sqlite3` `1W+3R` WAL + FTS5 离线缓存与原子 Outbox、Keychain 会话/信任物理分槽 + 私有 CA `SecTrust` 锚定、`ASWebAuthenticationSession` OIDC PKCE、`AVAudioEngine` + 无锁 SPSC 环形缓冲 + `Accelerate/vDSP` 语音采集、Opt-in MetricKit 崩溃诊断、原生 Dynamic Type 与 VoiceOver）。
   - **姊妹仓 Android（`github.com/fdbase/android`）**：100% **Kotlin 2 + Jetpack Compose**，消费完全一致的上游契约 SSOT。
   - **明确拒绝 React Native / Flutter / KMP Compose Multiplatform UI**：
     - 避免 JS Bridge / Skia / Impeller 渲染管线在中文 IME 选词（`isComposing`）、系统级安全键盘、Biometric Prompt、后台音频录制/上传、Share Extension、Display P3 广色域与 120Hz ProMotion 物理弹簧阻尼上产生次等体验；
     - 规避跨端框架升级滞后于 iOS 新系统特性（如 Live Activities / 通知审批快捷动作、硬件级 Secure Enclave 绑定、MetricKit 原生诊断）的长期维护税。
2. **用「上游契约 SSOT + 本地 SHA-256 锁（`contracts/`）」消除双端漂移**：
   - `contracts/tone-tokens.json`：Tone UI v1.3 (`TN-BRAND-111`) 唯一语义 Token 真源，通过确定性代码生成输出完整 `contracts/generated/ToneTokens.swift`（`NeutralScale`/`Elevation`/`Motion`/`Display P3`/`High Contrast`）并同步至 `Sources/ToneUI/Generated/ToneTokens.swift`；
   - `contracts/tone-ir-golden.json`：14 种 L1 Tone IR 积木、9 种图表、12 标准槽位、XSS 负样本及 `platforms` 移动端降级黄金校验向量；
   - `contracts/diagnostics-redaction-golden.json`：ADR-0009 跨端脱敏黄金向量（8 组）；
   - `contracts/upstream-lock.json`：锁定 `fdbase/fdbase` Commit SHA 与上述全部契约文件的 SHA-256。
3. **绝对无状态薄客户端定位（Zero Embedded Backend）**：
   - 与 `fdbase/desktop`（仅 Electron 薄壳 + 本地 Rust `edge/` 算力节点，零内嵌 PG）一脉相承，`fdbase/ios` **绝不内嵌 PostgreSQL、绝不内嵌 Docker/S3、绝不在手机端运行服务端云端插件代码**。所有业务真源留在客户私有化部署的 `fdbased` 控制面与 PG17 / S3 中。

```text
github.com/fdbase/ios
├── Package.swift                                # Swift 6 多目标 DAG（15 个库目标 + 15 组 Swift Testing）
├── FDBase.xcodeproj/                            # 极薄 iOS 宿主壳工程
├── App/                                         # @main 入口、Info.plist、PrivacyInfo.xcprivacy、AppIcon/LaunchBackground
├── Sources/ & Tests/ & UITests/                 # 15 个核心/设计系统/语音采集/垂直 Feature SwiftPM 目标与测试
├── docs/                                        # iOS 工程宪法、架构总纲、Tone UI 规范、DECISIONS.md 与 adr/
├── contracts/
│   ├── tone-tokens.json                         # 同步自 fdbase/fdbase:docs/contracts/mobile/
│   ├── tone-ir-golden.json                      # 同步自 fdbase/fdbase:docs/contracts/mobile/
│   ├── diagnostics-redaction-golden.json        # 同步自 fdbase/fdbase:docs/contracts/mobile/
│   ├── upstream-lock.json                       # 上游 fdbase/fdbase SHA + SHA-256 校验锁
│   └── generated/ToneTokens.swift               # 确定性生成的 Swift 6 Sendable Token 文件（禁止手改）
└── scripts/                                     # Swift Token Codegen、单测、宪法与仓内 CI 门禁（纯 stdlib）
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

1. **AI 协作频道与无头 Agent 运行（`ui-manifest` 动态发现 + 插件代理 + 宿主无头推理）**：
   - **能力发现与优雅降级**：客户端先从 `GET /api/v1/shell/bootstrap` 或 `GET /api/v1/extensions/ui-manifest` 检查 `extensions[]` / `capabilities` / `slots[]` 是否激活 `workspace-hub-chat`（`cap.workspace.hub-chat/v1`）。在未安装该插件的精简 `fde` 服务端上，客户端自动隐藏/优雅降级聊天入口（零硬编码旧内置 `/api/v1/conversations*` 轮询或报错）。
   - **发送消息与触发推理（`workspace-hub-chat` 代理）**：
     - 写入消息：`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages`（严格 anti-impersonation DTO，发送 `content_md`）→ 返回 `201 Created`（`Message`）；
     - 触发 AI 推理：`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/trigger-run`（`{ agent_slug, prompt }`，插件侧执行 DECISIONS #20 公开频道最小可见性交集守卫并调用宿主无头推理 API）→ 返回 `202 Accepted`（`{ run, visibility_scope, message }`）。
   - **订阅实时流**：`GET /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events`（等价别名 `/stream`），支持 `Last-Event-ID` 请求头或 `?after_seq=<seq>` 精确断点续传；
     - 覆盖 `workspace-hub-chat` 与流式事件枚举：`message.created`、`message.updated`、`message.retracted`、`agent.run.started`、`agent.run.completed`、`agent.run.failed`、`room.turn.started`、`room.turn.step`、`room.turn.completed`、`room.stopped`、`read.updated`、`thinking_delta`、`text_delta`、`tool_start`、`tool_end`、`auth_revoked`、`kill_switch`（L0 界面按《人机交互宪法》聚合为「已查阅 N 份资料」，原始工具名与耗时收拢入 L2 折叠层）。
   - **停止与宿主无头推理 API（Layer 1/2，零插件依赖）**：
     - 会话急停：`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/{stop,room-stop,abort}`；
     - 宿主无头 Agent 运行 API（`server/internal/api/agent/routes.go`，无论是否安装办公套件插件始终可用）：`POST /api/v1/agent/runs`、`GET /api/v1/agent/runs`、`GET /api/v1/agent/runs/{run_id}`、`POST /api/v1/agent/runs/{run_id}/cancel`。
2. **其他标准 SSE 端点**：
   - `GET /api/v1/auth/events`：账号/会话吊销实时推送；
   - `GET /api/v1/system/update/events`（管理员，支持 `Last-Event-ID`）：系统升级进度流；
   - `GET /api/v1/apps/{id}/logs?stream=1`（开发者 L2 视图）：构建/部署日志流。
3. **移动端 SSE 解析器与重连状态机（铁律 · `FDBNetworking`）**：
   - **WHATWG §9.2.6 分块 `Data` 扫描器（`SSEChunkScanner`）**：按原始字节块解析 `event:` / `data:` / `id:` / `retry:` 与 UTF-8 分片 / BOM / CRLF，强制 **1 MiB 单行防 OOM 守卫**（超限抛出 `413`），且 EOF 截断帧绝不误发射；
   - **45s 心跳空闲看门狗 & `NWPathMonitor` 代数唤醒**：连接建立即启动 `45s` 空闲看门狗防半开 Wi-Fi/5G 死链；结合单调递增的 `NetworkPathObserving.pathGeneration` 与原子 `waitForPathChange(since:)`，确保切网瞬间即使处于退避等待也能立即无丢唤醒重连；
   - 维护持久化 `lastEventSeq`；断网、切网或 App 切回前台时携带 `Last-Event-ID` + `?after_seq=` 无缝续传；指数退避 + 全抖动 `min(30s, 1s * 2^attempt) * random(0.5..1.0)`；
   - **确定性 4xx 止损与 401 单飞轮换**：区分 JSON `ProblemDetail` 404 与未挂载插件 404；收到 `401` 时经 `UnauthorizedCoordinator` 触发单飞令牌刷新/轮换，失败或收到 `403` / `event: auth_revoked` 立即止损并交由鉴权边界处理；
   - App 退入后台超过 OS 宽限期（iOS ~25s / Android Process Lifecycle `ON_STOP` 后延迟 15s）主动挂起 SSE，切回前台 100ms 内按 `after_seq` 增量补齐，兼顾省电与消息零丢失。

### 2.5 移动端分期域矩阵（MVP → V1 → V2，100% 对齐真实 OpenAPI）

| 阶段 | 核心业务域 | 真实 FDBase L2 API 路由 | 移动端产品职责 |
| :--- | :--- | :--- | :--- |
| **MVP（核心闭环）** | 接入、白标与壳层 | `GET /api/v1/capabilities`<br>`GET /api/v1/shell/bootstrap`<br>`GET /api/v1/brand`<br>`GET /api/v1/extensions/ui-manifest` | 多服务器管理、版本偏移检查、企业白标与个人皮肤加载、12 槽位与 L1 Tone IR 发现 |
| **MVP** | 认证与会话安全 | `POST /api/v1/auth/pair-codes/{preview,redeem}`<br>`POST /api/v1/auth/login`<br>`GET /api/v1/auth/oidc/{providers,{slug}/login,{slug}/callback}`<br>`POST /api/v1/auth/desktop/exchange`<br>`GET /api/v1/auth/events` · `POST /api/v1/auth/logout` | 扫码免密登录、OIDC PKCE、账号密码、设备会话管理与实时吊销 |
| **MVP** | AI 指挥中心与无头推理 / 协作频道 | **宿主无头推理（必选）**：`GET\|POST /api/v1/agent/runs` · `GET /api/v1/agent/runs/{run_id}` · `POST /api/v1/agent/runs/{run_id}/cancel`<br>**协作频道插件（按 `ui-manifest` 发现）**：`GET\|POST /api/v1/ext/routes/workspace-hub-chat/conversations`<br>`GET /api/v1/ext/routes/workspace-hub-chat/conversations/unread-summary`<br>`GET\|POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages`<br>`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/trigger-run`<br>`GET /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events`<br>`POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/{stop,read}` | 无头 Agent 推理与取消；已安装 `workspace-hub-chat` 时启用流式对话、群组频道与未读游标，未安装时在 `fde` 服务端优雅隐藏/降级 |
| **MVP** | HITL 人工审批总闸 | `GET /api/v1/approvals` · `GET /api/v1/approvals/count`<br>`GET /api/v1/approvals/inbox-summary`<br>`GET /api/v1/approvals/{id}` · `.../timeline`<br>`POST /api/v1/approvals/{id}/decide` · `/cancel`<br>`POST /api/v1/approvals/batch-decide` | 移动最高频刚需：L0–L3 高危动作差异预览、一键批准/拒绝与备注、时间线审计 |
| **MVP** | 空间、文件与全局检索 | `GET /api/v1/spaces` · `GET /api/v1/spaces/{slug}/tree`<br>`GET\|PUT /api/v1/spaces/{slug}/file`<br>`POST /api/v1/spaces/{slug}/uploads/{init,{upload_id}/complete}`<br>`GET /api/v1/search` · `GET /api/v1/resources/resolve` | 空间浏览、文档/图片只读预览与相册拍照直传（分片/预签名）、`fdb://` 统一门牌跳转、跨全库权限优先检索 |
| **V1（专业工作台）** | L1 Tone IR 原生积木 & 本体行动 | `POST /api/v1/ontology/spaces/{slug}/namespaces/{ns}/objects/{type}/query`<br>`GET /api/v1/ontology/spaces/{slug}/namespaces/{ns}/objects/{type}/{id}`<br>`POST /api/v1/ontology/spaces/{slug}/namespaces/{ns}/actions/{action}/execute`<br>`GET /api/v1/ontology/spaces/{slug}/actions/executions`<br>`GET /api/v1/dashboard/{overview,brief,widgets}` | 完整渲染全部 **14 种 L1 Tone IR 积木 + 9 种原生图表**，直绑 `ontology://` 对象（自动处理 PSP 掩码 `••••`）与 `action://` 行动（含 Dry-Run 模拟与 HITL 审批跳转） |
| **V1** | 多维表移动视图 | `GET /api/v1/spaces/{slug}/tables`<br>`GET /api/v1/tables/{id}`<br>`POST /api/v1/tables/{id}/records/query`<br>`GET\|POST\|PATCH\|DELETE /api/v1/tables/{id}/records/{record_id}`<br>`GET /api/v1/spaces/{slug}/preview/sheet` | 卡片流/列表式多维表查阅、单条记录编辑、扫码录入与电子表格只读分页预览 |
| **V1** | 语音会议与移动端录音（`FDBVoiceCapture` + 插件发现） | 按 `ui-manifest` 发现 `workspace-meetings` 代理路由：`/api/v1/ext/routes/workspace-meetings/*`（5 条会议采集端点）<br>两步受控票据直传：`scoped-ticket` → `PUT /api/v1/ext/vfs-stream/{ticket}`（SHA-256 校验，ADR-0011 + DECISIONS #26） | 原生 `AVAudioEngine` 语音处理采集 + 无锁 Swift 6 Atomics `SPSCAudioRingBuffer` + `Accelerate/vDSP` 向量化 VAD/音频指纹 + 端侧 `SFSpeechRecognizer` 实时转写预览；按 `serverId` 隔离本地 WAV 分片并抗来电/路由切换中断与断点续传；未安装插件时优雅降级 |
| **V2（全场景协同）** | 日历、项目（插件代理）与核心协作/运维 | **插件代理（`ui-manifest` + Tone IR）**：`/api/v1/ext/routes/workspace-calendar/*` · `/api/v1/ext/routes/workspace-projects/*` · `/api/v1/ext/routes/ext-pm/*`<br>**核心宿主**：`GET /api/v1/collab/mentions` · `GET\|POST /api/v1/spaces/{slug}/comments`<br>`GET /api/v1/dashboard/governance-health` · `GET /api/v1/system/info` · `POST /api/v1/workflows/{id}/trigger` | 日程空档、项目/PM 里程碑均通过扩展代理与 L1 Tone IR 消费；保留核心 @提及、评论、只读健康总览与工作流触发 |

---

## 3. 安全、隐私与数据主权红线（不可妥协）

1. **零内嵌服务端与零静态代码执行**：
   - 客户端永不内嵌 PG17 / Docker / S3；
   - 严禁下载并执行任何远程 JS/DEX/Mach-O 补丁；云端插件在移动端仅通过 **L1 声明式 Tone IR（JSON）** 原生渲染，且每份载荷必须经过与 `pkg/extsdk/tone_ir.go` 等价的强校验器（白名单 14 积木 + 9 图表 + `fld_*` + `ontology://`/`action://` + `depth ≤ 16` + `count ≤ 200` + `size ≤ 512 KiB` + 零 XSS 键值扫描）。
2. **硬件级凭据隔离与物理分槽（Keychain / Keystore · [ADR-0002](adr/ADR-0002-keychain-trust-session-split-and-private-ca-pinning.md)）**：
   - **iOS 物理双槽隔离**：将短期认证凭据（`fdbase.session.<serverID>`）与长期 TLS SPKI 信任锚点（`fdbase.trust.<serverID>`）物理拆分为独立 Keychain 槽位，均采用 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`（严禁同步至 iCloud Keychain）。`KeychainStore.clearServer(_:)`、临时会话过期/远端会话吊销（`FDBAppShellRouter.handleSessionExpired`）与损坏会话清理仅擦除 `fdbase.session.<serverID>`，绝不降级已钉扎的 TOFU 信任保护；仅在显式完整退出/移除工作区（`FDBAppShellRouter.handleLoggedOut`）或手动重置信任时，才通过 `AppContainer.evictSPKIPins(for:)`（调用 `spkiPinningDelegate.clearPins(for:)`）或 `KeychainStore.clearTrustPins(for:)` / `KeychainStore.deleteServerCompletely(_:)` 一并清除 `fdbase.trust.<serverID>`。`BiometricAuthHelper` 采用 **fail-closed** 策略（任何生物识别异常、取消或锁定均拒绝放行）。
   - **Android**：使用 Android Keystore（优先 StrongBox / TEE 硬件背书 AES-256-GCM 密钥）加密凭据存储，禁用 `android:allowBackup="true"` 及云端 Auto Backup 导出凭据与缓存库，敏感审批/密钥页按租户策略支持 `FLAG_SECURE` 防截屏。
   - **按 `serverId` 严格物理隔离**：不同 FDBase 实例的 Token、缓存数据库、WAV 音频分片与文件预览沙箱目录严格分桶，切服时内存状态全量清零。
3. **传输安全与私有局域网 TLS / 私有 CA `SecTrust` 锚定（[ADR-0002](adr/ADR-0002-keychain-trust-session-split-and-private-ca-pinning.md)）**：
   - 公网实例强制 HTTPS（TLS 1.2+），拒绝明文 HTTP；
   - 企业内网自签证书或私有 CA 场景：严禁「全局关闭证书校验（`TrustAllCerts`）」！采用 **TOFU + 真实 `SecTrust` 密码学评估**：
     - 钉扎按规范化 `(host, port)` 索引（完整支持 RFC 3986 IPv6 方括号规范化）；
     - 叶证书匹配（`chain[0]`）强制校验有效期与 `SecPolicyCreateSSL(true, host)` SAN 主机名匹配；
     - 私有 CA / 中间证书匹配（`chain[1...]`）调用 `SecTrustSetAnchorCertificates` + `SecTrustSetAnchorCertificatesOnly(_, true)` + `SecPolicyCreateSSL(true, host)` 并经 `SecTrustEvaluateWithError` 校验完整签名链与叶证书 SAN，指纹漂移立即硬阻断并告警。
   - **仅在明确开发调试模式且指向本机回环（`127.0.0.1` / `10.0.2.2`）时**允许明文连接，Release 构建编译期剥离明文放行开关。
4. **离线优先读缓存（零依赖 SQLite WAL + FTS5）vs 服务端强权威写入（[ADR-0001](adr/ADR-0001-zero-dependency-sqlite-wal-fts5.md)）**：
   - **零依赖 C `sqlite3` `1W+3R` WAL 池与 FTS5 检索**：每个 `serverId` 拥有独立加密保护（`SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION`）的 SQLite WAL 库，由专用 `DispatchSerialQueue` 自定义 `SerialExecutor` 隔离单写连接（`1W`）与 3 并发只读连接池（`3R`），配 **32 项 LRU 预编译语句缓存**、`4 MiB` `journal_size_limit`、`64 MiB` 磁盘配额淘汰，以及内置 **SQLite FTS5**（英文前缀 + CJK 短语 `<1ms` 离线全文搜索）。
   - **同库原子 Outbox 与服务端强权威写入**：
     - 普通草稿（未发出的聊天输入、会议录音音频分片、已读游标合并 `mark_read_outbox`）写入同库原子 Outbox 表，强制 RFC 4122 UUID `idempotencyKey`、指数退避、死信上限与 `409 Conflict` 冲突上报；
     - **所有高危与治理写入（HITL `approvals/{id}/decide`、Ontology `actions/{type}/execute`、权限/会话变更）严禁离线乐观假成功**，必须实时在线获得服务端 2xx 审计回执后才变更 UI 终态，并携带幂等键防弱网重复提交；
     - 离线只读态下统一遵循《人机交互宪法》：仅在断网时于顶栏温和提示「当前离线，已显示缓存内容」，网络恢复正常即自动静默消失（严禁常驻「在线」绿点自夸条）。
5. **L2 iframe / `trusted_esm` 槽位移动端优雅降级（`ADR-0005 §2.4`）**：
   - `GET /api/v1/extensions/ui-manifest` 返回的每个槽位支持动态 `tone_ir_endpoint` 拉取、`meta.mobile_fallback.mode` 移动端降级策略以及 `trusted_esm` / `l2_iframe` / `l3_iframe` 渲染分层；
   - 若非 L1 / `trusted_esm` 槽位未声明 `meta.platforms` 或不含 `"mobile"`，按 `meta.mobile_fallback.mode` 执行确定性降级：`"tone_ir_compact"`（`MobileFallbackMode.toneIRCompact`，定义于 `Sources/FDBCore/Models/UIManifestModels.swift` 并由 `Sources/ToneIR/Manifest/SlotDegrader.swift` 处理，非独立槽位载荷字段）将槽位路由至声明的 `tone_ir_endpoint`、内嵌 `meta.tone_ir` 或默认回退路径 `/api/v1/ext/routes/<slug>/mobile/summary` 原生渲染；`"hide"` 直接隐藏入口；`"summary_card"` 渲染原生 Tone 摘要卡片并附安全外链按钮（调用系统浏览器 `SFSafariViewController` / Custom Tabs 打开，且 `entry_url` 必须通过 `allowed_entry_origins` 白名单校验，拒绝 `javascript:`/`data:`/`http:`/`..` 路径穿越）；
   - 即使某 L2 槽位显式声明支持 `"mobile"`，也禁止授予其宿主 Token 访问权，仅允许隔离的零特权视图承载。
6. **全栈错误人话边界（Error-to-Human Boundary）**：
   - 移动端 HTTP 层统一解析 RFC 9457 `application/problem+json`（含 `code`、`status`、`detail` 与 Huma 422 字段级 `errors[]`），通过中央 `HumanErrorPresenter` 映射为本地化 L0 人话与可恢复动作；
   - **绝对红线**：严禁将原始 `Throwable.message`、`NSError.localizedDescription`、`HTTP 500` 或 Go 原文错误直出到 Toast / Alert / 页面正文；原始诊断信息仅收纳于可折叠的 L2「查看技术详情 / 复制诊断信息」披露区。

---

## 4. 与上游 `fdbase/fdbase` 的契约同步与 CI/CD 流水线

为确保 `fdbase/ios` 独立高频发版且永远不与 `fdbase/fdbase` 发生协议或设计漂移，CI 设立 4 条硬门禁：

1. **上游契约 SSOT 锁校验（`contracts/upstream-lock.json`）**：
   - 锁定上游 `fdbase/fdbase:docs/contracts/mobile/` 的 Commit SHA 与每个契约文件的 SHA-256；每次 PR 与 Push 由 `scripts/check-ios-repo.py` 强制校验零漂移。
2. **Tone IR & Diagnostics 黄金向量测试（`contracts/tone-ir-golden.json`、`contracts/diagnostics-redaction-golden.json`）**：
   - iOS Swift Testing 在每次 PR 上必须用与上游一致的黄金契约跑绿：
     - 14 种合法积木 + 9 种合法图表全量解析通过；
     - 全部 9 类安全负样本（XSS / 非 `fld_*` / 非法 `ontology://` / 非法 `action://` / 非法 `chart_type` / 非法 `paper_size`）100% 拒绝；
     - `ui-manifest` 移动端 `platforms` 降级用例与 8 组 ADR-0009 脱敏黄金向量 100% 通过。
3. **Tone UI v1.3 Token Codegen & 静态设计门禁（`TONE-IOS-001..012`）**：
   - 从 `contracts/tone-tokens.json` 生成 `contracts/generated/ToneTokens.swift` 并同步至 `Sources/ToneUI/Generated/ToneTokens.swift`，执行 `--check` 零漂移校验（禁止手改生成文件）；
   - 运行 `scripts/check-ios-constitution.py` 静态规则扫描：拦截硬编码颜色、`< 12pt` 字号、静息无限动画、非媒体玻璃效果、L0 黑话与原始报错直透。
4. **纯原生 iOS 独立构建与分发**：
   - `swift test --disable-index-store --parallel -Xswiftc -warnings-as-errors` + `xcodebuild build`（Swift 6 Strict Concurrency + Warnings-as-Errors）→ 签名 `.ipa`（TestFlight + App Store / 企业内网 MDM 分发）。
