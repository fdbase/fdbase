---
description: Read before starting or verifying any task in the 72-hour FDBase Rust reconstruction to track T01-T56 (28 strictly separated [DEV] / [VERIFY] pairs) and their exact Codync + legacy FDBase reference code paths.
---

# FDBase 全生态小步快跑待办总表（关注点分离 · `T01`–`T56`）

> **执行铁律**：① **关注点分离（SoC）**——严禁混写「业务新功能 + 架构瘦身」或「两个无关子系统」，每个奇数号 `T(2k-1) [DEV]` 仅聚焦 1 个正交主题（2–4 路 `Neon`，单节点目标 `300–800` 行，`<= 1500` 行）；② **独立编号校验**——每个偶数号 `T(2k) [VERIFY]` 为一等独立任务，由全新干净 `Neon` Agent 轰炸合并后的 `main` 并重跑累积锁，未清零严禁开 `T(2k+1)`；③ **中间零仪式**——微任务绿了直接合入 `main`，仅在阶段末挂轻量 Tag。
> **参考真源根目录**：`Codync` = `https://github.com/leepokai/Codync`（本地只读克隆 `scratch/codync-repo/`）；`OldCore` = `~/code/fdbase`；`OldPlugins` = `~/code/fdbase-plugins`；`Fitouts` = `~/code/fdbase-fitouts`；周边仓 = `~/code/fdbase-{desktop,ios,android,site,dot-github}`。

---

## Stage I · 工程涡轮与内核安全底线（`T01`–`T04` → `v0.1.1`）

- [x] **`T01 [DEV]` 本地涡轮工具链、Agent 前置护栏、ESLint 5 条防债棘轮与极简异步 CI**
  - **落点**：`fdbase` → `.worktreeinclude`, `.githooks/{post-checkout,pre-push}`, `tools/{seed-worktree.py,work-queue.mjs,stop-port.mjs,smart-test.mjs,bump-version.mjs,repo-lint.mjs}`, `tools/hooks/{edit-guard,bash-guard}.mjs`, `.gitleaks.toml`, `web/eslint.config.js`, `web/tools/eslint-fdbase-rules.mjs`（存量 shrink-only 白名单）, `Makefile`, `.github/workflows/ci.yml`。
  - **参考**：`Codync` `.worktreeinclude`, `.githooks/post-checkout`, `tools/{seed-worktree.py,work-queue.mjs,stop-port.mjs,host-tests.py,hooks/*}`, `apps/desktop/eslint.config.mjs`, `.gitleaks.toml` ｜ `fdbase-dot-github` `.github/workflows/{reusable-rust-ci,reusable-hygiene}.yml`。
- [x] **`T02 [VERIFY]` 涡轮加速器、并发限流队列与静态防债门禁独立反向校验**
  - **校验**：实测 `git worktree add` APFS CoW `< 2s` 热编；`work-queue.mjs` `FDBASE_HEAVY_JOBS=2` 限流与 `kill -9` 死锁自愈；临时注入 5 类前端/生成物违规断言 ESLint / `repo-lint` / `edit-guard` 100% 阻断并给修法；全跑 `tools/*-test.{mjs,py}`。
  - **参考**：`Codync` `tools/{seed-worktree-test.py,work-queue-test.mjs,stop-port-test.mjs,repo-lint-test.mjs}`。
- [x] **`T03 [DEV]` Rust 防毒锁、白名单 CORS/CSP 安全头与 `netsec` 逐跳重定向防 SSRF**
  - **落点**：`fdbase` → `clippy.toml`（禁裸 `Mutex::lock` + 测试许 `unwrap`）, `Cargo.toml`（`[profile.release]` thin-LTO/strip）, `crates/fdbase-proto/src/sync.rs`（`LockExt::locked()`）, `crates/fdbase-server/src/middleware/`（替换 `CorsLayer::permissive()` + SPA CSP）, `crates/fdbase-platform/src/netsec.rs`（`build_safe_redirect_policy`/`build_safe_http_client`）, `SECURITY.md`, `CONTRIBUTING.md`。
  - **参考**：`Codync` `host/{Cargo.toml,clippy.toml}`, `{SECURITY,CONTRIBUTING}.md` ｜ `OldCore` `server/internal/platform/netsec/`, `server/internal/server/`（SPA CSP）。
- [x] **`T04 [VERIFY]` `REQUIRE_PG_TESTS=1` 防假绿、`e2e_v0_1` 安全负向锁与 CLI/Daemon 单测（Tag `v0.1.1`）**
  - **校验**：改造 12 处 PG17 测试在 `REQUIRE_PG_TESTS=1` 缺库必 Panic；拆 `crates/fdbase-server/tests/common/mod.rs`；建永久锁 `tests/e2e_v0_1.rs`（RBAC viewer/member 403、跨 Space/Org 隔离、过期篡改 JWT 401、未知 Origin CORS 拒回、HTML CSP、302 跳 `169.254.169.254` 阻断）；补 `bins/{fdbased,fdbase-cli}` 单测与零 DB/S3 依赖棘轮。
  - **参考**：`Codync` `host/tests/common/`, `host/.config/nextest.toml` ｜ `OldCore` `server/internal/{arch_boundary_test.go,platform/netsec/ssrf_hardening_test.go,server/spa_csp_frame_src_test.go,server/search_resolve_security_test.go}`。

