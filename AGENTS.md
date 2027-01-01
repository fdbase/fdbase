---
description: 每次会话最先阅读的仓根宪法，包含 Monorepo 路由、核心架构模型、工程红线与质量门禁。
---

# FDBase — 6 合 1 Monorepo 工程宪法（L0）

> **变更铁律**：修改本文件核心红线前，须先在 [docs/DECISIONS.md](docs/DECISIONS.md) 追加一条决策记录。
> **架构总纲**：[ROADMAP.md](ROADMAP.md) · **文档总览**：[docs/README.md](docs/README.md) · **当前快照**：[docs/STATUS.md](docs/STATUS.md)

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
| 文档体系与运行态快照 | [docs/README.md](docs/README.md)、[docs/STATUS.md](docs/STATUS.md) |
| 决策流水与重大架构 ADR | [docs/DECISIONS.md](docs/DECISIONS.md)、[docs/adr/0001](docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[docs/adr/0002](docs/adr/0002-unified-workspace-and-plugin-constitution.md)、[docs/adr/0003](docs/adr/0003-nsh-native-desktop-architecture.md)、[docs/adr/0004](docs/adr/0004-composable-widget-canvas-and-home.md)、[docs/adr/0005](docs/adr/0005-unified-knowledge-workspace-and-resource-plugins.md)、[docs/adr/0006](docs/adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md)、[docs/adr/0007](docs/adr/0007-builtin-zeroclaw-default-agent.md) |
| 长期路线图、代码评审与契约 | [ROADMAP.md](ROADMAP.md)、[REVIEW.md](REVIEW.md)、`docs/openapi.json` |
| 门禁、沙箱与多 Agent 流程 | [docs/WORKFLOW_EVOLUTION.md](docs/WORKFLOW_EVOLUTION.md)、`tools/wt.mjs`、`tools/sandbox-env.mjs`、`tools/change-plan.mjs`、`tools/repo-lint.mjs`、`tools/smart-test.mjs`、`tools/work-queue.mjs` |

## 核心工程红线

1. **统一插件宪法与多端边界**：保持 L1 微核薄且不可变（`server/` + PostgreSQL 17 单引擎，零 SQLite 双引擎、零前端 Wasm）；Core Plugins 按空间可开关且禁止跨模块互引（`no-cross-mod-dep`）；按 `ADR-0002` 遵循 5 能力槽 × 5 载体、G0–G3 自由度与严禁第三方 JS 直注宿主 React DOM 的边界，官方主仓仅维护零第三方绑定通用硬核引擎（飞书/企微/邮件等走 MCP/`SKILL.md` 或外部插件）。**桌面端（`apps/NSH/`）**为基于 Longbridge NSH 与进程内零 IPC `fdbase-nshm` 的全功能原生旗舰与本机算力中枢；**移动端（`apps/ios/`、`apps/android/`）**为原生随身指挥台与采集端（无本地 Harness）；**网页端（`apps/web/`）**为每实例自带的 React 19 免安装远程入口。
2. **Lint before prose**：同一错误犯两次，立即固化为 `tools/repo-lint.mjs`（或 Clippy / Stylelint / TypeScript）确定性规则，并在报错里给出明确修法。
3. **无历史包袱与整洁交付**：立即清理死代码、废弃垫片与无用抽象；生产源码禁止裸 `TODO`/`FIXME`（`no-todo-marker`）；有效代码改动控制在 `<= 1,500` 行，多阶段任务拆分为可独立合并的小切片（`--diff-base`）。
4. **证据闭环与反向验证**：没有真实命令输出或截图证据不得宣称「已测通过」；凡修 Bug 必须反向验证（去修复必红、加修复必绿）并沉淀行为命名回归测试。
5. **严格安全与职责隔离**：Rust 生产代码禁用 `unwrap`/`expect`（统一 `thiserror` `AppError`，豁免须附原因注释）；严格 TypeScript；一文件一职责；视图层零直接 I/O 与重业务逻辑；优先用枚举替代零散布尔与魔法字符串。
6. **Worktree-First 隔离、快速增量门禁与阶段分轨 CI**：实质功能与修 Bug 默认在仓内独立 Worktree 开发（`make wt-add TASK=<slug>` 创建 `.worktrees/<slug>`，`make dev-server`/`make dev-web` 经 `tools/sandbox-env.mjs` 自动隔离端口与 PG 测试库，`.claude/settings.json` 实时启用防呆护栏，严禁 `pkill -f` 误杀邻座进程），子 Agent 不直接碰主仓 `main`，合回主线统一走带锁串行出口（`make wt-land TASK=<slug>`：rebase → `make smart-fast` → ff/squash 合入 → push → 自动清理）。快速开发期日常迭代仅跑 `make smart-fast`（内含 `tools/work-queue.mjs` 重任务排队），合并前按需跑 `make fast`，首次克隆执行一次 `make hooks` 启用 `.githooks/`。

## 常用质量门禁

```bash
make wt-add TASK=<slug>  # 在 .worktrees/<slug> 创建隔离 Worktree 与沙箱端口/测试库
make wt-land TASK=<slug> # 带锁串行 rebase -> smart-fast -> 合入 main -> push -> 清理
make wt-list             # 列出当前活跃 Worktree 及脏状态
make change-plan         # 极速评估当前 Diff 档位、1,500 行预算与最小必跑校验
make sandbox-env         # 查看或初始化当前 Worktree 隔离端口与临时 PG17 测试库
make smart-fast          # 按 Diff 作用域执行增量门禁（覆盖 server、plugins、apps/*、site、tools）
make fast                # 全量 repo-lint + server fmt/clippy/test + apps/web typecheck/lint/build
make test-plugins        # 运行 plugins/ 工作区 fmt、clippy 与单元测试
make test-desktop        # 运行 apps/NSH/ 原生桌面端快速验证套件
make test-ios            # 运行 apps/ios/ 快速验证套件
make test-android        # 运行 apps/android/ 快速验证套件
make test-site           # 运行 site/ 快速验证套件
make hooks               # 首次克隆启用 .githooks/（pre-commit + commit-msg）
```
