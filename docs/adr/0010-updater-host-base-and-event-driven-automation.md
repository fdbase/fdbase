---
description: 软件更新器「L1 宿主底座（90%，不插件化）× 配置与事件驱动运维扩展（10%）」架构边界、双轨清单与诚实四态契约、生命周期事件规范与验收门禁；设计或改动更新器、发布通道或升级运维自动化前必读。
---

# ADR-0010：软件更新器的「宿主底座 × 事件扩展」90/10 架构边界

- **状态**：Accepted (2027-01-02)
- **演进 / 扩展**：[DECISIONS.md](../DECISIONS.md)（`#2`、`#26`）· [ADR-0002 插件宪法](0002-unified-workspace-and-plugin-constitution.md) · [ADR-0003 NSH 原生桌面端](0003-nsh-native-desktop-architecture.md) · [ADR-0008 统一 AI 中枢](0008-unified-agent-hub-and-parent-child-plugins.md)
- **适用范围**：`server/crates/fdbase-updater/`、`server/bins/fdbase-updater-bin/`、`server/crates/fdbase-server/src/routes/updater.rs`、`apps/NSH/crates/fdbase-nshm/src/updater/`、`apps/web/src/views/settings/`、`apps/NSH/src/views/settings/`

---

## 1. 背景与核心张力

随着 FDBase 完成「L1 微核 + 两层父子插件 + 外部 MCP/Skill」全插件化收口（[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md)），架构演进中自然出现一个高频问题：**软件更新器（Updater）是否应该抽离成可插拔的 Core Plugin 或 Community Plugin？**

回答这一问题必须同时直面两类现实需求：

1. **宿主生存与供应链底线**：软件更新直接涉及替换运行中的可执行二进制或 macOS `.app` 包、执行升级前数据库备份与 `/healthz` 健康回滚，并在插件宿主、WASM 沙箱或前端 Bundle 损坏时承担唯一救命恢复通道。
2. **企业与自动化运维差异化**：自托管团队与企业私有化（Fit-Out）客户往往需要切换内网更新镜像、轮换自定义签名公钥，并在「发现新版本 → 飞书/企微/邮件告警 → HITL 审批 → 凌晨维护窗口静默升级」上编排各异的策略。

若把更新器整体插件化，将击穿安全边界与防变砖底座；若把通知、审批、定时窗口全部硬编码进 L1 更新内核，又会违背「官方主仓不维护第三方 SaaS 通道」（`DECISIONS #13`）与微核极简原则。因此本 ADR 确立 **90/10「宿主底座 × 事件扩展」** 架构边界。

---

## 2. 核心决策：90/10 架构切分

### 2.1 留在宿主底座（90%，绝不插件化）

软件更新的**全部高权执行链路与安全校验原语**永久归属 L1 宿主底座（服务端 `fdbase-updater` / `fdbase-updater-bin` 与桌面端 `fdbase-nshm::updater`），绝不降级为可卸载/可替换插件：

- **双轨解耦的版本检查**：服务端二进制走 `manifest.json`，macOS NSH 桌面端走独立的 `desktop-manifest.json`（同时感知所连服务端版本元信息，但升级生命周期完全解耦，避免服务端升级误触发桌面包替换）。
- **先验签再解析与防降级校验**：严格执行 **Pre-parse Ed25519 分离签名验签**（先对原始字节流验签，通过后才交 `serde_json` 解析）、签名 `key_id` 绑定与吊销检查、单调递增防降级序列号 `seq`、清单过期时间 `expires_at` 及 SemVer 2.0.0 兼容地板校验。
- **Fail-closed 下载与完整性校验**：受控出站客户端防 SSRF，下载产物强制校验预期 SHA-256 摘要与签名，任何校验失败、缺签或截断均 fail-closed 中止。
- **强平台绑定的原子替包与安全切换**：
  - Linux / macOS 服务端：执行升级前 `pg_dump` 备份与 `CutOffActivitySnapshot` 非中断工作负载评估（放行可存活的 `agent-shim` 会话，等待未结束录音/直连 Turn/迁移），再执行单二进制原子 swap；
  - macOS NSH 桌面端：检测真实 `.app` 路径并拦截只读卷 / AppTranslocation，生成 `0700` 独立交接脚本 `apply-update.sh`，完成 `.app` 原子替换、`.bak` 自动回滚与重启拉起；
  - Docker 容器部署：自动识别运行形态并禁用原地二进制替换，返回只读镜像升级指引（`docker compose pull && docker compose up -d`）；
  - iOS 移动端：完全服从 App Store 分发与审核机制，严禁在客户端内置热更新或二进制自替换。
