import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  ChevronRight,
  GitBranch,
  MessageSquare,
  Scale,
} from "lucide-react";
import type { MouseEvent } from "react";
import { useMemo } from "react";
import type { Locale } from "../content";
import {
  ToneButton,
  ToneSegmentedControl,
  type ToneSegmentedOption,
} from "../tone";

export interface ComparePageProps {
  locale: Locale;
  slug?: string;
  onNavigate: (path: string) => void;
}

type CompareSlug = "foundry" | "workflow" | "im";
type SwitcherValue = "overview" | CompareSlug;

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";

function handleInternalLinkClick(
  e: MouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate: (nextPath: string) => void,
) {
  if (
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey
  ) {
    return;
  }
  e.preventDefault();
  onNavigate(path);
}

interface BilingualText {
  zh: string;
  en: string;
}

interface ComparisonRow {
  dimension: BilingualText;
  peer: BilingualText;
  fdbase: BilingualText;
}

interface ComparisonDefinition {
  slug: CompareSlug;
  peerShortName: BilingualText;
  tabLabel: BilingualText;
  categoryLabel: BilingualText;
  relationshipBadge: BilingualText;
  title: BilingualText;
  subtitle: BilingualText;
  cardSummary: BilingualText;
  rows: ComparisonRow[];
  choosePeerTitle: BilingualText;
  choosePeerPoints: BilingualText[];
  chooseFdbaseTitle: BilingualText;
  chooseFdbasePoints: BilingualText[];
  coexistenceTitle: BilingualText;
  coexistenceNote: BilingualText;
}

