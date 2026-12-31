import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpenCheck,
  BriefcaseBusiness,
  Building2,
  CheckCircle2,
  ChevronRight,
  Factory,
  Globe2,
  Layers,
  Lock,
  Mail,
  Scale,
  Server,
  ShieldCheck,
  Terminal,
  Workflow,
} from "lucide-react";
import type { MouseEvent } from "react";
import { useMemo } from "react";
import { ExtensionIcon } from "../components/ExtensionIcon";
import { FitoutGallery } from "../components/FitoutGallery";
import { LINKS, type Locale } from "../content";
import { getExtensionSummary, getExtensionTitle } from "../data/extensionCopy";
import {
  COMMERCIAL_SHOWROOMS,
  type CommercialFitoutShowroom,
  type CommercialShowroomSlug,
} from "../data/fitoutShowrooms";
import {
  getEntryInstallCommand,
  type RegistryEntry,
  type RegistryTier,
} from "../data/registry";
import {
  ToneButton,
  ToneCopyButton,
  ToneSegmentedControl,
  type ToneSegmentedOption,
} from "../tone";

export interface SolutionsPageProps {
  locale: Locale;
  slug?: string;
  entries: RegistryEntry[];
  onNavigate: (path: string) => void;
}

type SolutionSlug =
  | "trade"
  | "law-firm"
  | "interior-renovation"
  | "oem-manufacturing"
  | "sales-crm"
  | "enterprise-kb";
type SwitcherValue = "overview" | SolutionSlug;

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

interface OntologyNode {
  name: BilingualText;
  detail: BilingualText;
}

interface GuardrailRule {
  trigger: BilingualText;
  policy: BilingualText;
  mode: "hitl" | "mask" | "acl";
}

interface SolutionMetric {
  value: BilingualText;
  label: BilingualText;
}

interface SolutionDefinition {
  slug: SolutionSlug;
  commercial: boolean;
  profileName: string;
  tabLabel: BilingualText;
  eyebrow: BilingualText;
  title: BilingualText;
  subtitle: BilingualText;
  cardSummary: BilingualText;
  audience: BilingualText;
  metrics: SolutionMetric[];
  painTitle: BilingualText;
  painSummary: BilingualText;
  painPoints: BilingualText[];
  failureCase: BilingualText;
  ontologySummary: BilingualText;
  ontologyNodes: OntologyNode[];
  guardrails: GuardrailRule[];
  extensionSlugs: string[];
  installNote: BilingualText;
}

