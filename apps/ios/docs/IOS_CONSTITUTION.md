# FDBase iOS 原生客户端最佳实践与工程宪法（IOS Constitution · v1.1）

> **适用范围**：`github.com/fdbase/ios` 仓库根目录下全部代码、SwiftPM 本地多目标包、Xcode 工程壳、CI 门禁与发版流水线。
> **上位真源**：严格对齐 FDBase 主仓 `docs/DECISIONS.md`（独立纯原生 `fdbase/ios` 与 `fdbase/android` 拓扑及上游契约 SSOT 锁）、`docs/FRONTEND_DESIGN_PRINCIPLES.md`（HCI v2.0 三层信息披露、受控人话词表与中央错误翻译）、**Tone UI v1.3（`TN-BRAND-111`）**，以及本仓契约 `docs/MOBILE_ARCHITECTURE.md`、`docs/TONE_UI_MOBILE_SPEC.md`、`contracts/tone-tokens.json`、`contracts/tone-ir-golden.json`、`contracts/diagnostics-redaction-golden.json`、`contracts/upstream-lock.json`。
> **执行对象**：面向人类 iOS 工程师与 AI 编程 Agent 的**可执行工程宪法**。凡与本宪法硬红线冲突的 PR 或生成代码，CI 与独立审查必须一票否决。

---

## 1. 核心定位与 7 条不可逾越红线

### 1.1 产品与架构定位

FDBase iOS 客户端是 `github.com/fdbase/ios` 独立仓库中与 `github.com/fdbase/android` 严格对称的 **100% 纯原生移动终端**：
- **纯原生体验**：基于 **Swift 6 + SwiftUI** 构建，充分发挥 Apple Silicon、ProMotion 120Hz、Apple Swift Charts、Display P3 宽色域、Keychain/Secure Enclave、FaceID/TouchID 与系统无障碍能力；**拒绝任何跨端渲染桥接（React Native / Flutter / KMP UI）或整站 `WKWebView` 套壳**。
- **纯 L2 协议消费者**：严格遵循 ADR-0005，只消费 FDBase 服务端标准 **L2 OpenAPI 3.1 + SSE + `ui-manifest` + 14 种 L1 Tone IR 积木 / 9 种图表 + `fdb://` 规范深链**。云端插件 100% 全端通用，客户端永不下载或执行插件二进制/任意 JS 脚本。
- **Tone UI v1.3 原生秩序**：拥有独立且克制的建筑中性美学，既不妥协为“通用系统默认蓝表单”，也不盲目套用满屏 Liquid Glass / 毛玻璃破坏阅读清晰度与 90/9/1 视觉层级。

### 1.2 7 条不可逾越红线（Hard Redlines）

