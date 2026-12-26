<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-light.svg" height="60">
  </picture>
</a>

<h3>开源、可自由拼装的个人与企业 AI-Native 数字化底座</h3>

<p>
  <strong>1 个极简不可变内核（512&nbsp;MB Go + 标准 PG17 + S3） &times; 个人 / 企业双模式开箱（零迁移原地升级） &times; 声明式预制组合与插件自由热装卸</strong>
  <br />
  4 套官方预制组合（<code>personal-ai-starter</code> &middot; <code>personal-workspace</code> &middot; <code>enterprise-collab-suite</code> &middot; <code>enterprise-ontology-fde</code>） &middot; 开源企业数据本体（Open Enterprise Ontology） &middot; 动力层 <code>ActionType</code> + L1 HITL &middot; <code>.fdbpkg</code> 精装交付
  <br />
  FDBase 开源协议（Apache-2.0 附加商业条款） &middot; 个人与单企业私有化永久免费自用 &middot; 停用与卸载绝不 <code>DROP TABLE</code>
</p>

<p>
  <a href="https://fdbase.com"><strong>官方网站</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE 课程中心</strong></a> &middot;
  <a href="https://github.com/fdbase"><strong>多仓开源生态</strong></a> &middot;
  <a href="docs/adr/ADR-0014-dual-mode-modular-ai-base.md"><strong>ADR-0014 双模式底座</strong></a> &middot;
  <a href="docs/ARCHITECTURE.md"><strong>顶层系统架构</strong></a> &middot;
  <a href="docs/FITOUT_STANDARD.md"><strong>精装交付标准</strong></a> &middot;
  <a href="docs/PLUGIN_ARCHITECTURE.md"><strong>插件协议宪法</strong></a> &middot;
  <a href="docs/EXTENSION_STANDARD.md"><strong>扩展开发标准</strong></a> &middot;
  <a href="plugins/README.md"><strong>官方插件</strong></a> &middot;
  <a href="docs/README.md"><strong>文档目录</strong></a> &middot;
  <a href="docs/openapi.json"><strong>OpenAPI 3.1</strong></a> &middot;
  <a href="README.md"><strong>English</strong></a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-FDBase%20Open%20Source-006fca?style=flat-square" alt="FDBase 开源协议"></a>
  <a href="https://github.com/fdbase/fdbase/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/fdbase/fdbase/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 构建状态"></a>
  <a href="https://github.com/fdbase/fdbase/stargazers"><img src="https://img.shields.io/github/stars/fdbase/fdbase?style=flat-square&color=006fca" alt="GitHub Stars"></a>
  <a href="https://github.com/fdbase/fdbase/network/members"><img src="https://img.shields.io/github/forks/fdbase/fdbase?style=flat-square" alt="GitHub Forks"></a>
  <a href="https://github.com/fdbase/fdbase/issues"><img src="https://img.shields.io/github/issues/fdbase/fdbase?style=flat-square" alt="GitHub Issues"></a>
  <a href="https://github.com/fdbase/fdbase/commits/main"><img src="https://img.shields.io/github/last-commit/fdbase/fdbase?style=flat-square" alt="最近提交"></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19">
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/双模式-个人%20%7C%20企业-09090b?style=flat-square" alt="个人与企业双模式">
  <img src="https://img.shields.io/badge/Ontology-fdbase.ontology%2Fv1-09090b?style=flat-square" alt="fdbase.ontology/v1">
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-09090b?style=flat-square" alt="Streamable HTTP MCP">
  <a href="COMMERCIAL_LICENSE.md"><img src="https://img.shields.io/badge/Commercial%20License-白标与多租户授权-006fca?style=flat-square" alt="商业授权说明"></a>
</p>

<br />

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
    <img alt="FDBase 开源可自由拼装的个人与企业 AI-Native 数字化底座实机截图" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

<p><em>自动跟随系统深/浅色主题 — 同一套极简内核，既可作为安静纯粹的个人 AI 知识与数据底座，也可按需拼装为企业团队协作台、开源企业数据本体与 HITL 审批治理基座。</em></p>

</div>

---

## 什么是 FDBase？

