<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-light.svg" height="60">
  </picture>
</a>

<h3>FDE 行业的 Supabase · 开源企业级数据本体与行动基座</h3>

<p>
  <strong>开源企业数据本体（Open Enterprise Ontology &times; Supabase 极简哲学） &times; 极薄零信任安全微核 &times; 零 Fork 签名精装交付（<code>.fdbpkg</code>）</strong>
  <br />
  声明式本体（<code>ObjectType</code> / <code>LinkType</code> / <code>Interface</code>） &middot; 动力层 <code>ActionType</code> + L1 HITL 审批 &middot; 企业数据源连接器 &middot; OSP/PSP 行列动态安全 &middot; Ontology-as-MCP &amp; 强类型 OSDK &middot; <code>fdbase eval</code> 沙箱评测
  <br />
  FDBase 开源协议（Apache-2.0 附加商业条款） &middot; 单企业私有化免费自用 &middot; 单静态 Go 二进制 + 标准 PostgreSQL 17 + 标准 S3 &middot; 512&nbsp;MB 内存即可运行
</p>

<p>
  <a href="https://fdbase.com"><strong>官方网站</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE 课程中心</strong></a> &middot;
  <a href="https://github.com/fdbase"><strong>七仓开源生态</strong></a> &middot;
  <a href="docs/EXTENSION_STANDARD.md"><strong>扩展开发标准</strong></a> &middot;
  <a href="docs/ARCHITECTURE.md"><strong>顶层系统架构</strong></a> &middot;
  <a href="docs/FITOUT_STANDARD.md"><strong>精装交付标准</strong></a> &middot;
  <a href="docs/PLUGIN_ARCHITECTURE.md"><strong>插件协议宪法</strong></a> &middot;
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
  <img src="https://img.shields.io/badge/Ontology-fdbase.ontology%2Fv1-09090b?style=flat-square" alt="fdbase.ontology/v1">
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-09090b?style=flat-square" alt="Streamable HTTP MCP">
  <a href="COMMERCIAL_LICENSE.md"><img src="https://img.shields.io/badge/Commercial%20License-白标与多租户授权-006fca?style=flat-square" alt="商业授权说明"></a>
</p>

<br />

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
    <img alt="FDBase 开源企业级数据本体与行动基座实机截图" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

<p><em>自动跟随系统深/浅色主题 — 原生 AI 员工运行于受治理的企业数据本体、结构化表、合同文件与 HITL 审批门禁之上。</em></p>

</div>

---

## 什么是 FDBase？

**FDBase** 是面向 **FDE（Forward Deployed Engineering，前线交付工程）与企业 AI 时代** 的开源企业级数据与行动基座——用 **Supabase 的「标准 PostgreSQL 17 极简开发者哲学」** 落地 **Palantir Foundry 的「企业数据本体与受控行动模型」**，并焊死一层**不可绕过的 AI 零信任安全微核**。

企业 AI 落地真正的卡点从来不是模型不够聪明，而是核心业务数据散落在存量 ERP、SQL 库、合同 PDF 与电子表格中，缺乏统一的行列权限边界、安全的业务写回通道、以及“不 Fork 主干就能交付垂直行业方案”的交付体系。

FDBase 用 **1 个静态 Go 1.26+ 二进制（512 MB 内存起步）+ 1 个标准 PostgreSQL 17 + 1 个标准 S3（默认 RustFS 或本地盘）** 彻底解决这一难题——**零 Neo4j、零 Spark/Kafka、零厂商锁定**：