| # | 红线 | 强制要求 | 违例判定 / 门禁 |
| :-: | :--- | :--- | :--- |
| **R1** | **纯原生 Swift 6 + SwiftUI** | 100% Swift 6 + SwiftUI 编写界面与业务；仅在系统底层无 SwiftUI 原生接口（如 `ASWebAuthenticationSession`、`URLSessionDelegate`、`LAContext`、`UIKeyCommand`/复杂媒体预览）时使用最小化隔离桥接。 | 禁止引入 React Native、Flutter、Cordova、Capacitor、KMP UI 或用 `WKWebView` 承载主工作台页面。 |
| **R2** | **Swift 6 严格并发零数据竞争** | 全仓启用 Swift 6 语言模式与 `StrictConcurrency = complete`（编译警告即错误）。跨并发边界数据必须为不可变 `Sendable` 值类型或 `actor` 隔离。 | 禁止在未经架构注释审批的情况下滥用 `@unchecked Sendable`、`nonisolated(unsafe)` 或无结构化生命周期的 `Task.detached`。 |
| **R3** | **零内嵌服务端与重型运行时** | 移动端定位为轻客户端 + 受控离线缓存；严禁内嵌 PostgreSQL、Docker、Go `fdbased`、Rust `fdbase-edge` 守护进程或大型本地 Office 渲染/编辑引擎。 | 依赖清单审计；App 主体 IPA 体积超预算（`> 25 MB`）或引入数据库服务端二进制即阻断。 |
| **R4** | **纯 Tone UI v1.3 视觉与零玻璃滥用** | 100% 消费由 `contracts/tone-tokens.json` 自动生成的 `ToneTokens.swift`；坚守 **90/9/1 色彩比例**与**实底优先（Solid-First）**。 | 禁止裸用 `Color.blue` / `Color.accentColor` / `.tint(.blue)`、禁止硬编码 `Color(red:/hex:)`、禁止在非媒体卡片/栏位/按钮上滥用 `.glassEffect()` 或 `.ultraThinMaterial`（`TONE-IOS-001..004`）。 |
| **R5** | **零 Feature 横向依赖** | 10 个垂直业务 Feature SwiftPM 包彼此物理隔离，仅允许经由 `FDBCore` 的 `fdb://` 路由契约与 `App` 壳组合导航，对齐主仓 L3 积木隔离原则。 | `Package.swift` 物理封死 + CI 依赖图 DAG 扫描（`TONE-IOS-010`），任何 `Features/A` 导入 `Features/B` 立即失败。 |
| **R6** | **Keychain 零明文凭据与零泄密** | Access Token、Refresh Token、Session Ticket、设备私钥、SPKI Pin 仅允许存于系统 **Keychain**（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`）。 | 禁止使用 `UserDefaults`、Plist、明文 SQLite 存凭据；禁止 `print()`、`NSLog()` 或 `OSLog(.public)` 输出 Token/Cookie/PII（`TONE-IOS-007`、`TONE-IOS-008`）。 |
| **R7** | **零裸错误与零生产强解包** | 任何 L0 界面严禁透出 `error.localizedDescription`、HTTP 状态码拼接、原始 URL/IP/端口、`slug`/`UUID` 或技术黑话（严格遵守 HCI v2.0 `HumanError` 与 L0/L1/L2 分层）；生产代码零崩溃式强解包。 | 禁止在非测试目标使用 `!` 强解包、`try!`、`as!`、`fatalError()`（`TONE-IOS-006`）；禁止将 `error.localizedDescription` 直接传入 UI 文本/Toast/Alert（`TONE-IOS-009`）。 |

---

## 2. 工具链与基线版本选型

### 2.1 本机实测与 CI 工具链基线

本宪法锚定已验证的本地 Apple 开发工具链，确保所有 Swift 6 特性与模拟器回归均可直接实弹执行：

| 工具项 | 已验证基线版本 | 说明与约束 |
| :--- | :--- | :--- |
| **Xcode** | `Xcode 27.3`（`Build 27C47`） | 支持 iOS 27 SDK；CI `macos-latest` 选择对应或最新稳定 Xcode 27.x 镜像 |
| **Swift 工具链** | `Apple Swift 6.4.4` | 全包声明 `swift-tools-version: 6.0`（或随工程统一升至 `6.2`），开启 Swift 6 语言模式 |
| **验证模拟器** | `iOS 27.2` · `iPhone 17` | 本地单测、快照回归（`swift-snapshot-testing`）与真实 `fdbased` E2E 的标准基准设备 |
| **最低部署目标** | **首选 `iOS 18.0+`**（可按需下探 `iOS 17.0+`） | 彻底告别 `ObservableObject` / `@Published` / `NavigationView` 历史包袱；原生获得 `@Observable`、`.clipShape(.rect(cornerRadius:, style: .continuous))`、`NavigationStack`、Swift Charts 饼/环形图（`SectorMark`）与 Swift Testing |
| **代码规范工具** | `SwiftLint` + `SwiftFormat` | 仓库根 `ios/.swiftlint.yml` 与 `ios/.swiftformat` 版本锁定，接入预提交与 CI 门禁 |

### 2.2 Swift 6 并发配置策略（分层启用，拒绝一刀切）

结合 Swift 6.2+ / 6.4 的 **Approachable Concurrency（SE-0466 Default Actor Isolation + SE-0461 `NonisolatedNonsendingByDefault`）**，按模块职责实行双轨并发策略：

1. **UI 与 Feature 层（`App`、`ToneUI`、`ToneIR`、`Features/*`）**：
   - 在 `Package.swift` 中显式配置 `.defaultIsolation(MainActor.self)` 与 `.enableUpcomingFeature("NonisolatedNonsendingByDefault")`。
   - 所有 `@Observable` ViewModel、SwiftUI View 与 UI 辅助类型自动获得编译期 `@MainActor` 隔离保证，彻底消除样板标注；重 CPU 计算（如大文档解析、图表数据聚合）显式标记 `nonisolated` 或移交后台 `actor`。
2. **核心协议与数据层（`FDBCore`、`FDBNetworking`、`FDBSecurity`、`FDBPersistence`）**：
   - 保持默认 **`nonisolated`**（不套 `MainActor` 默认隔离），避免网络解码、SSE 字节流解析、SQLite 读写与证书哈希意外挤占主线程。
   - 全部 DTO / Domain Model 为不可变 `struct: Sendable, Codable, Equatable, Hashable`；有状态连接/存储封装在 `actor` 内。

### 2.3 本地 SwiftPM 多包 + 极薄声明式 App 壳（AI 多 Agent 零冲突架构）

多 AI Agent 与多人并发修改传统单体 `.xcodeproj` 时，`project.pbxproj` 的 UUID 冲突是头号效率杀手。FDBase iOS 强制采用 **Local SwiftPM Workspace + 声明式薄 App 壳**：
- **98% 代码留在本地 SwiftPM 包（`ios/Packages/`）**：目录即源码，增删 `.swift` 文件零 `.pbxproj` 改动；任意模块支持 `swift test --package-path ios/Packages/<Pkg>` 毫秒级独立编译与测试。
- **App 壳极薄且声明式生成**：`ios/App/project.yml`（采用 **XcodeGen**，轻量零常驻依赖，适合开源仓与 AI 生成）声明式生成 `FDBase.xcodeproj`；`FDBase.xcodeproj` 仅作为构建产物由 `xcodegen generate` 生成（`.gitignore` 忽略或只提交极小稳定模板），彻底消灭 `.pbxproj` 合并冲突。
- **集中依赖锁定**：第三方依赖仅允许在受控 `Package.swift` 中固定精确版本范围并提交 `Package.resolved`（零未锁定 `branch: "main"`）。

---

## 3. SwiftPM 模块分层架构（AI-Native 零撞车 DAG）

### 3.1 精确包目录树

本仓根目录结构与姊妹仓 `fdbase/android`（`core/*` + `feature/*`）保持一一对应的语义镜像，降低跨端协作与 AI 检索成本：

```text
.
├── Package.swift                             # 根单一 Swift 6 多目标 Package（15 个库目标 + 15 组 Swift Testing）
├── FDBase.xcodeproj/                         # 极薄 Xcode iOS 宿主壳工程（引用本地 Package.swift）
├── App/                                      # 极薄宿主壳（@main FDBaseApp、Info.plist、PrivacyInfo.xcprivacy、Assets.xcassets）
├── Sources/
│   ├── ToneUI/                               # [Layer 0] Tone UI v1.3 原生设计系统（零业务逻辑）
│   │   ├── Generated/ToneTokens.swift        # 由 contracts/tone-tokens.json 自动生成（只读禁止手改）
│   │   ├── Theme/ToneTheme.swift             # EnvironmentKey + BrandPalette 运行时白标/个人皮肤覆盖
│   │   ├── Motion/ToneMotion.swift           # 5 档物理弹簧 + accessibilityReduceMotion 护栏
│   │   ├── Geometry/ToneShapes.swift         # G² 连续圆角、同心圆角、Pill 胶囊
│   │   ├── Components/                       # ToneButton, ToneCard, ToneTextField, ToneMarkdownParser/View, ToneMediaPreview 等
│   │   └── Surface/ToneChrome.swift          # 实底导航栏/底栏与 .toneGlassMedia（仅媒体浮层）
│   ├── FDBCore/                              # [Layer 0] 零 UI 框架依赖的纯领域核心（Swift Foundation）
│   │   ├── Errors/HumanError.swift           # 中央错误边界：RFC 9457 + Huma 422 字段级人话翻译 + 15 规则诊断脱敏
│   │   ├── Models/                           # Sendable 领域模型（含 UIManifestModels / MobileFallbackMode 等）
│   │   ├── Routing/FDBDeepLink.swift         # 规范 fdb:// URI 解析与校验（防开放重定向/恶意参数）
│   │   ├── Formatting/HumanFormat.swift      # 人话格式化（时间、Cron、状态枚举、实体类型，零机器点号串烧）
│   │   └── Protocols/                        # Repository / Client / Auth / Persistence 抽象协议
│   ├── FDBSecurity/                          # [Layer 1] 安全基础设施（依赖 FDBCore）
│   │   ├── KeychainStore.swift               # Keychain session/trust 物理双槽（clearServer / clearTrustPins / deleteServerCompletely）
│   │   ├── OIDCAuthenticator.swift           # 单飞 ASWebAuthenticationSession + PKCE (S256)
│   │   ├── SPKIPinningDelegate.swift         # 真实 SecTrust 私有 CA 锚定与规范化 (host, port) 公钥钉扎
│   │   ├── BiometricAuthHelper.swift         # Fail-Closed 生物识别护栏
│   │   └── SafeLogger.swift                  # OSLog Logger 封装（17 规则预编译脱敏，默认 .private）
│   ├── FDBNetworking/                        # [Layer 1] L2 协议客户端与原生 SSE（依赖 FDBCore, FDBSecurity）
│   │   ├── URLSessionFDBAPIClient.swift      # 纯 URLSession L2 客户端、Capabilities 握手、401 单飞轮换、RFC 9457 解码
│   │   └── URLSessionSSEClient.swift         # WHATWG §9.2.6 SSEChunkScanner + 45s 看门狗 + NWPathMonitor 唤醒
│   ├── FDBPersistence/                       # [Layer 1] 零依赖 C sqlite3 1W+3R WAL 池、FTS5 与原子 Outbox（依赖 FDBCore，见 ADR-0001）
│   │   ├── SQLiteConnection.swift            # 零第三方依赖 C sqlite3 + 32 项 LRU 预编译语句缓存 + 1W+3R WAL 读池
│   │   ├── DatabaseMigrator.swift            # 确定性 v1/v2 迁移 + 内置 SQLite FTS5 (offline_search_fts)
│   │   ├── SQLiteOfflineCacheStore.swift     # 专用 DispatchSerialQueue SerialExecutor + 每服独立库 + 64 MiB 配额
│   │   └── OutboxGuard.swift                 # 同库原子 Outbox（RFC 4122 UUID + 退避 + 409 冲突 + mark_read 合并）
│   ├── FDBDiagnostics/                       # [Layer 1] Opt-in ADR-0009 MetricKit 崩溃环与 8 类预编译正则脱敏（DiagnosticsRedactor：16 规则）
│   ├── FDBVoiceCapture/                      # [Layer 1] AVAudioEngine + 无锁 SPSCAudioRingBuffer + vDSP + SFSpeechRecognizer + VFS WAV 直传
│   ├── ToneIR/                               # [Layer 2] L1 Tone IR 原生渲染引擎（依赖 ToneUI, FDBCore）
│   │   ├── Schema/ToneIRValidator.swift      # tone.blocks/v1 解析 + 深度<=16/节点<=200/fld_*/XSS 校验与 128 项 Hashable 记忆缓存
│   │   ├── Blocks/                           # 14 种标准积木原生 SwiftUI 渲染器
│   │   ├── Charts/                           # 9 种图表（Swift Charts 优先 + Canvas/Shape + ToneChartLTTB 降采样）
│   │   └── Manifest/SlotDegrader.swift       # ui-manifest platforms / mobile_fallback（tone_ir_compact / summary_card / hide）降级器
│   ├── FeatureOnboarding/                    # [Layer 3 · 6 个现役垂直 Feature 目标，彼此严格零依赖]
│   ├── FeatureHub/                           # 个人指挥中心 / 今日待办 / 静默健康状态聚合
│   ├── FeatureChat/                          # AI 对话、120Hz StreamingTurnBuffer、SSE 流式输出与过程轨迹
│   ├── FeatureApprovals/                     # HITL 审批列表与一键决策（ApprovalActionCard + DiffReviewBlock）
│   ├── FeatureSpaces/                        # 空间切换、动态 ui-manifest 槽位渲染、文件/预览与成员概览
│   ├── FeatureSettings/                      # 日常管理（主题/账号/通知/离线缓存）+ L2 折叠诊断与服务器管理
│   │                                         # （注：M2 规划扩展 Feature 目标 KB / Tables / Calendar / Ontology 见第 7.2 节路线图）
│   └── FDBAppShell/                          # [Layer 4] 极薄组装根（AppContainer、FDBAppRootView / FDBAppShellRouter、fdb:// 路由）
├── Tests/ & UITests/                         # 15 组 Swift Testing 契约单测与 Simulator UI 测试
└── scripts/                                  # generate-tone-tokens.py、check-ios-constitution.py（DAG + TONE-IOS-001..012）、check-ios-repo.py
```

### 3.2 严格单向依赖铁律（DAG）

```mermaid
flowchart TD
    App["FDBAppShell + App (Layer 4 · 薄宿主壳与 Composition Root)"]
    F1["Layer 3 现役 Feature: FeatureOnboarding · FeatureHub · FeatureChat"]
    F2["Layer 3 现役 Feature: FeatureApprovals · FeatureSpaces · FeatureSettings"]
    FM2["M2 规划扩展 Feature (路线图，尚未并入 Package.swift): KB · Tables · Calendar · Ontology"]
    ToneIR["Layer 2: ToneIR (14 积木 + 9 图表 + SlotDegrader)"]
    ToneUI["Layer 0: ToneUI (Tone UI v1.3 设计系统)"]
    Net["Layer 1: FDBNetworking (L2 Client + WHATWG SSE)"]
    Sec["Layer 1: FDBSecurity (Keychain + OIDC + SecTrust SPKI)"]
    Pers["Layer 1: FDBPersistence (SQLite 1W+3R WAL + FTS5 + Outbox)"]
    Diag["Layer 1: FDBDiagnostics (Opt-in MetricKit + ADR-0009 脱敏)"]
    Voice["Layer 1: FDBVoiceCapture (AVAudioEngine + SPSC + vDSP + VFS)"]
    Core["Layer 0: FDBCore (HumanError + Models + fdb:// 路由)"]

    App --> F1
    App --> F2
    App -.-> FM2
    App --> Net
    App --> Sec
    App --> Pers
    App --> Diag
    App --> Voice

    F1 --> ToneIR
    F1 --> ToneUI
    F1 --> Core
    F2 --> ToneIR
    F2 --> ToneUI
    F2 --> Core
    FM2 -.-> ToneIR
    FM2 -.-> ToneUI
    FM2 -.-> Core

    ToneIR --> ToneUI
    ToneIR --> Core

    Net --> Sec
    Net --> Core
    Sec --> Core
    Pers --> Core
    Diag --> Core
    Voice --> Core