**FDBase** 是一款开源、私有化自托管的 **个人与企业双模式 AI-Native 模块化数字化底座（Modular Self-Hosted AI-Native Base）**（详见 [ADR-0014](docs/adr/ADR-0014-dual-mode-modular-ai-base.md)）。我们拒绝把个人与企业割裂成两套代码，也拒绝用沉重单体绑架用户——全栈仅依赖 **1 个静态 Go 1.26+ 二进制（512 MB 内存起步）+ 1 个标准 PostgreSQL 17 + 1 个标准 S3（或零内存开销的 `local` 本地存储）**，**零 Neo4j、零 Spark/Kafka、零厂商锁定**：

- **同源单二进制，个人 / 企业双模式开箱（零迁移原地升级）**：首次启动即可自选 **「个人模式（Personal / `opc`）」**——享受单人零打扰安静壳、受控二次确认自批与轻量本地存储，远离企业黑话噪音；或选择 **「团队与企业模式（Enterprise / `enterprise`）」**——开启完整多成员 RBAC/OIDC、Space ACL、强制双人复核 HITL 与不可篡改审计。个人工作区未来随时可**零停机、零数据迁移原地升级为企业模式**。
- **4 套声明式预制组合 × 预制插件自由热装卸（卸载绝不 `DROP TABLE`）**：开箱与统一扩展中心提供 4 套官方预制组合（`personal-ai-starter`、`personal-workspace`、`enterprise-collab-suite`、`enterprise-ontology-fde`）一键装配；装后仍可对 **12 块内置核心 L3 模块** 与外置插件（含 `fdbase/workspace-suite` 4 个办公协作边车、`fdbase/plugins`、`fdbase/templates`）进行运行期热启停与自由组合。**一切停用与卸载操作严守绝不 `DROP TABLE` / `DROP SCHEMA` 铁律**，重新启用即无损恢复历史数据。
- **不可绕过的 L1 零信任安全微核 × 独立 `fdbase-plugin-supervisor` 沙盒**：Auth/RBAC/OIDC（含 `Principal.Attrs`）、Space ACL、`0600 .master.key` 主密钥保险箱、双 UID 隔离（`10001` 控制面 / `10002` 纯内网 `fdbase-agent-supervisor` 与专职 `fdbase-plugin-supervisor`）、`netsec` 防 SSRF 出网白名单、LLM 网关（`RunToken`/`local_only`/预算熔断）、持久化 HITL 审批总闸（CLI 退出码 `10`）、不可篡改审计账本与 Ed25519 签名更新全部锁死在第一层。
- **企业级王牌支柱：Open Enterprise Ontology、Kinetic Action + HITL 与 FDE `.fdbpkg` 精装交付**：面向严肃企业 AI 与前线交付工程（FDE），FDBase 原生提供**声明式企业数据本体**、**动力层 `ActionType` + 审批写回**、**增量游标企业数据源连接器**、**OSP/PSP 行列动态安全**、**Ontology-as-MCP & 强类型 OSDK**、**`fdbase eval` 沙箱评测**，以及**零 Fork 的 Ed25519 签名 `.fdbpkg` 行业精装交付**（顶层 RFC 7396 **L5 Tenant Overlay** 永不覆盖客户软装）。

---

## 双模式拼装与 4 套官方声明式预制组合（`ADR-0014`）

FDBase 严守 [ADR-0005](docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md) 四物种物理正交边界（**代码插件 / 业务模板 / 主题白标 / 无头换壳**）。`fdbase/registry` 中的预制组合（Preset）均为纯声明式签名清单指针，由控制面按 Kahn 拓扑序自动装配，装后各模块与插件依然完全解耦、独立可控：

| 预制组合 ID | 默认模式 | 适用场景 | 预装核心模块、插件与业务模板 |
| :--- | :--- | :--- | :--- |
| **`personal-ai-starter`** | `opc` *(个人模式)* | 个人知识管理、研究者与极简 AI 助手用户 | 内置：`kb`、`tables`、`dev-studio` · 关闭全部团队协作噪音 · 主题：`tone-light` |
| **`personal-workspace`** | `opc` *(个人模式)* | 独立开发者与全能个人创作者 | 内置：`kb`、`tables`、`workflows`、`dev-studio`、`git-kb` · 外置插件：`ext-office-tools` |
| **`enterprise-collab-suite`** | `enterprise` *(企业模式)* | 希望一站式私有化部署 AI 协作台的团队 | 内置：`kb`、`tables`、`collab`、`workflows`、`channels`、`dev-studio` · 4 款 `workspace-suite` 办公边车（`workspace-hub-chat`、`workspace-calendar`、`workspace-meetings`、`workspace-projects`）+ `ext-approval-flow`、`ext-pm` · 模板：`project-delivery-starter` |
| **`enterprise-ontology-fde`** | `enterprise` *(企业模式)* | 企业数据架构师与 FDE 前线交付团队 | 内置：`ontology`、`connectors`、`workflows`、`kb`、`tables`、`collab`、`dev-studio`、`git-kb`、`kb-connectors` · 插件：`ext-erp-sync` · 模板：`ontology-trade-starter` |