const COMPARISONS: readonly ComparisonDefinition[] = [
  {
    slug: "foundry",
    peerShortName: { zh: "Palantir Foundry", en: "Palantir Foundry" },
    tabLabel: { zh: "vs Foundry", en: "vs Foundry" },
    categoryLabel: { zh: "企业级本体平台", en: "Enterprise Ontology" },
    relationshipBadge: {
      zh: "轻量开源平替",
      en: "Open Lightweight Alternative",
    },
    title: {
      zh: "FDBase vs Palantir Foundry",
      en: "FDBase vs Palantir Foundry",
    },
    subtitle: {
      zh: "Palantir Foundry 定义了企业数据本体与前线交付工程师 (FDE) 的行业标杆。我们用单二进制 Rust + 标准 PostgreSQL 17，把这套核心范式开源带给不需要百节点 Spark 集群的成长型企业与独立 FDE。",
      en: "Palantir Foundry set the industry gold standard for enterprise ontology and Forward-Deployed Engineers. FDBase brings that operational model in an open-source single Rust binary + standard PostgreSQL 17 for teams that don't need Spark clusters or multi-year enterprise contracts.",
    },
    cardSummary: {
      zh: "世界 500 强超大规模工业/国防数据湖选 Foundry；中小与中大型团队、独立 FDE 需要 512 MB 内存跑起来的开源本体底座选 FDBase。",
      en: "Global Fortune 500 petabyte pipelines belong on Foundry; lean teams and FDEs who want an open-source ontology core on 512 MB RAM choose FDBase.",
    },
    rows: [
      {
        dimension: { zh: "架构定位", en: "Architecture" },
        peer: {
          zh: "闭源超大规模数据集成、Spark/分布式算力与企业本体平台，面向 PB 级跨国集团与政府国防。",
          en: "Proprietary hyperscale data integration, Spark compute, and enterprise ontology built for petabyte-scale conglomerates and defense.",
        },
        fdbase: {
          zh: "开源单 Rust 二进制 + 标准 PostgreSQL 17，聚焦业务对象本体、受控 AI 动作与行业精装交付。",
          en: "Open-source single Rust binary + standard PostgreSQL 17 focused on operational ontology, guarded AI actions, and turnkey industry Fit-Outs.",
        },
      },
      {
        dimension: { zh: "部署与资源", en: "Deployment" },
        peer: {
          zh: "需要云端托管或大型私有云集群，部署周期以月计，通常配套专职 Palantir 驻场团队。",
          en: "Managed cloud or heavy private clusters with multi-month rollouts and dedicated Palantir deployment teams.",
        },
        fdbase: {
          zh: "512 MB 内存即可起服，支持单机 Docker / Linux systemd / Kubernetes，几分钟内完成私有化部署。",
          en: "Starts on 512 MB RAM via Docker, Linux systemd, or Kubernetes—self-hosted and running in minutes.",
        },
      },
      {
        dimension: { zh: "数据主权与锁定", en: "Data Sovereignty" },
        peer: {
          zh: "强绑定 Foundry 专有存储格式、Pipeline 工具链与商业授权，迁移退出成本极高。",
          en: "Tightly coupled to proprietary Foundry storage, pipelines, and licensing, making migration costly.",
        },
        fdbase: {
          zh: "100% 落在你自己的标准 PostgreSQL 17 表与对象存储中，随时可用标准 SQL 直连或导出，零厂商锁定。",
          en: "100% stored in your own standard PostgreSQL 17 and object storage—queryable with plain SQL anytime, zero vendor lock-in.",
        },
      },
      {
        dimension: { zh: "权限与 AI 治理", en: "Governance" },
        peer: {
          zh: "极其成熟的多层级安全标记、数据血缘、AIP Agent 编排与大型集团合规认证。",
          en: "Battle-tested multi-level security markings, lineage, AIP orchestration, and global defense/enterprise certifications.",
        },
        fdbase: {
          zh: "内置 Dual-UID 安全微核、行/字段级掩码、公共群最小交集检索与确定性人工审批 (HITL)，轻装即可落地企业红线。",
          en: "Built-in Dual-UID security microkernel, row/field masking, public-channel retrieval guards, and deterministic HITL approvals out of the box.",
        },
      },
      {
        dimension: { zh: "最佳适用场景", en: "Best Fit" },
        peer: {
          zh: "年 IT 预算百万美元以上、需要 PB 级分布式数仓与全球供应链仿真建模的 500 强巨头。",
          en: "Fortune 500 organizations with $1M+ platform budgets needing PB-scale distributed compute and global supply-chain simulations.",
        },
        fdbase: {
          zh: "希望用可控成本落地本体与 AI 审批的成长型/中大型企业，以及需要复用 `.fdbpkg` 行业精装包的独立 FDE 与交付团队。",
          en: "Growing and mid-market companies, plus independent FDEs and integrators shipping reusable .fdbpkg industry Fit-Outs.",
        },
      },
    ],
    choosePeerTitle: {
      zh: "什么情况下更适合选 Palantir Foundry",
      en: "Choose Palantir Foundry when...",
    },
    choosePeerPoints: [
      {
        zh: "你是世界 500 强或大型国防/航空/能源集团，面临 PB 级海量传感器与跨洲数仓的分布式 Spark 计算需求。",
        en: "You operate at Fortune 500 or defense scale with petabytes of telemetry requiring distributed Spark pipelines.",
      },
      {
        zh: "采购合规要求由上市公司原厂提供全包式驻场 FDE 团队与多年期 SLA 商业兜底。",
        en: "Procurement requires a publicly traded vendor to staff embedded FDE teams under multi-year enterprise SLAs.",
      },
      {
        zh: "已有成熟预算覆盖百万级年度平台授权，核心诉求是超复杂多实体仿真与全球供应链优化。",
        en: "Your budget supports seven-figure annual licensing for multi-entity simulation and global operational twins.",
      },
    ],
    chooseFdbaseTitle: {
      zh: "什么情况下更适合选 FDBase",
      en: "Choose FDBase when...",
    },
    chooseFdbasePoints: [
      {
        zh: "你需要数据本体、权限掩码和人工审批，但更看重开源自主可控、标准 PG17 零锁定与极低硬件门槛（512 MB RAM）。",
        en: "You want operational ontology, field masking, and HITL guardrails with open-source sovereignty, standard PG17, and a 512 MB RAM footprint.",
      },
      {
        zh: "你是前线交付工程师 (FDE) 或软件服务商，想用 `.fdbpkg` 精装包把行业交付周期从几个月压缩到几天（商业去标白标亦提供官方授权）。",
        en: "You are an FDE or agency shipping reusable .fdbpkg industry Fit-Outs to clients in days instead of quarters (commercial white-label licensing available).",
      },
      {
        zh: "客户要求业务数据 100% 留在自有机房或断网内网，且随时能用标准 PostgreSQL 工具审计与备份。",
        en: "Customers require 100% on-premise or air-gapped sovereignty backed by plain PostgreSQL backup and audit tooling.",
      },
    ],
    coexistenceTitle: {
      zh: "工程现实说明：为什么用标准 PostgreSQL 17 而不是自造分布式引擎？",
      en: "Engineering Note: Why Standard PostgreSQL 17 Instead of a Custom Spark Stack?",
    },
    coexistenceNote: {
      zh: "95% 以上企业的真实痛点不是“单表超过百亿行算不动”，而是客户、订单、合同与聊天分散在不同系统里导致 AI 既查不全也不敢改。纯净标准 PostgreSQL 17 原生全文检索、结构化知识库与 Agent 检索足以支撑绝大多数千万级业务记录，同时把运维团队的认知负担降到最低。",
      en: "For 95% of companies, the bottleneck isn't petabyte compute—it's fragmented ERP, spreadsheet, and contract data that stops AI from acting safely. Pure standard PostgreSQL 17 with native full-text search, structured knowledge base, and Agent retrieval handles tens of millions of operational records while keeping ops dead simple.",
    },
  },
  {
    slug: "workflow",
    peerShortName: { zh: "Dify / n8n / Coze", en: "Dify / n8n / Coze" },
    tabLabel: { zh: "vs Dify / n8n / Coze", en: "vs Dify / n8n / Coze" },
    categoryLabel: { zh: "AI 工作流与编排工具", en: "AI Workflow Builders" },
    relationshipBadge: {
      zh: "互补或升级替代",
      en: "Complement or Consolidate",
    },
    title: {
      zh: "FDBase vs Dify / n8n / Coze",
      en: "FDBase vs Dify / n8n / Coze",
    },
    subtitle: {
      zh: "Dify、n8n、Coze 是非常优秀的可视化 Prompt 与流程编排器。但当 AI 从“跑一条自动化脚本”走向“全公司天天用的业务工作台”，你需要的是数据本体、权限微核、原生桌面/手机端与可升级的行业精装包。",
      en: "Dify, n8n, and Coze excel at visual prompt chaining and API automation. When AI graduates from a side workflow into a daily company-wide workspace, you need a governed data ontology, Dual-UID security microkernel, native Desktop/Mobile apps, and upgrade-safe .fdbpkg Fit-Outs.",
    },
    cardSummary: {
      zh: "快速拼装 Prompt、Webhook 和单点自动化选 Dify / n8n / Coze；需要 OS 级企业数据本体、双层权限微核、多端客户端与行业交付选 FDBase——两者也可前后搭配。",
      en: "Use Dify, n8n, or Coze for rapid prompt & webhook flows; add or move to FDBase for enterprise ontology, Dual-UID governance, native apps, and .fdbpkg delivery.",
    },
    rows: [
      {
        dimension: { zh: "架构定位", en: "Architecture" },
        peer: {
          zh: "以 DAG 节点图为核心的 Prompt 编排、API 串联与单点机器人搭建工具，聚焦“把接口连起来跑通”。",
          en: "Node-graph workflow and prompt builders focused on chaining LLM steps, webhooks, and single-purpose bots.",
        },
        fdbase: {
          zh: "OS 级企业数据本体与 AI 协同底座：内置多维业务表、VFS 知识库、人工审批台，以及原生 Web/桌面/手机端。",
          en: "OS-grade enterprise data ontology and AI workspace: tables, VFS knowledge, approval workbench, and native Web/Desktop/Mobile clients.",
        },
      },
      {
        dimension: { zh: "部署与资源", en: "Deployment" },
        peer: {
          zh: "SaaS 开箱最快（Coze / Dify Cloud）；自托管常涉及 Python/Node + Redis + 向量库多容器栈。",
          en: "Fastest in SaaS (Coze / Dify Cloud); self-hosting often requires multi-container Python/Node, Redis, and vector DB stacks.",
        },
        fdbase: {
          zh: "单 Rust 二进制 + PostgreSQL 17，极简拓扑；同时提供 macOS/Windows 桌面端（含双轨会议采集）与移动端审批。",
          en: "Single Rust binary + PostgreSQL 17; ships with native macOS/Windows desktop (dual-track meeting capture) and mobile approval clients.",
        },
      },
      {
        dimension: { zh: "数据主权与锁定", en: "Data Sovereignty" },
        peer: {
          zh: "业务真源通常仍留在外部 SaaS 或临时表单里，工作流自身缺少长期演进的企业对象模型。",
          en: "Operational records usually stay scattered across external SaaS tools; workflows rarely own a durable business data model.",
        },
        fdbase: {
          zh: "企业对象、合同文件与审批账本统一沉淀在自有 PG17；支持 L4 行业包与 L5 租户自定义叠加，升级不丢字段。",
          en: "Business objects, contracts, and audit ledgers live in your own PG17 with L4 Fit-Out + L5 tenant overlays that never break on upgrade.",
        },
      },
      {
        dimension: { zh: "权限与 AI 治理", en: "Governance" },
        peer: {
          zh: "大多用统一 API Key 或服务账号调下游系统，缺少按调用人实时计算的行/字段掩码与公共群防串味机制。",
          en: "Typically executes via shared service API keys without per-caller row/field masking or public-channel minimal-intersection retrieval guards.",
        },
        fdbase: {
          zh: "Dual-UID 安全微核按员工身份实时校验权限，底价发送模型前物理脱敏，敏感写回强制触发确定性 HITL 审批。",
          en: "Dual-UID microkernel enforces per-user permissions live, masks restricted fields before LLM calls, and enforces deterministic HITL sign-off.",
        },
      },
      {
        dimension: { zh: "最佳适用场景", en: "Best Fit" },
        peer: {
          zh: "快速验证 AI 创意、搭建客服问答机器人、串联个人或部门级 Webhook 定时同步任务。",
          en: "Fast AI prototyping, FAQ bots, marketing automations, and lightweight departmental webhook glue.",
        },
        fdbase: {
          zh: "涉及核心订单、报价、财务审批与私密文档的企业级日常运营系统，以及需要批量打包交付的行业解决方案。",
          en: "Mission-critical quoting, CRM, finance approvals, private enterprise knowledge, and repeatable `.fdbpkg` vertical delivery.",
        },
      },
    ],
    choosePeerTitle: {
      zh: "什么情况下更适合选 Dify / n8n / Coze",
      en: "Choose Dify / n8n / Coze when...",
    },
    choosePeerPoints: [
      {
        zh: "你想在半小时内拉出一条可视化 Prompt 流水线、内容生成工作流或跨 SaaS 定时 Webhook 同步。",
        en: "You want to wire up a visual prompt pipeline, content generator, or cross-SaaS webhook automation in 30 minutes.",
      },
      {
        zh: "场景不涉及复杂的企业多角色权限隔离、字段脱敏或核心业务数据库写回审批。",
        en: "The task does not involve multi-role enterprise ACLs, field-level masking, or audited ERP/CRM writebacks.",
      },
      {
        zh: "你已经高度依赖 n8n 数百个社区长尾连接器来做外围数据搬运与触发器。",
        en: "You rely heavily on n8n's broad catalog of long-tail SaaS webhook integrations for peripheral triggers.",
      },
    ],
    chooseFdbaseTitle: {
      zh: "什么情况下更适合选 FDBase",
      en: "Choose FDBase when...",
    },
    chooseFdbasePoints: [
      {
        zh: "你不只要“跑一个流程”，而是要给全公司交付一套带业务表、知识库、手机审批和桌面会议纪要的日常工作台。",
        en: "You need a complete daily workspace—tables, private knowledge, mobile approvals, and desktop meeting capture—not just a background script.",
      },
      {
        zh: "数据敏感度高，必须把成本价掩码、群聊防泄密和改价人工确认做进底层，而不是靠 Prompt 叮嘱模型“请勿泄密”。",
        en: "Security cannot rely on polite prompt instructions; you need real Dual-UID access control, field masking, and deterministic HITL gates.",
      },
      {
        zh: "你要把同一套外贸、销售或行业方案打包成 `.fdbpkg` 反复交付给多家客户，且后续能持续平滑升级。",
        en: "You want to package a vertical solution as `.fdbpkg` Fit-Outs and roll it out cleanly across multiple teams or clients.",
      },
    ],
    coexistenceTitle: {
      zh: "互补还是替代？两种真实落地路径",
      en: "Complement or Replace? Two Proven Production Patterns",
    },
    coexistenceNote: {
      zh: "互补模式：保留你已有的 n8n 或 Dify 外围自动化，把 FDBase 作为背后的“受控企业数据层与人工审批闸门”，让工作流通过带权限校验的接口读写业务对象，不再裸连数据库。替代模式：当你的 Dify/n8n 拼出几十个难以维护的 Webhook 胶水脚本时，可直接迁入 FDBase 内置工作流与精装包，收口为单一可审计底座。",
      en: "Complement: keep your existing n8n or Dify peripheral automations and put FDBase underneath as the governed data ontology and HITL approval gate so workflows never hold raw DB credentials. Replace: when dozens of brittle webhook workflows become hard to govern, consolidate into FDBase's built-in workflows and `.fdbpkg` packs.",
    },
  },
  {
    slug: "im",
    peerShortName: { zh: "飞书 / 钉钉 / Slack", en: "Feishu / DingTalk / Slack" },
    tabLabel: { zh: "vs 飞书 / 钉钉 / Slack", en: "vs Feishu / DingTalk / Slack" },
    categoryLabel: { zh: "办公协同与 IM 入口", en: "Workplace IM & Collaboration" },
    relationshipBadge: {
      zh: "不是替代，是增强搭配",
      en: "Pair Together, Never Replace",
    },
    title: {
      zh: "FDBase vs 飞书 / 钉钉 / Slack",
      en: "FDBase vs Feishu / DingTalk / Slack",
    },
    subtitle: {
      zh: "先把结论说清楚：FDBase 绝不试图取代你的飞书、钉钉或 Slack。员工继续留在熟悉的聊天软件里办公，FDBase 把它们变成轻前端交互通道与知识源，同时把企业数据本体、AI 动作审批与核心主权牢牢留在你自己的 PostgreSQL 17 里。",
      en: "Let's be crystal clear: FDBase does NOT replace Feishu, DingTalk, or Slack. Your team stays in the chat apps they already love—FDBase turns IM into thin front-end channels and permission-aware knowledge sources while keeping enterprise ontology, approvals, and AI governance sovereign inside your own PostgreSQL 17.",
    },
    cardSummary: {
      zh: "明确定位：不换掉你的 IM！员工照常在飞书/钉钉/Slack 聊天和批单，但核心数据本体、权限护栏与模型选择权留在自有 PG17。",
      en: "Explicitly NOT an IM replacement. Keep Feishu, DingTalk, or Slack as your team's front door while keeping data ontology and AI governance sovereign in PG17.",
    },
    rows: [
      {
        dimension: { zh: "架构定位", en: "Architecture" },
        peer: {
          zh: "全员高频即时通讯、日历、音视频会议、组织架构与日常文档协作入口。",
          en: "High-frequency team chat, calendar, video meetings, org directory, and everyday collaborative docs.",
        },
        fdbase: {
          zh: "挂在 IM 背后的私有企业数据本体与 AI 治理底座，通过官方独立插件把查数、审批卡与知识同步接入 IM。",
          en: "Sovereign enterprise ontology and AI governance core behind your IM, wired via isolated channel & doc-sync plugins.",
        },
      },
      {
        dimension: { zh: "部署与资源", en: "Deployment" },
        peer: {
          zh: "公有云 SaaS 为主（私有化版本通常门槛极高、仅面向超大企业定制采购）。",
          en: "Primarily public-cloud SaaS (true on-prem deployments are typically reserved for massive enterprise contracts).",
        },
        fdbase: {
          zh: "轻松部署在公司自己的服务器或内网，单二进制 + PG17 即可运行，同时直连公有云 IM 通道。",
          en: "Lightweight self-hosted binary + PG17 on your own server or VPC, connecting cleanly to your existing cloud IM channels.",
        },
      },
      {
        dimension: { zh: "数据主权与锁定", en: "Data Sovereignty" },
        peer: {
          zh: "多维表格、审批流和 AI 机器人深度绑定单一 IM 生态，换平台或跨多 IM（如国内钉钉 + 海外 WhatsApp/Slack）很难打通。",
          en: "Built-in tables, approvals, and AI bots lock deeply into one IM ecosystem—making multi-IM teams (e.g., DingTalk + WhatsApp/Slack) fragmented.",
        },
        fdbase: {
          zh: "核心业务表、合同关系与审计账本留在自有 PG17，同一套数据可同时对接微信、钉钉、Slack、WhatsApp 与飞书文档。",
          en: "Core tables, contracts, and audit trails stay in your PG17—serving WeChat, DingTalk, Slack, WhatsApp, and Feishu Docs from one source of truth.",
        },
      },
      {
        dimension: { zh: "权限与 AI 治理", en: "Governance" },
        peer: {
          zh: "擅长 IM 内部文档与群组权限，但难以把 ERP 成本字段掩码、跨系统写回审批和私有模型路由统一收口。",
          en: "Great at native doc/group permissions, but limited for cross-ERP cost masking, custom writeback approvals, and private LLM routing.",
        },
        fdbase: {
          zh: "镜像同步 IM 文档 ACL，在公共群强制最小交集防串味，把跨 ERP/CRM 的敏感写回统一收进人工审批台。",
          en: "Mirrors upstream doc ACLs, enforces minimal-intersection retrieval in public chats, and centralizes cross-ERP/CRM HITL approvals.",
        },
      },
      {
        dimension: { zh: "最佳适用场景", en: "Best Fit" },
        peer: {
          zh: "团队日常沟通、考勤、日历协同与在线文档编辑——这部分请继续放心交给 IM。",
          en: "Everyday messaging, calendars, HR attendance, and live collaborative editing—keep all of that in your IM.",
        },
        fdbase: {
          zh: "想保留现有 IM 习惯，但希望把核心客户/订单/报价本体、跨渠道消息、私有模型与 AI 审批主权握在自己手里的企业。",
          en: "Teams keeping their current IM who want sovereign control over business ontology, multi-channel leads, private models, and AI writeback approvals.",
        },
      },
    ],
    choosePeerTitle: {
      zh: "继续直接用飞书 / 钉钉 / Slack 原生功能当...",
      en: "Stick with native Feishu / DingTalk / Slack features when...",
    },
    choosePeerPoints: [
      {
        zh: "你的需求只是日常群聊、日程、请假报销审批或轻量的部门文档协作。",
        en: "You only need everyday messaging, calendars, standard HR leave/expense forms, and lightweight team wikis.",
      },
      {
        zh: "公司全员只用单一云端 IM，且完全接受所有业务表格和 AI 能力托管在单一厂商云端。",
        en: "Your entire organization lives inside one cloud IM and is comfortable hosting all business data and AI workflows inside that vendor's cloud.",
      },
      {
        zh: "不需要把本地 ERP、内部财务库、多渠道海外客户对话或私有大模型接进同一套受控权限体系。",
        en: "You don't need to unify on-prem ERPs, multi-channel overseas chats, or self-hosted LLMs under one permission and audit plane.",
      },
    ],
    chooseFdbaseTitle: {
      zh: "在 IM 背后接上 FDBase 当...",
      en: "Pair FDBase behind your IM when...",
    },
    chooseFdbasePoints: [
      {
        zh: "团队同时跨微信、钉钉、Slack、WhatsApp 或飞书办公，需要把分散的询盘、审批和知识收拢到同一套业务真源。",
        en: "Your team spans WeChat, DingTalk, Slack, WhatsApp, or Feishu and needs one unified source of truth across channels.",
      },
      {
        zh: "核心报价、底价成本、合同与 ERP 数据必须留在公司自有 PostgreSQL 17，不能全盘交由公有云 SaaS 托管。",
        en: "Margins, contracts, and ERP records must stay sovereign inside your own PostgreSQL 17 instead of a third-party SaaS cloud.",
      },
      {
        zh: "你想让员工继续在钉钉/Slack 群里 @AI 查数和点审批卡，同时用底座的最小交集护栏确保群聊永不泄露私密文档。",
        en: "You want staff to @mention AI and click approval cards right inside DingTalk or Slack while guaranteeing public channels never leak private docs.",
      },
    ],
    coexistenceTitle: {
      zh: "推荐架构：IM 做“轻前端”，FDBase 做“数据与治理大脑”",
      en: "Recommended Architecture: IM as Thin Front-End, FDBase as Sovereign Brain",
    },
    coexistenceNote: {
      zh: "零迁移阵痛：员工无需改变聊天和写文档的习惯。只需在 FDBase 应用商店启用飞书文档连接器与钉钉 / Slack / 微信 / WhatsApp 通道插件，审批卡片和受控 AI 回答会自动投递到员工每天都在看的聊天窗口，而所有数据资产、模型切换权与审计日志始终 100% 属于你自己。",
      en: "Zero behavior disruption: staff keep chatting and writing docs where they always have. Enable the Feishu Docs connector and DingTalk / Slack / WeChat / WhatsApp channel plugins in FDBase—approval cards and guarded AI answers arrive right inside IM, while data ownership, LLM choice, and audit trails stay 100% yours.",
    },
  },
];

