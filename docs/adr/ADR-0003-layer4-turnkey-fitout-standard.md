# ADR-0003: 确立 Layer 4 行业中立精装房工程体系（`.fdbpkg` 签名交付、全生命周期控制面与 L5 软装保护）

- **状态**：`Accepted`
- **日期**：2026-12-24
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #15
- **影响范围**：`docs/` · `server/` · `cmd/fdbase` · `cmd/fdbase-conformance` · `plugins/`

---

## 1. 背景与要解决的问题

随着三层自由度定界架构（[ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md)）的底板（L1/L2）与通用积木层（L3）全面封版收口（[DECISIONS.md](../DECISIONS.md) `#14`），`fdbased` 已经具备了安全微核、`ext/wire` v2 进程外总线、`internal/ext/overlay` 三层叠合引擎、`app_<slug>` 独立 Schema 隔离以及 `fitout-starter-acme` 单个样板验证。

但在面向外部 FDE（Forward Deployed Engineering）团队大规模交付垂直行业方案（如即将落地的首个外贸行业精装样板间）之前，平台还缺少一层**行业中立的“精装房工程交付体系（Layer 4 Turnkey Fit-Out Platform）”**，具体暴露出四个亟待定宪的问题：

1. **缺乏可离线验签、可复现的统一交付格式**：散落的 JSON 文件与手工拷贝目录无法满足企业私有化与气隙机房的供应链防篡改要求，也缺少防路径穿越、防符号链接逃逸与防压缩炸弹的归档安全边界。
2. **缺乏可预演、可升级、可一键回滚的控制面生命周期**：FDE 将行业精装包从 `v1.0` 升级到 `v1.1` 时，管理员在应用前需要看到精确的 Dry-Run Diff，升级失败时需要一键原子回滚，且全程必须有不可篡改审计与版本修订账本（`fitout_releases`）。
3. **客户软装（Layer 5）保护边界尚未在交付协议层立宪**：如果没有硬性契约保护顶层 RFC 7396 `TenantOverlay`，任何精装包升版或回滚都可能冲毁客户上线后精心调整的品牌、字段、Prompt 与微应用配置。
4. **防止平台向单一行业退化**：在首个外贸精装样板间启动前，必须先用工程标准把“行业中立的 L4 交付平台”与“独立仓交付的垂直行业包”彻底切分，防止行业业务逻辑回流污染 `fdbase` 主仓。

---

## 2. 决策结论

正式确立 **Layer 4 精装房工程体系标准**（完整技术规范见 [docs/FITOUT_STANDARD.md](../FITOUT_STANDARD.md)），核心拍板如下：

### 2.1 演进为「L1–L5 五层房屋交付模型」
在 ADR-0002 的 L1（锁死稳固层）、L2（锁死协议层）、L3（自由积木层）之上，正式定界：
- **L4 精装房工程体系（行业中立交付平台）**：负责将多块 L3 积木、声明式业务资产（Spaces/Tables/Views/Workflows/Prompts/Brand）、`SKILL.md`、Tone IR 界面、版本化 Overlay 及可选 Tier C 进程外 Sidecar（运行于 `app_<slug>` 独立 Schema + 受限角色）打包、签名、验房并交付至不可变 `fdbased`。
- **L5 客户软装层（Tenant Overlay / Creator Mode）**：永久驻留于 `Base ← Fit-Out Bundle ← Tenant Overlay`（RFC 7396）最顶层，代表客户的运行时配置与微应用主权。

### 2.2 定义确定性 `.fdbpkg` 签名归档规范与 7 条归档安全红线
- 统一采用确定性 `tar.gz` 格式（字典序路径、归一化时间戳与属主），包含 `fdbase-extension.json`（ManifestV2）、`fitout.json`（`fdbase.fitout/v1`）、`SKILL.md`、可选 `tone-blocks.json`、版本化 `overlay-v*.json`、`assets/`、可选 `sidecar/`、`checksums.json`（SHA-256 清单）与 `signature.ed25519`（对 `checksums.json` 的 Ed25519 签名）。
- 验签器与解包器强制执行 7 条安全红线：禁止路径穿越（`..`）、禁止绝对路径、禁止符号链接/硬链接/设备节点/重复条目、严格限制文件数与流式解压字节上限（防压缩炸弹）、零明文密钥与零宿主路径泄漏、剥离特殊权限位、且强制“先验签与核对 SHA-256，后解析挂载”。

### 2.3 确立全生命周期状态机（Authoring → Control-Plane Delivery）
- **构建与验房侧 CLI**：`fdbase fitout init` → `fdbase-conformance fitout`（强制 `PASS Gold`）→ `fdbase fitout keygen` → `fdbase fitout pack --sign-key` → `fdbase fitout verify --pubkey` / `fdbase-conformance fitout bundle.fdbpkg --pubkey`。
- **控制面交付运维侧状态机**：`import`（验签入库）→ `plan`（只读 Dry-Run Diff，强制输出 `added_keys`、`updated_keys`、`removed_keys`、`preserved_tenant_overrides`）→ `install`（原子激活 + `app_<slug>` 隔离初始化 + `fitout_releases` 记账）→ `upgrade`（`v1.0 → v1.1`，100% 保留 L5 Tenant Overlay）→ `rollback`（一键原子回滚至 `fitout_releases` 历史修订，100% 保留 L5 Tenant Overlay 且绝不 `DROP TABLE`）→ `uninstall`（Cordis LIFO 干净卸载，默认保留客户业务数据与可选 Overlay 清理）。

