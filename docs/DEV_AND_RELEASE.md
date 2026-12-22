# FDBase 开发调试、部署形态与发版运维指南

> 本文档是 **FDBase（FDBase 官方旗舰参考实现）** 在 **本机开发调试、基础设施形态契约、质量门禁与多形态发版** 方面的单一操作真源（SOP）。
> 配套的强制性工程与基础设施红线已固化在项目根目录 [AGENTS.md](../AGENTS.md) 中，并与 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 及 [Makefile](../Makefile) 形成「**文档说明白 → 规则防跑偏 → CI/Makefile 机器卡死**」的三层治理闭环。

---

## 一、整体交付形态与架构边界

FDBase 坚持 **Docker 解耦、单库分层、零桌面端内嵌数据库** 的微核架构：核心控制面为静态编译的 Go 二进制（`fdbased` + `fdbase`）与静态前端资源（React 19），状态全部收敛在 PostgreSQL 17（`pgvector`）与宿主机 `/data` 目录树中。

### 1. 四种服务端生产交付形态 + 轻桌面端

| 形态 | 定位与适用场景 | 产物真源 | 核心特性 |
| :--- | :--- | :--- | :--- |
| **1. Docker Compose & 应用商店（默认主推）** | 本地体验、中小团队单机自托管、1Panel / CasaOS 一键安装、中小型双机 HA | [Dockerfile](../Dockerfile)、[docker-compose.yml](../docker-compose.yml)、[deploy/compose/docker-compose.prod.yml](../deploy/compose/docker-compose.prod.yml)、[deploy/stores/](../deploy/stores/) | 多阶段构建（Go + Node 22 / `pi` + Web）；支持 `--profile refinery` / `observability` / `ha`（Caddy 粘性负载均衡）组合编排 |
| **2. Linux 裸机原生（`systemd` + Pigsty PG17）** | 追求极致低开销、已有 Pigsty PG17 高可用集群、禁止/不依赖 Docker 的政企内网 | [deploy/systemd/install.sh](../deploy/systemd/install.sh)、[fdbased.service](../deploy/systemd/fdbased.service)、[pigsty-pg17.env.example](../deploy/systemd/pigsty-pg17.env.example) | 纯静态二进制直跑 + 双 UID 隔离 + Pooled（PgBouncer `:6432`）/ Direct（PG17 `:5432`）双 DSN |
| **3. 云原生 Kubernetes（Helm Chart）** | 企业云原生集群、多副本水平扩缩容（HPA） | [deploy/helm/fdbase/](../deploy/helm/fdbase/) | 无状态 `fdbased` 多副本、HPA、Ingress、PVC 与外置 HA PG 双 DSN |
| **4. OEM 软硬一体机预装（Cloud-init）** | x86_64 / ARM64 硬件盒子与边缘设备出厂镜像（`.img` / `.iso`） | [deploy/oem/README.md](../deploy/oem/README.md)、[user-data.yaml](../deploy/oem/cloud-init/user-data.yaml)、[first-boot.sh](../deploy/oem/first-boot.sh) | 基于标准 Debian 12 / Ubuntu 24.04 LTS（不自造 Linux 内核），首次开机每机唯一生成 `.master.key` 并注入白标 `brand.json` |
| **5. FDBase Desktop 轻桌面端（Electron）** | macOS / Windows / Linux 桌面安全壳 + 可选本地算力节点 | [desktop/](../desktop/)、[electron-builder.yml](../desktop/electron-builder.yml) | 连接远端或本机 FDBase 服务；**严禁在桌面端内嵌 PostgreSQL / `pgvector` 或 Docker** |

### 2. 核心编译产物（4 个独立 Go 二进制 + 1 套 Web 静态包）