- **探活回滚与本地状态持久化**：切换后自动探活 `/healthz`，超时或异常立即触发二进制/包自动回滚；服务端升级发布与任务台账落 PG17（`0005_updater_ledger.sql`），桌面端状态以 `0600` 持久化至 `<data_dir>/updater-state.json`。

#### 为什么绝不插件化（四条架构硬约束）

1. **信任根与供应链安全**：更新器拥有覆写宿主二进制、操作升级前数据库快照及重启进程的最高权限，与 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md) 定义的插件最小权限与沙箱隔离正交；将更新执行器插件化等同于向插件层敞开提权与供应链投毒后门。
2. **作用域根本不匹配**：Core Plugins 是面向业务的 **Space 级**可开关能力（如知识库、多维表、AI 对话），而软件更新属于整机 / 整个 App / 整个实例的 **Host 级**生命周期能力，无法也不应按 Space 启停。
3. **自举与防变砖（救命通道隔离）**：当插件宿主、WASM 沙箱、第三方 Sidecar 或前端 Bundle 因缺陷无法启动时，L1 宿主更新与自动回滚是唯一不依赖上层健康度的恢复通道；更新器绝不能依赖可能损坏的插件系统完成加载。
4. **分发形态深度绑定运行壳**：单二进制 swap、systemd socket 交接、Docker 不可变镜像、macOS 公证 `.app` Bundle 与 iOS App Store 规则完全耦合底层宿主形态，强行抽象通用“更新驱动插件”只会制造脆弱的伪抽象与安全盲区。

### 2.2 留给配置与现有扩展生态（10%，天然可插拔）

所有**非高权、面向组织策略与外围协作**的差异化需求，完全通过**配置化注入**与**事件驱动编排**承接，零新增专用更新插件体系：

1. **更新源与公钥配置化（已原生支持）**：
   - 通过 `manifest_url`（PG17 组织系统设置 `update_manifest_url` 优先，回退环境变量与默认源）与 `KeyRing`（支持原始 Base64 / RFC 8410 SPKI PEM 多公钥、密钥轮换与吊销列表），无缝在官方源（`https://fdbase.com/releases/manifest.json`、`https://fdbase.com/releases/desktop-manifest.json`）、企业内网镜像及私有 Fit-Out 发布源间切换。
   - 统一收口 **`stable` / `beta` 双通道**（拒绝历史冗余通道名），并强制执行 **诚实四态契约**（`up_to_date` / `available` / `unconfigured` / `check_failed`）：未配置更新源或拉取验签失败时**绝不伪造“已是最新”假绿灯**。
2. **运维自动化事件驱动（Event-Driven Ops）**：
   - 宿主更新器保持纯原子执行语义，仅在关键状态跃迁时对外抛出**只读标准生命周期事件**（建议事件契约见下表），绝不内置飞书/企微/Slack/邮件客户端或审批流引擎。
   - 上层策略由现有 **`core.agent.workflows`（Workflow）/ `core.agent.bots`（Bot）/ MCP / 外部 Webhook** 自由订阅与编排——例如：「监听 `updater.available` → 汇总 Release Notes 推送飞书/企微/邮件 → 发起 HITL 人工审批卡片 → 在凌晨 03:00 维护窗口调用需 `Owner/Admin` 鉴权的受控管理接口 `POST /api/v1/updater/apply` 自动触发升级 → 根据 `updater.completed` / `updater.rolled_back` 回传运维战报」。