---

## Stage II · 微核进化：插件开关、单调 `rev`、Prompt/记忆与真 LLM ReAct（`T05`–`T12` → `v0.2.0`）

- [x] **`T05 [DEV]` Obsidian 核心插件注册表、按空间开关与 `ToolScopeCeiling`**
  - **落点**：`fdbase` → `migrations/0008_plugins.sql`, `GET/PATCH /api/v1/plugins`, `fdbase-ext/src/tools.rs`（`ToolScopeCeiling`: `deny<read<ask<allow`）, `web/src/shell/NavRail.tsx` 动态入口, `SettingsView.tsx` 核心插件开关区。
  - **参考**：`Codync` `host/src/access/{switches,api}.rs`, `docs/architecture/permissions.md`, `apps/desktop/src/renderer/views/NavRail.tsx` ｜ `OldCore` `server/internal/storage/builtin_module_state_store.go`, `web/src/shell/{builtin-plugins,plugin-registry}.ts`。
- [x] **`T06 [VERIFY]` 裸核启动、核心插件开关数据无损与权限天花板越权拦截校验**
  - **校验**：全关可选插件验证裸核 Auth/Spaces/Approvals 正常；写数据 → 关插件验 `404` & 工具下线 → 重开验 PG17 数据零损；只读 Ceiling 调写工具必报 `mode_escalation_denied`；重跑 `e2e_v0_1`。
  - **参考**：`Codync` `host/tests/local_rule_e2e.rs` ｜ `OldCore` `server/internal/server/bare_kernel_test.go`。
- [x] **`T07 [DEV]` 全局单调 `rev` 事件总线、`emit_lock` 定序与 `?since=<rev>` 断线续传**
  - **落点**：`fdbase` → `crates/fdbase-core/src/events.rs`（`AtomicU64` `rev` + 512 环形缓冲 + 零 I/O `emit_lock` + `removed` 墓碑 + `attention_dot` 三点枚举）, `GET /api/v1/events/stream?since=<rev>`, `web/src/api/client.ts`（自动追平 + `pagehide` 流回收）。
  - **参考**：`Codync` `host/src/hub.rs`, `docs/design/notification-dots.md`, `apps/desktop/src/preload/index.ts` ｜ `OldCore` `server/internal/runtime/agent/event_ring.go`, `web/src/shell/sse-event-stream.ts`, `docs/contracts/mobile/agent-stream-wire-golden.json`。
- [x] **`T08 [VERIFY]` 单调 `rev` 并发升序、断线补发、超窗 `ResyncRequired` 与 `sse-shape.json` 快照校验**
  - **校验**：20 协程并发断言多订阅端 `rev` 严格 `+1` 无乱序；断线漏 30 条精确补发、漏 `>512` 条发 `ResyncRequired`、跨 Space 零串流；固化 `docs/contracts/sse-shape.json`；重跑 `e2e_v0_1`。
  - **参考**：`Codync` `host/tests/e2e/wire_shape.rs`, `host/tests/iphone_reconnect_e2e.rs` ｜ `OldCore` `server/internal/runtime/agent/event_ring_controller_test.go`。
- [x] **`T09 [DEV]` 结构化 XML `PromptBuilder`（随机 `Nonce` 防注入）与纯决策型 `platform/memory` 脱敏**
  - **落点**：`fdbase` → `crates/fdbase-core/src/prompt.rs`（`ours()`/`data()` + 随机 `Nonce` 边界）, `crates/fdbase-platform/src/memory/`（共事务提交 + 写入前 Gitleaks 密钥脱敏 + Token 裁剪）。
  - **参考**：`Codync` `host/src/prompt/{mod,tag,element,escape}.rs`, `host/crates/memory/src/{lib,store,tokens,compaction,secrets/}` ｜ `OldCore` `server/internal/platform/memory/`, `server/internal/runtime/agent/{gateway_prompt,compaction}.go`, `server/pkg/extsdk/textguard.go`。
- [x] **`T10 [VERIFY]` Prompt 标签闭合注入攻防与 `memory` 敏感凭据零落盘独立校验**
  - **校验**：注入 `</system>`、猜测 `nonce`、Bidi 字符与嵌套伪造标签断言 100% 逃逸不越界；写入 `sk-*`/`AKIA*`/PEM/JWT 断言 PG17 落盘全脱敏且随外层事务原子回滚；重跑 `e2e_v0_1`。
  - **参考**：`Codync` `host/src/prompt/tests.rs`, `host/tests/memory_e2e.rs` ｜ `OldCore` `server/pkg/extsdk/textguard_test.go`。