> **运行期快照迁移**：支持通过 `GET/POST /api/v1/extensions/builtin/snapshot`（支持 `dry_run: true`）一键导出/恢复当前实例的 `mode`、`active_preset_id` 与内置模块启停快照（强守 `core_locked` 不可关闭、绝不删表）；既有 `FDBASE_PROFILE`（`base` / `fde` / `workspace` / `minimal` / `enterprise`）继续 100% 向后兼容。

---

## 企业级高阶支柱（Open Enterprise Ontology & FDE 交付引擎）

| 核心支柱 | 开箱即用的企业级硬核能力 |
| :--- | :--- |
| **1. 声明式企业数据本体（`fdbase.ontology/v1`）** | 将**原生 PG17 结构化表**（不可变 `fld_*` 键、乐观锁与单元格血缘）、**非结构化 VFS 资产**（合同 PDF/图纸 `fdb://` 零搬迁直连）与**外部 ERP 投影**统一建模为强类型 `ObjectType`、`LinkType`（`1:1`/`1:N`/`M:N`）与多态 `Interface`。 |
| **2. 动力层 `ActionType` + L1 HITL 人工审批** | 彻底终结 AI 裸写 SQL。所有数据变更经由 `expr` 安全沙箱前置校验 → Dry-Run 暂存 Diff → 条件触发 **L1 HITL 审批总闸**（`requireApprovalWhen`）→ 原子提交 → 外部写回 Outbox + CloudEvents + 不可篡改审计全链路。 |
| **3. 企业数据源连接器（`fdbase.connector/v1`）** | 采用**增量游标物化投影**架构（绝不用脆弱的实时 FDW 跨网 JOIN 拖垮主站），每条投影数据强制保留 `source_system`/`source_pk`/`synced_at` 血缘；内置纯 Go 驱动（`postgres`、带 SSRF 防护的 `rest_api`、`mock_erp`），并支持经 `ext/wire` v2 接入金蝶/用友/SAP 边车（`connector.sync_batch` + 审批门控 `connector.writeback`）。 |
| **4. 动态安全层（OSP 行级谓词 + PSP 字段掩码）** | 在 Space ACL 之上，将 **OSP 行级过滤**编译为绑定 `Principal.Attrs` 的参数化 SQL 谓词，并在 REST 序列化与 MCP 工具返回前执行 **PSP 字段掩码**（对非授权角色与 AI Agent 自动剥离底价与授信额度，彻底防 Prompt Injection 套底价）。 |
| **5. Ontology-as-MCP、强类型 OSDK & `fdbase eval`** | 本体命名空间激活后自动向 Streamable HTTP MCP 注册强类型语义查询、关系遍历与受控 Action 工具（卸载时 Cordis LIFO 零残留回收）；一条 `fdbase ontology codegen --lang ts\|python\|go` 生成零依赖业务 SDK，上线前可用 `fdbase eval run` 在临时 PG17 沙箱跑通 AI 准确率与零越权回归。 |
| **6. 零 Fork `.fdbpkg` 精装交付 × L5 客户软装保护** | FDE 团队无需修改或重编译 `fdbased`，在独立仓库打包 Ed25519 签名的 `.fdbpkg` 行业精装包即可离线气隙交付；客户入住后的字段扩展与审批阈值微调锁在顶层 RFC 7396 **L5 Tenant Overlay** 中，升版与回滚永不覆盖客户软装。 |

---

## 一份 `ontology.yaml`，驱动 5 大消费面