#### 建议的标准只读生命周期事件契约

| 事件名 | 触发时机 | 最小只读载荷（无敏感凭据） | 典型自动化消费方 |
| :--- | :--- | :--- | :--- |
| `updater.available` | 验签通过且发现更高等级 SemVer 版本 | `target`（`server`/`desktop`）、`channel`、`current_version`、`latest_version`、`published_at`、`notes_summary` | Workflow 推送通知、发起 HITL 升级审批 |
| `updater.downloading` | 开始下载或拉取目标版本制品 | `job_id`、`target_version`、`source_url`、`size_bytes` | 运维看板状态同步 |
| `updater.verified` | 制品 SHA-256 与 Ed25519 校验全部通过 | `job_id`、`target_version`、`verified_sha256` | 记录合规审计、等待维护窗口切换 |
| `updater.completed` | 原子替包且 `/healthz` 探活通过 | `job_id`、`from_version`、`to_version`、`duration_ms` | 发送升级成功战报与变更摘要 |
| `updater.rolled_back` | 替包或 `/healthz` 探活失败并已自动回滚 | `job_id`、`from_version`、`to_version`、`reason`、`backup_ref` | P1 告警值守、锁定自动重试 |
| `updater.failed` | 检查失败、验签拒收或预检阻塞 | `job_id`（可选）、`phase`、`error_code`、`sanitized_message` | 告警排查更新源/证书/磁盘异常 |

---

## 3. 架构边界总表与分层流向

### 3.1 职责边界与实现指针

| 职责 | 归属层 | 理由 | 现有实现指针 |
| :--- | :--- | :--- | :--- |
| 服务端清单解析、预验签、防降级 `seq` / `expires_at` | L1 宿主底座（90%） | 信任根入口，必须 fail-closed 且先验签再解析 | [manifest.rs](../../server/crates/fdbase-updater/src/manifest.rs)、[crypto.rs](../../server/crates/fdbase-updater/src/crypto.rs) |
| 服务端状态机、升级前 `pg_dump`、原子 swap、`/healthz` 自动回滚 | L1 宿主底座（90%） | 最高系统权限与防变砖救命通道 | [atomic.rs](../../server/crates/fdbase-updater/src/atomic.rs)、[state_machine.rs](../../server/crates/fdbase-updater/src/state_machine.rs)、[runtime.rs](../../server/crates/fdbase-updater/src/runtime.rs)、[main.rs](../../server/bins/fdbase-updater-bin/src/main.rs) |
| 服务端检查/验签/应用 HTTP 管理接口与 PG17 台账 | L1 宿主底座（90%） | 强绑定 `Owner/Admin` 鉴权、Docker 模式护栏与审计账本 | [service.rs](../../server/crates/fdbase-updater/src/service.rs)、[updater.rs](../../server/crates/fdbase-server/src/routes/updater.rs)、[0005_updater_ledger.sql](../../server/migrations/0005_updater_ledger.sql) |
| 桌面端独立 `desktop-manifest.json` 验签、下载与 `.app` 原子替包/`.bak` 回滚 | L1 宿主底座（90%） | 强绑定 macOS Bundle 与本地 `0600`/`0700` 进程交接 | [mod.rs](../../apps/NSH/crates/fdbase-nshm/src/updater/mod.rs)、[macos_handoff.rs](../../apps/NSH/crates/fdbase-nshm/src/updater/macos_handoff.rs)、[types.rs](../../apps/NSH/crates/fdbase-nshm/src/updater/types.rs) |
| `stable`/`beta` 双通道、诚实四态 DTO 与设置页交互展示 | L1 宿主底座 + 配置（90%/10% 交界） | 跨端语义单一真源，杜绝无源假绿灯 | [updater.rs (DTO)](../../server/crates/fdbase-proto/src/dto/updater.rs)、[settings.rs](../../server/crates/fdbase-core/src/settings.rs)、[GeneralUpdaterPanel.tsx](../../apps/web/src/views/settings/GeneralUpdaterPanel.tsx)、[UpdaterSection.tsx](../../apps/NSH/src/views/settings/UpdaterSection.tsx) |
| 自定义更新源镜像、内网 Fit-Out 源与多公钥轮换/吊销 | 配置层（10%） | 零代码变更切换信任根与分发镜像 | [settings.rs](../../server/crates/fdbase-core/src/settings.rs)（`update_manifest_url`）、[crypto.rs](../../server/crates/fdbase-updater/src/crypto.rs)（`KeyRing`） |
| 新版通知、HITL 审批、维护窗口定时升级、战报推送 | 现有扩展生态（10%） | 第三方通道与审批策略千人千面，不污染微核 | [events.rs (proto)](../../server/crates/fdbase-proto/src/dto/events.rs)（`SystemEvent::Updater*`）、[events.rs (updater)](../../server/crates/fdbase-updater/src/events.rs)（`UpdaterEventHub`）、[workflow_scheduler.rs](../../server/crates/fdbase-server/src/workflow_scheduler.rs)、[updaterLiveBus.ts](../../apps/web/src/state/updaterLiveBus.ts)、[workflowConstants.ts](../../apps/web/src/views/workflows/workflowConstants.ts) |