- **一份 `ontology.yaml`，同时驱动 5 大消费面**：声明一次 `ObjectType`、`LinkType`、`Interface`、OSP/PSP 动态安全策略与 Kinetic `ActionType`，即可自动生成统一 REST 查询 API、**Ontology-as-MCP** AI 工具集、零依赖强类型 **OSDK（TS / Python / Go）**、**L1 Tone IR 声明式作战面板（开源版 Workshop）**，以及 **`fdbase eval`** 沙箱回归评测。
- **不可绕过的 L1 零信任安全微核**：Auth/RBAC/OIDC（含 `Principal.Attrs` ABAC 属性信封）、Space ACL、零暴露主密钥保险箱（`0600 .master.key`）、双 UID 进程隔离（`10001`/`10002`）、`netsec` 防 SSRF 出网白名单、LLM 网关（`RunToken`/`local_only`/预算熔断）、持久化 HITL 审批总闸（CLI 退出码 `10`）、不可篡改审计账本与双层 Ed25519 签名更新全部锁死在第一层，任何插件与 AI Agent 绝不可绕过。
- **零 Fork 签名精装交付（`.fdbpkg`）× L5 客户软装永不覆盖**：FDE 团队无需修改或重编译 `fdbased`，在独立仓库打包 Ed25519 签名的 `.fdbpkg` 行业精装包即可离线气隙交付；客户入住后的字段扩展与审批阈值微调保存在顶层 RFC 7396 **L5 Tenant Overlay** 中，精装升版与一键回滚**永不覆盖客户软装、绝不 `DROP TABLE`**。
- **先做极简纯粹的数据基座，办公套件按需选装**：提供 **`base`**（纯数据本体与治理 Studio）、**`fde`**（FDE 精装与自动化交付底座）、**`workspace`**（可选电池全包办公套件）三档渐进 Profile。

---

## v0.9.0 六大核心支柱（开源企业数据本体与行动基座）

| 核心支柱 | 开箱即用的硬核能力 |
| :--- | :--- |
| **1. 声明式企业数据本体（`fdbase.ontology/v1`）** | 将**原生 PG17 结构化表**（不可变 `fld_*` 键、乐观锁与单元格血缘）、**非结构化 VFS 资产**（合同 PDF/图纸 `fdb://` 零搬迁直连）与**外部 ERP 投影**统一建模为强类型 `ObjectType`、`LinkType`（`1:1`/`1:N`/`M:N`）与多态 `Interface`。 |
| **2. 动力层 `ActionType` + L1 HITL 人工审批** | 彻底终结 AI 裸写 SQL。所有数据变更经由 `expr` 安全沙箱前置校验 → Dry-Run 暂存 Diff → 条件触发 **L1 HITL 审批总闸**（`requireApprovalWhen`）→ 原子提交 → 外部写回 Outbox + CloudEvents + 不可篡改审计全链路。 |
| **3. 企业数据源连接器（`fdbase.connector/v1`）** | 对标 Palantir OSv2 的**增量游标物化投影**架构（绝不用脆弱的实时 FDW 跨网 JOIN 拖垮主站），每条投影数据强制保留 `source_system`/`source_pk`/`synced_at` 血缘；内置纯 Go 驱动（`postgres`、带 SSRF 防护的 `rest_api`、`mock_erp`），并支持经 `ext/wire` v2 接入金蝶/用友/SAP Sidecar（`connector.sync_batch` + 审批门控 `connector.writeback`）。 |
| **4. 动态安全层（OSP 行级谓词 + PSP 字段掩码）** | 在 Space ACL 之上，将 **OSP 行级过滤**编译为绑定 `Principal.Attrs` 的参数化 SQL 谓词，并在 REST 序列化与 MCP 工具返回前执行 **PSP 字段掩码**（如对非财务角色与 AI Agent 自动剥离底价与授信额度，彻底防 Prompt Injection 套底价）。 |
| **5. Ontology-as-MCP & 强类型 OSDK 代码生成** | 本体命名空间激活后自动向 Streamable HTTP MCP 注册强类型语义查询、关系遍历与受控 Action 工具（卸载时 Cordis LIFO 零残留回收）；一条 `fdbase ontology codegen --lang ts\|python\|go` 即可生成零外部依赖的客户专属业务 SDK。 |
| **6. 沙箱 AI 回归评测（`fdbase eval`）** | 基于 `testkernel` 独立临时 PG17 沙箱，在交付上线前自动化回归检验 AI Agent 的对象检索准确率、校验规则拦截、条件 HITL 触发与 OSP/PSP 零越权泄漏，跑绿才准上线。 |

---

## 三档渐进 Profile（`base` · `fde` · `workspace`）

FDBase 将**企业级数据与行动基座**与**可选终端办公应用**彻底分家；既有 `minimal` 与 `enterprise` Profile 作为兼容别名 100% 保留。