const SOLUTIONS: readonly SolutionDefinition[] = [
  {
    slug: "trade",
    commercial: true,
    profileName: "fitout-foreign-trade",
    tabLabel: { zh: "1 号外贸精装", en: "Foreign Trade" },
    eyebrow: { zh: "商业精装 01 · B2B 外贸", en: "Commercial Fit-Out 01 · Trade" },
    title: {
      zh: "B2B 外贸中后端经营与防飞单商业精装样板房",
      en: "B2B Foreign Trade Mid/Back-Office & Anti-Leakage Fit-Out",
    },
    subtitle: {
      zh: "与前端获客营销解耦，死守中后端询盘录单、锁汇报价、工厂底价物理剥敏、超 10% 折扣 L1 审批、多单证矩阵审单、海外买家免登录对账、离职一键交接与老板 60 秒真实毛利闭环。",
      en: "Decoupled from frontend lead channels—governs inquiry intake, FX-locked quoting, factory cost masking, >10% discount HITL, cross-doc auditing, passwordless buyer reconciliation, atomic handover, and executive true-margin reporting on your own server.",
    },
    cardSummary: {
      zh: "内置 7 张强类型外贸多维表、4 个受控审批动作、6 大旗舰插件与 4 角色防飞单隔离，80% 通用骨架 + 20% L5 软装 1–2 周私有化交付。",
      en: "7 strongly-typed trade tables, 4 governed actions, 6 flagship plugins, and 4-role zero-trust isolation—80% universal backbone + 20% L5 overlay deployed privately in 1–2 weeks.",
    },
    audience: {
      zh: "外贸/工贸一体企业老板 · 外贸总监 · 财务与企业 IT",
      en: "Export CEOs · Trade Directors · Finance & Enterprise IT",
    },
    metrics: [
      {
        value: { zh: "1–2 周", en: "1–2 weeks" },
        label: { zh: "L5 软装私有化交付", en: "Private L5 rollout" },
      },
      {
        value: { zh: "0 泄露", en: "0 leaks" },
        label: { zh: "底价与跨区订单物理剥敏", en: "OSP/PSP cost & region walls" },
      },
      {
        value: { zh: "100% 留痕", en: "100% audited" },
        label: { zh: "超红线折扣与离职交接 HITL", en: "HITL discount & handover gate" },
      },
    ],
    painTitle: {
      zh: "底价外泄、乱给折扣、单证出错扣关、销冠离职带走客户",
      en: "Leaked factory costs, unapproved discounts, customs mismatches, and departing-rep poaching",
    },
    painSummary: {
      zh: "限制中国 10–200 人 B2B 外贸企业利润的瓶颈往往不在买线索，而在中后端经营失控与核心资产流失。",
      en: "For 10–200 person B2B exporters, margin erosion rarely starts with lead volume—it stems from ungoverned mid/back-office execution and data leakage.",
    },
    painPoints: [
      {
        zh: "询盘散落邮箱、WhatsApp 与广交会语音，工厂发来的报价 Excel 合并单元格满天飞，手工抄错单价或装柜量直接蚀本。",
        en: "Inquiries scatter across email, WhatsApp, and voice notes while messy factory Excel quotes cause costly manual quoting mistakes.",
      },
      {
        zh: "报价表共享在群里或网盘，业务员能看到工厂含税底价与返点；销冠离职带走客户上下文，交接耗时数月。",
        en: "Shared spreadsheets expose factory tax-inclusive costs and rebates; when a top rep leaves, client history walks out the door.",
      },
      {
        zh: "合同、PI、箱单、提单人工肉眼核对极易漏掉净重或 HS Code 错位；月底扣除汇损与账期成本才发现这单实算倒亏。",
        en: "Manual comparison of Contract/PI/PL/BL misses weight or HS Code errors, and FX losses only surface weeks later.",
      },
    ],
    failureCase: {
      zh: "示范数据防线验证：欧洲示范买家 Nordic Demo GmbH 发来询盘要求降价 14% 且走 90 天 OA 账期。欧区业务员 A 在列表与 AI 对话中物理看不到工厂含税底价与中东/东南亚订单；申请 14% 折扣时系统确定性挂起，管理端显示含退税真实净利 16.2% 后一键批准，三单核验同步标红箱单 120 kg 净重差与提单 HS Code 错位。",
      en: "Demo Data guardrail proof: when sample buyer Nordic Demo GmbH requests a 14% discount and 90-day OA, EU Rep A cannot view factory base costs or ME/SEA orders in UI or AI chat; the 14% request pauses for executive sign-off showing 16.2% true net margin while matrix audit flags a 120 kg packing-list weight gap and B/L HS Code typo.",
    },
    ontologySummary: {
      zh: "以 7 张不可变 fld_* 多维表 + 2 类 VFS 单证原件构建外贸业务本体，6 款旗舰官方插件按需协同，所有高危写操作必须经 4 个受控 Kinetic Action 放行。",
      en: "Seven immutable fld_* tables and two VFS document assets form a governed trade ontology orchestrated with 6 official flagship plugins and 4 Kinetic Actions.",
    },
    ontologyNodes: [
      {
        name: { zh: "客户与工厂 Partners", en: "Customers & Suppliers" },
        detail: {
          zh: "大区 OSP 隔离 · 授信与返点 PSP 剥敏",
          en: "Regional OSP · Masked credit & factory rebates",
        },
      },
      {
        name: { zh: "SKU 与工厂底价", en: "SKU & Base Cost" },
        detail: {
          zh: "对外指导卖价公开 · 工厂底价物理屏蔽",
          en: "Public guide price · Confidential factory cost",
        },
      },
      {
        name: { zh: "锁汇报价与订单", en: "FX Quotes & Orders" },
        detail: {
          zh: "锁汇汇率 · 超 10% 折扣 HITL · 真实净利",
          en: "Locked FX · >10% discount HITL · True profit",
        },
      },
      {
        name: { zh: "单证核验与收汇", en: "Docs, Portal & AR/FX" },
        detail: {
          zh: "三单矩阵标红 · 免登录签认 · 逾期汇损",
          en: "3-doc matrix · Passwordless sign-off · FX AR",
        },
      },
    ],
    guardrails: [
      {
        mode: "mask",
        trigger: {
          zh: "一线业务员经界面或 AI 对话追问底价 / 返点 / 净利",
          en: "Sales rep queries factory cost, rebate, or net profit",
        },
        policy: {
          zh: "OSP 按大区（EU / ME / SEA）物理过滤跨区订单，PSP 在进入界面与大模型上下文前彻底剥离工厂底价、授信底线、工厂返点与真实净利。",
          en: "OSP isolates rows by region (EU/ME/SEA) while PSP strips factory cost, credit limit, rebates, and true net profit before UI or LLM rendering.",
        },
      },
      {
        mode: "hitl",
        trigger: {
          zh: "折扣 > 10%、毛利 < 15%、超 60 天账期或业务员离职交接",
          en: "Discount >10%, margin <15%, >60d OA, or sales handover",
        },
        policy: {
          zh: "执行确定性暂停并路由至主管或老板审批台（支持微信端批复），完整呈现含退税与汇损净利测算，批复后写入不可篡改审计账本。",
          en: "Pauses deterministically for manager/CEO sign-off (web or WeChat) with post-rebate margin math and immutable audit logging.",
        },
      },
      {
        mode: "acl",
        trigger: {
          zh: "海外买家免登录对账与电子签认（External Portal）",
          en: "Overseas buyer passwordless reconciliation portal",
        },
        policy: {
          zh: "生成 7 天限时 HMAC-SHA256 链接与 SHA-256 防篡改指纹，严格按白名单输出己方船名/提单/尾款明细，彻底隔离内部备注与底价。",
          en: "Issues 7-day HMAC links with SHA-256 integrity hashes exposing strictly allowlisted order details while isolating internal whisper notes.",
        },
      },
    ],
    extensionSlugs: [
      "ext-ambient-capture",
      "ext-matrix-extractor",
      "ext-external-portal",
      "ext-atomic-handover",
      "ext-ceo-cockpit",
      "ext-office-tools",
      "channel-wechat-clawbot",
      "channel-whatsapp-cloud",
    ],
    installNote: {
      zh: "FDBase 底座与基础插件开源免费自托管；本 1 号外贸商业精装包以组织 Ed25519 签名 .fdbpkg 形式向付费客户与授权 FDE 交付。",
      en: "FDBase core and base plugins are open-source; this commercial Foreign Trade Fit-Out is delivered as an Ed25519-signed .fdbpkg bundle under commercial license.",
    },
  },
  {
    slug: "law-firm",
    commercial: true,
    profileName: "fitout-law-firm",
    tabLabel: { zh: "2 号律所精装", en: "Law Firm" },
    eyebrow: { zh: "商业精装 02 · 零信任律所", en: "Commercial Fit-Out 02 · Law Firm" },
    title: {
      zh: "律所零信任智能办案、尽调溯源与防漏庭商业精装样板房",
      en: "Zero-Trust Law Firm Matter Governance & DD Audit Fit-Out",
    },
    subtitle: {
      zh: "部署在律所自己机房里的零信任办案底座：管住 LIT / CORP / IP_INTL 案件组物理防串权、利益冲突 L1 拦截、批量合同与并购尽调逐页跳回 PDF 原页、死守开庭举证与保全续封红线、防律师离职漏庭飞单。",
      en: "On-premise zero-trust legal operations: Chinese-wall isolation across LIT / CORP / IP_INTL groups, conflict-of-interest HITL blocks, page-cited batch M&A DD auditing, P0 court/preservation deadline alerts, and zero-miss lawyer departure handovers.",
    },
    cardSummary: {
      zh: "内置 6 张强类型律所业务表、2 类 VFS 卷宗原件、4 道执业风控铁闸与 4 角色双向隔离墙，80% 综合所骨架 + 20% L5 专项换皮 1–2 周机房落地。",
      en: "6 strongly-typed legal tables, 2 VFS dossier assets, 4 practice risk gates, and mutual Chinese-wall isolation—deployed privately in your firm server room in 1–2 weeks.",
    },
    audience: {
      zh: "律所管委会主任 · 风控与并购合伙人 · 律所行政与 IT",
      en: "Managing Partners · Risk & M&A Partners · Legal Ops & IT",
    },
    metrics: [
      {
        value: { zh: "零串权", en: "Zero leak" },
        label: { zh: "LIT / CORP / IP 物理隔离墙", en: "Mutual Chinese-wall OSP" },
      },
      {
        value: { zh: "逐页溯源", en: "Page-cited" },
        label: { zh: "批量合同/尽调直跳 PDF 原页", en: "Exact PDF page provenance" },
      },
      {
        value: { zh: "7/3/1 天", en: "7/3/1 days" },
        label: { zh: "开庭/举证/保全续封 P0 升级", en: "P0 statutory escalation" },
      },
    ],
    painTitle: {
      zh: "绝密卷宗不敢上公有云、跨组串权、尽调漏雷、漏审限与离职漏庭",
      en: "Confidential dossiers cannot touch public clouds; group leaks, missed DD traps, and dropped court dates risk malpractice",
    },
    painSummary: {
      zh: "律所对 AI 的底线从来不是“写一份泛泛的起诉状”，而是绝密并购案零串权、引用条文零幻觉、法定审限与利益冲突零事故。",
      en: "Law firms do not adopt AI for generic drafting—they require hard Chinese walls, verifiable page citations, and zero missed conflict or statutory redlines.",
    },
    painPoints: [
      {
        zh: "把并购协议或上市公司未公开尽调材料粘进公有云大模型存在严重合规风险；所内网盘权限粗放极易导致诉讼组与并购组串权。",
        en: "Pasting M&A agreements into public LLMs violates client confidentiality, while flat file shares leak deals across practice groups.",
      },
      {
        zh: "新案咨询仅靠微信群喊一声查利冲极易漏掉常法客户的全资子公司；几十份尽调合同人工肉眼审查容易漏看无限连带回购与解约陷阱。",
        en: "Informal chat conflict checks miss retainer subsidiaries, and manual review of 30+ DD PDFs risks missing unlimited buyback or change-of-control clauses.",
      },
      {
        zh: "漏掉举证期、上诉期或财产保全续封（银行 1 年 / 动产 2 年 / 不动产 3 年）属于重大执业事故；主办律师离职交接一旦漏庭后果不可逆。",
        en: "Missing hearings, appeal cutoffs, or preservation renewals triggers malpractice liability, especially during sudden lawyer departures.",
      },
    ],
    failureCase: {
      zh: "示范数据防线验证：诉讼组律师 B 在列表、主键直访与 AI 对话中彻底看不到并购绝密案 CORP-2026-019 及合伙人分成；新案相对方命中常法示范客户「启明精密示范科技」全资子公司时系统硬拦截挂起；并购尽调三件套 10 秒标红无限连带回购、控制权变更 15 日解约与核心专利 45 天到期。",
      en: "Demo Data guardrail proof: Litigation Counsel B is physically blocked from listing or fetching M&A deal CORP-2026-019 and partner splits; an inquiry opposing a sample retainer client's subsidiary halts for risk-partner clearance; batch DD flags unlimited buyback, 15-day lease termination, and 45-day IP expiry with page anchors.",
    },
    ontologySummary: {
      zh: "围绕 6 张不可变 fld_* 律所核心表与 VFS 电子卷宗构建零信任本体，配合 6 款官方插件与 4 个受控执业动作，所有查询与写回受底层安全微核强制校验。",
      en: "Six immutable fld_* tables and VFS dossiers form a zero-trust legal ontology paired with 6 flagship plugins and 4 governed practice actions enforced by the core microkernel.",
    },
    ontologyNodes: [
      {
        name: { zh: "客户与利冲筛查", en: "Clients & Conflicts" },
        detail: {
          zh: "关联相对方穿透 · 脱敏命中标记 · 直接利冲硬阻断",
          en: "Affiliate screening · Masked hit flags · Direct-hit block",
        },
      },
      {
        name: { zh: "在办案与隔离墙", en: "Matters & Chinese Wall" },
        detail: {
          zh: "LIT / CORP / IP 双向 OSP · 合伙人分成 PSP 剥敏",
          en: "Mutual group OSP · Confidential partner split PSP",
        },
      },
      {
        name: { zh: "尽调矩阵与 P0 审限", en: "DD Matrix & Deadlines" },
        detail: {
          zh: "PDF 原页锚点标红 · 7/3/1 与 30 天保全续封预警",
          en: "PDF page anchors · 7/3/1 & 30-day preservation alerts",
        },
      },
      {
        name: { zh: "工时回款与委托人门户", en: "Billing & Client Portal" },
        detail: {
          zh: "小时费率/真实创收剥敏 · 委托人免登录交证据签函",
          en: "Masked rates/margins · Passwordless evidence & e-sign",
        },
      },
    ],
    guardrails: [
      {
        mode: "acl",
        trigger: {
          zh: "跨案件组查案、直访卷宗或公共群 @AI 提问",
          en: "Cross-group queries, direct dossier fetch, or shared @AI chat",
        },
        policy: {
          zh: "OSP 按 LIT / CORP / IP_INTL 强制双向物理隔离（含 VFS 电子卷宗原件），同时 PSP 剥离合伙人分成比例、小时费率、真实创收与客户敏感电话。",
          en: "OSP enforces mutual isolation across LIT/CORP/IP_INTL (including VFS PDFs) while PSP strips partner splits, hourly rates, net margins, and client phones.",
        },
      },
      {
        mode: "hitl",
        trigger: {
          zh: "直接/潜在利冲、≥500 万标的、风险代理、超 15% 折扣或离职交接",
          en: "Conflict hits, >=CNY 5M claims, contingency fees, >15% discounts, handovers",
        },
        policy: {
          zh: "无书面豁免函的直接利冲确定性硬拒绝；风险代理、大额折扣、律师函签发与律师离职交接必须经合伙人或管委会主任审批并落盘审计。",
          en: "Direct conflicts without signed waivers are hard-rejected; contingency fees, large discounts, demand letters, and handovers require partner/director sign-off.",
        },
      },
      {
        mode: "mask",
        trigger: {
          zh: "委托人免登录证据清单与律师函签认门户",
          en: "Passwordless client evidence & demand-letter portal",
        },
        policy: {
          zh: "通过白名单字段仅展示己方案件清单与待签函件（附 SHA-256 指纹），物理隔离所内办案讨论（whisper）、工时费率与其他客户信息。",
          en: "Allowlisted portal exposes strictly the client's checklist and draft letters with SHA-256 hashes—zero leakage of internal whispers or billing rates.",
        },
      },
    ],
    extensionSlugs: [
      "ext-matrix-extractor",
      "ext-external-portal",
      "ext-ambient-capture",
      "ext-atomic-handover",
      "ext-ceo-cockpit",
      "ext-office-tools",
      "channel-wechat-clawbot",
      "channel-dingtalk",
    ],
    installNote: {
      zh: "FDBase 底座与基础插件开源免费自托管；本 2 号律所商业精装包以组织 Ed25519 签名 .fdbpkg 形式向付费律所与授权 FDE 交付。",
      en: "FDBase core and base plugins are open-source; this commercial Law Firm Fit-Out is delivered as an Ed25519-signed .fdbpkg bundle under commercial license.",
    },
  },
  {
    slug: "interior-renovation",
    commercial: true,
    profileName: "fitout-interior-renovation",
    tabLabel: { zh: "3 号装修/工装", en: "Interior Fit-Out" },
    eyebrow: { zh: "商业精装 03 · 装修/工装", en: "Commercial Fit-Out 03 · Renovation" },
    title: {
      zh: "全案装修与工装多工地管控、增项防扯皮商业精装样板房",
      en: "Interior Design & Build Multi-Site Gantt & Margin Control Fit-Out",
    },
    subtitle: {
      zh: "专为 20–300 人全案家装与商业工装企业打造：完整激活 ext-pm 多工地施工甘特，死守现场增项核价与业主免登录签认（未签不动工）、图纸 vs 预算查漏、主材工厂底价物理剥敏、单工地动态真实毛利与设计师离职一键交接。",
      en: "Built for 20–300 staff turnkey interior and commercial fit-out contractors: activates ext-pm multi-site Gantt scheduling alongside signed change-order portals, blueprint-vs-BOQ omission checks, supplier cost masking, per-site true net profit, and atomic handovers.",
    },
    cardSummary: {
      zh: "内置 6 张强类型装企表、ext-pm 多工地甘特、4 个受控审批动作与 4 角色底价隔离，80% 装企骨架 + 20% L5 换皮 1–2 周私有化交付。",
      en: "6 strongly-typed renovation tables, ext-pm multi-site Gantt, 4 governed actions, and 4-role cost isolation—80% universal backbone + 20% L5 overlay deployed privately in 1–2 weeks.",
    },
    audience: {
      zh: "全案/工装公司老板 · 工程总监 · 预算采购与企业 IT",
      en: "Contractor CEOs · Engineering Directors · Procurement & IT",
    },
    metrics: [
      {
        value: { zh: "未签不动工", en: "Signed first" },
        label: { zh: "业主免登录增项电子签认存证", en: "Passwordless owner e-sign proof" },
      },
      {
        value: { zh: "0 泄露", en: "0 leaks" },
        label: { zh: "主材工厂底价与单工地净利剥敏", en: "Supplier cost & site margin PSP" },
      },
      {
        value: { zh: "≥3 天红灯", en: "3-day alert" },
        label: { zh: "ext-pm 多工地甘特与主材齐套预警", en: "Multi-site Gantt & material SLA" },
      },
    ],
    painTitle: {
      zh: "现场增项口头扯皮、图纸预算漏算、主材底价外泄与完工倒亏",
      en: "Verbal change-order disputes, BOQ omissions, leaked supplier costs, and post-handover losses",
    },
    painSummary: {
      zh: "决定装企能不能赚到钱的从来不是多买几条广告线索，而是多工地并发交付时管得住增项、漏项、工期窝工与单工地真实毛利。",
      en: "Contractor profitability rarely hinges on ad volume—it depends on governing change orders, BOQ accuracy, multi-site trade schedules, and true site margins.",
    },
    painPoints: [
      {
        zh: "业主现场口头改拆飘窗或加无主灯，工长干完结账扯皮赖账；增项核价与主材采购缺少毛利红线审批，做一单亏一单。",
        en: "Owners request verbal site changes and dispute final bills; ungoverned change orders and material swaps quietly erode margin.",
      },
      {
        zh: "施工图纸清点表与对客预算单人工核对极易漏算强弱电点位或定制柜面积；主材工厂底价表在群里流转，设计师一走就带走客户飞单。",
        en: "Manual blueprint-vs-budget checks miss electrical points or millwork sqm, while shared supplier price sheets invite poaching when designers leave.",
      },
      {
        zh: "几十个在施工地同时推进水电、泥木、油漆、安装，主材延期导致工长窝工赔违约金；直到竣工 3 个月对完账才发现工地倒亏。",
        en: "Dozens of concurrent sites clash over delayed materials and idle crews, and true site losses only appear months after handover.",
      },
    ],
    failureCase: {
      zh: "示范数据防线验证：北区云景示范社区业主口头提出拆飘窗加无主灯增项 ¥26,800（CO-2026-018）。北区设计师 C 在列表与 AI 中彻底看不到主材工厂底价、工地真实净利及南区/工装工地；增项 ≥ ¥20,000 自动挂起经工程负责人核价批复，推免登录页给示范业主签字落盘 SHA-256 指纹，图纸核验同步揪出漏算 26 个强弱电点位与 8.5 ㎡ 定制柜。",
      en: "Demo Data guardrail proof: when a North Demo Residence homeowner requests a CNY 26,800 change order (CO-2026-018), North Designer C sees zero factory base costs or other-region sites; the >=CNY 20K request pauses for project director margin sign-off before issuing a passwordless owner e-sign portal with SHA-256 proof, while BOQ audit catches 26 missing electrical points and 8.5 sqm millwork.",
    },
    ontologySummary: {
      zh: "以 6 张不可变 fld_* 装企核心表 + 2 类 VFS 施工图纸与套打确认书构建装企多工地本体，深度融合 ext-pm 施工甘特与 6 款官方旗舰插件，4 个高危动作全经安全微核受控放行。",
      en: "Six immutable fld_* contractor tables and two VFS drawing/template assets form a governed multi-site ontology pairing ext-pm Gantt scheduling with 6 flagship plugins and 4 Kinetic Actions.",
    },
    ontologyNodes: [
      {
        name: { zh: "量房线索与片区工地", en: "Leads & Regional Sites" },
        detail: {
          zh: "NORTH_RES / SOUTH_RES / COMM_ZONE 三区 OSP · 客户电话与工地净利剥敏",
          en: "3-region OSP · Masked client phones & site net margins",
        },
      },
      {
        name: { zh: "预算清单与主材底价", en: "BOQ & Supplier Floor Cost" },
        detail: {
          zh: "图纸 vs 预算查漏标红 · 工厂采购底价 PSP 物理屏蔽",
          en: "BOQ omission flags · Confidential factory unit costs",
        },
      },
      {
        name: { zh: "增项签认与施工甘特", en: "Change Orders & Gantt" },
        detail: {
          zh: "≥¥2 万 HITL 核价 · 业主免登录签认 · ext-pm 3 天延期红灯",
          en: ">=20K HITL · Passwordless e-sign · ext-pm 3-day alerts",
        },
      },
      {
        name: { zh: "工程款回款与单工地毛利", en: "30/30/30/10 AR & Margin" },
        detail: {
          zh: "业主收款/工长主材结算联动 · 60 秒单工地动态净利穿透",
          en: "Owner AR & foreman AP · 60s per-site net profit cockpit",
        },
      },
    ],
    guardrails: [
      {
        mode: "mask",
        trigger: {
          zh: "设计师经表格或 AI 对话查询主材工厂底价、工地净利或跨片区工地",
          en: "Designer queries factory base cost, site margin, or other regions",
        },
        policy: {
          zh: "OSP 按 NORTH_RES / SOUTH_RES / COMM_ZONE 三大片区行级隔离工地与图纸原件，PSP 物理剥离工厂主材底价、单工地真实成本/净毛利及非己方客户电话。",
          en: "OSP isolates sites and VFS blueprints by region while PSP physically strips factory supplier costs, true site margins, and colleagues' client phones.",
        },
      },
      {
        mode: "hitl",
        trigger: {
          zh: "增项 ≥¥20,000、减项 >10%、毛利 <22%、采购超预算/换商或离职交接",
          en: "CO >=CNY 20K, >10% deduction, <22% margin, over-budget PO, handover",
        },
        policy: {
          zh: "所有高危核价、超预算主材采购、附带阶段验收的业主门户发布与设计师离职原子交接确定性暂停，经工程总监或老板审批后写入不可篡改审计账本。",
          en: "Deterministically pauses high-risk change orders, over-budget or switched-supplier POs, stage acceptance portals, and handovers for director/CEO sign-off.",
        },
      },
      {
        mode: "acl",
        trigger: {
          zh: "业主手机免登录增项与水电/泥木阶段验收电子签认（External Portal）",
          en: "Passwordless homeowner change-order & inspection portal",
        },
        policy: {
          zh: "生成 7 天限时 HMAC-SHA256 链接与 SHA-256 防篡改指纹，严格按白名单仅展示己方工地增项明细与总价，彻底屏蔽主材底价、工长结算与内部备注。",
          en: "Issues 7-day HMAC links with SHA-256 proof exposing strictly allowlisted homeowner items—zero exposure of supplier base prices or foreman payouts.",
        },
      },
    ],
    extensionSlugs: [
      "ext-pm",
      "ext-ambient-capture",
      "ext-matrix-extractor",
      "ext-external-portal",
      "ext-atomic-handover",
      "ext-ceo-cockpit",
      "ext-office-tools",
      "channel-wechat-clawbot",
    ],
    installNote: {
      zh: "FDBase 底座与基础插件开源免费自托管；本 3 号全案装修与工装商业精装包以组织 Ed25519 签名 .fdbpkg 形式向付费装企与授权 FDE 交付。",
      en: "FDBase core and base plugins are open-source; this commercial Interior Renovation Fit-Out is delivered as an Ed25519-signed .fdbpkg bundle under commercial license.",
    },
  },
  {
    slug: "oem-manufacturing",
    commercial: true,
    profileName: "fitout-oem-manufacturing",
    tabLabel: { zh: "4 号离散制造", en: "OEM Factory" },
    eyebrow: { zh: "商业精装 04 · 离散制造 / OEM", en: "Commercial Fit-Out 04 · Manufacturing" },
    title: {
      zh: "离散制造与定制 OEM 工厂 BOM 核价、透明供应链精装样板房",
      en: "Discrete Manufacturing & OEM Factory BOM Costing & Gantt Fit-Out",
    },
    subtitle: {
      zh: "512MB 内存起步即可部署在工厂纯内网：死守图纸 BOM 与原料采购底价不出厂、10 秒揪出旧版图纸漏算工序、5 家供应商免登录防回扣比价、ext-pm 多产线甘特防断料、老师傅经验沉淀为车间活手册与 60 秒单产线真实毛利穿透。",
      en: "Plant-intranet Fit-Out starting at 512 MB RAM: keeps CAD drawings and material floor costs strictly on-premise, catches Rev.B/Rev.C BOM omissions in 10 seconds, runs anti-kickback supplier portals, drives ext-pm multi-line Gantt schedules, and surfaces per-line true net profit & stagnant stock.",
    },
    cardSummary: {
      zh: "内置 6 张强类型制造表、ext-pm 多产线排产甘特、4 个受控审批动作与 3 事业部底价隔离，80% OEM 骨架 + 20% L5 换皮 1–2 周工厂内网交付。",
      en: "6 strongly-typed factory tables, ext-pm multi-line Gantt, 4 governed actions, and 3-unit cost isolation—80% OEM backbone + 20% L5 overlay deployed on plant intranet in 1–2 weeks.",
    },
    audience: {
      zh: "OEM/ODM 工厂老板 · 生产与供应链总监 · 工艺核价与企业 IT",
      en: "Factory CEOs · Ops & Supply-Chain Directors · Costing & Plant IT",
    },
    metrics: [
      {
        value: { zh: "图纸不出厂", en: "100% Intranet" },
        label: { zh: "512MB 起步纯内网 · 事业部/底价剥敏", en: "512MB plant intranet · OSP/PSP walls" },
      },
      {
        value: { zh: "10 秒防漏算", en: "10s BOM audit" },
        label: { zh: "Rev.C 图纸 vs 核价单差异标红", en: "Rev.C CAD vs costing diff" },
      },
      {
        value: { zh: "防回扣比价", en: "Anti-kickback" },
        label: { zh: "供应商免登录门户 + 超目标价 8% HITL", en: "Supplier portal + >8% PO HITL" },
      },
    ],
    painTitle: {
      zh: "旧版图纸核价亏本接单、采购比价不透明、缺料停线与呆滞料吃光利润",
      en: "Stale-BOM under-quoting, opaque supplier bidding, missing-part line stops, and stagnant stock",
    },
    painSummary: {
      zh: "50–500 人离散制造与 OEM 工厂真正卡脖子的不是缺重型 MES，而是图纸 BOM 核价、透明比价、多产线齐套排产与老师傅经验断层。",
      en: "For 50–500 staff discrete OEM factories, margin leakage rarely stems from lacking a heavy MES—it comes from BOM revision drift, opaque sourcing, line kitting misses, and lost shop-floor know-how.",
    },
    painPoints: [
      {
        zh: "工程图纸升版至 Rev.C（材质与公差变更、新增表面处理工序），核价员沿用旧表漏算 2 道工序与铝锭涨价，签下 12 万件年框越做越亏。",
        en: "Quoting from stale Rev.B sheets omits new surface finishing steps and alloy cost spikes, turning large OEM contracts into losses.",
      },
      {
        zh: "主机厂图纸与原料底价不敢传公有云；5 家外协报价散落微信与合并单元格 Excel，内部目标价易外泄且超价定点缺老板硬审批。",
        en: "Confidential CAD/BOMs cannot touch public clouds, while messy multi-supplier spreadsheets expose target costs and invite kickbacks.",
      },
      {
        zh: "缺一颗轴承或 IQC 来料超差（如 LOT-2026-089 不良率 6.8%）导致总装停线赔违约金；15 年老师傅退休带走排障经验，90 天呆滞料吃光净利。",
        en: "One missing component or IQC defect batch halts assembly lines, retiring master technicians take craft knowledge with them, and 90-day stagnant stock erodes profit.",
      },
    ],
    failureCase: {
      zh: "示范数据防线验证：压铸部工艺员 D 登录仅见 DIE_CAST 6 条工单，物理看不到 CNC/总装图纸、原料采购底价与产线净利；图纸 Rev.C vs 核价单 10 秒揪出旧材质 ADC12-F、漏 2 道工序与铝锭低估 14.5%；示范外协铝材商免登录提交 SRFQ-2026-042 报价超内部目标价 12.6%（¥449,000）自动挂起，待示范工厂厂长 L1 批复并落盘审计。",
      en: "Demo Data guardrail proof: Die-Casting Engineer D sees strictly 6 DIE_CAST orders with zero access to CNC/Assembly drawings or base costs; matrix audit catches stale ADC12-F specs and 2 omitted ops in 10s; Sample Alloy Supplier's +12.6% over-target quote (CNY 449,000) pauses deterministically for Demo Plant Director sign-off.",
    },
    ontologySummary: {
      zh: "以 6 张不可变 fld_* 工厂多维表 + 2 类 VFS CAD 图纸与定点范本构建离散制造本体，融合 ext-pm 多产线甘特与 6 款官方旗舰插件，4 个高危动作全受安全微核强制校验。",
      en: "Six immutable fld_* factory tables and two VFS CAD/template assets form a governed discrete-manufacturing ontology pairing ext-pm multi-line Gantt with 6 flagship plugins and 4 Kinetic Actions.",
    },
    ontologyNodes: [
      {
        name: { zh: "主机厂 RFQ 与工程 BOM", en: "OEM RFQs & CAD BOM" },
        detail: {
          zh: "三事业部 OSP · 原料采购底价与预估毛利 PSP 剥敏",
          en: "3-unit OSP · Masked raw-material cost & OEM margin",
        },
      },
      {
        name: { zh: "外协比价与定点门户", en: "Supplier Quotes & Portal" },
        detail: {
          zh: "内部目标底价剥敏 · 5 家免登录比价 · 超 8% 定点 HITL",
          en: "Masked target floor · Passwordless bidding · >8% HITL",
        },
      },
      {
        name: { zh: "多产线工单与 IQC 8D", en: "Work Orders & IQC 8D" },
        detail: {
          zh: "ext-pm 排产甘特 · 齐套/延期 2 天红灯 · 车间活手册",
          en: "ext-pm Gantt · 2-day delay & kit alerts · Craft KB",
        },
      },
      {
        name: { zh: "应收应付与呆滞料账本", en: "AR/AP & Stagnant Stock" },
        detail: {
          zh: "单产线真实净利 · 90 天呆滞料资金占用 · 离职交接",
          en: "Per-line net profit · 90-day stagnant stock · Handover",
        },
      },
    ],
    guardrails: [
      {
        mode: "mask",
        trigger: {
          zh: "工艺员经界面或 AI 查跨事业部图纸、原料底价、目标底价或产线毛利",
          en: "Engineer queries cross-unit CAD, material costs, target costs, or margins",
        },
        policy: {
          zh: "OSP 按 DIE_CAST / CNC_MACH / ASSEMBLY 隔离全部业务表与 VFS 图纸原件，PSP 物理剥离原料采购底价、内部目标底价、OEM 预估毛利与批次真实成本。",
          en: "OSP isolates all tables and VFS CAD PDFs by plant unit while PSP physically strips raw-material costs, target floors, OEM margins, and true batch costs.",
        },
      },
      {
        mode: "hitl",
        trigger: {
          zh: "年框 ≥¥50 万/毛利 <18%、采购超目标价 >8%/≥¥10 万/换商或离职交接",
          en: "OEM >=CNY 500K or <18% margin, PO >8% or >=100K/switch, handover",
        },
        policy: {
          zh: "确定性暂停并推送至供应链总监或厂长审批台（支持微信端批复），完整呈现超目标价幅度与毛利底线测算，批复后写入不可篡改审计账本。",
          en: "Deterministically pauses for director/CEO approval (web or WeChat) with variance & margin checks, logging every decision to the immutable audit ledger.",
        },
      },
      {
        mode: "acl",
        trigger: {
          zh: "外协供应商免登录询比价与交期签认门户（External Portal）",
          en: "Passwordless supplier bidding & delivery sign-off portal",
        },
        policy: {
          zh: "生成 7 天限时 HMAC-SHA256 链接与 SHA-256 防篡改指纹，严格按白名单仅展示己方询价清单，彻底屏蔽内部目标底价与其他竞品报价。",
          en: "Issues 7-day HMAC links with SHA-256 hashes exposing strictly the supplier's own RFQ items—zero exposure of internal target costs or competing quotes.",
        },
      },
    ],
    extensionSlugs: [
      "ext-pm",
      "ext-matrix-extractor",
      "ext-external-portal",
      "ext-ambient-capture",
      "ext-atomic-handover",
      "ext-ceo-cockpit",
      "ext-office-tools",
      "channel-wechat-clawbot",
    ],
    installNote: {
      zh: "FDBase 底座与基础插件开源免费自托管；本 4 号离散制造与定制 OEM 商业精装包以组织 Ed25519 签名 .fdbpkg 形式向付费工厂与授权 FDE 交付。",
      en: "FDBase core and base plugins are open-source; this commercial OEM Manufacturing Fit-Out is delivered as an Ed25519-signed .fdbpkg bundle under commercial license.",
    },
  },
  {
    slug: "sales-crm",
    commercial: false,
    profileName: "sales-crm",
    tabLabel: { zh: "B2B 销售 CRM", en: "Sales CRM" },
    eyebrow: { zh: "开源起步蓝图 · 销售", en: "Open-Source Starter · Sales" },
    title: {
      zh: "全渠道 B2B 销售与 AI 售前跟进",
      en: "Omnichannel B2B Sales & AI Pre-Sales CRM",
    },
    subtitle: {
      zh: "把微信、钉钉、Slack、WhatsApp 的分散询盘自动沉淀进同一张多维商机表，AI 帮售前写方案跟进度，报价与特批人拍板。",
      en: "Capture leads from WeChat, DingTalk, Slack, and WhatsApp into one multi-dimensional pipeline—letting AI draft follow-ups while humans approve every quote.",
    },
    cardSummary: {
      zh: "多渠道线索统一入库、商机阶段自动推进、售前问答有据可依，特价与合同条款必须经过人工审批。",
      en: "Unify omnichannel leads into one CRM table with grounded AI pre-sales support and human-in-the-loop quote approvals.",
    },
    audience: {
      zh: "销售负责人 · 售前团队 · 增长运营",
      en: "VP Sales · Pre-Sales Teams · Revenue Ops",
    },
    metrics: [
      {
        value: { zh: "4 大渠道", en: "4 channels" },
        label: { zh: "微信/钉钉/Slack/WhatsApp 统一接入", en: "WeChat, DingTalk, Slack, WhatsApp" },
      },
      {
        value: { zh: "零重复录入", en: "Zero re-entry" },
        label: { zh: "对话线索直入多维商机表", en: "Chat leads sync straight to pipeline" },
      },
      {
        value: { zh: "手机秒批", en: "Mobile sign-off" },
        label: { zh: "特价与合同修改随时人工确认", en: "Approve discounts from any channel" },
      },
    ],
    painTitle: {
      zh: "线索散落在四个聊天软件里，人走客丢、售前响应慢半拍",
      en: "Leads scatter across four chat apps, slowing response and losing context",
    },
    painSummary: {
      zh: "B2B 客户不会按你规定填表单。他们国内找微信钉钉、出海找 Slack 和 WhatsApp，传统 CRM 靠销售手动抄录永远滞后。",
      en: "B2B buyers message wherever they already work. Traditional CRMs rely on manual copy-paste, leaving pipelines stale and forecasts unreliable.",
    },
    painPoints: [
      {
        zh: "微信单聊、钉钉群、Slack 频道和 WhatsApp 里的客户需求各自孤立，老板永远看不到真实漏斗和丢单原因。",
        en: "Inquiries split across WeChat, DingTalk, Slack, and WhatsApp leave leadership blind to real pipeline health and deal blockers.",
      },
      {
        zh: "售前反复回答相同规格、案例和交付周期问题，但一旦换人跟进，历史承诺和报价版本全靠翻聊天记录。",
        en: "Pre-sales teams answer repetitive spec questions while prior commitments and quote revisions get buried in chat history.",
      },
      {
        zh: "销售为了抢单口头答应账期或赠送实施服务，事后才发现未走审批，交付和财务被迫兜底。",
        en: "Reps verbally promise custom payment terms or extra services to close faster, creating unapproved liabilities for finance and delivery.",
      },
    ],
    failureCase: {
      zh: "典型事故场景：海外客户在 WhatsApp 追问定制交付周期与阶梯报价。FDBase 将对话自动关联到商机卡片，AI 按已批准的售前资料起草回复草稿；一旦涉及账期延长或非标折扣，自动挂起并推送到销售总监的钉钉/手机端审批。",
      en: "Typical failure mode: an overseas prospect asks on WhatsApp for custom lead times and tiered pricing. FDBase links the thread to the opportunity card, drafts a grounded reply, and pauses any non-standard discount or payment term for director approval.",
    },
    ontologySummary: {
      zh: "以销售商机模板为核心骨架，四类高频通讯通道以独立隔离插件挂载，线索、客户、商机与审批流在同一个库里实时联动。",
      en: "Built on the Sales CRM starter pack with isolated channel plugins—keeping leads, accounts, deals, and approvals unified in one database.",
    },
    ontologyNodes: [
      {
        name: { zh: "多渠道线索 Lead", en: "Omnichannel Lead" },
        detail: {
          zh: "来源通道 · 联系人 · 需求摘要",
          en: "Source channel · Contact · Need summary",
        },
      },
      {
        name: { zh: "客户与决策链 Account", en: "Account & Stakeholders" },
        detail: {
          zh: "行业规模 · 采购角色 · 跟进历史",
          en: "Segment · Buying committee · History",
        },
      },
      {
        name: { zh: "商机看板 Opportunity", en: "Deal Pipeline" },
        detail: {
          zh: "阶段概率 · 预计成交额 · 下一步动作",
          en: "Stage · Forecast value · Next action",
        },
      },
      {
        name: { zh: "报价与审批 Quote Approval", en: "Quote Approval" },
        detail: {
          zh: "折扣/账期差异 · 审批人签批 · 审计记录",
          en: "Terms diff · Approver sign-off · Audit log",
        },
      },
    ],
    guardrails: [
      {
        mode: "acl",
        trigger: {
          zh: "分区域销售团队查数与跟进",
          en: "Regional sales reps querying deals",
        },
        policy: {
          zh: "按大区与负责人实行行级权限隔离，每位销售和 AI 仅能检索自己名下或已共享的商机与客户记录。",
          en: "Row-level ownership policies ensure each rep—and their AI assistant—only reads deals and accounts within their territory.",
        },
      },
      {
        mode: "hitl",
        trigger: {
          zh: "修改报价金额、账期或发送正式方案",
          en: "Editing deal price, terms, or sending quotes",
        },
        policy: {
          zh: "所有对外报价变更先生成审批卡，支持在手机端、钉钉或 Slack 中查看改动前后对比并一键批准或驳回。",
          en: "Every pricing or payment-term change generates a diff approval card reviewable from mobile, DingTalk, or Slack before execution.",
        },
      },
      {
        mode: "mask",
        trigger: {
          zh: "AI 自动生成售前方案与回复建议",
          en: "AI drafting pre-sales replies",
        },
        policy: {
          zh: "自动隐藏内部底价、竞品机密备注与未公开客户名单，保证对外沟通草稿安全可用。",
          en: "Internal cost notes, competitor intel, and restricted customer names are stripped before draft generation.",
        },
      },
    ],
    extensionSlugs: [
      "crm-pipeline",
      "ext-webhook-ingest",
      "tone-slate-pro",
    ],
    installNote: {
      zh: "官方签名注册表提供零厂商绑定的 CRM 模板与签名 Webhook 引擎；飞书、企微、邮件、Slack 等第三方 SaaS 通道按 ADR-0002 通过标准 MCP、SKILL.md 或社区插件按需接入。",
      en: "The signed registry provides the zero-vendor CRM template and Webhook Ingest engine; connect 3rd-party SaaS channels (Feishu, WeCom, Email, Slack) via standard MCP, SKILL.md, or community plugins per ADR-0002.",
    },
  },
  {
    slug: "enterprise-kb",
    commercial: false,
    profileName: "enterprise-kb",
    tabLabel: { zh: "私有知识库与会议", en: "Private KB & Meetings" },
    eyebrow: { zh: "开源起步蓝图 · 知识库", en: "Open-Source Starter · KB" },
    title: {
      zh: "零泄密企业私有知识库与会议沉淀",
      en: "Zero-Leak Enterprise Private Knowledge Base & Meetings",
    },
    subtitle: {
      zh: "同步飞书文档、Notion、Confluence 并完整继承原权限，群聊提问严格按最小交集防串味，配合 macOS 双轨会议纪要自动入库。",
      en: "Mirror Feishu Docs, Notion, and Confluence with intact ACLs, enforce minimal-intersection retrieval in public channels, and capture macOS dual-track meetings privately.",
    },
    cardSummary: {
      zh: "跨平台文档权限 1:1 镜像同步、公共群防泄密检索护栏、macOS 桌面端双轨录音转纪要与行动项自动沉淀。",
      en: "ACL-preserving doc mirroring, public-channel leak guards, and native macOS dual-track meeting capture in one private workspace.",
    },
    audience: {
      zh: "CTO · 信息安全负责人 · 研发与职能管理者",
      en: "CTOs · Security Leads · Engineering & Ops Leaders",
    },
    metrics: [
      {
        value: { zh: "1:1 ACL", en: "1:1 ACL" },
        label: { zh: "完整继承源文档可见范围", en: "Mirrors upstream doc permissions" },
      },
      {
        value: { zh: "最小交集", en: "Min-intersection" },
        label: { zh: "公共群聊物理拦截私密文档", en: "Blocks private docs in public rooms" },
      },
      {
        value: { zh: "双轨本地", en: "Dual-track local" },
        label: { zh: "macOS 桌面会议采集与沉淀", en: "macOS desktop meeting capture" },
      },
    ],
    painTitle: {
      zh: "把公司文档喂进无权限平铺检索库，等于给全员开了后门",
      en: "Dumping company docs into a flat unpermissioned index leaks secrets to everyone",
    },
    painSummary: {
      zh: "企业做 AI 知识库最大的拦路虎从来不是模型不够聪明，而是“老板能看的薪酬和战略文档，被实习生在群里顺手问出来了”。",
      en: "The biggest blocker to enterprise AI search isn't model quality—it's accidentally surfacing board memos or payroll docs when someone asks a question in a shared channel.",
    },
    painPoints: [
      {
        zh: "团队文档分散在飞书知识库、Notion 和 Confluence，传统同步方案一入库就丢掉原始权限，所有内容变成全员可检索。",
        en: "Docs split across Feishu, Notion, and Confluence lose their upstream ACLs the moment a generic sync pipeline indexes them.",
      },
      {
        zh: "高管或管理员在公共项目群里 @AI 提问，如果系统按提问者个人权限查库，会把仅高管可见的机密摘要直接发进大群。",
        en: "When an executive @mentions AI in a public #channel, naive user-level retrieval posts confidential excerpts straight into the room.",
      },
      {
        zh: "大量真实决策发生在日常线上/线下会议里，用第三方云端会议机器人既要进群录屏显得突兀，又担心敏感商业讨论外流。",
        en: "Critical decisions happen in meetings, but cloud bots joining every call feel intrusive and upload sensitive audio to third-party servers.",
      },
    ],
    failureCase: {
      zh: "典型防泄密验证：财务 VP 在公共 #sales-general 群里询问合同底价或董事会纪要。FDBase 会自动切换到频道级最小交集身份（仅检索群内全员都可见的文档），物理排除受限文件；唯有回到私人单聊且具备权限时才返回完整引用。",
      en: "Leak-prevention in action: even when a VP asks about restricted board notes in public #sales-general, FDBase intersects caller permissions with the channel scope, physically excluding private docs until queried in an authorized 1-on-1 DM.",
    },
    ontologySummary: {
      zh: "用统一虚拟文件系统 (VFS) 与权限镜像把多源文档和桌面端会议纪要收归自有底座，并可套用企业冷灰主题一键换标交付。",
      en: "A unified virtual file layer with ACL parity brings multi-source docs and desktop meeting notes under your own governance—styled with white-label themes.",
    },
    ontologyNodes: [
      {
        name: { zh: "上游文档源 Upstream Docs", en: "Upstream Docs" },
        detail: {
          zh: "飞书文档 · Notion · Confluence 增量同步",
          en: "Feishu Docs · Notion · Confluence incremental sync",
        },
      },
      {
        name: { zh: "权限镜像层 ACL Parity", en: "ACL Mirror Layer" },
        detail: {
          zh: "部门/角色/协作者权限实时对齐",
          en: "Group, role & collaborator parity",
        },
      },
      {
        name: { zh: "会议纪要沉淀 Meetings", en: "Meeting Capture" },
        detail: {
          zh: "macOS 系统音频+麦克风双轨沉淀",
          en: "macOS system + mic dual-track notes",
        },
      },
      {
        name: { zh: "受控检索与引用 Grounded Search", en: "Guarded Retrieval" },
        detail: {
          zh: "频道最小交集过滤 · 原文段落溯源",
          en: "Channel min-intersection · Source citations",
        },
      },
    ],
    guardrails: [
      {
        mode: "acl",
        trigger: {
          zh: "飞书 / Notion / Confluence 文档权限变更",
          en: "Upstream permission changes",
        },
        policy: {
          zh: "连接器同步内容的同时镜像维护访问控制列表，某员工一旦移出文档协作者，AI 检索结果即刻不可见。",
          en: "Connectors mirror ACLs alongside content: revoke a collaborator upstream and AI retrieval drops that document immediately.",
        },
      },
      {
        mode: "mask",
        trigger: {
          zh: "公共 #channel 群聊中 @AI 检索知识库",
          en: "@AI search inside a public #channel",
        },
        policy: {
          zh: "强制执行最小交集护栏（仅匹配该频道全员共享权限），彻底杜绝管理员在群里误把私密材料泄给全员。",
          en: "Enforces channel minimal-intersection scope so an admin's private files can never leak into a shared group thread.",
        },
      },
      {
        mode: "hitl",
        trigger: {
          zh: "macOS 会议纪要提取任务写回项目表",
          en: "Turning meeting notes into action items",
        },
        policy: {
          zh: "桌面端本地完成系统声与人声双轨采集与纪要整理，写入公共项目任务或分发参会人前由主持人一键核对确认。",
          en: "Desktop captures system + mic tracks without cloud bots; the host reviews extracted tasks before publishing to team tables.",
        },
      },
    ],
    extensionSlugs: [
      "kb-wiki-ops",
      "ext-office-refinery",
      "ext-matrix-extractor",
      "tone-slate-pro",
    ],
    installNote: {
      zh: "官方签名注册表提供零出站纯 Rust Office 文档精炼引擎、矩阵提取器与活水知识库模板；飞书文档、Notion、Confluence 等外部同步按 ADR-0002 通过标准 MCP、SKILL.md 或社区插件接入。",
      en: "The signed registry ships the zero-egress Office Refinery, Matrix Extractor, and Living KB template; connect external doc platforms (Feishu, Notion, Confluence) via standard MCP, SKILL.md, or community plugins per ADR-0002.",
    },
  },
];