```

**编译期物理封死规则**：
1. **Feature 零互引**：`Features/<X>/Package.swift` 的 `dependencies` **严禁**出现 `../<Y>`。Feature 间跳转一律发出强类型 `FDBDeepLink`（或注入的 `NavigationAction` 闭包），由 `App/Navigation/RootRouter.swift` 统一调度。
2. **Feature 不直连具体网络/存储实现**：Feature 层仅依赖 `FDBCore` 中定义的异步协议（如 `ApprovalRepository`、`ChatStreamClient`），具体实现由 `AppContainer` 在启动期注入；这使每个 Feature 包都能在 0.5 秒内以纯内存 Mock 完成 Swift Testing 与视觉快照测试。
3. **底层零倒挂**：`FDBCore` 不得导入 `SwiftUI` 或 `UIKit`（保证纯 Foundation 可在 Linux/macOS 毫秒跑测）；`ToneUI` 不得依赖 `FDBNetworking` / `FDBPersistence` / `FDBCore` 业务模型，保持纯视觉设计系统纯净度。

`Package.swift` 示例（以 `Features/Approvals` 为例）：

```swift
// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "FeatureApprovals",
    platforms: [.iOS(.v18)],
    products: [.library(name: "FeatureApprovals", targets: ["FeatureApprovals"])],
    dependencies: [
        .package(path: "../../FDBCore"),
        .package(path: "../../ToneUI"),
        .package(path: "../../ToneIR"),
    ],
    targets: [
        .target(
            name: "FeatureApprovals",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: [
                .swiftLanguageMode(.v6),
                .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
                // Swift 6.2+ 工具链同步开启: .defaultIsolation(MainActor.self)
            ]
        ),
        .testTarget(
            name: "FeatureApprovalsTests",
            dependencies: ["FeatureApprovals"]
        ),
    ]
)
```

### 3.3 状态管理与依赖注入标准（零重型第三方框架绑定）

**坚决不引入 TCA（The Composable Architecture）、Combine 复杂管道或 Swinject 等重型框架**——原生 Swift 6 + `@Observable` + `async/await` 已经足够简洁、零宏编译膨胀、且最利于 AI Agent 一次写对：

- **ViewModel 形态**：每个界面持有一个 `@Observable @MainActor final class <Feature>ViewModel`，采用显式单向数据流（`enum LoadState<T: Sendable>` + 语义化动作方法 `func approve(id:)`）。
- **视图持有方式**：页面根视图用 `@State private var viewModel: ApprovalsViewModel` 持有；子视图需双向绑定时传 `@Bindable var viewModel`，只读场景直接传不可变值类型 `struct`，最大化利用 `@Observable` 的属性级细粒度追踪。
- **Service / Repository**：网络会话、SSE 连接、Keychain 与 SQLite WAL 写入封装为 `actor` 或无状态 `Sendable` 结构体，永不在 ViewModel 内直接裸调 `URLSession.shared` 或 SQL 语句。
- **依赖容器**：`AppContainer` 持有所有协议实现的单例或工厂，通过 SwiftUI `@Entry` 自定义 `EnvironmentValues`（Swift 6 / Xcode 16+ 宏）向视图树传递，测试与 SwiftUI `#Preview` 一行 `.environment(\.approvalRepo, MockApprovalRepo())` 即可替换。

---

## 4. Tone UI v1.3 原生 SwiftUI 落地规范

### 4.1 单源 Token 与自适应宽色域色板

1. **单一真源流水线与全量 Codegen**：
   - 跨端真源锁定自 `fdbase/fdbase:docs/contracts/mobile/tone-tokens.json`（本地落位 `contracts/tone-tokens.json`，经 `contracts/upstream-lock.json` 校验 SHA-256）。
   - 运行 `python3 scripts/generate-tone-tokens.py` 确定性生成完整 `contracts/generated/ToneTokens.swift`（覆盖 `NeutralScale`、`Colors`、`MediaGlass`、`Spacing`、`Radii`、`TouchTargets`、`Typography`、`Elevation`/`ZIndex` 与 `Motion`/`Contract`/`DurationsMs`/`PressScale`）并同步至 `Sources/ToneUI/Generated/ToneTokens.swift`。**严禁手改生成文件**，CI 通过 `--check` 校验零漂移。
2. **Display P3 + High Contrast 动态解析与 Zero-FOUC 启动资源**：
   - 所有语义色通过 `ToneColorValue` / `ToneAdaptiveColor` 经 `UIColor { traits in ... }` 动态解析 `userInterfaceStyle`、`displayGamut == .P3` 与 `accessibilityContrast == .high`（高对比度增强），配合 `Assets.xcassets` 中确定性 Tone UI v1.3 `AppIcon`（Light/Dark/Tinted）与 `LaunchBackground` 色板以及首帧同步主题引导，确保冷启动与明暗切换零白屏闪烁（Zero-FOUC）。
3. **核心色板基线（对齐 Tone UI v1.3 + FDBase Brand Override）**：

| 语义角色 | Light（sRGB） | Dark（sRGB） | 视觉纪律 |
| :--- | :--- | :--- | :--- |
| `bg` / `canvasBase` | `#FFFFFF` | `#0A0A0B` | 纯净建筑中性画布（90% 画面占比） |
| `bgSubtle` / `bgSidebar` | `#FAFAFA` | `#121213` | 次级区域与内联告警纸面底色 |
| `bgSurface` / `bgCard` | `#FFFFFF` | `#171719` | 实底卡片与表层容器（严禁卡片套卡片） |
| `bgElevated` | `#FFFFFF` | `#222225` | 浮层 / Sheet / Popover 实底表面 |
| `bgRecessed` / `bgBubble` | `#F4F4F5` | `#0F0F10` / `#1D1D20` | 凹陷区与对话气泡 |
| `primary` / `inkOnPrimary` | `#09090B` / `#FFFFFF` | `#FAFAFA` / `#0A0A0B` | 主文字与唯一高权重实底 CTA |
| `accent` / `controlAccent` | `#006FCA` | `#0068C0` | 克制强调色（≤ 1% 画面占比），绝不用系统 `Color.blue` |
| `success` | `#1A7E64` | `#17785E` | 仅异常恢复或确认成功时轻声呈现 |
| `warning` | `#B87700`（实底 `#FFC53D`） | `#FFC53D` | 内联告警统一中性纸面底色 + `warningBorder` 细框 |
| `danger` | `#CE2D32` | `#C6292E` | 破坏性确认（`Delete` ≠ `Remove`），禁大块粉红柔底 |
| `info` / `ai` | `#2563A8` / `#5B5BD6` | `#0068C0` / `#5858D2` | AI 语义标识仅用于 AI 动作与智能徽记，禁荧光渐变发光 |

