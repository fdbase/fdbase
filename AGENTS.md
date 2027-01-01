---
description: 每次会话最先阅读的仓根宪法，包含 Monorepo 路由、核心架构模型、工程红线与质量门禁。
---

# FDBase — 6 合 1 Monorepo 工程宪法（L0）

> **变更铁律**：修改本文件核心红线前，须先在 [docs/DECISIONS.md](docs/DECISIONS.md) 追加决策记录。
> **总纲**：[ROADMAP.md](ROADMAP.md) · **文档总览**：[docs/README.md](docs/README.md) · **当前快照**：[docs/STATUS.md](docs/STATUS.md) · **审阅准则**：[REVIEW.md](REVIEW.md)

## Monorepo 目录路由

| 改动范围 | 动工前必读 |
| :--- | :--- |
| `server/`（`Cargo.toml`、`crates/**`、`bins/**`、`migrations/**`） | `server/crates/AGENTS.md` |
| `plugins/`（`Cargo.toml`、`crates/**`、`plugins/**`、`registry/**`） | `plugins/AGENTS.md` |
| `apps/web/**` | `apps/web/AGENTS.md` + `docs/design/`（`visual-language.md`、`notification-dots.md`、`desktop-styles.md`） |
| `apps/NSH/**` | `apps/NSH/AGENTS.md` + `apps/NSH/CODEBASE_MAP.md` |
| `apps/ios/**` | `apps/ios/AGENTS.md` + `apps/ios/CODEBASE_MAP.md` |
| `apps/android/**` | `apps/android/AGENTS.md` + `apps/android/CODEBASE_MAP.md` |
| `site/**` | `site/AGENTS.md` + `site/CODEBASE_MAP.md` |
| 架构决策与接口契约 | [docs/DECISIONS.md](docs/DECISIONS.md)、[docs/adr/](docs/adr/)、`docs/openapi.json` |
| 多 Agent Worktree 与阶段分轨 CI | [docs/WORKFLOW_EVOLUTION.md](docs/WORKFLOW_EVOLUTION.md) |

## 核心架构与工程红线

1. **微核与单引擎边界**：L1 微核（`server/`）保持薄且不可变；PostgreSQL 17 为唯一数据引擎（零 SQLite、零前端 Wasm）。
2. **插件宪法与多端定位**：Core Plugins 按空间可开关且严禁跨模块互引；遵循 `ADR-0002`（5 能力槽 × 5 载体、G0–G3 自由度、禁第三方 JS 直注宿主 React DOM）；官方主仓只维护零第三方绑定的通用核心引擎（飞书/企微/邮件等走 MCP/`SKILL.md` 或外部插件）。端定位：`apps/NSH/` 为原生桌面旗舰与本机算力中枢，`apps/ios/` 与 `apps/android/` 为随身指挥台（无本地 Harness），`apps/web/` 为 React 19 远程免安装入口。
3. **代码质量与职责隔离**：Rust 生产代码禁 `unwrap`/`expect`（统一 `thiserror` `AppError`）；严格 TypeScript；一文件一职责，视图层零直接 I/O 与重业务逻辑；优先用枚举替代零散布尔与魔法字符串；及时清理死代码与废弃垫片。
4. **Lint before prose（机械门禁优先）**：同一错误犯两次即固化为确定性规则并给出修法。静态约束与防呆拦截由 `tools/repo-lint.mjs`（禁 SQLite、跨模块依赖、裸 `TODO`/`FIXME`、`#[allow]` 无理由、UI Token 违规）和 `.agents/hooks.json`（禁 `--no-verify`、强推 `main`、裸 `pkill -f`、手改 `openapi.json`/lockfile）自动执行。
5. **小切片与证据闭环**：单次有效代码改动 `<= 1,500` 行，大需求拆分独立小切片；无真实命令输出或截图不得宣称「已验证」；修 Bug 必须反向验证（去修复必红、加修复必绿）并补行为命名回归测试。
6. **Worktree-First 与快速增量门禁**：除 `<=2` 文件文档/配置微改外，功能与修 Bug 默认在隔离 Worktree 开发（`make wt-add` 自动分配隔离端口/测试库），子 Agent 不碰主仓 `main`，合回统一走带锁串行出口 `make wt-land`；日常仅跑 `make smart-fast`（内含 `tools/work-queue.mjs` 限流排队），完整流程与 CI 开关见 [docs/WORKFLOW_EVOLUTION.md](docs/WORKFLOW_EVOLUTION.md)。

## 常用命令速查

```bash
make wt-add TASK=<slug>  # 创建隔离 Worktree（.worktrees/<slug>）与独立端口/PG 测试库
make wt-land TASK=<slug> # 带锁串行 rebase -> smart-fast -> 合入 main -> push -> 自动清理
make wt-list             # 列出当前活跃 Worktree 及脏状态
make change-plan         # 评估当前 Diff 档位、1,500 行预算与最小必跑校验
make sandbox-env         # 查看/初始化当前 Worktree 隔离端口与临时 PG17 测试库
make smart-fast          # Diff 作用域增量门禁（覆盖 server、plugins、apps/*、site、tools）
make fast                # 全量 repo-lint + server fmt/clippy/test + web typecheck/lint/build
make test-plugins        # plugins/ 工作区 fmt、clippy 与单测
make test-desktop        # apps/NSH/ 原生桌面端快速验证
make test-ios            # apps/ios/ 快速验证
make test-android        # apps/android/ 快速验证
make test-site           # site/ 快速验证
make hooks               # 首次克隆启用 .githooks/（pre-commit + commit-msg）
```