function normalizeSolutionSlug(value?: string): SolutionSlug | null {
  if (!value) return null;
  if (value === "foreign-trade") return "trade";
  if (value === "renovation") return "interior-renovation";
  if (value === "manufacturing") return "oem-manufacturing";
  if (
    value === "trade" ||
    value === "law-firm" ||
    value === "interior-renovation" ||
    value === "oem-manufacturing" ||
    value === "sales-crm" ||
    value === "enterprise-kb"
  ) {
    return value;
  }
  return null;
}

function getTierBadgeText(tier: RegistryTier, locale: Locale): string {
  if (locale === "zh") {
    if (tier === "tier1") return "Tier 1 · 模板配置";
    if (tier === "tier1.5") return "Tier 1.5 · 原生视图";
    return "Tier 2 · 独立隔离";
  }
  if (tier === "tier1") return "Tier 1 · Template";
  if (tier === "tier1.5") return "Tier 1.5 · Native UI";
  return "Tier 2 · Isolated";
}

function getEgressLabel(entry: RegistryEntry, locale: Locale): {
  isOffline: boolean;
  text: string;
} {
  const domains = entry.egressDomains ?? [];
  if (domains.length === 0) {
    return {
      isOffline: true,
      text: locale === "zh" ? "离线无外联" : "0 egress · Offline",
    };
  }
  if (domains.length === 1) {
    return {
      isOffline: false,
      text: domains[0],
    };
  }
  return {
    isOffline: false,
    text: `${domains[0]} +${domains.length - 1}`,
  };
}