| 产物 | 源码入口 | 作用 |
| :--- | :--- | :--- |
| `fdbased` | `server/cmd/fdbased` | 微核控制面守护进程（装配 `platform` + `ext` + `core` 29 表 + 8 大模块 26 表，托管 Web OS 与 OpenAPI 3.1.0） |
| `fdbase` | `server/cmd/fdbase` | 纯 HTTP 零 DB 静态 CLI（`CGO_ENABLED=0`，12 KB 自动落盘 + 退出码 `10` HITL） |
| `fdbase-conformance` | `server/cmd/fdbase-conformance` | FDBase 开放标准认证器（零 `internal/*` 与 DB 依赖，支持 `host` 12 项与 `manifest` Gold 校验） |
| `fdbase-channel-plugin` | `plugins/cmd/fdbase-channel-plugin` | Tier C 多通道 JSON-RPC 2.0 Sidecar 运行时（承载 7 大官方合规通道插件） |
| `web/dist` | `web/` | React 19 + Tone UI 前端生产构建产物（主包 gzip 硬限 ≤ 200 KB） |

---

## 二、基础设施硬契约（Infrastructure Contract）

所有开发、测试、部署清单必须共同遵守以下不可变基线：

### 1. 运行时与工具链基线
- **Go**：`1.26+`（以 [server/go.mod](../server/go.mod) 为准），服务端与 CLI 发布二进制统一 `CGO_ENABLED=0` 静态编译（`linux/amd64` + `linux/arm64`）。
- **Node.js / pnpm**：`Node.js 22 LTS` + `pnpm 12+`（见 [Dockerfile](../Dockerfile) 与 [ci.yml](../.github/workflows/ci.yml)）。
- **Database**：`PostgreSQL 17` + `pgvector`（`pgvector/pgvector:pg17`），支持双 DSN：
  - `FDBASE_DATABASE_URL`：业务查询连接（可指向 PgBouncer 池化端口 `:6432`）
  - `FDBASE_DATABASE_DIRECT_URL`：直连 PG17 主库端口（用于迁移与 HA `LISTEN/NOTIFY` 控制信令；单机留空则自动回退到 `FDBASE_DATABASE_URL`）
- **Agent Harness**：`@earendil-works/pi-coding-agent@1.10+`（`pi` CLI）。

### 2. 标准端口规划

| 服务 | 默认端口 | 绑定策略 / 说明 |
| :--- | :--- | :--- |
| `fdbased` 控制面（API + 生产前端托管） | `8080` | 生产对外（经反代或直连）；开发期与 Vite 代理对接 |
| Vite 前端开发服（仅本机开发） | `5173` | 将 `/api`、`/openapi.json`、`/docs` 代理至 `127.0.0.1:8080` |
| 本地开发 PostgreSQL 17（Docker） | `5435` | 仅绑定 `127.0.0.1:5435 -> 5432`，避开宿主机常见 `5432` 冲突 |
| Refinery 文档解析边车（可选） | `8091` | 容器内网服务，不默认暴露公网 |
| Prometheus（可选） | `9090` | 仅绑定 `127.0.0.1:9090` |

### 3. 安全与权限隔离（双 UID + 密钥卫生）
- **双 UID 隔离**：
  - `fdbased`（UID/GID `10001`）：控制面进程所有者，独占 `<DATA_DIR>/.master.key`（权限 `0600`）与数据库凭据。
  - `fdbase-agent`（UID/GID `10002`）：Agent 子进程降权运行身份，严禁读取控制面密钥与环境变量凭据。
- **容器加固**：所有生产容器必须启用 `no-new-privileges:true` 与 `cap_drop: [ALL]`，且以非 root 用户（`fdbased`）配合 `tini`（PID 1）启动。
- **密钥卫生**：严禁将 `.master.key`、`.env`、数据库密码或 API Key 提交到 Git 或烘焙进 OEM 黄金镜像。

### 4. 数据目录层次（`<FDBASE_DATA_DIR>`）
由 [server/internal/config/config.go](../server/internal/config/config.go) 的 `StandardDataDirs` 统一维护并在启动时自动初始化，容器版默认挂载在 `/data`，Linux 裸机默认在 `/var/lib/fdbase`，本地开发默认在 `fdbase/data/fdbase`。所有新增持久化状态必须归位到标准子目录，禁止向仓库源码目录散落运行时垃圾文件。