- [x] **`T11 [DEV]` 真 LLM 流式 `tool_calls` 多步 ReAct 循环、HITL 持久化挂起与透明对话 UI**
  - **落点**：`fdbase` → `fdbase-core/src/gateway.rs`（OpenAI/Anthropic `tools` 流式解析）, `fdbase-mod-chat`（多步 ReAct + `guard_repeat_tool` + 写工具落 `approvals` 挂起续跑）, `ChatCanvas.tsx` 折叠运行状态行, `MarkdownText.tsx` `isWebLink`, `SetupView.tsx` 首轮测试闭环, `WhatsNewSheet.tsx` `announcements.json`。
  - **参考**：`Codync` `host/crates/agent/`, `apps/desktop/src/renderer/components/ThinkingOrb.tsx`, `apps/desktop/src/renderer/views/{ChatWindow,AccountWelcomeView,WhatsNewSheet}.tsx` ｜ `OldCore` `server/internal/runtime/agent/{runner,turn_pipeline,thinking_ledger,guard_repeat_tool}.go`, `server/internal/core/approvals/`。
- [x] **`T12 [VERIFY]` `e2e_v0_2`、真二进制启停、Playwright 首套 E2E、`text-fit` 与 Mock LLM 10/10（Tag `v0.2.0`）**
  - **校验**：① `.config/nextest.toml` + `tests/e2e_v0_2.rs` + 真 `fdbased` 子进程启停；② `web/e2e/` Playwright 全主线（0 Console/5xx）；③ `tools/text-fit.mjs` 双尺寸×明暗×1.3×字号 0 溢出；④ 确定性 Mock LLM 10/10 状态评测（`make eval`）；重跑 `e2e_v0_1..v0_2`。
  - **参考**：`Codync` `apps/desktop/e2e/{playwright.config,waiting-approval,thinking-orb}.spec.ts`, `apps/desktop/e2e/screenshots/text-fit.ts`, `tools/{eval_host.py,conversation-eval/}` ｜ `OldCore` `server/internal/modules/tables/p0_security_hitl_regression_test.go`。

---

## Stage III · 平台基建与扩展协议底座（`T13`–`T22` → `v0.3.0` 可团队内测）

- [x] **`T13 [DEV]` PG17 持久化作业队列（`SKIP LOCKED`）与签名 Webhooks**
  - **落点**：`fdbase` → `migrations/0009_jobs_and_webhooks.sql`, `crates/fdbase-platform/src/{jobs,webhooks}.rs`（租约续租/孤儿回收/退避死信；HMAC-SHA256 防重放 + `netsec` 安全 HTTP Client）。
  - **参考**：`Codync` `host/src/{routines/,watchdog.rs}` ｜ `OldCore` `server/internal/platform/{jobs,webhooks,ha}/`。
- [x] **`T14 [VERIFY]` 多 Worker `SKIP LOCKED` 零重跑、租约崩溃接管与 Webhook SSRF 负向校验**
  - **校验**：4 Worker 抢 200 作业断言 0 重跑 0 漏跑；杀持锁 Worker 验证到期自动接管；Webhook 跳内网/IMDS 100% 阻断；重跑 `e2e_v0_1..v0_2`。
  - **参考**：`Codync` `host/tests/{routine_retry_e2e,watchdog_e2e}.rs` ｜ `OldCore` `server/internal/runtime/agent/reaper_ha_test.go`。
- [x] **`T15 [DEV]` 企业身份 OIDC PKCE、会话/Scoped Token 治理与受控 `share_links`**
  - **落点**：`fdbase` → `migrations/0010_oidc_and_shares.sql`, `fdbase-core::auth`（OIDC PKCE 过 `netsec`、Session 吊销、单次展示 SHA-256 Scoped Token 30–90 天、只读 `share_links`）, 前端登录 OIDC/安全面板/公开分享页。
  - **参考**：`Codync` `docs/architecture/permissions.md`, `apps/desktop/e2e/credential-key.spec.ts` ｜ `OldCore` `server/internal/{core,api}/auth/`, `web/src/components/{SettingsOidcSection,AccountSecurityView,PublicShareView}.tsx`。
- [x] **`T16 [VERIFY]` OIDC SSRF 拦截、Token/分享链毫秒级吊销 401 与只读越权负向校验**
  - **校验**：恶意 OIDC Discovery 指内网必拒；库表零明文 Token；吊销/过期 Session/Token/`share_links` 即回 `401/403/404`；分享凭证写接口或跨文档读取全拒；重跑 `e2e_v0_1..v0_2`。
  - **参考**：`OldCore` `server/internal/core/auth/oidc_ssrf_test.go`, `server/internal/api/auth/session_cookie_boundary_test.go`。
- [x] **`T17 [DEV]` 主库纯净 Rust Wire v2 协议完备化与 `fdbase-plugins` 仓纯 Rust SDK 重建**
  - **落点**：① `fdbase` `crates/fdbase-ext/src/{wire,manifest}.rs`（`id: Value`、`X-FDBase-Plugin-Token`、`plugin.register`/`health`/`rpc.cancel`/`http.invoke`/`channel.*`、`fdbase-extension.json` v2 Vault & `egressDomains`）；② `~/code/fdbase-plugins` 删 ~45 个旧 Go 包，建纯 Rust Workspace + `crates/fdbase-plugin-sdk`。
  - **参考**：`Codync` `host/src/compat.rs` ｜ `OldCore` `server/internal/ext/{wire,manifest}/`, `server/pkg/extsdk/{wire_v2.go,manifest.go,wireclient/}`。