### 2.4 确立外部独立仓 FDE 交付模式与外贸样板间后置验收
- 外部 FDE 团队一律在独立 Git 仓库开发行业精装包，针对官方不可变 `fdbased` 二进制执行黑盒 CI 验房与 `.fdbpkg` 签名交付，**严禁 Fork 或重编译 `fdbased`**。
- Layer 4 平台本身（`v0.6.0`）坚持 **100% 行业中立**；首个垂直行业实弹验收（**外贸行业精装样板间**）待 `v0.6.0` 封版后在独立外部仓库按 [FITOUT_STANDARD.md](../FITOUT_STANDARD.md) 第 5 章 10 项验收清单执行。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **A. 以 Docker 镜像或 Git 仓库直拉作为精装交付物** | 开发者熟悉容器镜像或 `git pull` | 无法适配政企无 Docker 权限或气隙机房环境；镜像层容易夹带不可审计脚本与宿主特权；无法与 `fdbase-conformance` 和三层 Overlay `plan` Diff 原生闭环。 |
| **B. 在 `fdbase` 主仓内直接内置首批行业精装包（如外贸/金融目录）** | 初期联调省去跨仓步骤 | 严重污染平台核心的行业中立性，导致主仓快速膨胀且掩盖真实外部 FDE 团队在零 Fork 约束下的集成痛点。 |
| **C. 升级精装包时直接覆盖客户配置，或回滚时执行反向 `DROP TABLE` 迁移** | 控制面实现最简单 | 直接违背企业交付底线：升级冲毁客户软装会导致客户拒绝升级，回滚删表会造成不可逆生产数据事故。 |
| **D. 仅提供静态校验，不做 Ed25519 离线签名与 Dry-Run `plan`** | 减少工具链工作量 | 离线交付失去零信任供应链防篡改保障，管理员在生产环境升级精装包如同“盲开”，无法进入政企生产审批流。 |

---

## 4. 架构边界与不变量（红线）

1. **零 Fork、零重编译红线**：任何行业精装包（含外贸样板间）严禁修改或重编译 `fdbased`；`fdbase` 主仓严禁合入特定行业业务逻辑。
2. **L5 客户软装神圣不可侵犯**：任何 L4 `install`、`upgrade`、`rollback` 操作绝对不得覆写或静默清空顶层 RFC 7396 `TenantOverlay`。
3. **数据主权与零破坏性回滚**：`rollback` 与 `uninstall` 严禁自动执行 `DROP TABLE` 或 `DROP SCHEMA app_<slug>`；运行态清理严格经 Cordis `Scope` LIFO 自动回收。
4. **验签先于解包挂载**：控制面 `import` 与 CLI `verify` 必须先通过 Ed25519 公钥验签、归档 7 条安全红线与全文件 SHA-256 核对（零幽灵文件），方可进入解析与运行态装配。
5. **凭据与隔离红线**：精装包内严禁明文密钥；所有外部凭据经 `x-secret: true` 交由 L1 Vault 代托管，Tier C Sidecar 强制隔离于 `app_<slug>` Schema 与受限角色。

---

## 5. 分阶段落地与迁移路径

1. **阶段 0（本次交付 · Issue #50）**：完成架构与工程标准立宪——交付 [docs/FITOUT_STANDARD.md](../FITOUT_STANDARD.md)、本 ADR、`DECISIONS.md` `#15`，并在 [ARCHITECTURE.md](../ARCHITECTURE.md) 与 [docs/README.md](../README.md) 建立顶层索引。
2. **阶段 1（`.fdbpkg` 工具链与离线验签）**：在 `cmd/fdbase` 与 `cmd/fdbase-conformance` 中落地 `fitout init` / `keygen` / `pack --sign-key` / `verify --pubkey` 及包级 Gold 验房与 7 条归档安全契约测试。
3. **阶段 2（控制面状态机与 `fitout_releases` 账本）**：在服务端落地 `import` → `plan`（结构化 4 键 Diff）→ `install` → `upgrade` → `rollback` → `uninstall` 全生命周期 API、不可篡改发布修订表与 L5 Overlay 零覆盖 `-race` 回归测试，封版 `v0.6.0`。
4. **阶段 3（首个垂直行业样板间实弹验收）**：在外部独立仓库构建**外贸行业精装样板间**，针对不可变 `fdbased v0.6.0` 逐项跑通第 5 章 10 项验收门禁。

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：
  - *签名密钥管理失当*：私钥严禁入仓，支持多 `keyId` 公钥轮换与吊销列表；
  - *声明式资产字段漂移导致升级断链*：强制要求所有精装多维表使用稳定 `fld_*` 逻辑 ID 并由 `fdbase-conformance fitout` 静态校验；
  - *大体积 Tier C Sidecar 拖垮内存*：归档解包强制流式 `io.LimitReader` 与严格字节上限，并复用 L2 `BlobStore` 存储只读包体。
- **验收标准**：
  1. 本阶段（Issue #50）：`make check-docs`（`python3 scripts/check-docs.py --base HEAD`）零违规，文档边界与 `DECISIONS.md` 只追加完整性全绿；
  2. `v0.6.0` 封版阶段：端到端自动化测试完整覆盖 `init → conformance Gold → pack → verify → import → plan → install → L5 overlay → upgrade → rollback → uninstall`，且篡改归档、路径穿越、符号链接与压缩炸弹负向测试 100% 拦截。
- **回滚 / 推翻条件**：仅当未来需要引入面向多租户共享市场（Marketplace）的加密分发或硬件 HSM 联合签发协议时，方可通过新 ADR 对 `.fdbpkg` 清单或签名信封版本（如 `fdbase.fitout/v2`）做向后兼容演进；零 Fork、L5 软装保护与先验签后挂载三条红线永不退让。