### 3.2 宿主底座与事件扩展交互图

```mermaid
flowchart LR
    subgraph CFG["配置注入（10% · 零代码切换）"]
        SRC["manifest_url\n官方源 / 企业内网镜像 / Fit-Out"]
        KEYS["KeyRing\nEd25519 多公钥 · 轮换 · 吊销"]
        CH["通道与模式\nstable / beta · binary / docker"]
    end

    subgraph HOST["L1 宿主底座（90% · 不可插件化）"]
        CHECK["双轨检查与先验签再解析\nmanifest.json / desktop-manifest.json\n防降级 seq · expires_at · 诚实四态"]
        FETCH["Fail-closed 下载与校验\nSHA-256 + Ed25519"]
        SWAP["原子替包与探活回滚\n单二进制 swap + /healthz\nmacOS .app 替换 + .bak 脚本\nDocker 只读指引"]
        LEDGER["持久化与状态快照\nPG17 updater 台账 / updater-state.json"]
        CHECK --> FETCH --> SWAP --> LEDGER
    end

    subgraph OPS["现有扩展生态（10% · 事件驱动运维）"]
        BUS["只读生命周期事件\nupdater.available / verified /\ncompleted / rolled_back / failed"]
        WF["core.agent.workflows / Bots\nMCP / 外部 Webhook"]
        HITL["通知与 HITL 审批\n飞书 / 企微 / 邮件 · 维护窗口"]
        BUS --> WF --> HITL
    end

    SRC & KEYS & CH --> CHECK
    CHECK -.->|"只读事件"| BUS
    FETCH -.->|"只读事件"| BUS
    SWAP -.->|"只读事件"| BUS
    HITL -->|"受控鉴权调用 Owner/Admin\nPOST /api/v1/updater/apply"| SWAP
```

---

## 4. 明确的非目标（Non-Goals）

1. **不引入独立「更新插件槽位」**：不在 `ManifestV2` 中新增 `UpdaterProvider` 插件类型，绝不允许第三方 WASM/Sidecar 插件接管验签、磁盘写二进制或重启宿主进程。
2. **不在 L1 更新器内置 IM/邮件通道或调度引擎**：不在 `fdbase-updater` 中硬编码飞书、企微、钉钉、Slack、SMTP 通知或 Cron 审批流，所有编排均复走 `core.agent.workflows` / `core.agent.bots` / MCP / Webhook。
3. **不绕过平台分发合规边界**：不为 iOS 实现热更新或绕过 App Store 的二进制自替换；不为 Docker 容器强行覆盖容器内只读二进制。
4. **不提供「无源默认假绿灯」**：在未配置更新源或网络/验签失败时，不为了 UI 美观而伪报 `up_to_date`。

---

## 5. 现状对齐与验收门禁（Verification & Conformance）

