# Architecture Decision Records (ADR)

本目录存放 FDBase 重大架构与基础设施决策的完整设计记录。

- **全局索引**：所有已生效、待拍板与被取代的决策摘要统一维护在 [docs/DECISIONS.md](../DECISIONS.md)（Append-Only 总账）。
- **命名规则**：`ADR-XXXX-<short-kebab-slug>.md`（四位递增编号，与 `docs/DECISIONS.md` 对应条目相互链接）。
- **不可变原则**：已 `Accepted` 的 ADR 不直接抹去历史结论；如后续推翻或演进，新建后续 ADR 并将旧 ADR 顶部状态改为 `Superseded by ADR-YYYY`。

## 标准模板

```markdown
# ADR-XXXX: <简明决策标题>

- **状态**：`Proposed` | `Accepted` | `Superseded by ADR-YYYY` | `Deprecated`
- **日期**：YYYY-MM-DD
- **决策索引**：`docs/DECISIONS.md` #N
- **影响范围**：`server/` · `deploy/` · `web/` · `docs/`

## 1. 背景与要解决的问题
## 2. 决策结论
## 3. 备选方案与权衡
## 4. 架构边界与不变量（红线）
## 5. 分阶段落地与迁移路径
## 6. 风险、验收标准与回滚/推翻条件
```