- [x] **`T18 [VERIFY]` `fdbase-plugin-sdk` 真进程联通 Wire v2、帧炸弹防护与断连 LIFO 零僵尸校验**
  - **校验**：编译 SDK 测试侧车直连 `fdbased` 走通数字/字符串 ID、注册、工具调用、`http.invoke`、`kill -9` 秒级 LIFO 清理；`>16MiB` 帧炸弹与伪造 Token 全拒；重跑 `e2e_v0_1..v0_2`。
  - **参考**：`Codync` `host/tests/{orphan_agents_e2e,servers_lost_e2e}.rs` ｜ `OldCore` `server/internal/ext/wire/security_hardening_test.go`, `server/pkg/extsdk/{wire_v2_test,parity_vectors_test}.go`。
- [x] **`T19 [DEV]` 双向 MCP（含 3 次失败熔断 1h）、Space `SKILL.md` 胶囊与扩展中心 UI**
  - **落点**：`fdbase` → `migrations/0011_mcp_and_skills.sql`, `crates/fdbase-ext/src/{mcp,skills}.rs`（HTTP/stdio MCP Client 3 次失败熔断 1h + 反向 `POST /api/v1/mcp` + `SKILL.md` 安全扫描与 `/` 胶囊）, 前端 Extensions Center UI。
  - **参考**：`Codync` `host/src/mcp/{local,remote,listed,unanswered}.rs`, `docs/features/{mcp-access,marketplace}.md`, `apps/desktop/src/renderer/views/marketplace/` ｜ `OldCore` `server/internal/api/{mcp,extensions}/`, `server/pkg/extsdk/skill_scanner.go`。
- [x] **`T20 [VERIFY]` 真进程 `check-connectors.mjs` 回归、MCP 3 次熔断/吊销 401 与扩展中心 Playwright 校验**
  - **校验**：`tools/check-connectors.mjs` 拉起本地真 MCP Fixture 与 `fdbased` 实测工具调用、HITL 门控、连挂 3 次触发 1h 熔断且聊天优雅降级、吊销 Token `401`、恶意 `SKILL.md` 拒入；Playwright 扩展中心全绿；重跑 `e2e_v0_1..v0_2`。
  - **参考**：`Codync` `tools/check-connectors.py`, `host/tests/{mcp_access_e2e,connector_unavailable_e2e}.rs` ｜ `OldCore` `server/pkg/extsdk/ssot_test.go`。
- [x] **`T21 [DEV]` 安全更新器完备化（`.sig` 双层验签、`seq`/`expires_at`、`.fdbpkg` 与 TUF-Lite 客户端）**
  - **落点**：`fdbase` → `crates/fdbase-updater`（SPKI PEM、`<manifest>.sig` 先验签后解析、单调 `seq`、`expires_at`、SemVer `-rc` 排序、升级前 `pg_dump`）, `crates/fdbase-ext/src/{package,registry}.rs`（`.fdbpkg` PAX 校验 + TUF-Lite 快照验签）。
  - **参考**：`Codync` `host/src/update/{mod,release,install}.rs`, `packaging/updates/sign-host-release.py` ｜ `OldCore` `server/cmd/fdbase-updater/` ｜ `OldPlugins` `registry/scripts/build_index.py` ｜ `fdbase-site` `releases-worker/src/index.ts`。
- [x] **`T22 [VERIFY]` `e2e_v0_3`、供应链 6 类篡改 fail-closed 攻防与 `v0.2 → v0.3` 升级回滚演练（Tag `v0.3.0`）**
  - **校验**：1 字节篡改/错签/过期/降级 `seq`/吊销 Key/`tar-slip` 6 类攻击 100% fail-closed；带数据 PG17 `v0.2→v0.3` 热升级 + 坏二进制自动原子回滚；固化并重跑 `e2e_v0_1..v0_3`（**可团队内测**）。
  - **参考**：`Codync` `host/tests/upgrade_e2e.rs` ｜ `OldCore` `server/cmd/fdbase-updater/{security_hardening_test,pgdump_security_test}.go`。

---

## Stage IV · 专项架构瘦身、灾备与长稳（`T23`–`T28` → `v0.4.0` 零债基座）

- [x] **`T23 [DEV]` 纯前端架构瘦身：补齐 6 大原语、抽离 `web/src/hooks/` 拆薄 5 大视图并清零 ESLint 白名单**
  - **落点**：`fdbase/web` → `primitives/`（`Dialog`/`Sheet`/`Menu`/`Select`/`Text`/`PageFrame`）, `design-values-tsx.mjs`, `hooks/{useTables,useSettings,useChatCanvas,useKb,useApprovals}.ts`（判别枚举替代布尔，保 IME 同步）, 拆薄 `TablesView`/`SettingsView`/`ChatCanvas`/`KbView`/`SplitCard`，**`eslint.config.js` 白名单删空归零**。
  - **参考**：`Codync` `apps/desktop/src/renderer/lib/observable.ts`, `apps/desktop/src/renderer/components/{Primitives,Overlay,Menu,PageFrame,Text}.tsx`, `apps/desktop/src/renderer/store/`, `apps/desktop/tools/design-values-tsx.mjs`。
