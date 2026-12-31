<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="./brand/fdbase-wordmark-light.svg" height="56">
  </picture>
</a>

**自托管、本地优先的个人与企业双模式 AI 知识与协作底座**

<p>
  <a href="README.md">English</a> &middot;
  <strong>简体中文</strong>
</p>

<p>
  <a href="https://fdbase.com"><strong>官方网站</strong></a> &middot;
  <a href="https://box.fdbase.com"><strong>在线体验</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>学习文档</strong></a> &middot;
  <a href="https://github.com/fdbase/fdbase/discussions"><strong>社区讨论</strong></a> &middot;
  <a href="https://github.com/fdbase/fdbase/releases"><strong>版本发布</strong></a>
</p>

<p>
  <a href="https://github.com/fdbase/fdbase/actions/workflows/ci.yml"><img src="https://github.com/fdbase/fdbase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fdbase/fdbase/releases"><img src="https://img.shields.io/github/v/release/fdbase/fdbase?label=release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-FDBase%20OSL%20%2F%20Apache--2.0-111111" alt="License"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/rust-edition%202024-111111" alt="Rust Edition 2024"></a>
</p>

<br />

<a href="https://box.fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://fdbase.com/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="https://fdbase.com/screenshots/hub-ai-light.webp">
    <img alt="FDBase — 自托管、本地优先的 AI 知识与协作底座" src="https://fdbase.com/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

</div>

FDBase 以单个约 **19 MiB** 的纯 Rust 静态二进制（`fdbased`）交付，内嵌工作台界面、**15 个可自由开关的核心插件**与 **20 个内置 Agent 工具**，以 **PostgreSQL 17** 作为唯一数据真源——零 Redis、零消息队列、零外部搜索引擎集群依赖。

---

## 核心特性

- **单二进制、单数据库**：一个静态 Rust 守护进程（`fdbased --features embed-web`）即可提供完整 HTTP/SSE API 与内嵌 React 19 界面，仅依赖标准 PostgreSQL 17（支持可选 `pgvector`，缺省自动降级 `tsvector` 检索）。
- **不可变微核 × Obsidian 插件模型**：
  - **L1 不可变安全微核**：身份认证（Argon2id、HS256 JWT、OIDC PKCE、Scoped PAT、配对码）、RBAC、Space 空间隔离、AES-256-GCM 密钥库、SSRF 防护 `netsec`、LLM 网关、HITL 审批闸门、审计日志、单调递增 `?since=<rev>` SSE 事件总线与 Ed25519 验签原子热更新。
  - **15 个内置核心插件**（按组织/空间自由开关，严格 SQL 归属隔离）：`core.chat`、`core.kb`、`core.tables`、`core.calendar`、`core.meetings`、`core.projects`、`core.collab`、`core.refinery`、`core.rag`、`core.gitkb`、`core.workflows`、`core.ontology`、`core.connectors`、`core.channels`、`core.devstudio`。
  - **20 个内置 Agent 工具与开放扩展**：多步 ReAct 执行配合 `ToolScopeCeiling` 权限天花板与写操作 HITL 审批门；支持双向 MCP（消费外部 MCP + 对外暴露 `POST /api/v1/mcp`）、Wire v2 JSON-RPC 2.0 侧车（`plugins/`）、Wasmtime 沙箱以及空间 `SKILL.md` 指令胶囊。
- **OpenAPI 3.1 多端统一契约**：单一权威契约（`docs/openapi.json` — 159 条路径、348 个 Schema），驱动桌面端、原生 SwiftUI iOS、原生 Jetpack Compose Android 以及各实例自带的网页远程访问。
- **构造级安全基线**：生产 Rust 代码零 `unwrap`/`expect`、防毒锁、随机 Nonce 隔离的 XML `PromptBuilder`、写入前凭据脱敏记忆、非 root（UID `10001`）容器、生产密钥 fail-closed 以及阻断云元数据 IMDS 的 Helm `NetworkPolicy`。

