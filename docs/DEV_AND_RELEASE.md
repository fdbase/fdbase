# FDBase 开发调试、部署形态与发版运维指南

> 本文档是 **FDBase（FDBase 官方旗舰参考实现）** 在 **本机开发调试、基础设施形态契约、质量门禁与多形态发版** 方面的单一操作真源（SOP）。
> 开放基座与插件化最高架构宪法见 [docs/PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)；完整系统更新、版本探查、双轨零信任签名与全形态安全回滚架构决策见 [docs/UPDATE_AND_RELEASE_ARCHITECTURE.md](UPDATE_AND_RELEASE_ARCHITECTURE.md)。
> 配套的强制性工程与基础设施红线已固化在项目根目录 [AGENTS.md](../AGENTS.md) 中，并与 [.github/workflows/ci.yml](../.github/workflows/ci.yml)、[.github/workflows/release.yml](../.github/workflows/release.yml)、[.github/workflows/yank-release.yml](../.github/workflows/yank-release.yml)、[.github/workflows/manifest-heartbeat.yml](../.github/workflows/manifest-heartbeat.yml)、[scripts/sync-deploy-manifests.sh](../scripts/sync-deploy-manifests.sh) 及 [Makefile](../Makefile) 形成「**文档说明白 → 规则防跑偏 → CI/Makefile 机器卡死**」的三层治理闭环。

---

## 一、整体交付形态与架构边界

FDBase 坚持 **Docker 解耦、极薄不可变安全微核 + 无特权可组合插件体系、零桌面端内嵌数据库** 的架构原则（详见 [docs/PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)）：核心控制面为静态编译的 Go 二进制（`fdbased` + `fdbase`）与静态前端资源（React 19），状态收敛在 PostgreSQL 17 与宿主机 `/data` 目录树中。
> 注：FDBase 核心控制面已落地**标准 PostgreSQL 17 零硬依赖**（`pgvector` 仅归可选模块 `ext-rag-pgvector`）并在 `fdbased` 内通过统一 `extRegistry` + Cordis `Scope` 装配 19 个可组合内置 L3 模块；桌面端、iOS/Android 纯原生双仓、云端插件、模板主题、签名源、办公套件与官网/R2 网关均已在 `github.com/fdbase` 组织下按多仓对称拓扑独立演进。

### 1. 四种服务端生产交付形态 + 轻桌面端

