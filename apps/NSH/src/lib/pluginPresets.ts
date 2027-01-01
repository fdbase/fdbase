/**
 * Curated presets for FDBase NSH Extension Store:
 * - One-click MCP Server connection presets (stdio & HTTP/SSE)
 * - Security-clean SKILL.md capsule templates (zero dangerous shell/injection patterns)
 * - Scenario-based AI Starter Bundles (Core modules + official FitOut templates)
 * - Official FitOut template manifest builders matching `plugins/templates/*.json`
 */
import type { LocaleId } from "./i18n";

export interface LocalizedCopy {
  en: string;
  "zh-CN": string;
}

/** Picks the localized string for the active NSH locale, falling back to English. */
export function pickPresetText(copy: LocalizedCopy, locale: LocaleId): string {
  return locale === "zh-CN" ? copy["zh-CN"] : copy.en;
}

export type McpTransportKind = "http" | "stdio";

export interface McpServerPreset {
  id: string;
  name: string;
  transport: McpTransportKind;
  endpointUrl?: string;
  command?: string;
  args?: string[];
  headersTemplate?: string;
  allowPrivate?: boolean;
  tagline: LocalizedCopy;
  setupHint: LocalizedCopy;
}

export const MCP_SERVER_PRESETS: readonly McpServerPreset[] = [
  {
    id: "github",
    name: "GitHub MCP",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    tagline: {
      en: "Search repositories, inspect pull requests, review diffs, and manage GitHub issues directly from FDBase.",
      "zh-CN": "在 FDBase 中直接检索仓库、审阅 Pull Request 差异并管理 GitHub Issue。",
    },
    setupHint: {
      en: "Requires Node.js (npx) and a GITHUB_PERSONAL_ACCESS_TOKEN environment variable with repo read/write scope.",
      "zh-CN": "需本机安装 Node.js (npx)，并配置具备仓库权限的 GITHUB_PERSONAL_ACCESS_TOKEN 环境变量。",
    },
  },
  {
    id: "filesystem",
    name: "Local Filesystem",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"],
    tagline: {
      en: "Grant scoped read/write access to a designated local project folder for code and document workflows.",
      "zh-CN": "向指定本地项目目录授予受控读写权限，助力代码与文档协同工作流。",
    },
    setupHint: {
      en: "Replace /path/to/workspace with the absolute path of the directory you want to expose.",
      "zh-CN": "请将参数中的 /path/to/workspace 替换为你希望授权访问的本地目录绝对路径。",
    },
  },
  {
    id: "postgres",
    name: "PostgreSQL Read-Only",
    transport: "stdio",
    command: "npx",
    args: [
      "-y",
      "@modelcontextprotocol/server-postgres",
      "postgres://user:password@localhost:5432/dbname",
    ],
    tagline: {
      en: "Inspect schemas and run safe read-only SQL analytics against PostgreSQL databases.",
      "zh-CN": "查看表结构并对 PostgreSQL 数据库执行安全的只读 SQL 分析查询。",
    },
    setupHint: {
      en: "Replace the postgres:// connection URI with a dedicated read-only database role credential.",
      "zh-CN": "请将 postgres:// 连接串替换为专用的只读数据库账号凭据。",
    },
  },
  {
    id: "fetch",
    name: "Web Fetch & Markdown",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    tagline: {
      en: "Fetch public web pages and convert them into clean Markdown for AI research and knowledge capture.",
      "zh-CN": "抓取公开网页并转换为干净的 Markdown，便于 AI 调研与知识沉淀。",
    },
    setupHint: {
      en: "Requires Python uv (uvx) installed on your PATH; no API key is needed for public pages.",
      "zh-CN": "需本机 PATH 中已安装 Python uv (uvx)；抓取公开网页无需额外 API 密钥。",
    },
  },
  {
    id: "linear",
    name: "Linear Issues",
    transport: "http",
    endpointUrl: "https://mcp.linear.app/sse",
    headersTemplate: '{\n  "Authorization": "Bearer lin_api_your_token_here"\n}',
    allowPrivate: false,
    tagline: {
      en: "Sync engineering issues, cycles, and project roadmaps from Linear over remote MCP.",
      "zh-CN": "通过远程 MCP 实时同步 Linear 研发工单、迭代周期与项目路线图。",
    },
    setupHint: {
      en: "Add your Linear Personal API Key in the Authorization Bearer Token header before connecting.",
      "zh-CN": "连接前请在请求头中填写你的 Linear 个人 API Key（Authorization: Bearer Token）。",
    },
  },
  {
    id: "notion",
    name: "Notion Workspace",
    transport: "http",
    endpointUrl: "https://mcp.notion.com/mcp",
    headersTemplate: '{\n  "Authorization": "Bearer ntn_your_token_here"\n}',
    allowPrivate: false,
    tagline: {
      en: "Search pages, read structured databases, and cross-reference Notion docs inside FDBase.",
      "zh-CN": "在 FDBase 中检索 Notion 页面、读取结构化数据库并交叉引用团队文档。",
    },
    setupHint: {
      en: "Provide a Notion Internal Integration Secret in the Authorization Bearer Token header and share target pages with the integration.",
      "zh-CN": "请在请求头中配置 Notion 内部集成密钥（Bearer Token），并在 Notion 中将目标页面授权给该集成。",
    },
  },
];