| Profile（`FDBASE_PROFILE`） | 适用角色与心智对标 | 包含能力 |
| :--- | :--- | :--- |
| **`base`** *(纯数据与治理基座)* | 企业架构师、后端与 AI Agent 工程师（对标 Supabase Core + Studio） | L1 安全微核 + L2 协议总线 + **FDBase Studio** + 核心数据引擎（`ontology`、`connectors`、`tables`、`vfs`、`collab`、`devstudio`）+ Streamable HTTP MCP / OpenAPI 3.1 / CLI，零重型办公 UI 负担。 |
| **`fde`** *(FDE 精装交付底座)* | FDE 前线交付团队（对标轻量开源 Palantir Foundry） | `base` 全部能力 + `workflows` + 可选 `refinery`（OCR）/ `ragpgvector` / `gitkb` + **`.fdbpkg` 签名精装交付引擎** + `fdbase-node` 边缘桥接 + **L1 Tone IR 声明式作战台**。 |
| **`workspace`** *(可选办公套件)* | 希望零前端开发、一站式拎包入住的团队 | `fde` 全部能力 + 可选官方办公套件插件（**AI 员工工作台 Hub**、**AI 会议中心**、**项目空间**、**多 Agent 编排室**、重型看板/表单视图及全渠道 IM 插件）。 |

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

## 四层能力归位与工程架构

完整三层自由度边界、L4 精装交付规范与决策总账见 **[《顶层系统架构总纲》](docs/ARCHITECTURE.md)**、**[《Layer 4 精装房工程标准》](docs/FITOUT_STANDARD.md)** 与 **[《架构决策总账》](docs/DECISIONS.md)**。

```mermaid
flowchart TB
    subgraph L4["第四层 · 可选办公套件与 FDE 独立仓行业精装（.fdbpkg + L5 客户软装永不覆盖）"]
        direction LR
        Apps["可选官方办公套件（Profile: workspace · 战略冻结）<br/>Hub 对话 · AI 会议 · 项目空间 · AgentRooms · 全渠道 IM · Electron 薄壳"]
        FitOuts["FDE 独立仓行业精装包（.fdbpkg）<br/>ontology.yaml · evals/*.yaml · Tone IR 作战面板 · SKILL.md · app_&lt;slug&gt; 边车"]
    end

    subgraph L3["第三层 · 核心数据引擎与 FDBase Studio 控制面（Profile: base / fde · 零跨模块 SQL）"]
        direction LR
        Engines["核心企业数据与行动引擎<br/>modules/ontology（查询 · OSP/PSP · ActionType · MCP）· modules/connectors（物化投影 · 写回 Outbox）<br/>tables · vfs(kb) · collab · workflows · 可选数据增强：refinery · ragpgvector · gitkb"]
        Studio["FDBase Studio 控制台（React 19 · Tone UI v1.3 · 主包 ≤ 200 KB gzip）<br/>本体浏览器 · 动作与审批台 · 连接器与血缘 · HITL 审批队 · 审计 · MCP 调试台"]
    end

    subgraph L2["第二层 · 锁死协议与运行时总线（1 套标准协议 · 100% 放开实现与语言）"]
        Proto["pkg/extsdk SSOT：fdb:// · ManifestV2 · fdbase.ontology/v1 · fdbase.connector/v1 · Tone IR（ontology:// &amp; action://）<br/>Cordis Container/Scope（LIFO 回收）· ext/wire v2（WS/UDS/Streamable HTTP）· ext/fitout &amp; ext/overlay · OpenAPI 3.1 · fdbase-conformance"]
    end

    subgraph L1["第一层 · 锁死稳固安全微核（0% 替换自由 · 不可绕过承重墙）"]
        Core["标准 PostgreSQL 17（双 DSN · 零 pgvector 硬依赖）· 标准 S3 BlobStore（默认 RustFS / local）+ os.Root<br/>Auth/RBAC/OIDC（Principal.Attrs）· Space ACL · .master.key 保险箱 · 双 UID 10001/10002 · netsec 防 SSRF<br/>LLM 网关（RunToken/local_only/预算）· HITL 审批总闸 · 不可篡改审计 · Ed25519 签名更新"]
    end

    L4 --> L3
    L3 --> L2
    L2 --> L1
```

---

## 实机界面预览