4. **运行时企业白标与个人皮肤（ADR-0005 Species 3）**：
   - `ToneTheme` 通过 SwiftUI `@Environment(\.toneTheme)` 注入，支持从服务端 `/api/v1/shell/bootstrap` 下发的纯 JSON `BrandPalette`（企业白标）及本地个人皮肤偏好覆写 `canvas` / `surface` / `accent`；
   - **安全与对比度护栏**：仅接受白名单 Hex/OKLCH 数值字段，严禁任何可执行脚本；加载时强制运行内置 **WCAG AA（≥ 4.5:1 正文 / ≥ 3:1 大字与控件）对比度校验与自动回退钳制**，防止租户配置导致文字不可读。

### 4.2 实底优先原则与 iOS 26/27 Liquid Glass 解耦策略

Tone UI v1.3 核心美学 `P0-04` 明确要求 **Solid-First UI（卡片、导航栏、弹窗、气泡、激活胶囊全部保持 crisp opaque paper 实底；轻微毛玻璃 `.toneGlassMedia` 仅限覆盖在图片/视频媒体之上的极小浮标与控件）**。

> **关键 SDK 事实（Xcode 27.3 / iOS 27 SDK）**：Apple 在 iOS 26 曾提供临时退回开关 `Info.plist` `UIDesignRequiresCompatibility = YES`，但**使用 Xcode 27.3 / iOS 27 SDK 编译时系统会完全忽略该键**，所有默认系统导航栏、TabBar、Toolbar 与原生按钮会自动套用 Liquid Glass 动态折射材质。

因此，FDBase iOS **绝不依赖已失效的 `UIDesignRequiresCompatibility` 开关**，而是通过架构级组件主动掌控表面秩序：
1. **顶栏与底栏实底化**：在自定义 `ToneNavigationChrome` / `ToneTabBar` 中，对系统容器使用 `.toolbarBackground(.visible, for: .navigationBar)` 配 `theme.colors.bg` 实底 + `0.5pt` `theme.colors.borderSubtle` 发丝底线（或对复杂页面隐藏原生 Bar `.toolbar(.hidden, for: .navigationBar)` 并使用 `52pt` 高度 `ToneHeaderBar`），避免导航元素悬浮在杂乱折射玻璃上导致文字对比度崩塌。
2. **自定义控件禁裸调 `.glassEffect()`**：`ToneButton`、`ToneCard`、`ToneSegmentedControl`（默认零底槽 `floating` 变体）、`ToneSheet`（`presentationBackground(theme.colors.bgElevated)`）100% 使用不透明语义实底与 `0.5pt–1pt` 细边框；仅在 `ToneUI` 内部提供唯一受控修饰符 `.toneGlassMedia()`，且限制只用于图片/视频预览器顶部的关闭/下载小按钮。
3. **静默健康状态与减法美学（对齐 HCI v2.0）**：
   - 严禁卡片套卡片、严禁大标题前加带底框的图标、严禁 `3pt` 粗左彩条告警；
   - 默认在线即静默，严禁常驻顶栏“已连接 · 12ms”绿点胶囊；
   - 严禁多段 `·` 机器串烧（单一人类语义短语至多 1 个 `·`）。

### 4.3 几何、物理弹簧动效、排版与无障碍硬标准

| 维度 | Tone UI v1.3 原生 SwiftUI 规范 |
| :--- | :--- |
| **G² 连续圆角** | 全部矩形圆角强制使用 Apple 原生连续曲率 `.clipShape(.rect(cornerRadius: radius, style: .continuous))`（对齐 CSS `superellipse(1.75)`）：`sm = 6pt`、`md = 10pt`、`lg = 16pt`、`xl = 22pt`；嵌套容器遵循同心圆角公式 `max(parentRadius - parentPadding, 2)`；胶囊统一 `.clipShape(.capsule)`。严禁使用旧式 `.cornerRadius(_:)`。 |
| **物理弹簧动效** | 严格对齐 `tone.mjs spring` 单源物理参数（杜绝飘忽与过冲）：<br>• `snappy`（默认控件/切 Tab）：`.spring(response: 0.261, dampingFraction: 0.878)`（收敛 `231ms`）<br>• `pressRelease`（按压回弹）：`.spring(response: 0.196, dampingFraction: 0.802)`（收敛 `225ms`，按压缩放 `0.98` / 图标 `0.95` / 卡片 `0.99`）<br>• `fluid`（面板/抽屉）：`.spring(response: 0.283, dampingFraction: 0.900)`（收敛 `260ms`）<br>• `tactile`（微反馈开关）：`.spring(response: 0.251, dampingFraction: 0.750)`<br>• `gentle`（大面 Sheet）：`.spring(response: 0.351, dampingFraction: 0.950)`<br>日常微交互与切换收敛控制在 `<= 250ms`；**静息态严禁任何 `repeatForever` 呼吸/闪烁动画（Zero Idle Noise）**；全部动效必须检测 `@Environment(\.accessibilityReduceMotion)` 并自动退化为无位移瞬切或极短淡入淡出。 |
| **双语排版** | 展示标题 `Instrument Sans`、UI 拉丁 `Inter`、中文优先系统零体积高锐度 `PingFang SC`（支持品牌/个人皮肤按需切换内嵌子集 `MiSans VF`）、代码与数据 `IBM Plex Mono`；仅用 `400 / 500 / 600`（Regular / Medium / Semibold）三档字重；**全仓字号严禁 `< 12pt`**；全部数字/计数/金额/时间戳强制加 `.monospacedDigit()`（等价 CSS `tabular-nums`）。 |
| **触控与无障碍** | 所有可点击控件热区 `>= 44×44pt`（视觉小图标外扩 `.contentShape(Rectangle())` + `.frame(minWidth: 44, minHeight: 44)`）；100% 支持 **Dynamic Type**（使用 `@ScaledMetric` 与 `relativeTo:`，禁止写死固定行高裁切超大字号）；所有图标按钮必须配本地化 `.accessibilityLabel(_:)`（`P0-06`），通过 **VoiceOver** 完整焦点遍历。 |
| **IME 键盘与安全区** | 聊天输入框、审批意见栏、表单底部主 CTA 统一使用 `.safeAreaInset(edge: .bottom)` + 原生键盘避让（或 `keyboardLayoutGuide`），严禁手工写死 `keyboardHeight` 魔法数字；滚动列表配 `.scrollDismissesKeyboard(.interactively)`；横竖屏与分屏（iPadOS 扩展预留）零遮挡、Tab/分段切换用隐藏占位锁宽保证 `0pt` 布局偏移。 |

### 4.4 L1 Tone IR 原生渲染规范（14 积木 + 9 图表 + 120Hz 流式 Markdown）