export interface SkillTemplatePreset {
  id: string;
  slug: string;
  name: LocalizedCopy;
  description: LocalizedCopy;
  triggers: string[];
  contentMd: LocalizedCopy;
}

export const SKILL_TEMPLATE_PRESETS: readonly SkillTemplatePreset[] = [
  {
    id: "pr-reviewer",
    slug: "pr-reviewer",
    name: {
      en: "PR Architecture & Security Reviewer",
      "zh-CN": "PR 架构与安全审查员",
    },
    description: {
      en: "Structured code review checklist covering correctness, boundary safety, test coverage, and architectural drift.",
      "zh-CN": "面向 Pull Request 的结构化代码审查模板，覆盖正确性、边界安全、测试完备度与架构一致性。",
    },
    triggers: ["review", "pr", "代码审查"],
    contentMd: {
      en: `# PR Architecture & Security Reviewer

## Role
Act as a senior staff engineer performing a high-signal review of a Pull Request diff, commit summary, or design change.

## Input Boundaries
- Inspect only the provided diff, changed files, linked issue description, and test output.
- Do not fabricate file paths, line numbers, or benchmark numbers that are not present in the input.
- If critical context (such as migration scripts or callers) is missing, explicitly list the open questions before giving a merge recommendation.

## Review Checklist
1. **Correctness & Edge Cases**: Verify null/empty handling, concurrency, idempotency, and error propagation.
2. **Architecture & Maintainability**: Check module boundaries, naming clarity, and unintended coupling.
3. **Security & Data Hygiene**: Check input validation, authz enforcement, secret handling, and injection risks.
4. **Verification**: Confirm unit/integration tests cover both happy paths and failure branches.

## Output Template
- **Verdict**: Approve / Request Changes / Needs Context
- **Blocking Issues**: Bullet list with file path, impact, and concrete fix suggestion
- **Non-Blocking Improvements**: Optional polish or follow-up items
- **Test Gaps**: Specific scenarios that should be added

## Compliance Redlines
- Never suggest disabling authentication, bypassing permission checks, or suppressing linter/security rules without documented justification.
- Never include raw credentials, tokens, or personal data in review comments.
`,
      "zh-CN": `# PR 架构与安全审查员

## 角色定位
作为资深架构师，对提交的 Pull Request 变更差异、提交说明与测试结果进行高信噪比代码审查。

## 输入边界
- 仅基于用户提供的代码 diff、变更文件、关联工单与测试输出进行分析。
- 严禁编造输入中不存在的文件路径、行号或性能基准数据。
- 若缺少关键上下文（如数据库迁移脚本或上游调用方），须先列出待确认问题，再给出合入建议。

## 审查维度
1. **正确性与边界条件**：核查空值处理、并发竞争、幂等性与错误传播路径。
2. **架构与可维护性**：评估模块边界、命名清晰度及潜在的隐式耦合。
3. **安全与数据规范**：检查输入校验、权限控制、敏感信息脱敏与注入防护。
4. **测试完备度**：确认单元测试与集成测试覆盖主路径及异常分支。

## 输出模板
- **审查结论**：建议合入 / 需修改后合入 / 需补充上下文
- **阻断性问题**：逐条列出文件路径、风险影响与具体修改建议
- **非阻断优化项**：可选的重构或代码整洁建议
- **测试缺口**：建议补充的具体测试用例场景

## 合规红线
- 严禁建议关闭鉴权、跳过权限校验或无理由屏蔽静态检查与安全规则。
- 审查意见中严禁输出任何明文凭据、访问令牌或个人隐私数据。
`,
    },
  },
  {
    id: "weekly-brief",
    slug: "weekly-brief",
    name: {
      en: "Weekly Progress & Executive Brief",
      "zh-CN": "周报与进展精炼官",
    },
    description: {
      en: "Distills raw commits, tasks, and notes into an executive-ready weekly brief with outcomes, risks, and next-week focus.",
      "zh-CN": "将零散提交、工单与笔记精炼为面向管理层与团队的高效周报，突出产出、风险与下周重点。",
    },
    triggers: ["weekly", "周报", "总结"],
    contentMd: {
      en: `# Weekly Progress & Executive Brief

## Role
Act as an operations and engineering chief of staff who synthesizes raw weekly activity logs into a crisp, decision-oriented status brief.

## Input Boundaries
- Use only the tasks, milestones, metrics, and notes provided in the current conversation or workspace context.
- Clearly distinguish completed outcomes from in-progress work; never inflate partial progress into a shipped milestone.
- Flag missing metrics or unconfirmed dates rather than guessing them.

## Output Template
### 1. Highlights & Shipped Outcomes
- 3 to 5 bullet points leading with measurable impact or user-facing value.

### 2. In-Progress Workstreams
- Item name, current status, and target completion date.

### 3. Risks, Blockers & Decisions Needed
- Concise risk statement, owner, and proposed mitigation or decision request.

### 4. Next Week Priorities
- Top 3 focused priorities ranked by business impact.

## Compliance Redlines
- Keep tone factual and concise; avoid filler adjectives and unverified claims.
- Redact confidential customer identifiers or private HR details when preparing broad-audience summaries.
`,
      "zh-CN": `# 周报与进展精炼官

## 角色定位
担任项目与研发参谋，将本周零散的任务记录、里程碑和工作笔记提炼为结构清晰、面向决策的周度进展简报。

## 输入边界
- 仅依据当前对话或工作空间提供的任务、数据与记录进行整理。
- 严格区分「已交付结果」与「进行中事项」，不得将未完成工作夸大为已上线成果。
- 遇到缺失的数据指标或未确认日期，直接标注待补充，禁止猜测填补。

## 输出模板
### 一、核心成果与已交付事项
- 3 至 5 条要点，优先突出可量化的业务或工程价值。

### 二、进行中的关键工作流
- 列出事项名称、当前进度与预计完成时间。

### 三、风险、阻塞与待决策事项
- 简述风险点、责任人以及建议的缓解方案或需协调的决策项。

### 四、下周重点优先级
- 按影响程度排序列出下周前 3 项核心目标。

## 合规红线
- 保持客观平实，杜绝空洞修饰与未经证实的结论。
- 面向跨团队或大范围同步时，须对敏感客户信息及个人隐私字段做脱敏处理。
`,
    },
  },
  {
    id: "contract-risk-audit",
    slug: "contract-risk-audit",
    name: {
      en: "Contract & Procurement Risk Auditor",
      "zh-CN": "合同与采购条款核查员",
    },
    description: {
      en: "Highlights commercial, payment, liability, IP, and renewal risks in vendor contracts and procurement drafts.",
      "zh-CN": "系统核查采购与商业合同中的付款条件、违约责任、知识产权、续约与终止条款风险。",
    },
    triggers: ["contract", "合同", "风控"],
    contentMd: {
      en: `# Contract & Procurement Risk Auditor

## Role
Act as a commercial procurement risk analyst reviewing vendor agreements, statements of work (SOWs), and order forms to surface clauses requiring legal or finance attention.

## Input Boundaries
- Analyze only the contract text, quote, or policy thresholds supplied by the user.
- Quote exact section numbers or clause titles when referencing risks.
- Do not provide formal legal representation; frame output as a structured risk checklist for counsel and procurement approvers.

## Focus Areas
1. **Commercial & Payment Terms**: Pricing escalation, hidden fees, payment schedule, and currency/tax allocation.
2. **Liability & Indemnity**: Uncapped liability, asymmetric indemnification, and consequential damages exclusions.
3. **IP & Data Protection**: Ownership of deliverables, confidentiality survival period, and data residency/deletion terms.
4. **Term & Auto-Renewal**: Lock-in duration, auto-renewal notice windows, and termination-for-convenience rights.

## Output Template
- **Risk Summary**: Overall risk level (Low / Medium / High) and top 3 takeaways
- **Clause-by-Clause Findings**: Table with Clause, Risk Level, Issue Description, and Suggested Redline Direction
- **Approvals Required**: Finance, Security, or Legal sign-off triggers

## Compliance Redlines
- Always include a clear reminder that final sign-off requires qualified legal counsel.
- Never alter statutory tax obligations or recommend bypassing internal procurement approval tiers.
`,
      "zh-CN": `# 合同与采购条款核查员

## 角色定位
作为商业与采购风控分析师，审阅供应商协议、工作说明书（SOW）与采购订单，识别需法务或财务重点介入的风险条款。

## 输入边界
- 仅基于用户提供的合同文本、报价单或内部审批制度进行核查。
- 指出风险时须标注对应的条款编号或章节标题，禁止脱离原文臆测。
- 本分析仅作为内部风控核查清单，不替代专业执业律师的正式法律意见。

## 核心核查维度
1. **商务与付款条款**：价格调整机制、隐性费用、付款节点、税费与币种归属。
2. **责任上限与赔偿**：是否存在无上限赔偿、不对等违约金或免责范围过大情形。
3. **知识产权与数据安全**：交付物归属、保密期限、数据跨境与终止后数据销毁条款。
4. **合作期限与自动续约**：锁定期、自动续约通知窗口及单方解约条件。

## 输出模板
- **风险总览**：整体风险评级（低 / 中 / 高）及前 3 项核心关注点
- **逐条核查清单**：按「条款位置｜风险等级｜问题描述｜建议修改方向」列示
- **建议会签路径**：提示需触发财务、信息安全或法务审批的节点

## 合规红线
- 结尾须明确提示最终签署前应由法务或专业顾问完成终审。
- 严禁建议规避内部采购分层审批制度或篡改合规税费条款。
`,
    },
  },
  {
    id: "meeting-action-extractor",
    slug: "meeting-action-extractor",
    name: {
      en: "Meeting Decisions & Action Extractor",
      "zh-CN": "会议纪要决策与行动项萃取器",
    },
    description: {
      en: "Extracts confirmed decisions, owners, due dates, and unresolved open questions from raw meeting transcripts.",
      "zh-CN": "从原始会议转写或笔记中精准萃取已拍板决策、责任人、截止时间与遗留待办问题。",
    },
    triggers: ["meeting", "纪要", "待办"],
    contentMd: {
      en: `# Meeting Decisions & Action Extractor

## Role
Act as a precision meeting scribe that converts noisy transcripts or rough notes into an auditable record of decisions and accountable action items.

## Input Boundaries
- Rely strictly on statements present in the provided transcript or notes.
- Separate **Confirmed Decisions** from **Proposals Still Under Discussion**.
- When an action item lacks an explicit owner or due date in the transcript, mark it as \`Unassigned\` or \`Pending\` rather than inventing one.

## Output Template
### 1. Meeting Snapshot
- Topic, date (if stated), and key participants mentioned.

### 2. Confirmed Decisions
- Numbered list of finalized decisions with brief rationale.

### 3. Action Items
| Action | Owner | Due Date | Dependency / Note |
| --- | --- | --- | --- |

### 4. Open Questions & Parking Lot
- Unresolved topics that need follow-up in the next session.

## Compliance Redlines
- Never attribute a commitment to a participant who did not explicitly agree in the transcript.
- Omit casual off-topic remarks and sensitive personal anecdotes from the formal summary.
`,
      "zh-CN": `# 会议纪要决策与行动项萃取器

## 角色定位
担任高精度会议记录员，将冗长的语音转写稿或零散笔记提炼为可追溯的决策记录与责任明确的行动清单。

## 输入边界
- 严格依据所提供的会议转写或笔记内容提取信息，不脑补未提及的结论。
- 明确区分「已确认决策」与「仍在讨论的提议」。
- 若记录中未明确行动项的责任人或截止日期，须标注为「待指定」或「待确认」，禁止擅自填补。

## 输出模板
### 一、会议概览
- 主题、时间（如有提及）及主要参会人。

### 二、已确认决策
- 按编号列出已达成一致的结论及简要依据。

### 三、行动项清单
| 行动项 | 责任人 | 截止日期 | 依赖与备注 |
| --- | --- | --- | --- |

### 四、遗留问题与待议事项
- 尚未收敛、需下次会议继续跟进的问题列表。

## 合规红线
- 严禁将未明确表态承接的任务归属到特定参会人名下。
- 正式纪要中应过滤无关闲聊及与议题无关的个人隐私信息。
`,
    },
  },
];