```yaml
schemaVersion: fdbase.ontology/v1
namespace: foreign_trade

objectTypes:
  - id: customer
    displayName: { en: Customer, zh-CN: 客户 }
    backing:
      kind: external_projection
      connector: erp_mysql_prod
      sourceTable: crm_customers
      syncMode: incremental_cursor
      cursorColumn: updated_at
    primaryKey: fld_cust_id
    properties:
      - { key: fld_cust_id, type: text, required: true, indexed: true }
      - { key: fld_company_name, type: text, required: true }
      - { key: fld_credit_limit, type: currency, sensitivity: restricted }

  - id: order
    displayName: { en: Sales Order, zh-CN: 外贸订单 }
    backing: { kind: native_table, tableSlug: ft_orders }
    primaryKey: fld_order_no
    properties:
      - { key: fld_order_no, type: text, required: true, indexed: true }
      - { key: fld_region, type: single_select, indexed: true }
      - { key: fld_discount_pct, type: percent }
      - { key: fld_cost_price, type: currency, sensitivity: confidential }
    policies:
      rowFilter: "principal.role == 'admin' || object.fld_region in principal.attrs.regions"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role in ['admin', 'finance_director']"

actionTypes:
  - id: request_special_discount
    riskLevel: L2
    parameters:
      - { name: order_id, type: object_ref, objectType: order, required: true }
      - { name: new_discount_pct, type: percent, required: true }
    validations:
      - expr: "params.new_discount_pct >= 0 && params.new_discount_pct <= 0.35"
        message: "单笔特批折扣不得超过 35%"
    hitl:
      requireApprovalWhen: "params.new_discount_pct > 0.10"
      approverRoles: ["sales_director", "admin"]
    effects:
      - kind: mutate_object
        target: order_id
        patch: { fld_discount_pct: "{{params.new_discount_pct}}" }
      - kind: connector_writeback
        connector: erp_mysql_prod
        operation: update_order_discount
```

```bash
# 1. 静态合规验房（语义/动力校验 + OSP/PSP 安全子集检查 + 防密钥泄漏）
fdbase-conformance ontology ontology.yaml

# 2. 生成零外部依赖强类型 OSDK（TypeScript / Python / Go）
fdbase ontology codegen ontology.yaml --lang ts --out ./generated/sdk

# 3. 沙箱回归评测 AI 检索准确度、HITL 审批触发与 OSP/PSP 零越权
fdbase eval run evals/trade-eval.yaml --ontology ontology.yaml
```

---

## 四层模块化工程架构

完整三层自由度边界、双模式裁决、L4 精装交付规范与决策总账见 **[《顶层系统架构总纲》](docs/ARCHITECTURE.md)**、**[《ADR-0014 双模式模块化底座》](docs/adr/ADR-0014-dual-mode-modular-ai-base.md)**、**[《Layer 4 精装房工程标准》](docs/FITOUT_STANDARD.md)** 与 **[《架构决策总账》](docs/DECISIONS.md)**。

```mermaid
flowchart TB
    subgraph L4["第四层 · 声明式预制组合、外置办公套件与 FDE 行业精装（.fdbpkg + L5 客户软装永不覆盖）"]
        direction LR
        Workspace["外置办公协作套件（fdbase/workspace-suite · 4 个边车）<br/>Hub 对话 · 日历 · AI 会议 · 项目空间 · 全渠道 IM · Desktop / 原生 iOS &amp; Android"]
        FitOuts["声明式预制组合与 FDE 行业精装包（.fdbpkg）<br/>4 套官方 Preset · ontology.yaml · evals/*.yaml · L1 Tone IR 作战面板 · app_&lt;slug&gt; 边车"]
    end

    subgraph L3["第三层 · 12 块内置核心 L3 模块与单一全量懒加载 Web Studio（运行期热启停 · 绝不 DROP TABLE）"]
        direction LR
        Engines["12 块核心内置 L3 模块（instance_plugin_states）<br/>kb · tables · ontology · connectors · collab · dev-studio<br/>workflows · git-kb · kb-connectors · channels · ext-refinery · rag-pgvector"]
        Studio["FDBase Web Studio 壳层（React 19 · Tone UI v1.3 · 主包 ≤ 200 KB gzip · 12 槽位全激活）<br/>个人安静壳 &harr; 企业控制台 · 统一扩展与预制组合中心 · 本体与 MCP 调试台"]
    end

    subgraph L2["第二层 · 锁死协议总线与双监督器运行时（1 套标准协议 · 100% 放开实现与语言）"]
        Proto["pkg/extsdk SSOT：fdb:// · ManifestV2 · fdbase.ontology/v1 · fdbase.connector/v1 · 14 块 Tone IR<br/>Cordis Container/Scope（LIFO）· ext/wire v2（WS/UDS/HTTP）· fdbase-plugin-supervisor（UID 10002）· fdbase-conformance"]
    end

    subgraph L1["第一层 · 锁死稳固安全微核（0% 替换自由 · 不可绕过承重墙）"]
        Core["标准 PostgreSQL 17（双 DSN · 零 pgvector 硬依赖）· 标准 S3 BlobStore（RustFS 或 local）+ os.Root<br/>Auth/RBAC/OIDC（个人 opc &harr; 企业）· Space ACL · .master.key 保险箱 · 双 UID 10001/10002 · netsec 防 SSRF<br/>LLM 网关（RunToken/local_only/预算）· HITL 审批总闸 · 不可篡改审计 · Ed25519 签名更新"]
    end

    L4 --> L3
    L3 --> L2
    L2 --> L1
```

