---
name: RFC / 架构决策提案
about: 涉及架构边界、开放协议、基础设施选型或破坏性变更的正式提案（定案后落盘至 docs/DECISIONS.md 与 docs/adr/）
title: "[RFC] "
labels: ["type:rfc"]
---

## 现状摘要（Status Summary）

- **提案状态**：Proposed（讨论中）
- **关联 ADR 草案**：（如 `docs/adr/ADR-XXXX-...`）
- **下一步轮到**：@maintainer 拍板
- **更新日期**：YYYY-MM-DD

---

## 1. 背景与痛点（Problem Statement）

> 当前系统存在什么局限或风险？尽量给出具体代码路径或实测现象。

## 2. 提议方案（Proposal）

> 清晰给出推荐方案与核心设计边界。

## 3. 备选方案与权衡（Alternatives Considered）

| 方案 | 优点 | 缺点 / 未选原因 |
| :--- | :--- | :--- |
| 方案 A（推荐） | | |
| 方案 B | | |

## 4. 影响范围与兼容红线（Impact & Invariants）

- [ ] 是否影响不可变安全微核（Auth / RBAC / Vault / 双 UID / SSRF）？
- [ ] 是否影响开放协议 `server/pkg/extsdk/` 或 OpenAPI 契约？
- [ ] 是否需要四态部署配置联动（Compose / 应用商店 / `systemd` / Helm / OEM）？
- [ ] 是否需要数据库 Expand-and-Contract 迁移与存量平滑兼容？

## 5. 待拍板问题（Open Questions）

1. 
2. 