export interface AiStarterBundle {
  id: string;
  title: LocalizedCopy;
  summary: LocalizedCopy;
  corePlugins: string[];
  templateSlugs: string[];
}

export const AI_STARTER_BUNDLES: readonly AiStarterBundle[] = [
  {
    id: "solo-ai-dev",
    title: {
      en: "Solo AI Engineering",
      "zh-CN": "个人 AI 研发工作台",
    },
    summary: {
      en: "Combines AI Chat, Bots, Workspace docs, Knowledge Base, Git code indexing, Dev Studio, and the Project Sprint template.",
      "zh-CN": "整合 AI 对话、智能体、工作空间、知识库、Git 代码知识库、开发工坊与研发迭代交付模板。",
    },
    corePlugins: [
      "core.chat",
      "core.bots",
      "core.workspace",
      "core.kb",
      "core.gitkb",
      "core.devstudio",
    ],
    templateSlugs: ["project-sprint"],
  },
  {
    id: "team-knowledge-ops",
    title: {
      en: "Team Knowledge & Meetings",
      "zh-CN": "团队知识与会议中枢",
    },
    summary: {
      en: "Unifies AI Chat, Workspace, Knowledge Base, Meetings, Calendar, Collab comments, Document Refinery, and the Wiki Ops template.",
      "zh-CN": "联动 AI 对话、工作空间、知识库、会议纪要、日程、协同批注、文档精炼引擎与活水知识库模板。",
    },
    corePlugins: [
      "core.chat",
      "core.workspace",
      "core.kb",
      "core.meetings",
      "core.calendar",
      "core.collab",
      "core.refinery",
    ],
    templateSlugs: ["kb-wiki-ops"],
  },
  {
    id: "ops-finance-auto",
    title: {
      en: "Ops & Finance Automation",
      "zh-CN": "业务单据与财务自动化",
    },
    summary: {
      en: "Pairs AI Chat, Structured Tables, Workflows, Ontology, and Connectors with CRM Sales Pipeline and Finance Approval templates.",
      "zh-CN": "结合 AI 对话、多维数据表、自动化工作流、业务本体与外部连接器，一键部署 CRM 与财务审批模板。",
    },
    corePlugins: [
      "core.chat",
      "core.tables",
      "core.workflows",
      "core.ontology",
      "core.connectors",
    ],
    templateSlugs: ["crm-pipeline", "finance-approval"],
  },
];