### FDBase Studio、治理控制面与数据引擎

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
  <summary><strong>展开查看可选办公套件与移动端 PWA（<code>FDBASE_PROFILE=workspace</code>）</strong></summary>
  <br />
  <table>
    <tr>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
          <img alt="AI 员工工作台" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI 员工对话工作台（可选 Workspace）</strong></p>
      </td>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp">
          <img alt="AI 会议中心" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI 会议中心（可选 Workspace）</strong></p>
      </td>
    </tr>
    <tr>
      <td width="50%" valign="top">
        <img alt="看板视图" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/tables-kanban-light.webp" width="100%">
        <p align="center"><strong>看板视图（可选 Workspace）</strong></p>
      </td>
      <td width="50%" valign="top">
        <img alt="项目空间" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/projects-space-light.webp" width="100%">
        <p align="center"><strong>项目空间与白盒记忆</strong></p>
      </td>
    </tr>
  </table>
  <div align="center">
    <img alt="FDBase 移动端 PWA" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/mobile-showcase-390.webp" width="320">
    <p><sub>免安装应用商店，手机浏览器随时拍板高风险审批与查阅业务记录。</sub></p>
  </div>
</details>

---

## 快速开始（Quick Start）

### 方式一：Docker Compose 一键启动（推荐，1 分钟跑起来）

```bash
git clone https://github.com/fdbase/fdbase.git
cd fdbase
cp .env.example .env
# 可选：通过 FDBASE_PROFILE=base | fde | workspace 按需选择底座档位
make docker-up
```

启动后访问 **`http://localhost:8080`**，首次空库自动进入 `/setup` 引导，内置零 API Key 沙盒与国内外大模型一键预设；OpenAPI 文档位于 `/docs` 与 `/openapi.json`。

### 方式二：源码本地开发（PG17 容器化 + 业务原生跑）

**环境要求**：Go `1.26+`、Node.js `22 LTS`、pnpm `12+`、Docker（仅用于启动标准 PostgreSQL 17）。

```bash
make env-up            # 启动 PG17（绑定 127.0.0.1:5435）
pnpm --dir web install # 安装前端依赖
make dev-server        # 启动 Go 控制面（:8080，自动执行迁移）
make dev-web           # 启动 Vite 开发服（:5173 代理 :8080）
```

### 方式三：Ontology CLI、OSDK 代码生成与 Streamable HTTP MCP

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

## 4 大生产交付形态 + 边缘算力节点与轻桌面壳

FDBase 坚持**彻底解耦 Docker** 且**严禁在桌面端内嵌 PostgreSQL**，同一静态 Go 内核（`CGO_ENABLED=0`）+ 标准 PG17 + 标准 S3 同源产出 4 种生产形态：