---

## 实机界面预览

### FDBase Studio、治理控制面与模块化数据引擎

<table>
  <tr>
    <td width="50%" valign="top">
      <img alt="FDBase Studio MCP 与 OpenAPI 调试台" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/devstudio-mcp-light.webp" width="100%">
      <p align="center"><strong>FDBase Studio · MCP &amp; OpenAPI 调试台</strong><br /><sub>在线试跑本体 MCP 工具与 REST 接口，一键复制 OSDK、cURL 与 <code>mcp.json</code>。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="待我拍板风险审批台" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/approvals-workbench-light.webp" width="100%">
      <p align="center"><strong>待我拍板（L1 HITL 审批总闸）</strong><br /><sub>按风险等级排队审阅 Kinetic Action 变更前后 Diff 与完整审计时间线。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="结构化数据引擎表格视图" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/tables-grid-light.webp" width="100%">
      <p align="center"><strong>结构化数据引擎 · 表格视图</strong><br /><sub>强类型 <code>fld_*</code> 逻辑字段、单元格血缘、乐观锁与暂存 Diff 核验。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="可视化自动流程画布" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/workflows-canvas-light.webp" width="100%">
      <p align="center"><strong>可视化自动流程画布</strong><br /><sub>串联 CloudEvents 领域事件、Ontology 动作、审批门禁与 Dry-Run 预演。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="老板看板" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/dashboard-exec-light.webp" width="100%">
      <p align="center"><strong>治理与成本看板（Executive Cockpit）</strong><br /><sub>全员 Token 账本、本地算力分流、审批响应耗时与自动化执行遥测。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="系统设置与品牌主题" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/settings-control-plane-light.webp" width="100%">
      <p align="center"><strong>系统控制面与品牌主题配置</strong><br /><sub>健康遥测、多模型网关路由、OIDC/RBAC 与零闪烁 <code>brand.json</code> 主题定制（商业去标白标需授权）。</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>展开查看外置办公协作套件（<code>fdbase/workspace-suite</code>）与移动端 PWA</strong></summary>
  <br />
  <table>
    <tr>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
          <img alt="AI 员工工作台" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI 员工对话工作台（<code>workspace-hub-chat</code>）</strong></p>
      </td>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp">
          <img alt="AI 会议中心" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI 会议中心（<code>workspace-meetings</code>）</strong></p>
      </td>
    </tr>
    <tr>
      <td width="50%" valign="top">
        <img alt="看板视图" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/tables-kanban-light.webp" width="100%">
        <p align="center"><strong>多维表看板视图</strong></p>
      </td>
      <td width="50%" valign="top">
        <img alt="项目空间" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/projects-space-light.webp" width="100%">
        <p align="center"><strong>项目空间（<code>workspace-projects</code>）</strong></p>
      </td>
    </tr>
  </table>
  <div align="center">
    <img alt="FDBase 移动端 PWA" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/mobile-showcase-390.webp" width="320">
    <p><sub>免安装应用商店，支持动态外置插件底栏，手机浏览器随时拍板审批与查阅业务记录。</sub></p>
  </div>
</details>

---

## 快速开始（Quick Start）

### 方式一：个人 1 分钟极速上手（Mac / Windows / NAS / 2C4G · 零 RustFS 开销）

```bash
# 最快：一条 CLI 命令自动生成 0600 随机密钥 .env 并拉起个人轻量底座
fdbase local up
fdbase local status
fdbase local down      # 安全停止容器，默认保留全部业务数据卷

# 或直接使用 Docker / OrbStack / Podman 启动个人轻量 Compose：
POSTGRES_PASSWORD="$(openssl rand -hex 32)" \
  docker compose -f deploy/compose/docker-compose.personal.yml up -d
```

