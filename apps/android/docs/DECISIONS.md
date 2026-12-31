# FDBase Android 架构决策记录（ADR）

> 本文档记录 `github.com/fdbase/android` 在 23-module 纯原生演进过程中的关键架构拍板，作为 [MOBILE_ARCHITECTURE.md](MOBILE_ARCHITECTURE.md) 与 [ANDROID_CONSTITUTION.md](ANDROID_CONSTITUTION.md) 的决策真源补充。

## ADR-001：端侧语音采集 1B Stage 3B 代理 + VFS 二进制上传与壳层挂载

- **状态**：已采纳并落地（`:core:voicecapture` + `:feature:voicecapture` + `:app` 壳层挂载）
- **背景**：移动端语音会议录制需兼容精简 `fde` 服务端与已安装 `workspace-meetings` 插件的完整工作区，同时抵抗来电中断、切后台、弱网断连与账号切换，且绝不可硬编码遗留内置会议路径。
- **决策**：
  1. **能力发现与 Stage 3B 代理**：先经 `/api/v1/extensions/ui-manifest` 发现 `workspace-meetings` 能力，再统一走控制面扩展代理 `/api/v1/ext/routes/workspace-meetings/*` 完成采集会话创建、音频归档与转写触发；未安装插件时客户端优雅隐藏/降级。
  2. **VFS 二进制分片上传**：采集音频本地落盘并经空间 VFS 标准接口（`POST /api/v1/spaces/{slug}/uploads/init` → 二进制流式上传 → `complete`）断点续传，上传完成后再关联至目标空间与会议纪要。
  3. **壳层与系统事件闭环**：`:core:voicecapture` 内置 `PhoneCallStateObserver` 监听系统通话状态自动暂停/保护录音；`:feature:voicecapture` 挂载至 `FdbNavKey.VoiceCapture`，切服或登出时由 `FdbServerRegistry.abortActiveVoiceCapture(...)` 原子中止并清理上下文。
- **后果**：零第三方录音 SDK 依赖、零跨 Feature 耦合，且在弱网与多服务器切换下保持数据归属严格隔离。

## ADR-002：Wave 2B 全仓 Hilt KSP + Navigation 3 + 会话级 `SessionScopedViewModelStoreHost` 跨账号隔离

- **状态**：已采纳并落地（`:app` + 全部 7 个 `:feature:*`）
- **背景**：企业用户经常在同一台 Android 设备上切换多个 FDBase 私有化服务器或触发 401/SSE 实时吊销。若 Feature `ViewModel` 挂在 Activity 级 `ViewModelStore` 或采用手写 `remember` 构造，切换账号或登出后极易发生跨账号内存状态泄漏与后台协程残留。
- **决策**：
  1. **全仓 Hilt KSP（零 KAPT）**：全部 7 个 `:feature:*` ViewModel 与后台 `WorkManager` Outbox Worker（`@HiltWorker`）统一通过 Hilt KSP 注入；禁用 KAPT，保持 K2 增量编译速度。
  2. **Jetpack Navigation 3 强类型单一返回栈**：采用 `androidx.navigation3`（`rememberNavBackStack` + `NavDisplay` + `EntryProvider` + `@Serializable sealed interface FdbNavKey : NavKey`），配合 `AuthenticatedShell` 的 `BoxWithConstraints` 在 `>= 600.dp` 平板/折叠屏视口自动将底部 `ToneBottomBar` 切换为左侧 `ToneNavigationRail`。
  3. **物理会话隔离（`SessionScopedViewModelStoreHost`）**：为每个 `serverId` 维护独立的 `ViewModelStore` 与单调递增 `sessionEpoch`，通过 `key(server.id, sessionHandle.epoch)` + `CompositionLocalProvider(LocalViewModelStoreOwner provides sessionHandle.owner)` 包裹 `AuthenticatedShell`。登出、切服或收到 `401` / `auth_revoked` 时调用 `clearSession(serverId)` 立即物理销毁全部会话级 `ViewModel` 与 Nav3 Entry `ViewModel`。