`ToneIR` 包严格实现服务端 `pkg/extsdk/tone_ir.go` 的完整契约，消费 `contracts/tone-ir-golden.json` 进行 100% 一致性校验：
- **安全解析与亚帧缓存门禁**：仅接受 `schema_version == "tone.blocks/v1"`；递归嵌套深度严格 `<= 16`（`MaxToneBlockDepth`）；单文档节点总数 `<= 200`（`MaxToneBlockCount`）；字段绑定校验 `^fld_[a-zA-Z0-9_]{1,60}$`；`ToneIRValidator` 采用预编译正则与由 `OSAllocatedUnfairLock` 保护的有界 `[ToneIRDocument: ToneIRValidationResult]`（`maxMemoizedDocuments = 128`）Swift `Hashable` 记忆缓存拦截任何 `<script>`、`javascript:`、`on*=`、`data:text/html` 负载（注：SHA-256 摘要记忆缓存属于 `DiagnosticsRedactor`），遇到未知积木或越界文档时安全降级为克制占位卡（绝不崩溃）。
- **14 种标准 L1 积木 SwiftUI 映射**：
  - **布局容器（4）**：`AppPage`（实底页面容器 + `ToneHeaderBar`）、`SplitMasterDetail`（iPhone 紧凑宽度自动折叠为 `NavigationStack` 推入，iPad 宽屏采用 `ToneProportionalSplitLayout` / `NavigationSplitView`）、`TabsContainer`（`ToneSegmentedControl(.floating)`）、`PropertyDrawer`（原生 `.sheet` + `.presentationDetents([.medium, .large])` 实底抽屉）。聊天内联渲染采用无嵌套卡片的同心平面 `ToneIRBlockSurface`（零 Card-in-Card）。
  - **数据与分析（5）**：`MetricStrip`（水平防截断网格 + `.monospacedDigit()`）、`ChartBlock`（路由至 9 种原生图表）、`DataGridBlock`（移动端自适应卡片行 / 数值感知排序 + 冻结首列紧凑表）、`KanbanBlock`（水平分页列泳道 + 轻触流转状态）、`FilterBarBlock`（胶囊筛选条 + `.sheet` 组合筛选器）。
  - **交互与 HITL（5）**：`FormBlock`（L0 字段默认 ≤ 4 项，高级字段自动折入 `ToneL2Disclosure`，支持 Huma 422 字段级红框人话提示）、`DiffReviewBlock`（结构化增删对比，`.monospaced()` 代码/字段差异）、`ApprovalActionCard`（唯一主 CTA 同意 + 次级退回/详情 + 生物识别失败清晰反馈）、`ExportDocButton`（调用原生 `ShareLink` / 导出下载）、`RunAgentButton`（经 `ToneIRActionDispatcher` 实时回调执行并跳入流式会话）。
- **9 种标准图表与 `ToneChartLTTB` 高密度降采样**：
  - **Apple Swift Charts 优先（5 种）**：`LineArea`（支持 iOS 18 向量化 `LinePlot`/`AreaPlot` + `ToneChartLTTB` 单遍 `O(N)` 降采样）、`Bar`（`BarMark`）、`Combo`（`BarMark` + `LineMark` 双编码）、`Donut`（`SectorMark(innerRadius: .ratio(0.62))`）、`Heatmap`（`RectangleMark` 色阶）。统一绑定 `ToneTokens` 图表色盘，支持交互式十字准星浮标、触觉反馈与无障碍 Audio Graph。
  - **SwiftUI `Canvas` / `Shape` 精密渲染（4 种）**：`Funnel`、`MatrixHeatmap`、`RadialGauge`、`BreakdownBar`，强制响应明暗主题、`.monospacedDigit()` 与 VoiceOver 数据摘要朗读。
- **120Hz 流式对话与 `O(1)/token` Markdown 引擎**：`FeatureChat` 采用独立观察的 120Hz（`8.33ms` 合并）`StreamingTurnBuffer`，将流式增量与历史消息气泡彻底解耦；`ToneUI` 内置 `O(1)/token` `StreamingMarkdownAccumulator` 与 `ToneMarkdownParser`/`ToneMarkdownView`（已闭合块永久冻结，原生支持标题、引用块、无序/有序列表、分隔线、可复制围栏代码块、横向滚动 GFM 管道表格、内联媒体、段落与防 XSS 链接清洗）。
- **`ui-manifest` 动态拉取与移动端降级**：支持动态 `tone_ir_endpoint` 拉取，以及对非 L1 / `trusted_esm` 槽位按 `meta.mobile_fallback.mode` 执行降级——`"tone_ir_compact"`（`MobileFallbackMode.toneIRCompact`）路由至 `tone_ir_endpoint`、内嵌 `meta.tone_ir` 或默认 `/api/v1/ext/routes/<slug>/mobile/summary`；对不含 `"mobile"` 的重型 L2 `iframe` 面板（如 ONLYOFFICE），按 `ADR-0005 §2.4` 自动隐藏（`"hide"`）或渲染为带业务摘要与受 origin 校验 `SFSafariViewController` 外链的克制卡片（`"summary_card"`）。

### 4.5 自动化 Tone UI 与安全静态门禁（`TONE-IOS-001` .. `TONE-IOS-012`）

以下 12 条规则全部固化在 `ios/.swiftlint.yml`（`custom_rules` + 内置规则）及 `ios/Scripts/check-spm-dag.py` 中，任何 1 条报错直接阻断 CI：

| 规则编号 | 检查目标 | 禁用模式 / 检测规则 | 允许白名单 |
| :--- | :--- | :--- | :--- |
| **`TONE-IOS-001`** | 禁止硬编码色值 | 正则拦截 `Color\((red:|hue:|white:|\.sRGB|\.displayP3|#)`、`UIColor\((red:|white:)`、`0x[0-9A-Fa-f]{6}` | 仅豁免 `ToneUI/Sources/ToneUI/Generated/ToneTokens.swift` 与测试目录 |
| **`TONE-IOS-002`** | 禁止系统默认蓝/裸强调色 | 拦截 `Color\.blue\b`、`\.tint\(\.blue\)`、`\.foregroundStyle\(\.blue\)`、`Color\.accentColor\b` | 无豁免（一律改用 `theme.colors.accent` / `primary`） |
| **`TONE-IOS-003`** | 禁止毛玻璃与 Liquid Glass 滥用 | 拦截 `\.glassEffect\(`、`\.ultraThinMaterial`、`\.thinMaterial`、`\.regularMaterial`、`\.thickMaterial`、`UIVisualEffectView` | 仅豁免 `ToneUI/Sources/ToneUI/Surface/ToneChrome.swift` 内的 `.toneGlassMedia()` |
| **`TONE-IOS-004`** | 禁止静息态无限动画与旧圆角 | 拦截 `\.repeatForever\(`、`\.cornerRadius\(` | `repeatForever` 仅豁免 `ToneSkeleton` 骨架屏且必须检查 `reduceMotion` |
| **`TONE-IOS-005`** | 禁止字号 `< 12pt` | 拦截 `\.font\(\.system\(size:\s*([0-9]|1[01])(\.\d+)?\b` 及 `size:\s*([0-9]|1[01])(\.\d+)?` | 无豁免（对齐 `TONE-009` 最小 `12pt`） |
| **`TONE-IOS-006`** | 禁止生产强解包与崩溃 API | SwiftLint `force_unwrapping`、`force_try`、`force_cast` + 拦截 `fatalError\(` | 仅豁免 `Tests/**` |
| **`TONE-IOS-007`** | 禁止明文控制台打印泄密 | 拦截 `\bprint\(`、`\bdebugPrint\(`、`\bNSLog\(` | 仅豁免 CLI 脚本与 `Tests/**`；生产一律走 `SafeLogger`（`OSLog`） |
| **`TONE-IOS-008`** | 禁止 `UserDefaults` 存凭据 | 正则拦截 `UserDefaults.*(token|secret|password|cookie|session|credential|key|pin)`（不区分大小写） | 无豁免（凭据强制走 `KeychainStore`） |
| **`TONE-IOS-009`** | 禁止 L0 界面裸透系统报错 | 拦截 `\.localizedDescription`、`String\(describing:\s*err` 出现在 `Features/**` 与 `ToneUI/**` | 仅豁免 `FDBCore/Errors/HumanError.swift` 内部打包 L2 `diagnostic` 字段 |
| **`TONE-IOS-010`** | 禁止 Feature 间横向依赖 | `check-spm-dag.py` 解析全部 `Package.swift` + 拦截 `Features/` 内 `import Feature` | 仅 `App/` 允许导入 `Feature*` |
| **`TONE-IOS-011`** | 禁止裸用不安全并发豁免 | 拦截 `@unchecked\s+Sendable`、`nonisolated\(unsafe\)`、`Task\.detached` | 必须附带 `// safety-audit: <reason>` 并经独立 Review 审批 |
| **`TONE-IOS-012`** | 禁止 L0 出现硬编码端点/黑话 | 扫描 `Localizable.xcstrings` 非 `l2.*`/`advanced.*`/`dev.*` 键与 `Features/**` 源码，禁止出现 `localhost`、`127.0.0.1`、`SPKI`、`JWKS`、`PKCE`、`PG17`、`goroutines`、`HTTP 4xx/5xx`、`ms` 延迟串烧 | 严格对齐 HCI v2.0 `S0/S1/S2` 白名单命名空间 |

---

## 5. 网络、SSE 流式、多服务端认证与离线策略

### 5.1 多服务器接入、能力握手与 TLS / SPKI Pinning

FDBase 是自托管与企业私有化优先系统，移动端原生支持**多服务器 Profile 切换**（如“公司生产环境”与“个人私有节点”）：