function buildInstallScript(
  solution: SolutionDefinition,
  resolvedEntries: RegistryEntry[],
  locale: Locale,
): string {
  const commentInit =
    locale === "zh"
      ? `# 1. 初始化并应用「${solution.title.zh}」运行档位`
      : `# 1. Initialize workspace with the ${solution.title.en} profile`;
  const commentInstall =
    locale === "zh"
      ? "# 2. 安装该方案所需的全部官方认证扩展与模板"
      : "# 2. Install all verified templates, connectors, and channels";

  const installLines =
    resolvedEntries.length > 0
      ? resolvedEntries.map((entry) => getEntryInstallCommand(entry))
      : solution.extensionSlugs.map((s) => `fdbase ext install ${s}`);

  return [
    commentInit,
    `fdbase init --profile ${solution.profileName}`,
    "",
    commentInstall,
    ...installLines,
  ].join("\n");
}

function buildMailtoHref(subject: string): string {
  return `${LINKS.businessEmail}?subject=${encodeURIComponent(subject)}`;
}

function SolutionIcon({ slug }: { slug: SolutionSlug }) {
  const cls = "h-5 w-5 text-[var(--tone-ink)]";
  switch (slug) {
    case "trade":
      return <Globe2 className={cls} strokeWidth={1.6} />;
    case "law-firm":
      return <Scale className={cls} strokeWidth={1.6} />;
    case "interior-renovation":
      return <Building2 className={cls} strokeWidth={1.6} />;
    case "oem-manufacturing":
      return <Factory className={cls} strokeWidth={1.6} />;
    case "sales-crm":
      return <BriefcaseBusiness className={cls} strokeWidth={1.6} />;
    case "enterprise-kb":
      return <BookOpenCheck className={cls} strokeWidth={1.6} />;
  }
}