---

## 三、日常本机开发与调试 SOP（最佳实践）

日常开发遵循 **「基础设施容器化 + 业务代码宿主机原生运行」** 原则：仅用 Docker 跑 PostgreSQL 17，Go 后端与 React 前端直接在本机原生运行，兼顾与生产一致的数据库行为、毫秒级 HMR 和原生断点调试体验。

### 1. 标准三步起跑（所有命令在 `fdbase/` 根目录执行）

#### Step 1：启动容器化 PostgreSQL 17 + `pgvector`
```bash
cd fdbase
make env-up
```
- 首次执行会自动从 [.env.example](../.env.example) 复制生成 `.env`。
- 拉起 `fdbase-postgres`（`127.0.0.1:5435`）并执行 `CREATE EXTENSION IF NOT EXISTS vector;`。

#### Step 2：本机原生启动 Go 控制面（`:8080`）
```bash
make dev-server
```
- `make dev-server` 会自动加载 `fdbase/.env`（防止因未导出 `FDBASE_DATABASE_URL` 而静默降级为无 PG 的 `local_store` 模式），并将相对路径（`FDBASE_DATA_DIR`、`FDBASE_WEB_DIST_DIR`）正确解析到 `fdbase/` 根目录。
- 启动时自动执行 PG17 全量迁移（29 微核表 + 8 大模块 26 表）。空库首次访问将进入 `/setup`（内置零 API Key 体验样板沙盒）。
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
| **Tier C 通道插件** | `(cd plugins && go test -race -v ./...)` | 独立 Go module，支持 `make build-plugins` 与 `make conformance` 清单校验 |
| **Electron 轻桌面端** | `(cd desktop && pnpm run typecheck && pnpm test)` | 联调时直接指向本机 `http://localhost:8080`，不启独立数据库 |

### 3. 全容器仿真验收（何时使用 `make docker-up`）
日常写代码**不需要**反复 build Docker 镜像。仅在以下场景使用 `make docker-up` 或生产 Compose 做回归验收：
1. 验证 **Zero-FOUC 服务端白标直注**（`fdbased` 直接托管 `web/dist` 并向 `index.html` 注入 `window.__FDBASE_BRAND__`，此时访问 `http://localhost:8080`）。
2. 验证 **双 UID（`10001`/`10002`）隔离**、容器只读权限与容器内 `pi` Harness 行为。
3. 联调可选边车（`refinery`、`observability`）或双节点 `ha`（Caddy 粘性负载均衡 + PG `LISTEN/NOTIFY` 跨节点信令）。

---

## 四、本地提交前门禁与 CI 对齐

提交 PR 或合入 `main` 前，在 `fdbase/` 根目录执行与 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 对齐的本地门禁：

```bash
# 1. 核心代码与架构红线（Go vet + 单测 + AST 7 条单向依赖守卫 + 前端 typecheck/oxlint/oxfmt）
make check

# 2. 若修改了前端，额外验证前端单测与生产包体积（主包 gzip 必须 <= 200 KB）
pnpm --dir web test && pnpm --dir web build

# 3. 若修改了 HTTP 路由或请求/响应结构，同步 OpenAPI 契约
make openapi

# 4. 若修改了任意部署清单、Dockerfile、脚本或 Helm Chart
make verify-deploy

# 5. 若修改了插件清单或开放标准接口
make conformance
# 可选：对运行中的本地实例执行完整 12 项宿主一致性认证
# FDBASE_CONFORMANCE_URL=http://127.0.0.1:8080 make conformance

# 6. 若修改了 plugins/ 或 desktop/
(cd plugins && go vet ./... && go test -race -count=1 ./...)
(cd desktop && pnpm run typecheck && pnpm test)
```

