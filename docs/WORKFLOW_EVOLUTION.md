---
description: 多 Agent Worktree-First 开发流程、本地沙箱隔离命令与「快速开发期 vs 稳定化阶段」CI 演进开关手册；同时并行多个任务或计划升级 CI/CD 门禁前必读。
---

# 多 Agent Worktree-First 工作流与阶段分轨 CI 指南（`docs/WORKFLOW_EVOLUTION.md` · L2）

> **关联决策**：[DECISIONS.md #6 & #20](DECISIONS.md) · **仓根宪法**：[AGENTS.md](../AGENTS.md) · **审阅准则**：[REVIEW.md](../REVIEW.md)

## 1. 日常多 Agent 标准闭环（Fast-Dev 快速开发期）

核心原则：**主仓 `main` 永洁净，1 功能 = 1 Worktree，并行在沙箱编码自测，串行带锁合主干，合完即清理。**

1. **划界与建沙箱（仓内自包含，零外部依赖）**：
   - 仅 `<=2` 文件纯文档/配置微改可直接原地改 `main`；其余所有功能、Bug 修复、重构默认创建隔离 Worktree：
     ```bash
     make wt-add TASK=<task-slug>
     # 或直接运行: node tools/wt.mjs add <task-slug>
     ```
   - 涉及共享契约（`server/migrations/`、`Cargo.toml`、`docs/openapi.json`、全局重命名）先由单线落地 `main`，再放行多路叶子任务并行。
   - 创建后 `.githooks/post-checkout` 自动通过 `tools/seed-worktree.py`（APFS CoW）克隆重目录，`tools/wt.mjs add` 自动触发 `tools/sandbox-env.mjs init` 分配独立端口（`:8100–8199` / `:5200–5299`）与临时测试库（`fdbase_wt_<slug>_<hash>`）。
2. **沙箱开发与防呆护栏**：
   - 在 Worktree 内执行 `make dev-server` / `make dev-web` 自动读取独立端口与测试库，与主仓及其他 Worktree 完全隔离。
   - `.claude/settings.json` 实时挂载 `tools/hooks/bash-guard.mjs`（拦截 `--no-verify`、强推 `main`、裸 `pkill -f`/`killall`、长阻塞 `sleep`/`gh run watch`）与 `tools/hooks/edit-guard.mjs`（拦截手改 `docs/openapi.json` 与 lockfile）。
   - 重型测试通过 `make smart-fast` 内置 `tools/work-queue.mjs` 自动排队（默认 2 并发槽），避免多 Agent 并发编译撑爆本机内存。
3. **快检与串行合主干**：
   - 提交前可运行 `make change-plan` 核对 Diff 档位、`<= 1,500` 行预算与关联文档。
   - 子 Agent 严禁直接操作主仓 `main`；完成 commit 后统一由主控串行执行：
     ```bash
     make wt-land TASK=<task-slug>
     # 或直接运行: node tools/wt.mjs land <task-slug>
     ```
   - `tools/wt.mjs land` 在仓级原子互斥锁（`<git-common-dir>/wt-land.lock`）保护下依次执行：`校验干净 → fetch/ff 主线 → rebase main → 自动跑 make smart-fast → ff/squash 合入 main → push origin main → 验真已合入后自动停端口/删临时库/删 Worktree 与分支`。

## 2. 阶段分轨 CI/CD 开关矩阵

我们拒绝在快速开发期堆砌 30 分钟阻塞流水线，按项目成熟度分为两档：

| 机制 | 当前状态（Fast-Dev 快速开发期） | 稳定化 / GA 阶段再开启 |
| :--- | :--- | :--- |
| **主干快速安全网** | `ci.yml`（push 后异步跑，`make smart-fast` 本地先行，绝不卡人等 CI） | 保持不变 |
| **PR 零信任基础防线** | **已启用**：`pr-validation.yml`（~15s，Conventional 标题 + 防密钥 + 外部 PR 禁改构建/CI/钩子/Agent 指令）+ `security.yml`（~45s，`gitleaks` + `actionlint`） | 叠加 `zizmor` + `osv-scanner` 增量依赖漏洞扫描 |
| **发布失败自动告警** | **已启用**：`release-followup.yml`（日常 0 耗时，仅 `Release` 失败自动提 Issue） | 扩展多平台签名公证状态汇总 |
| **依赖更新** | **已启用**：`dependabot.yml`（每周检查 Actions / Cargo / Web） | 保持不变 |
| **Bug 反证门禁 (`Prove`)** | 本地按需跑 `tools/pr-prove.mjs` | 开启 `prove.yml` 在 `fix:` PR 上强制自动反证 |
| **慢速全端 E2E 外环** | 暂不阻塞主干，按需本地或夜间跑 | 引入 `final-run.yml`（`ready-to-merge` 标签在最终 head 跑一次跨平台 E2E） |
| **云端 AI 审校与社区分诊** | 默认自检 + 盲审按需 | 仅在 PR 打开时跑一次轻量 AI Review；社区量大后再启 `issue-triage.yml` 与 `.github/triagers.json` |
| **Rust 豁免全面升级 `#[expect]`** | 当前 `repo-lint.mjs` 守 `allow-needs-reason` 底线（存量 81 处不折腾） | 稳定化期批量迁移为 `#[expect(..., reason = "...")]` 并开启 `allow_attributes = "deny"` |