function GuardrailModeLabel({
  mode,
  locale,
}: {
  mode: GuardrailRule["mode"];
  locale: Locale;
}) {
  const isZh = locale === "zh";
  const text =
    mode === "hitl"
      ? isZh
        ? "人工拍板 · HITL"
        : "Human Sign-Off · HITL"
      : mode === "mask"
        ? isZh
          ? "字段剥敏 · PSP"
          : "Field Masking · PSP"
        : isZh
          ? "行级隔离 · OSP/ACL"
          : "Row Isolation · OSP/ACL";

  return (
    <span className="inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink-secondary)]">
      {text}
    </span>
  );
}

export function SolutionsPage({
  locale,
  slug,
  entries,
  onNavigate,
}: SolutionsPageProps) {
  const isZh = locale === "zh";
  const pick = (text: BilingualText) => (isZh ? text.zh : text.en);

  const entryMap = useMemo(() => {
    const map = new Map<string, RegistryEntry>();
    for (const item of entries) {
      map.set(item.slug, item);
    }
    return map;
  }, [entries]);

  const switcherOptions = useMemo<ReadonlyArray<ToneSegmentedOption<SwitcherValue>>>(
    () => [
      { value: "overview", label: isZh ? "方案总览" : "Overview" },
      ...SOLUTIONS.map((sol) => ({
        value: sol.slug as SwitcherValue,
        label: isZh ? sol.tabLabel.zh : sol.tabLabel.en,
      })),
    ],
    [isZh],
  );

  const normalizedSlug = normalizeSolutionSlug(slug);
  const isUnknownSlug = Boolean(slug && !normalizedSlug);
  const activeSolution = normalizedSlug
    ? SOLUTIONS.find((item) => item.slug === normalizedSlug) ?? null
    : null;
  const activeTab: SwitcherValue = activeSolution ? activeSolution.slug : "overview";

  const commercialSolutions = useMemo(
    () => SOLUTIONS.filter((item) => item.commercial),
    [],
  );
  const starterSolutions = useMemo(
    () => SOLUTIONS.filter((item) => !item.commercial),
    [],
  );

  const handleSwitcherChange = (next: SwitcherValue) => {
    if (next === "overview") {
      onNavigate("/solutions");
    } else {
      onNavigate(`/solutions/${next}`);
    }
  };

  if (isUnknownSlug) {
    return (
      <div className={`${CONTAINER} pt-10 pb-24 sm:pt-14`}>
        <section className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-6 py-16 text-center">
          <h1 className="text-[22px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "未找到该行业方案" : "Solution not found"}
          </h1>
          <p className="mx-auto mt-2 max-w-[460px] text-[14.5px] text-[var(--tone-ink-secondary)]">
            {isZh
              ? "请选择以下商业精装样板房或开源起步蓝图，或返回方案总览查看全部行业。"
              : "Choose one of our live commercial Fit-Out showrooms or starter blueprints below."}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <ToneButton
              variant="primary"
              size="md"
              render={
                <a
                  href="/solutions"
                  onClick={(e) => handleInternalLinkClick(e, "/solutions", onNavigate)}
                />
              }
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.6} />
              <span>{isZh ? "返回方案总览" : "All Solutions"}</span>
            </ToneButton>
            {SOLUTIONS.map((sol) => (
              <ToneButton
                key={sol.slug}
                variant="secondary"
                size="md"
                render={
                  <a
                    href={`/solutions/${sol.slug}`}
                    onClick={(e) =>
                      handleInternalLinkClick(e, `/solutions/${sol.slug}`, onNavigate)
                    }
                  />
                }
              >
                <span>{pick(sol.tabLabel)}</span>
              </ToneButton>
            ))}
          </div>
        </section>
      </div>
    );
  }

  const activeShowroom: CommercialFitoutShowroom | null =
    activeSolution &&
    (activeSolution.slug === "trade" ||
      activeSolution.slug === "law-firm" ||
      activeSolution.slug === "interior-renovation" ||
      activeSolution.slug === "oem-manufacturing")
      ? COMMERCIAL_SHOWROOMS[activeSolution.slug]
      : null;

  return (
    <div className={`${CONTAINER} pt-10 pb-20 sm:pt-14 sm:pb-24`}>
      {/* Top Breadcrumb for detail slugs */}
      {activeSolution && (
        <nav
          aria-label={isZh ? "面包屑" : "Breadcrumb"}
          className="mb-5 flex flex-wrap items-center gap-1.5 text-[13px] text-[var(--tone-ink-muted)]"
        >
          <a
            href="/solutions"
            onClick={(e) => handleInternalLinkClick(e, "/solutions", onNavigate)}
            className="tone-focus tone-link-transition rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            {isZh ? "行业方案" : "Solutions"}
          </a>
          <ChevronRight
            aria-hidden="true"
            className="h-3.5 w-3.5 text-[var(--tone-ink-faint)]"
          />
          <span aria-current="page" className="truncate font-medium text-[var(--tone-ink)]">
            {pick(activeSolution.tabLabel)}
          </span>
        </nav>
      )}

      {/* Header */}
      <header className="max-w-[820px]">
        {activeShowroom && (
          <div className="mb-3 inline-flex items-center gap-2 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1 text-[12px] font-medium text-[var(--tone-ink-secondary)]">
            <Lock className="h-3.5 w-3.5 text-[var(--tone-ink)]" strokeWidth={1.7} />
            <span>{pick(activeShowroom.badge)}</span>
          </div>
        )}
        <h1 className="text-[clamp(1.85rem,3.6vw,2.65rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {activeSolution
            ? pick(activeSolution.title)
            : isZh
              ? "实机可验的行业精装样板房与起步方案"
              : "Live Commercial Fit-Out Showrooms & Starter Blueprints"}
        </h1>
        <p className="mt-3.5 text-[15.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
          {activeSolution
            ? pick(activeSolution.subtitle)
            : isZh
              ? "FDBase 核心底座与基础插件开源免费自托管；面向高频复杂垂直行业，FDBase 提供商业精装样板房（签名 .fdbpkg），按示范数据演练 6 大核心业务防线，支持预约 1 对 1 演示与 1–2 周机房落地。"
              : "FDBase core and base plugins are open-source and free to self-host. For demanding vertical workflows, we deliver signed commercial Fit-Out bundles (.fdbpkg)—explore 6 interactive guardrail scenes with demo data first, then book a 1-on-1 demo."}
        </p>
        {activeSolution && (
          <p className="mt-2.5 text-[13px] text-[var(--tone-ink-muted)]">
            {pick(activeSolution.audience)}
          </p>
        )}
      </header>

      {/* Switcher Bar */}
      <nav
        aria-label={isZh ? "切换行业方案" : "Switch industry solution"}
        className="mt-7 border-y border-[var(--tone-border-subtle)] py-4"
      >
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:hidden">
          {switcherOptions.map((opt) => {
            const optPath = opt.value === "overview" ? "/solutions" : `/solutions/${opt.value}`;
            const isActive = opt.value === activeTab;
            return (
              <a
                key={opt.value}
                href={optPath}
                aria-current={isActive ? "page" : undefined}
                onClick={(e) => handleInternalLinkClick(e, optPath, onNavigate)}
                className={
                  isActive
                    ? "tone-focus tone-pressable tone-touch-target flex min-h-[44px] min-w-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-3 py-2 text-center text-[13.5px] leading-[1.3] font-semibold text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                    : "tone-focus tone-pressable tone-touch-target flex min-h-[44px] min-w-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-center text-[13.5px] leading-[1.3] font-medium text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border)] hover:text-[var(--tone-ink)]"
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
            ariaLabel={isZh ? "选择行业方案" : "Select industry solution"}
            options={switcherOptions}
            value={activeTab}
            onChange={handleSwitcherChange}
          />
        </div>
      </nav>

      {/* OVERVIEW MODE */}
      {!activeSolution ? (
        <>
          {/* Flagship Commercial Fit-Out Showrooms (2 Featured Cards with Live Screenshots) */}
          <section
            aria-labelledby="commercial-showrooms-heading"
            className="mt-10"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div>
                <h2
                  id="commercial-showrooms-heading"
                  className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
                >
                  {isZh
                    ? "商业行业精装样板房（示范数据可验 · 签名 .fdbpkg 交付）"
                    : "Commercial Industry Fit-Out Showrooms (Demo Data · Signed .fdbpkg)"}
                </h2>
                <p className="mt-1.5 text-[14px] text-[var(--tone-ink-secondary)]">
                  {isZh
                    ? "底座 FDBase 开源透明；以下商业精装包由FDBase闭源交付，按行业沉淀数据本体、零信任权限与审批闭环。"
                    : "Built on the open-source FDBase core; delivered as commercially licensed, Ed25519-signed vertical bundles."}
                </p>
              </div>
              <a
                href={buildMailtoHref(
                  isZh
                    ? "预约 1 对 1 演示：FDBase 商业行业精装样板房"
                    : "Book 1-on-1 Demo: FDBase Commercial Fit-Out Showrooms",
                )}
                className="tone-focus tone-link-transition inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
              >
                <Mail className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>{isZh ? "预约 1 对 1 演示" : "Book 1-on-1 Demo"}</span>
              </a>
            </div>

            <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
              {commercialSolutions.map((sol) => {
                const showroom = COMMERCIAL_SHOWROOMS[sol.slug as CommercialShowroomSlug];
                const path = `/solutions/${sol.slug}`;
                return (
                  <article
                    key={sol.slug}
                    className="tone-card flex min-w-0 flex-col overflow-hidden"
                  >
                    <a
                      href={path}
                      onClick={(e) => handleInternalLinkClick(e, path, onNavigate)}
                      className="tone-focus group block w-full border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-4 transition-colors duration-200 hover:bg-[var(--tone-bg-stage)]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
                          <Lock className="h-3 w-3" strokeWidth={1.8} />
                          <span>{pick(showroom.badge)}</span>
                        </span>
                        <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                          {isZh ? "6 大核心防线 · 示范数据" : "6 Core Guardrails · Demo Data"}
                        </span>
                      </div>
                      <p className="mt-2.5 text-[12.5px] font-medium text-[var(--tone-ink-secondary)]">
                        {pick(showroom.demoCompany)}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {showroom.screenshots.slice(0, 3).map((slide, slideIndex) => (
                          <span
                            key={slide.id}
                            className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--tone-ink-muted)]"
                          >
                            {`0${slideIndex + 1}`} · {pick(slide.shortLabel)}
                          </span>
                        ))}
                      </div>
                    </a>

                    <div className="flex flex-1 flex-col justify-between p-5">
                      <div>

                        <h3 className="mt-3 text-[17px] leading-[1.34] font-semibold text-[var(--tone-ink)]">
                          <a
                            href={path}
                            onClick={(e) => handleInternalLinkClick(e, path, onNavigate)}
                            className="tone-focus rounded-[var(--tone-radius-sm)] hover:underline"
                          >
                            {pick(sol.title)}
                          </a>
                        </h3>

                        <p className="mt-2 text-[13.5px] leading-[1.64] text-[var(--tone-ink-secondary)]">
                          {pick(sol.cardSummary)}
                        </p>

                        {/* 5 Core Pain-Point Tags */}
                        <ul
                          aria-label={isZh ? "核心痛点与防线" : "Key capabilities"}
                          className="mt-3.5 flex flex-wrap gap-1.5"
                        >
                          {showroom.painTags.map((tag) => (
                            <li
                              key={tag.en}
                              className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[12px] font-medium text-[var(--tone-ink-secondary)]"
                            >
                              {pick(tag)}
                            </li>
                          ))}
                        </ul>
                      </div>

                      <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-4">
                        <span className="text-[12px] text-[var(--tone-ink-muted)]">
                          {isZh ? "1–2 周落地 · L5 永不覆盖" : "1–2 wk · L5 safe"}
                        </span>
                        <ToneButton
                          variant="primary"
                          size="sm"
                          render={
                            <a
                              href={path}
                              onClick={(e) => handleInternalLinkClick(e, path, onNavigate)}
                            />
                          }
                        >
                          <span>{isZh ? "查看精装方案" : "Inspect Fit-Out"}</span>
                          <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                        </ToneButton>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          {/* Open-Source Starter Blueprints (Existing Solutions Preserved) */}
          <section
            aria-labelledby="starter-blueprints-heading"
            className="mt-12 border-t border-[var(--tone-border-subtle)] pt-10"
          >
            <div>
              <h2
                id="starter-blueprints-heading"
                className="text-[18px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
              >
                {isZh ? "开源免费起步蓝图（Apache-2.0 生态组合）" : "Open-Source Starter Blueprints (Apache-2.0)"}
              </h2>
              <p className="mt-1 text-[14px] text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "适合企业 IT 与开发者直接从官方扩展商店一键装配自建。"
                  : "Install directly from the signed open-source registry for self-hosted teams."}
              </p>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-5 md:grid-cols-2">
              {starterSolutions.map((sol) => {
                const path = `/solutions/${sol.slug}`;
                const resolved = sol.extensionSlugs
                  .map((itemSlug) => entryMap.get(itemSlug))
                  .filter((item): item is RegistryEntry => Boolean(item));
                const resolvedCount =
                  resolved.length > 0 ? resolved.length : sol.extensionSlugs.length;

                return (
                  <a
                    key={sol.slug}
                    href={path}
                    onClick={(e) => handleInternalLinkClick(e, path, onNavigate)}
                    className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 flex-col justify-between p-6 hover:border-[var(--tone-border-strong)]"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-3">
                        <SolutionIcon slug={sol.slug} />
                        <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                          {pick(sol.eyebrow)}
                        </span>
                      </div>

                      <h3 className="mt-4 text-[17.5px] leading-[1.32] font-semibold text-[var(--tone-ink)]">
                        {pick(sol.title)}
                      </h3>
                      <p className="mt-2 text-[14px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                        {pick(sol.cardSummary)}
                      </p>
                    </div>

                    <div className="mt-6 border-t border-[var(--tone-border-subtle)] pt-4">
                      <div className="flex items-center justify-between gap-2 text-[13px] text-[var(--tone-ink-muted)]">
                        <span className="tone-tabular font-mono text-[12px]">
                          {isZh
                            ? `含 ${resolvedCount} 个开源认证扩展`
                            : `${resolvedCount} open-source extensions`}
                        </span>
                        <span className="tone-link-transition inline-flex items-center gap-1 font-medium text-[var(--tone-ink)]">
                          <span>{isZh ? "查看蓝图" : "View blueprint"}</span>
                          <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                        </span>
                      </div>
                    </div>
                  </a>
                );
              })}
            </div>
          </section>

          {/* Architectural Composing Strip */}
          <section
            aria-label={isZh ? "组合与交付原则" : "How Fit-Out packs compose"}
            className="mt-12 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-6 sm:p-8"
          >
            <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
              <div>
                <div className="flex items-center gap-2 text-[14.5px] font-semibold text-[var(--tone-ink)]">
                  <Layers className="h-4 w-4 text-[var(--tone-ink-secondary)]" strokeWidth={1.7} />
                  <h3>{isZh ? "底座开源透明，精装按需选购" : "Open-source core, commercial fit-outs"}</h3>
                </div>
                <p className="mt-2 text-[13.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                  {isZh
                    ? "核心服务端与基础插件全部开源可审计、单企业私有化自用免费；垂直行业商业精装包以签名 .fdbpkg 按商业授权交付。"
                    : "Core server and base plugins remain open-source and auditable; vertical Fit-Out packs ship as commercially licensed signed .fdbpkg bundles."}
                </p>
              </div>

              <div>
                <div className="flex items-center gap-2 text-[14.5px] font-semibold text-[var(--tone-ink)]">
                  <ShieldCheck
                    className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                    strokeWidth={1.7}
                  />
                  <h3>{isZh ? "同一套安全微核兜底" : "One security microkernel"}</h3>
                </div>
                <p className="mt-2 text-[13.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                  {isZh
                    ? "行级隔离（OSP）、敏感字段剥敏（PSP）、公共群最小交集检索与 L1 人工审批护栏由底座统一执行，AI 无论从哪个入口进入都绕不开。"
                    : "Row-level OSP, field-level PSP masking, public-channel guards, and L1 HITL approvals are enforced by the core across every UI and chat entry."}
                </p>
              </div>

              <div>
                <div className="flex items-center gap-2 text-[14.5px] font-semibold text-[var(--tone-ink)]">
                  <Workflow
                    className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                    strokeWidth={1.7}
                  />
                  <h3>{isZh ? "80% 骨架 + 20% L5 永不覆盖" : "80% backbone + 20% L5 overlay"}</h3>
                </div>
                <p className="mt-2 text-[13.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                  {isZh
                    ? "三层叠加机制将行业精装包与企业自定义字段、红线规则完全分离，交付后随时平滑升级新版本或一键原子回滚。"
                    : "RFC 7396 three-layer overlays keep vertical Fit-Out packs separate from tenant custom fields, ensuring zero-overwrite upgrades and 1-click rollbacks."}
                </p>
              </div>
            </div>
          </section>

          {/* Bottom Next Step CTAs */}
          <section className="mt-12 flex flex-wrap items-center justify-between gap-5 border-t border-[var(--tone-border-subtle)] pt-8">
            <div className="max-w-[540px]">
              <h2 className="text-[18px] font-semibold text-[var(--tone-ink)]">
                {isZh
                  ? "想预约 1 对 1 实机演示，或了解 1–2 周私有化交付？"
                  : "Ready for a live 1-on-1 demo or commercial Fit-Out quote?"}
              </h2>
              <p className="mt-1 text-[14px] text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "联系 business@fdbase.com 预约按您真实单据/合同现场演示，或先在浏览器 30 秒免登录试跑核心护栏。"
                  : "Contact business@fdbase.com for a tailored demo using your own workflows, or try our 30-second zero-login browser playground."}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <ToneButton
                variant="primary"
                size="md"
                render={
                  <a
                    href={buildMailtoHref(
                      isZh
                        ? "预约 1 对 1 演示：FDBase 商业行业精装样板房"
                        : "Book 1-on-1 Demo: FDBase Commercial Fit-Outs",
                    )}
                  />
                }
              >
                <Mail className="h-4 w-4" strokeWidth={1.6} />
                <span>{isZh ? "预约 1 对 1 演示" : "Book 1-on-1 Demo"}</span>
              </ToneButton>

              <ToneButton
                variant="secondary"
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

              <a
                href="/fde"
                onClick={(e) => handleInternalLinkClick(e, "/fde", onNavigate)}
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] px-1.5 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{isZh ? "FDE 交付体系" : "FDE Delivery"}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>
            </div>
          </section>
        </>
      ) : (
        /* DETAIL SOLUTION MODE */
        <SolutionDetailView
          solution={activeSolution}
          showroom={activeShowroom}
          locale={locale}
          entryMap={entryMap}
          onNavigate={onNavigate}
        />
      )}
    </div>
  );
}

