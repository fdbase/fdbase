# FDBase Layer 4 精装房工程体系标准（FITOUT_STANDARD）

> **文档定位**：本文件是 `fdbase` **Layer 4（行业中立精装房工程体系 · Turnkey Fit-Out Platform）** 的权威工程规范。它定义在 **Layer 1（锁死稳固核）+ Layer 2（锁死协议层）+ Layer 3（自由积木层）全面封版** 之上，外部 FDE 交付团队如何在**零 Fork、零重编译 `fdbased` 核心二进制**的前提下，将多块 L3 积木、声明式行业资产、可选进程外插件与 `app_<slug>` 独立数据隔离打包为可离线验签、可 Dry-Run 预演、可平滑升级、可一键原子回滚、且永不覆盖客户软装（Layer 5）的标准 `.fdbpkg` 精装交付物。
>
> **配套阅读**：顶层系统架构总纲见 [ARCHITECTURE.md](ARCHITECTURE.md)；三层自由度定界决策见 [ADR-0002](adr/ADR-0002-three-tier-freedom-and-tdd-sealing.md)；Layer 4 体系拍板记录见 [ADR-0003](adr/ADR-0003-layer4-turnkey-fitout-standard.md) 与 [DECISIONS.md](DECISIONS.md) `#15`；**可定制四物种正交定界（Plugin vs Template vs Theme vs Headless）、`.fdbpkg` 三档分发与多仓独立演进拓扑见 [ADR-0005](adr/ADR-0005-four-species-extensibility-and-repo-topology.md) 与 [DECISIONS.md](DECISIONS.md) `#21`**；插件协议与安全更新机制分别见 [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) 与 [UPDATE_AND_RELEASE_ARCHITECTURE.md](UPDATE_AND_RELEASE_ARCHITECTURE.md)；官方参考精装样板见 [plugins/packs/fitout-starter-acme/README.md](../plugins/packs/fitout-starter-acme/README.md)。

---

## 第 1 章：五层房屋演进模型（L1–L5 全栈交付拓扑）

在 [ADR-0002](adr/ADR-0002-three-tier-freedom-and-tdd-sealing.md) 确立的三层自由度定界基础之上，面向完整企业级交付链路，FDBase 将整座“数字建筑”演进为 **L1–L5 五层协同模型**。其中 L1–L3 构成不可变底座与标准毛坯能力（已 100% 封版并由自动化棘轮守卫），**L4 是本标准定义的行业中立精装工程平台**，L5 是客户入住后神圣不可侵犯的软装叠层。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 🟣 L5 客户软装层（Tenant Overlay / Creator Mode · 永不被下层升级覆盖）        │
│  · 租户入住后的品牌微调、字段/视图差量、Prompt 偏好、经 HITL 审批的 Creator   │
│    微应用；全部以 RFC 7396 JSON Merge Patch 落盘在顶层 Tenant Overlay         │
├──────────────────────────────────────────────────────────────────────────────┤
│ 🔵 L4 精装房工程体系（本标准范围 · Domain-Agnostic Turnkey Fit-Out Platform） │
│  · 行业中立的打包、签名、验房、Dry-Run 预演、安装、升级、回滚与卸载控制面      │
│  · 交付物：确定性签名归档 .fdbpkg（ManifestV2 + fitout.json + 声明式资产 +    │
│    overlay-v*.json + Tone IR + SKILL.md + 可选 Tier C Sidecar + Ed25519 签名）│
│  · 数据隔离：独立 PG17 Schema app_<slug> + 最小权限 role_app_<slug>           │
├──────────────────────────────────────────────────────────────────────────────┤
│ 🟢 L3 自由积木层（毛坯房通用积木 · Self-Contained Bricks — SEALED & 100x）    │
│  · ext-vfs / ext-tables / ext-conversations / ext-projects / ext-collab /     │
│    ext-workflows / ext-devstudio / ext-refinery / ext-rag-pgvector / channels │
│  · 垂直自包含切片，积木间零互引、零跨表 SQL、零跨积木物理外键                 │
├──────────────────────────────────────────────────────────────────────────────┤
│ 🟡 L2 锁死协议层（水电管网接口 · Protocols — SEALED）                         │
│  · 标准 S3 API / OIDC / LLM Gateway / fdb:// / ManifestV2 / ext/wire v2 /     │
│    ui-manifest 12 槽位 / 14 种 Tone IR / OpenAPI 3.1 / fdbase-conformance     │
├──────────────────────────────────────────────────────────────────────────────┤
│ 🔴 L1 锁死稳固层（地基与承重墙 · Core Microkernel — SEALED）                  │
│  · 标准 PG17（零 pgvector 强依赖）/ Auth+RBAC / Space ACL / .master.key Vault │
│    双 UID (10001/10002) / netsec 防 SSRF / HITL 审批总闸 / 不可篡改审计 /     │
│    双层 Ed25519 更新核 / Cordis LIFO 容器 / Tone UI 安全壳 / Electron 薄壳    │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 1.1 五层权责与封版边界总表