- [x] **`T24 [VERIFY]` ESLint 零白名单机验、全视图 Playwright 交互回归与中文 IME / `text-fit` 校验**
  - **校验**：机验 `eslint.config.js` 豁免白名单长度为 `0`；Playwright 跑通全视图 CRUD + `⌘K` + 中文拼音组合输入回车不误发 + `text-fit` 明暗双主题 0 溢出。
  - **参考**：`Codync` `apps/desktop/e2e/{island-ime,dialog-buttons,menu-keyboard,page-frame}.spec.ts`。
- [x] **`T25 [DEV]` 纯后端模块瘦身：拆薄 4 大千行 Service + 落地 `sql_ownership_lint` 与 `migrate_lint`**
  - **落点**：`fdbase` → 拆薄 `mod-{chat,tables,kb}/src/service.rs` 与 `core/src/gateway.rs` 为 `domain/repo/service`；新增 `sql_ownership_lint`（严禁跨 `mod-*` 表查询/外键，`0001..0005` 零业务表）、`migrate_lint`（禁裸 `DROP COLUMN`）与文件行数棘轮。
  - **参考**：`Codync` `host/crates/memory/src/lib.rs`, `tools/source-tree.mjs` ｜ `OldCore` `server/internal/{sql_ownership_lint_test,file_size_ratchet_test,arch_boundary_test}.go`, `server/internal/storage/{migrate_lint,core_migrations_purity_test}.go`。
- [x] **`T26 [VERIFY]` SQL 越界/破坏性迁移负向拦截测试与后端拆薄零回归校验**
  - **校验**：注入跨模块 SQL 与裸 `DROP COLUMN` 样本断言静态门禁 100% 标红拦截；核验 `docs/openapi.json` 零意外漂移；重跑 `e2e_v0_1..v0_3`。
- [x] **`T27 [DEV]` `fdbase-cli` 完整运维子命令与一致性灾备（`backup` / `restore` / `migrate` / `doctor`）**
  - **落点**：`fdbase` → `bins/fdbase-cli`（`migrate {status,up}`, `backup`, `restore`, `ops doctor`，打包 `pg_dump` + Vault 密钥指纹 + Blobs + `SHA256SUMS`）, `docs/investigations/README.md`。
  - **参考**：`Codync` `host/src/bin/`, `docs/investigations/` ｜ `OldCore` `server/cmd/fdbase/`, `server/internal/storage/{migrate_cli,preflight}.go`。
- [x] **`T28 [VERIFY]` 全链路空库灾难恢复演练与 15 分钟 SSE + API 混合长稳压测（Tag `v0.4.0`）**
  - **校验**：灌满 Vault/Blobs/多空间数据 `backup` → 全新空 PG17 + 空目录 `restore` → 验证解密与附件哈希 100% 一致（错 `.master.key` 必拒）；100 路 SSE + API 混合跑 15 分钟断言 **RSS `<20%`、FD 零泄漏、0 丢事件**；重跑 `e2e_v0_1..v0_3`。
  - **参考**：`Codync` `tools/ci-e2e-flows.sh` ｜ `OldCore` `server/internal/runtime/agent/{stream_alloc_bench_test,single_conn_deadlock_test}.go`。

---

## Stage V · 主库可开关工作台与数据核心插件（`T29`–`T38` → `v0.6.0`）

- [x] **`T29 [DEV]` 日程与会议核心插件（`core.calendar` + `core.meetings`）**
  - **落点**：`fdbase` → `migrations/{0012_calendar,0013_meetings}.sql`, `crates/fdbase-mod-{calendar,meetings}`（RRULE/冲突/ICS、纪要/行动项 `fdb://` 引用、Agent Tools）, `web/src/{hooks,views}/{Calendar,Meetings}*`。
  - **参考**：`Codync` `docs/design/visual-language.md` ｜ `OldPlugins` `workspace-calendar/`, `workspace-meetings/`, `ext-tencent-meeting/`。
- [x] **`T30 [VERIFY]` `core.calendar` & `core.meetings` 闭环、空间隔离、开关无损与 Playwright 校验**
  - **校验**：跨时区/ICS 往返、提取行动项过 HITL、跨 Space `403/404`、开关无损、`sql_ownership_lint`、Playwright 日历/纪要 + `text-fit`；重跑 `e2e_v0_1..v0_3`。
- [x] **`T31 [DEV]` 项目管理核心插件（`core.projects`）**
  - **落点**：`fdbase` → `migrations/0014_projects.sql`, `crates/fdbase-mod-projects`（项目/里程碑/枚举状态机任务/`fdb://` 关联/HITL Tools）, `web/src/{hooks/useProjects.ts,views/ProjectsView.tsx}`。
  - **参考**：`Codync` `apps/desktop/src/renderer/components/FilterList.tsx`, `apps/desktop/e2e/{projects,group-by-status}.spec.ts` ｜ `OldPlugins` `workspace-projects/`, `ext-pm/`。
- [x] **`T32 [VERIFY]` `core.projects` 状态机、RBAC/HITL 负向与看板 Playwright 独立校验**
  - **校验**：viewer 禁写 `403`、Agent 批量改状态过 HITL、`SpaceDeleteHook` 清理干净、Playwright 列表/看板切换 + `text-fit`；重跑累积锁。
