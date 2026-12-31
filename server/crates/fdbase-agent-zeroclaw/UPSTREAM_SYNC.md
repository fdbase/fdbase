---
description: 从上游 zeroclaw-labs/zeroclaw 按需增量同步算法与修复（Tool Call 解析、上下文压缩、死循环自愈、SOP 等）至 fdbase-agent-zeroclaw 时的标准操作手册。
---

# ZeroClaw 上游增量同步手册（`UPSTREAM_SYNC.md`）

FDBase 通过 Monorepo 收编精简模式内置 ZeroClaw 核心（见 [ADR-0007](../../../docs/adr/0007-builtin-zeroclaw-default-agent.md)），**不直接依赖上游完整 `zeroclaw-kernel`（拒绝 `rusqlite` 与外围重依赖）**。当上游发布有价值的算法改进或 Bug 修复时，按本手册做**精准路径级增量同步**。

## 1. 当前同步基线

- **上游仓库**：`https://github.com/zeroclaw-labs/zeroclaw`
- **当前基线 Commit**：`5e85e58`（同步完成后同步更新本字段及 [NOTICE](NOTICE)）
- **上游协议**：`MIT OR Apache-2.0`（同步前须核对上游 `LICENSE` 未变更为 Copyleft 或带商业限制 Rider）

## 2. 本地 ↔ 上游精确文件映射表

每次同步**只关注下表对应的上游路径**，直接忽略上游其余 30+ 无关 crate（IM 渠道、SQLite 记忆、硬件、隧道、外部 Provider SDK 等）：

| FDBase 本地文件（`src/upstream/`） | 上游对应路径（`zeroclaw-labs/zeroclaw`） | 同步价值（重点关注什么） |
| :--- | :--- | :--- |
| `tool_call_parser/{mod,json_repair,xml_formats,stream_guard}.rs` | `crates/zeroclaw-tool-call-parser/src/**` | **最高频**：新模型（DeepSeek/Qwen/GLM/MiniMax/Claude/OpenAI）异形 Tool Call 解析与流式标签剥离修复 |
| `history.rs` | `crates/zeroclaw-kernel/src/agent/{history_trim.rs,history_pruner.rs,turn/summary_compaction.rs}` | 长对话整轮裁剪、孤儿 Tool 消息清理、CJK Token 估算与摘要压缩策略 |
| `loop_detector.rs` | `crates/zeroclaw-kernel/src/agent/loop_detector.rs` | 连续重复、乒乓循环与无进展熔断阈值改进 |
| `repetition.rs` | `crates/zeroclaw-kernel/src/agent/turn/repetition.rs` | 失败工具调用安全网自愈提示与次数策略 |
| `thinking.rs` | `crates/zeroclaw-kernel/src/agent/thinking.rs`<br>`crates/zeroclaw-api/src/model_provider.rs` (`strip_think_tags`) | `/think:<level>` 指令与 `<think>` 标签提取兼容 |
| `turn_stop.rs` | `crates/zeroclaw-api/src/turn_stop.rs` | 轮次终止原因分类枚举扩展 |
| `budget.rs` | `crates/zeroclaw-kernel/src/agent/execution_tree_budget.rs` | 多步/嵌套子任务迭代与 Token 预算控制 |
| `sop_graph.rs` | `crates/zeroclaw-sop-graph/src/lib.rs` | SOP DAG 校验、步骤路由与失败边演进 |

> 注：`src/bridge/**` 为 FDBase 专属四插槽适配层，**永远以 FDBase 自身架构为准，不由上游覆盖**。

## 3. 五步标准增量同步流程

### Step 1：拉取上游到临时目录并只查看关心路径的变更

```bash
BASE_SHA="5e85e58"
rm -rf /tmp/zc-sync && git clone https://github.com/zeroclaw-labs/zeroclaw.git /tmp/zc-sync
cd /tmp/zc-sync

# 仅列出我们收编的 8 组路径自 BASE_SHA 以来的提交摘要
git log --oneline "${BASE_SHA}..HEAD" -- \
  crates/zeroclaw-tool-call-parser/src \
  crates/zeroclaw-sop-graph/src \
  crates/zeroclaw-api/src/turn_stop.rs \
  crates/zeroclaw-kernel/src/agent/loop_detector.rs \
  crates/zeroclaw-kernel/src/agent/thinking.rs \
  crates/zeroclaw-kernel/src/agent/history_trim.rs \
  crates/zeroclaw-kernel/src/agent/history_pruner.rs \
  crates/zeroclaw-kernel/src/agent/execution_tree_budget.rs \
  crates/zeroclaw-kernel/src/agent/turn/summary_compaction.rs \
  crates/zeroclaw-kernel/src/agent/turn/repetition.rs
```

按需查看具体文件的 diff：

```bash
git diff "${BASE_SHA}..HEAD" -- crates/zeroclaw-tool-call-parser/src/
```

### Step 2：核查协议与依赖安全性
- 确认上游最新 `LICENSE*` 仍为纯 `MIT OR Apache-2.0`；
- 仅挑选「纯算法 / 容错 / 状态机」改进，**拒绝任何引入 SQLite、网络 I/O、全局状态或新外部重依赖的改动**。

### Step 3：合入改动至 `src/upstream/`（按需补回归测试）
- 将选中的上游改进适配进 `server/crates/fdbase-agent-zeroclaw/src/upstream/` 对应模块；
- 如有行为变更，在 `server/crates/fdbase-agent-zeroclaw/tests/` 补充行为命名回归单测（先复现再修绿）；
- 同步完成后清理 `/tmp/zc-sync`。

### Step 4：更新基线记录
- 更新本文件「当前基线 Commit」以及 [NOTICE](NOTICE) 中的 `Commit:` SHA（以及根目录 [NOTICE](../../../NOTICE) 中的对应 commit 引用）。

### Step 5：运行全部必过门禁

在仓库根目录执行以下命令，全部 0 违规通过后方可提交推送：

```bash
# 1. 全仓规范与零 SQLite 静态门禁
make lint-repo

# 2. 依赖树红线（必须 0 命中）
(cd server && cargo tree -p fdbased | grep -iE 'sqlite|aws-lc') && exit 1 || echo "OK: server zero sqlite/aws-lc"
(cd apps/NSH && cargo tree | grep -iE 'sqlite|aws-lc') && exit 1 || echo "OK: NSH zero sqlite/aws-lc"

# 3. 格式、Clippy 与双端单测
(cd server && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test -p fdbase-agent-zeroclaw -p fdbase-mod-chat -p fdbase-server)
(cd apps/NSH && cargo clippy --workspace --all-targets -- -D warnings && cargo test -p edge-core --test zeroclaw_local_harness)
```

## 4. 同步绝对红线（一票否决）

1. **零 SQLite**：禁止引入 `rusqlite`、`libsqlite3-sys` 或任何磁盘 `.db` 逻辑（由 `no-sqlite-dep` 门禁强校验）。
2. **零新增网络/TLS/重依赖**：`fdbase-agent-zeroclaw/Cargo.toml` 保持纯计算依赖，不引入 `reqwest`、`openssl`、`aws-lc-rs`。
3. **零 `unwrap()` / `expect()` 与零裸 `std::sync::Mutex`**：严格服从主仓 Clippy 与 `arch_boundary.rs` 规则。
4. **严守 ADR-0006 缓存冻结**：`history.rs` 的裁剪与摘要压缩绝不可改写首位 `<system>` 消息，确保 `PromptNonce` 跨轮字节一致。
5. **严守云端安全隔离**：禁止将上游的宿主机 `shell`/`file_write`/`http` 工具带入服务端默认注册表。