| 层级 | 建筑隐喻 | 演进状态 | 变更主体 | 核心职责与不可逾越的红线 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 锁死稳固层** | 地基与承重墙 | **已封版（SEALED）** | 核心维护团队 | 多租户安全微核、PG17 双 DSN、Vault、HITL、审计、Cordis 容器与安全主壳；对上层业务零认知。 |
| **L2 锁死协议层** | 水电管网与标准插座 | **已封版（SEALED）** | 核心维护团队 | 维护唯一标准协议（S3、OIDC、`fdb://`、`ManifestV2`、`ext/wire` v2、`ui-manifest`、OpenAPI 3.1、`conformance`），放开底层实现与开发语言。 |
| **L3 自由积木层** | 毛坯房通用积木 | **已封版（SEALED & 100x）** | 核心团队 / 社区 | 平权无特权垂直切片积木；`cmd/fdbased` 声明式薄壳（362 LOC）；零跨积木 SQL 与 FK；提供标准工作台能力。 |
| **L4 精装房工程体系** | 精装交付工程平台 | **本标准定义（`v0.6.0` 目标）** | 平台提供方（机制） + 外部 FDE 团队（行业包） | **平台侧严格保持行业中立**：提供 `.fdbpkg` 打包/Ed25519 验签/Gold 验房/Dry-Run Diff/原子安装升级回滚/`app_<slug>` 隔离；**严禁在主仓硬编码任何特定行业业务逻辑**。 |
| **L5 客户软装层** | 客户入住后的软装与微调 | **运行时租户主权** | 客户管理员 / 业务用户 | 位于 `Base ← Fit-Out Bundle ← Tenant Overlay` 叠层最顶端；**任何 L4 安装、升级或回滚操作绝对不得覆写、清空或隐式重置 L5 Tenant Overlay**。 |

### 1.2 三层配置叠合不变量（`Base ← Fit-Out Bundle ← Tenant Overlay`）

Layer 4 精装包与 Layer 5 客户软装之间的配置合并由底板 `internal/ext/overlay` 引擎严格按 **RFC 7396 JSON Merge Patch** 语义执行：

1. **Layer 1（`base_defaults`）**：平台毛坯默认基线（如默认语言、主题密度、全局安全默认项）。
2. **Layer 2（`bundle_config` · L4 精装包）**：精装包按版本声明的行业默认配置（如 `overlay-v1.0.json` → `overlay-v1.1.json` 中的行业主题色、Prompt 模板、固定 `fld_*` 字段集、UI 槽位绑定、SLA 告警阈值）。
3. **Layer 3（`tenant_overlay` · L5 客户软装）**：客户在生产环境提交的差量补丁。合并求值公式恒为：
   $$\text{EffectiveConfig} = \text{Merge}(\text{Merge}(\text{BaseDefaults}, \text{BundleConfig}_{v}), \text{TenantOverlay})$$
4. **升版与回滚保护铁律**：
   - 当精装包从 `v1.0` 升级至 `v1.1`，或从 `v1.1` 一键回滚至 `v1.0` 时，控制面仅切换中层 $\text{BundleConfig}_{v}$，**顶层 `TenantOverlay` 原封不动保留**；
   - 仅当客户管理员显式触发 Reset（如 `DELETE /api/v1/extensions/fitouts/{slug}/overlay`）或在卸载时显式传入 `--purge-overlay` 并经二次确认后，才允许清除 L5 租户覆盖层。

---

## 第 2 章：`.fdbpkg` 签名交付包规范与三档分发规则（Signed Archive Specification）

`.fdbpkg` 是 FDBase Layer 4 的统一安全签名交付容器，本质为一个**确定性构建的 `gzip` 压缩 `tar` 归档（Deterministic `tar.gz`）**，支持在线签名源（`fdbase/registry`）分发与政企离线/气隙（Air-Gapped）机房 U 盘导入。