### CI 自动阻断的硬红线（参考 [ci.yml](../.github/workflows/ci.yml)）
- **Go 控制面**：`go test -p 1 -race -count=1 ./...`（含 `TestArchitectureBoundary` AST 依赖守卫）+ 真实拉起 `fdbased` 跑 `fdbase-conformance host --min-extensions 8`。
- **Web 前端**：`pnpm check` + `pnpm test` + `pnpm build` + 主 JS bundle gzip **≤ 200 KB** + **零 `@radix-ui`** + **零 `transition-all`**。
- **Desktop 桌面端**：`typecheck` + `test` + **零内嵌 PostgreSQL / `pgvector` 依赖**。
- **Deploy 交付物**：全部 Compose 文件与 Profiles 配置语法校验 + 全部 `deploy/**/*.sh` 的 `bash -n` 与 `--dry-run` + 全部 YAML 语法校验 + Helm `lint` 及单机/HA 模板渲染。

---

## 五、完整发版流程 SOP（Release Runbook）

FDBase 采用 **语义化版本（SemVer：`vX.Y.Z`）** 管理发版；服务端（多形态同源）与桌面端（手动触发签名）按清晰边界协同发布。

### 1. 发版前版本号同步清单（Version Bump Checklist）

准备发布新版本 `X.Y.Z` 时，需核对并统一以下版本锚点：

| 文件 | 字段 / 变量 | 说明 |
| :--- | :--- | :--- |
| [server/internal/server/router.go](../server/internal/server/router.go) | `Version` | 控制面运行时版本号（`/api/v1/healthz` 与 `fdbased --version`） |
| [server/cmd/fdbase/main.go](../server/cmd/fdbase/main.go) | `Version` | CLI 版本号（`fdbase --version`） |
| [server/cmd/fdbase-conformance/main.go](../server/cmd/fdbase-conformance/main.go) | `Version` | 一致性认证器版本号（若开放契约有变更） |
| [deploy/compose/docker-compose.prod.yml](../deploy/compose/docker-compose.prod.yml) | `FDBASE_VERSION` 默认值 | 生产 Compose 默认拉取镜像 Tag（`ghcr.io/realchendahuang/fdbase:${FDBASE_VERSION}`） |
| [deploy/systemd/install.sh](../deploy/systemd/install.sh) | `VERSION` 默认值 | Linux 裸机一键安装脚本默认下载版本 |
| [deploy/helm/fdbase/Chart.yaml](../deploy/helm/fdbase/Chart.yaml) | `version` & `appVersion` | Helm Chart 版本与应用镜像版本 |
| [deploy/helm/fdbase/values.yaml](../deploy/helm/fdbase/values.yaml) | `image.tag`（如显式指定） | Helm 默认镜像 Tag |
| [desktop/package.json](../desktop/package.json) | `version` | Electron 桌面端安装包版本（同步发桌面端时） |
| [docs/openapi.json](openapi.json) | `make openapi` 重新生成 | 确保发布分支的 OpenAPI 契约与二进制 100% 一致 |

### 2. 服务端多形态构建与发布步骤

#### Step 1：冻结分支与全量门禁复核
```bash
make openapi
make check
make build
make verify-deploy
make conformance
```
确认 `git status` 干净，且 GitHub Actions `CI` 工作流在目标提交上 **4 个 Job（`server` / `web` / `desktop` / `deploy`）全绿**。

#### Step 2：构建并推送多架构容器镜像（GHCR）
使用 Docker Buildx 构建并推送 `linux/amd64` + `linux/arm64` 多架构镜像（服务于 Docker Compose、1Panel、CasaOS、Kubernetes Helm）：
```bash
VERSION=1.0.0
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -t ghcr.io/realchendahuang/fdbase:${VERSION} \
  -t ghcr.io/realchendahuang/fdbase:latest \
  --push .
```