启动后访问 **`http://127.0.0.1:8080`**，首次空库自动进入 `/setup`：自选 **个人模式** 或 **企业模式**、一键装配 **4 套官方预制组合**，内置零 API Key 沙盒与国内外大模型预设。

### 方式二：全功能与企业级 Docker Compose（含 RustFS S3、`fdbase-plugin-supervisor` 与可选 `workspace-suite`）

```bash
git clone https://github.com/fdbase/fdbase.git
cd fdbase
cp .env.example .env
make docker-up
# 可选：按需拉起 4 个外置办公协作边车（hub-chat / calendar / meetings / projects）
# docker compose --profile workspace up -d
```

OpenAPI 3.1 交互文档位于 `http://localhost:8080/docs` 与 `/openapi.json`。

### 方式三：源码本地开发（PG17 容器化 + 业务原生跑）

**环境要求**：Go `1.26+`、Node.js `22 LTS`、pnpm `12+`、Docker（仅用于启动标准 PostgreSQL 17）。

```bash
make env-up            # 启动 PG17（绑定 127.0.0.1:5435）
pnpm --dir web install # 安装前端依赖
make dev-server        # 启动 Go 控制面（:8080，自动执行迁移）
make dev-web           # 启动 Vite 开发服（:5173 代理 :8080）
```

### 方式四：Ontology CLI、OSDK 代码生成与 Streamable HTTP MCP

```bash
# 纯 HTTP 零 DB 静态 CLI（超 12 KB 自动落盘，命中 HITL 审批返回退出码 10）
fdbase auth login --server https://fdbase.example.com
fdbase ontology validate ontology.yaml
fdbase ontology apply ontology.yaml --space trade
fdbase ontology codegen ontology.yaml --lang ts --out ./sdk
fdbase eval run evals/trade-eval.yaml --ontology ontology.yaml

# 原生 Streamable HTTP MCP 端点（直连 Claude Desktop / Cursor / Windsurf / Codex）
# https://fdbase.example.com/api/v1/mcp
```

---

## 个人与企业全形态部署矩阵 + 边缘与多端客户端

FDBase 坚持**彻底解耦 Docker** 且**严禁在桌面端内嵌 PostgreSQL**，同一静态 Go 内核（`CGO_ENABLED=0`）+ 标准 PG17 + 标准 S3（`local` 或 RustFS/S3）同源产出全部交付形态：