---

## 产品定位与三端分工

FDBase 坚持 **「企业端向下兼容个人端」**，全生态共用 **同一套纯 Rust + PostgreSQL 17 核心引擎**，三端按各自物理优势各司其职：

| 端侧 | 核心定位 | 能力与职责范围 |
| :--- | :--- | :--- |
| **桌面端** (`apps/desktop/`) | **全功能旗舰 & 本机算力中枢（核心主力）** | 本地打包的真桌面客户端（零网页套壳感）；支持自己开启**免 Docker 便携 PostgreSQL 17 本机实例**，并可在一个窗口里同时连接**多个远端实例**；充分复用本机 **Agent / CLI Harness**、重度本地计算、**本机离线语音转文字**、系统双轨会议录音与本地目录同步。 |
| **移动端** (`apps/ios/`, `apps/android/`) | **随身指挥台 & 采集终端** | 原生 SwiftUI 与 Jetpack Compose 应用，专注**语音转文字 / AI 录音笔**、随手拍传、即时 HITL 审批与多实例切换——既可连接**远端企业服务端**，也可直连**桌面端开启的本机实例**（无需本地 Harness）。 |
| **网页端** (`apps/web/`，内嵌于每个 `fdbased`) | **每个实例自带的免安装远程入口** | 每一个运行中的实例（云端服务器或桌面端本机实例）均自带浏览器远程访问入口，与桌面端共享同一套高品质 React 19 界面，在浏览器物理能力边界内完整覆盖工作台、运维后台与外部只读分享。 |

---

## 6 合 1 Monorepo 目录结构

```text
fdbase/
├── server/          # 纯 Rust 四层微核、15 个核心插件、PG17 迁移与二进制
│                    # （fdbased、fdbase-cli、fdbase-updater-bin、fdbase-conformance）
├── plugins/         # 纯 Rust fdbase-plugin-sdk + 7 款精选开源插件、模板、主题与 TUF-Lite 签名索引
├── apps/
│   ├── web/         # 内嵌 React 19 + @base-ui/react + 纯 CSS 工作台界面
│   ├── desktop/     # Electron 桌面客户端 + Rust edge-core 本地算力守护进程
│   ├── ios/         # 纯原生 Swift 6 + SwiftUI iOS 客户端
│   └── android/     # 纯原生 Kotlin 2 + Jetpack Compose Android 客户端
├── site/            # 官方网站与 Cloudflare R2 发布分发网关
├── deploy/          # 8 态生产部署方案（Docker Compose、HA+Caddy、Personal、Workspace、
│                    # 1Panel、CasaOS、systemd、Helm、OEM cloud-init）、Homebrew、install.sh
├── docs/            # OpenAPI 3.1 真源、多端共享契约、Tone UI 视觉规范
└── tools/           # 确定性代码门禁、按 Diff 精准测试器、Agent 评测套件与发版工具
```

---

## 快速开始

### 1. 本地开发

**前置依赖**：Rust（Edition 2024）、Node.js 22+、`pnpm` 与 Docker（用于拉起本地 PostgreSQL 17）。

```bash
# 克隆并启用本地 Git Hooks（每个克隆仅需执行一次）
git clone https://github.com/fdbase/fdbase.git
cd fdbase
make hooks

# 1. 启动本地 PostgreSQL 17（127.0.0.1:5436）
make dev-db

# 2. 启动 Rust API 服务端（终端 1）
make dev-server

# 3. 启动 Vite 前端开发服务（终端 2）
make dev-web
```

### 2. Docker Compose 生产部署

生产配置默认 fail-closed，必须显式提供 `POSTGRES_PASSWORD` 与 `FDBASE_PUBLIC_URL`：

```bash
POSTGRES_PASSWORD="$(openssl rand -hex 32)" \
FDBASE_PUBLIC_URL="https://fdbase.example.com" \
docker compose -f deploy/docker-compose.yml up -d
```