#### Step 3：交叉编译并发布 GitHub Release 静态产物
产出面向 Linux 裸机（`systemd/install.sh`）与 OEM 一体机的双架构静态二进制 + Web 静态归档 + SHA256 校验和：
```bash
VERSION=1.0.0
mkdir -p dist/release

# 1. 前端生产包归档
pnpm --dir web build
tar -czf dist/release/fdbase-web-${VERSION}.tar.gz -C web dist

# 2. 双架构静态 Go 二进制
for arch in amd64 arm64; do
  (cd server && CGO_ENABLED=0 GOOS=linux GOARCH=${arch} go build -ldflags="-s -w" -o ../dist/release/fdbased-linux-${arch} ./cmd/fdbased)
  (cd server && CGO_ENABLED=0 GOOS=linux GOARCH=${arch} go build -ldflags="-s -w" -o ../dist/release/fdbase-linux-${arch} ./cmd/fdbase)
  (cd server && CGO_ENABLED=0 GOOS=linux GOARCH=${arch} go build -ldflags="-s -w" -o ../dist/release/fdbase-conformance-linux-${arch} ./cmd/fdbase-conformance)
  (cd plugins && CGO_ENABLED=0 GOOS=linux GOARCH=${arch} go build -ldflags="-s -w" -o ../dist/release/fdbase-channel-plugin-linux-${arch} ./cmd/fdbase-channel-plugin)
done

# 3. 生成校验和
(cd dist/release && shasum -a 256 * > SHA256SUMS.txt)
```
打上 Git Tag `v${VERSION}` 并推送，将 `dist/release/*` 上传至 GitHub Release `v${VERSION}`（与 [deploy/systemd/install.sh](../deploy/systemd/install.sh) 的 `RELEASE_BASE_URL` 路径约定保持一致）。

#### Step 4：同步 Helm Chart / 应用商店 / OEM 产物
- **Helm Chart**：`helm package deploy/helm/fdbase`，按需推送至 OCI Registry 或 Chart 仓库。
- **应用商店（1Panel / CasaOS）**：同步更新商店仓库对应的版本号与镜像 Tag。
- **OEM 一体机镜像**：按 [deploy/oem/README.md](../deploy/oem/README.md) 流程将本版本静态二进制与 `web/dist` 注入基础云镜像，**发版前强制确认已清理 `/var/lib/fdbase/.master.key` 与 `.first-boot-done`**。

### 3. 轻桌面端发版流程（严格手动触发）

桌面端发版由 [.github/workflows/desktop-release.yml](../.github/workflows/desktop-release.yml) 托管，**严格禁止 push/tag 自动发包**，必须通过 GitHub Actions `workflow_dispatch` 手动触发：
1. 在 GitHub Actions 选择 **Desktop Release (Manual)**，选择目标分支/Tag、平台（`all` / `macos` / `windows` / `linux`）以及是否开启签名公证（`sign=true` 需配置 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` Secrets；内部测试选 `sign=false`）。
2. 流水线自动执行前置门禁（`typecheck` + `test` + 零内嵌 PG 检查），再并行打包 macOS（`arm64`/`x64` `.dmg`/`.zip`）、Windows（`x64`/`arm64` `.exe`）、Linux（`x64`/`arm64` `.AppImage`/`.deb`）产物并上传 Artifact。
3. 人工下载校验安装包并验证核心安全壳与远端连接正常后，再挂载到对应的 GitHub Release。

### 4. 发版后线上验收清单（Post-Release Verification）
1. 拉取刚发布的镜像 `ghcr.io/realchendahuang/fdbase:${VERSION}` 启动全新空库实例，确认 `/api/v1/healthz` 与 `/api/v1/readyz` 返回 `200` 且版本号正确。
2. 对运行中的发布实例执行宿主一致性认证：
   ```bash
   fdbase-conformance host --url https://<release-host> --token <token> --min-extensions 8
   ```
3. 验证冷启动 `/setup` 初始化流程、Zero-FOUC 白标加载及升级场景（旧库数据无缝迁移、不破坏已有 `.master.key` 与加密凭据）。
