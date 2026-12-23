# FDBase 项目工程与基础设施规则

> 本文件是 `fdbase` 仓库内面向所有团队成员与 AI 编程助手的**强制性基础设施、架构边界、开发调试与发版红线**。
> 最高架构宪法见 [docs/PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md)，前端与人机交互宪法（v2.0）见 [docs/FRONTEND_DESIGN_PRINCIPLES.md](docs/FRONTEND_DESIGN_PRINCIPLES.md)，已拍板决策总账与深度 ADR 见 [docs/DECISIONS.md](docs/DECISIONS.md) 与 [docs/adr/](docs/adr/)，上下文分层与多 AI/Issue/PR 协作规范见 [docs/COLLABORATION.md](docs/COLLABORATION.md)，完整操作手册见 [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md)，接口契约见 [docs/openapi.json](docs/openapi.json)。

---

## 1. 基础设施不可变红线（Hard Invariants）

1. **彻底解耦 Docker（含 PG17 演进基线）**：核心服务必须是静态 Go 二进制（`CGO_ENABLED=0`）+ 前端静态产物 + PostgreSQL 17。**当前 `v0.3.0` 现网仍要求 PG17 + `pgvector`**；按 [docs/PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) 宪法目标，微核正将 `pgvector` 降级为可选索引插件依赖、回归标准 PG17 基线。禁止引入只在 Docker 内才能运行的硬编码假设，4 种生产交付形态（Docker Compose & 应用商店、Linux `systemd` + Pigsty、Kubernetes Helm、OEM Cloud-init）必须同源可运行。
2. **桌面端严禁内嵌数据库**：`desktop/` 是防 RCE 轻量 Electron 安全壳 + 可选本地算力节点，**严禁**向 `desktop/package.json` 引入 `pg-embed`、`embedded-postgres`、`postgresql`、`pgvector` 或内嵌 Docker 运行时（CI 硬门禁拦截）。
3. **双 UID 权限隔离不可破坏**：生产控制面必须以非 root `fdbased`（UID/GID `10001`）运行并独占 `<DATA_DIR>/.master.key`（`0600`）与数据库凭据；Agent 子进程必须降权至 `fdbase-agent`（UID/GID `10002`）。容器配置必须保留 `no-new-privileges:true` 与 `cap_drop: [ALL]`。
4. **双 DSN、单库分层与插件边界红线**：数据库层始终兼容 `FDBASE_DATABASE_URL`（Pooled / PgBouncer）与 `FDBASE_DATABASE_DIRECT_URL`（Direct / PG17 迁移与 HA `LISTEN/NOTIFY`）；禁止破坏 `server/internal/arch_boundary_test.go` 当前固化的 **8 条 Go AST 单向依赖红线**（Wave 1+ 将同步补齐 `ext` 反向依赖与 SQL 表归属门禁）。同时强制执行以下 **新宪法止血红线**（见 [docs/PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md)）：
   - **严禁继续向 `server/internal/core/` 塞入新的业务形态**（行业模板、垂直业务应用、具体 IM 通道驱动等必须按无特权插件开发）；
   - **严禁在非索引插件中新增对 `document_chunks` 的直接 SQL 读写**（知识资产一律采用原生存储 + 原生 Agent Tool + 领域事件发布）；
   - **严禁在开放协议 `server/pkg/extsdk/` 中绑定切片向量存储或业务级硬编码结构**。
5. **敏感凭据零入库 / 零烘焙**：严禁将 `.env`、`.master.key`、数据库真实密码、LLM API Key 提交到 Git，或写入 Dockerfile / OEM 黄金镜像。

---

## 2. 本机日常开发调试规范

1. **默认开发模式（基础设施容器化 + 业务原生跑）**：
   - 仅用 Docker 启动 PostgreSQL 17：`make env-up`（固定映射 `127.0.0.1:5435`，避免与本机 `5432` 冲突）。
   - Go 控制面在宿主机原生运行：`make dev-server`（自动加载根目录 `.env` 并将相对路径锚定到 `fdbase/` 根目录，**严禁**不加载 `.env` 直接裸跑导致静默降级 `local_store`）。
   - 前端在宿主机原生运行：`make dev-web`（访问 `http://localhost:5173`，Vite 自动代理 `/api`、`/openapi.json`、`/docs` 到 `127.0.0.1:8080`）。
2. **端口与目录纪律**：
   - 保持标准端口约定：控制面 `8080`、Vite 开发服 `5173`、开发期 PG `5435`、可选 Refinery 文档解析插件边车（Kreuzberg `8000` / Docling Serve `5001`）、Prometheus `9090`。
   - 新增运行时或持久化目录必须在 `server/internal/config/config.go` 的 `StandardDataDirs` 统一注册，并在 `Dockerfile` 与 `deploy/` 中同步权限，不得在仓库源码目录下生成未忽略的运行态文件。