### 5.1 当前实现状态 vs 后续增量补齐

| 能力项 | 当前状态 | 说明 |
| :--- | :--- | :--- |
| L1 服务端更新底座（`fdbase-updater` + `fdbase-updater-bin` + `/api/v1/updater/*`） | **已落地** | 含 pre-parse Ed25519 验签、`KeyRing` 轮换/吊销、防降级 `seq` / `expires_at`、SHA-256 校验、升级前 `pg_dump`、单二进制原子 swap、`/healthz` 自动回滚、Docker 只读护栏与 PG17 台账 |
| NSH 桌面端双轨更新器（`fdbase-nshm::updater`） | **已落地** | 含独立 `desktop-manifest.json` 验签、fail-closed SHA-256、honest `Unconfigured`、`<data_dir>/updater-state.json` 持久化与 `apply-update.sh`（`.app` 原子替换 + `.bak` 回滚） |
| 双通道（`stable`/`beta`）、诚实四态与配置化 `manifest_url` | **已落地** | 服务端 `UpdateCheckResponse::status` 与 Web/NSH 设置页已完成统一收口 |
| 6 项只读生命周期事件发射钩子（`updater.*`）接入 Workflow / Webhook 总线与桌面配置层 | **已落地** | 服务端通过 [events.rs (proto)](../../server/crates/fdbase-proto/src/dto/events.rs)（`SystemEvent::Updater*`）、[events.rs (updater)](../../server/crates/fdbase-updater/src/events.rs)（`UpdaterEventHub`）与 [workflow_scheduler.rs](../../server/crates/fdbase-server/src/workflow_scheduler.rs) 发射并派发 6 项脱敏只读生命周期事件至 SSE 与 `core.agent.workflows`；Web 端落地 [updaterLiveBus.ts](../../apps/web/src/state/updaterLiveBus.ts) 实时 SSE 订阅与 [workflowConstants.ts](../../apps/web/src/views/workflows/workflowConstants.ts) Workflow 事件预设；NSH 桌面端落地 [updater/events.rs](../../apps/NSH/crates/fdbase-nshm/src/updater/events.rs) 标准 `EdgeEvent`、`NotPublished` 404 诚实状态 UX 与 [UpdaterSourceConfigPanel.tsx](../../apps/NSH/src/views/settings/UpdaterSourceConfigPanel.tsx)（[config.rs](../../apps/NSH/crates/fdbase-nshm/src/updater/config.rs)）自定义更新源/公钥配置层；严禁事件订阅方绕过鉴权与验签 |

### 5.2 架构一致性验收红线

1. **防插件化越权红线**：`server/crates/fdbase-updater/` 与 `apps/NSH/crates/fdbase-nshm/src/updater/` 严禁依赖任何 L3 业务模块或插件运行时；任何外部扩展只能通过只读事件观测状态，且触发升级必须经过 `Owner`/`Admin` 鉴权的 `/api/v1/updater/apply` 路径并走完完整验签与 SHA-256 校验。
2. **诚实四态与防降级单测门禁**：无 `manifest_url` 时必返 `unconfigured`、源不可达/验签失败必返 `check_failed`（绝不伪造 `up_to_date`）；损坏签名、吊销公钥、过期清单、回滚 `seq` 与错误 SHA-256 必须 fail-closed 拦截。
3. **双轨与部署形态隔离门禁**：桌面端 `desktop-manifest.json` 升级与服务端 `manifest.json` 升级互不串台；Docker 模式下默认拒绝原地二进制替换；macOS 只读卷 / AppTranslocation 明确拦截并提示迁入 `/Applications`。
4. **事件扩展落地验收（后续切片）**：事件钩子上线时，须补齐 `updater.available` / `downloading` / `verified` / `completed` / `rolled_back` / `failed` 契约测试与脱敏断言（载荷不得泄露凭据、私钥或内部绝对路径），并实测「`updater.available` → Workflow 通知 + HITL 审批 → 受控调用 `/api/v1/updater/apply`」端到端闭环。