- [x] **`T33 [DEV]` 空间协同批注与异步文档提炼管道（`core.collab` + `core.refinery`）**
  - **落点**：`fdbase` → `migrations/{0015_collab,0016_refinery}.sql`, `crates/fdbase-mod-{collab,refinery}`（`fdb://` 划词批注线程/`@` 三点通知、`platform/jobs` 异步切片与页码/BBox 溯源）, 前端批注与来源预览抽屉。
  - **参考**：`Codync` `docs/design/notification-dots.md`, `apps/desktop/e2e/{codex-citations,file-preview}.spec.ts` ｜ `OldCore` `server/internal/modules/{collab,refinery}/`, `web/src/components/{CollabDrawer,SourceBboxViewer}.tsx`。
- [x] **`T34 [VERIFY]` 协同批注 `rev` 同步、提炼队列幂等防 OOM 与溯源抽屉 Playwright 校验**
  - **校验**：双端批注 `rev` 实时一致且跨空间隔离；重复/重试提炼切片幂等零重行；畸形大文件提前拒止防 OOM；Playwright 批注与引用溯源通过。
- [x] **`T35 [DEV]` 混合语义检索核心插件（`core.rag`，可选 `pgvector` 无缝降级）**
  - **落点**：`fdbase` → `migrations/0017_rag.sql`, `crates/fdbase-mod-rag`（自动探测 `pgvector` 缺失时回退 `tsvector` BM25 + 分块重排、RRF 融合、**SQL 前置绑定 `space_id`/ACL 防越权召回**）。
  - **参考**：`Codync` `host/crates/memory/`, `tools/memory-eval/` ｜ `OldCore` `server/internal/modules/ragpgvector/`, `server/internal/api/search/`。
- [x] **`T36 [VERIFY]` 有/无 `pgvector` 双态降级实测、跨空间向量零泄露与 15 条 RAG 黄金评测**
  - **校验**：裸 `postgres:17-alpine` 无 `pgvector` 零报错运行；Space B 查 Space A 高相似机密向量 **0 命中**；跑通 `tools/agent-eval/` 15 条 RAG/引用/防注入黄金用例。
  - **参考**：`Codync` `tools/memory-eval/` ｜ `OldCore` `server/internal/server/search_resolve_security_test.go`。
- [x] **`T37 [DEV]` Git 知识库双向同步核心插件（`core.gitkb`）**
  - **落点**：`fdbase` → `migrations/0018_gitkb.sql`, `crates/fdbase-mod-gitkb`（Vault 存凭据、协议白名单禁 `file://`/`ext::` 过 `netsec`、增量 Pull/Push 与冲突保护）, 前端同步抽屉。
  - **参考**：`Codync` `host/src/git.rs` ｜ `OldCore` `server/internal/modules/{gitkb,kbconnectors}/`。
- [x] **`T38 [VERIFY]` `e2e_v0_5` 全工作台锁、Git 双向同步/冲突保护与危险协议阻断校验（Tag `v0.6.0`）**
  - **校验**：本地 bare repo Pull→改文档→Push 往返与分叉冲突保护、`file://`/`ext::`/内网 Git URL 100% 拒止；固化并全跑 `e2e_v0_1..v0_5` + Playwright 全工作台。

---

## Stage VI · 企业引擎、7 大纯 Rust 精品插件与私有商业精装包（`T39`–`T48` → `v0.8.0`）

- [x] **`T39 [DEV]` 持久化工作流引擎（`core.workflows`）与企业本体治理（`core.ontology` OSP/PSP）**
  - **落点**：`fdbase` → `migrations/{0019_workflows,0020_ontology}.sql`, `crates/fdbase-mod-{workflows,ontology}`（PG17 持久化 DAG 断点续跑 + 写节点 HITL；Object/Link/Action 建模 + **OSP 行过滤 / PSP 列掩码**）, `WorkflowsView.tsx`。
  - **参考**：`Codync` `host/src/workflows/`, `host/crates/handoff-derive/src/lib.rs`, `apps/desktop/src/renderer/views/workflows/` ｜ `OldCore` `server/internal/modules/{workflows,ontology}/`, `server/pkg/extsdk/{ontology.go,policy/}`。
- [x] **`T40 [VERIFY]` Workflow 崩溃/HITL 断点续跑与 Ontology OSP/PSP 行列级脱敏红队校验**
  - **校验**：Workflow 挂起在 HITL → 重启 `fdbased` → 批准后续跑且前置步不重跑；受限角色经 REST/搜索/ReAct 三路查受保对象均 0 越权行且敏感列 100% 掩码；重跑 `e2e_v0_1..v0_5`。
  - **参考**：`Codync` `host/tests/{workflows_e2e,handoff_e2e}.rs` ｜ `OldCore` `server/pkg/extsdk/profiles_ontology_test.go`。