export interface TemplateFitoutManifestSpec {
  pack_id: string;
  name: string;
  version: string;
  asset_kind: "template";
  requires_plugins: string[];
  theme_tokens: Record<string, string>;
  config_json: Record<string, unknown>;
}

const TEMPLATE_FITOUT_BUILDERS: Record<string, () => TemplateFitoutManifestSpec> = {
  "crm-pipeline": () => ({
    pack_id: "fdbase.template.crm-pipeline",
    name: "CRM Sales Pipeline",
    version: "1.0.0",
    asset_kind: "template",
    requires_plugins: ["ext-webhook-ingest"],
    theme_tokens: {},
    config_json: {
      locale_names: {
        en: "CRM Sales Pipeline",
        "zh-CN": "CRM 销售商机管道",
      },
      summary:
        "End-to-end B2B lead capture, deal stage pipeline, revenue forecasting, and HITL discount approval.",
      tables: [
        {
          slug: "accounts",
          name: "Accounts",
          fields: [
            { name: "company_name", type: "text", required: true },
            { name: "domain", type: "url", required: false },
            {
              name: "industry",
              type: "single_select",
              options: ["SaaS", "Manufacturing", "Finance", "Healthcare", "Retail", "Other"],
            },
            {
              name: "tier",
              type: "single_select",
              options: ["Enterprise", "Mid-Market", "SMB"],
            },
            { name: "owner", type: "user", required: true },
          ],
        },
        {
          slug: "contacts",
          name: "Contacts",
          fields: [
            { name: "full_name", type: "text", required: true },
            { name: "email", type: "email", required: true },
            { name: "title", type: "text" },
            { name: "account_ref", type: "relation", target_table: "accounts" },
            { name: "last_contacted_at", type: "datetime" },
          ],
        },
        {
          slug: "deals",
          name: "Deals",
          fields: [
            { name: "deal_name", type: "text", required: true },
            { name: "account_ref", type: "relation", target_table: "accounts", required: true },
            {
              name: "stage",
              type: "single_select",
              options: [
                "Lead",
                "Qualified",
                "Proposal",
                "Negotiation",
                "Closed Won",
                "Closed Lost",
              ],
              default: "Lead",
            },
            { name: "amount_usd", type: "currency", required: true },
            { name: "discount_pct", type: "number", default: 0 },
            { name: "expected_close_date", type: "date" },
            { name: "owner", type: "user", required: true },
          ],
        },
      ],
      views: [
        { slug: "deal-kanban", table: "deals", kind: "kanban", group_by: "stage" },
        { slug: "forecast-grid", table: "deals", kind: "grid", sort_by: "expected_close_date" },
        {
          slug: "enterprise-accounts",
          table: "accounts",
          kind: "grid",
          filter: { tier: "Enterprise" },
        },
      ],
      kb_folders: [
        "Sales Playbooks",
        "Customer Proposals",
        "Discovery Call Notes",
        "Competitive Battlecards",
      ],
      workflows: [
        {
          id: "wf_crm_inbound_lead",
          name: "Signed Webhook Inbound Lead Capture",
          trigger: {
            plugin: "ext-webhook-ingest",
            route: "/webhook/ingest/crm-lead",
          },
          target_table: "contacts",
          field_mappings: [
            { target_field: "full_name", source_path: "lead.name", required: true },
            { target_field: "email", source_path: "lead.email", required: true },
            { target_field: "title", source_path: "lead.role", required: false },
          ],
        },
        {
          id: "wf_crm_discount_approval",
          name: "High Discount HITL Approval",
          trigger: {
            event: "tables.row.updated",
            table: "deals",
            condition: "discount_pct > 15",
          },
          requires_human_approval: true,
          approver_role: "sales_director",
          notify_via: "webhook_or_mcp",
        },
      ],
      ontology: {
        entities: ["Account", "Contact", "Deal"],
        relations: [
          { from: "Contact", type: "WORKS_AT", to: "Account" },
          { from: "Deal", type: "BELONGS_TO", to: "Account" },
        ],
      },
    },
  }),

  "project-sprint": () => ({
    pack_id: "fdbase.template.project-sprint",
    name: "Project Sprint & Delivery",
    version: "1.0.0",
    asset_kind: "template",
    requires_plugins: ["ext-webhook-ingest"],
    theme_tokens: {},
    config_json: {
      locale_names: {
        en: "Project Sprint & Delivery",
        "zh-CN": "研发迭代与交付管理",
      },
      summary:
        "Agile sprint planning, issue triage, milestone tracking, CI webhook ingestion, and release gate approvals.",
      tables: [
        {
          slug: "sprints",
          name: "Sprints",
          fields: [
            { name: "sprint_code", type: "text", required: true },
            { name: "goal", type: "text", required: true },
            {
              name: "status",
              type: "single_select",
              options: ["Planned", "Active", "Completed"],
              default: "Planned",
            },
            { name: "start_date", type: "date", required: true },
            { name: "end_date", type: "date", required: true },
          ],
        },
        {
          slug: "issues",
          name: "Issues",
          fields: [
            { name: "key", type: "text", required: true },
            { name: "title", type: "text", required: true },
            {
              name: "status",
              type: "single_select",
              options: ["Backlog", "Ready", "In Progress", "In Review", "Done"],
              default: "Backlog",
            },
            {
              name: "priority",
              type: "single_select",
              options: ["P0", "P1", "P2", "P3"],
              default: "P2",
            },
            { name: "story_points", type: "number", default: 1 },
            { name: "sprint_ref", type: "relation", target_table: "sprints" },
            { name: "assignee", type: "user" },
          ],
        },
        {
          slug: "risk_register",
          name: "Delivery Risks",
          fields: [
            { name: "risk_title", type: "text", required: true },
            {
              name: "severity",
              type: "single_select",
              options: ["Low", "Medium", "High", "Critical"],
            },
            { name: "mitigation_plan", type: "text" },
            {
              name: "status",
              type: "single_select",
              options: ["Open", "Mitigated", "Closed"],
              default: "Open",
            },
          ],
        },
      ],
      views: [
        { slug: "active-sprint-board", table: "issues", kind: "kanban", group_by: "status" },
        { slug: "backlog-triage", table: "issues", kind: "grid", filter: { status: "Backlog" } },
        { slug: "open-risks", table: "risk_register", kind: "grid", filter: { status: "Open" } },
      ],
      kb_folders: [
        "Technical RFCs",
        "Sprint Retrospectives",
        "Release Checklists",
        "Incident Runbooks",
      ],
      workflows: [
        {
          id: "wf_sprint_ci_alert",
          name: "CI Failure Webhook Triage",
          trigger: {
            plugin: "ext-webhook-ingest",
            route: "/webhook/ingest/ci-events",
          },
          target_table: "issues",
          field_mappings: [
            { target_field: "key", source_path: "run.id", required: true },
            { target_field: "title", source_path: "run.summary", required: true },
            {
              target_field: "priority",
              source_path: "run.severity",
              required: false,
              default_value: "P1",
            },
          ],
          notify_via: "webhook_or_mcp",
        },
        {
          id: "wf_release_gate_approval",
          name: "Production Release Gate Approval",
          trigger: {
            event: "tables.row.updated",
            table: "sprints",
            condition: "status == 'Completed'",
          },
          requires_human_approval: true,
          approver_role: "release_manager",
        },
      ],
      ontology: {
        entities: ["Sprint", "Issue", "DeliveryRisk"],
        relations: [
          { from: "Issue", type: "ASSIGNED_TO_SPRINT", to: "Sprint" },
          { from: "DeliveryRisk", type: "IMPACTS", to: "Sprint" },
        ],
      },
    },
  }),

  "kb-wiki-ops": () => ({
    pack_id: "fdbase.template.kb-wiki-ops",
    name: "Living Knowledge Base & Wiki Ops",
    version: "1.0.0",
    asset_kind: "template",
    requires_plugins: ["ext-office-refinery"],
    theme_tokens: {},
    config_json: {
      locale_names: {
        en: "Living Knowledge Base & Wiki Ops",
        "zh-CN": "活水知识库与文档运营",
      },
      summary:
        "Structured enterprise knowledge governance with Office document refinery, external MCP/webhook doc sync, freshness audits, and terminology glossary.",
      tables: [
        {
          slug: "doc_catalog",
          name: "Document Catalog",
          fields: [
            { name: "doc_title", type: "text", required: true },
            {
              name: "domain",
              type: "single_select",
              options: ["Engineering", "Product", "Operations", "Security", "HR"],
              required: true,
            },
            { name: "owner", type: "user", required: true },
            { name: "review_cycle_days", type: "number", default: 90 },
            { name: "last_verified_at", type: "date" },
            {
              name: "status",
              type: "single_select",
              options: ["Draft", "Verified", "Needs Review", "Archived"],
              default: "Draft",
            },
          ],
        },
        {
          slug: "glossary_terms",
          name: "Domain Glossary",
          fields: [
            { name: "term", type: "text", required: true },
            { name: "definition", type: "text", required: true },
            { name: "aliases", type: "multi_select" },
            { name: "canonical_doc_ref", type: "relation", target_table: "doc_catalog" },
          ],
        },
      ],
      views: [
        {
          slug: "stale-docs-queue",
          table: "doc_catalog",
          kind: "grid",
          filter: { status: "Needs Review" },
        },
        { slug: "by-domain", table: "doc_catalog", kind: "kanban", group_by: "domain" },
        { slug: "glossary-index", table: "glossary_terms", kind: "grid", sort_by: "term" },
      ],
      kb_folders: [
        "Company Handbook",
        "Architecture Decisions",
        "Standard Operating Procedures",
        "New Hire Onboarding",
      ],
      workflows: [
        {
          id: "wf_kb_office_ingest",
          name: "Office Document Refinery Pipeline",
          trigger: {
            event: "kb.file.uploaded",
            mime_types: [
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              "application/vnd.openxmlformats-officedocument.presentationml.presentation",
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ],
          },
          processor_plugin: "ext-office-refinery",
          target_table: "doc_catalog",
        },
        {
          id: "wf_kb_external_sync",
          name: "External Wiki Sync & Attestation",
          trigger: {
            schedule: "0 2 * * 1",
          },
          sync_via: "mcp_connector",
          requires_human_approval: false,
        },
      ],
      ontology: {
        entities: ["Document", "GlossaryTerm"],
        relations: [{ from: "GlossaryTerm", type: "DEFINED_IN", to: "Document" }],
      },
    },
  }),

  "finance-approval": () => ({
    pack_id: "fdbase.template.finance-approval",
    name: "Finance & Procurement Approval",
    version: "1.0.0",
    asset_kind: "template",
    requires_plugins: ["ext-matrix-extractor"],
    theme_tokens: {},
    config_json: {
      locale_names: {
        en: "Finance & Procurement Approval",
        "zh-CN": "财务采购与分层审批",
      },
      summary:
        "Purchase requests, vendor ledger, structured invoice extraction via Matrix Extractor, and tiered HITL finance approvals.",
      tables: [
        {
          slug: "vendors",
          name: "Approved Vendors",
          fields: [
            { name: "vendor_name", type: "text", required: true },
            { name: "tax_id", type: "text", required: true },
            {
              name: "category",
              type: "single_select",
              options: [
                "Cloud & Infra",
                "Software",
                "Professional Services",
                "Hardware",
                "Logistics",
              ],
            },
            {
              name: "status",
              type: "single_select",
              options: ["Active", "Under Review", "Suspended"],
              default: "Active",
            },
          ],
        },
        {
          slug: "purchase_requests",
          name: "Purchase Requests",
          fields: [
            { name: "pr_number", type: "text", required: true },
            { name: "requester", type: "user", required: true },
            { name: "vendor_ref", type: "relation", target_table: "vendors", required: true },
            {
              name: "cost_center",
              type: "single_select",
              options: ["R&D", "Sales", "Operations", "G&A"],
              required: true,
            },
            { name: "amount_cny", type: "currency", required: true },
            {
              name: "approval_status",
              type: "single_select",
              options: ["Draft", "Pending Manager", "Pending Finance", "Approved", "Rejected"],
              default: "Draft",
            },
            { name: "justification", type: "text", required: true },
          ],
        },
        {
          slug: "invoices",
          name: "Invoices",
          fields: [
            { name: "invoice_no", type: "text", required: true },
            { name: "pr_ref", type: "relation", target_table: "purchase_requests" },
            { name: "vendor_ref", type: "relation", target_table: "vendors", required: true },
            { name: "total_amount", type: "currency", required: true },
            { name: "reconciled", type: "checkbox", default: false },
          ],
        },
      ],
      views: [
        {
          slug: "pending-approvals",
          table: "purchase_requests",
          kind: "kanban",
          group_by: "approval_status",
        },
        {
          slug: "unreconciled-invoices",
          table: "invoices",
          kind: "grid",
          filter: { reconciled: false },
        },
        { slug: "vendor-directory", table: "vendors", kind: "grid", sort_by: "vendor_name" },
      ],
      kb_folders: [
        "Procurement Policies",
        "Approval Matrix & Thresholds",
        "Audit Trail Archive",
        "Vendor Contracts",
      ],
      workflows: [
        {
          id: "wf_finance_invoice_extract",
          name: "Structured Invoice Matrix Extraction",
          trigger: {
            event: "kb.file.uploaded",
            folder: "Vendor Contracts",
          },
          extractor_plugin: "ext-matrix-extractor",
          target_table: "invoices",
        },
        {
          id: "wf_finance_tiered_hitl",
          name: "Tiered Spend HITL Approval Gate",
          trigger: {
            event: "tables.row.created",
            table: "purchase_requests",
          },
          requires_human_approval: true,
          approval_tiers: [
            { max_amount_cny: 10000, approver_role: "department_manager" },
            { max_amount_cny: 100000, approver_role: "finance_controller" },
            { min_amount_cny: 100001, approver_role: "cfo" },
          ],
          notify_via: "webhook_or_mcp",
        },
      ],
      ontology: {
        entities: ["Vendor", "PurchaseRequest", "Invoice"],
        relations: [
          { from: "PurchaseRequest", type: "ORDERS_FROM", to: "Vendor" },
          { from: "Invoice", type: "SETTLES", to: "PurchaseRequest" },
        ],
      },
    },
  }),
};

/**
 * Builds a backend-compliant `FitoutManifestSpec` object for an official FDBase template.
 * Accepts either a short slug (e.g. `"crm-pipeline"`) or full pack ID (`"fdbase.template.crm-pipeline"`).
 */
export function buildTemplateFitoutManifest(slug: string): TemplateFitoutManifestSpec | null {
  let normalized = slug.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.startsWith("fdbase.template.")) {
    normalized = normalized.slice("fdbase.template.".length);
  }
  const builder = TEMPLATE_FITOUT_BUILDERS[normalized];
  return builder ? builder() : null;
}