| 交付形态 | 适用场景 | 入口配置 / 文档 |
| :--- | :--- | :--- |
| **个人轻量 Compose & CLI** | Mac、Windows、NAS、2C4G 轻量主机（`postgres:17` + `fdbase` + `local` 存储，零 RustFS） | [`deploy/compose/docker-compose.personal.yml`](deploy/compose/docker-compose.personal.yml) · `fdbase local up` |
| **企业 Compose & 应用商店** | 单机服务器、1Panel / CasaOS 一键装，独立 `fdbase-plugin-supervisor`，可选 `--profile workspace` / `channels` / `refinery` / `observability` / `ha` | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux 裸机 `systemd` + Pigsty** | 脱离容器的生产宿主机，双 UID 隔离（`10001`/`10002`）、`fdbase-plugin-supervisor.service` 与外置 Pigsty PG17 高可用 | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | 云原生不可变容器、无状态多副本 HPA、Ingress 与外置双 DSN PG17 | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM 软硬一体机（Cloud-init）** | Debian 12 / Ubuntu 24.04 气隙一体机镜像，首次开机生成唯一 `.master.key` 并注入白标 `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Node / Edge（Rust）** | 面向 FDE 现场的无头边缘数据与算力桥接节点 `fdbase-node` + 4 协议本地 Agent Harness | [`fdbase/desktop`（`edge/`）](https://github.com/fdbase/desktop/tree/main/edge) |
| **FDBase Desktop（可选安全壳）** | 超薄防 RCE Electron 多服壳（`< 3,000 LOC`，首屏三入口个人开箱引导，零内嵌 PG17） | [`fdbase/desktop`](https://github.com/fdbase/desktop) |
| **FDBase iOS & Android（纯原生）** | 纯原生 Swift 6（SwiftUI）与 Kotlin 2（Jetpack Compose）客户端，内置 Tone UI v1.3、14 块 / 9 图表 L1 Tone IR 与动态外置插件入口 | [`fdbase/ios`](https://github.com/fdbase/ios) · [`fdbase/android`](https://github.com/fdbase/android) |

### 多仓开源生态矩阵（`github.com/fdbase`）

| 开源仓库 | 定位与核心产物 |
| :--- | :--- |
| **`fdbase/fdbase`** *（本仓）* | 核心服务端、L1/L2 协议、12 块内置核心 L3 模块、单一全量懒加载 Web Studio（12 槽位全激活）、`fdbase-plugin-supervisor`、`server/pkg/extsdk`、TS/Python Wire SDK、移动端契约真源（`docs/contracts/mobile/`）与 `fdbase-conformance` |
| [`fdbase/workspace-suite`](https://github.com/fdbase/workspace-suite) | 4 个外置办公协作边车插件（`workspace-hub-chat`、`workspace-calendar`、`workspace-meetings`、`workspace-projects`），支持 `ext/wire` v2、`app_<slug>` Schema 隔离与移动端 L1 降级 |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | 跨平台轻量 Electron 安全壳（`< 3,000 LOC`，个人本机引导与局域网 mDNS）+ 原生 Rust `edge/` 守护进程 |
| [`fdbase/ios`](https://github.com/fdbase/ios) | 纯原生 iOS（Swift 6 + SwiftUI）客户端，内置 14 块 / 9 图表 L1 Tone IR 与 GRDB 离线缓存 |
| [`fdbase/android`](https://github.com/fdbase/android) | 纯原生 Android（Kotlin 2 + Jetpack Compose）客户端，内置 14 块 / 9 图表 L1 Tone IR 与 Room 离线缓存 |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | 官方云端代码插件：7 条全渠道 IM 通道（`channel-bundle`）、3 款知识库连接器（飞书 / Notion / Confluence）、办公文档工具、ERP 同步与项目管理插件 |
| [`fdbase/templates`](https://github.com/fdbase/templates) | Gold 认证零代码业务模板与纯 JSON OKLCH Tone UI v1.3 主题 |
| [`fdbase/registry`](https://github.com/fdbase/registry) | Ed25519 签名分发目录与 4 套声明式 `presets/`，发布 `https://fdbase.com/registry/index.json`（+ `.sig`），支持私有镜像与气隙离线 |
| [`fdbase/site`](https://github.com/fdbase/site) | 官方网站（`https://fdbase.com`）与 Cloudflare R2 边缘分发网关（`fdbase.com/releases/*` 与 `fdbase.com/registry/*`） |

---

## 工程标准与自动化一致性认证

| 维度 | 强制工程标准 | 真源路径 |
| :--- | :--- | :--- |
| **静态 Go 二进制矩阵** | `fdbased`（声明式薄壳 + `--agent-supervisor` / 插件监督器）、`fdbase` CLI（含 `local up\|status\|down`）、`fdbase-conformance`、`fdbase-updater` | [`server/cmd/`](server/cmd/) · [`fdbase/plugins`](https://github.com/fdbase/plugins) |
| **L1–L4 架构边界棘轮** | **9 条 Go AST 单向依赖守卫** + **零跨模块 SQL / 外键静态检查** | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **自动化验房认证** | 5 大验房套件：`host`、`manifest`、`fitout`（Gold/Silver）、`openapi` 与 **`ontology`** | [`server/cmd/fdbase-conformance/`](server/cmd/fdbase-conformance/) |
| **前端体积与 HCI v2.0** | React 19 + Tone UI v1.3（`@base-ui/react` + Tailwind v4）· 单一全量懒加载主包 gzip `≤ 200 KB` · 12/12 标准槽位全激活 | [`web/`](web/) |
| **双监督器零信任隔离** | 非 root UID `10001`（独占 `0600 .master.key`）+ UID `10002`（纯内网 `fdbase-agent-supervisor` 与 `fdbase-plugin-supervisor` `role_app_<slug>` + `netsec`）+ `cap_drop: [ALL]` | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **高可用与离线供应链** | PG17 `LISTEN/NOTIFY` 控制总线 + 双层 Ed25519 签名 `.fdbpkg`、预制组合与升级控制面 | [`server/internal/platform/ha/`](server/internal/platform/ha/) · [`docs/FITOUT_STANDARD.md`](docs/FITOUT_STANDARD.md) |

<p align="center">
  <a href="brand/BRAND_GUIDELINES.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="brand/badge-fdbase-compatible-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="brand/badge-fdbase-compatible-light.svg">
      <img alt="FDBase Compatible" src="brand/badge-fdbase-compatible-light.svg" height="36">
    </picture>
  </a>
  &nbsp;&nbsp;
  <a href="plugins/README.md">
    <img alt="Works with FDBase — Gold" src="brand/badge-works-with-fdbase-gold.svg" height="36">
  </a>
</p>

---

## 文档导航与本地校验

| 文档 | 内容说明 |
| :--- | :--- |
| [ADR-0014](docs/adr/ADR-0014-dual-mode-modular-ai-base.md) | **双模式模块化 AI-Native 底座**：个人/企业双模式、4 套预制组合、`fdbase-plugin-supervisor` 与热启停架构 |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | **顶层系统架构总纲**：L1–L5 自由度边界、开源企业数据本体与四层能力归位 |
| [FITOUT_STANDARD.md](docs/FITOUT_STANDARD.md) | **Layer 4 精装房工程标准**：确定性 `.fdbpkg` 离线验签、Dry-Run Diff 与 L5 软装永不覆盖 |
| [DECISIONS.md](docs/DECISIONS.md) | Append-Only 架构决策总账与深度 ADR 目录 |
| [PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) | 开放插件协议（`fdb://`、`ManifestV2`、`ext/wire` v2、12 标准槽位、Tone IR 与 Cordis `Scope`） |
| [plugins/README.md](plugins/README.md) | 官方插件、Tier C 进程外边车与 Gold 认证声明式精装样板包 |
| [DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) | 本机开发调试、CI 门禁与四态发版 SOP |
| [UPDATE_AND_RELEASE_ARCHITECTURE.md](docs/UPDATE_AND_RELEASE_ARCHITECTURE.md) | 双层 Ed25519 签名发行控制面、`fdbase-updater` 与离线升级架构 |
| [AGENTS.md](AGENTS.md) | 面向人类与 AI 编程助手的强制基础设施红线与工程宪法 |
| [docs/openapi.json](docs/openapi.json) | 由 `make openapi` 自动导出的 OpenAPI 3.1.0 接口契约 |

```bash
make check            # 文档门禁 + Go 静态检查/单测 + 9 条 AST 边界守卫 + SQL 归属 + Web 门禁
make build            # 构建前端生产包 + 全部静态 Go 二进制
make conformance      # 校验官方插件清单、精装包与本体 Schema（Gold 认证）
make verify-deploy    # 校验 Compose / 应用商店模板 / systemd (--dry-run) / Helm Chart
```

---

## Star History

<a href="https://www.star-history.com/#fdbase/fdbase&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=fdbase/fdbase&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=fdbase/fdbase&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=fdbase/fdbase&type=Date" width="100%" />
  </picture>
</a>

---

## 参与贡献与开源协议

- 提交 PR 前请先阅读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、[AGENTS.md](AGENTS.md) 与 [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md)，并跑绿 `make check`，前往 [Issues](https://github.com/fdbase/fdbase/issues) 或 [Pull Requests](https://github.com/fdbase/fdbase/pulls) 参与共建。
- 本项目版权与商标归属**宁波星核创智科技有限公司**，基于 **[FDBase 开源许可协议](LICENSE)**（Apache License 2.0 附加商业条款）发布：个人学习、单一企业/组织内部私有化自用，以及保留官方品牌标识的单客户部署与行业定制服务均永久免费；去除/替换官方界面品牌标识（商业白标）、提供多租户 SaaS/云托管或竞品化/OEM 打包转售须获取 [商业授权](COMMERCIAL_LICENSE.md)。
- 官方扩展 SDK（[`server/pkg/extsdk`](server/pkg/extsdk/LICENSE)、[`sdk/ts`](sdk/ts/LICENSE)、[`sdk/python`](sdk/python/LICENSE)）保持纯 **Apache-2.0** 协议，外部插件与行业模板可自由开源或闭源商用；商标规则见 [TRADEMARK.md](TRADEMARK.md)，第三方声明见 [NOTICE](NOTICE)。

<div align="center">
  <br />
  <p>由 <a href="https://github.com/realchendahuang"><strong>陈大黄 (realchendahuang)</strong></a> 用心打造。</p>
  <p>如果 FDBase 帮到了你或你的团队，欢迎顺手点一个 <strong>&#11088; Star</strong> 支持开源！</p>
</div>