interface SolutionDetailViewProps {
  solution: SolutionDefinition;
  showroom: CommercialFitoutShowroom | null;
  locale: Locale;
  entryMap: Map<string, RegistryEntry>;
  onNavigate: (path: string) => void;
}

function SolutionDetailView({
  solution,
  showroom,
  locale,
  entryMap,
  onNavigate,
}: SolutionDetailViewProps) {
  const isZh = locale === "zh";
  const pick = (text: BilingualText) => (isZh ? text.zh : text.en);

  const resolvedEntries = useMemo(
    () =>
      solution.extensionSlugs
        .map((itemSlug) => entryMap.get(itemSlug))
        .filter((item): item is RegistryEntry => Boolean(item)),
    [entryMap, solution.extensionSlugs],
  );

  const installScript = useMemo(
    () => buildInstallScript(solution, resolvedEntries, locale),
    [solution, resolvedEntries, locale],
  );

  const otherSolutions = useMemo(
    () => SOLUTIONS.filter((item) => item.slug !== solution.slug),
    [solution.slug],
  );

  // Step counter shifts gracefully when commercial showroom renders the 6-shot live gallery first
  const stepOffset = showroom ? 1 : 0;
  const fmtStep = (n: number) => String(n).padStart(2, "0");

  return (
    <div className="mt-8 space-y-14">
      {/* Key Outcomes Strip */}
      <dl className="grid grid-cols-1 gap-4 border-b border-[var(--tone-border-subtle)] pb-8 sm:grid-cols-3">
        {solution.metrics.map((metric) => (
          <div key={metric.label.en} className="space-y-1">
            <dt className="text-[13px] text-[var(--tone-ink-muted)]">{pick(metric.label)}</dt>
            <dd className="tone-tabular text-[22px] leading-[1.2] font-semibold text-[var(--tone-ink)]">
              {pick(metric.value)}
            </dd>
          </div>
        ))}
      </dl>

      {/* COMMERCIAL SHOWROOM STEP 01: Interactive 6-Shot Live Gallery */}
      {showroom && (
        <section aria-labelledby="gallery-heading" className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-3">
              <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
                01
              </span>
              <h2
                id="gallery-heading"
                className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
              >
                {isZh ? "6 大核心业务防线场景（示范数据演示）" : "6 Core Workflow Guardrail Scenes (Demo Data)"}
              </h2>
            </div>
            <span className="text-[12.5px] text-[var(--tone-ink-muted)]">
              {pick(showroom.demoCompany)}
            </span>
          </div>

          <FitoutGallery
            locale={locale}
            slides={showroom.screenshots}
            entryMap={entryMap}
            onNavigate={onNavigate}
          />
        </section>
      )}

      {/* POSITIONING & PAIN POINTS */}
      <section aria-labelledby="step-pain-heading">
        <div className="flex items-baseline gap-3">
          <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
            {fmtStep(1 + stepOffset)}
          </span>
          <h2
            id="step-pain-heading"
            className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
          >
            {showroom
              ? isZh
                ? "清晰边界与核心经营痛点"
                : "Scope Boundaries & Core Pain Points"
              : isZh
                ? "用 FDBase 之前的业务卡点"
                : "The Bottleneck Before FDBase"}
          </h2>
        </div>

        {showroom ? (
          <div className="mt-3 space-y-4">
            <p className="max-w-[780px] text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)]">
              {pick(showroom.positioningLead)}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {showroom.notList.map((item) => (
                <div
                  key={item.en}
                  className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-3 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]"
                >
                  {pick(item)}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <p className="mt-2.5 max-w-[760px] text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            <strong className="font-semibold text-[var(--tone-ink)]">
              {pick(solution.painTitle)}
            </strong>
            {" — "}
            {pick(solution.painSummary)}
          </p>
        )}

        <ul className="mt-5 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
          {solution.painPoints.map((point, idx) => (
            <li key={point.en} className="flex items-start gap-4 py-4">
              <span className="tone-tabular mt-0.5 font-mono text-[12px] text-[var(--tone-ink-faint)]">
                0{idx + 1}
              </span>
              <p className="text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
                {pick(point)}
              </p>
            </li>
          ))}
        </ul>

        <div className="mt-5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-5 py-4 text-[14px] leading-[1.7] text-[var(--tone-ink-secondary)]">
          {pick(solution.failureCase)}
        </div>
      </section>

      {/* COMMERCIAL SHOWROOM: 4-Role Zero-Trust Access Matrix */}
      {showroom && (
        <section aria-labelledby="step-roles-heading" className="space-y-4">
          <div className="flex items-baseline gap-3">
            <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
              03
            </span>
            <h2
              id="step-roles-heading"
              className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
            >
              {isZh ? "4 角色零信任权限对比（UI / API / AI 同源生效）" : "4-Role Zero-Trust Access Matrix"}
            </h2>
          </div>

          <div className="overflow-x-auto rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            <table className="w-full min-w-[680px] border-collapse text-left text-[13.5px]">
              <thead>
                <tr className="border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] text-[12.5px] font-semibold text-[var(--tone-ink-secondary)]">
                  <th className="px-4 py-3">{isZh ? "角色与身份属性" : "Persona & Attributes"}</th>
                  <th className="px-4 py-3">{isZh ? "允许访问范围" : "Allowed Scope"}</th>
                  <th className="px-4 py-3">{isZh ? "物理拦截 / 剥敏内容" : "Physically Masked / Blocked"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--tone-border-subtle)]">
                {showroom.roles.map((row) => (
                  <tr key={row.persona.en} className="align-top">
                    <td className="px-4 py-3.5">
                      <p className="font-semibold text-[var(--tone-ink)]">{pick(row.persona)}</p>
                      <p className="mt-1 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                        {row.attrs}
                      </p>
                    </td>
                    <td className="px-4 py-3.5 leading-[1.6] text-[var(--tone-ink-secondary)]">
                      {pick(row.visible)}
                    </td>
                    <td className="px-4 py-3.5 leading-[1.6] text-[var(--tone-ink)]">
                      {pick(row.blocked)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ONTOLOGY + GUARDRAILS + VERIFIED PLUGINS */}
      <section aria-labelledby="step-blueprint-heading" className="space-y-9">
        <div>
          <div className="flex items-baseline gap-3">
            <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
              {fmtStep(showroom ? 4 : 2)}
            </span>
            <h2
              id="step-blueprint-heading"
              className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
            >
              {isZh ? "数据本体、权限护栏与配套官方插件" : "Ontology, Guardrails & Official Plugins"}
            </h2>
          </div>
          <p className="mt-2.5 max-w-[760px] text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            {pick(solution.ontologySummary)}
          </p>
        </div>

        {/* Ontology Object Chain */}
        <div>
          <h3 className="text-[14.5px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "核心业务对象与关联关系（Ontology）" : "Connected Business Objects (Ontology)"}
          </h3>
          <ol className="mt-3.5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {solution.ontologyNodes.map((node, idx) => (
              <li
                key={node.name.en}
                className="flex flex-col justify-between rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-faint)]">
                    0{idx + 1}
                  </span>
                  {idx < solution.ontologyNodes.length - 1 && (
                    <ArrowRight
                      aria-hidden="true"
                      className="hidden h-3.5 w-3.5 text-[var(--tone-ink-faint)] lg:block"
                      strokeWidth={1.6}
                    />
                  )}
                </div>
                <div className="mt-3">
                  <p className="text-[14.5px] font-semibold text-[var(--tone-ink)]">
                    {pick(node.name)}
                  </p>
                  <p className="mt-1 text-[13px] leading-[1.55] text-[var(--tone-ink-secondary)]">
                    {pick(node.detail)}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </div>

        {/* Guarded HITL Actions & Policies */}
        <div>
          <h3 className="text-[14.5px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "权限护栏与人工审批规则（HITL）" : "Access Policies & Human-in-the-Loop Guardrails"}
          </h3>
          <div className="mt-3.5 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
            {solution.guardrails.map((rule) => (
              <div
                key={rule.trigger.en}
                className="grid grid-cols-1 gap-3 py-4 md:grid-cols-[260px_1fr] md:gap-6"
              >
                <div className="space-y-1.5">
                  <GuardrailModeLabel mode={rule.mode} locale={locale} />
                  <p className="text-[14px] font-semibold text-[var(--tone-ink)]">
                    {pick(rule.trigger)}
                  </p>
                </div>
                <p className="flex items-start gap-2.5 text-[14px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                  <CheckCircle2
                    aria-hidden="true"
                    className="mt-1 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                    strokeWidth={1.8}
                  />
                  <span>{pick(rule.policy)}</span>
                </p>
              </div>
            ))}
          </div>
        </div>

        {/* Selected Verified Extensions (Live from Registry entries) */}
        {resolvedEntries.length > 0 && (
          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-[14.5px] font-semibold text-[var(--tone-ink)]">
                {isZh
                  ? "协同装配的官方开源扩展（点击查看安全详情与校验和）"
                  : "Official Open-Source Plugins Composed (Security & Checksums)"}
              </h3>
              <a
                href="/extensions"
                onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
                className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{isZh ? "浏览全部生态目录" : "Browse full store"}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>
            </div>

            <div className="mt-3.5 grid grid-cols-1 gap-4 md:grid-cols-2">
              {resolvedEntries.map((entry) => {
                const extPath = `/extensions/${entry.slug}`;
                const egress = getEgressLabel(entry, locale);
                return (
                  <a
                    key={entry.slug}
                    href={extPath}
                    onClick={(e) => handleInternalLinkClick(e, extPath, onNavigate)}
                    className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 items-start gap-3.5 p-4 hover:border-[var(--tone-border-strong)]"
                  >
                    <ExtensionIcon slug={entry.slug} species={entry.species} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="truncate text-[15px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                          {getExtensionTitle(entry, locale)}
                        </h4>
                        <span className="tone-tabular shrink-0 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                          v{entry.version}
                        </span>
                      </div>

                      <p className="mt-1 line-clamp-2 text-[13.5px] leading-[1.55] text-[var(--tone-ink-secondary)]">
                        {getExtensionSummary(entry, locale)}
                      </p>

                      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px]">
                        <span className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[var(--tone-ink-secondary)]">
                          {getTierBadgeText(entry.tier, locale)}
                        </span>
                        <span
                          className={
                            egress.isOffline
                              ? "inline-flex items-center gap-1 font-medium text-[var(--tone-success)]"
                              : "inline-flex items-center gap-1 font-mono text-[var(--tone-ink-muted)]"
                          }
                        >
                          {egress.isOffline && (
                            <ShieldCheck
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0"
                              strokeWidth={1.8}
                            />
                          )}
                          <span className="truncate">{egress.text}</span>
                        </span>
                      </div>
                    </div>
                  </a>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* COMMERCIAL: 80/20 L5 Tenant Overlay + Private Delivery OR STARTER: Ready-to-Run Install Script */}
      {showroom ? (
        <section aria-labelledby="step-overlay-heading" className="space-y-5">
          <div className="flex items-baseline gap-3">
            <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
              05
            </span>
            <h2
              id="step-overlay-heading"
              className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
            >
              {isZh
                ? "80% 通用骨架 + 20% L5 软装无损换皮（1–2 周私有化交付）"
                : "80% Universal Backbone + 20% L5 Tenant Overlay (1–2 Week Rollout)"}
            </h2>
          </div>

          <p className="max-w-[780px] text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            {pick(showroom.overlaySummary)}
          </p>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {showroom.overlayVariants.map((variant) => (
              <div
                key={variant.industry.en}
                className="flex flex-col justify-between rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[15px] font-semibold text-[var(--tone-ink)]">
                      {pick(variant.industry)}
                    </h3>
                    <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                      {pick(variant.leadTime)}
                    </span>
                  </div>
                  <p className="mt-2.5 text-[13px] leading-[1.58] text-[var(--tone-ink-secondary)]">
                    <strong className="font-medium text-[var(--tone-ink)]">
                      {isZh ? "L5 扩展字段：" : "L5 fields: "}
                    </strong>
                    {pick(variant.fields)}
                  </p>
                  <p className="mt-1.5 text-[13px] leading-[1.58] text-[var(--tone-ink-secondary)]">
                    <strong className="font-medium text-[var(--tone-ink)]">
                      {isZh ? "规则与核验：" : "Rules: "}
                    </strong>
                    {pick(variant.rules)}
                  </p>
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex items-start gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-4">
              <Server className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-ink)]" strokeWidth={1.7} />
              <div className="text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                <p className="font-semibold text-[var(--tone-ink)]">
                  {isZh ? "私有化机房与交付周期" : "On-Premise Footprint & Delivery"}
                </p>
                <p className="mt-1">{pick(showroom.deliveryCycle)}</p>
                <p className="mt-1 text-[var(--tone-ink-muted)]">{pick(showroom.hardwareSpec)}</p>
              </div>
            </div>

            <div className="flex items-start gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-4">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-ink)]" strokeWidth={1.7} />
              <div className="text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                <p className="font-semibold text-[var(--tone-ink)]">
                  {isZh ? "Open Core 开源与商业边界" : "Open Core Licensing Boundary"}
                </p>
                <p className="mt-1">
                  {isZh
                    ? "FDBase 底座与官方基础插件开源免费自托管（单一企业内部无人数限制）；本行业精装样板房（.fdbpkg）为FDBase闭源商业交付方案，采用 Ed25519 离线签名交付。"
                    : "FDBase core and base plugins are open-source and free to self-host internally; this vertical Fit-Out (.fdbpkg) is a proprietary commercial package delivered with Ed25519 offline signing by FDBase"}
                </p>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section aria-labelledby="step-3-heading">
          <div className="flex items-baseline gap-3">
            <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
              03
            </span>
            <h2
              id="step-3-heading"
              className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
            >
              {isZh ? "一键装配脚本" : "Ready-to-Run Install Script"}
            </h2>
          </div>

          <p className="mt-2.5 max-w-[760px] text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            {pick(solution.installNote)}
          </p>

          <div className="mt-4 overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
            <div className="flex items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-4 py-2.5">
              <div className="flex items-center gap-2 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                <Terminal aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>profile/{solution.profileName}.sh</span>
              </div>
              <ToneCopyButton
                value={installScript}
                label={isZh ? "复制命令" : "Copy script"}
                copiedLabel={isZh ? "已复制" : "Copied"}
                failedLabel={isZh ? "复制失败" : "Failed"}
                variant="secondary"
                size="sm"
                locale={locale}
              />
            </div>
            <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-[1.7] text-[var(--tone-ink)]">
              <code>{installScript}</code>
            </pre>
          </div>
        </section>
      )}

      {/* FINAL STEP: Commercial Demo / Licensing CTA or Open-Source Next Steps */}
      <section
        aria-labelledby="step-cta-heading"
        className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-6 sm:p-8"
      >
        <div className="flex items-baseline gap-3">
          <span className="tone-tabular font-mono text-[12px] font-semibold text-[var(--tone-ink-muted)]">
            {fmtStep(showroom ? 6 : 4)}
          </span>
          <h2
            id="step-cta-heading"
            className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]"
          >
            {showroom
              ? isZh
                ? "预约 1 对 1 实机演示或获取商业精装报价"
                : "Book a 1-on-1 Live Demo or Request Commercial Licensing"
              : isZh
                ? "立即验证或启动交付"
                : "Verify Live or Start Delivery"}
          </h2>
        </div>

        <p className="mt-2 max-w-[700px] text-[14.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
          {showroom
            ? isZh
              ? "欢迎携带您的脱敏样本表/合同预约 30 分钟实机演示，原厂工程师现场跑通底价/案件组隔离、矩阵审单与 L5 定制；商务联系 business@fdbase.com。"
              : "Bring your own sanitized spreadsheets or contracts for a 30-minute live walkthrough of zero-trust isolation, matrix auditing, and L5 rollout. Contact business@fdbase.com."
            : isZh
              ? "在浏览器里零登录试跑权限拦截与审批回路，探索 FDE 交付实战体系，或直接下载客户端与自托管镜像完成私有部署。"
              : "Test permission guardrails and HITL approval loops live in your browser, explore the FDE delivery program, or download FDBase to self-host on your own infrastructure."}
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          {showroom ? (
            <>
              <ToneButton
                variant="primary"
                size="md"
                render={<a href={buildMailtoHref(pick(showroom.demoMailSubject))} />}
              >
                <Mail className="h-4 w-4" strokeWidth={1.6} />
                <span>{isZh ? "预约 1 对 1 实机演示" : "Book 1-on-1 Demo"}</span>
              </ToneButton>

              <ToneButton
                variant="secondary"
                size="md"
                render={<a href={buildMailtoHref(pick(showroom.quoteMailSubject))} />}
              >
                <span>{isZh ? "获取商业精装报价" : "Request Commercial Quote"}</span>
                <ArrowUpRight className="h-4 w-4" strokeWidth={1.6} />
              </ToneButton>

              <a
                href="/playground"
                onClick={(e) => handleInternalLinkClick(e, "/playground", onNavigate)}
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{isZh ? "30 秒免登录试跑护栏" : "Try 30s Playground"}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>

              <a
                href="/download"
                onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{isZh ? "免费自托管开源底座" : "Self-Host Open-Source Core"}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>
            </>
          ) : (
            <>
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
                <span>{isZh ? "在线试跑交互演示" : "Try Live Playground"}</span>
                <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
              </ToneButton>

              <ToneButton
                variant="secondary"
                size="md"
                render={
                  <a
                    href="/fde"
                    onClick={(e) => handleInternalLinkClick(e, "/fde", onNavigate)}
                  />
                }
              >
                <span>{isZh ? "探索 FDE 交付体系" : "Explore FDE Program"}</span>
              </ToneButton>

              <a
                href="/download"
                onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{isZh ? "下载与自托管" : "Download & Self-Host"}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>

              <a
                href={LINKS.courses}
                target="_blank"
                rel="noopener noreferrer"
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{isZh ? "实战营课程" : "FDE Courses"}</span>
                <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>
            </>
          )}
        </div>
      </section>

      {/* Other Industry Solutions Cross-Links */}
      <section className="border-t border-[var(--tone-border-subtle)] pt-10">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-[17px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "其他行业精装方案" : "More Industry Solutions"}
          </h2>
          <a
            href="/solutions"
            onClick={(e) => handleInternalLinkClick(e, "/solutions", onNavigate)}
            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <span>{isZh ? "全部方案" : "All solutions"}</span>
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {otherSolutions.map((item) => {
            const itemPath = `/solutions/${item.slug}`;
            return (
              <a
                key={item.slug}
                href={itemPath}
                onClick={(e) => handleInternalLinkClick(e, itemPath, onNavigate)}
                className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 items-start gap-3.5 p-4 hover:border-[var(--tone-border-strong)]"
              >
                <span className="mt-0.5 shrink-0">
                  <SolutionIcon slug={item.slug} />
                </span>
                <div className="min-w-0 flex-1">
                  <h3 className="text-[14.5px] font-semibold text-[var(--tone-ink)]">
                    {pick(item.tabLabel)}
                  </h3>
                  <p className="mt-1 line-clamp-2 text-[13px] leading-[1.58] text-[var(--tone-ink-secondary)]">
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