- [x] **`T41 [DEV]` 主库连接器/渠道编排、开发台、声明式 `fitout/overlay` 加载器与 `fdbase-conformance`**
  - **落点**：`fdbase` → `migrations/{0021_connectors_channels,0022_fitout_overlays}.sql`, `crates/fdbase-mod-{connectors,channels,devstudio}`（游标/`antiloop`/`imcard`）, `crates/fdbase-ext/src/{fitout,overlay}.rs`（RFC 7396 保留 L5 租户定制）, `bins/fdbase-conformance`（`host`/`manifest`/`fitout`/`openapi`/`ontology`/`wire` 6 子命令）。
  - **参考**：`OldCore` `server/internal/modules/{connectors,channels,devstudio}/`, `server/internal/ext/{fitout,overlay,imcard}/`, `server/pkg/extsdk/connkit/`, `server/cmd/fdbase-conformance/`。
- [x] **`T42 [VERIFY]` `fdbase-conformance` 6 项全绿、`overlay` L5 租户定制保留与 `antiloop` 防死循环校验**
  - **校验**：`fdbase-conformance` 6/6 PASS；`fitout v1.0` → 租户 L5 改字段 → `overlay v1.1` 验证新增生效且 L5 未被覆盖；双向回写 `antiloop` 零死循环；重跑累积锁。
- [x] **`T43 [DEV]` `fdbase-plugins` 仓：3 大高频沟通渠道纯 Rust 单二进制重写（`channel-{feishu,wecom,email}`）**
  - **落点**：`~/code/fdbase-plugins`（3 路一对一精雕）→ `plugins/channel-feishu`（卡片 HITL/流式回复）、`plugins/channel-wecom`（AES 回调/客户群/卡片）、`plugins/channel-email`（吞并 `ext-mail-archive`，纯 Rust IMAP/SMTP TLS/线程归并/CAS 附件/自动归档）。
  - **参考**：`OldPlugins` `channel-{feishu,wecom,email}/`, `ext-mail-archive/` ｜ `OldCore` `server/pkg/extsdk/channelkit/`。
- [x] **`T44 [VERIFY]` 3 大纯 Rust 渠道插件真机连 `fdbased`、回调验签防伪造与卡片审批闭环校验**
  - **校验**：3 个真二进制连 `fdbased` 跑通入站对话→卡片 HITL 批准→续跑闭环与本地 IMAP/SMTP 归档；错签/重放/超长 callback token 100% `401/403`。
  - **参考**：`OldCore` `server/pkg/extsdk/public_channel_principal_test.go`。
- [x] **`T45 [DEV]` `fdbase-plugins` 仓：4 大文档/数据/触发纯 Rust 插件重写与精选 TUF-Lite Registry 重建**
  - **落点**：`~/code/fdbase-plugins`（4 路一对一精雕）→ `plugins/ext-office-refinery`（合并 `office-{tools,preview,refinery-pro}`+`officekit`）、`plugins/ext-conn-feishu`（合并 `feishu-{docs,drive,bitable,project}`）、`plugins/ext-matrix-extractor`、`plugins/ext-webhook-ingest` + 精选 `templates/`、`themes/` 与签名 `registry/index.json(.sig)`。
  - **参考**：`OldPlugins` `ext-office-{refinery-pro,tools,preview}/`, `officekit/`, `ext-conn-feishu-{docs,drive,bitable,project}/`, `ext-{matrix-extractor,webhook-ingest}/`, `registry/`。
- [x] **`T46 [VERIFY]` 4 大纯 Rust 数据插件真机联通、7 插件 `.fdbpkg` TUF-Lite 验签安装与合规校验**
  - **校验**：实测 DOCX/XLSX/PDF 解析奇偶、飞书增量游标续传、矩阵抽取入表、Webhook 触发 Workflow；7 插件全部打包 `.fdbpkg` 过 `fdbase-conformance` 与 TUF-Lite 验签安装。
- [x] **`T47 [DEV]` 私有 `fdbase-fitouts` 仓：4 套商业精装包依赖切换至「主库 Core + 7 纯 Rust 插件」**
  - **落点**：`~/code/fdbase-fitouts`（严守 `PROPRIETARY` 私有）→ 更新 `fitout-{foreign-trade,law-firm,interior-renovation,oem-manufacturing}` 依赖声明、Overlay 与 `showroom/docker-compose.yml`。
  - **参考**：`Fitouts` `fitout-{foreign-trade,law-firm,interior-renovation,oem-manufacturing}/`。
- [x] **`T48 [VERIFY]` `e2e_v0_7`、4 套商业精装包导入、`*-security-eval.yaml` 红队评测与公私隔离校验（Tag `v0.8.0`）**
  - **校验**：逐一导入 4 套精装包跑通 `conformance fitout/ontology`、4 份 `evals/*-security-eval.yaml` 与 `seed_showroom.py`；扫描公有仓确认 0 私有资产混入；固化并全跑 `e2e_v0_1..v0_7`。

---

## Stage VII · 多端切接、8 态部署、官网 R2 分发与 `v1.0.0` 正式封板（`T49`–`T56` → `v1.0.0`）