1. **快速配对与深链路由（`fdb://`）**：
   - `Info.plist` 注册统一 URL Scheme `fdb`（与 `fdbase/desktop` 100% 一致），并预留 Universal Links（Associated Domains）支持企业自定义域名。
   - 支持扫描桌面端/Web 端生成的 `fdb://pair?server=<https-url>&code=<one-time-code>&spki=<optional-sha256>` 二维码或手动输入服务器地址；深链解析器严格校验 Scheme、Host 白名单与参数长度，拒绝任何 `http://` 公网明文链接与畸形路径穿越。
2. **三态版本兼容门禁（`GET /api/v1/capabilities`）**：
   - 每次接入新服务器或冷启动恢复会话时，先请求公开端点 `GET /api/v1/capabilities`（无需登录态），读取 `server_version`、`api_version`、`min_mobile_version`（缺失时平滑回退 `api_version == "v1"` 检查）、`hard_block_below`、`setup_required`、`password_login_enabled`、`oidc_enabled`、`features[]`：
     - **`compatible`**：正常进入登录/工作台；
     - **`upgrade_recommended`**：允许进入，在设置入口展示温和非阻塞升级提示；
     - **`upgrade_required`**（低于 `hard_block_below`）：阻断业务请求，呈现 L0 人话指引页并直达 App Store / TestFlight 更新。
3. **ATS 严格 HTTPS 与私有 CA `SecTrust` 锚定（见 [ADR-0002](adr/ADR-0002-keychain-trust-session-split-and-private-ca-pinning.md)）**：
   - 生产构建严格遵循 **App Transport Security（ATS）默认全 HTTPS**，**严禁设置 `NSAllowsArbitraryLoads = true`**。
   - 若企业私有化部署在内网/局域网使用自签叶证书或私有 CA：允许在 `Info.plist` 中仅开启受限 `NSAllowsLocalNetworking = true`，并在 `Sources/FDBSecurity/SPKIPinningDelegate.swift` 实现真实 Apple `SecTrust` 密码学评估：
     - 按规范化 `(host, port)`（含 RFC 3986 IPv6 方括号规范化）索引 SPKI SHA-256 钉扎并持久化于独立 `fdbase.trust.<serverID>` Keychain 槽位；
     - 叶证书匹配（`chain[0]`）强制校验有效期与 `SecPolicyCreateSSL(true, host)` SAN 主机名；私有 CA / 中间证书匹配（`chain[1...]`）调用 `SecTrustSetAnchorCertificates` + `SecTrustSetAnchorCertificatesOnly(_, true)` + `SecPolicyCreateSSL(true, host)` 并经 `SecTrustEvaluateWithError` 校验完整签名链；
     - 指纹漂移立即断连并经 FIFO TLS 错误队列呈现 L0 安全警报，绝不静默放行中间人证书。

### 5.2 强类型 OpenAPI 3.1 客户端与 RFC 9457 错误收敛

- **零手写样板 DTO**：使用 Apple 官方 **`swift-openapi-generator`**（Build Tool Plugin 或脚本预生成入 `FDBNetworking/Sources/FDBNetworking/OpenAPI/Generated/`，CI 校验与上游 `fdbase/fdbase/docs/openapi.json` 零漂移）+ `swift-openapi-urlsession`（底层 100% 纯系统 `URLSession`，零 Alamofire 等第三方重型网络库）。
- **401 单飞刷新（Single-Flight Refresh）**：`AuthMiddleware` 内置 `actor TokenRefresher`，当并发请求同时收到 `401` 时合并为唯一一次 Refresh Token 交换；刷新失败则原子清理该 Server Profile 的会话态并平滑回退登录页。
- **中央错误人话翻译（`HumanError`）**：所有网络与业务错误在离开 `FDBNetworking` 后统一转换为 `FDBAppError`，UI 层仅允许通过 `HumanError.present(error)` 消费：
  1. 优先解析 **Huma 422 表单校验错误**（`errors: [{ location, message }]`），把 `body.name`、`body.space_slug` 等路径映射为本地化人类字段名与具体纠错指引；
  2. 其次按服务端 `RFC 9457` `application/problem+json` 的稳定机器码 `code` + `params` 精确查表；
  3. 再按 HTTP 状态桶（401/403/404/408/409/413/429/5xx）与 `URLError`（离线/超时/证书不匹配/用户取消）映射温和人话与是否可重试；
  4. 原始 `status`、`code`、`request_id`、`rawDetail` 仅装入 `diagnostic: String`，默认隐藏在 `ToneL2Disclosure`「查看技术详情 / 一键复制诊断信息」折叠区内。

### 5.3 认证、Keychain 物理分槽、生物识别、日志脱敏与隐私清单

1. **单飞 OIDC PKCE + 密码登录双轨**：
   - 根据 `/api/v1/capabilities` 返回的 `oidc_enabled` 与 `password_login_enabled` 动态呈现登录方式；
   - 企业 OIDC 登录经单飞 `OIDCAuthenticator` 使用 **`ASWebAuthenticationSession`** + **Authorization Code + PKCE（S256，`CryptoKit.SHA256`）** + 严格 `redirectURI` 校验与随机 `state` 防 CSRF，回调地址为 `fdb://auth/callback`；拿到授权码后调用服务端交换移动端 Bearer Token（严禁把长期凭证留在 URL 查询串或 WebView Cookie 中）。