按 [ADR-0005](adr/ADR-0005-four-species-extensibility-and-repo-topology.md) 确立的四物种定界，**代码插件（Plugin）**与**无代码业务模板（Template，多维表/Workflow/`SKILL.md`）**及**主题白标（Theme/Brand）**在逻辑与物理上保持清晰分层：业务模板严禁夹带可执行代码，需搭配代码插件时仅在清单中通过 `requiresPlugins` 声明引用；`.fdbpkg` 本身按载体分为 **3 档分发规范**：

| 分发档位 | 适用载体 | 归档命名与形态 | 宿主机落地方式 |
| :--- | :--- | :--- | :--- |
| **1 档：纯声明式蓝图 / 模板 / 主题** | 业务模板（多维表 `fld_*` + Workflow + `SKILL.md` + Tone IR）、配置 Overlay、主题 JSON | 单一跨平台轻包：`<slug>-<ver>.fdbpkg`（`≤ 16 MiB`） | 零进程；导入时幂等物化资产至目标 Space，后续由用户自由编辑，L5 软装永不被覆盖。 |
| **2 档：轻量自包含代码插件（Tier C）** | Go / Rust 静态编译的单一轻量二进制（如 IM 通道、轻连接器，通常 `≤ 50 MiB`） | **按 OS/Arch 分包**：`<slug>-<ver>-<os>-<arch>.fdbpkg`（单包仅含当前目标架构 1 份 `sidecar/bin/<name>`，**严禁多架构胖包**） | **零 Docker 一键安装**：强制信任公钥 Ed25519 验签 → 流式 `multipart/form-data` 上传 → 降权 UID `10002` 托管拉起并自动注入 Wire Token；停用即杀进程并 LIFO 回收。 |
| **3 档：重型运行时 / 强隔离代码插件（Tier D）** | ONLYOFFICE、Docling/PyTorch、浏览器/多语言大生态或不可信第三方插件 | 轻 `.fdbpkg` 控制面清单（含固定 `@sha256` OCI 镜像指针，不塞大二进制）＋ **OCI 容器镜像** | 经 Docker / K8s 容器强隔离运行并走 `ext/wire` v2 接入；气隙环境由 CLI 打包 `.fdbpkg` + `docker save` 离线合集交付。 |

### 2.1 确定性归档目录布局

所有文件必须位于归档根目录（无多余外层包裹目录），路径使用 POSIX 正斜杠 `/` 且按字典序（Lexicographical UTF-8）排列；构建时统一规范化 `mtime = 1970-01-01T00:00:00Z`、`uid = 0`、`gid = 0`、`uname = ""`、`gname = ""`，确保同一源码树在不同机器上产出**比特级完全一致的 SHA-256 摘要**。

```text
<slug>-<version>.fdbpkg  (Deterministic tar.gz)
├── fdbase-extension.json        # [必需] ManifestV2（schemaVersion: "fdbase.ext/v2"）
├── fitout.json                  # [必需] L4 声明式精装总清单（schemaVersion: "fdbase.fitout/v1"）
├── SKILL.md                     # [必需] 行业 Agent 技能与安全操作手册（经 Conformance 安全扫描）
├── tone-blocks.json             # [可选] L1 Tone IR 声明式界面定义（schemaVersion: "tone.blocks/v1"）
├── overlay-v1.0.json            # [必需至少 1 份] 版本化默认 Overlay（schemaVersion: "fdbase.overlay/v1"）
├── overlay-v1.1.json            # [可选] 演进版本 Overlay（用于升级与回滚回归验证）
├── assets/                      # [可选] 声明式行业启动资产模板（纯静态 JSON/Markdown/SVG）
│   ├── spaces/                  #   预置工作空间结构与角色模板
│   ├── tables/                  #   强类型多维表 Schema（强制稳定字段 ID：fld_*）
│   ├── views/                   #   看板 / 列表 / 仪表盘视图预设
│   ├── workflows/               #   自动化工作流模板（含 HITL 审批节点标注）
│   ├── prompts/                 #   行业 Prompt 与回复模板
│   └── brand/                   #   可选白标 Logo / 配色方案（SVG 经 XSS 净化检查）
├── sidecar/                     # [可选，仅 2/3 档代码插件] 进程外运行契约或单架构静态二进制
│   ├── sidecar-manifest.json    #   进程外运行契约（语言/传输方式/健康检查/所需 app_<slug> 权限；3 档填固定 @sha256 OCI 镜像指针）
│   └── bin/                     #   [仅 2 档平台专属包] 当前目标 OS/Arch 唯一静态二进制（严禁塞入多架构胖包）
├── checksums.json               # [必需] 除自身与签名外全部文件的 SHA-256 清单（规范化 JSON）
└── signature.ed25519            # [必需] 对 checksums.json 原始字节的 Ed25519 离线签名
```