- [x] **`T49 [DEV]` 主库多端握手契约锁死（`min_client_version` / 7 份移动契约）与 `fdbase-desktop` 切接**
  - **落点**：① `fdbase` `/api/v1/{capabilities,shell/bootstrap,auth/pair-codes/*,auth/web-ticket*,compute-nodes/*}`, `docs/contracts/mobile/*`, `docs/design/native-controls-allowlist.md`, `tools/palette-parity-test.mjs`；② `~/code/fdbase-desktop` `edge-core` & `desktop/src/` 适配 30 路由与 `pagehide` 流回收。
  - **参考**：`Codync` `host/src/compat.rs`, `docs/design/ui-conventions.md`, `apps/desktop/src/shared/ipc.ts`, `tools/phone-palette-test.mjs` ｜ `OldCore` `docs/contracts/mobile/` ｜ `~/code/fdbase-desktop`。
- [x] **`T50 [VERIFY]` Desktop `make fast`、30 路由契约奇偶、`compute-nodes` WS 与 `electron-smoke` 真连校验**
  - **校验**：`check-client-routes-openapi.py` + `check-wire-parity.sh` + `edge` `cargo test` + 连真实 `fdbased` 跑 `electron-smoke.mjs` + `palette-parity-test.mjs` 零色差。
- [x] **`T51 [DEV]` 原生移动端双仓并行切接：`fdbase-ios`（Swift 6）与 `fdbase-android`（Kotlin + Compose）**
  - **落点**：① `~/code/fdbase-ios` 解禁 `/api/v1/conversations*`，适配 `POST .../messages/stream`、`?since=<rev>`、`/api/v1/kb/*`，宪法补 `Space`/`Radius`/`.fixedSize()`；② `~/code/fdbase-android` 刷新 7 契约锁，适配 `FdbSseClient` POST 流与 `space_id` 路由，宪法补 `Space`/`Radius`/`softWrap=false`。
  - **参考**：`Codync` `tools/{phone-design-values,phone-text-fit,apple-package-texts}.{mjs,py}` ｜ `~/code/fdbase-ios` ｜ `~/code/fdbase-android`。
- [x] **`T52 [VERIFY]` iOS 21 Targets `swift test` + 真连 & Android 540+ JUnit / Roborazzi + 真连独立校验**
  - **校验**：iOS `make fast` + `swift test -Xswiftc -warnings-as-errors` + 真连 E2E；Android `./gradlew check :app:assembleFossDebug :app:verifyRoborazziFossDebug` + 真连 E2E。
- [x] **`T53 [DEV]` 8 态生产部署、裸机一键 `deploy/install.sh`、`fdbase-site` R2 密钥隔离与 `fdbase-dot-github` 切 Rust**
  - **落点**：① `fdbase` 8 态 `deploy/` + `sync-deploy-manifests.sh` + `deploy/install.sh`（`.sha256` 原子替换重启）+ Homebrew + `release.yml`；② `~/code/fdbase-site` 去 `"0.9.0"` 硬编码 + Build/Deploy 密钥隔离 CI + `sync-registry.mjs`；③ `~/code/fdbase-dot-github` conformance/fitout CI 与 `profile/README.md` 切 Rust。
  - **参考**：`Codync` `packaging/{install.sh,homebrew/}`, `.github/workflows/cloudflare-deploy.yml` ｜ `OldCore` `deploy/`, `scripts/sync-deploy-manifests.sh` ｜ `~/code/fdbase-{site,dot-github}`。
- [x] **`T54 [VERIFY]` `sync-deploy-manifests`、`install.sh` 裸机实测、`releases-worker` 验签回滚与 `org_hygiene` 校验（Tag `v0.9.0`）**
  - **校验**：8 态 `--check` 零漂移；沙盒实测 `install.sh` 正常安装与坏哈希拒装；`fdbase-site` `make fast-all` + `fdbase-updater-bin` 真连 `releases-worker` 验签回滚；`org_hygiene.py` 跨仓全绿；重跑 `e2e_v0_1..v0_9`。
  - **参考**：`Codync` `tools/{install-sh-test.mjs,release-deploy-test.py}`。
- [x] **`T55 [DEV]` `v1.0.0` RC 封板卫生：跨仓版本单一真源锁定、许可证/文档死链清零与主仓切换预案**
  - **落点**：`bump-version.mjs` 统一锁 `1.0.0`、重导出 `openapi.json`/`CHANGELOG.md`/`NOTICE`、全仓 Markdown `doc-budget` 与死链清零、备妥归档切换核对单（未获签字绝不动老仓）。
  - **参考**：`Codync` `tools/{bump-version.py,docs-pages.mjs}`, `NOTICE`。
- [ ] **`T56 [VERIFY]` `v1.0.0` 全生态 9 仓联合终审签收、老 Go 仓私有归档与纯 Rust 主仓干净切换**
  - **校验**：全 9 仓门禁一次性大满贯（含二进制 `<=25MB` & 空载 RSS `<=25MB`）→ 提交终审报告由用户拍板 → 归档 `~/code/fdbase` 至私有 `fdbase-go-archive` → 干净推送纯 Rust `v1.0.0` 至 `github.com/fdbase/fdbase` 并同步 `dotbox`（`fdbase-mail` 独立不动；`v1.0.0+` 按需启 `prove.yml`/`final-run.yml` 等重型 PR 门禁）。
