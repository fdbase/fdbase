# FDBase Android 原生客户端最佳实践与工程宪法（Android Constitution · v1.0）

> 本文件适用于 [`github.com/fdbase/android`](https://github.com/fdbase/android) 纯原生 Android 客户端仓库，是面向人类工程师与 AI 编程助手的**最高工程宪法与可执行实现规范**。
>
> **关联真源（按需加载）**：
> - 全仓总控与红线 → [AGENTS.md](../AGENTS.md)
> - 共享架构与 FDBase L2 服务端契约 → [MOBILE_ARCHITECTURE.md](MOBILE_ARCHITECTURE.md)
> - 重大架构决策记录（ADR-001..004）→ [DECISIONS.md](DECISIONS.md)
> - Tone UI v1.3（`TN-BRAND-111`）移动端设计规范与 14+9 Tone IR → [TONE_UI_MOBILE_SPEC.md](TONE_UI_MOBILE_SPEC.md)
> - iOS 兄弟纯原生仓库 → [`github.com/fdbase/ios`](https://github.com/fdbase/ios)
> - 单源 Design Token 与黄金契约 → [tone-tokens.json](../contracts/tone-tokens.json)、[ToneTokens.kt](../contracts/generated/ToneTokens.kt)、[tone-ir-golden.json](../contracts/tone-ir-golden.json)、[upstream-lock.json](../contracts/upstream-lock.json)

---

## 1. 核心定位与 7 条不可逾越红线

FDBase Android 客户端是 FDBase 开放控制面（`github.com/fdbase/fdbase`，`ADR-0005` §2.3）的**官方纯原生移动端主壳**，面向随时随地审批决策、AI 指挥中心对话、资料库/多维表/日程/本体检索与团队协作场景。**所有代码提交与 PR 评审必须无条件服从以下 7 条宪法红线**：

| 编号 | 不可逾越红线 | 违规即阻断（Hard Gate） |
| :--- | :--- | :--- |
| **RED-01** | **100% 纯原生 Kotlin 2 + Jetpack Compose** | 严禁引入 React Native、Flutter、Capacitor、Cordova、Compose Multiplatform UI 或用 `WebView` 包装主流程（含登录与主工作台）。 |
| **RED-02** | **零内嵌 PostgreSQL / `pgvector` / Docker 运行时** | 移动端绝不打包数据库引擎或容器运行时；本地 Room（SQLite WAL）**仅作离线只读缓存与幂等写队列（Outbox）**，远端 `fdbased` 控制面永远是唯一真源。 |
| **RED-03** | **纯 Tone UI v1.3（`TN-BRAND-111`），零默认 Material 3 视觉污染** | 严禁启用 Material You Dynamic Color（`dynamicLightColorScheme`）、严禁在业务代码使用 `MaterialTheme.colorScheme` 或默认紫色/水波纹、严禁硬编码 `Color(0x...)`；全部视觉 Token 唯一源自 `contracts/generated/ToneTokens.kt`。 |
| **RED-04** | **零 Feature 间横向依赖（对齐主仓 L3 积木隔离）** | `feature:*` 模块之间严禁任何直接依赖或 import；跨 Feature 跳转与传参仅允许经由 `:core:model` 定义的强类型 `NavKey` 与 `fdb://` 深链由 `:app` 统一路由，由 **Konsist** 测试锁死。 |
| **RED-05** | **硬件 Android Keystore + Tink 零明文凭据** | **永久禁用已废弃的 `androidx.security:security-crypto`（`EncryptedSharedPreferences` / `EncryptedFile`）**；严禁在 `SharedPreferences`、未加密文件、Room 明文字段或 `Log.*` 中存储/打印任何 Token、Cookie、Session、私钥或 SPKI 绕过凭证；全面接入 **Jetpack DataStore + Google Tink + Android Keystore (`AES256_GCM`)**。 |
| **RED-06** | **零裸 `err.message` 与技术黑话（对齐 FDBase HCI 宪法 v2.0）** | 严禁将 `Throwable.message`、HTTP 状态码拼接串、JSON 解析报错、Go 原文错误或堆栈直接暴露给 L0 UI（Toast / Alert / Snackbar / 页面文案）；全部错误强制走 `:core:common` 中央 `HumanError` 翻译（含 Huma 422 字段级人话纠错），技术诊断仅收纳于可折叠的 L2 诊断抽屉（`ToneL2Disclosure`）。 |
| **RED-07** | **纯消费 L2 协议与 `platforms` 优雅降级（对齐 ADR-0005 四物种定界）** | 严禁移动端下载或执行云端代码插件（Plugin）；业务模板（Template）与主题（Theme）按纯声明式 JSON 消费；所有 14 种 L1 Tone IR 积木 + 9 种图表**100% 原生渲染**；遇到 `ui-manifest` 中声明不含 `"mobile"` 的重型 L2 iframe 槽位时按 `platforms` 自动隐藏或降级为原生摘要卡片。 |

---

## 2. 工具链与基线版本选型（对齐本机 JDK 21 + API 36）

### 2.1 验证基线与平台目标

| 维度 | 强制基线 | 工程依据与约束 |
| :--- | :--- | :--- |
| **JDK** | **OpenJDK 21**（本机实测 `21.0.13`） | Gradle Daemon 与工具链统一锁定 `JavaLanguageVersion.of(21)`；Android 编译字节码目标 `JVM 17` 以保持与上游库及 R8 最佳兼容。 |
| **Android SDK** | **`compileSdk = 36`** / **`targetSdk = 36`** / **`minSdk = 26`** | 对齐本机已验证 `$ANDROID_HOME`（`platforms/android-36`、`build-tools 36.0.0 / 36.1.0`、`adb`、`sdkmanager`）。Android 16（API 36）强制 Edge-to-Edge 与 Predictive Back；`minSdk = 26` 原生具备 `java.time`、硬件 Keystore 基础能力、通知渠道与自适应图标，消除低版本兼容泥潭。 |
| **Gradle** | **Gradle 9.x**（本机实测 `9.8.2`）+ **Kotlin DSL（`.kts`）** | 严禁编写 Groovy `.gradle` 脚本；开启 Gradle Configuration Cache 与 Build Cache（`org.gradle.caching=true`、`org.gradle.configuration-cache=true`）。 |
| **AGP** | **AGP 9.x**（推荐，内置 Kotlin 支持，兼容基线 `8.9+`） | AGP 9.0+ 原生内置 Kotlin，Android 模块**不再声明冗余的 `org.jetbrains.kotlin.android` 插件**；若在 M0 阶段因个别插件兼容暂用 AGP `8.9.x`，通过 `build-logic/` 一处切换，对业务模块完全透明。 |
| **Kotlin 与 Compose 编译器** | **Kotlin 2.x**（K2 编译器）+ **`org.jetbrains.kotlin.plugin.compose`** | 彻底启用 K2 编译管线；Compose 编译器与 Kotlin 版本同步锁定，默认启用 **Strong Skipping Mode** 并配置 `compose_compiler_config.conf` 稳定类型白名单（如 `kotlinx.collections.immutable.*`、`java.time.*`）。 |
| **注解处理** | **KSP（Kotlin Symbol Processing）唯一合法** | **绝对禁止 KAPT**（`kotlin-kapt`），防止生成 Java Stub 拖垮 K2 增量编译。Room 与 Hilt 均使用 KSP 变体。 |

### 2.2 统一版本目录与 `build-logic/` Convention Plugins

严禁在任何子模块的 `build.gradle.kts` 中硬编码依赖版本号或重复粘贴 `android { compileSdk ... }` 模板。所有版本号统一收敛至 `gradle/libs.versions.toml`，所有构建规约统一沉淀至复合构建 `build-logic/`：

```text
fdbase-android/
├── gradle/
│   ├── wrapper/gradle-wrapper.properties
│   └── libs.versions.toml                 # 唯一版本真源（禁止子模块硬编码版本）
├── build-logic/
│   ├── settings.gradle.kts
│   └── convention/
│       ├── build.gradle.kts
│       └── src/main/kotlin/com/fdbase/buildlogic/
│           ├── AndroidApplicationConventionPlugin.kt   # id("fdbase.android.application")
│           ├── AndroidLibraryConventionPlugin.kt       # id("fdbase.android.library")
│           ├── AndroidComposeConventionPlugin.kt       # id("fdbase.android.compose")
│           ├── AndroidFeatureConventionPlugin.kt       # id("fdbase.android.feature")
│           ├── AndroidHiltConventionPlugin.kt          # id("fdbase.android.hilt")
│           ├── AndroidRoborazziConventionPlugin.kt     # id("fdbase.android.roborazzi")
│           └── KotlinQualityConventionPlugin.kt        # id("fdbase.quality") (Detekt+Spotless)
├── settings.gradle.kts                    # enableFeaturePreview("TYPESAFE_PROJECT_ACCESSORS")
├── build.gradle.kts
└── gradle.properties                      # R8 Full Mode、Configuration Cache、Non-Transitive R
```

`gradle.properties` 核心强制开关：

```properties
org.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g -Dfile.encoding=UTF-8
org.gradle.parallel=true
org.gradle.caching=true
org.gradle.configuration-cache=true
android.useAndroidX=true
android.nonTransitiveRClass=true
android.nonFinalResIds=true
android.enableR8.fullMode=true
kotlin.code.style=official
```

`gradle/libs.versions.toml` 关键选型锚点（M0 建仓时锁定当期最新稳定补丁号）：

```toml
[versions]
compileSdk = "36"
targetSdk = "36"
minSdk = "26"
javaTarget = "17"

agp = "9.0.0"                  # 若 M0 第三方插件尚未适配 9.0，统一在 build-logic 单点锁定 8.9.x
kotlin = "2.4.10"              # 与本机 Gradle / Compose Compiler Plugin 同步锁定
ksp = "2.4.10-2.0.0"
composeBom = "2026.10.00"      # 统一管理 androidx.compose.* 版本
navigation3 = "1.0.0"          # Jetpack Navigation 3 (androidx.navigation3)
kotlinxSerialization = "1.9.0"
kotlinxCoroutines = "1.10.2"
kotlinxImmutable = "0.4.0"
okhttp = "5.1.0"
room = "2.8.0"
datastore = "1.2.0"
tink = "1.18.0"
hilt = "2.57.0"
work = "2.11.0"
biometric = "1.2.0-alpha05"
browser = "1.9.0"              # Chrome Custom Tabs (OIDC PKCE)
splashscreen = "1.2.0"
junit5 = "5.13.0"
turbine = "1.2.1"
roborazzi = "1.82.0"
konsist = "1.0.0-beta.1"
detekt = "2.0.0-alpha.8"       # 若追求稳定可先锁定 1.23.8，随 2.0 GA 切换 dev.detekt
spotless = "8.0.0"
```

---

## 3. 多模块分层架构（AI-Native 零撞车 23-Module DAG）

为了让多位工程师与多个 AI Agent 可以**并行开发不同 Feature 而零 Git 冲突、零循环依赖**，本仓库根目录严格实行 **23-module Gradle DAG**（「1 个薄 App 壳 + 9 个 `:core:*` 基座 + 11 个 `:feature:*` 垂直功能模块 + `:baselineprofile` + `:benchmark`」）的分层拓扑。

### 3.1 精确模块目录树（当前 23 模块）

```text
fdbase-android/
├── app/                         # 极薄应用壳：FDBaseApplication（Hilt + WorkManager + PushTransport）、
│                                # MainActivity、Nav3 NavDisplay、SessionScopedViewModelStoreHost、
│                                # play/foss 双轨 Product Flavors、baseline-prof.txt、>=600dp ToneNavigationRail
├── baselineprofile/             # ART Baseline Profile 生成器模块（com.android.test）
├── benchmark/                   # Macrobenchmark 性能门禁模块（com.android.test，TTID < 400ms & < 1% 掉帧）
├── core/                        # 9 个核心基座模块
│   ├── model/                   # [纯 Kotlin JVM，零 Android 依赖] 不可变领域模型、FdbRoute 契约、
│   │                            # RFC 9457 ProblemError/ErrorCode、Capabilities、Tone IR AST
│   ├── common/                  # HumanError（含 Huma 422 字段级翻译）、HumanFormat、
│   │                            # AppDispatchers、AppResult、FdbLogger 脱敏日志
│   ├── tone/                    # Tone UI v1.3 纯 Foundation Compose 设计系统：ToneTokens.kt、
│   │                            # ToneTheme、ToneShapes(G²)、ToneTypography、ToneMotion、
│   │                            # ToneMarkdownText（可选中复制+代码块复制）、ToneNavigationRail 与全部基础原语
│   ├── toneir/                  # L1 Tone IR (tone.blocks/v1) 校验器 + 14 积木 + 9 图表原生渲染器
│   │                            # + ui-manifest `platforms` 移动端降级适配器
│   ├── security/                # Android Keystore + Tink Aead + DataStore 加密凭据仓、
│   │                            # OIDC PKCE Custom Tabs 协调器、SPKI Pinning、BiometricPrompt
│   ├── network/                 # OpenAPI 3.1 强类型 DTO/API 客户端、OkHttp 5 + Kotlinx Serialization、
│   │                            # 生命周期感知 SSE 客户端（Last-Event-ID）、多服务器路由与 401 单飞刷新
│   ├── database/                # Room (KSP) + SQLite WAL 离线只读缓存（按 server_id 隔离）
│   │                            # + OutboxSync 幂等写队列契约
│   ├── diagnostics/             # 3B 默认关闭双通道诊断与崩溃捕获（FDBCrashHandler + 确定性脱敏）
│   └── voicecapture/            # 1B Stage 3B 端侧语音采集引擎、PhoneCallStateObserver 与本地持久化
└── feature/                     # 11 个垂直 Feature 模块（零互引）
    ├── onboarding/              # 多服务器接入、/api/v1/capabilities 探活、fdb://pair 扫码/确认、OIDC PKCE
    ├── hub/                     # AI 指挥中心会话列表、工作台入口、动态 ui-manifest 导航
    ├── chat/                    # 流式 SSE 对话、ToneMarkdownText、离线乐观草稿入队、L0/L2 工具轨迹
    ├── approvals/               # 审批待办队列、ApprovalActionCard、可选生物识别确认拍板
    ├── spaces/                  # 空间总览、文件树预览、全局检索、L1 Tone IR 空间看板
    ├── settings/                # 服务器切换、外观皮肤、隐私锁、3B 双通道诊断开关与 L2 工程诊断
    ├── voicecapture/            # 1B Stage 3B 语音录制 UI、workspace-meetings 代理与 VFS 二进制上传
    ├── kb/                      # 空间知识库健康概览、分类检索、文档预览与治理提案审批
    ├── tables/                  # 多维表列表、视图与记录筛选、字段详情面板
    ├── calendar/                # 工作区日程议程分组、忙闲时间轴与插件未启用降级
    └── ontology/                # 本体对象 Schema、血缘详情与受控高风险动作执行（含 Dry-Run / 审批跳转）
```

### 3.2 严格单向依赖 DAG 铁律

```mermaid
flowchart TD
    APP[":app"]
    F1[":feature:onboarding"]
    F2[":feature:hub / chat / approvals"]
    F3[":feature:spaces / kb / tables / calendar / ontology / settings"]

    TONEIR[":core:toneir"]
    TONE[":core:tone"]
    NET[":core:network"]
    DB[":core:database"]
    SEC[":core:security"]
    COM[":core:common"]
    MOD[":core:model (Pure JVM)"]

    APP --> F1 & F2 & F3
    APP --> TONE & NET & SEC & DB

    F1 & F2 & F3 --> TONE & TONEIR & NET & DB & SEC & COM & MOD
    TONEIR --> TONE & MOD & COM
    NET --> SEC & MOD & COM
    DB --> MOD & COM
    SEC --> MOD & COM
    TONE --> MOD
    COM --> MOD
```

**物理隔离铁律**：
1. **`feature:*` 零互引**：任何 `:feature:A` 严禁在 `build.gradle.kts` 中依赖 `:feature:B`。需要跨模块协作时，只通过 `:core:model` 中的 `NavKey`（例如 `FdbRoute.ApprovalDetail(approvalId)` 或 `fdb://approvals/{id}`）发给顶层导航器。
2. **`:core:model` 零 Android 污染**：使用 `id("org.jetbrains.kotlin.jvm")`，严禁依赖任何 `android.*` 或 `androidx.*`（仅允许 `kotlinx-serialization-core` 与 `kotlinx-collections-immutable`），确保领域契约可在纯 JVM 上零开销运行与共享。
3. **`:core:tone` 零业务与网络依赖**：设计系统模块只认识 Token、几何、动效与无障碍原语，绝不依赖 `:core:network`、`:core:database` 或任何业务 DTO。
4. **`:core:security` 独占加密边界**：除 `:core:security` 外，其他任何模块**禁止**直接调用 `android.security.keystore.*`、`com.google.crypto.tink.*`、`SharedPreferences` 或 `X509TrustManager`。

### 3.3 Konsist 自动化架构棘轮

在 `:app` 的单元测试源集（或独立 `:architecture-test` 模块）中运行 **Konsist**，将所有分层与命名规则转化为 `./gradlew check` 的硬失败门禁：

```kotlin
class ArchitectureConstitutionTest {

    @Test
    fun `feature modules MUST NOT depend on or import other feature modules`() {
        Konsist.scopeFromProject()
            .files
            .filter { it.moduleName.startsWith("feature/") }
            .assertFalse { file ->
                val ownFeature = file.moduleName.removePrefix("feature/").substringBefore("/")
                file.imports.any { imp ->
                    imp.name.startsWith("com.fdbase.mobile.feature.") &&
                        !imp.name.startsWith("com.fdbase.mobile.feature.$ownFeature.")
                }
            }
    }

    @Test
    fun `core-model MUST remain pure Kotlin JVM without Android imports`() {
        Konsist.scopeFromModule("core/model")
            .files
            .assertFalse { file ->
                file.imports.any { it.name.startsWith("android.") || it.name.startsWith("androidx.") }
            }
    }

    @Test
    fun `ViewModels MUST NOT expose public MutableStateFlow or MutableSharedFlow`() {
        Konsist.scopeFromProject()
            .classes()
            .withNameEndingWith("ViewModel")
            .properties()
            .withoutPrivateModifier()
            .assertFalse { prop ->
                prop.hasType {
                    it.name.startsWith("MutableStateFlow") || it.name.startsWith("MutableSharedFlow")
                }
            }
    }

    @Test
    fun `only core-security may touch Keystore, Tink, or TrustManager APIs`() {
        Konsist.scopeFromProject()
            .files
            .filterNot { it.moduleName == "core/security" }
            .assertFalse { file ->
                file.imports.any { imp ->
                    imp.name.startsWith("com.google.crypto.tink.") ||
                        imp.name.startsWith("android.security.keystore.") ||
                        imp.name == "javax.net.ssl.X509TrustManager"
                }
            }
    }
}
```

### 3.4 状态管理、依赖注入与导航标准

1. **单向数据流（UDF）与 ViewModel 契约**：
   - 每个屏幕暴露**唯一**不可变状态流：`val uiState: StateFlow<ScreenUiState>`（状态类标注 `@Immutable`，列表字段使用 `ImmutableList<T>` 保证 Compose Strong Skipping 命中率）。
   - 使用 `stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), initialState)` 防止屏幕旋转重建流，同时在退到后台 5 秒后自动释放上游收集。
   - **一次性副作用（导航、Toast、触觉反馈、打开外部 Custom Tabs）**：统一使用 `private val _effects = Channel<UiEffect>(Channel.BUFFERED)` + `val effects: Flow<UiEffect> = _effects.receiveAsFlow()`，UI 层在 `LaunchedEffect` 中以 `repeatOnLifecycle(Lifecycle.State.STARTED)` 收集；**严禁使用 `LiveData`**，严禁将可建模为状态的错误弹窗塞进易丢失的 `SharedFlow(replay = 0)`。
2. **依赖注入（DI）策略**：
   - **M0–M2 默认基线：Hilt（纯 KSP，严禁 KAPT）**。零门槛支持 `hiltViewModel()`、`@HiltWorker`（WorkManager）与 Android 生命周期绑定，且对所有 AI 编程助手具备最高确定性。
   - **解耦纪律与 Metro DI 演进路径**：所有 Repository、UseCase、Service 构造器统一采用标准 `javax.inject.Inject` / `jakarta.inject.Inject` 注解与接口绑定，不把 Hilt 专属注解泄露到 `:core:model` 或纯领域逻辑中。当模块规模增长导致 KSP 增量编译超过 25s 时，可平滑切换至 **Metro DI 1.x**（Zac Sweers 的原生 Kotlin 编译器插件，零 KSP/KAPT、内建 `@ContributesBinding` 多模块聚合，编译提速 50%–80%）。
3. **导航架构：Jetpack Navigation 3 优先**：
   - 优先采用 **Jetpack Navigation 3（`androidx.navigation3`, 1.0+）**：由应用层直接持有可观察返回栈 `SnapshotStateList<FdbNavKey>`（元素实现 `@Serializable sealed interface FdbNavKey : NavKey`），交由 `NavDisplay` + 多模块贡献的 `EntryProvider` 渲染。
   - **天然收益**：返回栈成为单一可信状态（消灭 Nav2 隐式图不同步 Bug），并借助 **Scenes API** 在手机上自动单栏推栈、在折叠屏/平板上自动双栏呈现 `ListDetailScene`（对齐 Tone IR `SplitMasterDetail`）。
   - 若 M0 阶段某第三方组件暂需 Nav2，必须使用 **Type-Safe Compose Navigation 2.8+**（`@Serializable` 路由对象），**严禁任何字符串拼接路由（如 `"chat/$id?tab=$tab"`）**。

---

## 4. Tone UI v1.3 (`TN-BRAND-111`) 原生 Compose 落地规范

### 4.1 彻底剥离 Material 3 视觉污染与 `ToneTheme` 单源架构

Android 默认模板极易泄漏 Material 3 的紫灰底色、Dynamic Color 取色与大面积圆形水波纹，这与 Tone UI v1.3「简约不简单，克制不放肆（90/9/1 纯建筑中性美学）」完全冲突。

1. **禁止项**：
   - 严禁在 `:app` 或 `:feature:*` 中调用 `MaterialTheme(...)`、`dynamicLightColorScheme(...)`、`dynamicDarkColorScheme(...)` 或 `MaterialTheme.colorScheme.*`。
   - `:core:tone` **优先依赖 `androidx.compose.foundation` + `androidx.compose.ui`**（`BasicText`、`BasicTextField`、`clickable`、`Canvas`、`Popup`）构建 Tone 原语；如在 M0 阶段极克制借用少量 `compose.material3` 底层无障碍/ModalBottomSheet 容器，必须将其严格隔离在 `:core:tone` 内部并用 Tone 颜色/圆角/边框 100% 覆盖，**绝不向外暴露任何 `material3` 符号**。
2. **单源 Token 自动生成流水线**：
   - 唯一真源：[contracts/tone-tokens.json](../contracts/tone-tokens.json)（通过 [contracts/upstream-lock.json](../contracts/upstream-lock.json) 锁定上游 `fdbase/fdbase`）
   - 确定性生成：`python3 scripts/generate-tone-tokens.py` → [contracts/generated/ToneTokens.kt](../contracts/generated/ToneTokens.kt)（CI 运行 `--check` 校验零漂移，严禁手改生成文件）。
   - `:core:tone` 将生成常量封装为不可变 `@Immutable data class ToneColors` / `ToneTypography` / `ToneShapes` / `ToneSpacing` / `ToneMotion`，通过 `CompositionLocalProvider` 注入整棵 Compose 树，并通过 `LocalIndication provides TonePressIndication` 替换默认水波纹为克制的按压微缩与中性态叠层。
3. **企业白标与个人皮肤运行时叠加（ADR-0005 物种 3）**：
   - `ToneTheme(darkTheme = ..., brandOverride = ...)` 支持服务端下发的企业白标/个人皮肤纯 JSON Token 覆盖（仅允许覆写合法的 `--tone-accent`、`--tone-bg-*`、圆角密度等有限白名单字段，并经 WCAG AA 对比度防呆校验），**零可执行脚本注入**。

```kotlin
@Composable
fun ToneTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    brandOverride: ToneBrandOverride? = null,
    content: @Composable () -> Unit,
) {
    val baseColors = if (darkTheme) ToneColors.Dark else ToneColors.Light
    val resolvedColors = remember(baseColors, brandOverride) {
        brandOverride?.applySafely(baseColors) ?: baseColors
    }
    CompositionLocalProvider(
        LocalToneColors provides resolvedColors,
        LocalToneTypography provides ToneTypography.Default,
        LocalToneShapes provides ToneShapes.Default,
        LocalToneSpacing provides ToneSpacing.Default,
        LocalToneMotion provides ToneMotion.Default,
        LocalIndication provides TonePressIndication,
        LocalContentColor provides resolvedColors.ink,
        content = content,
    )
}
```

### 4.2 核心色板、几何、排版与单源弹簧物理参数

| 维度 | Tone UI v1.3 精确 Android 落地值 | 硬性视觉纪律 |
| :--- | :--- | :--- |
| **中性画布（Light / Dark）** | Light：`bg = #FFFFFF`、`subtle = #FAFAFA`、`recessed = #F4F4F5`、`border = #E8E8EB`、`ink = #09090B`、`inkMuted = #505056`<br>Dark（单调抬升）：`bg = #0A0A0B`、`recessed = #0F0F10`、`subtle = #121213`、`surface/card = #171719`、`popover = #1D1D20`、`elevated = #222225`、`border = #262629`、`ink = #FAFAFA` | **90/9/1 铁律**：90% 纯建筑中性底面、9% 墨色文字与发丝线、1% 单主 CTA（Light `#09090B` / Dark `#FAFAFA`）。严禁卡片套卡片、严禁渐变炫光与粉红/浅黄大块告警底、严禁 3dp 粗左彩条。 |
| **5 组语义状态色** | `success`（`#1A7E64` / Dark ink `#1FD8A4`）、`warning`（`#B87700` / `#FFC53D` 浅底必配边框）、`danger`（`#CE2D32` / Dark ink `#FF9592`）、`info`（`#2563A8` / Dark ink `#70B8FF`）、`ai`（`#5B5BD6` / Dark ink `#B1A9FF`） | 内联告警统一使用 `bgSubtle` 实底 + 1dp 语义细边框（`dangerBorder`/`warningBorder`）；仅异常或需操作时打扰，**禁止常驻自夸型绿色在线胶囊**。 |
| **实底优先（Solid-First）** | 卡片、顶栏、底栏、对话框、Popover、活跃 Pill 一律 **100% 不透明实底** | 仅允许在图片/视频媒体浮层上的微型操作徽章使用克制毛玻璃（Android 12+ `RenderEffect` 模糊 `14.dp`，API 26–30 优雅降级为半透明中性实底）。 |
| **G² 连续圆角（Squircle）** | `sm = 6.dp`、`md = 10.dp`、`lg = 16.dp`、`xl = 22.dp`、`pill = CircleShape`；平滑系数 `smoothing = 0.65f`（对齐 CSS `superellipse(1.75)`） | `:core:tone` 提供 `ToneContinuousRoundedCornerShape(radius, smoothing = 0.65f)`（基于 `Path` 三次贝塞尔曲率连续算法）；嵌套子元素严守同心公式 `inner = max(outer - padding, 2.dp)`。 |
| **双语排版与等宽数字** | `Instrument Sans`（Display）+ `Inter`（Latin UI）+ 系统 CJK 无衬线/可选内嵌子集化 `MiSans` + `IBM Plex Mono`（Code）；字重仅限 `400 / 500 / 600` | 字号硬底线 **`>= 12.sp`**；默认正文 `15.sp`（行高 `1.62`）；所有 KPI、金额、时间、版本号、表格数值强制 `fontFeatureSettings = "tnum"`；系统 `fontScale` 放大至 `2.0x` 布局不得重叠截断。 |
| **单源弹簧物理动效** | 直接对齐 `tone.mjs spring` Compose 精确常量：<br>• `snappy`：`spring(dampingRatio = 0.878f, stiffness = 577.8f)`（231ms）<br>• `pressRelease`：`spring(dampingRatio = 0.802f, stiffness = 1028.6f)`（225ms）<br>• `fluid`：`spring(dampingRatio = 0.9f, stiffness = 494.1f)`（260ms）<br>• `tactile`：`spring(dampingRatio = 0.75f, stiffness = 625f)`（288ms）<br>• `gentle`：`spring(dampingRatio = 0.95f, stiffness = 320f)`（362ms） | 高频控件切换严守 `<= 250ms`；**静息零噪音（Zero Idle Noise）**：严禁静息态 `rememberInfiniteTransition()` 持续呼吸/闪烁/旋转；监听 `Settings.Global.ANIMATOR_DURATION_SCALE == 0f` 时自动退化为 `snap()`。 |
| **触控与无障碍** | 最小可点击热区 **`48.dp × 48.dp`**（优先视觉紧凑 + 扩展最小触控槽）；图标按钮必配 `contentDescription` | 全站达标 **WCAG 2.1 AA**（正文 `>= 4.5:1`，图标与控件边框 `>= 3.0:1`）；列表项启用 `Modifier.semantics(mergeDescendants = true)` 减少 TalkBack 焦点碎片；单条列表严禁出现 `(1)` 等废话计数，严禁三段以上 `·` 串烧。 |

### 4.3 Edge-to-Edge（API 35/36 强制）、零闪烁启动与 IME 键盘避让

Android 16（API 36）已彻底移除 `windowOptOutEdgeToEdgeEnforcement` 逃生阀，全应用自第一行代码起必须原生适配 Edge-to-Edge：

1. **零闪白 / 零闪灰启动（Zero-FOUC）**：
   - 使用 `androidx.core:core-splashscreen` + `res/values/themes.xml`（`#FFFFFF`）与 `res/values-night/themes.xml`（`#0A0A0B`）锁死首帧窗口背景色，消除深色模式冷启闪白。
   - `MainActivity.onCreate()` 在 `super.onCreate()` 后、首个 `setContent` 前同步调用 `enableEdgeToEdge(statusBarStyle, navigationBarStyle)`，并在用户切换浅/深/跟随系统主题时通过 `DisposableEffect` 动态更新系统栏图标对比度。
2. **安全区与 IME 软键盘跟手避让**：
   - `AndroidManifest.xml` 中主 Activity 固定声明 `android:windowSoftInputMode="adjustResize"`，确保 WindowInsets IME 动画在 API 30+ 以 60/120Hz 同步跟手、在 API 26–29 正常上推。
   - 顶栏统一加 `Modifier.statusBarsPadding()`，底部 Tab 栏与表单底栏加 `Modifier.navigationBarsPadding()`；**Chat 输入框、评论栏与表单页面必须应用 `Modifier.imePadding()`**，并消费 `WindowInsets.ime` 与 `WindowInsets.navigationBars` 的最大值（`union`），避免键盘弹起时底部出现双倍空白。
3. **预测性返回手势（Predictive Back）**：
   - `AndroidManifest.xml` 开启 `android:enableOnBackInvokedCallback="true"`，全应用自定义抽屉与详情页通过 Compose `PredictiveBackHandler` 驱动平滑缩退动画。

### 4.4 L1 Tone IR（14 积木 + 9 图表）原生渲染映射与 `platforms` 降级

`:core:toneir` 必须在渲染前执行与服务端 `server/pkg/extsdk/tone_ir.go` 完全等价的**静态守卫校验**（`schema_version == "tone.blocks/v1"`、最大嵌套深度 `<= 16`、最大总节点数 `<= 200`、字段键满足 `^fld_[a-zA-Z0-9_]{1,60}$`、零 `<script`/`javascript:`/`on*=` 等 XSS 载荷），并通过 `contracts/tone-ir-golden.json` 黄金单测验证 100% 一致性：

| 分类 | Tone IR 类型（SSOT） | Android 原生 Jetpack Compose 渲染策略 |
| :--- | :--- | :--- |
| **布局容器（4）** | `AppPage`、`SplitMasterDetail`、`TabsContainer`、`PropertyDrawer` | `AppPage` → Tone 顶栏 + 滚动容器；`SplitMasterDetail` → 紧凑屏单栏推栈 / 展开屏（`>= 600.dp`）双栏分屏；`TabsContainer` → 无底槽 `floating` 分段切换（带隐藏占位防布局偏移）；`PropertyDrawer` → 原生可拖拽底部抽屉（`ToneBottomSheet`）。 |
| **数据展示（5）** | `MetricStrip`、`ChartBlock`、`DataGridBlock`、`KanbanBlock`、`DiffReviewBlock` | `MetricStrip` → 横滑等宽数字（`tnum`）指标带；`DataGridBlock` → 手机端默认紧凑卡片列表 + 可切换冻结首列横向滚表；`KanbanBlock` → `HorizontalPager` 分列吸附滑屏；`DiffReviewBlock` → 原生行级红/绿中性细框对比视图。 |
| **交互与动作（5）** | `FilterBarBlock`、`FormBlock`、`ApprovalActionCard`、`ExportDocButton`、`RunAgentButton` | `FilterBarBlock` → 横向可滚动筛选 Pill 芯片条；`FormBlock` → 原生校验表单（L0 默认可见字段 `<= 4` 项，高级字段折入 `ToneL2Disclosure`）；`ApprovalActionCard` → 单一主 CTA + 可选生物识别确认；`ExportDocButton` → 走 SAF（Storage Access Framework）保存/系统分享；`RunAgentButton` → 触发 SSE 执行流并展示温和进度。 |
| **9 种原生图表** | `LineArea`、`Bar`、`Combo`、`Donut`、`Funnel`、`Heatmap`、`MatrixHeatmap`、`RadialGauge`、`BreakdownBar` | 全部基于 **Compose `Canvas`（零 WebView / 零臃肿图表库）**绘制，统一消费 Tone 8 阶图表色板（`chart-1`..`chart-8`）、序列色板（`chart-seq-1..5`）与发散色板（`chart-div-*`）；浅色模式下 `chart-6 (#FFC53D)` 强制加中性描边保证 WCAG 对比度；内置触摸拖拽十字准线（`pointerInput` + 触觉反馈）与无障碍语义播报。 |

**`ui-manifest` 能力发现与 `platforms` 优雅降级规则**：
- 客户端解析 `GET /api/v1/extensions/ui-manifest` 返回的 `extensions[]`、`capabilities` 与 `slots[]`；
- 所有可选办公套件插件（`workspace-hub-chat`、`workspace-meetings`、`workspace-calendar`、`workspace-projects`）一律先经 `ui-manifest` 发现，再严格通过控制面扩展代理 `/api/v1/ext/routes/<slug>/*`（以及宿主 Headless Agent Run API `/api/v1/agent/runs`）调用；在未安装对应插件的精简 `fde` 服务端上，客户端自动隐藏入口或渲染温和 L0 降级态，严禁硬编码遗留内置工作区路由；
- 若某槽位 `render_tier == "l1"`（Tone IR），直接交由 `:core:toneir` 原生渲染；
- 若某槽位 `render_tier == "l2"`（Sandboxed iframe，如重型 ONLYOFFICE/桌面表单编辑器）且 `meta.platforms` **不含 `"mobile"`**，在导航列表中默认隐藏；若用户通过深链/引用直达该资源，渲染原生**降级摘要卡片**（展示 L0 人话标题、核心元数据与「在桌面端/浏览器中打开」安全外链按钮），**绝不强行嵌入不可控的移动端 iframe**。

### 4.5 自动化 Tone UI 与安全静态门禁（`TONE-ANDROID-001` .. `TONE-ANDROID-012`）

以下 12 条规则全部固化在 Detekt 自定义规则集、Konsist 测试与 Android Lint 中，随 `./gradlew check` 自动执行：

| 规则 ID | 守卫目标 | 触发即失败条件（示例） | 执行引擎 |
| :--- | :--- | :--- | :--- |
| **`TONE-ANDROID-001`** | 禁硬编码颜色 | 在 `:core:tone` 生成文件外出现 `Color(0x...)`、`Color.Red`/`Blue`/`Gray`、`android.graphics.Color.parseColor` | Detekt + Konsist |
| **`TONE-ANDROID-002`** | 禁 Material 3 视觉污染 | 在 `:app` 或 `:feature:*` 中导入或调用 `MaterialTheme.colorScheme`、`dynamicLightColorScheme`、`dynamicDarkColorScheme` | Konsist |
| **`TONE-ANDROID-003`** | 禁字号低于 12sp | 任意 `.sp` 字面量数值 `< 12`（含 `10.sp`、`11.sp`） | Detekt |
| **`TONE-ANDROID-004`** | 禁裸 `!!` 非空断言 | 生产源码（`src/main`）中出现 `!!` 操作符 | Detekt |
| **`TONE-ANDROID-005`** | 禁 `GlobalScope` 与非受控协程 | 生产源码中出现 `GlobalScope.launch` / `GlobalScope.async` / `runBlocking`（测试除外） | Detekt |
| **`TONE-ANDROID-006`** | 禁裸 `Log.*` / `println` 打凭据 | 生产源码中直接调用 `android.util.Log.*` 或 `println()`（统一走带脱敏的 `FdbLogger`） | Detekt + Lint |
| **`TONE-ANDROID-007`** | 禁已废弃加密库与明文存储 | 引入 `androidx.security:security-crypto` / `EncryptedSharedPreferences`，或在 `:core:security` 外调用 `getSharedPreferences` | Konsist + Gradle Guard |
| **`TONE-ANDROID-008`** | 禁裸错误穿透至 UI | 将 `Throwable.message` / `Exception.localizedMessage` 直接传入 `ToneToast`、`ToneAlert`、`UiState` 展示文案（仅允许进入 `HumanError.diagnostic`） | Detekt + Konsist |
| **`TONE-ANDROID-009`** | 禁静息无限动画 | 非加载态组件调用 `rememberInfiniteTransition()`（仅允许在显式 `ToneSpinner` / 活跃骨架屏白名单内使用，且须响应减少动态效果） | Detekt |
| **`TONE-ANDROID-010`** | 禁反射 JSON 库与不安全 TLS | 引入 `com.google.gson`、`moshi-reflect` 或实现空 `checkServerTrusted {}` / `HostnameVerifier { _, _ -> true }` | Konsist + Lint |
| **`TONE-ANDROID-011`** | 禁 S0/S1 界面技术黑话与多段串烧 | `strings.xml` 的非 `l2_*`/`dev_*` 键中出现黑话词表（`localhost`、`SPKI`、`PG17`、`OIDC`、`Slug`、`tok`、`ms` 等）或 3 段以上 `·` 拼接 | JUnit 资源单测 |
| **`TONE-ANDROID-012`** | Token 零漂移与跨 Feature 零互引 | `contracts/generated/ToneTokens.kt` 与 `tone-tokens.json` 哈希不一致，或 `feature:*` 存在横向 import | `check-android-repo.py` + Konsist |

---

## 5. 网络、SSE 流式、多服务端认证与离线策略

### 5.1 多服务器接入、能力协商与 `fdb://pair` 配对流

FDBase 原生支持用户同时连接多个私有化/团队/个人服务端实例，所有本地状态（凭据、缓存、推送路由、Outbox）**必须严格按 `server_id` 命名空间隔离**：

1. **接入前能力与版本兼容探活**：
   - 用户输入服务端地址或扫码后，首要调用免鉴权端点 `GET /api/v1/capabilities`；
   - 解析服务端版本、支持的认证方式（密码 / OIDC Providers / Pair Code）、客户端最低兼容版本（`minVersion` / `hardBlockBelow`）；
   - 判定为 `hardBlock` 时给出温和 L0 升级指引并阻止登入；判定为 `warn` 时顶部轻量提示（可忽略）；网络/证书异常走 `HumanError` 分类指引。
2. **`fdb://pair` 无密码配对（两步反 CSRF 铁律）**：
   - `AndroidManifest.xml` 注册 `fdb` Scheme（`host="pair"` 及领域路由）与 Verified HTTPS App Links；
   - 收到 `fdb://pair?origin=<url>&code=<code>` 后，**严禁静默直接兑换 Token**！必须先调用 `POST /api/v1/auth/pair-codes/preview`（非消耗只读接口）展示 L0 确认卡（目标工作区名称、操作账号与设备说明），待用户**显式点击「确认连接」**后，再调用 `POST /api/v1/auth/pair-codes/redeem` 完成绑定。
3. **TLS 与私有化局域网自签证书 SPKI Pinning**：
   - `res/xml/network_security_config.xml` 全局锁死 `cleartextTrafficPermitted="false"`，仅 `debug-overrides` 允许本地 `127.0.0.1` / `10.0.2.2` 与 `fdbased` 调试通信；
   - 企业内网或家庭局域网私有部署使用自签 HTTPS 证书时，采用 **TOFU + 用户人工核对指纹 + SPKI SHA-256 Pinning**：首次连接捕获证书公钥 SubjectPublicKeyInfo（SPKI）SHA-256 摘要，于 L2 展开区展示可读指纹并经用户二次确认后写入 `:core:security` 加密存储，后续所有请求通过自定义 `X509TrustManager` / OkHttp `CertificatePinner` **仅放行与该 `server_id` 绑定的精确 SPKI 哈希**，**绝对禁止绕过全局证书校验**。

### 5.2 OIDC PKCE 认证、Tink + Android Keystore 与生物识别锁

1. **OIDC PKCE 登录流（Chrome Custom Tabs 唯一合法）**：
   - 通过 `androidx.browser:browser` 拉起 **Chrome Custom Tabs** 访问 `/api/v1/auth/oidc/{slug}/login`（携带 S256 `code_challenge` 与高熵随机 `state`）；**严禁使用 `WebView`**（既破坏企业 SSO 免密态，又违反 RFC 8252）。
   - 认证回调经 Verified App Link 或 `fdb://auth/callback` 返回后，强校验 `state` 与 `code_verifier` 并换取服务端认证凭据（优先 `Authorization: Bearer fdb_...` 作用域 Token，免除 Cookie CSRF 复杂性；如采用会话 Cookie 亦只存加密凭据仓并附带同源 `Origin` 头）。
2. **硬件 Android Keystore + Google Tink + Proto DataStore（彻底弃用 `EncryptedSharedPreferences`）**：
   - `androidx.security:security-crypto` 已官方废弃且存在主线程 I/O 与 OEM 损坏风险，**本仓零引入**。
   - 凭据仓标准实现：
     - 使用 Tink `AndroidKeysetManager` 在 Android Keystore 中生成受硬件保护（优先 StrongBox / TEE）的主密钥 `android-keystore://fdbase_master_key`，派生 `AES256_GCM` `Aead` 原语；
     - 通过 Jetpack **Proto DataStore** 自定义 `Serializer<VaultCredentialsProto>`，在后台 `Dispatchers.IO` 协程中对整份 Proto 字节流执行 `aead.encrypt(bytes, associatedData = serverNamespace)` / `aead.decrypt(...)`；
     - `AndroidManifest.xml` 强制 `android:allowBackup="false"`，并在 `res/xml/data_extraction_rules.xml` 中显式 `exclude` Tink Keyset 与凭据 DataStore 目录，杜绝云备份或 `adb backup` 泄漏凭据；
     - 遭遇极端 OEM 升级导致 Keystore 密钥失效（`AEADBadTagException` / `KeyStoreException`）时，安全清除损坏密文并温和引导用户重新配对，绝不崩溃死循环。
3. **可选生物识别锁**：
   - 基于 `androidx.biometric:biometric` 提供「应用切回解锁」与「高风险审批动作二次确认」（`BIOMETRIC_STRONG or DEVICE_CREDENTIAL`）；默认不强制阻断未配置锁屏的测试机，但企业策略可下发强制开启。

### 5.3 网络栈、零反射序列化与生命周期感知 SSE

1. **OkHttp 5 + Kotlinx Serialization（零反射）**：
   - 全部 API 请求与 DTO 均由 `kotlinx-serialization-json`（`ignoreUnknownKeys = true`、`explicitNulls = false`、`coerceInputValues = true`）编译期生成，对服务端新增可选字段天然向前兼容，且对 R8 Full Mode 零额外 `-keep` 负担；**严禁引入 Gson**。
   - **401 刷新防风暴**：OkHttp `Authenticator` 内部通过 `Mutex` 实现单飞（Single-Flight）刷新，并发 401 请求仅触发 1 次凭据刷新，失败即原子清退至当前服务器重新认证态。
   - **RFC 9457 与 Huma 422 解析**：统一拦截非 2xx 响应，优先解析 `application/problem+json` 中的 `code`、`status`、`detail`、`params` 与 Huma `errors: [{ location, message }]`，封装为强类型 `ApiProblemException` 交由 `:core:common` `HumanError.present(...)` 翻译为 L0 业务人话 + 字段级错误提示。
2. **生命周期感知 SSE 流式引擎**：
   - 消费 `/api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events`（经 `ui-manifest` 发现并严格校验路径段防穿越）、`/api/v1/auth/events`、系统更新事件等 SSE 流，封装为冷流 `Flow<SseFrame>`：
     - **断点续传**：实时持久化最新 `id` / `X-Last-Event-ID` 与 `after_seq`，每次重连自动注入 `Last-Event-ID` Header 与 `after_seq`，保证断网/切网不丢字、不重复；
     - **退避与优雅停机**：按 Jitter 指数退避（`1s → 2s → 4s → 8s → max 30s`）重连；遇到 `401`/`403`、`auth_revoked`/`kill_switch` 或可选插件路由 `404`/`501`（`plugin_unavailable`）立即终止不重试；识别服务端 `event: shutdown` 后等待安全窗口再探活；
     - **前台保活 / 后台省电**：结合 `ProcessLifecycleOwner` 与 `ConnectivityManager.NetworkCallback`，退到后台超过 15 秒自动优雅关闭长连接以保护电量，返回前台或网络切换（Wi-Fi ↔ 5G）时即刻带 `Last-Event-ID` 恢复。

### 5.4 离线只读缓存、幂等 Outbox 与双轨推送边界

| 能力 | 落地方案 | 边界与铁律 |
| :--- | :--- | :--- |
| **离线只读缓存** | **Room（KSP）+ SQLite WAL** | 所有表强制带 `server_id` 字段与索引；采用 Stale-While-Revalidate，断网时展示最近缓存会话/资料/表格并配合顶部温和离线条；高敏企业租户支持可选 SQLCipher 加密开关。 |
| **幂等写队列（Outbox）** | `outbox_mutations` 表 + **WorkManager** | 仅允许草稿、普通消息、轻状态更新进入离线队列，每条自带 UUIDv7 `Idempotency-Key`；联网后由 WorkManager（`NetworkType.CONNECTED`、`BackoffPolicy.EXPONENTIAL`）串行回放。**审批拍板、删除资源、权限修改严禁离线盲写**。 |
| **推送通知双轨（零内容泄漏）** | **FCM（Play 变体）+ UnifiedPush（FOSS/内网变体）** | 推送服务抽离为 `:core:push-api` 接口，Play 渠道注入 FCM，开源/私有无 GMS 渠道注入 UnifiedPush 或静默周期同步。**零内容泄漏红线**：经过第三方推送通道的 Payload **仅允许携带 `{ server_id, event_type, resource_id }`**，严禁携带对话正文、文档片段或审批敏感内容；客户端被静默唤醒后经已认证 HTTPS 回源拉取，再在本地渲染通知。 |

---

## 6. 性能、包体与四层测试金字塔

### 6.1 硬性性能与包体预算

| 指标 | 生产红线预算 | 工程保障手段 |
| :--- | :--- | :--- |
| **冷启动（TTID）** | **`< 400ms`**（中端真机 Release） | `Application.onCreate()` 零同步磁盘 I/O 与重初始化；引入 `androidx.startup` 延迟初始化；打入 **Baseline Profiles**（`:baselineprofile`）。 |
| **帧率与流畅度** | **60 / 120Hz 掉帧率 `< 1%`** | Compose Strong Skipping + `@Immutable` 状态 + `LazyColumn` 稳定 `key`/`contentType`；**Macrobenchmark**（`:benchmark`）自动化度量 Hub 滚动、Chat 高频 SSE 追加渲染与抽屉展开帧耗时。 |
| **Compose 可跳过率** | **Skippable `>= 95%`** | CI 定期生成 Compose Compiler Metrics，审查并消灭 `Unstable` 参数传递与热路径 Lambda 分配。 |
| **Release 包体体积** | **分 ABI（`arm64-v8a`）APK / AAB 交付 `<= 18 MB`** | 默认开启 **R8 Full Mode** + `isShrinkResources = true`；字体按需子集化（不打包全量多字重巨型 CJK TTF）；严禁引入重型商业分析/埋点 SDK。 |
| **内存与主线程卫生** | **零泄漏 / 零 StrictMode 违例** | Debug 构建默认启用 `StrictMode`（捕获主线程磁盘/网络访问）与 **LeakCanary**；CI 禁止合并含已知泄漏的 PR。 |

### 6.2 四层必跑测试金字塔

任何代码改动合并前，必须按层级通过对应自动化门禁（AI Agent 执行 TDD 时先写 Layer 1/2 测试再写实现）：

1. **Layer 1 — JVM 契约与逻辑单测（毫秒级，零模拟器）**：
   - 工具栈：**JUnit 5** + `kotlinx-coroutines-test` + **Turbine**（`StateFlow` / `Channel` 状态机逐帧断言）+ **OkHttp `MockWebServer`**。
   - 必测范围：OpenAPI 3.1 DTO 序列化向前兼容、RFC 9457 & Huma 422 → `HumanError` 翻译表、SSE `Last-Event-ID` 断线续传与退避逻辑、`fdb://pair` 两步反 CSRF 状态机、Tink + DataStore 加密序列化、**`contracts/tone-ir-golden.json` 全量 14 积木 + 9 图表解析与 XSS 拒绝测试**。
2. **Layer 2 — Tone UI 视觉截图回归（CI 无模拟器可跑）**：
   - 工具栈：**Roborazzi**（优先，基于 Robolectric + Compose UI Test，支持真实交互状态与跨模块预览；可与 Paparazzi 互补）。
   - 必测范围：`:core:tone` 全部设计系统原语、`:core:toneir` 全部 14 积木 + 9 图表、核心 Feature 首屏，均覆盖 **Light + Dark + `fontScale = 1.5f`** 黄金截图比对，阻断任何样式回归或 Material 3 视觉渗透。
3. **Layer 3 — 静态架构、规范与 Token 门禁**：
   - 工具栈：**Konsist**（DAG 依赖、零 Feature 互引、零明文存储）+ **Detekt**（`TONE-ANDROID-001..010`）+ **Spotless / ktlint**（代码格式零分歧）+ **Android Lint**（`warningsAsErrors = true`）+ `python3 scripts/generate-tone-tokens.py --check`。
4. **Layer 4 — 本地 ADB / Emulator 直连真实 `fdbased` 黑盒 E2E**：
   - 在本机启动真实 `fdbased` + 临时 PG17 实例，使用 `adb reverse tcp:18080 tcp:18080` 将本地测试服务端映射至模拟器或真机，运行 `connectedDebugAndroidTest`（Compose UI Testing）：
     - 完整走通：`/api/v1/capabilities` 探活 → `fdb://pair` 预览与确认配对 → Hub 加载 → Chat SSE 流式逐字渲染 → Approval 审批拍板 → 断网离线可读与恢复重连 → 零崩溃与零 `Log` 凭据泄露。

---

## 7. CI/CD（`ubuntu-latest`）与分阶段落地路线图（M0 → M3）

### 7.1 GitHub Actions CI/CD 与分发安全边界

1. **100% `ubuntu-latest` 零昂贵 Runner 依赖**：
   - Android 构建、JUnit 5 单测、Konsist 架构门禁、Detekt/Spotless/Lint 与 Roborazzi 截图回归**全部在 `ubuntu-latest` + OpenJDK 21 上高速跑通**，无需 macOS Runner。
   - **安全与卫生硬红线**：
     - 全部 GitHub Actions 必须锁定 **40 位完整 Commit SHA**（由 `scripts/check-android-repo.py` 强制校验）；
     - Workflow 默认声明最小权限 `permissions: { contents: read }` 与 `concurrency: { group: ..., cancel-in-progress: true }`；
     - 使用 `gradle/actions/setup-gradle` 开启只读/受控依赖缓存与校验。
   - **标准 5 项本地与 CI 门禁命令**（在 `ubuntu-latest` 与本机全绿运行）：
     ```bash
     python3 scripts/generate-tone-tokens.py --check
     python3 -m unittest scripts/test_generate_tone_tokens.py -v
     python3 scripts/check-android-repo.py
     python3 scripts/check-android-constitution.py
     ./gradlew check :app:assembleFossDebug :app:assemblePlayDebug :app:assembleFossRelease :app:assemblePlayRelease :app:assembleFossDebugAndroidTest :baselineprofile:assemble :benchmark:assemble :core:tone:verifyRoborazziDebug :core:toneir:verifyRoborazziDebug :app:verifyRoborazziFossDebug :app:verifyRoborazziPlayDebug --stacktrace
     ```
2. **三轨分发与签名规范**：
   - **Google Play 轨道**：CI 构建 R8 Full Mode + Baseline Profile 签名 **AAB（Android App Bundle）**，按 Tag 自动推送至 Internal Testing → Production；
   - **GitHub Releases 独立签名 APK（企业内网 / MDM / 无 GMS 友好）**：产出分 ABI（`arm64-v8a`、`armeabi-v7a`）与通用 APK 及 `SHA256SUMS.txt`；
   - **开源 FOSS 变体（Product Flavor `foss` vs `play`）**：`play` 变体接入 FCM，`foss` 变体 100% 无闭源 GMS 依赖（接入 UnifiedPush / 轮询），保证开源社区与 F-Droid 生态可直接从源码完整编译运行；
   - **零密钥入仓铁律**：Release Keystore（`*.jks` / `*.keystore`）、`keystore.properties` 与 Play Service Account JSON 永久列入 `.gitignore`，仅通过 GitHub Environments Encrypted Secrets 在发版 Workflow 内存解密使用。

### 7.2 分阶段落地路线图（M0 → M3）

| 里程碑 | 核心交付目标 | 机器可验证验收标准（DoD） |
| :--- | :--- | :--- |
| **M0：工程骨架与绿色 CI 基线** | 建立根目录 Gradle 9 + `libs.versions.toml` + `build-logic/` + `:app` + `:core:*` 骨架；接入生成的 `ToneTokens.kt`、`ToneTheme`（Light/Dark + G² 圆角 + Spring）、`HumanError` 与 `ToneIR` 校验器；落地 Konsist + Detekt + Spotless + Roborazzi 首张截图。 | 1. 本机与 GitHub Actions `ubuntu-latest` 执行 **`./gradlew check` 100% 绿灯**；<br>2. `tone-ir-golden.json` 14 积木 + 9 图表校验全通过；<br>3. `TONE-ANDROID-001..012` 全部生效并有正反单测验证。 |
| **M1：核心闭环 MVP（接入 · 指挥中心 · 审批）** | 交付 `feature:onboarding`（`/api/v1/capabilities` + `fdb://pair` 两步配对 + OIDC PKCE Custom Tabs + Tink Keystore + SPKI Pinning）、`feature:hub`、`feature:chat`（SSE `Last-Event-ID` 流式渲染）、`feature:approvals`（`ApprovalActionCard` + 生物识别可选确认）；首批高频 Tone IR 原生积木渲染。 | 1. Layer 1/2/3 CI 门禁全绿；<br>2. Layer 4 本地 `adb reverse` 直连真实 `fdbased` + PG17 跑通全链路黑盒 E2E（配对 → 对话流式 → 审批拍板）；<br>3. 全界面零 Material 3 渗漏、零裸 `err.message`。 |
| **M2：全工作区能力、14+9 Tone IR 与离线增强** | 交付 `feature:{spaces,kb,tables,ontology,settings}` 与按 `ui-manifest` 发现的插件消费视图（`/api/v1/ext/routes/<slug>/*` + Tone IR，零内置办公路由耦合）；补齐全部 **14 种 Tone IR 积木 + 9 种 Canvas 原生图表**与 `ui-manifest` `platforms` 降级；落地 Room 多服务器离线缓存 + WorkManager Outbox 幂等回放 + 企业白标/个人皮肤 JSON 加载；建立 `:baselineprofile` 与 `:benchmark`。 | 1. 14 积木 + 9 图表 Roborazzi Light/Dark/1.5x 字体截图回归 100% 通过；<br>2. 断网可读缓存 + 联网幂等回放单测与真机验证通过；<br>3. Release 冷启 TTID `< 400ms`、掉帧率 `< 1%`。 |
| **M3：生产发布、大屏自适应与双轨分发** | 落地 Navigation 3 `Scenes` 折叠屏/平板双栏自适应；落地 `play`（FCM）与 `foss`（UnifiedPush）零内容泄漏双轨推送；R8 Full Mode 压包、LeakCanary 零泄漏审计与自动化发版流水线（Play AAB + GitHub Releases 签名 APK + `SHA256SUMS.txt`）。 | 1. `arm64-v8a` Release 包体 `<= 18 MB`；<br>2. `play` 与 `foss` 双变体在 `ubuntu-latest` 全绿构建；<br>3. 推送载荷审计确认零明文业务数据，完成首个正式版 Tag 发布。 |