2. **Keychain 物理双槽隔离与 Fail-Closed 生物识别（见 [ADR-0002](adr/ADR-0002-keychain-trust-session-split-and-private-ca-pinning.md)）**：
   - `KeychainStore` 按 `serverID` 物理隔离两个独立槽位：**`fdbase.session.<serverID>`**（短期认证凭据）与 **`fdbase.trust.<serverID>`**（长期 TLS SPKI 信任锚点），均锁定 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`（绝不随 iCloud 备份同步）。`KeychainStore.clearServer(_:)`、临时会话过期/远端吊销（`FDBAppShellRouter.handleSessionExpired`）及损坏会话恢复仅擦除 `session` 槽，绝不降级已钉扎的 TOFU 保护；仅当用户显式完整退出/移除工作区（`FDBAppShellRouter.handleLoggedOut`）或手动重置信任时，才通过 `AppContainer.evictSPKIPins(for:)`（调用 `spkiPinningDelegate.clearPins(for:)`）或 `KeychainStore.clearTrustPins(for:)` / `KeychainStore.deleteServerCompletely(_:)` 清除 `trust` 槽。
   - `BiometricAuthHelper` 采用 **fail-closed** 策略：在应用锁或高风险 HITL 审批二次确认时，任何生物识别不可用、取消、锁定或异常均严格拒绝放行。
3. **OSLog 脱敏与 Opt-in 崩溃诊断**：
   - 全仓统一经 `FDBSecurity.SafeLogger`（17 规则预编译正则 + 线性未闭合 PEM/Cookie/配对 URI/沙箱路径脱敏）包装 Apple `OSLog.Logger`；默认 `.private` 隐私级别，严禁打印凭据或文档原文。
   - `FDBDiagnostics` 默认关闭遥测（Privacy-by-Default Opt-in，需用户显式开启），采用 `16 × 256 KiB × 30d` 有界崩溃环、零 Cookie 临时 `URLSession`、`NWPathMonitor` 离线熔断与 ADR-0009 8 类预编译正则脱敏器（`DiagnosticsRedactor` 16 规则、`HumanErrorPresenter` 15 规则、`SafeLogger` 17 规则）。
4. **`PrivacyInfo.xcprivacy` 强制清单**：
   - `App/Resources/PrivacyInfo.xcprivacy` 必须完整且准确申报 `NSPrivacyTracking = false`、`NSPrivacyCollectedDataTypes` 与全部 Required Reason API（`CA92.1`、`C617.1`、`E174.1` 等）。

### 5.4 WHATWG §9.2.6 分块 `Data` SSE 解析器与生命周期感知

聊天流式输出、审批实时通知与控制面会话吊销（`/api/v1/auth/events`）统一消费服务端 SSE，**严禁引入第三方 EventSource 库**，在 `Sources/FDBNetworking/URLSessionSSEClient.swift` 实现零依赖 Swift 6 流式客户端：
- **WHATWG §9.2.6 分块字节扫描（`SSEChunkScanner`）**：直接对原始 `Data` 分块解码，正确处理跨块 UTF-8 / BOM / CRLF、**1 MiB 单行防 OOM 上限**（超限抛出 `413`），且 EOF 截断帧绝不误发射。
- **45s 心跳看门狗与 `NWPathMonitor` 单调代数唤醒**：连接发出即启动 `45s` 空闲看门狗防范半开 Wi-Fi/5G 死链；`NetworkPathObserver` 维护单调 `pathGeneration` 与原子 `waitForPathChange(since:)`，确保切网瞬间零丢唤醒立即重连。
- **断点续传、确定性 4xx 止损与 401 单飞轮换**：携带 `Last-Event-ID` + `?after_seq=` 续传，指数退避 + 全抖动（`1s → 30s`）；区分 JSON `ProblemDetail` 404 与未挂载插件 404；收到 `401` 时经 `UnauthorizedCoordinator` 单飞轮换令牌，失败或收到 `403` / `event: auth_revoked` 立即停止重试。
- **前后台 `ScenePhase` 零耗电协同**：退入 `.background` 时按宽限取消 SSE `Task` 并保留 `lastEventID`（杜绝 `0xdead10cc` 与后台耗电）；返回 `.active` 自动增量拉取并无缝续流。

### 5.5 离线持久化（零依赖 C `sqlite3` `1W+3R` WAL + FTS5）、后台任务与 APNs 边界

#### 为什么选零依赖 C `sqlite3`（`1W+3R` WAL + FTS5）而非 SwiftData / GRDB.swift？（详见 [ADR-0001](adr/ADR-0001-zero-dependency-sqlite-wal-fts5.md)）

| 评估维度 | **零依赖 C `sqlite3`（已落地标准 · ADR-0001）** | GRDB.swift（历史候选，已由 ADR-0001 替代） | SwiftData（不采用） |
| :--- | :--- | :--- | :--- |
| **Swift 6 严格并发** | 专用 `DispatchSerialQueue` 自定义 `SerialExecutor` 隔离单写连接（`1W`）+ 3 并发只读连接池（`3R`），零阻塞 Swift 协作线程池、纯 `Sendable` 模型 | 依赖外部封装层与第三方维护周期 | `@Model` 为非 `Sendable` 引用类，`ModelContext` 线程隔离脆弱 |
| **性能与离线搜索** | 32 项 LRU 预编译语句缓存、原生 WAL + `journal_size_limit = 4 MiB`、内置 **SQLite FTS5**（英文前缀 + CJK 短语 `<1ms` 检索）、64 MiB 磁盘配额淘汰 | 需引入额外 SwiftPM 依赖，增大编译与包体开销 | 自定义 FTS5 与大批量 upsert 能力受限 |
| **供应链与多服隔离** | **零第三方依赖**；每 `serverID` 独立物理文件 + `SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION`，登出即原子擦除 | 需锁定第三方版本与隐私清单 | 隐式 Core Data 迁移复杂、多库隔离笨重 |

#### 离线优先与服务端权威边界
- **只读离线快照与 FTS5 索引**：空间列表、最近会话、消息、待办审批与 `sync_cursors` 写入每服独立的 SQLite WAL 库（退出登录立即关闭句柄并物理擦除 `.sqlite`/`-wal`/`-shm`），并通过 `offline_search_fts`（v1→v2 自动回填）提供亚毫秒本地搜索。
- **同库原子 Outbox 与服务端权威写入**：
  - 断网状态下，离线聊天草稿与合并后的已读游标（`mark_read_outbox`）写入同库原子 Outbox 表，经 `OutboxGuard` 强制校验小写 RFC 4122 UUID `idempotencyKey`，支持指数退避、死信上限与 `409 Conflict` 冲突上报；
  - 网络恢复（`NWPathMonitor`）或前台激活时按序无损回放（含 `FDBVoiceCapture` 本地 WAV 音频分片）；高风险操作（如 HITL 审批通过/拒绝、本体行动执行、权限变更）严禁离线乐观假成功，必须在线取得服务端 2xx 审计回执。
- **后台刷新与推送（`BGAppRefreshTask` + APNs）**：
  - 注册轻量 `BGAppRefreshTask` 仅在系统允许窗口内做极短（`< 10s`）待审批计数/摘要增量拉取；
  - APNs 推送载荷**严禁携带敏感业务正文或私密文档内容**，仅传脱敏摘要或事件标识（`fdb://approval/<id>`）。

---

## 6. 性能、功耗与四层测试金字塔

### 6.1 性能、包体与功耗量化预算

| 指标 | 硬预算上限 | 测量手段 |
| :--- | :--- | :--- |
| **冷启动首帧（TTID）** | `< 400 ms`（iPhone 基准机） | Instruments `App Launch` + `XCTMetric(XCTApplicationLaunchMetric)` |
| **热启动恢复** | `< 150 ms` | Instruments `App Launch` |
| **渲染帧率（ProMotion）** | `60 / 120 Hz` 零掉帧（单帧主线程耗时 `< 8.3 ms`） | Instruments `Hangs` + `SwiftUI View Body` |
| **常驻内存 / 峰值内存** | 常驻 `< 120 MB` / 大附件预览峰值 `< 250 MB` | Instruments `Allocations` + `Leaks` |
| **IPA 分发包体** | `< 25 MB`（含自托管子集字体与必要图标） | App Store Connect / `xcodebuild -exportArchive` |
| **后台功耗** | 后台静息态 **0 常驻网络连接 / 0 轮询定时器** | Instruments `Energy Log` |

**SwiftUI 渲染性能铁律**：
1. 列表与 `ForEach` 必须使用后端稳定业务 ID，**严禁在 `body` 或模型初始化中动态生成 `UUID()` 作为列表 `id`**；
2. 严禁在热路径使用 `AnyView` 破坏 SwiftUI 结构化标识（改用 `@ViewBuilder` 或 `switch`）；
3. 列表统一使用 `LazyVStack` / `List` 懒加载与游标分页；图片附件一律经 `CGImageSourceCreateThumbnailAtIndex` 按显示尺寸降采样后进入有上限 `NSCache`，严禁直接解码原始 4K 图片进内存；
4. 复杂视图按读属性拆分小组件，防止 `@Observable` 无关字段变化引发整页重绘。

### 6.2 四层必跑测试金字塔（全自动门禁）

所有功能与缺陷修复必须按 TDD 闭环并满足以下四层门禁：

| 层级 | 框架与工具 | 覆盖范围与执行命令 | 频率与时延 |
| :--- | :--- | :--- | :--- |
| **L1 · 纯 Swift 契约与并发单测** | **Swift Testing**（`@Test` / `#expect` / `#require` / `@Suite` / 参数化） | 100% 覆盖全部 15 个目标：`FDBCore`（`HumanError` RFC 9457 & Huma 422、`FDBVersion`、`fdb://` 路由、`HumanFormat`）、`FDBNetworking`（`StubURLProtocol`、Capabilities 三态、`SSEChunkScanner` 1 MiB/45s/切网唤醒、401 单飞轮换）、`FDBSecurity`（Keychain session/trust 分槽、私有 CA `SecTrust`、fail-closed 生物识别、PKCE S256）、`FDBPersistence`（零依赖 SQLite `1W+3R` WAL + FTS5 + 原子 Outbox）、`FDBVoiceCapture`（SPSC 环形缓冲、vDSP、VFS 上传）、`FDBDiagnostics`（ADR-0009 脱敏）、`ToneUI`/`ToneIR`（14 积木 + 9 图表 + `ToneChartLTTB` + 120Hz 流式 Markdown）与 6 个垂直 Feature<br>命令：`swift test --disable-index-store --parallel -Xswiftc -warnings-as-errors` | 每次提交必跑；毫秒至数秒级 |
| **L2 · Tone UI 视觉截图回归** | **`swift-snapshot-testing`**（Point-Free） | 覆盖 `ToneUI` 全部原子组件与 `ToneIR` 14 积木 + 9 图表，在 **`Light + Dark` × `Default + Accessibility XXL`** 下与基线 PNG 像素比对（锁定 `iPhone 17` · `iOS 27.2` Simulator）；同时断言无系统蓝/玻璃溢出与零文字截断 | 凡改 `ToneUI` / `ToneIR` / `contracts/tone-tokens.json` 必跑 |
| **L3 · 静态并发、架构与安全门禁** | `Swift 6 StrictConcurrency`（`-warnings-as-errors`）+ `SwiftLint`（`TONE-IOS-001..012`）+ `SwiftFormat --lint` + `check-spm-dag.py` + `check-mobile-repo.py` | 零编译警告、零数据竞争、零 Feature 互引、零 Tone UI 违规、零凭据/黑话泄漏、`ToneTokens.swift` 零漂移、`PrivacyInfo.xcprivacy` 完整校验 | 每次 PR 必跑；硬门禁 0 豁免 |
| **L4 · 真实 `fdbased` 端到端实测** | `xcodebuild test` + `iOS 27.2` Simulator (`iPhone 17`) + 本地临时 `fdbased` & PG17 | 端到端实弹验证：`fdb://pair` → `/api/v1/capabilities` → 登录 → Hub/Chat 真实 SSE 流式对话 → HITL 审批提交 → 断网离线只读与重连恢复 → 干净退出零崩溃 | 里程碑合并与发版前必跑 |

