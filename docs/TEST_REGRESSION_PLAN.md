---
description: Read before executing QA, adding a regression test, or running any even-numbered [VERIFY] task (T02..T56) to enforce strict Build/Verify alternation and cumulative locks.
---

# FDBase `[DEV] ⇄ [VERIFY]` 独立编号交替回归测试手册（`T01`–`T56`）

> **铁律（写与测彻底分离，独立校验一等编号）**：全生态重构拆为 28 对奇偶咬合任务——每一个奇数号开发任务 `T(2k-1) [DEV]` 合并回 `main` 后，**必须执行紧随其后的偶数号独立校验任务 `T(2k) [VERIFY]`**。校验任务由全新干净的 `Neon` Agent 接手合并后的 `main`，独立攻击负向边界、对挖出的 Bug 执行**反向验证（去修复必红、加修复必绿）**并固化防再犯 lint；**`T(2k)` 未清零前严禁启动 `T(2k+1)`**。

---

## 1. 奇偶微轮标准闭环（每对 25–40 分钟高质收敛）

### A. 奇数号开发任务 `T(2k-1) [DEV]`（单一关注点 · 2–4 路 `Neon`）
- 开工前主控在 `main` 预埋骨架/唯一迁移号/`Cargo.lock`；各节点在互不重叠 `owned_paths` 内聚焦单一职责（目标 `300–800` 行，硬顶 `<= 1500` 行），绝不碰 `router.rs` 与 `docs/openapi.json`。
- 完成后 `gswarm merge --cleanup` 合码，主控单线缝合 `router.rs` 并执行 `make openapi && make fast`。

### B. 偶数号独立校验任务 `T(2k) [VERIFY]`（2–4 路干净 `Neon` 独立轰炸）
1. **真实 PG17 集成与安全负向（`REQUIRE_PG_TESTS=1`）**：攻击 RBAC `403`、跨 Space/Org `403/404`、SSRF 逐跳重定向、吊销 `401`、并发抢锁竞争，并重跑历史累积回归锁（缺 `DATABASE_URL` 必 Panic 拒跑）。
2. **真机浏览器 E2E 与 `text-fit`（`T12` 起凡涉 UI 必跑）**：Playwright 连真实单二进制 `fdbased`（0 Console Error / 0 HTTP 5xx）+ `tools/text-fit.mjs` 明暗双主题与大字号 0 溢出。
3. **阶段专项真连实测**：APFS CoW 热编（`T02`）、Mock LLM 10/10 状态评测（`T12`）、`fdbase-plugin-sdk` 真进程 Wire v2（`T18`）、`check-connectors.mjs` MCP 熔断（`T20`）、6 类篡改攻击与升级回滚（`T22`）、空库灾难恢复与 15 分钟 SSE 长稳压测（`T28`）、无 `pgvector` 降级与 15 条 RAG 黄金评测（`T36`）、`conformance` 6 项与 7 大纯 Rust 插件真连（`T42`/`T44`/`T46`）、4 套商业包安全红队（`T48`）、三端真连与 R2 `install.sh` 验签回滚（`T50`/`T52`/`T54`）。
4. **缺陷反向验证与收口**：凡修 Bug 必验证还原源码后测试标红、恢复修复后转绿；同步更新 [STATUS.md](STATUS.md)（历史归档台账位于 `docs/archive/PROJECT_TODO.md`），微任务直推 `main`，阶段收官任务顺手打轻量 Git Tag。

---

## 2. 阶段累积永久回归锁台账（只增不减）

| 阶段收官校验任务 & Tag | 阶段内独立校验任务链 | 固化进永久锁的核心不变量 | 必重跑旧锁 |
| :--- | :--- | :--- | :--- |
| **`T04` · `v0.1.1`** | `T02`, `T04` | 1s CoW 热编、队列死锁自愈、ESLint 5 棘轮、`REQUIRE_PG_TESTS=1`、`e2e_v0_1`（RBAC 403 / 跨 Space·Org / JWT 401 / CORS·CSP / 302 SSRF） | — |
| **`T12` · `v0.2.0`** | `T06`, `T08`, `T10`, `T12` | 裸核启动、插件开关无损、`ToolScopeCeiling`、单调 `rev`/`?since`/`sse-shape.json`、XML `Nonce` 防注入、`memory` 零明文落盘、`e2e_v0_2`、Playwright + `text-fit` + Mock 10/10 | `v0.1` |
| **`T22` · `v0.3.0`** | `T14`, `T16`, `T18`, `T20`, `T22` | `jobs` `SKIP LOCKED` 崩溃接管、OIDC SSRF & 吊销 `401`、`fdbase-plugin-sdk` 真连 Wire v2 & LIFO 清理、MCP 3 次熔断、`.sig`/`seq`/`expires_at`/`.fdbpkg` 6 类篡改 fail-closed、`v0.2→v0.3` 回滚、`e2e_v0_3` | `v0.1`–`v0.2` |
| **`T28` · `v0.4.0`** | `T24`, `T26`, `T28` | ESLint 白名单归零、中文 IME 组合防误发、`sql_ownership_lint` & `migrate_lint`、空库 `backup/restore` 灾难恢复、**15 分钟 SSE 长稳（RSS `<20%`、FD 零泄漏）** | `v0.1`–`v0.3` |
| **`T38` · `v0.6.0`** | `T30`, `T32`, `T34`, `T36`, `T38` | `core.{calendar,meetings,projects,collab,refinery,rag,gitkb}` 闭环与开关无损、无 `pgvector` 自动降级、跨空间向量零泄露、15 条 RAG 评测、危险 Git 协议阻断、`e2e_v0_5` | `v0.1`–`v0.3` |
| **`T48` · `v0.8.0`** | `T40`, `T42`, `T44`, `T46`, `T48` | Workflow 崩溃/HITL 续跑、Ontology OSP/PSP 行列脱敏、`conformance` 6/6、`overlay` 保 L5、`antiloop`、**7 纯 Rust 插件真连 + `.fdbpkg` TUF-Lite 验签**、4 套精装包 `*-security-eval.yaml`、`e2e_v0_7` | `v0.1`–`v0.5` |
| **`T54` · `v0.9.0`** | `T50`, `T52`, `T54` | `min_client_version` 握手、Desktop/iOS/Android 三端真连、8 态 `sync-deploy-manifests --check`、`deploy/install.sh`、`releases-worker` 验签回滚、`org_hygiene`、`e2e_v0_9` | `v0.1`–`v0.7` |
| **`T56` · `v1.0.0`** | `T56` | 全 9 仓联合终审（含二进制 `<=25MB` & 空载 RSS `<=25MB`）→ 人工拍板 → 老 Go 仓私有归档 + 纯 Rust 主仓干净切换 | `v0.1`–`v0.9` 全量 |

---

## 3. 证据纪律与 `v1.0.0+` 后置重门禁

- **证据纪律**：每个 `T(2k) [VERIFY]` 必须贴出真实命令输出摘要；严禁将验收截图提交入 Git 仓库（由 `repo-lint.mjs` 硬拦截）。
- **`v1.0.0+` 封板后按需开启**：`prove.yml`、`final-run.yml` 推送锁、`ci-burn-in.mjs`、`flaky-report.mjs`、差量 `security.yml`（`osv-scanner` `effectiveUntil` / `semgrep` / `zizmor`）、Playwright 像素对比 HTML、`claude-review.yml`。