const OVERVIEW_MATRIX = [
  {
    tool: { zh: "Palantir Foundry", en: "Palantir Foundry" },
    role: { zh: "PB 级企业本体与分布式计算", en: "PB-scale ontology & Spark compute" },
    footprint: { zh: "大型集群 / 专职驻场", en: "Large cluster / embedded team" },
    sovereignty: { zh: "专有平台强绑定", en: "Proprietary platform stack" },
    bestFor: { zh: "世界 500 强与国防工业", en: "Fortune 500 & defense" },
    slug: "foundry" as CompareSlug,
  },
  {
    tool: { zh: "Dify / n8n / Coze", en: "Dify / n8n / Coze" },
    role: { zh: "可视化工作流与 Prompt 编排", en: "Visual workflow & prompt builder" },
    footprint: { zh: "云端 SaaS 或多容器栈", en: "Cloud SaaS or multi-container" },
    sovereignty: { zh: "依赖外部业务数据源", en: "Depends on external DBs/SaaS" },
    bestFor: { zh: "快速原型与接口自动化", en: "Fast prototypes & API glue" },
    slug: "workflow" as CompareSlug,
  },
  {
    tool: { zh: "飞书 / 钉钉 / Slack", en: "Feishu / DingTalk / Slack" },
    role: { zh: "全员沟通与在线协同入口", en: "Team chat & everyday docs" },
    footprint: { zh: "公有云 SaaS", en: "Public-cloud SaaS" },
    sovereignty: { zh: "托管在单一 IM 生态", en: "Hosted inside one IM vendor" },
    bestFor: { zh: "日常沟通（与 FDBase 绝配）", en: "Daily chat (pairs with FDBase)" },
    slug: "im" as CompareSlug,
  },
  {
    tool: { zh: "FDBase（开源底座）", en: "FDBase (Open Core)" },
    role: { zh: "企业数据本体 + AI 审批工作台", en: "Enterprise ontology + AI workspace" },
    footprint: { zh: "单 Rust 二进制 + PG17 (512 MB)", en: "Single Rust binary + PG17 (512 MB)" },
    sovereignty: { zh: "100% 自有标准 PG17 · 开源自部署", en: "100% standard PG17 · Open Source" },
    bestFor: { zh: "中大/成长企业与 FDE 精装交付", en: "Mid-market teams & FDE delivery" },
    slug: null,
  },
] as const;

