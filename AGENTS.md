# FDBase 项目工程与基础设施规则

> 本文件是 `fdbase` 仓库内面向所有团队成员与 AI 编程助手的**强制性基础设施、架构边界、开发调试与发版红线**（修改本文件前须先在 [docs/DECISIONS.md](docs/DECISIONS.md) 追加决定）。
> **按需查阅（开工不盲扫，全仓文档总索引见 [docs/README.md](docs/README.md)）**：
> - **全局三层架构总纲（锁死稳固 / 锁死协议 / 自由积木 & TDD 封版）** → [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
> - **已拍板决策总账与深度 ADR** → [docs/DECISIONS.md](docs/DECISIONS.md) · [docs/adr/](docs/adr/README.md)
> - **插件协议与知识库减法专章** → [docs/PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) · [plugins/README.md](plugins/README.md)
> - **前端与人机交互宪法（v2.0）** → [docs/FRONTEND_DESIGN_PRINCIPLES.md](docs/FRONTEND_DESIGN_PRINCIPLES.md)
> - **签名更新架构与开发发版手册** → [docs/UPDATE_AND_RELEASE_ARCHITECTURE.md](docs/UPDATE_AND_RELEASE_ARCHITECTURE.md) · [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md)
> - **多 AI / Issue 协作规范与接口契约** → [docs/COLLABORATION.md](docs/COLLABORATION.md) · [docs/openapi.json](docs/openapi.json)

---

## 1. 基础设施不可变红线（Hard Invariants）

1. **彻底解耦 Docker 与标准 PG17 基线**：核心服务锁定为静态 Go 二进制（`CGO_ENABLED=0`）+ 前端静态产物 + **标准 PostgreSQL 17**（`pgvector` 已降级为可选索引积木依赖）+ 中立 `BlobStore`（标准 S3 / `local`，默认编排配 RustFS）。禁止引入仅限 Docker 的硬编码假设，4 种生产交付形态（Docker Compose & 应用商店、Linux `systemd` + Pigsty、Kubernetes Helm、OEM Cloud-init）必须同源可运行。
2. **桌面端严禁内嵌数据库**：`desktop/` 是防 RCE 轻量 Electron 安全壳 + 可选本地算力节点，**严禁**向 `desktop/package.json` 引入 `pg-embed`、`embedded-postgres`、`postgresql`、`pgvector` 或内嵌 Docker 运行时（CI 硬门禁拦截）。
3. **双 UID 权限隔离不可破坏**：生产控制面必须以非 root `fdbased`（UID/GID `10001`）运行并独占 `<DATA_DIR>/.master.key`（`0600`）与数据库凭据；Agent 子进程必须降权至 `fdbase-agent`（UID/GID `10002`），容器保留 `no-new-privileges:true` 与 `cap_drop: [ALL]`。
4. **双 DSN 与三层自由度边界红线（见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）**：数据库层始终兼容 `FDBASE_DATABASE_URL`（Pooled）与 `FDBASE_DATABASE_DIRECT_URL`（Direct 迁移与 HA `LISTEN/NOTIFY`）；严禁破坏 `server/internal/arch_boundary_test.go`（9 条 Go AST 边界）与 `server/internal/sql_ownership_lint_test.go`（SQL 表归属门禁）：
   - **第一层锁死稳固层零膨胀**：`server/internal/core/` 永久锁定为 5 原语（`approvals`/`auth`/`brand`/`gateway`/`ops`），严禁回流业务模块或反向引用上层积木；
   - **知识库减法铁律**：严禁在 `ext-rag-pgvector` 之外新增对 `document_chunks` 的直接 SQL，严禁在 `server/pkg/extsdk/` 绑定切片向量或业务硬编码；
   - **第三层积木零粘连**：积木间严禁直接 Go `import` 与跨表 SQL，跨积木协作仅走 `fdb://` URI、`CloudEvents` 或受控 `Tool/Token`。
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
2. **前端与 HCI 宪法（v2.0）、Tone UI 与包体红线**：所有 `web/`、`desktop/`、`site/` 与 Go 错误出口改动必须遵守 [docs/FRONTEND_DESIGN_PRINCIPLES.md](docs/FRONTEND_DESIGN_PRINCIPLES.md)——落实 **L0/L1/L2 渐进式披露**（L0 零技术黑话、非开发者表单 ≤ 4 项，专业参数 100% 保留于 L2 折叠区）、**全栈人话错误边界**（`lib/human-error.ts`，禁原始 `err.message` 直透 UI）、**Tone UI v1.3 规范**（`tone.mjs audit` Clean、零硬编码 `#hex`、零 `@radix-ui` 统一用 `@base-ui/react`、零 `transition-all`、Zero-FOUC 首帧同步）；`web/` 生产主 JS 包 gzip ≤ 200 KB，`desktop/src/*.ts`（不含测试）严格 `< 3,000 LOC`，并保持 `hci-guardrails.test.ts` 棘轮全绿。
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

- **改动文档 / `DECISIONS.md` / `ADR` / `CODEOWNERS`**：`make check-docs`。
- **改动 Go / Web 代码**：`make check`（含 `check-docs`；如改前端加跑 `pnpm --dir web test && pnpm --dir web build`）。
- **改动 `Dockerfile` / `docker-compose*` / `deploy/**`**：`make verify-deploy`。
- **改动 `plugins/**` 或开放契约**：`make conformance` 及 `(cd plugins && go vet ./... && go test -race -count=1 ./...)`。
- **改动 `desktop/**`**：`(cd desktop && pnpm run typecheck && pnpm test)`。
- **AI 泳道工作流与决策留痕（详见 [docs/COLLABORATION.md](docs/COLLABORATION.md)）**：开工跑 `make board` 查 6 列泳道；领卡必跑 `bash scripts/board.sh claim <id> --agent <name>` 防撞车（大卡用 `subissue` 拆子卡并行）；完工跑 `board.sh review <id>` 换**独立上下文 AI** 挑刺（写代码的 AI 不审自己；超 2 轮分歧或碰 L1 安全红线必 `board.sh escalate <id>` 交人类拍板）；证据齐备跑 `board.sh done <id> --close`。重大取舍必追加 `docs/DECISIONS.md`（按需附 `docs/adr/`）；当前快速期门禁全绿可直推 `main`（`Refs #N`，服务端已锁禁 `--force` 与明文密钥推送）。
- **正式发版**：必须严格遵循 [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) 第五节完成版本号多处同步、CI 全绿复核、多架构镜像与静态产物校验；桌面端发版仅允许通过 `desktop-release.yml` 手动触发，禁止改成 push/tag 自动发布。