### 2.2 核心清单契约

#### 1. `fdbase-extension.json`（ManifestV2）
完全沿用 L2 锁死协议 `fdbase.ext/v2`（参考 [plugins/packs/fitout-starter-acme/fdbase-extension.json](../plugins/packs/fitout-starter-acme/fdbase-extension.json)），关键要求：
- `schemaVersion` 必须为 `"fdbase.ext/v2"`；
- `slug` 必须满足正则 `^[a-z][a-z0-9-]{2,47}$`，且与 `fitout.json` 中 `slug` 严格一致；
- 如需持久化私有业务表，必须声明 `storage.pgIsolation = "app_schema"` 且 `storage.schemaName = "app_<snake_slug>"`；运行时由底板自动分配受限角色 `role_app_<snake_slug>` 并锁定 `search_path = app_<snake_slug>`，对核心 `public.users`、`public.audit_logs`、Vault 表零访问权限；
- 任何需要外部 API 密钥或 Webhook 密钥的配置项，必须在 `configSchema` 中标记 `"format": "password"`, `"writeOnly": true`, `"x-secret": true`，由 L1 Vault 统一信封加密代托管。

#### 2. `fitout.json`（L4 声明式精装总清单）
定义精装包所编排的 L3 积木依赖、兼容性窗口、资产清单、默认 Overlay 入口与升级策略：

```json
{
  "schemaVersion": "fdbase.fitout/v1",
  "id": "acme.fitout-starter",
  "slug": "acme-fitout",
  "version": "1.1.0",
  "displayName": {
    "en": "Acme Operations Fit-Out",
    "zh-CN": "Acme 运营精装套件"
  },
  "compatibility": {
    "minFdbasedVersion": "0.6.0",
    "maxFdbasedVersion": "<1.0.0",
    "requiredBricks": ["ext-vfs", "ext-tables", "ext-conversations", "ext-workflows"],
    "optionalBricks": ["ext-refinery", "ext-rag-pgvector"]
  },
  "overlay": {
    "current": "overlay-v1.1.json",
    "previous": ["overlay-v1.0.json"]
  },
  "assets": {
    "tables": ["assets/tables/orders.json"],
    "workflows": ["assets/workflows/discount-approval.json"],
    "prompts": ["assets/prompts/ops-assistant.md"]
  },
  "isolation": {
    "pgSchema": "app_acme_fitout",
    "egressDomains": []
  },
  "sidecar": null
}
```

#### 3. `checksums.json` 与 `signature.ed25519`
- `checksums.json` 为按路径字典序排序的规范化 UTF-8 JSON，记录包内**除 `checksums.json` 与 `signature.ed25519` 外**每一个普通文件的 `sha256`（64 位小写十六进制）与 `size`（字节数）：
  ```json
  {
    "schemaVersion": "fdbase.checksums/v1",
    "algorithm": "sha256",
    "files": [
      { "path": "SKILL.md", "sha256": "<64-hex>", "size": 1420 },
      { "path": "fdbase-extension.json", "sha256": "<64-hex>", "size": 1284 },
      { "path": "fitout.json", "sha256": "<64-hex>", "size": 768 },
      { "path": "overlay-v1.0.json", "sha256": "<64-hex>", "size": 512 }
    ]
  }
  ```
- `signature.ed25519` 存放对 `checksums.json` **精确原始字节**生成的 Ed25519 签名元数据（JSON 格式，含 `keyId`、`algorithm: "ed25519"`、`signature` Base64 字符串与 `signedAt` RFC 3339 时间戳），复用与 [UPDATE_AND_RELEASE_ARCHITECTURE.md](UPDATE_AND_RELEASE_ARCHITECTURE.md) 一致的离线零信任验签体系。
- **严禁在任何归档中夹带未列入 `checksums.json` 的“幽灵文件”**：验签器在校验签名通过后，必须逐项比对归档实际文件集合与 `checksums.json` 键集合，多一个或少一个文件均立即硬拒绝。

### 2.3 归档安全硬契约（Archive Security Contract）

无论通过 CLI（`fdbase fitout verify`）还是控制面 API（`import`）解包 `.fdbpkg`，解包器必须在**落盘任何字节前**强制执行以下 7 条安全红线（违背任意一条立即中止并返回明确安全错误码）：