function isValidCompareSlug(value?: string): value is CompareSlug {
  return value === "foundry" || value === "workflow" || value === "im";
}

function CompareIcon({ slug }: { slug: CompareSlug }) {
  const cls = "h-5 w-5 text-[var(--tone-ink)]";
  switch (slug) {
    case "foundry":
      return <Building2 className={cls} strokeWidth={1.6} />;
    case "workflow":
      return <GitBranch className={cls} strokeWidth={1.6} />;
    case "im":
      return <MessageSquare className={cls} strokeWidth={1.6} />;
  }
}

export function ComparePage({ locale, slug, onNavigate }: ComparePageProps) {
  const isZh = locale === "zh";
  const pick = (text: BilingualText) => (isZh ? text.zh : text.en);

  const switcherOptions = useMemo<ReadonlyArray<ToneSegmentedOption<SwitcherValue>>>(
    () => [
      { value: "overview", label: isZh ? "对比总览" : "Overview" },
      ...COMPARISONS.map((item) => ({
        value: item.slug as SwitcherValue,
        label: isZh ? item.tabLabel.zh : item.tabLabel.en,
      })),
    ],
    [isZh],
  );

  const isUnknownSlug = Boolean(slug && !isValidCompareSlug(slug));
  const activeCompare = isValidCompareSlug(slug)
    ? COMPARISONS.find((item) => item.slug === slug) ?? null
    : null;
  const activeTab: SwitcherValue = activeCompare ? activeCompare.slug : "overview";

  const handleSwitcherChange = (next: SwitcherValue) => {
    if (next === "overview") {
      onNavigate("/compare");
    } else {
      onNavigate(`/compare/${next}`);
    }
  };

  if (isUnknownSlug) {
    return (
      <div className={`${CONTAINER} pt-10 pb-24 sm:pt-14`}>
        <section className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-6 py-16 text-center">
          <h1 className="text-[22px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "未找到该对比页面" : "Comparison not found"}
          </h1>
          <p className="mx-auto mt-2 max-w-[460px] text-[14.5px] text-[var(--tone-ink-secondary)]">
            {isZh
              ? "请选择以下真实选型对比，或返回对比总览。"
              : "Choose one of the engineering comparisons below, or return to the overview."}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <ToneButton
              variant="primary"
              size="md"
              render={
                <a
                  href="/compare"
                  onClick={(e) => handleInternalLinkClick(e, "/compare", onNavigate)}
                />
              }
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.6} />
              <span>{isZh ? "返回对比总览" : "All Comparisons"}</span>
            </ToneButton>
            {COMPARISONS.map((item) => (
              <ToneButton
                key={item.slug}
                variant="secondary"
                size="md"
                render={
                  <a
                    href={`/compare/${item.slug}`}
                    onClick={(e) =>
                      handleInternalLinkClick(e, `/compare/${item.slug}`, onNavigate)
                    }
                  />
                }
              >
                <span>{pick(item.tabLabel)}</span>
              </ToneButton>
            ))}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className={`${CONTAINER} pt-10 pb-20 sm:pt-14 sm:pb-24`}>
      {/* Top Breadcrumb for detail slugs */}
      {activeCompare && (
        <nav
          aria-label={isZh ? "面包屑" : "Breadcrumb"}
          className="mb-5 flex flex-wrap items-center gap-1.5 text-[13px] text-[var(--tone-ink-muted)]"
        >
          <a
            href="/compare"
            onClick={(e) => handleInternalLinkClick(e, "/compare", onNavigate)}
            className="tone-focus tone-link-transition rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            {isZh ? "客观对比" : "Compare"}
          </a>
          <ChevronRight
            aria-hidden="true"
            className="h-3.5 w-3.5 text-[var(--tone-ink-faint)]"
          />
          <span aria-current="page" className="truncate font-medium text-[var(--tone-ink)]">
            {pick(activeCompare.peerShortName)}
          </span>
        </nav>
      )}

      {/* Header */}
      <header className="max-w-[780px]">
        <h1 className="text-[clamp(1.85rem,3.6vw,2.65rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {activeCompare
            ? pick(activeCompare.title)
            : isZh
              ? "客观对比：何时选友商，何时配合用，何时选 FDBase"
              : "Honest Comparisons: When to Buy, Pair, or Build on FDBase"}
        </h1>
        <p className="mt-3.5 text-[15.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
          {activeCompare
            ? pick(activeCompare.subtitle)
            : isZh
              ? "没有万能架构。每类优秀工具都有自己的最佳甜蜜区——这里按真实工程架构、硬件资源、数据主权与权限治理边界，帮你在几分钟内做出清醒选型。"
              : "No single tool fits every organization. Every peer platform below is strong in its own lane—here is a transparent breakdown of architecture, footprint, data sovereignty, and governance so you can choose clearly."}
        </p>
        {activeCompare && (
          <p className="mt-2.5 text-[13px] font-medium text-[var(--tone-ink-muted)]">
            {pick(activeCompare.categoryLabel)} · {pick(activeCompare.relationshipBadge)}
          </p>
        )}
      </header>

      {/* Full-width Switcher Bar: 2x2 grid on mobile (<md), single-row ToneSegmentedControl on md+ */}
      <nav
        aria-label={isZh ? "切换对比对象" : "Switch comparison target"}
        className="mt-7 border-y border-[var(--tone-border-subtle)] py-4"
      >
        <div className="grid grid-cols-2 gap-2 md:hidden">
          {switcherOptions.map((opt) => {
            const optPath = opt.value === "overview" ? "/compare" : `/compare/${opt.value}`;
            const isActive = opt.value === activeTab;
            return (
              <a
                key={opt.value}
                href={optPath}
                aria-current={isActive ? "page" : undefined}
                onClick={(e) => handleInternalLinkClick(e, optPath, onNavigate)}
                className={
                  isActive
                    ? "tone-focus tone-pressable tone-touch-target flex min-h-[44px] min-w-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-2.5 py-2 text-center text-[13px] leading-[1.3] font-semibold text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                    : "tone-focus tone-pressable tone-touch-target flex min-h-[44px] min-w-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 text-center text-[13px] leading-[1.3] font-medium text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border)] hover:text-[var(--tone-ink)]"
                }
              >
                <span>{opt.label}</span>
              </a>
            );
          })}
        </div>

        <div className="hidden md:block">
          <ToneSegmentedControl
            variant="track"
            size="md"
            ariaLabel={isZh ? "选择对比对象" : "Select comparison target"}
            options={switcherOptions}
            value={activeTab}
            onChange={handleSwitcherChange}
          />
        </div>
      </nav>

      {/* OVERVIEW MODE */}
      {!activeCompare ? (
        <>
          <section
            aria-label={isZh ? "全部选型对比" : "All comparisons"}
            className="mt-9 grid gap-5 md:grid-cols-3"
          >
            {COMPARISONS.map((item) => {
              const path = `/compare/${item.slug}`;
              return (
                <a
                  key={item.slug}
                  href={path}
                  onClick={(e) => handleInternalLinkClick(e, path, onNavigate)}
                  className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 flex-col justify-between p-6 hover:border-[var(--tone-border-strong)]"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <CompareIcon slug={item.slug} />
                      <span className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] text-[var(--tone-ink-secondary)]">
                        {pick(item.relationshipBadge)}
                      </span>
                    </div>

                    <h2 className="mt-4 text-[18px] leading-[1.32] font-semibold text-[var(--tone-ink)]">
                      {pick(item.title)}
                    </h2>
                    <p className="mt-2.5 text-[14px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                      {pick(item.cardSummary)}
                    </p>
                  </div>

                  <div className="mt-6 border-t border-[var(--tone-border-subtle)] pt-4">
                    <span className="tone-link-transition inline-flex items-center gap-1 text-[13.5px] font-medium text-[var(--tone-ink)] group-hover:text-[var(--tone-accent-ink)]">
                      <span>{isZh ? "查看详细对比" : "Read full comparison"}</span>
                      <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                    </span>
                  </div>
                </a>
              );
            })}
          </section>

          {/* 15-Second Landscape Matrix */}
          <section aria-labelledby="landscape-heading" className="mt-14">
            <div className="flex items-center gap-2">
              <Scale
                aria-hidden="true"
                className="h-4 w-4 text-[var(--tone-ink-muted)]"
                strokeWidth={1.7}
              />
              <h2
                id="landscape-heading"
                className="text-[18px] font-semibold text-[var(--tone-ink)]"
              >
                {isZh ? "一眼看清四类工具的定位分工" : "At-a-Glance Positioning Matrix"}
              </h2>
            </div>

            {/* Mobile stacked matrix (<md): 0px overflow, both columns immediately legible */}
            <div className="mt-4 divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] md:hidden">
              {OVERVIEW_MATRIX.map((row) => {
                const isSelf = row.slug === null;
                return (
                  <div
                    key={row.tool.en}
                    className={
                      isSelf ? "bg-[var(--tone-bg-subtle)] px-4 py-4" : "px-4 py-4"
                    }
                  >
                    <div className="text-[15px] font-semibold text-[var(--tone-ink)]">
                      {row.slug ? (
                        <a
                          href={`/compare/${row.slug}`}
                          onClick={(e) =>
                            handleInternalLinkClick(e, `/compare/${row.slug}`, onNavigate)
                          }
                          className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] underline decoration-[var(--tone-border-strong)] underline-offset-4 hover:text-[var(--tone-accent-ink)]"
                        >
                          <span>{pick(row.tool)}</span>
                          <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                        </a>
                      ) : (
                        <span>{pick(row.tool)}</span>
                      )}
                    </div>
                    <dl className="mt-3 space-y-2 text-[13px] leading-[1.58]">
                      <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                        <dt className="font-medium text-[var(--tone-ink-muted)]">
                          {isZh ? "核心定位" : "Role"}
                        </dt>
                        <dd className="text-[var(--tone-ink-secondary)]">{pick(row.role)}</dd>
                      </div>
                      <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                        <dt className="font-medium text-[var(--tone-ink-muted)]">
                          {isZh ? "部署形态" : "Footprint"}
                        </dt>
                        <dd className="tone-tabular text-[var(--tone-ink-secondary)]">
                          {pick(row.footprint)}
                        </dd>
                      </div>
                      <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                        <dt className="font-medium text-[var(--tone-ink-muted)]">
                          {isZh ? "数据主权" : "Sovereignty"}
                        </dt>
                        <dd className="text-[var(--tone-ink-secondary)]">
                          {pick(row.sovereignty)}
                        </dd>
                      </div>
                      <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                        <dt className="font-medium text-[var(--tone-ink-muted)]">
                          {isZh ? "最适合谁" : "Best Fit"}
                        </dt>
                        <dd className="text-[var(--tone-ink)]">{pick(row.bestFor)}</dd>
                      </div>
                    </dl>
                  </div>
                );
              })}
            </div>

            {/* Desktop table (md+) */}
            <div className="mt-4 hidden overflow-x-auto rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] md:block">
              <table className="w-full min-w-[680px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[12px] font-semibold text-[var(--tone-ink-muted)]">
                    <th className="px-4 py-3">{isZh ? "产品类型" : "Platform"}</th>
                    <th className="px-4 py-3">{isZh ? "核心定位" : "Primary Role"}</th>
                    <th className="px-4 py-3">{isZh ? "部署形态" : "Footprint"}</th>
                    <th className="px-4 py-3">{isZh ? "数据主权" : "Sovereignty"}</th>
                    <th className="px-4 py-3">{isZh ? "最适合谁" : "Best Fit"}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--tone-border-subtle)] text-[13.5px]">
                  {OVERVIEW_MATRIX.map((row) => {
                    const isSelf = row.slug === null;
                    return (
                      <tr
                        key={row.tool.en}
                        className={isSelf ? "bg-[var(--tone-bg-subtle)]" : undefined}
                      >
                        <td className="px-4 py-3.5 font-semibold text-[var(--tone-ink)]">
                          {row.slug ? (
                            <a
                              href={`/compare/${row.slug}`}
                              onClick={(e) =>
                                handleInternalLinkClick(e, `/compare/${row.slug}`, onNavigate)
                              }
                              className="tone-focus tone-link-transition rounded-[var(--tone-radius-sm)] underline decoration-[var(--tone-border-strong)] underline-offset-4 hover:text-[var(--tone-accent-ink)]"
                            >
                              {pick(row.tool)}
                            </a>
                          ) : (
                            <span>{pick(row.tool)}</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5 text-[var(--tone-ink-secondary)]">
                          {pick(row.role)}
                        </td>
                        <td className="tone-tabular px-4 py-3.5 text-[var(--tone-ink-secondary)]">
                          {pick(row.footprint)}
                        </td>
                        <td className="px-4 py-3.5 text-[var(--tone-ink-secondary)]">
                          {pick(row.sovereignty)}
                        </td>
                        <td className="px-4 py-3.5 text-[var(--tone-ink-secondary)]">
                          {pick(row.bestFor)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <CompareFooterCta locale={locale} onNavigate={onNavigate} />
        </>
      ) : (
        /* DETAIL COMPARISON MODE */
        <CompareDetailView
          comparison={activeCompare}
          locale={locale}
          onNavigate={onNavigate}
        />
      )}
    </div>
  );
}

interface CompareDetailViewProps {
  comparison: ComparisonDefinition;
  locale: Locale;
  onNavigate: (path: string) => void;
}

function CompareDetailView({
  comparison,
  locale,
  onNavigate,
}: CompareDetailViewProps) {
  const isZh = locale === "zh";
  const pick = (text: BilingualText) => (isZh ? text.zh : text.en);

  const otherComparisons = useMemo(
    () => COMPARISONS.filter((item) => item.slug !== comparison.slug),
    [comparison.slug],
  );

  return (
    <div className="mt-9 space-y-12">
      {/* Structured Comparison Table */}
      <section aria-labelledby="compare-table-heading">
        <h2
          id="compare-table-heading"
          className="text-[19px] font-semibold text-[var(--tone-ink)]"
        >
          {isZh ? "核心维度对照" : "Side-by-Side Breakdown"}
        </h2>

        {/* Mobile stacked comparison (<md): both peer and FDBase immediately readable */}
        <div className="mt-4 divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] md:hidden">
          {comparison.rows.map((row) => (
            <div key={row.dimension.en} className="space-y-3 p-4">
              <h3 className="text-[15px] font-semibold text-[var(--tone-ink)]">
                {pick(row.dimension)}
              </h3>
              <div className="space-y-1">
                <p className="font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                  {pick(comparison.peerShortName)}
                </p>
                <p className="text-[13.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                  {pick(row.peer)}
                </p>
              </div>
              <div className="space-y-1 border-t border-[var(--tone-border-subtle)] pt-2.5">
                <p className="font-mono text-[12px] font-semibold text-[var(--tone-ink)]">
                  FDBase
                </p>
                <p className="tone-tabular text-[13.5px] leading-[1.65] text-[var(--tone-ink)]">
                  {pick(row.fdbase)}
                </p>
              </div>
            </div>
          ))}
        </div>

        {/* Desktop side-by-side table (md+) */}
        <div className="mt-4 hidden overflow-x-auto rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] md:block">
          <table className="w-full min-w-[640px] border-collapse text-left">
            <thead>
              <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[13px] font-semibold text-[var(--tone-ink)]">
                <th className="w-[156px] px-4 py-3.5 text-[var(--tone-ink-muted)]">
                  {isZh ? "对比维度" : "Dimension"}
                </th>
                <th className="px-4 py-3.5">{pick(comparison.peerShortName)}</th>
                <th className="px-4 py-3.5">FDBase</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--tone-border-subtle)] text-[14px] leading-[1.68]">
              {comparison.rows.map((row) => (
                <tr key={row.dimension.en} className="align-top">
                  <th
                    scope="row"
                    className="px-4 py-4 font-semibold text-[var(--tone-ink)]"
                  >
                    {pick(row.dimension)}
                  </th>
                  <td className="px-4 py-4 text-[var(--tone-ink-secondary)]">
                    {pick(row.peer)}
                  </td>
                  <td className="tone-tabular px-4 py-4 text-[var(--tone-ink)]">
                    {pick(row.fdbase)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Honest "Choose X when..." / "Choose FDBase when..." */}
      <section aria-label={isZh ? "选型建议" : "Decision guide"}>
        <div className="grid gap-5 md:grid-cols-2">
          <article className="tone-card flex flex-col p-6">
            <h2 className="text-[17px] leading-[1.32] font-semibold text-[var(--tone-ink)]">
              {pick(comparison.choosePeerTitle)}
            </h2>
            <ul className="mt-4 space-y-3 text-[14px] leading-[1.68] text-[var(--tone-ink-secondary)]">
              {comparison.choosePeerPoints.map((point) => (
                <li key={point.en} className="flex items-start gap-2.5">
                  <Check
                    aria-hidden="true"
                    className="mt-1 h-4 w-4 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={1.8}
                  />
                  <span>{pick(point)}</span>
                </li>
              ))}
            </ul>
          </article>

          <article className="tone-card flex flex-col p-6">
            <h2 className="text-[17px] leading-[1.32] font-semibold text-[var(--tone-ink)]">
              {pick(comparison.chooseFdbaseTitle)}
            </h2>
            <ul className="mt-4 space-y-3 text-[14px] leading-[1.68] text-[var(--tone-ink-secondary)]">
              {comparison.chooseFdbasePoints.map((point) => (
                <li key={point.en} className="flex items-start gap-2.5">
                  <Check
                    aria-hidden="true"
                    className="mt-1 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                    strokeWidth={1.9}
                  />
                  <span className="text-[var(--tone-ink)]">{pick(point)}</span>
                </li>
              ))}
            </ul>
          </article>
        </div>
      </section>

      {/* Coexistence / Architecture Reality Band */}
      <section className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-6 sm:p-7">
        <h2 className="text-[16.5px] font-semibold text-[var(--tone-ink)]">
          {pick(comparison.coexistenceTitle)}
        </h2>
        <p className="mt-2 text-[14.5px] leading-[1.72] text-[var(--tone-ink-secondary)]">
          {pick(comparison.coexistenceNote)}
        </p>
      </section>

      {/* Next Step CTAs */}
      <CompareFooterCta locale={locale} onNavigate={onNavigate} />

      {/* Other Comparisons Cross-Links */}
      <section className="border-t border-[var(--tone-border-subtle)] pt-10">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-[17px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "更多客观对比" : "More Honest Comparisons"}
          </h2>
          <a
            href="/compare"
            onClick={(e) => handleInternalLinkClick(e, "/compare", onNavigate)}
            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <span>{isZh ? "全部对比" : "All comparisons"}</span>
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>
        </div>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {otherComparisons.map((item) => {
            const path = `/compare/${item.slug}`;
            return (
              <a
                key={item.slug}
                href={path}
                onClick={(e) => handleInternalLinkClick(e, path, onNavigate)}
                className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 items-start gap-3.5 p-4 hover:border-[var(--tone-border-strong)]"
              >
                <span className="mt-0.5 shrink-0">
                  <CompareIcon slug={item.slug} />
                </span>
                <div className="min-w-0 flex-1">
                  <h3 className="text-[15px] font-semibold text-[var(--tone-ink)]">
                    {pick(item.title)}
                  </h3>
                  <p className="mt-1 text-[13.5px] leading-[1.58] text-[var(--tone-ink-secondary)]">
                    {pick(item.cardSummary)}
                  </p>
                </div>
              </a>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function CompareFooterCta({
  locale,
  onNavigate,
}: {
  locale: Locale;
  onNavigate: (path: string) => void;
}) {
  const isZh = locale === "zh";

  return (
    <section className="mt-12 flex flex-wrap items-center justify-between gap-5 border-t border-[var(--tone-border-subtle)] pt-8">
      <div className="max-w-[520px]">
        <h2 className="text-[18px] font-semibold text-[var(--tone-ink)]">
          {isZh ? "亲自验证，胜过看十张参数表" : "Test it yourself in 30 seconds"}
        </h2>
        <p className="mt-1 text-[14px] text-[var(--tone-ink-secondary)]">
          {isZh
            ? "免登录体验权限隔离与人工审批回路，深入了解安全微核，或直接下载客户端与自托管镜像。"
            : "Try the zero-login interactive guardrail demo, inspect the security architecture, or download FDBase to self-host."}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <ToneButton
          variant="primary"
          size="md"
          render={
            <a
              href="/playground"
              onClick={(e) => handleInternalLinkClick(e, "/playground", onNavigate)}
            />
          }
        >
          <span>{isZh ? "30 秒在线体验" : "Try Playground"}</span>
          <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
        </ToneButton>

        <ToneButton
          variant="secondary"
          size="md"
          render={
            <a
              href="/architecture"
              onClick={(e) => handleInternalLinkClick(e, "/architecture", onNavigate)}
            />
          }
        >
          <span>{isZh ? "安全与架构" : "Security & Architecture"}</span>
        </ToneButton>

        <a
          href="/download"
          onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
          className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] px-1.5 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
        >
          <span>{isZh ? "下载与自托管" : "Download"}</span>
          <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
        </a>
      </div>
    </section>
  );
}