3. **全容器回归边界**：日常开发不反复构建 Docker 镜像；仅在涉及 Dockerfile、双 UID 权限、Zero-FOUC 服务端静态托管、Refinery / Observability / HA 边车联调或发版验收时执行 `make docker-up` 验证。

---

## 3. 代码、前端与部署联动规范

1. **接口契约同步**：修改 `server/` 下的 HTTP 路由或 OpenAPI Schema 后，必须运行 `make openapi` 同步更新 `docs/openapi.json`。
2. **前端与人机交互宪法（v2.0）、Tone UI 与规模红线**：所有 `web/`、`desktop/`、`site/` 界面与 Go 错误出口改动必须严格遵循 [docs/FRONTEND_DESIGN_PRINCIPLES.md](docs/FRONTEND_DESIGN_PRINCIPLES.md)——落实 **L0/L1/L2 三层渐进式披露**（L0 严禁裸露技术黑话、`localhost`/端口/协议头/毫秒延迟/原始枚举与必填 `slug`；非开发者表单 L0 ≤ 4 项；专业参数 100% 完整保留在 L2 折叠区）、**全栈 Error-to-Human 边界**（禁止 `err.message`/原始报错直透 UI，Web 走 `lib/human-error.ts` 并完整解析 Huma 422 字段校验且保护 i18n 懒加载）、**硬件化单信号与减法克制**（默认即正常、禁止多段 `·` 串烧与重复圆点）、**Tone UI v1.3 对齐**（零硬编码 `#hex`、字号 ≥ 12px、零卡片嵌套/粉红柔底/粗左彩条、静息态零 `infinite` 动效、Tab 零偏移、Zero-FOUC 首帧同步，且通过 `tone.mjs audit`）；`web/` 严禁引入 `@radix-ui`（必须使用 `@base-ui/react`）、严禁 `transition-all`、生产主 JS 包 gzip ≤ 200 KB；`desktop/src/*.ts`（不含测试）严格 `< 3,000 LOC`（Wave 2 原生 ESM 拆分前必须先完成 `fdb-app://shell` 同源 `corsEnabled` 安全验证）；Wave 1 已落地 `web/src/__tests__/hci-guardrails.test.ts` 与 `desktop/src/__tests__/hci-guardrails.test.ts` 棘轮静态门禁（随既有 `pnpm test` 自动运行，零运行时开销）。
3. **部署配置四态联动**：凡新增必需环境变量、健康检查路径、数据子目录或运行时依赖，必须同步检查并更新以下全部真源（不遗漏任意一种交付形态）：
   - `.env.example` 与 `docker-compose.yml`
   - `Dockerfile` 与 `deploy/compose/docker-compose.prod.yml`（及 `.env.prod.example`）
   - `deploy/stores/1panel/` 与 `deploy/stores/casaos/`
   - `deploy/systemd/`（`fdbased.service`、`install.sh`、`pigsty-pg17.env.example`）
   - `deploy/helm/fdbase/`（`values.yaml` 与 `templates/`）
   - `deploy/oem/`（`cloud-init/user-data.yaml`、`first-boot.sh`）
4. **插件与开放标准合规**：新增或修改 `plugins/` 下的扩展清单必须通过 `fdbase-conformance manifest` 校验。

---

## 4. 提交与发版前必跑门禁

根据改动范围执行对应的本地验证，未通过前不得宣称完成或发起发版：

- **改动 Go / Web 代码**：`make check`（如改前端加跑 `pnpm --dir web test && pnpm --dir web build`）。
- **改动 `Dockerfile` / `docker-compose*` / `deploy/**`**：`make verify-deploy`。
- **改动 `plugins/**` 或开放契约**：`make conformance` 及 `(cd plugins && go vet ./... && go test -race -count=1 ./...)`。
- **改动 `desktop/**`**：`(cd desktop && pnpm run typecheck && pnpm test)`。
- **AI 开工与决策留痕**：开工运行 `make board` 拉取当前 Milestone / Issue / PR 态势；当前快速开发期允许本地门禁通过后直推 `main`（Commit 关联 `Refs #N`，稳健期再切 PR-only，见 `docs/DECISIONS.md` #9）；凡拍板重大架构或产品取舍，必追加记录至 `docs/DECISIONS.md`（必要时附 `docs/adr/ADR-XXXX-*.md`）。
- **正式发版**：必须严格遵循 [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) 第五节完成版本号多处同步、CI 全绿复核、多架构镜像与静态产物校验；桌面端发版仅允许通过 `desktop-release.yml` 手动触发，禁止改成 push/tag 自动发布。