| 形态 | 定位与适用场景 | 产物真源 | 核心特性 |
| :--- | :--- | :--- | :--- |
| **1. Docker Compose & 应用商店（默认主推）** | 本地体验、中小团队单机自托管、1Panel / CasaOS 一键安装、中小型双机 HA | [Dockerfile](../Dockerfile)、[docker-compose.yml](../docker-compose.yml)、[deploy/compose/docker-compose.prod.yml](../deploy/compose/docker-compose.prod.yml)、[deploy/stores/](../deploy/stores/) | 双目标多阶段构建（默认 `runtime-full` 含 Node 22/`pi`，轻量 `runtime-slim` ~60MB 不含 Node/`pi`）；支持 `--profile channels`（外部 7 通道边车 `ghcr.io/fdbase/channel-plugin`，源码见 [fdbase/plugins](https://github.com/fdbase/plugins)）、`--profile refinery`（Kreuzberg MIT / Docling Serve）、`observability`（Prometheus `/metrics`）、`ha`（Caddy 粘性负载均衡） |
| **2. Linux 裸机原生（`systemd` + Pigsty PG17）** | 追求极致低开销、已有 Pigsty PG17 高可用集群、禁止/不依赖 Docker 的政企内网 | [deploy/systemd/install.sh](../deploy/systemd/install.sh)、[fdbased.service](../deploy/systemd/fdbased.service)、[pigsty-pg17.env.example](../deploy/systemd/pigsty-pg17.env.example) | 纯静态二进制直跑 + `fdbased --init-dirs` 目录初始化 + 双 UID 隔离 + Pooled（PgBouncer `:6432`）/ Direct（PG17 `:5432`）双 DSN |
| **3. 云原生 Kubernetes（Helm Chart）** | 企业云原生集群、多副本水平扩缩容（HPA） | [deploy/helm/fdbase/](../deploy/helm/fdbase/) | 无状态 `fdbased` 多副本、HPA、Ingress、PVC 与外置 HA PG 双 DSN（支持 Full 与 `-slim` 镜像） |
| **4. OEM 软硬一体机预装（Cloud-init）** | x86_64 / ARM64 硬件盒子与边缘设备出厂镜像（`.img` / `.iso`） | [deploy/oem/README.md](../deploy/oem/README.md)、[user-data.yaml](../deploy/oem/cloud-init/user-data.yaml)、[first-boot.sh](../deploy/oem/first-boot.sh) | 基于标准 Debian 12 / Ubuntu 24.04 LTS（不自造 Linux 内核），首次开机通过 `fdbased --init-dirs` 建目录、每机唯一生成 `.master.key` 并注入白标 `brand.json` |
| **5. FDBase Desktop 轻桌面端（Electron + Rust）** | macOS / Windows / Linux 桌面安全壳 + 本地算力节点（`fdbase-edge`/`fdbase-node`） | [github.com/fdbase/desktop](https://github.com/fdbase/desktop) | 连接远端或本机 FDBase 服务；**严禁在桌面端内嵌 PostgreSQL / `pgvector` 或 Docker** |
| **6. FDBase iOS 纯原生端** | iOS（Swift 6 + SwiftUI）纯原生移动客户端 | [github.com/fdbase/ios](https://github.com/fdbase/ios) | 锁定上游 [`docs/contracts/mobile/`](contracts/mobile/README.md) Tone UI v1.3 令牌与 14+9 L1 Tone IR；离线 GRDB 缓存与 Outbox，零内嵌 PG |
| **7. FDBase Android 纯原生端** | Android（Kotlin 2 + Jetpack Compose）纯原生移动客户端 | [github.com/fdbase/android](https://github.com/fdbase/android) | 锁定上游 [`docs/contracts/mobile/`](contracts/mobile/README.md) Tone UI v1.3 令牌与 14+9 L1 Tone IR；离线 Room 缓存与 Outbox，零内嵌 PG |

### 2. 核心编译产物（4 个独立 Go 二进制 + 1 套 Web 静态包）

| 产物 | 源码入口 | 作用 |
| :--- | :--- | :--- |
| `fdbased` | `server/cmd/fdbased` | 控制面守护进程（支持 `--init-dirs [--data-dir <dir>]` 初始化标准数据目录；装配安全微核 + 统一 `extRegistry` 可组合第一方模块并托管 Web OS 与 OpenAPI 3.1.0） |
| `fdbase` | `server/cmd/fdbase` | 纯 HTTP 零 DB 静态 CLI（`CGO_ENABLED=0`，12 KB 自动落盘 + 退出码 `10` HITL） |
| `fdbase-conformance` | `server/cmd/fdbase-conformance` | FDBase 开放标准认证器（零 `internal/*` 与 DB 依赖；支持 `host`、`manifest` 与 `ontology` 静态合规校验） |
| `fdbase-updater` | `server/cmd/fdbase-updater` | Linux `systemd` / OEM 一体机按需 socket 激活特权升级守护进程（`CGO_ENABLED=0`、`SO_PEERCRED` 鉴权、Ed25519 + SHA-256 验签、原子切换与 60s `/readyz` 自动回滚） |
| `web/dist` | `web/` | React 19 + Tone UI 前端生产构建产物（主包 gzip 硬限 ≤ 200 KB） |

> 独立生态产物（多仓对称发版）：官方 7 通道 IM 边车 `fdbase-channel-plugin` 与 3 个 KB 连接器由 [github.com/fdbase/plugins](https://github.com/fdbase/plugins) 独立编译发版（OCI 镜像 `ghcr.io/fdbase/channel-plugin` 等）；零代码业务模板与主题由 [github.com/fdbase/templates](https://github.com/fdbase/templates) 打包发版；Ed25519 签名目录索引由 [github.com/fdbase/registry](https://github.com/fdbase/registry) 自动发布；Electron 轻桌面端与 Rust `fdbase-edge` 由 [github.com/fdbase/desktop](https://github.com/fdbase/desktop) 独立发版；纯原生 iOS 与 Android 分别由 [github.com/fdbase/ios](https://github.com/fdbase/ios) 与 [github.com/fdbase/android](https://github.com/fdbase/android) 独立发版（共享本仓 [docs/contracts/mobile/](contracts/mobile/README.md) 契约真源）；官网与 `/releases/*`、`/registry/*` R2 边缘网关由 [github.com/fdbase/site](https://github.com/fdbase/site) 托管部署。

---

## 二、基础设施硬契约（Infrastructure Contract）

所有开发、测试、部署清单必须共同遵守以下不可变基线：

### 1. 运行时与工具链基线
- **版本单一真源**：根目录 [VERSION](../VERSION) 文件定义当前语义化版本（如 `0.3.0`）。所有 Go 二进制统一由 [Makefile](../Makefile) / [Dockerfile](../Dockerfile) / [release.yml](../.github/workflows/release.yml) 通过 `-ldflags "-X github.com/fdbase/fdbase/server/internal/config.Version=$(VERSION)"` 注入，部署清单由 [scripts/sync-deploy-manifests.sh](../scripts/sync-deploy-manifests.sh) 统一同步与校验。
- **Go**：`1.26+`（以 [server/go.mod](../server/go.mod) 为准），服务端、CLI、认证器与官方通道插件发布二进制统一 `CGO_ENABLED=0` 静态编译（`linux/amd64` + `linux/arm64`）。
- **Node.js / pnpm**：`Node.js 22 LTS` + `pnpm 12+`（见 [Dockerfile](../Dockerfile) 与 [ci.yml](../.github/workflows/ci.yml)）。
- **Database**：**标准 PostgreSQL 17**（仅需 `pgcrypto`，`pgvector` 为可选向量模块 `ext-rag-pgvector` 按需启用），仅使用规范双 DSN 环境变量（不再注入冗余 `DATABASE_URL`）：
  - `FDBASE_DATABASE_URL`：业务查询连接（可指向 PgBouncer 池化端口 `:6432`）
  - `FDBASE_DATABASE_DIRECT_URL`：直连 PG17 主库端口（用于迁移与 HA `LISTEN/NOTIFY` 控制信令；单机留空则自动回退到 `FDBASE_DATABASE_URL`）
- **Agent Harness**：`@earendil-works/pi-coding-agent@1.10+`（`pi` CLI，内置于默认 `runtime-full` 镜像；不需要本机 `pi` 时可选用轻量 `runtime-slim` 镜像）。
- **Document Refinery（可选解析插件边车）**：定位为 `operator`/索引槽位插件的外部运行时（与微核解耦，不装亦可 100% 正常运行原生文件/表格/代码/会议检索）；默认采用 MIT 开源 **Kreuzberg**（`ghcr.io/kreuzberg-dev/kreuzberg:latest`，端口 `8000`，`/extract` + `/health`），也兼容 **Docling Serve**（`ghcr.io/docling-project/docling-serve:latest`，端口 `5001`）；通过 `FDBASE_REFINERY_URL`、`FDBASE_REFINERY_ENGINE`、`FDBASE_REFINERY_API_KEY` 透传配置。

### 2. 标准端口规划

| 服务 | 默认端口 | 绑定策略 / 说明 |
| :--- | :--- | :--- |
| `fdbased` 控制面（API + 生产前端托管） | `8080` | 生产对外（经反代或直连）；开发期与 Vite 代理对接 |
| Vite 前端开发服（仅本机开发） | `5173` | 将 `/api`、`/openapi.json`、`/docs` 代理至 `127.0.0.1:8080` |
| 本地开发 PostgreSQL 17（Docker） | `5435` | 仅绑定 `127.0.0.1:5435 -> 5432`，避开宿主机常见 `5432` 冲突 |
| Refinery 文档解析插件边车（可选，Kreuzberg） | `8000` | 容器内网服务，不默认暴露公网（Docling Serve 为 `5001`；与微核解耦） |
| Prometheus（可选，抓取 `/metrics`） | `9090` | 仅绑定 `127.0.0.1:9090` |

### 3. 安全与权限隔离（双 UID + 密钥卫生）
- **双 UID 隔离**：
  - `fdbased`（UID/GID `10001`）：控制面进程所有者，独占 `<DATA_DIR>/.master.key`（权限 `0600`）与数据库凭据。
  - `fdbase-agent`（UID/GID `10002`）：Agent 子进程降权运行身份，严禁读取控制面密钥与环境变量凭据。
- **容器加固**：所有生产容器必须启用 `no-new-privileges:true` 与 `cap_drop: [ALL]`，且以非 root 用户（`fdbased`）配合 `tini`（PID 1）启动。
- **密钥卫生**：严禁将 `.master.key`、`.env`、数据库密码或 API Key 提交到 Git 或烘焙进 OEM 黄金镜像。

### 4. 数据目录层次（`<FDBASE_DATA_DIR>`）
由 [server/internal/config/config.go](../server/internal/config/config.go) 的 `StandardDataDirs` 统一维护，并通过 `fdbased --init-dirs --data-dir <dir>` 统一初始化（[Dockerfile](../Dockerfile)、[deploy/systemd/install.sh](../deploy/systemd/install.sh)、[deploy/oem/first-boot.sh](../deploy/oem/first-boot.sh) 均调用该命令，不再手抄 `mkdir` 目录列表）。容器版默认挂载在 `/data`，Linux 裸机默认在 `/var/lib/fdbase`，本地开发默认在 `fdbase/data/fdbase`。

---

## 三、日常本机开发与调试 SOP（最佳实践）

日常开发遵循 **「基础设施容器化 + 业务代码宿主机原生运行」** 原则：仅用 Docker 跑 PostgreSQL 17，Go 后端与 React 前端直接在本机原生运行，兼顾与生产一致的数据库行为、毫秒级 HMR 和原生断点调试体验。

### 1. 标准三步起跑（所有命令在 `fdbase/` 根目录执行）

#### Step 1：启动容器化标准 PostgreSQL 17
```bash
cd fdbase
make env-up
```
- 首次执行会自动从 [.env.example](../.env.example) 复制生成 `.env`。
- 拉起 `fdbase-postgres`（`127.0.0.1:5435`）；标准 PG17 即可完整启动控制面，启用可选 `ext-rag-pgvector` 模块时再按需使用 `pgvector` 扩展。

#### Step 2：本机原生启动 Go 控制面（`:8080`）
```bash
make dev-server
```
- `make dev-server` 会自动加载 `fdbase/.env`，通过 `-ldflags` 注入根目录 `VERSION`，并将相对路径（`FDBASE_DATA_DIR`、`FDBASE_WEB_DIST_DIR`）正确解析到 `fdbase/` 根目录。
- 启动时自动连接 PG17 并执行基线迁移。空库首次访问将进入 `/setup`（内置零 API Key 体验样板沙盒）。
- **IDE 断点调试**（VS Code / GoLand）：
  - Program：`fdbase/server/cmd/fdbased`
  - Working Directory：`fdbase/`
  - Env File：`fdbase/.env`

#### Step 3：本机原生启动 React 前端开发服（`:5173`）
另开终端：
```bash
pnpm --dir web install   # 首次或 lockfile 变更时
make dev-web
```
- 浏览器访问 **`http://localhost:5173`** 进行日常开发。
- [web/vite.config.ts](../web/vite.config.ts) 已配置代理规则，自动将 `/api`、`/openapi.json`、`/docs` 转发至 `http://127.0.0.1:8080`。

### 2. 各子模块日常联调手册

| 联调场景 | 推荐命令 / 入口 | 说明 |
| :--- | :--- | :--- |
| **API 交互式调试** | 浏览器打开 `http://localhost:8080/docs` | Huma 自动生成 OpenAPI 3.1.0 调试页；修改接口后执行 `make openapi` 同步 [docs/openapi.json](openapi.json) |
| **环境与接口自检** | `make doctor` | 通过 `fdbase` CLI 体检本机依赖与控制面健康度 |
| **CLI 功能调试** | `(cd server && go run ./cmd/fdbase <subcmd>)` | 纯 HTTP 连接 `FDBASE_GATEWAY_URL`（默认 `http://127.0.0.1:8080`） |
| **协议基准插件与 `extsdk`** | `(cd plugins && go test -race -v ./...)` | 独立 Go module，配合 `make conformance` 校验 3 份仓内协议基准清单；官方 7 通道边车见 [fdbase/plugins](https://github.com/fdbase/plugins) |
| **Electron 轻桌面端** | 独立仓 [fdbase/desktop](https://github.com/fdbase/desktop) | 联调时直接指向本机 `http://localhost:8080`，严禁内嵌数据库 |

### 3. 全容器仿真验收（何时使用 `make docker-up`）
日常写代码**不需要**反复 build Docker 镜像。仅在以下场景使用 `make docker-up` 或生产 Compose 做回归验收：
1. 验证 **Zero-FOUC 服务端白标直注**（`fdbased` 直接托管 `web/dist` 并向 `index.html` 注入 `window.__FDBASE_BRAND__`，此时访问 `http://localhost:8080`）。
2. 验证 **双 UID（`10001`/`10002`）隔离**、容器内 `pi` Harness 行为，或验证轻量镜像 `docker build --target runtime-slim -t fdbase:slim .`。
3. 联调可选边车（`--profile channels` 外部通道插件、`--profile refinery` Kreuzberg、`--profile observability` Prometheus）或双节点 `--profile ha`（Caddy 粘性负载均衡 + PG `LISTEN/NOTIFY` 跨节点信令）。

---

## 四、本地提交前门禁与 CI 对齐

提交 PR 或合入 `main` 前，在 `fdbase/` 根目录执行与 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 对齐的本地门禁：

```bash
# 1. 核心代码与架构红线（Go vet + 单测 + AST 单向依赖守卫 + 前端 typecheck/oxlint/oxfmt）
make check

# 2. 若修改了前端，额外验证前端单测与生产包体积（主包 gzip 必须 <= 200 KB）
pnpm --dir web test && pnpm --dir web build

# 3. 若修改了 HTTP 路由或请求/响应结构，同步 OpenAPI 契约
make openapi

# 4. 若修改了 VERSION 或任意部署清单、Dockerfile、脚本、Workflow、Helm Chart
make sync-deploy
make verify-deploy

# 5. 若修改了插件清单或开放标准接口
make conformance
# 可选：对运行中的本地实例执行完整 12 项宿主一致性认证
# FDBASE_CONFORMANCE_URL=http://127.0.0.1:8080 make conformance

# 6. 若修改了 plugins/ 或 server/pkg/extsdk/
(cd server/pkg/extsdk && go vet ./... && go test -race -count=1 ./...)
(cd plugins && go vet ./... && go test -race -count=1 ./...)
```

### CI 自动阻断的硬红线（参考 [ci.yml](../.github/workflows/ci.yml)）
- **Go 控制面（快慢双轨，全 GitHub 云端零排队）**：PR 阶段走单 Runner `server-pr` 快轨（`go vet` + 全量 99 包单测 + `extsdk`/`plugins` + `docs/openapi.json` 零漂移 + manifest 校验，~1 分钟完成）；合入 `main` 后自动触发 2 路平衡 `-race -count=1` 分片（含 `TestArchitectureBoundaryScan` 9 条 AST 守卫、SQL 表归属静态 Lint 与独立 `testkernel`）+ `server-e2e`（编译态 `-tags e2e`、多架构静态二进制与真实 `fdbase-conformance host`）。
- **Web 前端**：并行执行 `pnpm check` + `pnpm test` + `vite build` + 主 JS bundle gzip **≤ 200 KB** + **零 `@radix-ui`** + **零 `transition-all`**。
- **SDK 与 Deploy 交付物**：`sdk/ts` 严格 `tsc --noEmit` + 单测、`sdk/python` 单测、`scripts/sync-deploy-manifests.sh --check`（版本单一真源 + 4 态联动 + 零死配置/零幽灵边车校验）+ 全部 Compose 文件与 Profiles 配置语法校验 + 全部 `deploy/**/*.sh` / `scripts/**/*.sh` 的 `bash -n` 与 `--dry-run` + 全部 YAML 语法校验 + Helm `lint` 及单机/HA 模板渲染 + `docker buildx build --check`。

---

## 五、完整发版流程 SOP（Release Runbook）

FDBase 采用 **语义化版本（SemVer：`vX.Y.Z`）** 管理发版；服务端（多形态同源）由 [.github/workflows/release.yml](../.github/workflows/release.yml) 自动化交付，桌面端由独立仓库 [fdbase/desktop `release.yml`](https://github.com/fdbase/desktop/blob/main/.github/workflows/release.yml) 手动触发签名发布。

### 1. 发版前版本号同步（单一真源 `VERSION`）

准备发布新版本 `X.Y.Z` 时，可使用一键发版辅助脚本（先 `--dry-run` 预检，再正式切版）：

```bash
# 预演切版与清单生成（不改文件、不打 Tag）
make release VERSION=0.4.0 CHANNEL=stable DRY_RUN=1

# 正式更新 VERSION 并同步全量部署清单与包版本
make release VERSION=0.4.0 CHANNEL=stable
make openapi
make verify-deploy
```

`scripts/sync-deploy-manifests.sh --sync` 会自动将 `VERSION` 同步到以下全部真源，并由 `make verify-deploy` 门禁防止漂移：
- [deploy/compose/docker-compose.prod.yml](../deploy/compose/docker-compose.prod.yml)（`FDBASE_VERSION` 默认值）
- [deploy/compose/.env.prod.example](../deploy/compose/.env.prod.example)（`FDBASE_VERSION`）
- [deploy/stores/1panel/docker-compose.yml](../deploy/stores/1panel/docker-compose.yml)（`FDBASE_VERSION` 默认值）
- [deploy/stores/casaos/docker-compose.yml](../deploy/stores/casaos/docker-compose.yml)（`FDBASE_VERSION` 默认值）
- [deploy/systemd/install.sh](../deploy/systemd/install.sh)（`VERSION` 默认值与帮助文案）
- [deploy/helm/fdbase/Chart.yaml](../deploy/helm/fdbase/Chart.yaml)（`version` 与 `appVersion`）
- [deploy/oem/cloud-init/user-data.yaml](../deploy/oem/cloud-init/user-data.yaml)（Avahi mDNS `version` TXT 记录）
- [web/package.json](../web/package.json)（Web 前端包版本号；桌面端与 Rust `fdbase-edge` 现由独立仓库 [github.com/fdbase/desktop](https://github.com/fdbase/desktop) 独立发版）

> 注：`fdbased`、`fdbase`、`fdbase-conformance`、`fdbase-updater` 自动通过 `-ldflags` 注入 `config.Version`、`config.Commit`、`config.BuildTime`、`config.ImageVariant`，均无需手改源码。

### 2. 服务端多形态自动发布与双轨验签（`release.yml`）

#### Step 1：冻结分支与全量门禁复核
```bash
make openapi
make check
make build
make verify-deploy
make conformance
```
确认 `git status` 干净，且 GitHub Actions `CI` 工作流在目标提交上 `CI Gate` 全绿。

#### Step 2：打 Tag 触发自动构建与发布（或手动 `workflow_dispatch`）
```bash
VERSION="$(tr -d '[:space:]' < VERSION)"
git tag -a "v${VERSION}" -m "FDBase v${VERSION}"
git push origin "v${VERSION}"
```
[.github/workflows/release.yml](../.github/workflows/release.yml) 将自动执行：
1. **版本与门禁校验**：验证 Git Tag `v${VERSION}` 与根目录 `VERSION` 完全一致，并执行 `make verify-deploy`。
2. **多架构 GHCR 镜像推送 + Cosign/SLSA/SBOM 溯源（`linux/amd64,linux/arm64`）**：
   - Full 默认镜像（`target: runtime-full`）：`ghcr.io/fdbase/fdbase:${VERSION}` + `latest`
   - Slim 轻量镜像（`target: runtime-slim`）：`ghcr.io/fdbase/fdbase:${VERSION}-slim` + `slim`
   - 自动注入 `VERSION`/`COMMIT`/`BUILD_TIME`/`IMAGE_VARIANT`，执行 Sigstore Cosign 无密钥签名、SLSA 构建溯源与 SPDX SBOM。
3. **OCI Helm Chart 自动打包推送与签名**：
   - 推送至 `oci://ghcr.io/fdbase/charts/fdbase` 并执行 Cosign 签名与 SLSA 溯源。
4. **Linux 静态 Tarball、`.fdbpkg` 离线包与 Ed25519 签名发布至 GitHub Release**：
   - `fdbase_${VERSION}_linux_{amd64,arm64}.tar.gz`（含 `fdbased`、`fdbase`、`fdbase-conformance`、可选 `fdbase-updater`、`web/dist`、`VERSION`）
   - `fdbase_${VERSION}_offline_linux_{amd64,arm64}.fdbpkg`（面向政企气隙内网的自包含离线升级包）
   - `SHA256SUMS` 与可选 `SHA256SUMS.sig`（当配置 `FDBASE_RELEASE_ED25519_KEY` Secret 时通过 [scripts/build-release-manifest.mjs](../scripts/build-release-manifest.mjs) 签发）
5. **原子发布静态控制面清单（`publish-manifest`）与线上冒烟验收（`smoke-verify`）**：
   - 由独立仓 [`fdbase/site` (`releases-worker/`)](https://github.com/fdbase/site/tree/main/releases-worker) 托管的 Cloudflare Worker 服务 `https://fdbase.com/releases/*`（与官网 SPA 彻底解耦，缺失路径严格返回 `404` JSON）；
   - 先上传不可变版本包至 R2，最后原子覆写 `manifest.json`、`manifest.json.sig`、`atom.xml`、`security-atom.xml` 并刷新 CDN 缓存，同时同步镜像至 GitHub `release-manifest` 固定 Tag；
   - 自动执行 `cosign verify`、Manifest Ed25519 验签与容器内二进制版本号冒烟检查。

#### Step 3：30 秒紧急撤回（Kill-Switch）与防冻结续期
- **紧急撤回故障版本**：执行 `make yank VERSION=0.4.0 REASON="说明原因" SUPERSEDED_BY=0.3.0`（或在 GitHub Actions 手动触发 [.github/workflows/yank-release.yml](../.github/workflows/yank-release.yml)），无需重编产物，30 秒内标记 `yanked: true`、回退频道指针、`seq+1` 重签并刷新边缘缓存。
- **每周防冻结心跳**：[.github/workflows/manifest-heartbeat.yml](../.github/workflows/manifest-heartbeat.yml) 每周一 04:00 UTC 自动续期 `expires_at`（+30 天）并重签，防止静默期触发反冻结告警。

#### Step 4：OEM 一体机镜像制作
- 按 [deploy/oem/README.md](../deploy/oem/README.md) 流程将本版本 Release Tarball 内的静态二进制与 `web/dist` 注入基础云镜像，**发版前强制确认已清理 `/var/lib/fdbase/.master.key` 与 `.first-boot-done`**。

### 3. 轻桌面端发版流程（严格手动触发）

桌面端发版已迁至独立仓库 [fdbase/desktop `release.yml`](https://github.com/fdbase/desktop/blob/main/.github/workflows/release.yml) 托管，**严格禁止 push/tag 自动发包**，必须通过 GitHub Actions `workflow_dispatch` 手动触发：
1. 在 GitHub Actions 选择 **Desktop Release (Manual)**，选择目标分支/Tag、平台（`all` / `macos` / `windows` / `linux`）、是否开启签名公证（`sign=true` 需配置 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` Secrets）以及是否上传至 GitHub Release / R2 OTA Feed（`publish_release=true`，强制要求 `sign=true`）。
2. 流水线自动执行前置门禁（`sync-deploy-manifests.sh --check` + `typecheck` + `test` + 零内嵌 PG 检查），在各平台编译原生 Rust `edge/`（`fdbase-edge`）Release Sidecar，再并行打包 macOS（`arm64`/`x64` `.dmg`/`.zip`）、Windows（`x64`/`arm64` `.exe`）、Linux（`x64`/`arm64` `.AppImage`/`.deb`）及 `.blockmap` / `latest*.yml` 差分更新清单。
3. 人工下载校验安装包并验证核心安全壳、`fdbase-edge` 录音侧车与远端 `/api/v1/capabilities` 兼容门禁正常后，再启用 `publish_release=true` 或手动挂载到对应 Release。

### 4. 发版后线上验收清单（Post-Release Verification）
1. 拉取刚发布的镜像 `ghcr.io/fdbase/fdbase:${VERSION}`（及 `${VERSION}-slim`）启动全新空库实例，确认 `/api/v1/healthz` 与 `/api/v1/readyz` 返回 `200` 且版本号与 `VERSION` 一致。
2. 在 Linux 节点验证 `deploy/systemd/install.sh --version ${VERSION} --dry-run` 及真实安装校验 `SHA256SUMS` 与 `fdbased --init-dirs`。
3. 对运行中的发布实例执行宿主一致性认证：
   ```bash
   fdbase-conformance host --url https://<release-host> --token <token> --min-extensions 0
   ```
4. 验证冷启动 `/setup` 初始化流程、Zero-FOUC 白标加载及升级场景（旧库数据无缝迁移、不破坏已有 `.master.key` 与加密凭据）。
