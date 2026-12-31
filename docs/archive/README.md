---
description: L4 只读冷归档区说明；存放 v1.0.0 之前的历史切仓与阶段任务记录，默认不作为现行开发依据。
---

# 历史冷归档区（`docs/archive/` · L4）

本目录属于 FDBase 文档体系的 **L4 只读冷归档区**，仅用于留存 `v1.0.0` 正式收口前的历史迁仓、生态同步与阶段性任务台账，便于事后溯源：

- `CUTOVER_CHECKLIST.md`：历史切仓与切换检查清单
- `ECOSYSTEM_SYNC.md`：历史多仓生态同步记录
- `PROJECT_TODO.md`：`v0.x → v1.0.0` 阶段性任务勾选清单

## 维护纪律

1. **只读保留**：归档文件保持历史原貌，不再修订，亦豁免 `tools/repo-lint.mjs` 的现行文档行数预算检查。
2. **默认不扫**：日常开发与 Agent 上下文加载默认不读取本目录；现行架构与基线请改看 [docs/README.md](../README.md)、[docs/DECISIONS.md](../DECISIONS.md) 与 [docs/STATUS.md](../STATUS.md)。
3. **禁止回链**：现行核心入口文档（`AGENTS.md`、`ROADMAP.md`、`docs/DECISIONS.md`、`docs/STATUS.md`、`REVIEW.md`）严禁通过 Markdown 链接反向引用 `docs/archive/`（由 `no-archive-backlink` 门禁自动拦截）。