Swift Testing 契约测试范式（禁止新建旧式 `XCTestCase` 单元测试，仅 UI/Launch Metric 保留 `XCTest`）：

```swift
import Testing
@testable import FDBCore

@Suite("HumanError 422 与 RFC 9457 翻译契约")
struct HumanErrorTests {
    @Test("Huma 422 校验错误保留字段级可纠错人话", arguments: [
        ("body.name", "名称不能为空，请填写空间名称"),
        ("body.email", "邮箱格式不正确，请检查后重试")
    ])
    func translatesValidationField(location: String, expectedFragment: String) {
        let problem = ProblemDetail(
            status: 422,
            code: "validation_failed",
            detail: "validation failed",
            errors: [.init(location: location, message: "required")]
        )
        let presented = HumanError.present(FDBAppError.problem(problem))
        #expect(presented.title.contains(expectedFragment))
        #expect(!presented.title.contains("body."))
        #expect(!presented.title.contains("422"))
        #expect(presented.diagnostic?.contains(location) == true)
    }
}
```

---

## 7. CI/CD 与分阶段落地路线图（M0 → M3）

### 7.1 双轨 CI/CD 架构（`ubuntu-latest` + `macos-latest`）

严格遵循 FDBase 安全供应链纪律：**所有 GitHub Actions 必须 100% 锁定 40 位 Commit SHA**、最小权限 `permissions: { contents: read }`、开启 `concurrency: cancel-in-progress: true`。

1. **快轨 · 契约、锁与卫生门禁（`ubuntu-latest`，每次 Push / PR 秒级跑完）**：
   - `python3 scripts/check-ios-repo.py --require-yaml`（文档链接、`contracts/tone-tokens.json`、`contracts/tone-ir-golden.json`、`contracts/diagnostics-redaction-golden.json`、`contracts/upstream-lock.json` SHA-256 锁校验、`generate-tone-tokens.py --check`、`check-ios-constitution.py` Swift 6 DAG 与 `TONE-IOS-001..012`、零本机绝对路径与零密钥扫描、Actions SHA 校验）；
   - `python3 -m unittest scripts/test_generate_tone_tokens.py -v`。
2. **iOS 原生轨（`macos-latest`）**：
   - 执行 `swift test --disable-index-store --parallel -Xswiftc -warnings-as-errors`（L1 Swift Testing 全量包测试与黄金契约校验）；
   - 执行 `xcodebuild build -project FDBase.xcodeproj -scheme FDBase ...`（开启 `SWIFT_TREAT_WARNINGS_AS_ERRORS=YES`、`SWIFT_STRICT_CONCURRENCY=complete`）。
3. **发版与签名安全边界（TestFlight / App Store）**：
   - 仅允许通过受保护 GitHub Environment（`release-ios`）的手动 `workflow_dispatch` 或带签名语义化 Tag（`ios/vX.Y.Z`）触发，**严禁 PR 或普通 `main` Push 接触发布凭据**；
   - 认证采用 **App Store Connect API Key（`.p8` JWT）** 存入 GitHub Secrets，配合临时 Keychain 导入 Distribution 证书与 Provisioning Profile（或 Fastlane Match 私有加密仓库），构建结束立即销毁临时 Keychain；
   - `xcodebuild archive` + `xcodebuild -exportArchive` 产出签名 `.ipa` → 校验 `PrivacyInfo.xcprivacy` 与 `ITSAppUsesNonExemptEncryption` 合规声明 → `xcrun altool` / `App Store Connect API` 上传 TestFlight，经内部 Beta 验收后再人工放量至 App Store。

### 7.2 分阶段落地路线图（M0 → M3）

| 里程碑 | 核心交付内容 | 机器可验收完成标准（Exit Criteria） |
| :--- | :--- | :--- |
| **M0 · 脚手架与门禁通车** | 建立 `ios/project.yml`、`App/` 极薄壳、`ToneUI`（接入自动生成 `ToneTokens.swift` + 核心原子组件）、`FDBCore`（`HumanError` + `FDBDeepLink`）、`ios/.swiftlint.yml`（`TONE-IOS-001..012`）与 `check-spm-dag.py` | ① `xcodegen generate` 零错产出工程；② `swift test` 在 `FDBCore` 全绿；③ `ToneUI` Light+Dark 首批组件快照全绿；④ `macos-latest` CI 0 警告 0 违规通过 |
| **M1 · 多服务端认证与核心工作台闭环** | 落地 `FDBSecurity`（Keychain + OIDC PKCE + SPKI Pinning）、`FDBNetworking`（OpenAPI 3.1 + `/api/v1/capabilities` + 原生 `URLSession.bytes` SSE）、`Features/{Onboarding,Hub,Chat,Approvals,Settings}` | ① Simulator (`iPhone 17`) 直连真实 `fdbased` 走通 `fdb://pair` → 能力握手 → 登录 → AI SSE 流式对话 → HITL 审批全链路；② L1 单测覆盖 401 单飞刷新、SSE 断线续传与 Huma 422 字段人话提示；③ HCI v2.0 与 `TONE-IOS-001..012` 0 违例 |
| **M2 · Tone IR 完整渲染与全核心域** | 落地 `ToneIR`（14 积木 + 9 图表 + `ui-manifest` 移动端降级）与 `Features/{Spaces,KB,Tables,Calendar,Ontology}` | ① `contracts/tone-ir-golden.json` 14 积木 + 9 图表全部通过解析单测与 Light+Dark 快照回归；② 服务端 L2 iframe 槽位在移动端自动优雅降级；③ 冷启 `< 400ms`、120Hz 滚动零掉帧实测达标 |
| **M3 · 离线 Outbox、白标与 TestFlight 首发** | 落地 `FDBPersistence`（零依赖 C `sqlite3` `1W+3R` WAL + FTS5 离线快照 + 原子幂等 Outbox，见 [ADR-0001](adr/ADR-0001-zero-dependency-sqlite-wal-fts5.md)）、`BrandPalette` 运行时企业白标与个人皮肤、`BGAppRefreshTask`、APNs 推送与 TestFlight 自动发版流水线 | ① 飞行模式下可浏览与 FTS5 检索缓存空间/会话/审批并将草稿入 Outbox，恢复联网幂等回放零重复；② 企业白标 JSON 动态切换通过 WCAG AA 钳制测试；③ TestFlight 自动构建上传成功并通过 `PrivacyInfo.xcprivacy` 审核检查 |

---

## 8. 交付前 AI Agent 与工程师自检清单

任何针对 `ios/` 的代码修改提交前，必须逐项确认：
- [ ] **并发安全**：全包在 Swift 6 Strict Concurrency + Warnings-as-Errors 下 0 警告，无未审批 `@unchecked Sendable` / `nonisolated(unsafe)`。
- [ ] **依赖纯净**：`check-spm-dag.py` 通过，无 Feature 横向依赖，无 `FDBCore` 引入 `SwiftUI`/`UIKit`。
- [ ] **Tone UI v1.3 纪律**：无硬编码色值、无系统默认蓝、无非媒体 `.glassEffect()`/毛玻璃、全用连续圆角 `.clipShape(.rect(cornerRadius:, style: .continuous))`、数字全加 `.monospacedDigit()`、字号 `>= 12pt`、热区 `>= 44×44pt`、静息零无限动画。
- [ ] **HCI v2.0 人话边界**：L0 无裸 `error.localizedDescription`、无技术黑话、无多段 `·` 串烧、高级参数与诊断全部收纳在 `ToneL2Disclosure`。
- [ ] **安全与隐私**：零明文凭据出 Keychain、零 `print()`、零 `UserDefaults` 存 Token、`PrivacyInfo.xcprivacy` 与 `NSAllowsArbitraryLoads` 红线未破。
- [ ] **测试全绿**：L1 Swift Testing、L2 快照测试（如涉及 UI）与 L3 SwiftLint/SwiftFormat 全部通过。