1. **禁止路径穿越（No Path Traversal）**：所有归档条目路径经 `path.Clean` 规范化后，严禁包含 `..` 路径段或以 `../` 开头；且必须通过 Go `os.Root` 沙箱目录边界打开写入。
2. **禁止绝对路径（No Absolute Paths）**：严禁任何以 `/`、Windows 盘符（如 `C:\`）或反斜杠 `\` 开头的条目路径。
3. **禁止链接与特殊设备节点（Regular Files & Directories Only）**：仅允许 `tar.TypeReg`（普通文件）与 `tar.TypeDir`（普通目录）；严禁符号链接（`TypeSymlink`）、硬链接（`TypeLink`）、字符/块设备节点（`TypeChar`/`TypeBlock`）与命名管道（`TypeFifo`），且拒绝重复条目路径覆盖（Shadowing Attack）。
4. **防压缩炸弹有界上限（Zip-Bomb Defense）**：
   - 单包最大条目数上限：**`<= 2,000` 个条目**；
   - 单文件最大解压字节上限：声明式资产 **`<= 10 MiB`**，可选 Tier C `sidecar/bin/*` 二进制 **`<= 100 MiB`**；
   - 整包累计解压字节硬上限：纯声明式包 **`<= 50 MiB`**，含 Tier C Sidecar 包 **`<= 256 MiB`**（使用 `io.LimitReader` 流式硬截断，严禁先全量 `io.ReadAll` 再判大小）。
5. **零明文密钥与零本机路径泄漏（Zero Plaintext Secrets）**：`fdbase-conformance fitout` 与 `pack` 阶段强制扫描所有文本文件，禁止出现私钥块、云厂商 AK/SK、API Token、数据库连接串或开发者本机绝对路径（如 `~/...` 外的宿主路径）。
6. **最小权限文件位（Mode Sanitization）**：解包忽略 `setuid`/`setgid`/`sticky` 位；普通声明式文件强制 `0644`（目录 `0755`），仅 `sidecar/bin/*` 允许 `0755`。
7. **验签先于执行（Verify-Before-Parse/Mount）**：在未完成 `signature.ed25519` 公钥验签与全部文件 SHA-256 逐一核对前，严禁将归档内的 `tone-blocks.json`、`SKILL.md`、`overlay-*.json` 或 `sidecar` 挂载至任何运行时注册表。

---

## 第 3 章：全生命周期状态机（Authoring → Delivery → Rollback）

Layer 4 将精装包的生命周期严格划分为**「构建与验房侧（Authoring & Certification）」**与**「控制面交付运维侧（Control-Plane Delivery）」**两段单向受控流水线。

### 3.1 状态机流转总览

```text
[构建与验房侧 · 外部 FDE 独立仓 / CI]
  fdbase fitout init
        │
        ▼
  (开发声明式资产 / Tone IR / SKILL.md / Overlay / 可选 Sidecar)
        │
        ▼
  fdbase-conformance fitout <dir>          ──▶ 未达 Gold 级则阻断打包
        │ (PASS Gold)
        ▼
  fdbase fitout keygen                     ──▶ 一次性生成 Ed25519 密钥对（私钥进 KMS/CI Secret）
        │
        ▼
  fdbase fitout pack --sign-key <key>      ──▶ 产出确定性 <slug>-<ver>.fdbpkg
        │
        ▼
  fdbase fitout verify --pubkey <pub>
  fdbase-conformance fitout bundle.fdbpkg --pubkey <pub>
        │
════════╪══════════════════════ 交付边界（在线 Registry 或离线 U 盘）══════════════════════
        ▼
[控制面交付运维侧 · 目标环境不可变 fdbased]
   ┌─────────┐    plan (Dry-Run)    ┌───────────┐    install     ┌───────────┐
   │ IMPORTED │ ──────────────────▶ │  PLANNED  │ ─────────────▶ │  ACTIVE   │
   └─────────┘                      └───────────┘                │ (rev N)   │
        ▲                                                        └─────┬─────┘
        │                                       upgrade (v1.0→v1.1)    │  ▲
        │                                    [保留 L5 Tenant Overlay]  │  │ rollback (rev N-1)
        │                                                              ▼  │ [保留 L5 Tenant Overlay]
        │                                                        ┌────────┴──┐
        │                                                        │  ACTIVE   │
        │                                                        │ (rev N+1) │
        │                                                        └─────┬─────┘
        │                                                              │ uninstall (LIFO 回收)
        │                                                              ▼
        └─────────────────────────────────────────────────────── ┌───────────┐
                        (可重新导入新版本)                         │UNINSTALLED│
                                                                 └───────────┘
```

### 3.2 阶段一：构建与验房命令契约（Authoring & Certification）

| 步骤 | 标准 CLI 命令 | 输入与输出 | 硬门禁 / 退出码 |
| :--- | :--- | :--- | :--- |
| **1. 脚手架初始化** | `fdbase fitout init <slug> [--with-sidecar]` | 生成标准独立仓骨架（`fdbase-extension.json`、`fitout.json`、`SKILL.md`、`tone-blocks.json`、`overlay-v1.0.json`、`assets/`、CI 模板） | 校验 `<slug>` 合法性，已存在目录非空拒绝覆盖 |
| **2. 目录级 Gold 验房** | `fdbase-conformance fitout <dir>` | 校验 ManifestV2、Tone IR 14 种积木合法性、`SKILL.md` 提示词安全护栏、Overlay 合并无冲突、`app_<slug>` 隔离声明、零明文密钥 | `PASS Gold` 返回 `0`；任一红线违规返回非零并输出结构化诊断 |
| **3. 签发密钥生成** | `fdbase fitout keygen --out-dir <dir>` | 生成 Ed25519 私钥（`0600`）与公钥（`0644`）及对应 `keyId` 指纹 | 私钥严禁提交 Git；生产环境推荐接入 CI OIDC / KMS |
| **4. 确定性打包与签名** | `fdbase fitout pack <dir> --sign-key <priv> -o <out.fdbpkg>` | 执行安全扫描 → 生成规范化 `checksums.json` → 写入 `signature.ed25519` → 产出确定性 `tar.gz` | 打包前自动触发安全扫描；存在符号链接/密钥/超限文件立即失败 |
| **5. 离线验签与包级验房** | `fdbase fitout verify <bundle.fdbpkg> --pubkey <pub>`<br>`fdbase-conformance fitout <bundle.fdbpkg> --pubkey <pub>` | 离线核验 Ed25519 签名、归档安全契约、全部 SHA-256 摘要（无幽灵文件）及解包后 Gold 级合规定律 | 任一篡改或缺失立即返回非零，支持政企气隙机房独立验收 |

### 3.3 阶段二：控制面交付与运维契约（Control-Plane Delivery）

控制面在核心 PG17 数据库中维护不可篡改的发布历史表 `fitout_releases`（记录 `release_id`、`fitout_slug`、`version`、`revision` 单调递增号、`package_sha256`、`key_id`、`status`、`overlay_snapshot`、`installed_by`、`created_at`），并与 L1 `audit_logs` 联动留痕。

1. **`import`（导入入库）**
   - 接收上传的 `.fdbpkg`（或指向受信任静态镜像的离线包）；
   - 强制执行第 2.3 节全部归档安全红线 + 可信公钥验签 + `compatibility.requiredBricks` / `minFdbasedVersion` 兼容性预检；
   - 通过后将只读归档持久化至 L2 `BlobStore`（内容寻址 SHA-256），写入 `IMPORTED` 状态记录。**此时不修改任何租户配置或运行时路由**。
2. **`plan`（Dry-Run 差异预演）**
   - 在真实安装或升级前，控制面必经只读 `plan` 演练：将目标版本 `bundle_config` 与当前已生效版本及租户 L5 `TenantOverlay` 进行三层模拟叠合；
   - **强制显式输出结构化 Diff 报告**，必须包含以下四个核心键段：
     - `added_keys`：本次精装包新增生效的配置键与默认资产（如新增表、槽位、字段、告警规则）；
     - `updated_keys`：本次精装包变更默认值的键（附旧值 → 新值对比）；
     - `removed_keys`：新版本中移除的旧默认键；
     - `preserved_tenant_overrides`：**显式列出所有被 L5 客户软装覆盖而将继续原样保留的键**，让管理员在点击确认前 100% 确认“客户定制零丢失”。
   - 同步输出将要创建/变更的 `app_<slug>` Schema 迁移预览与所需权限范围（`declaredScopes`、`egressDomains`）。
3. **`install`（首次原子安装）**
   - 在单个事务边界与受控幂等状态机内执行：
     1. 如声明 `app_schema`，自动创建 `SCHEMA app_<slug>` 与受限角色 `role_app_<slug>`（锁定 `search_path`，收回 `public` 核心表权限）；
     2. 导入声明式启动资产（Spaces / Tables `fld_*` / Views / Workflows / Prompts）；
     3. 写入 `fitout_releases`（`revision = 1`, `status = ACTIVE`），挂载中层 `bundle_config`、Tone IR UI 槽位、SKILL 与可选 Tier C Sidecar（经 Cordis `Scope` 托管）；
     4. 写入 L1 不可篡改 `audit_logs`。任一步骤失败自动触发 Cordis LIFO 回滚至零残留状态。
4. **`upgrade`（平滑升级，如 `v1.0 → v1.1`）**
   - 必须先验签目标版本 `.fdbpkg` 并生成 `plan` Diff；
   - 写入新修订记录（`revision = N + 1`, `status = ACTIVE`），将旧修订置为 `SUPERSEDED`（保留其完整快照与 Blob 引用供随时回滚）；
   - 仅切换中层 `bundle_config` 与增量声明式资产，**顶层 L5 `TenantOverlay` 100% 原样保留**；
   - 若包含可选 Tier C Sidecar，按 Cordis LIFO 优雅切换新旧连接，确保运行中请求不中断、旧注册不残留。
5. **`rollback`（一键原子回滚）**
   - 运维人员可一键指定回滚至 `fitout_releases` 中任意历史修订（默认 `revision = N - 1`）；
   - 控制面立即恢复目标修订的 `bundle_config` 快照、UI 槽位与 Sidecar 指向，写入新的一条正向审计修订记录（`rolled_back_from = N`, `target_revision = N - 1`）；
   - **双不变量铁律**：回滚过程**100% 保留 L5 客户软装层**，且**绝对不执行 `DROP TABLE` 或破坏性删列**，客户在升级期间产生的业务数据 100% 完整保留。
6. **`uninstall`（安全卸载）**
   - 经 Cordis `Scope` 按 LIFO 逆序彻底卸载所有路由、工具、UI 槽位、事件订阅与 Sidecar 进程连接，并将发布状态置为 `UNINSTALLED`；
   - **默认保护客户数据主权**：`uninstall` **绝不自动 `DROP SCHEMA app_<slug>` 或删除已创建的业务表数据**；
   - 客户 L5 `TenantOverlay` 默认保留以便后续重装恢复，仅在管理员显式指定 `--purge-overlay` 并通过确认后才清理。

---

## 第 4 章：外部独立仓 FDE 交付手册（Multi-Repo Delivery Playbook）

Layer 4 的核心工程目标之一是**彻底终结“接一个行业客户就 Fork 一份 `fdbase` 主仓”的反模式**。所有行业精装解决方案必须在外部独立 Git 仓库开发，针对官方不可变 `fdbased` 二进制执行黑盒集成。

### 4.1 铁律：零 Fork、零重编译 `fdbased`

1. **只消费官方签名的不可变 `fdbased` 制品**：FDE 团队在 `fitout.json` 中声明兼容版本区间（如 `>=0.6.0 <1.0.0`），本地开发与 CI 直接拉取官方发布的 `fdbased` 与 `fdbase-conformance` 二进制（或官方 Docker 镜像），严禁修改、打补丁或私自重编译 `fdbased`。
2. **优先 Tier A 声明式，按需升级 Tier C 进程外 Sidecar**：
   - 80% 行业场景通过 **Tier A 纯声明式资产**（固定 `fld_*` 多维表 + Workflows + Prompts + `SKILL.md` + 14 种 L1 Tone IR 积木 + `overlay-v*.json`）即可完成，零运行时进程、零运维负担；
   - 20% 需要对接客户私有 ERP/CRM/海关系统或专有算法的场景，使用 **Tier C 进程外插件**（Go / Python / TypeScript / Rust 任意语言），通过 L2 `ext/wire` v2（Reverse WS / UDS / Streamable HTTP）连入 `fdbased`，并严格运行在 `app_<slug>` 独立 PG Schema + 受限角色下，所有高危外发动作强制接入 L1 HITL 审批与 `egressDomains` 出网白名单。
3. **外部独立仓库标准结构**：
   ```text
   fdbase-fitout-<industry>/
   ├── fdbase-extension.json
   ├── fitout.json
   ├── SKILL.md
   ├── tone-blocks.json
   ├── overlay-v1.0.json
   ├── assets/
   │   ├── spaces/
   │   ├── tables/
   │   ├── views/
   │   ├── workflows/
   │   └── prompts/
   ├── sidecar/                  # 可选：Python/TS/Go/Rust 外部连接器源码与构建脚本
   ├── tests/
   │   └── e2e_fitout_test.*     # 启动官方不可变 fdbased 容器，跑通 import→plan→install→upgrade→rollback
   └── .github/workflows/
       └── release-fitout.yml    # conformance Gold → pack --sign-key → verify → 发布 .fdbpkg + 公钥指纹
   ```
4. **标准 FDE 交付 CI 流水线（4 步自动化）**：
   - **Step 1（验房）**：拉取固定版本的 `fdbase-conformance`，执行 `fdbase-conformance fitout .` 强制要求 `PASS Gold`；
   - **Step 2（黑盒端到端回归）**：拉起官方不可变 `fdbased` + PG17 测试环境，验证 `import` → `plan` → `install(v1.0)` → 注入模拟 L5 Tenant Overlay → `plan(v1.1)` 核对 `preserved_tenant_overrides` → `upgrade(v1.1)` → `rollback(v1.0)` 全链路绿灯；
   - **Step 3（确定性打包签名）**：使用受控签名密钥执行 `fdbase fitout pack . --sign-key "$FITOUT_SIGNING_KEY"`，生成 `<slug>-<ver>.fdbpkg`；
   - **Step 4（离线验收与交付）**：执行 `fdbase fitout verify <slug>-<ver>.fdbpkg --pubkey pub.key` 后发布制品及 SHA-256，现场 FDE 工程师可直接通过控制面或气隙 U 盘交付客户机房。

---

## 第 5 章：首个行业精装样板间验收清单（外贸行业精装样板间 · `v0.6.0` 后置目标）

> **严格时序边界**：在 Layer 4 平台本身（`v0.6.0`）全部工程能力封版之前，**严禁在 `fdbase` 主仓或平台控制面中写入任何外贸行业特有代码或硬编码字段**。以下清单作为 Layer 4 (`v0.6.0`) 封版后的**首个端到端行业实弹验收标准（First Domain Showcase: Foreign Trade Fit-Out / 外贸行业精装样板间）**，必须在独立外部仓库（如 `fdbase-fitout-foreign-trade`）交付并逐项打勾验收。

### 外贸行业精装样板间 10 项必过验收门禁

1. **零主仓侵入验证**：独立 Git 仓库构建，针对官方未修改、未重编译的 `fdbased v0.6.0+` 二进制 100% 跑通全流程；主仓 `git diff` 为零。
2. **Gold 级自动化验房**：通过 `fdbase-conformance fitout`（目录级与 `.fdbpkg` 包级双通过），报告 `PASS Gold`，零安全告警、零明文密钥、零非法路径。
3. **离线签名与气隙导入**：经 `fdbase fitout pack --sign-key` 产出确定性 `.fdbpkg`，在断网环境下通过 `fdbase fitout verify --pubkey` 与控制面 `import` 验签入库；篡改包内任意 1 字节均被硬拒绝。
4. **外贸核心声明式资产完整**：通过 `assets/` 自动交付稳定 `fld_*` 字段 ID 的多维表（如客户询盘表、报价单/PI 表、订单与出运跟踪表、信用证/收汇对账表）、多语种询盘响应 `SKILL.md`、外贸合规/大额折扣 HITL 审批流模板及至少 1 个 L1 Tone IR 运营总览看板。
5. **`app_<slug>` 数据与凭据强隔离**：若含 ERP/海关/汇率/社媒询盘同步 Tier C Sidecar，必须在 `app_foreign_trade` 独立 PG Schema + `role_app_foreign_trade` 下运行，自动化负向测试证明其对 `public.users` 与 `public.audit_logs` 零访问权限；所有外部 API 密钥仅通过 `x-secret: true` 由 L1 Vault 托管。
6. **Dry-Run 预演透明可审**：执行 `plan` 时准确输出 `added_keys`、`updated_keys`、`removed_keys` 与 `preserved_tenant_overrides`，无隐式黑盒变更。
7. **L5 客户软装升级零覆盖实测**：在 `v1.0` 安装后由模拟客户在 L5 Tenant Overlay 修改自定义品牌名、定制邮件签名与报价单默认币种，随后升级至 `v1.1`（新增合规提醒与 KPI 指标），验证新功能即时生效且**客户 L5 全部定制 100% 原样保留**。
8. **一键原子回滚与数据零丢失实测**：在 `v1.1` 运行期写入新询盘与报价记录后执行 `rollback` 回退至 `v1.0`，验证控制面回滚至上一修订、L5 客户软装 100% 保留、且 `v1.1` 期间产生的业务记录 100% 完好无损。
9. **高危动作 HITL 总闸贯通**：外贸 Agent 发起对外正式报价发送或大额折扣审批时，强制触发 L1 HITL 审批挂起与人工确认，且完整记入不可篡改 `audit_logs`。
10. **干净卸载与可重装验证**：执行 `uninstall` 后后端路由/工具/UI 槽位按 LIFO 零残留、前端零 404、历史业务表数据零丢失，并可无损重新安装。
