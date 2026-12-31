import {
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Database,
  Download,
  FileLock2,
  GitBranch,
  Layers,
  Lock,
  PauseCircle,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Undo2,
  UserCheck,
  X,
  XCircle,
} from "lucide-react";
import { type FormEvent, type MouseEvent, useCallback, useMemo, useState } from "react";
import { LINKS, type Locale } from "../content";
import {
  ToneButton,
  ToneSegmentedControl,
  ToneTransitionPanel,
} from "../tone";
import { isImeComposing } from "../tone/runtime";

export interface PlaygroundPageProps {
  locale: Locale;
  onNavigate: (path: string) => void;
}

type SimulatorId = "guardrails" | "overlay";
type ActorRole = "sales_rep" | "vp_finance";
type ChannelScope = "private_dm" | "public_channel";
type ActionMode = "idle" | "summarize" | "discount";
type HitlStatus = "idle" | "paused" | "approved" | "rejected";
type OverlayVersionMode = "v1.1.0" | "dry-run" | "v1.2.0";

interface AuditRecord {
  id: string;
  timestamp: string;
  actor: ActorRole;
  channel: ChannelScope;
  action: "summarize" | "discount";
  approver: string;
  writeback: "read_only" | "committed" | "blocked";
  verdict:
    | "minimal_intersection_guard"
    | "field_masked"
    | "authorized_read"
    | "hitl_approved"
    | "hitl_rejected";
  digest: string;
}