| 交付形态 | 适用场景 | 入口配置 / 文档 |
| :--- | :--- | :--- |
| **Docker Compose & 应用商店** | 单机服务器、NAS、1Panel / CasaOS 一键装，支持可选 `refinery` / `observability` / 双机 `ha` | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux 裸机 `systemd` + Pigsty** | 脱离容器的生产宿主机，双 UID 隔离（`10001`/`10002`）与外置 Pigsty PG17 高可用搭档 | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | 云原生无状态多副本部署、HPA 自动伸缩、Ingress 与外置双 DSN PG17 | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM 软硬一体机（Cloud-init）** | Debian 12 / Ubuntu 24.04 气隙一体机镜像，首次开机生成唯一 `.master.key` 并注入白标 `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Node / Edge（Rust）** | 面向 FDE 现场的无头边缘数据与算力桥接节点 `fdbase-node` + 4 协议本地 Agent Harness | [`fdbase/desktop`（`edge/`）](https://github.com/fdbase/desktop/tree/main/edge) |
| **FDBase Desktop（可选安全壳）** | 超薄防 RCE Electron 多服壳（`contextIsolation` + `sandbox` + OS 钥匙串，零内嵌 PG17） | [`fdbase/desktop`](https://github.com/fdbase/desktop) |
| **FDBase iOS（纯原生）** | 纯原生 iOS（Swift 6 + SwiftUI）客户端，内置 Tone UI v1.3、14 块 / 9 图表 L1 Tone IR 与 GRDB 离线缓存 | [`fdbase/ios`](https://github.com/fdbase/ios) |
| **FDBase Android（纯原生）** | 纯原生 Android（Kotlin 2 + Jetpack Compose）客户端，内置 Tone UI v1.3、14 块 / 9 图表 L1 Tone IR 与 Room 离线缓存 | [`fdbase/android`](https://github.com/fdbase/android) |

### 多仓开源生态矩阵（`github.com/fdbase`）

| 开源仓库 | 定位与核心产物 |
| :--- | :--- |
| **`fdbase/fdbase`** *（本仓）* | 核心服务端、L1/L2 协议、19 块内置 L3 模块、Web Studio、`server/pkg/extsdk@v0.8.0`、TS/Python Wire SDK、移动端契约真源（`docs/contracts/mobile/`）与 `fdbase-conformance` |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | 跨平台轻量 Electron 安全壳（`< 3,000 LOC`）+ 原生 Rust `edge/` 守护进程（严禁内嵌 PG17 / Docker） |
| [`fdbase/ios`](https://github.com/fdbase/ios) | 纯原生 iOS（Swift 6 + SwiftUI）客户端，内置 14 块 / 9 图表 L1 Tone IR |
| [`fdbase/android`](https://github.com/fdbase/android) | 纯原生 Android（Kotlin 2 + Jetpack Compose）客户端，内置 14 块 / 9 图表 L1 Tone IR |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | 10 款 Gold 认证云端代码插件（`v0.8.0`）：7 条全渠道 IM 通道（`channel-bundle`）+ 3 款知识库连接器（飞书 / Notion / Confluence） |
| [`fdbase/templates`](https://github.com/fdbase/templates) | 3 套 Gold 零代码业务模板（`v0.8.0`）+ 3 套纯 JSON OKLCH Tone UI v1.3 主题 |
| [`fdbase/registry`](https://github.com/fdbase/registry) | 17/17 Ed25519 签名分发目录，发布 `https://fdbase.com/registry/index.json`（+ `.sig`），支持私有镜像与气隙离线 |
| [`fdbase/site`](https://github.com/fdbase/site) | 官方网站（`https://fdbase.com`）与 Cloudflare R2 边缘分发网关（`fdbase.com/releases/*` 与 `fdbase.com/registry/*`） |

---

## 工程标准与自动化一致性认证

| 维度 | 强制工程标准 | 真源路径 |
| :--- | :--- | :--- |
| **静态 Go 二进制矩阵** | `fdbased`（362 行声明式薄壳）、`fdbase` CLI、`fdbase-conformance`、`fdbase-updater`（官方插件见 `fdbase/plugins`） | [`server/cmd/`](server/cmd/) · [`fdbase/plugins`](https://github.com/fdbase/plugins) |
| **L1–L4 架构边界棘轮** | **9 条 Go AST 单向依赖守卫** + **零跨模块 SQL / 外键静态检查** | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **自动化验房认证** | 5 大验房套件：`host`、`manifest`、`fitout`（Gold/Silver）、`openapi` 与 **`ontology`** | [`server/cmd/fdbase-conformance/`](server/cmd/fdbase-conformance/) |
| **前端体积与 HCI v2.0** | React 19 + Tone UI v1.3（`@base-ui/react` + Tailwind v4）· 主包 gzip `≤ 200 KB` | [`web/`](web/) |
| **零信任安全隔离** | 非 root UID `10001`（独占 `0600 .master.key`）+ 降权 `10002` + `cap_drop: [ALL]` + `netsec` 防 SSRF | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **高可用与离线供应链** | PG17 `LISTEN/NOTIFY` 控制总线 + 双层 Ed25519 签名 `.fdbpkg` 精装与升级控制面 | [`server/internal/platform/ha/`](server/internal/platform/ha/) · [`docs/FITOUT_STANDARD.md`](docs/FITOUT_STANDARD.md) |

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
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | **顶层系统架构总纲**：L1–L5 自由度边界、开源企业数据本体与四层能力归位 |
| [FITOUT_STANDARD.md](docs/FITOUT_STANDARD.md) | **Layer 4 精装房工程标准**：确定性 `.fdbpkg` 离线验签、Dry-Run Diff 与 L5 软装永不覆盖 |
| [DECISIONS.md](docs/DECISIONS.md) | Append-Only 架构决策总账与深度 ADR 目录 |
| [PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) | 开放插件协议（`fdb://`、`ManifestV2`、`ext/wire` v2、Tone IR 与 Cordis `Scope`） |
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