- **后果**：消除手工依赖装配与跨账号状态串味风险，实现可单测验证的确定性会话清零。

## ADR-003：3B 诊断与崩溃默认关闭双通道路由

- **状态**：已采纳并落地（`:core:diagnostics` + `:feature:settings` + `FdbShellApp`）
- **背景**：企业私有化客户对数据主权与隐私合规要求极高，任何未获授权的遥测上报或含凭据/本地路径的崩溃日志外泄均属不可接受红线。
- **决策**：
  1. **严格默认关闭（Opt-in Only）**：`consentConfirmed`、`telemetryEnabled`、`crashReportingEnabled` 默认全部为 `false`；未确认同意前，应用冷启动与运行期**严禁发送任何遥测或崩溃请求**。
  2. **双通道路由与确定性脱敏**：遵循上游 `contracts/diagnostics-redaction-golden.json` 脱敏契约（自动剥离 Bearer Token、Cookie、私钥、工作站路径与敏感 Query 参数），并支持按企业配置在「当前私有 FDBase 实例通道」与「官方脱敏诊断通道」间显式路由。
  3. **次日冷静恢复确认**：`FDBCrashHandler` 捕获未处理异常与历史进程退出（`ApplicationExitInfo`）后仅本地落盘待确认队列；下次启动仅在已开启崩溃上报时以克制的 `ToneBottomSheet` 展示，允许用户展开 `ToneL2Disclosure` 预览完整脱敏 JSON 后自主选择「发送报告」或「忽略」。
- **后果**：满足企业级零静默外传合规要求，同时提供透明可审计的端侧排障闭环。

## ADR-004：Wave 3C 23-Module DAG、Roborazzi 截图回归与 `play`/`foss` 双轨零内容泄漏推送

- **状态**：已采纳并落地（`:baselineprofile` + `:benchmark` + `:core:tone` / `:core:toneir` / `:app` Roborazzi + `play`/`foss` Product Flavors + `.github/workflows/release.yml`）
- **背景**：M3 生产发布前需要完成三重收口：（1）将 Tone UI v1.3 原语、全部 14 种 L1 Tone IR 积木 + 9 种图表以及核心 Feature 屏幕纳入 CI 无模拟器截图回归；（2）补齐 ART Baseline Profile 与 Macrobenchmark 性能门禁模块；（3）为企业私有化/开源用户提供 100% 零 GMS 依赖的 `foss` 变体，同时确保任何第三方推送通道绝不承载业务正文。
- **决策**：
  1. **Roborazzi 跨平台视觉回归**：在 `:core:tone`、`:core:toneir`、`:app` 接入 `io.github.takahirom.roborazzi` + `@GraphicsMode(NATIVE)` + `CompareOptions(changeThreshold = 0.03f)`，固化 Light / Dark / `fontScale = 1.5f` 共 24 张黄金 PNG，并纳入 `ubuntu-latest` CI 门禁。
  2. **23-Module DAG 扩展与性能预算**：新增 `com.android.test` 模块 `:baselineprofile`（`BaselineProfileGenerator`）与 `:benchmark`（`ColdStartAndFrameBenchmark`，锁定 TTID `< 400ms`、掉帧 `< 1%`），并在 `:app` 接入 `androidx.profileinstaller` 与静态 `app/src/main/baseline-prof.txt`。
  3. **`play` / `foss` 双轨零内容泄漏推送与安全发版**：配置 `flavorDimensions += "distribution"`（`play` 对接 FCM、`foss` 对接 UnifiedPush 且零 GMS/Firebase 依赖）；`PushPayloadSanitizer` 仅白名单放行 `eventId`、`kind`、`serverId`、`targetRoute`，彻底剥离正文/标题/凭据；`release.yml` 通过环境变量安全解码签名密钥并强制双变体 Release APK `<= 18 MiB` 与 `SHA256SUMS.txt` 校验。
- **后果**：形成涵盖视觉、性能、包体、架构宪法与零内容泄漏推送的端到端生产发版闭环，同时保持开源 `foss` 与商业 `play` 轨道完全可独立构建与审计。