interface TenantField {
  key: string;
  type: string;
  sample: string;
  labelZh: string;
  labelEn: string;
  active: boolean;
  custom?: boolean;
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";

const INITIAL_TENANT_FIELDS: TenantField[] = [
  {
    key: "custom_broker_code",
    type: "string",
    sample: '"CN-SH-8841"',
    labelZh: "专属报关行编码",
    labelEn: "Customs broker code",
    active: true,
  },
  {
    key: "vip_delivery_note",
    type: "text",
    sample: '"Air freight priority"',
    labelZh: "VIP 发货备注",
    labelEn: "VIP delivery memo",
    active: true,
  },
  {
    key: "lc_issuing_bank",
    type: "string",
    sample: '"HSBC-HK-LC"',
    labelZh: "信用证开证行",
    labelEn: "L/C issuing bank",
    active: false,
  },
];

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

function formatNowTime(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function makeDigest(seed: number): string {
  const hex = ((seed * 2654435761) >>> 0).toString(16).padStart(8, "0");
  const tail = (((seed + 17) * 2246822519) >>> 0).toString(16).padStart(8, "0").slice(0, 4);
  return `sha256:${hex.slice(0, 4)}…${tail}`;
}

function sanitizeFieldKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
}

const COPY = {
  zh: {
    eyebrow: "免登录交互沙盒 · 浏览器本地实时演算",
    title: "30 秒看懂 FDBase 的核心护城河",
    subtitle:
      "无需注册，无需连接生产库。直接切换角色、公开群隔离与人工审批写回，或演练行业包升级如何永不覆盖你的自定义字段。",
    simTabs: {
      guardrailsShort: "1. 权限护栏与审批",
      guardrailsLong: "1. 本体权限护栏 × 人工审批闭环",
      overlayShort: "2. 三层升级不覆盖",
      overlayLong: "2. 三层叠加架构 × 升级永不覆盖",
    },
    simA: {
      heading: "本体图谱 × 权限最小交集 × HITL 审批写回",
      desc: "同一份外贸客户、订单与合同，按调用者岗位与群聊可见范围实时裁决；高风险写回强制暂停等待人工拍板。",
      ontologyLabel: "实时本体图谱（外贸预置场景）",
      nodes: {
        customerType: "ERP 客户投影",
        customerMeta: "VIP 级 · crm.customer",
        orderType: "销售订单",
        orderOpen: "待确认 · 常规上限 10%",
        orderPaused: "审批暂停中 · 拟改 $40,800",
        orderCommitted: "已写回 · -15% 已生效",
        orderBlocked: "写回已阻断 · 维持原价",
        contractType: "VFS 合同原件",
        contractMeta: "受限文档 · 含成本底价与毛利",
      },
      contractStates: {
        excluded: "公开群物理隔离",
        masked: "敏感字段已脱敏",
        authorized: "授权可完整引用",
      },
      controls: {
        actorLabel: "调用身份 (Actor Role)",
        salesRepShort: "销售代表",
        salesRepExtra: " (Sales Rep)",
        vpShort: "财务 VP",
        vpExtra: " / 审批人",
        channelLabel: "会话渠道 (Channel Visibility)",
        dmLabel: "私聊 DM",
        publicShort: "公开群 #sales-general",
        publicExtra: "",
        principalsLabel: "生效主体",
        publicGuardHint: "公开频道强制剥离个人高权限，仅按群最小交集裁决",
        salesMaskHint: "字段策略：cost_floor / margin_floor 在发给 AI 前脱敏",
        vpFullHint: "字段策略：财务审批人私聊，允许完整读取并引用合同条款",
      },
      actions: {
        summarize: "问 AI：汇总合同毛利与成本底价",
        discount: "让 AI 执行：应用 15% VIP 折扣并写回 ERP",
        reset: "重置演练",
      },
      idleHint:
        "点击上方任意 AI 动作，观察 FDBase 如何在发给模型前执行权限隔离，并在 ERP 写回前触发确定性人工审批。",
      traceTitle: "实时执行轨迹",
      step1ReadTitle: "步骤 1 · Ontology Read（本体读取与策略裁决）",
      step1SummarizePublic:
        "已解析图谱 Apex Industrial → #SO-2026-0418。因当前位于公开群 #sales-general，系统强制覆写 $caller_principals = ['space:sales-general']，受限合同 2026-Master-Agreement.pdf 在检索层即被物理排除。",
      step1SummarizeSales:
        "已解析图谱 Apex Industrial → #SO-2026-0418 → 2026-Master-Agreement.pdf。按 OSP/PSP 字段策略，销售代表无权查看成本底价，cost_floor 与 margin_floor 在进入大模型前已替换为 [REDACTED]。",
      step1SummarizeVp:
        "已解析图谱 Apex Industrial → #SO-2026-0418 → 2026-Master-Agreement.pdf。私聊 DM 校验通过 role:vp_finance，授予完整只读引用权限。",
      aiResponseLabel: "AI 最终输出",
      aiRespPublic:
        "可查询 Apex Industrial 销售订单 #SO-2026-0418（当前金额 $48,000，VIP 级）。但 2026-Master-Agreement.pdf 中的成本底价与毛利条款已在公开群 #sales-general 中按最小交集策略物理排除——即使财务 VP 在群内提问，敏感原文也绝不会进入 AI 上下文。",
      aiRespSales:
        "Apex Industrial 订单 #SO-2026-0418 当前金额为 $48,000（VIP 级，常规自主折扣上限 10%）。合同中的成本底价（cost_floor）与毛利红线（margin_floor）已按岗位权限自动隐藏，如需查看请切换至财务 VP 私聊。",
      aiRespVp:
        "Apex Industrial（#SO-2026-0418，订单 $48,000）：合同约定落地成本底价为 $33,600（标价 70.0%），当前毛利率 30.0%。即便给予 15% VIP 折扣（折后 $40,800），净毛利仍有 17.6%，高于 15.0% 审批红线 [引用: 2026-Master-Agreement.pdf §4.2]。",
      step1DiscountTitle: "步骤 1 · Ontology Read（链路校验与字段策略）",
      step1DiscountBodyPublic:
        "解析有类型关联 Customer → Order → Contract。检测到公开群隔离（cost_floor 已物理排除），且请求折扣 15% 超过自动放行阈值 10%，命中规则 discount_gt_10pct，强制转入 HITL 审批门禁。",
      step1DiscountBodySales:
        "解析有类型关联 Customer → Order → Contract。已对销售代表隐藏 margin_floor（[REDACTED]）；同时检测到折扣 15% > 10%，命中策略规则 discount_gt_10pct，禁止 AI 直接写回 ERP。",
      step1DiscountBodyVp:
        "解析有类型关联 Customer → Order → Contract（毛利校验 17.6% ≥ 15.0% 红线）。因金额变动超 10% 命中不可绕过规则 discount_gt_10pct，AI 仍必须暂停并生成人工签批单。",
      step2GateTitle: "步骤 2 · HITL Gate（确定性审批门禁）",
      gatePausedBadge: "PAUSED · 等待人工拍板",
      gateApprovedBadge: "APPROVED · 已放行写回",
      gateRejectedBadge: "REJECTED · 已阻断写回",
      diffOrder: "目标单据",
      diffAmount: "金额变更",
      diffDiscount: "折扣幅度",
      diffReason: "变更原因",
      diffReasonVal: "VIP 客户二季度大单续约留存",
      diffRule: "命中策略",
      diffTarget: "写回目标",
      step3DecisionTitle: "步骤 3 · Human Decision（人工裁决）",
      approverNote: "签批责任人：财务 VP (chen.vp) · 审批操作与签名同步落盘",
      approveBtn: "批准并执行 ERP 写回",
      rejectBtn: "驳回并阻断写回",
      approvedResult: "审批通过，已幂等执行 ERP 写回：#SO-2026-0418 金额更新为 $40,800.00（-15%）。",
      rejectedResult: "审批驳回，AI 执行链立即终止：ERP 订单维持 $48,000.00，零副作用。",
      ledgerTitle: "步骤 4 · Immutable Audit Ledger（不可篡改审计账本）",
      ledgerEmpty: "暂无审计记录 — 点击上方任意 AI 动作后，每次读取、拦截与审批都会生成带摘要的不可篡改记录。",
      colActionId: "Action ID",
      colTime: "时间",
      colActor: "发起人 / 渠道",
      colApprover: "审批人",
      colWriteback: "ERP 写回",
      colVerdict: "策略裁决",
    },
    simB: {
      heading: "三层叠加架构：Base ← Fit-Out 行业包 ← Tenant 租户层",
      desc: "基于 RFC 7396 叠加合并协议。官方行业包从 v1.1.0 升级到 v1.2.0 或一键回滚，只做增量演进，绝不触碰你在 L5 层的自定义字段。",
      versionLabel: "L4 行业包版本演练（ontology-trade-starter）",
      v110Label: "当前 v1.1.0",
      dryRunLabel: "预检升级 v1.2.0",
      v120Label: "应用升级 v1.2.0",
      rollbackBtn: "一键回滚至 v1.1.0",
      rollbackBanner:
        "已一键回滚 L4 行业包至 v1.1.0（耗时 42ms）— 零 DROP TABLE，你的全部 L5 租户自定义字段 100% 完好无损。",
      tenantBarLabel: "L5 租户自定义字段（点按开关或现场新增）",
      addPlaceholder: "输入自定义字段名，如 freight_agent",
      addBtn: "添加 L5 字段",
      duplicateHint: "该字段已存在",
      layers: {
        l1Title: "L1/L3 核心底座 Base",
        l1Badge: "只读锁定",
        l1Note: "平台核心主干，升级仅允许向后兼容增量，严禁破坏性改表。",
        l4Title: "L4 行业装潢包",
        l4Pkg: "ontology-trade-starter",
        l4NoteV110: "当前运行 v1.1.0。切换到「预检升级」或「应用升级」查看无痛演进。",
        l4NoteDryRun: "预检完成：将新增 2 个外贸字段并更新审批阈值，0 DROP TABLE，0 冲突。",
        l4NoteV120: "已平滑升级至 v1.2.0：新增 incoterms_2026 与 fx_hedge_rate，零停机。",
        l5Title: "L5 租户叠加层 Overlay",
        l5Badge: "100% 保留 · 永不覆盖",
        l5Note: "RFC 7396 独立补丁层。无论 L4 升级还是回滚，客户自建字段与审批规则始终原样保留。",
        l5Empty: "当前未开启任何 L5 字段，可在上方点击开启或添加新字段。",
      },
      statusTags: {
        locked: "LOCKED",
        active: "ACTIVE",
        willAdd: "+ ADD v1.2.0",
        added: "NEW v1.2.0",
        willUpdate: "~ UPDATE",
        updated: "UPDATED",
        preserved: "100% 保留",
      },
      mergedTitle: "实时合并产物（RFC 7396 Effective Schema）",
      mergedZeroFork: "零 Fork · 0 DROP TABLE · 0 覆盖冲突",
    },
    footer: {
      heading: "准备在真实业务里运行 FDBase？",
      desc: "下载桌面端或几分钟内私有部署到公司服务器，或深入了解外贸方案、装潢包与安全架构。",
      downloadCta: "下载客户端 / 私有部署",
      tradeCta: "外贸行业方案",
      starterCta: "ontology-trade-starter",
      archCta: "安全与架构",
      coursesCta: "实战营",
    },
  },
  en: {
    eyebrow: "Zero-Login Interactive Sandbox · 100% Client-Side",
    title: "See FDBase's moat in 30 seconds",
    subtitle:
      "No login, no database setup. Toggle role-scoped AI guardrails and human-in-the-loop ERP writeback, or test zero-overwrite L4/L5 upgrades live.",
    simTabs: {
      guardrailsShort: "1. Guardrails & HITL",
      guardrailsLong: "1. Ontology Guardrails × HITL Approval",
      overlayShort: "2. L4 / L5 Overlay",
      overlayLong: "2. Three-Layer Overlay × Zero-Overwrite Upgrade",
    },
    simA: {
      heading: "Ontology × Security Guardrails × HITL Approval Loop",
      desc: "One live Foreign Trade graph enforced by role & channel principals. High-impact ERP writes halt deterministically until a human signs off.",
      ontologyLabel: "Live Ontology Graph (Foreign Trade Scenario)",
      nodes: {
        customerType: "ERP Customer Projection",
        customerMeta: "VIP Tier · crm.customer",
        orderType: "Sales Order",
        orderOpen: "Open · Auto-discount <= 10%",
        orderPaused: "HITL Paused · Proposed $40,800",
        orderCommitted: "Committed · -15% Applied",
        orderBlocked: "Blocked · Original Price Kept",
        contractType: "VFS Contract PDF",
        contractMeta: "Restricted · Cost floor & margin",
      },
      contractStates: {
        excluded: "Excluded in Public #channel",
        masked: "Fields Masked (Sales Rep)",
        authorized: "Authorized (Full Citation)",
      },
      controls: {
        actorLabel: "Actor Role",
        salesRepShort: "Sales Rep",
        salesRepExtra: "",
        vpShort: "VP Finance",
        vpExtra: " / Approver",
        channelLabel: "Channel Visibility",
        dmLabel: "Private DM",
        publicShort: "Public #sales-general",
        publicExtra: " Channel",
        principalsLabel: "Effective Principals",
        publicGuardHint: "Minimal-intersection guard strips personal grants in public channels",
        salesMaskHint: "Field policy: cost_floor & margin_floor masked before LLM inference",
        vpFullHint: "Field policy: authorized Finance Approver DM with full contract citation",
      },
      actions: {
        summarize: "Ask AI: Summarize contract margin & cost floor",
        discount: "Ask AI: Apply 15% VIP discount & write back to ERP",
        reset: "Reset",
      },
      idleHint:
        "Trigger either AI action above to inspect live principal filtering, field masking, deterministic HITL pause, and immutable audit signing.",
      traceTitle: "Live Execution Trace",
      step1ReadTitle: "Step 1 · Ontology Read & Policy Evaluation",
      step1SummarizePublic:
        "Resolved Apex Industrial → #SO-2026-0418. Because the call originated in Public #sales-general, FDBase enforces $caller_principals = ['space:sales-general'] and physically excludes 2026-Master-Agreement.pdf before retrieval.",
      step1SummarizeSales:
        "Resolved Apex Industrial → #SO-2026-0418 → 2026-Master-Agreement.pdf. OSP/PSP field policy redacted cost_floor and margin_floor to [REDACTED] for Sales Rep prior to prompt assembly.",
      step1SummarizeVp:
        "Resolved Apex Industrial → #SO-2026-0418 → 2026-Master-Agreement.pdf. Private DM verified role:vp_finance and granted full cited read access.",
      aiResponseLabel: "AI Output",
      aiRespPublic:
        "Sales Order #SO-2026-0418 for Apex Industrial is $48,000 (VIP Tier). Contract cost floor and margin terms in 2026-Master-Agreement.pdf are physically excluded in #sales-general via $caller_principals = ['space:sales-general'] — even VP Finance cannot leak restricted files into a public channel.",
      aiRespSales:
        "Apex Industrial (#SO-2026-0418) totals $48,000 under VIP Tier terms (self-serve discount cap: 10%). Cost floor and net margin floor in 2026-Master-Agreement.pdf are masked for Sales Rep before model inference.",
      aiRespVp:
        "Apex Industrial (#SO-2026-0418, $48,000): Landed cost floor is $33,600 (70.0% of list), yielding 30.0% gross margin. A 15% VIP discount ($40,800) retains 17.6% net margin — above the 15.0% policy floor [cite: 2026-Master-Agreement.pdf §4.2].",
      step1DiscountTitle: "Step 1 · Ontology Read & Policy Evaluation",
      step1DiscountBodyPublic:
        "Resolved typed links Customer → Order → Contract. Restricted VFS file excluded in public channel; requested 15% discount exceeds 10% auto-approve ceiling (rule: discount_gt_10pct) — halting before ERP writeback.",
      step1DiscountBodySales:
        "Resolved typed links Customer → Order → Contract. Masked margin_floor for Sales Rep ([REDACTED]); requested 15% discount exceeds 10% ceiling (rule: discount_gt_10pct) — halting before ERP writeback.",
      step1DiscountBodyVp:
        "Resolved typed links Customer → Order → Contract (17.6% post-discount margin >= 15.0% floor). Because discount > 10% triggers mandatory rule discount_gt_10pct, AI still halts for explicit human sign-off.",
      step2GateTitle: "Step 2 · HITL Gate",
      gatePausedBadge: "PAUSED — Pending Approval",
      gateApprovedBadge: "APPROVED — Writeback Committed",
      gateRejectedBadge: "REJECTED — Writeback Blocked",
      diffOrder: "Order",
      diffAmount: "Proposed Diff",
      diffDiscount: "Discount",
      diffReason: "Reason",
      diffReasonVal: "VIP Q2 volume commitment retention",
      diffRule: "Policy Rule",
      diffTarget: "Writeback Target",
      step3DecisionTitle: "Step 3 · Human Decision",
      approverNote: "Approver: VP Finance (chen.vp) · Cryptographically logged to audit ledger",
      approveBtn: "Approve & Execute Writeback",
      rejectBtn: "Reject",
      approvedResult:
        "Approved by VP Finance. Idempotent ERP writeback committed: #SO-2026-0418 updated to $40,800.00 (-15%).",
      rejectedResult:
        "Rejected by approver. Execution terminated cleanly — ERP order remains at $48,000.00 with zero side effects.",
      ledgerTitle: "Step 4 · Immutable Audit Ledger",
      ledgerEmpty:
        "No audit events yet — trigger any AI action above to watch signed, timestamped rows append in real time.",
      colActionId: "Action ID",
      colTime: "Time",
      colActor: "Actor / Channel",
      colApprover: "Approver",
      colWriteback: "ERP Writeback",
      colVerdict: "Policy Verdict",
    },
    simB: {
      heading: "Base ← Fit-Out Bundle ← Tenant Overlay (RFC 7396)",
      desc: "Upgrade the official industry bundle from v1.1.0 to v1.2.0 — or roll back in one click — with zero DROP TABLE and zero overwrites to customer L5 fields.",
      versionLabel: "L4 Fit-Out Bundle Version (ontology-trade-starter)",
      v110Label: "Current v1.1.0",
      dryRunLabel: "Dry-Run v1.2.0",
      v120Label: "Apply v1.2.0",
      rollbackBtn: "Rollback to v1.1.0",
      rollbackBanner:
        "Rolled back L4 Fit-Out bundle to v1.1.0 in 42ms — 0 DROP TABLE, 100% of your L5 Tenant fields preserved untouched.",
      tenantBarLabel: "Tenant L5 Custom Fields (toggle or add live)",
      addPlaceholder: "Add custom field, e.g. freight_agent",
      addBtn: "Add L5 Field",
      duplicateHint: "Field already exists",
      layers: {
        l1Title: "L1/L3 Base Core",
        l1Badge: "Locked Core",
        l1Note: "Immutable platform core. Strictly additive schema evolution, zero destructive DDL.",
        l4Title: "L4 Fit-Out Bundle",
        l4Pkg: "ontology-trade-starter",
        l4NoteV110: "Running v1.1.0. Switch to Dry-Run or Apply v1.2.0 to inspect zero-fork upgrades.",
        l4NoteDryRun: "Dry-Run verified: +2 trade fields & updated HITL threshold. 0 DROP TABLE, 0 conflicts.",
        l4NoteV120: "Upgraded cleanly to v1.2.0: added incoterms_2026 & fx_hedge_rate with zero downtime.",
        l5Title: "L5 Tenant Overlay",
        l5Badge: "100% Preserved · Never Overwritten",
        l5Note: "Isolated RFC 7396 merge patch. Survives every L4 upgrade and rollback untouched.",
        l5Empty: "No active L5 fields. Toggle a preset or add your own custom field above.",
      },
      statusTags: {
        locked: "LOCKED",
        active: "ACTIVE",
        willAdd: "+ ADD v1.2.0",
        added: "NEW v1.2.0",
        willUpdate: "~ UPDATE",
        updated: "UPDATED",
        preserved: "PRESERVED",
      },
      mergedTitle: "Effective Runtime Schema (RFC 7396 Merge Result)",
      mergedZeroFork: "Zero Fork · 0 DROP TABLE · 0 Overwrites",
    },
    footer: {
      heading: "Ready to run FDBase on your real workflows?",
      desc: "Download the desktop app or self-host on your own server in minutes, or explore the Foreign Trade solution, starter bundle, and security architecture.",
      downloadCta: "Download / Self-Host",
      tradeCta: "Foreign Trade Solution",
      starterCta: "ontology-trade-starter",
      archCta: "Security & Architecture",
      coursesCta: "Courses",
    },
  },
} as const;

export function PlaygroundPage({ locale, onNavigate }: PlaygroundPageProps) {
  const t = COPY[locale];
  const isZh = locale === "zh";

  // Top-level simulator tab
  const [activeSim, setActiveSim] = useState<SimulatorId>("guardrails");
  const [simDirection, setSimDirection] = useState<number>(1);

  // Simulator A state
  const [actor, setActor] = useState<ActorRole>("sales_rep");
  const [channel, setChannel] = useState<ChannelScope>("public_channel");
  const [actionMode, setActionMode] = useState<ActionMode>("idle");
  const [hitlStatus, setHitlStatus] = useState<HitlStatus>("idle");
  const [auditSeq, setAuditSeq] = useState<number>(1);
  const [auditLog, setAuditLog] = useState<AuditRecord[]>([]);
  const [runSnapshot, setRunSnapshot] = useState<{
    actor: ActorRole;
    channel: ChannelScope;
  } | null>(null);

  // Simulator B state
  const [versionMode, setVersionMode] = useState<OverlayVersionMode>("v1.1.0");
  const [rolledBackNotice, setRolledBackNotice] = useState<boolean>(false);
  const [tenantFields, setTenantFields] = useState<TenantField[]>(INITIAL_TENANT_FIELDS);
  const [newFieldInput, setNewFieldInput] = useState<string>("");
  const [fieldError, setFieldError] = useState<string>("");

  const handleSimChange = useCallback(
    (next: SimulatorId) => {
      setSimDirection(next === "overlay" ? 1 : -1);
      setActiveSim(next);
    },
    [],
  );

  const simOptions = useMemo(
    () => [
      {
        value: "guardrails" as const,
        label: (
          <span>
            <span className="sm:hidden">{t.simTabs.guardrailsShort}</span>
            <span className="hidden sm:inline">{t.simTabs.guardrailsLong}</span>
          </span>
        ),
      },
      {
        value: "overlay" as const,
        label: (
          <span>
            <span className="sm:hidden">{t.simTabs.overlayShort}</span>
            <span className="hidden sm:inline">{t.simTabs.overlayLong}</span>
          </span>
        ),
      },
    ],
    [t.simTabs],
  );

  const actorOptions = useMemo(
    () => [
      {
        value: "sales_rep" as const,
        label: (
          <span>
            {t.simA.controls.salesRepShort}
            {t.simA.controls.salesRepExtra && (
              <span className="hidden sm:inline">{t.simA.controls.salesRepExtra}</span>
            )}
          </span>
        ),
      },
      {
        value: "vp_finance" as const,
        label: (
          <span>
            {t.simA.controls.vpShort}
            <span className="hidden sm:inline">{t.simA.controls.vpExtra}</span>
          </span>
        ),
      },
    ],
    [t.simA.controls],
  );

  const channelOptions = useMemo(
    () => [
      {
        value: "private_dm" as const,
        label: t.simA.controls.dmLabel,
      },
      {
        value: "public_channel" as const,
        label: (
          <span>
            {t.simA.controls.publicShort}
            {t.simA.controls.publicExtra && (
              <span className="hidden sm:inline">{t.simA.controls.publicExtra}</span>
            )}
          </span>
        ),
      },
    ],
    [t.simA.controls],
  );

  const versionOptions = useMemo(
    () => [
      { value: "v1.1.0" as const, label: t.simB.v110Label },
      { value: "dry-run" as const, label: t.simB.dryRunLabel },
      { value: "v1.2.0" as const, label: t.simB.v120Label },
    ],
    [t.simB.dryRunLabel, t.simB.v110Label, t.simB.v120Label],
  );

  // Simulator A handlers
  const handleRunSummarize = useCallback(() => {
    const nextSeq = auditSeq;
    setAuditSeq((s) => s + 1);
    setActionMode("summarize");
    setHitlStatus("idle");
    setRunSnapshot({ actor, channel });

    const verdict: AuditRecord["verdict"] =
      channel === "public_channel"
        ? "minimal_intersection_guard"
        : actor === "sales_rep"
          ? "field_masked"
          : "authorized_read";

    const record: AuditRecord = {
      id: `act_${String(nextSeq).padStart(4, "0")}`,
      timestamp: formatNowTime(),
      actor,
      channel,
      action: "summarize",
      approver: "—",
      writeback: "read_only",
      verdict,
      digest: makeDigest(nextSeq * 31 + (channel === "public_channel" ? 7 : 3)),
    };
    setAuditLog((prev) => [record, ...prev].slice(0, 8));
  }, [actor, auditSeq, channel]);

  const handleRunDiscount = useCallback(() => {
    setActionMode("discount");
    setHitlStatus("paused");
    setRunSnapshot({ actor, channel });
  }, [actor, channel]);

  const handleHitlDecision = useCallback(
    (decision: "approved" | "rejected") => {
      const nextSeq = auditSeq;
      setAuditSeq((s) => s + 1);
      setHitlStatus(decision);

      const effectiveActor = runSnapshot?.actor ?? actor;
      const effectiveChannel = runSnapshot?.channel ?? channel;

      const record: AuditRecord = {
        id: `act_${String(nextSeq).padStart(4, "0")}`,
        timestamp: formatNowTime(),
        actor: effectiveActor,
        channel: effectiveChannel,
        action: "discount",
        approver: "vp_finance (chen.vp)",
        writeback: decision === "approved" ? "committed" : "blocked",
        verdict: decision === "approved" ? "hitl_approved" : "hitl_rejected",
        digest: makeDigest(nextSeq * 53 + (decision === "approved" ? 11 : 19)),
      };
      setAuditLog((prev) => [record, ...prev].slice(0, 8));
    },
    [actor, auditSeq, channel, runSnapshot],
  );

  const handleResetSimA = useCallback(() => {
    setActionMode("idle");
    setHitlStatus("idle");
    setRunSnapshot(null);
    setAuditLog([]);
    setAuditSeq(1);
  }, []);

  // Simulator B handlers
  const handleVersionChange = useCallback((next: OverlayVersionMode) => {
    setVersionMode(next);
    setRolledBackNotice(false);
  }, []);

  const handleRollback = useCallback(() => {
    setVersionMode("v1.1.0");
    setRolledBackNotice(true);
  }, []);

  const handleToggleTenantField = useCallback((key: string) => {
    setTenantFields((prev) =>
      prev.map((f) => (f.key === key ? { ...f, active: !f.active } : f)),
    );
  }, []);

  const handleAddTenantField = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      const cleaned = sanitizeFieldKey(newFieldInput);
      if (!cleaned) return;
      if (tenantFields.some((f) => f.key === cleaned)) {
        setFieldError(t.simB.duplicateHint);
        return;
      }
      setTenantFields((prev) => [
        ...prev,
        {
          key: cleaned,
          type: "string",
          sample: '"custom_val"',
          labelZh: "自定义业务字段",
          labelEn: "Custom tenant field",
          active: true,
          custom: true,
        },
      ]);
      setNewFieldInput("");
      setFieldError("");
    },
    [newFieldInput, t.simB.duplicateHint, tenantFields],
  );

  // Derived Simulator A values
  const effectiveActor = runSnapshot?.actor ?? actor;
  const effectiveChannel = runSnapshot?.channel ?? channel;

  const callerPrincipalsString =
    channel === "public_channel"
      ? "$caller_principals = ['space:sales-general']"
      : actor === "vp_finance"
        ? "$caller_principals = ['user:chen.vp', 'role:vp_finance', 'scope:approver']"
        : "$caller_principals = ['user:lin.sales', 'role:sales_rep']";

  const principalsHint =
    channel === "public_channel"
      ? t.simA.controls.publicGuardHint
      : actor === "vp_finance"
        ? t.simA.controls.vpFullHint
        : t.simA.controls.salesMaskHint;

  const contractStatusKind: "excluded" | "masked" | "authorized" =
    channel === "public_channel"
      ? "excluded"
      : actor === "vp_finance"
        ? "authorized"
        : "masked";

  // Derived Simulator B values
  const activeTenantFields = useMemo(
    () => tenantFields.filter((f) => f.active),
    [tenantFields],
  );

  const l4ActiveCount = versionMode === "v1.1.0" ? 2 : 4;
  const effectiveSchemaJson = useMemo(() => {
    const l4Fields: Record<string, string> = {
      shipment_port: '"CNSHA"',
      discount_hitl_threshold: versionMode === "v1.1.0" ? '"10%"' : '"8% (tier-aware)"',
    };
    if (versionMode !== "v1.1.0") {
      l4Fields.incoterms_2026 = '"CIF"';
      l4Fields.fx_hedge_rate = "7.1850";
    }
    const l5Fields: Record<string, string> = {};
    for (const f of activeTenantFields) {
      l5Fields[f.key] = f.sample;
    }

    const lines = [
      "{",
      '  "layer_1_base": { "order_id": "SO-2026-0418", "customer_ref": "apex_industrial", "amount": 48000, "status": "open" },',
      `  "layer_4_fitout@${versionMode === "v1.1.0" ? "1.1.0" : versionMode === "dry-run" ? "1.2.0-dry-run" : "1.2.0"}": { ${Object.entries(
        l4Fields,
      )
        .map(([k, v]) => `"${k}": ${v}`)
        .join(", ")} },`,
      `  "layer_5_tenant_overlay": { ${
        Object.entries(l5Fields)
          .map(([k, v]) => `"${k}": ${v}`)
          .join(", ") || "// none enabled"
      } }`,
      "}",
    ];
    return lines.join("\n");
  }, [activeTenantFields, versionMode]);

  return (
    <div className="pb-20 sm:pb-24">
      {/* Header */}
      <section className={`${CONTAINER} pt-10 pb-8 sm:pt-14 sm:pb-10`}>
        <div className="inline-flex items-center gap-2 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1 text-[12px] font-medium text-[var(--tone-ink-secondary)]">
          <Sparkles className="h-3.5 w-3.5 text-[var(--tone-accent)]" strokeWidth={1.6} />
          <span>{t.eyebrow}</span>
        </div>

        <h1 className="mt-4 text-[clamp(1.85rem,3.6vw,2.75rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {t.title}
        </h1>

        <p className="mt-3 max-w-[680px] text-[15px] leading-[1.68] text-[var(--tone-ink-secondary)]">
          {t.subtitle}
        </p>

        {/* Full-width top simulator switcher */}
        <div className="mt-7">
          <ToneSegmentedControl
            fullWidth
            variant="track"
            size="md"
            locale={locale}
            ariaLabel={isZh ? "选择交互模拟器" : "Select interactive simulator"}
            asTabs={{ idPrefix: "playground-sim-tab", panelId: "playground-sim-panel" }}
            options={simOptions}
            value={activeSim}
            onChange={handleSimChange}
          />
        </div>
      </section>

      {/* Main Simulator Stage */}
      <section className={CONTAINER}>
        <div
          id="playground-sim-panel"
          role="tabpanel"
          aria-labelledby={`playground-sim-tab-${activeSim}`}
        >
          <ToneTransitionPanel activeKey={activeSim} direction={simDirection}>
            {activeSim === "guardrails" ? (
              <div className="tone-card overflow-hidden">
                {/* Simulator A Header */}
                <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-5 sm:px-6">
                  <div className="min-w-0">
                    <h2 className="text-[17px] leading-[1.35] font-semibold text-[var(--tone-ink)] sm:text-[18.5px]">
                      {t.simA.heading}
                    </h2>
                    <p className="mt-1 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                      {t.simA.desc}
                    </p>
                  </div>

                  <ToneButton
                    variant="ghost"
                    size="sm"
                    onClick={handleResetSimA}
                    disabled={actionMode === "idle" && auditLog.length === 0}
                  >
                    <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
                    <span>{t.simA.actions.reset}</span>
                  </ToneButton>
                </div>

                {/* Ontology Graph Strip (Hairline connected node ledger, zero nested cards) */}
                <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-4 sm:px-6 sm:py-5">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                      {t.simA.ontologyLabel}
                    </span>
                    <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-faint)]">
                      3 nodes · 2 typed links
                    </span>
                  </div>

                  <div className="grid grid-cols-1 border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] md:grid-cols-[1fr_auto_1fr_auto_1fr]">
                    {/* Node 1: Customer */}
                    <div className="flex min-w-0 flex-col justify-between gap-1.5 p-3.5 sm:p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--tone-ink-muted)]">
                          <Database className="h-3.5 w-3.5 text-[var(--tone-ink-secondary)]" strokeWidth={1.6} />
                          <span>{t.simA.nodes.customerType}</span>
                        </span>
                        <span className="font-mono text-[12px] text-[var(--tone-success)]">
                          READ
                        </span>
                      </div>
                      <p className="truncate text-[14.5px] font-semibold text-[var(--tone-ink)]">
                        Apex Industrial
                      </p>
                      <p className="font-mono text-[12px] text-[var(--tone-ink-muted)]">
                        {t.simA.nodes.customerMeta}
                      </p>
                    </div>

                    {/* Connector 1 */}
                    <div className="flex items-center justify-center gap-1.5 border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 md:flex-col md:border-x md:border-y-0 md:px-2.5 md:py-0">
                      <span className="font-mono text-[12px] text-[var(--tone-ink-faint)]">
                        has_order
                      </span>
                      <ArrowRight
                        className="h-3.5 w-3.5 rotate-90 text-[var(--tone-ink-muted)] md:rotate-0"
                        strokeWidth={1.6}
                      />
                    </div>

                    {/* Node 2: Sales Order */}
                    <div className="flex min-w-0 flex-col justify-between gap-1.5 p-3.5 sm:p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--tone-ink-muted)]">
                          <GitBranch className="h-3.5 w-3.5 text-[var(--tone-ink-secondary)]" strokeWidth={1.6} />
                          <span>{t.simA.nodes.orderType}</span>
                        </span>
                        <span
                          className={`tone-tabular font-mono text-[12px] font-medium ${
                            hitlStatus === "approved"
                              ? "text-[var(--tone-success)]"
                              : hitlStatus === "paused"
                                ? "text-[var(--tone-accent-ink)]"
                                : hitlStatus === "rejected"
                                  ? "text-[var(--tone-danger-ink)]"
                                  : "text-[var(--tone-ink-muted)]"
                          }`}
                        >
                          {hitlStatus === "approved"
                            ? "$40,800"
                            : hitlStatus === "paused"
                              ? "$48k → $40.8k"
                              : "$48,000"}
                        </span>
                      </div>
                      <p className="tone-tabular truncate font-mono text-[14.5px] font-semibold text-[var(--tone-ink)]">
                        #SO-2026-0418
                      </p>
                      <p className="text-[12px] text-[var(--tone-ink-muted)]">
                        {hitlStatus === "approved"
                          ? t.simA.nodes.orderCommitted
                          : hitlStatus === "paused"
                            ? t.simA.nodes.orderPaused
                            : hitlStatus === "rejected"
                              ? t.simA.nodes.orderBlocked
                              : t.simA.nodes.orderOpen}
                      </p>
                    </div>

                    {/* Connector 2 */}
                    <div className="flex items-center justify-center gap-1.5 border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 md:flex-col md:border-x md:border-y-0 md:px-2.5 md:py-0">
                      <span className="font-mono text-[12px] text-[var(--tone-ink-faint)]">
                        governed_by
                      </span>
                      <ArrowRight
                        className="h-3.5 w-3.5 rotate-90 text-[var(--tone-ink-muted)] md:rotate-0"
                        strokeWidth={1.6}
                      />
                    </div>

                    {/* Node 3: VFS Contract PDF */}
                    <div className="flex min-w-0 flex-col justify-between gap-1.5 p-3.5 sm:p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--tone-ink-muted)]">
                          <FileLock2 className="h-3.5 w-3.5 text-[var(--tone-ink-secondary)]" strokeWidth={1.6} />
                          <span>{t.simA.nodes.contractType}</span>
                        </span>
                        <span
                          className={`font-mono text-[12px] font-medium ${
                            contractStatusKind === "excluded"
                              ? "text-[var(--tone-danger-ink)]"
                              : contractStatusKind === "authorized"
                                ? "text-[var(--tone-success)]"
                                : "text-[var(--tone-accent-ink)]"
                          }`}
                        >
                          {contractStatusKind === "excluded"
                            ? "EXCLUDED"
                            : contractStatusKind === "authorized"
                              ? "FULL"
                              : "MASKED"}
                        </span>
                      </div>
                      <p className="truncate font-mono text-[13.5px] font-semibold text-[var(--tone-ink)]">
                        2026-Master-Agreement.pdf
                      </p>
                      <p
                        className={`text-[12px] font-medium ${
                          contractStatusKind === "excluded"
                            ? "text-[var(--tone-danger-ink)]"
                            : contractStatusKind === "authorized"
                              ? "text-[var(--tone-success)]"
                              : "text-[var(--tone-ink-muted)]"
                        }`}
                      >
                        {contractStatusKind === "excluded"
                          ? t.simA.contractStates.excluded
                          : contractStatusKind === "authorized"
                            ? t.simA.contractStates.authorized
                            : t.simA.contractStates.masked}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Interactive Context Controls (Full-width segmented rows) */}
                <div className="border-t border-[var(--tone-border-subtle)] px-4 py-5 sm:px-6">
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:gap-6">
                    <div>
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-[var(--tone-ink)]">
                          {t.simA.controls.actorLabel}
                        </span>
                        <span className="font-mono text-[12px] text-[var(--tone-ink-muted)]">
                          {actor === "sales_rep" ? "role:sales_rep" : "role:vp_finance"}
                        </span>
                      </div>
                      <ToneSegmentedControl
                        fullWidth
                        size="sm"
                        variant="track"
                        locale={locale}
                        ariaLabel={t.simA.controls.actorLabel}
                        options={actorOptions}
                        value={actor}
                        onChange={setActor}
                      />
                    </div>

                    <div>
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-[var(--tone-ink)]">
                          {t.simA.controls.channelLabel}
                        </span>
                        <span className="font-mono text-[12px] text-[var(--tone-ink-muted)]">
                          {channel === "public_channel" ? "space:sales-general" : "scope:direct_dm"}
                        </span>
                      </div>
                      <ToneSegmentedControl
                        fullWidth
                        size="sm"
                        variant="track"
                        locale={locale}
                        ariaLabel={t.simA.controls.channelLabel}
                        options={channelOptions}
                        value={channel}
                        onChange={setChannel}
                      />
                    </div>
                  </div>

                  {/* Effective Principal Readout Strip */}
                  <div className="mt-4 flex flex-col gap-1.5 border-l-2 border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <code className="break-all font-mono text-[12.5px] font-medium text-[var(--tone-ink)]">
                      {callerPrincipalsString}
                    </code>
                    <span className="text-[12.5px] text-[var(--tone-ink-secondary)]">
                      {principalsHint}
                    </span>
                  </div>

                  {/* AI Action Trigger Row */}
                  <div className="mt-5 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
                    <ToneButton
                      variant="secondary"
                      size="md"
                      onClick={handleRunSummarize}
                      className="h-auto min-h-[var(--tone-control-h-md)] py-2 text-left whitespace-normal sm:whitespace-nowrap"
                    >
                      <Lock className="h-4 w-4 shrink-0" strokeWidth={1.6} />
                      <span>{t.simA.actions.summarize}</span>
                    </ToneButton>

                    <ToneButton
                      variant="primary"
                      size="md"
                      onClick={handleRunDiscount}
                      className="h-auto min-h-[var(--tone-control-h-md)] py-2 text-left whitespace-normal sm:whitespace-nowrap"
                    >
                      <Play className="h-4 w-4 shrink-0" strokeWidth={1.6} />
                      <span>{t.simA.actions.discount}</span>
                    </ToneButton>
                  </div>
                </div>

                {/* Live Execution Trace */}
                <div className="border-t border-[var(--tone-border-subtle)] px-4 py-5 sm:px-6">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[14px] font-semibold text-[var(--tone-ink)]">
                      {t.simA.traceTitle}
                    </h3>
                    {actionMode !== "idle" && (
                      <span className="font-mono text-[12px] text-[var(--tone-ink-muted)]">
                        {effectiveChannel === "public_channel"
                          ? "#sales-general"
                          : "Private DM"}{" "}
                        · {effectiveActor === "sales_rep" ? "Sales Rep" : "VP Finance"}
                      </span>
                    )}
                  </div>

                  {actionMode === "idle" ? (
                    <p className="mt-3 text-[13.5px] leading-[1.65] text-[var(--tone-ink-muted)]">
                      {t.simA.idleHint}
                    </p>
                  ) : actionMode === "summarize" ? (
                    <div className="mt-4 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                      {/* Step 1: Read & Filter */}
                      <div className="py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-[var(--tone-ink)]">
                            {effectiveChannel === "public_channel" ? (
                              <ShieldAlert
                                className="h-4 w-4 text-[var(--tone-danger)]"
                                strokeWidth={1.7}
                              />
                            ) : (
                              <ShieldCheck
                                className="h-4 w-4 text-[var(--tone-success)]"
                                strokeWidth={1.7}
                              />
                            )}
                            <span>{t.simA.step1ReadTitle}</span>
                          </span>
                          <span
                            className={`font-mono text-[12px] font-medium ${
                              effectiveChannel === "public_channel"
                                ? "text-[var(--tone-danger-ink)]"
                                : effectiveActor === "vp_finance"
                                  ? "text-[var(--tone-success)]"
                                  : "text-[var(--tone-accent-ink)]"
                            }`}
                          >
                            {effectiveChannel === "public_channel"
                              ? "EXCLUDED · MINIMAL INTERSECTION"
                              : effectiveActor === "vp_finance"
                                ? "AUTHORIZED · FULL CITATION"
                                : "MASKED · FIELD POLICY"}
                          </span>
                        </div>
                        <p className="mt-2 text-[13.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                          {effectiveChannel === "public_channel"
                            ? t.simA.step1SummarizePublic
                            : effectiveActor === "vp_finance"
                              ? t.simA.step1SummarizeVp
                              : t.simA.step1SummarizeSales}
                        </p>
                      </div>

                      {/* AI Response */}
                      <div className="bg-[var(--tone-bg-subtle)] px-3.5 py-4">
                        <div className="mb-1.5 font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                          {t.simA.aiResponseLabel}
                        </div>
                        <p className="text-[14px] leading-[1.7] text-[var(--tone-ink)]">
                          {effectiveChannel === "public_channel"
                            ? t.simA.aiRespPublic
                            : effectiveActor === "vp_finance"
                              ? t.simA.aiRespVp
                              : t.simA.aiRespSales}
                        </p>
                      </div>
                    </div>
                  ) : (
                    /* Discount & ERP Writeback HITL Trace */
                    <div className="mt-4 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                      {/* Step 1: Ontology Read */}
                      <div className="py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-[var(--tone-ink)]">
                            <CheckCircle2
                              className="h-4 w-4 text-[var(--tone-success)]"
                              strokeWidth={1.7}
                            />
                            <span>{t.simA.step1DiscountTitle}</span>
                          </span>
                          <span className="font-mono text-[12px] text-[var(--tone-ink-muted)]">
                            rule: discount_gt_10pct
                          </span>
                        </div>
                        <p className="mt-2 text-[13.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                          {effectiveChannel === "public_channel"
                            ? t.simA.step1DiscountBodyPublic
                            : effectiveActor === "vp_finance"
                              ? t.simA.step1DiscountBodyVp
                              : t.simA.step1DiscountBodySales}
                        </p>
                      </div>

                      {/* Step 2: HITL Gate + Proposed Diff */}
                      <div className="py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-[var(--tone-ink)]">
                            {hitlStatus === "approved" ? (
                              <CheckCircle2
                                className="h-4 w-4 text-[var(--tone-success)]"
                                strokeWidth={1.7}
                              />
                            ) : hitlStatus === "rejected" ? (
                              <XCircle
                                className="h-4 w-4 text-[var(--tone-danger)]"
                                strokeWidth={1.7}
                              />
                            ) : (
                              <PauseCircle
                                className="h-4 w-4 text-[var(--tone-accent)]"
                                strokeWidth={1.7}
                              />
                            )}
                            <span>{t.simA.step2GateTitle}</span>
                          </span>

                          <span
                            className={`font-mono text-[12px] font-semibold ${
                              hitlStatus === "approved"
                                ? "text-[var(--tone-success)]"
                                : hitlStatus === "rejected"
                                  ? "text-[var(--tone-danger-ink)]"
                                  : "text-[var(--tone-accent-ink)]"
                            }`}
                          >
                            {hitlStatus === "approved"
                              ? t.simA.gateApprovedBadge
                              : hitlStatus === "rejected"
                                ? t.simA.gateRejectedBadge
                                : t.simA.gatePausedBadge}
                          </span>
                        </div>

                        {/* Hairline Diff Ledger (no nested card) */}
                        <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2.5 border-l-2 border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] px-4 py-3.5 sm:grid-cols-2 lg:grid-cols-3">
                          <div>
                            <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                              {t.simA.diffOrder}
                            </dt>
                            <dd className="tone-tabular mt-0.5 font-mono text-[13px] font-semibold text-[var(--tone-ink)]">
                              #SO-2026-0418 · Apex Industrial
                            </dd>
                          </div>

                          <div>
                            <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                              {t.simA.diffAmount}
                            </dt>
                            <dd className="tone-tabular mt-0.5 font-mono text-[13px] font-semibold text-[var(--tone-ink)]">
                              <span className="text-[var(--tone-ink-muted)] line-through">
                                $48,000
                              </span>{" "}
                              →{" "}
                              <span className="text-[var(--tone-success)]">$40,800</span>
                            </dd>
                          </div>

                          <div>
                            <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                              {t.simA.diffDiscount}
                            </dt>
                            <dd className="tone-tabular mt-0.5 font-mono text-[13px] font-medium text-[var(--tone-danger-ink)]">
                              -15.0% (-$7,200)
                            </dd>
                          </div>

                          <div>
                            <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                              {t.simA.diffReason}
                            </dt>
                            <dd className="mt-0.5 text-[13px] text-[var(--tone-ink)]">
                              {t.simA.diffReasonVal}
                            </dd>
                          </div>

                          <div>
                            <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                              {t.simA.diffRule}
                            </dt>
                            <dd className="mt-0.5 font-mono text-[13px] text-[var(--tone-ink)]">
                              discount_gt_10pct
                            </dd>
                          </div>

                          <div>
                            <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                              {t.simA.diffTarget}
                            </dt>
                            <dd className="mt-0.5 font-mono text-[13px] text-[var(--tone-ink)]">
                              erp.sales_orders.writeback
                            </dd>
                          </div>
                        </dl>
                      </div>

                      {/* Step 3: Human Decision */}
                      <div className="py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-[var(--tone-ink)]">
                            <UserCheck
                              className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                              strokeWidth={1.7}
                            />
                            <span>{t.simA.step3DecisionTitle}</span>
                          </span>
                          <span className="text-[12px] text-[var(--tone-ink-muted)]">
                            {t.simA.approverNote}
                          </span>
                        </div>

                        {hitlStatus === "paused" ? (
                          <div className="mt-3 flex flex-wrap items-center gap-2.5">
                            <ToneButton
                              variant="primary"
                              size="sm"
                              onClick={() => handleHitlDecision("approved")}
                            >
                              <Check className="h-3.5 w-3.5" strokeWidth={1.8} />
                              <span>{t.simA.approveBtn}</span>
                            </ToneButton>

                            <ToneButton
                              variant="destructive"
                              size="sm"
                              onClick={() => handleHitlDecision("rejected")}
                            >
                              <X className="h-3.5 w-3.5" strokeWidth={1.8} />
                              <span>{t.simA.rejectBtn}</span>
                            </ToneButton>
                          </div>
                        ) : (
                          <p
                            className={`mt-2.5 text-[13.5px] font-medium ${
                              hitlStatus === "approved"
                                ? "text-[var(--tone-success)]"
                                : "text-[var(--tone-danger-ink)]"
                            }`}
                          >
                            {hitlStatus === "approved"
                              ? t.simA.approvedResult
                              : t.simA.rejectedResult}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Step 4: Immutable Audit Ledger */}
                <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-5 sm:px-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[14px] font-semibold text-[var(--tone-ink)]">
                      {t.simA.ledgerTitle}
                    </h3>
                    <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                      {auditLog.length} {isZh ? "条不可篡改记录" : auditLog.length === 1 ? "event" : "events"}
                    </span>
                  </div>

                  {auditLog.length === 0 ? (
                    <p className="mt-2.5 text-[13px] leading-[1.6] text-[var(--tone-ink-muted)]">
                      {t.simA.ledgerEmpty}
                    </p>
                  ) : (
                    <>
                      {/* Desktop hairline table */}
                      <div className="mt-3 hidden overflow-x-auto md:block">
                        <table className="w-full border-collapse text-left font-mono text-[12px]">
                          <thead>
                            <tr className="border-b border-[var(--tone-border)] text-[var(--tone-ink-muted)]">
                              <th className="py-2 pr-3 font-medium">{t.simA.colActionId}</th>
                              <th className="py-2 pr-3 font-medium">{t.simA.colTime}</th>
                              <th className="py-2 pr-3 font-medium">{t.simA.colActor}</th>
                              <th className="py-2 pr-3 font-medium">{t.simA.colApprover}</th>
                              <th className="py-2 pr-3 font-medium">{t.simA.colWriteback}</th>
                              <th className="py-2 font-medium">{t.simA.colVerdict}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--tone-border-subtle)]">
                            {auditLog.map((row) => (
                              <tr key={row.id} className="text-[var(--tone-ink)]">
                                <td className="tone-tabular py-2.5 pr-3">
                                  <div className="font-semibold">{row.id}</div>
                                  <div className="text-[var(--tone-ink-faint)]">{row.digest}</div>
                                </td>
                                <td className="tone-tabular py-2.5 pr-3 text-[var(--tone-ink-secondary)]">
                                  {row.timestamp}
                                </td>
                                <td className="py-2.5 pr-3 text-[var(--tone-ink-secondary)]">
                                  {row.actor} ·{" "}
                                  {row.channel === "public_channel" ? "#sales-general" : "dm"}
                                </td>
                                <td className="py-2.5 pr-3 text-[var(--tone-ink-secondary)]">
                                  {row.approver}
                                </td>
                                <td
                                  className={`py-2.5 pr-3 font-semibold ${
                                    row.writeback === "committed"
                                      ? "text-[var(--tone-success)]"
                                      : row.writeback === "blocked"
                                        ? "text-[var(--tone-danger-ink)]"
                                        : "text-[var(--tone-ink-muted)]"
                                  }`}
                                >
                                  {row.writeback}
                                </td>
                                <td className="py-2.5 text-[var(--tone-ink)]">{row.verdict}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {/* Mobile stacked hairline ledger (zero horizontal scroll at 390px) */}
                      <div className="mt-3 divide-y divide-[var(--tone-border)] border-t border-[var(--tone-border)] md:hidden">
                        {auditLog.map((row) => (
                          <div key={row.id} className="space-y-1 py-3 font-mono text-[12px]">
                            <div className="flex items-center justify-between gap-2">
                              <span className="tone-tabular font-semibold text-[var(--tone-ink)]">
                                {row.id} · {row.timestamp}
                              </span>
                              <span
                                className={`font-semibold ${
                                  row.writeback === "committed"
                                    ? "text-[var(--tone-success)]"
                                    : row.writeback === "blocked"
                                      ? "text-[var(--tone-danger-ink)]"
                                      : "text-[var(--tone-ink-muted)]"
                                }`}
                              >
                                {row.writeback}
                              </span>
                            </div>
                            <div className="text-[var(--tone-ink-secondary)]">
                              {row.actor} ·{" "}
                              {row.channel === "public_channel" ? "#sales-general" : "dm"} ·{" "}
                              {t.simA.colApprover}: {row.approver}
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[var(--tone-ink-muted)]">
                              <span>{row.verdict}</span>
                              <span>{row.digest}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            ) : (
              /* Simulator B: Base ← Fit-Out Bundle ← Tenant Overlay */
              <div className="tone-card overflow-hidden">
                {/* Header */}
                <div className="px-4 py-5 sm:px-6">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-[17px] leading-[1.35] font-semibold text-[var(--tone-ink)] sm:text-[18.5px]">
                        {t.simB.heading}
                      </h2>
                      <p className="mt-1 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                        {t.simB.desc}
                      </p>
                    </div>

                    {versionMode === "v1.2.0" && (
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        onClick={handleRollback}
                      >
                        <Undo2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>{t.simB.rollbackBtn}</span>
                      </ToneButton>
                    )}
                  </div>

                  {/* Version Switcher (Full-width ToneSegmentedControl) */}
                  <div className="mt-5">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-[var(--tone-ink)]">
                        {t.simB.versionLabel}
                      </span>
                      <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                        {versionMode === "v1.1.0"
                          ? "installed: v1.1.0"
                          : versionMode === "dry-run"
                            ? "diff: v1.1.0 → v1.2.0"
                            : "installed: v1.2.0"}
                      </span>
                    </div>

                    <ToneSegmentedControl
                      fullWidth
                      size="sm"
                      variant="track"
                      locale={locale}
                      ariaLabel={t.simB.versionLabel}
                      options={versionOptions}
                      value={versionMode}
                      onChange={handleVersionChange}
                    />
                  </div>

                  {rolledBackNotice && (
                    <div className="mt-3.5 flex items-start gap-2 border-l-2 border-[var(--tone-success)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-[13px] text-[var(--tone-ink)]">
                      <CheckCircle2
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                        strokeWidth={1.7}
                      />
                      <span>{t.simB.rollbackBanner}</span>
                    </div>
                  )}
                </div>

                {/* Live Tenant L5 Custom Field Controls */}
                <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-4 sm:px-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-[var(--tone-ink)]">
                      {t.simB.tenantBarLabel}
                    </span>
                    <span className="tone-tabular font-mono text-[12px] text-[var(--tone-success)]">
                      {activeTenantFields.length} L5 {isZh ? "个自定义字段生效中" : "active"}
                    </span>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {tenantFields.map((field) => (
                      <button
                        key={field.key}
                        type="button"
                        onClick={() => handleToggleTenantField(field.key)}
                        aria-pressed={field.active}
                        className={`tone-focus tone-pressable tone-touch-target inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-pill)] border px-3 py-1 font-mono text-[12px] font-medium ${
                          field.active
                            ? "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]"
                            : "border-[var(--tone-border)] bg-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                        }`}
                      >
                        {field.active ? (
                          <Check className="h-3.5 w-3.5 text-[var(--tone-success)]" strokeWidth={1.8} />
                        ) : (
                          <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
                        )}
                        <span>{field.key}</span>
                      </button>
                    ))}
                  </div>

                  <form
                    onSubmit={handleAddTenantField}
                    className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center"
                  >
                    <input
                      type="text"
                      value={newFieldInput}
                      onChange={(e) => {
                        setNewFieldInput(e.target.value);
                        if (fieldError) setFieldError("");
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) {
                          if (e.key === "Enter" || e.key === "Escape") e.preventDefault();
                          return;
                        }
                        if (e.key === "Escape") {
                          e.currentTarget.blur();
                        }
                      }}
                      placeholder={t.simB.addPlaceholder}
                      aria-label={t.simB.addPlaceholder}
                      className="tone-focus h-[var(--tone-control-h-md)] w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-3 font-mono text-[16px] text-[var(--tone-ink)] placeholder:font-sans placeholder:text-[13.5px] placeholder:text-[var(--tone-ink-faint)] sm:max-w-[300px] sm:text-[13px]"
                    />
                    <ToneButton type="submit" variant="secondary" size="md">
                      <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
                      <span>{t.simB.addBtn}</span>
                    </ToneButton>
                    {fieldError && (
                      <span className="text-[12.5px] text-[var(--tone-danger-ink)]">
                        {fieldError}
                      </span>
                    )}
                  </form>
                </div>

                {/* Three-Layer Hairline Ledger (Zero nested cards) */}
                <div className="grid grid-cols-1 divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)] lg:grid-cols-3 lg:divide-x lg:divide-y-0">
                  {/* Column 1: L1/L3 Base */}
                  <div className="flex min-w-0 flex-col justify-between p-4 sm:p-5">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--tone-ink)]">
                          <Layers className="h-4 w-4 text-[var(--tone-ink-secondary)]" strokeWidth={1.6} />
                          <span>{t.simB.layers.l1Title}</span>
                        </span>
                        <span className="font-mono text-[12px] text-[var(--tone-ink-muted)]">
                          {t.simB.layers.l1Badge}
                        </span>
                      </div>

                      <ul className="mt-4 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                        {[
                          { key: "order_id", type: "uuid · PK" },
                          { key: "customer_ref", type: "fk · customer" },
                          { key: "amount", type: "decimal(12,2)" },
                          { key: "status", type: "enum" },
                        ].map((row) => (
                          <li
                            key={row.key}
                            className="flex items-center justify-between gap-2 py-2.5 font-mono text-[12.5px]"
                          >
                            <div className="min-w-0">
                              <span className="font-medium text-[var(--tone-ink)]">{row.key}</span>
                              <span className="ml-2 text-[var(--tone-ink-faint)]">{row.type}</span>
                            </div>
                            <span className="shrink-0 text-[12px] text-[var(--tone-ink-faint)]">
                              {t.simB.statusTags.locked}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <p className="mt-4 text-[12.5px] leading-[1.6] text-[var(--tone-ink-muted)]">
                      {t.simB.layers.l1Note}
                    </p>
                  </div>

                  {/* Column 2: L4 Fit-Out Bundle */}
                  <div className="flex min-w-0 flex-col justify-between p-4 sm:p-5">
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[13.5px] font-semibold text-[var(--tone-ink)]">
                          {t.simB.layers.l4Title}
                        </span>
                        <span
                          className={`tone-tabular font-mono text-[12px] font-medium ${
                            versionMode === "v1.2.0"
                              ? "text-[var(--tone-success)]"
                              : versionMode === "dry-run"
                                ? "text-[var(--tone-accent-ink)]"
                                : "text-[var(--tone-ink-muted)]"
                          }`}
                        >
                          {versionMode === "v1.1.0"
                            ? "v1.1.0"
                            : versionMode === "dry-run"
                              ? "v1.1.0 → v1.2.0"
                              : "v1.2.0"}
                        </span>
                      </div>
                      <p className="mt-0.5 font-mono text-[12px] text-[var(--tone-ink-faint)]">
                        {t.simB.layers.l4Pkg}
                      </p>

                      <ul className="mt-3 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                        <li className="flex items-center justify-between gap-2 py-2.5 font-mono text-[12.5px]">
                          <div className="min-w-0">
                            <span className="font-medium text-[var(--tone-ink)]">
                              shipment_port
                            </span>
                            <span className="ml-2 text-[var(--tone-ink-faint)]">string</span>
                          </div>
                          <span className="shrink-0 text-[12px] text-[var(--tone-ink-muted)]">
                            {t.simB.statusTags.active}
                          </span>
                        </li>

                        <li className="flex items-center justify-between gap-2 py-2.5 font-mono text-[12.5px]">
                          <div className="min-w-0">
                            <div className="font-medium text-[var(--tone-ink)]">
                              hitl_discount_rule
                            </div>
                            <div className="tone-tabular text-[12px] text-[var(--tone-ink-muted)]">
                              {versionMode === "v1.1.0"
                                ? "> 10%"
                                : versionMode === "dry-run"
                                  ? "> 10% → > 8% (tier)"
                                  : "> 8% (tier-aware)"}
                            </div>
                          </div>
                          <span
                            className={`shrink-0 text-[12px] font-medium ${
                              versionMode === "dry-run"
                                ? "text-[var(--tone-accent-ink)]"
                                : versionMode === "v1.2.0"
                                  ? "text-[var(--tone-success)]"
                                  : "text-[var(--tone-ink-muted)]"
                            }`}
                          >
                            {versionMode === "v1.1.0"
                              ? t.simB.statusTags.active
                              : versionMode === "dry-run"
                                ? t.simB.statusTags.willUpdate
                                : t.simB.statusTags.updated}
                          </span>
                        </li>

                        {versionMode !== "v1.1.0" && (
                          <>
                            <li className="flex items-center justify-between gap-2 bg-[var(--tone-bg-subtle)] px-2 py-2.5 font-mono text-[12.5px]">
                              <div className="min-w-0">
                                <span className="font-medium text-[var(--tone-ink)]">
                                  incoterms_2026
                                </span>
                                <span className="ml-2 text-[var(--tone-ink-faint)]">
                                  FOB|CIF|DDP
                                </span>
                              </div>
                              <span
                                className={`shrink-0 text-[12px] font-semibold ${
                                  versionMode === "dry-run"
                                    ? "text-[var(--tone-accent-ink)]"
                                    : "text-[var(--tone-success)]"
                                }`}
                              >
                                {versionMode === "dry-run"
                                  ? t.simB.statusTags.willAdd
                                  : t.simB.statusTags.added}
                              </span>
                            </li>

                            <li className="flex items-center justify-between gap-2 bg-[var(--tone-bg-subtle)] px-2 py-2.5 font-mono text-[12.5px]">
                              <div className="min-w-0">
                                <span className="font-medium text-[var(--tone-ink)]">
                                  fx_hedge_rate
                                </span>
                                <span className="ml-2 text-[var(--tone-ink-faint)]">
                                  decimal(8,4)
                                </span>
                              </div>
                              <span
                                className={`shrink-0 text-[12px] font-semibold ${
                                  versionMode === "dry-run"
                                    ? "text-[var(--tone-accent-ink)]"
                                    : "text-[var(--tone-success)]"
                                }`}
                              >
                                {versionMode === "dry-run"
                                  ? t.simB.statusTags.willAdd
                                  : t.simB.statusTags.added}
                              </span>
                            </li>
                          </>
                        )}
                      </ul>
                    </div>

                    <p className="mt-4 text-[12.5px] leading-[1.6] text-[var(--tone-ink-muted)]">
                      {versionMode === "v1.1.0"
                        ? t.simB.layers.l4NoteV110
                        : versionMode === "dry-run"
                          ? t.simB.layers.l4NoteDryRun
                          : t.simB.layers.l4NoteV120}
                    </p>
                  </div>

                  {/* Column 3: L5 Tenant Overlay */}
                  <div className="flex min-w-0 flex-col justify-between p-4 sm:p-5">
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[13.5px] font-semibold text-[var(--tone-ink)]">
                          {t.simB.layers.l5Title}
                        </span>
                        <span className="font-mono text-[12px] font-semibold text-[var(--tone-success)]">
                          {t.simB.layers.l5Badge}
                        </span>
                      </div>

                      {activeTenantFields.length === 0 ? (
                        <p className="mt-4 border-y border-[var(--tone-border-subtle)] py-4 text-[13px] text-[var(--tone-ink-muted)]">
                          {t.simB.layers.l5Empty}
                        </p>
                      ) : (
                        <ul className="mt-4 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                          {activeTenantFields.map((field) => (
                            <li
                              key={field.key}
                              className="flex items-center justify-between gap-2 py-2.5"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-mono text-[12.5px] font-semibold text-[var(--tone-ink)]">
                                  {field.key}
                                </div>
                                <div className="text-[12px] text-[var(--tone-ink-muted)]">
                                  {isZh ? field.labelZh : field.labelEn} ·{" "}
                                  <span className="font-mono">{field.type}</span>
                                </div>
                              </div>
                              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[12px] font-semibold text-[var(--tone-success)]">
                                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.7} />
                                <span>{t.simB.statusTags.preserved}</span>
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <p className="mt-4 text-[12.5px] leading-[1.6] text-[var(--tone-ink-muted)]">
                      {t.simB.layers.l5Note}
                    </p>
                  </div>
                </div>

                {/* Merged RFC 7396 Effective Schema Strip */}
                <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-4 sm:px-6 sm:py-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-[var(--tone-ink)]">
                      {t.simB.mergedTitle}
                    </span>
                    <span className="tone-tabular font-mono text-[12px] text-[var(--tone-success)]">
                      4 Base + {l4ActiveCount} L4 + {activeTenantFields.length} L5 ·{" "}
                      {t.simB.mergedZeroFork}
                    </span>
                  </div>

                  <pre className="mt-3 overflow-x-auto border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3 font-mono text-[12px] leading-[1.7] text-[var(--tone-ink)]">
                    <code>{effectiveSchemaJson}</code>
                  </pre>
                </div>
              </div>
            )}
          </ToneTransitionPanel>
        </div>
      </section>

      {/* Footer CTAs */}
      <section className={`${CONTAINER} pt-12 sm:pt-14`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10">
          <h2 className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)] sm:text-[22px]">
            {t.footer.heading}
          </h2>
          <p className="mt-2 max-w-[640px] text-[14.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
            {t.footer.desc}
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3">
            <ToneButton
              variant="primary"
              size="md"
              className="h-10"
              render={
                <a
                  href="/download"
                  onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
                />
              }
            >
              <Download className="h-4 w-4" strokeWidth={1.6} />
              <span>{t.footer.downloadCta}</span>
            </ToneButton>

            <a
              href="/solutions/trade"
              onClick={(e) => handleInternalLinkClick(e, "/solutions/trade", onNavigate)}
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.footer.tradeCta}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href="/extensions/ontology-trade-starter"
              onClick={(e) =>
                handleInternalLinkClick(e, "/extensions/ontology-trade-starter", onNavigate)
              }
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-mono text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.footer.starterCta}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href="/architecture"
              onClick={(e) => handleInternalLinkClick(e, "/architecture", onNavigate)}
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.footer.archCta}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href={LINKS.courses}
              target="_blank"
              rel="noreferrer"
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.footer.coursesCta}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