如需 Caddy 后置双节点高可用，追加 `--profile ha`。其他部署形态见 `deploy/{personal,workspace,1panel,casaos,systemd,helm,oem}/`。

### 3. 裸机一键安装脚本（`deploy/install.sh`）

带 SHA-256 校验的原子安装与无感升级：

```bash
curl -fsSL https://releases.fdbase.com/install.sh | bash
```

也可直接从本地仓库执行：

```bash
./deploy/install.sh --version 1.0.0
```

---

## 构建与校验

```bash
# 日常开发：按改动范围跑极速精准门禁
make smart-fast

# 全量核心门禁：repo-lint + server fmt/clippy/test + apps/web typecheck/lint/build
make fast

# 构建生产前端并内嵌进发布态 Rust 二进制（fdbased、fdbase-cli、fdbase-updater-bin）
make build-all
```

其他分项校验目标：

```bash
make lint-repo      # 全仓确定性规范门禁（tools/repo-lint.mjs）
make lint-arch      # SQL 表归属隔离、只增迁移检查、文件行数棘轮
make test-tools     # 仓库工具脚本单测（Node & Python）
make test-plugins   # plugins/ Rust 工作区 fmt、clippy 与单测
make test-desktop   # apps/desktop/ 快速校验套件
make test-ios       # apps/ios/ 快速校验套件
make test-android   # apps/android/ 快速校验套件
make test-site      # site/ 快速校验套件
```

---

## 贡献与治理文档

- [`AGENTS.md`](AGENTS.md) — Monorepo 目录路由、Obsidian 插件架构、工程铁律与质量门禁
- [`REVIEW.md`](REVIEW.md) — 代码审查宪法（`P1` / `P2` / `Nit`）与反向验证标准
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — 本地开发、编码规范、Conventional Commits 与 OpenAPI 同步流程
- [`SECURITY.md`](SECURITY.md) — 安全边界与漏洞私密披露流程
- [`ROADMAP.md`](ROADMAP.md) — 架构总纲与多端演进路线图
- [`CHANGELOG.md`](CHANGELOG.md) — 版本变更记录

---

## 开源协议与商业授权

FDBase 由 **宁波星核创智科技有限公司**（Ningbo Xinghe Chuangzhi Technology Co., Ltd.）研发并享有版权，采用清晰克制的分层许可模型：

- **核心与多端客户端（`server/`、`apps/{web,desktop,ios,android}/`）**：采用 **FDBase Open Source License**（[`LICENSE`](LICENSE)）——以标准 Apache License 2.0 为底座，仅附加 2 条反白嫖商业护栏：
  - **永久免费**：个人本机单机、单企业无限人数私有化自用、一端连多单租户实例、FDE/垂直行业 ISV 单客户交付全部永久免费；**前台主界面零强制 `Powered by` 水印**，仅在「关于 / 帮助（About）」弹窗与 `NOTICE` 保留克制出处；
  - **仅以下场景需商业授权**：多租户 SaaS/PaaS 商业托管、换皮包装为通用 AI/低代码竞品平台、标准化硬件 OEM 一体机批量预装，或移除“关于/`NOTICE`”出处做深度白标。详见 [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md) 与 [`TRADEMARK.md`](TRADEMARK.md)。
- **SDK、协议与插件生态（`server/crates/fdbase-proto/`、`plugins/`、`docs/openapi.json`、`.fdbpkg` 规范）**：**100% 纯 Apache License 2.0**（零附加条件、永久零传染，支持任意开源或闭源商用）。
- **官网（`site/`）**：保留所有权利（见 [`site/LICENSE`](site/LICENSE)）。
- **贡献者条款**：主动提交 PR 适用独立 [`CLA.md`](CLA.md)（仅使用或开发插件/行业方案无需签署）。版权与第三方致谢见 [`NOTICE`](NOTICE) 与 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
