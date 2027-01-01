export interface BilingualCopy {
  zh: string;
  en: string;
}

export interface FitoutSlideMetric {
  label: BilingualCopy;
  value: BilingualCopy;
}

export interface FitoutScreenshotSlide {
  id: string;
  roleLabel: BilingualCopy;
  shortLabel: BilingualCopy;
  title: BilingualCopy;
  caption: BilingualCopy;
  guardrailBadge: BilingualCopy;
  highlights: readonly BilingualCopy[];
  metrics: readonly FitoutSlideMetric[];
  plugins: readonly string[];
}

export interface FitoutRoleRow {
  persona: BilingualCopy;
  attrs: string;
  visible: BilingualCopy;
  blocked: BilingualCopy;
}

export interface FitoutOverlayVariant {
  industry: BilingualCopy;
  leadTime: BilingualCopy;
  fields: BilingualCopy;
  rules: BilingualCopy;
}

export type CommercialShowroomSlug =
  | "trade"
  | "law-firm"
  | "interior-renovation"
  | "oem-manufacturing";

export interface CommercialFitoutShowroom {
  slug: CommercialShowroomSlug;
  badge: BilingualCopy;
  demoCompany: BilingualCopy;
  painTags: readonly BilingualCopy[];
  positioningLead: BilingualCopy;
  notList: readonly BilingualCopy[];
  screenshots: readonly FitoutScreenshotSlide[];
  roles: readonly FitoutRoleRow[];
  overlaySummary: BilingualCopy;
  overlayVariants: readonly FitoutOverlayVariant[];
  deliveryCycle: BilingualCopy;
  hardwareSpec: BilingualCopy;
  demoMailSubject: BilingualCopy;
  quoteMailSubject: BilingualCopy;
}

export const COMMERCIAL_SHOWROOMS: Record<CommercialShowroomSlug, CommercialFitoutShowroom> = {
  trade: {
    slug: "trade",
    badge: { zh: "商业精装 01 · 签名 .fdbpkg", en: "Commercial Fit-Out 01 · Signed .fdbpkg" },
    demoCompany: {
      zh: "示范数据：星澜机电示范工坊（B2B 外贸演示样例）",
      en: "Demo Data: Starlane Electromechanical Workshop (B2B Export Sample)",
    },
    painTags: [
      { zh: "工厂底价物理剥敏", en: "Factory Cost Masking" },
      { zh: "超 10% 折扣 HITL", en: ">10% Discount HITL" },
      { zh: "三单矩阵标红", en: "3-Doc Matrix Audit" },
      { zh: "买家免登录对账", en: "Passwordless Portal" },
      { zh: "离职一键交接", en: "Atomic Handover" },
    ],
    positioningLead: {
      zh: "本精装包聚焦 B2B 外贸企业中后端经营治理，与前端获客渠道解耦，所有数据表、单证原件与审批审计均沉淀在企业自有服务器。",
      en: "Focused strictly on B2B export mid/back-office governance—decoupled from lead-gen ads, keeping every table, document, and audit log on your own server.",
    },
    notList: [
      {
        zh: "不做群发开发信或爬虫获客，专注护住已成交与报价中的真实毛利。",
        en: "Not a mass-email scraper; focused on protecting real margin in quoting and fulfillment.",
      },
      {
        zh: "不取代财务总账软件，按订单维度穿透含退税与汇损的真实经营净利。",
        en: "Complements statutory accounting by tracking per-order true margin after rebates and FX.",
      },
    ],
    screenshots: [
      {
        id: "trade-01-osp-psp",
        roleLabel: { zh: "角色 01 · 区域业务员视图（示范数据）", en: "Role 01 · Regional Sales Rep (Demo Data)" },
        shortLabel: { zh: "底价剥敏", en: "Cost Masking" },
        title: { zh: "大区 OSP 行隔离与工厂底价 PSP 物理剥敏", en: "Regional OSP Isolation & Factory Cost PSP Masking" },
        caption: {
          zh: "业务员在多维表与 AI 对话中仅见所属大区订单与对外指导价，工厂含税底价、返点与跨区客户在内核层直接剥离。",
          en: "Reps only see their region's orders and public guide prices across UI and AI chat; factory costs and rebates are stripped at the kernel.",
        },
        guardrailBadge: { zh: "OSP + PSP 物理隔离", en: "OSP + PSP Enforced" },
        highlights: [
          { zh: "按 EU / ME / SEA 大区自动行级过滤", en: "Automatic row filtering by EU / ME / SEA region" },
          { zh: "AI 追问底价或返点返回零泄露脱敏响应", en: "Zero-leak masked response when AI is queried for base cost" },
        ],
        metrics: [
          { label: { zh: "可见大区", en: "Visible Scope" }, value: { zh: "EU 专属", en: "EU Only" } },
          { label: { zh: "剥敏字段", en: "Masked Fields" }, value: { zh: "4 项核心底价", en: "4 Cost Fields" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "trade-02-hitl-discount",
        roleLabel: { zh: "角色 02 · 主管/老板审批台（示范数据）", en: "Role 02 · Executive Approval (Demo Data)" },
        shortLabel: { zh: "折扣审批", en: "Discount HITL" },
        title: { zh: "超 10% 折扣与长账期确定性 HITL 挂起审批", en: "Deterministic HITL Pause for >10% Discounts & Long OA" },
        caption: {
          zh: "当示范订单申请 14% 折扣及 90 天账期时，写操作自动挂起并推送审批卡，实时展示含退税与汇损后的真实净利率。",
          en: "A 14% discount and 90-day OA request pauses deterministically with an approval card showing post-rebate true net margin.",
        },
        guardrailBadge: { zh: "L1 确定性 HITL", en: "L1 Deterministic HITL" },
        highlights: [
          { zh: "支持 Web / 企微 / 飞书卡片一键批准或驳回", en: "Approve or reject from Web, WeCom, or Feishu cards" },
          { zh: "批复结果写入不可篡改审计账本", en: "Every decision writes to an immutable audit ledger" },
        ],
        metrics: [
          { label: { zh: "触发阈值", en: "Trigger Rule" }, value: { zh: "折扣 > 10%", en: "Discount > 10%" } },
          { label: { zh: "示范净利", en: "Sample Net Margin" }, value: { zh: "16.2%", en: "16.2%" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "trade-03-matrix-audit",
        roleLabel: { zh: "角色 03 · 单证审单员（示范数据）", en: "Role 03 · Docs Auditor (Demo Data)" },
        shortLabel: { zh: "三单核验", en: "Matrix Audit" },
        title: { zh: "合同、PI、箱单与提单多单证矩阵自动比对", en: "Cross-Document Matrix Audit (Contract / PI / PL / BL)" },
        caption: {
          zh: "纯 Rust 矩阵提取器自动抽取品名、净重、件数与 HS Code，10 秒标红箱单 120 kg 净重差与提单编码错位。",
          en: "Pure-Rust Matrix Extractor compares SKU, net weight, cartons, and HS Codes—flagging a 120 kg gap and HS typo in 10 seconds.",
        },
        guardrailBadge: { zh: "原件逐项溯源", en: "Source Provenance" },
        highlights: [
          { zh: "自动标红净重、金额与 HS Code 不一致项", en: "Flags net weight, amount, and HS Code mismatches" },
          { zh: "支持直接跳转回 VFS PDF 原页复核", en: "Jumps directly back to VFS PDF source pages" },
        ],
        metrics: [
          { label: { zh: "核验耗时", en: "Audit Time" }, value: { zh: "~10 秒", en: "~10 sec" } },
          { label: { zh: "风险标红", en: "Flags Caught" }, value: { zh: "2 处高危差错", en: "2 Critical Diffs" } },
        ],
        plugins: ["core.tables", "finance-approval"],
      },
      {
        id: "trade-04-buyer-portal",
        roleLabel: { zh: "角色 04 · 海外买家外部视图（示范数据）", en: "Role 04 · Overseas Buyer View (Demo Data)" },
        shortLabel: { zh: "免登录对账", en: "Buyer Portal" },
        title: { zh: "海外买家 7 天限时 HMAC 免登录对账与签认", en: "7-Day HMAC Passwordless Buyer Reconciliation Portal" },
        caption: {
          zh: "按白名单仅输出己方船名、提单与尾款进度，买家在线签认生成 SHA-256 防篡改存证，内部底价与备注物理不可达。",
          en: "Exposes strictly allowlisted vessel, B/L, and balance fields with SHA-256 e-sign proof—zero exposure of internal costs or notes.",
        },
        guardrailBadge: { zh: "HMAC + SHA-256 存证", en: "HMAC + SHA-256 Proof" },
        highlights: [
          { zh: "限时令牌 7 天自动失效，无需为买家开账号", en: "Auto-expiring 7-day link without buyer accounts" },
          { zh: "严格白名单输出，物理隔离内部讨论", en: "Strict field allowlist isolating internal whispers" },
        ],
        metrics: [
          { label: { zh: "链接有效期", en: "Link TTL" }, value: { zh: "7 天限时", en: "7 Days" } },
          { label: { zh: "存证指纹", en: "Integrity" }, value: { zh: "SHA-256", en: "SHA-256" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "trade-05-handover",
        roleLabel: { zh: "角色 05 · 人事与主管交接（示范数据）", en: "Role 05 · Departure Handover (Demo Data)" },
        shortLabel: { zh: "离职交接", en: "Handover" },
        title: { zh: "业务员离职一键原子交接与客户上下文继承", en: "One-Click Atomic Handover & Context Preservation" },
        caption: {
          zh: "经主管审批后，单事务将名下客户、进行中报价、单证与历史沟通上下文完整移交接任者并撤销原账号权限。",
          en: "Upon manager sign-off, transfers accounts, active quotes, documents, and context atomically while revoking prior access.",
        },
        guardrailBadge: { zh: "单事务原子移交", en: "Atomic Transfer" },
        highlights: [
          { zh: "客户上下文、报价与单证零丢失交接", en: "Zero-loss transfer of accounts, quotes, and docs" },
          { zh: "交接完成即时吊销原离职账号访问令牌", en: "Immediately revokes departing user tokens" },
        ],
        metrics: [
          { label: { zh: "交接耗时", en: "Handover Time" }, value: { zh: "< 1 分钟", en: "< 1 min" } },
          { label: { zh: "资产留存", en: "Retention" }, value: { zh: "100%", en: "100%" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "trade-06-ceo-cockpit",
        roleLabel: { zh: "角色 06 · 经营驾驶舱（示范数据）", en: "Role 06 · Executive Cockpit (Demo Data)" },
        shortLabel: { zh: "真实毛利", en: "True Margin" },
        title: { zh: "老板 60 秒真实净利、逾期收汇与汇损穿透", en: "60-Second Executive True Margin, AR & FX Cockpit" },
        caption: {
          zh: "自动聚合订单锁汇汇率、工厂底价、退税与逾期应收，按大区和客户维度一眼定位真实盈利与亏损预警单。",
          en: "Aggregates locked FX, factory base costs, rebates, and overdue AR to surface real profit and loss alerts by region.",
        },
        guardrailBadge: { zh: "仅高管角色可见", en: "Executive Role Only" },
        highlights: [
          { zh: "按大区/业务员穿透含退税与汇损净利", en: "Breaks down post-rebate, post-FX net margin" },
          { zh: "自动预警超 60 天未收汇风险订单", en: "Flags overdue receivables past 60 days" },
        ],
        metrics: [
          { label: { zh: "统计延迟", en: "Latency" }, value: { zh: "实时物化视图", en: "Live Projection" } },
          { label: { zh: "数据主权", en: "Sovereignty" }, value: { zh: "100% 自有 PG17", en: "100% Own PG17" } },
        ],
        plugins: ["core.tables", "core.workflows"],
      },
    ],
    roles: [
      {
        persona: { zh: "大区业务员（示范角色）", en: "Regional Sales Rep (Demo Role)" },
        attrs: "role=sales_rep, region=EU",
        visible: {
          zh: "所属 EU 大区客户、询盘、对外指导价与己方报价单。",
          en: "Assigned EU customers, inquiries, public guide prices, and own quotes.",
        },
        blocked: {
          zh: "工厂含税底价、工厂返点、真实净利与 ME/SEA 跨区订单（UI/API/AI 全链路屏蔽）。",
          en: "Factory costs, rebates, true net margin, and ME/SEA orders across UI, API, and AI.",
        },
      },
      {
        persona: { zh: "单证与跟单专员（示范角色）", en: "Docs & Fulfillment Ops (Demo Role)" },
        attrs: "role=docs_ops, scope=shipment",
        visible: {
          zh: "合同、PI、箱单、提单原件与三单矩阵核验标红结果。",
          en: "Contracts, PIs, packing lists, B/Ls, and 3-doc matrix diff flags.",
        },
        blocked: {
          zh: "客户授信底线、高管经营驾驶舱与未授权折扣审批操作。",
          en: "Credit floor rules, executive cockpit, and unauthorized discount approvals.",
        },
      },
      {
        persona: { zh: "外贸总监 / 老板（示范角色）", en: "Trade Director / CEO (Demo Role)" },
        attrs: "role=executive, hitl=approver",
        visible: {
          zh: "全大区订单、工厂底价、含退税真实净利、L1 审批台与离职交接。",
          en: "All regions, factory costs, true net margins, L1 approvals, and atomic handovers.",
        },
        blocked: {
          zh: "不可绕过审计日志修改历史已签批记录。",
          en: "Cannot tamper with or delete immutable signed audit records.",
        },
      },
      {
        persona: { zh: "海外买家（免登录外部访客）", en: "Overseas Buyer (External Guest)" },
        attrs: "token=hmac_7d, scope=order_allowlist",
        visible: {
          zh: "仅限己方订单的船名、提单进度、尾款明细与电子签认表单。",
          en: "Strictly own order vessel, B/L progress, balance summary, and e-sign form.",
        },
        blocked: {
          zh: "一切内部成本、其他买家记录与内部协作备注。",
          en: "All internal costs, other buyers' records, and internal whisper notes.",
        },
      },
    ],
    overlaySummary: {
      zh: "80% 外贸中后端通用骨架（7 张表 + 4 个受控动作）保持不变，通过 RFC 7396 L5 租户叠加层在 1–2 周内完成细分行业字段与红线规则适配，后续升级底座永不覆盖。",
      en: "The 80% universal trade backbone stays intact while RFC 7396 L5 overlays customize vertical fields and thresholds in 1–2 weeks—never overwritten on core upgrades.",
    },
    overlayVariants: [
      {
        industry: { zh: "机电与汽配出口", en: "Electromechanical & Auto Parts" },
        leadTime: { zh: "约 1 周", en: "~1 week" },
        fields: { zh: "模具摊销、CE/UL 认证号、装柜体积配载", en: "Tooling amortization, CE/UL certs, container load" },
        rules: { zh: "超 8% 折扣或含模具费报价触发 L1 审批", en: "L1 gate on >8% discount or tooling waiver" },
      },
      {
        industry: { zh: "纺织服装与消费品", en: "Apparel & Consumer Goods" },
        leadTime: { zh: "约 1–2 周", en: "1–2 weeks" },
        fields: { zh: "尺码颜色矩阵、面料克重、验货 AQL 等级", en: "Size/color matrix, fabric GSM, AQL inspection" },
        rules: { zh: "面料涨价超 5% 自动重算毛利并锁单预警", en: "Margin alert when fabric cost rises >5%" },
      },
      {
        industry: { zh: "化工与原材料贸易", en: "Chemicals & Raw Materials" },
        leadTime: { zh: "约 2 周", en: "~2 weeks" },
        fields: { zh: "MSDS/危包证有效期、批次纯度 COA、锁汇窗口", en: "MSDS expiry, COA purity batch, FX lock window" },
        rules: { zh: "危包证到期前 30 天自动阻断出运放行", en: "Blocks shipment 30 days before cert expiry" },
      },
    ],
    deliveryCycle: {
      zh: "标准交付周期 1–2 周（含现有 Excel/单证样本导入、角色隔离压测与团队培训）。",
      en: "Typical 1–2 week private rollout including spreadsheet import, isolation testing, and team onboarding.",
    },
    hardwareSpec: {
      zh: "推荐配置：2 核 4 GB RAM Linux 服务器 + PostgreSQL 17（支持纯内网/单机 Docker 部署）。",
      en: "Recommended: 2 vCPU / 4 GB RAM Linux host + PostgreSQL 17 (supports air-gapped Docker).",
    },
    demoMailSubject: {
      zh: "预约 1 对 1 演示：1 号 B2B 外贸商业精装样板房",
      en: "Book 1-on-1 Demo: Commercial Fit-Out 01 (B2B Foreign Trade)",
    },
    quoteMailSubject: {
      zh: "获取商业报价：1 号 B2B 外贸商业精装样板房",
      en: "Request Commercial Quote: Commercial Fit-Out 01 (B2B Foreign Trade)",
    },
  },

  "law-firm": {
    slug: "law-firm",
    badge: { zh: "商业精装 02 · 签名 .fdbpkg", en: "Commercial Fit-Out 02 · Signed .fdbpkg" },
    demoCompany: {
      zh: "示范数据：明衡商事示范律所（零信任办案演示样例）",
      en: "Demo Data: Meridian Commercial Demo Law Firm (Zero-Trust Legal Sample)",
    },
    painTags: [
      { zh: "案件组双向隔离墙", en: "Mutual Chinese Wall" },
      { zh: "利益冲突硬拦截", en: "Conflict Hard-Block" },
      { zh: "尽调逐页跳回 PDF", en: "Page-Cited DD Audit" },
      { zh: "P0 审限保全预警", en: "P0 Deadline Alerts" },
      { zh: "离职防漏庭交接", en: "Zero-Miss Handover" },
    ],
    positioningLead: {
      zh: "专为注重保密与合规的商事与综合律所打造，所有卷宗、尽调原件与利冲筛查全部运行在律所自有服务器，杜绝公有云泄露风险。",
      en: "Built for confidentiality-first commercial law firms—every dossier, DD PDF, and conflict check runs strictly on your firm's own servers.",
    },
    notList: [
      {
        zh: "不做无溯源的通用法条生成，所有尽调风险与引用均直跳 PDF 原文页码。",
        en: "No ungrounded legal hallucinations—every DD flag links directly to the source PDF page.",
      },
      {
        zh: "不依赖人工自觉防串权，LIT / CORP / IP_INTL 隔离墙由内核物理强制执行。",
        en: "Never relies on honor-system permissions—Chinese walls are enforced at the microkernel.",
      },
    ],
    screenshots: [
      {
        id: "law-01-chinese-wall",
        roleLabel: { zh: "角色 01 · 诉讼组律师视图（示范数据）", en: "Role 01 · Litigation Counsel (Demo Data)" },
        shortLabel: { zh: "案件隔离墙", en: "Chinese Wall" },
        title: { zh: "LIT / CORP / IP_INTL 案件组双向物理隔离", en: "Mutual Chinese-Wall Isolation Across Practice Groups" },
        caption: {
          zh: "诉讼组律师在列表、主键直访与 AI 对话中彻底看不到并购绝密案 CORP-2026-019 及合伙人分成字段。",
          en: "Litigation counsel cannot list, fetch, or query confidential M&A deal CORP-2026-019 or partner splits in UI or AI.",
        },
        guardrailBadge: { zh: "双向 OSP + VFS 隔离", en: "Mutual OSP + VFS Wall" },
        highlights: [
          { zh: "卷宗表与 VFS PDF 附件同源执行案件组隔离", en: "Unified group isolation across tables and VFS PDFs" },
          { zh: "合伙人分成比例与真实创收 PSP 物理剥敏", en: "Partner splits and net revenue masked by PSP" },
        ],
        metrics: [
          { label: { zh: "隔离维度", en: "Isolation" }, value: { zh: "3 大案件组", en: "3 Practice Groups" } },
          { label: { zh: "串权泄露", en: "Cross-Leaks" }, value: { zh: "0 次", en: "0 Leaks" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "law-02-conflict-block",
        roleLabel: { zh: "角色 02 · 风控合伙人审批台（示范数据）", en: "Role 02 · Risk Partner Gate (Demo Data)" },
        shortLabel: { zh: "利冲拦截", en: "Conflict Gate" },
        title: { zh: "新案利冲关联穿透与无豁免函确定性硬阻断", en: "Affiliate Conflict Screening & Deterministic Hard-Block" },
        caption: {
          zh: "新案相对方命中常法客户关联子公司时系统自动挂起，无书面豁免函不可立项，并同步推送风控合伙人复核。",
          en: "Automatically halts intake when an opposing party matches a retainer client affiliate, requiring a signed waiver for clearance.",
        },
        guardrailBadge: { zh: "直接利冲硬阻断", en: "Direct-Hit Hard Block" },
        highlights: [
          { zh: "自动穿透常法客户与关联实体清单", en: "Screens retainer clients and affiliated entities" },
          { zh: "风控合伙人审批结论写入不可篡改账本", en: "Risk-partner decisions recorded immutably" },
        ],
        metrics: [
          { label: { zh: "筛查耗时", en: "Check Time" }, value: { zh: "< 2 秒", en: "< 2 sec" } },
          { label: { zh: "未豁免放行", en: "Unwaived Pass" }, value: { zh: "0 允许", en: "Blocked" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "law-03-dd-matrix",
        roleLabel: { zh: "角色 03 · 并购尽调团队（示范数据）", en: "Role 03 · M&A DD Team (Demo Data)" },
        shortLabel: { zh: "尽调溯源", en: "DD Matrix" },
        title: { zh: "批量尽调合同 10 秒风险标红与 PDF 原页锚点", en: "Batch M&A DD Matrix Audit with Exact PDF Page Anchors" },
        caption: {
          zh: "批量解析股权回购、租约控制权变更与核心专利期限条款，每条风险结论附带可核验的 PDF 原页定位。",
          en: "Flags unlimited buybacks, 15-day change-of-control lease clauses, and expiring IP with exact source PDF page anchors.",
        },
        guardrailBadge: { zh: "逐页可核验溯源", en: "Page-Cited Provenance" },
        highlights: [
          { zh: "纯 Rust 离线解析，绝密合同零外传", en: "Offline pure-Rust parsing with zero cloud upload" },
          { zh: "高危条款自动归类并生成尽调问题清单", en: "Categorizes high-risk clauses into DD issue logs" },
        ],
        metrics: [
          { label: { zh: "示范合同", en: "Sample Batch" }, value: { zh: "30+ 份 PDF", en: "30+ PDFs" } },
          { label: { zh: "原页溯源", en: "Citation" }, value: { zh: "100% 附页码", en: "100% Page-Cited" } },
        ],
        plugins: ["core.tables", "finance-approval"],
      },
      {
        id: "law-04-deadlines",
        roleLabel: { zh: "角色 04 · 审限与保全守护（示范数据）", en: "Role 04 · Statutory Deadlines (Demo Data)" },
        shortLabel: { zh: "P0 审限", en: "P0 Deadlines" },
        title: { zh: "开庭、举证与财产保全续封 7/3/1 天升级预警", en: "7/3/1-Day Escalation for Hearings & Preservation Renewals" },
        caption: {
          zh: "针对开庭、上诉与银行/动产/不动产保全续封自动倒计时，逾期未确认自动升级推送至主管合伙人。",
          en: "Tracks hearings, appeals, and asset preservation renewals with automatic escalation to supervising partners.",
        },
        guardrailBadge: { zh: "P0 升级告警", en: "P0 Auto-Escalation" },
        highlights: [
          { zh: "支持 30 天财产保全续封提前锁定提醒", en: "30-day advance warning for preservation renewals" },
          { zh: "未确认节点自动升级至合伙人端", en: "Unacknowledged tasks escalate to partner inbox" },
        ],
        metrics: [
          { label: { zh: "提醒梯度", en: "Cadence" }, value: { zh: "30 / 7 / 3 / 1 天", en: "30/7/3/1 Days" } },
          { label: { zh: "漏庭容忍", en: "Tolerance" }, value: { zh: "0 容忍", en: "Zero-Miss" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "law-05-client-portal",
        roleLabel: { zh: "角色 05 · 委托人外部视图（示范数据）", en: "Role 05 · Client Portal (Demo Data)" },
        shortLabel: { zh: "委托人门户", en: "Client Portal" },
        title: { zh: "委托人免登录证据清单提交与律师函电子签认", en: "Passwordless Client Evidence Checklist & Letter E-Sign" },
        caption: {
          zh: "通过限时 HMAC 链接仅展示己方案件证据清单与待签函件，彻底隔离所内办案讨论与小时费率。",
          en: "Time-limited HMAC portal exposes strictly the client's checklist and draft letters—zero internal notes or rates.",
        },
        guardrailBadge: { zh: "白名单隔离门户", en: "Allowlisted Portal" },
        highlights: [
          { zh: "委托人上传证据直入对应案件 VFS 空间", en: "Uploaded evidence lands directly in matter VFS" },
          { zh: "律师函签认落盘 SHA-256 时间戳存证", en: "Letter sign-off recorded with SHA-256 hash" },
        ],
        metrics: [
          { label: { zh: "隔离范围", en: "Isolation" }, value: { zh: "单案白名单", en: "Single-Matter" } },
          { label: { zh: "内部泄露", en: "Internal Leak" }, value: { zh: "0 字段", en: "0 Fields" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "law-06-partner-cockpit",
        roleLabel: { zh: "角色 06 · 管委会经营视图（示范数据）", en: "Role 06 · Managing Partner (Demo Data)" },
        shortLabel: { zh: "工时创收", en: "Firm Cockpit" },
        title: { zh: "管委会工时回款、风险代理审批与离职交接总览", en: "Managing Partner Billing, Risk Approvals & Handover Hub" },
        caption: {
          zh: "统一掌握在办案工时利用率、应收回款与待批风险代理，主办律师异动时一键移交所有审限与卷宗。",
          en: "Tracks billable utilization, AR collections, and pending contingency approvals with 1-click departure handovers.",
        },
        guardrailBadge: { zh: "管委会专属审计", en: "Partner-Only Audit" },
        highlights: [
          { zh: "按案件组汇总有效工时与回款健康度", en: "Summarizes utilization and AR by practice group" },
          { zh: "律师离职交接强制核对未来 90 天全部审限", en: "Handover verifies all 90-day upcoming deadlines" },
        ],
        metrics: [
          { label: { zh: "部署形态", en: "Deployment" }, value: { zh: "律所纯内网", en: "On-Premise" } },
          { label: { zh: "合规审计", en: "Audit Trail" }, value: { zh: "100% 留痕", en: "100% Logged" } },
        ],
        plugins: ["core.tables", "core.workflows"],
      },
    ],
    roles: [
      {
        persona: { zh: "诉讼组主办律师（示范角色）", en: "Litigation Counsel (Demo Role)" },
        attrs: "role=associate, group=LIT",
        visible: {
          zh: "LIT 案件组在办卷宗、开庭审限、证据清单与脱敏利冲结果。",
          en: "LIT dossiers, court deadlines, evidence checklists, and masked conflict flags.",
        },
        blocked: {
          zh: "CORP/IP_INTL 绝密并购案、合伙人分成、小时费率与跨组 VFS 附件。",
          en: "CORP/IP_INTL M&A deals, partner splits, billing rates, and cross-group PDFs.",
        },
      },
      {
        persona: { zh: "并购与非诉律师（示范角色）", en: "M&A / Corporate Counsel (Demo Role)" },
        attrs: "role=associate, group=CORP",
        visible: {
          zh: "CORP 尽调项目、批量合同矩阵标红与原页 PDF 定位。",
          en: "CORP DD matters, batch contract matrix flags, and PDF page anchors.",
        },
        blocked: {
          zh: "LIT 诉讼卷宗、其他案件组客户清单与律所整体财务分成。",
          en: "LIT dossiers, other groups' client rosters, and firm-wide revenue splits.",
        },
      },
      {
        persona: { zh: "风控与管委会合伙人（示范角色）", en: "Risk & Managing Partner (Demo Role)" },
        attrs: "role=partner, hitl=risk_approver",
        visible: {
          zh: "全所利冲审批、风险代理/大额折扣审批、P0 审限升级与工时创收。",
          en: "Firm-wide conflict gates, contingency approvals, P0 alerts, and billing.",
        },
        blocked: {
          zh: "不可跳过书面豁免函直接放行直接利益冲突案件。",
          en: "Cannot bypass written waiver requirement on direct conflict hits.",
        },
      },
      {
        persona: { zh: "外部委托人（免登录访客）", en: "External Client (Guest)" },
        attrs: "token=hmac_7d, scope=matter_allowlist",
        visible: {
          zh: "己方案件待补充证据清单、进度节点与待签律师函。",
          en: "Own matter evidence checklist, milestones, and draft demand letters.",
        },
        blocked: {
          zh: "所内办案讨论、工时计费明细与其他委托人一切信息。",
          en: "Internal whispers, billing details, and all other clients' data.",
        },
      },
    ],
    overlaySummary: {
      zh: "80% 律所零信任骨架固定不变，20% 通过 L5 叠加层按诉讼、并购、知产或常法业务扩展专属字段与审批阈值，1–2 周完成机房落地。",
      en: "80% zero-trust legal backbone stays fixed while 20% L5 overlays tailor litigation, M&A, IP, or retainer rules in 1–2 weeks.",
    },
    overlayVariants: [
      {
        industry: { zh: "商事争议与民商诉讼", en: "Commercial Litigation" },
        leadTime: { zh: "约 1 周", en: "~1 week" },
        fields: { zh: "案号、管辖法院、保全标的与续封倒计时", en: "Docket ID, venue, preservation amount & renewal" },
        rules: { zh: "财产保全到期前 30/7/1 天强制升级合伙人", en: "30/7/1-day partner escalation on renewals" },
      },
      {
        industry: { zh: "并购重组与资本市场", en: "M&A & Capital Markets" },
        leadTime: { zh: "约 1–2 周", en: "1–2 weeks" },
        fields: { zh: "交易项目代号、尽调清单维度、交割先决条件", en: "Deal codename, DD dimensions, CP checklist" },
        rules: { zh: "项目级独立隔离墙 + 尽调高危条款自动汇总", en: "Deal-level Chinese wall + auto risk rollup" },
      },
      {
        industry: { zh: "知识产权与涉外合规", en: "IP & Cross-Border Compliance" },
        leadTime: { zh: "约 2 周", en: "~2 weeks" },
        fields: { zh: "专利/商标申请号、优先权日、多法域答辩期限", en: "Patent/TM filing ID, priority date, office-action TTL" },
        rules: { zh: "涉外期限按目标法域时区自动换算预警", en: "Jurisdiction-aware deadline timezone alerts" },
      },
    ],
    deliveryCycle: {
      zh: "标准机房交付 1–2 周（含历史案件与客户利冲库导入、隔离墙渗透验证）。",
      en: "1–2 week on-premise rollout including conflict-database import and Chinese-wall verification.",
    },
    hardwareSpec: {
      zh: "推荐配置：4 核 8 GB RAM 机房服务器 + PostgreSQL 17（支持完全离线纯内网运行）。",
      en: "Recommended: 4 vCPU / 8 GB RAM on-premise host + PostgreSQL 17 (fully air-gapped capable).",
    },
    demoMailSubject: {
      zh: "预约 1 对 1 演示：2 号零信任律所商业精装样板房",
      en: "Book 1-on-1 Demo: Commercial Fit-Out 02 (Zero-Trust Law Firm)",
    },
    quoteMailSubject: {
      zh: "获取商业报价：2 号零信任律所商业精装样板房",
      en: "Request Commercial Quote: Commercial Fit-Out 02 (Zero-Trust Law Firm)",
    },
  },

  "interior-renovation": {
    slug: "interior-renovation",
    badge: { zh: "商业精装 03 · 签名 .fdbpkg", en: "Commercial Fit-Out 03 · Signed .fdbpkg" },
    demoCompany: {
      zh: "示范数据：云筑空间示范工装（全案装企演示样例）",
      en: "Demo Data: CloudArch Space Demo Studio (Turnkey Fit-Out Sample)",
    },
    painTags: [
      { zh: "增项未签不动工", en: "Signed Change Orders" },
      { zh: "主材底价物理剥敏", en: "Supplier Cost Masking" },
      { zh: "图纸 vs 预算查漏", en: "Blueprint vs BOQ Audit" },
      { zh: "多工地甘特预警", en: "Multi-Site Gantt SLA" },
      { zh: "单工地动态毛利", en: "Per-Site Net Margin" },
    ],
    positioningLead: {
      zh: "面向 20–300 人全案家装与商业工装交付团队，管住多工地并发交付中的增项签认、主材底价、预算漏项与单工地真实毛利。",
      en: "Built for 20–300 staff residential and commercial fit-out contractors—governing change orders, supplier costs, BOQ accuracy, and per-site net profit.",
    },
    notList: [
      {
        zh: "不做前端装修效果图渲染工具，专注签约后的预算、增项、排期与交付毛利闭环。",
        en: "Not a 3D rendering tool; governs post-contract BOQ, change orders, schedules, and margins.",
      },
      {
        zh: "不靠微信群口头确认增项，所有变更均经毛利核价与业主免登录电子签认落盘。",
        en: "Eliminates verbal site disputes with margin-checked, passwordless owner e-signatures.",
      },
    ],
    screenshots: [
      {
        id: "reno-01-region-psp",
        roleLabel: { zh: "角色 01 · 片区设计师视图（示范数据）", en: "Role 01 · Regional Designer (Demo Data)" },
        shortLabel: { zh: "底价隔离", en: "Cost Isolation" },
        title: { zh: "三大片区 OSP 工地隔离与主材工厂底价剥敏", en: "Regional Site OSP & Factory Material Cost Masking" },
        caption: {
          zh: "片区设计师仅见己方片区在施工地与对客报价，主材工厂采购底价、单工地真实净利及跨区工地物理不可见。",
          en: "Designers only view their assigned zone and client quotes; supplier base costs and site net margins are stripped.",
        },
        guardrailBadge: { zh: "片区 OSP + 底价 PSP", en: "Zone OSP + Cost PSP" },
        highlights: [
          { zh: "按 NORTH_RES / SOUTH_RES / COMM_ZONE 三区隔离", en: "Isolated by NORTH_RES / SOUTH_RES / COMM_ZONE" },
          { zh: "AI 对话追问工厂底价或他区客户自动拦截", en: "Blocks AI queries for supplier costs or other zones" },
        ],
        metrics: [
          { label: { zh: "隔离片区", en: "Zones" }, value: { zh: "3 大业务区", en: "3 Zones" } },
          { label: { zh: "底价泄露", en: "Cost Leaks" }, value: { zh: "0 字段", en: "0 Fields" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "reno-02-change-order",
        roleLabel: { zh: "角色 02 · 增项核价与老板审批（示范数据）", en: "Role 02 · Change-Order Gate (Demo Data)" },
        shortLabel: { zh: "增项 HITL", en: "CO Approval" },
        title: { zh: "现场增项 ≥¥20,000 自动挂起与毛利红线核价", en: "Deterministic HITL Gate for >=CNY 20K Change Orders" },
        caption: {
          zh: "示范工地新增拆改与无主灯增项 ¥26,800（CO-2026-018）触发自动挂起，老板端核验综合毛利 ≥22% 后放行推送业主签字。",
          en: "A CNY 26,800 change order (CO-2026-018) pauses for executive >=22% margin review before releasing the owner sign-off link.",
        },
        guardrailBadge: { zh: "毛利红线 HITL", en: "Margin-Floor HITL" },
        highlights: [
          { zh: "自动校验增项金额与综合毛利底线", en: "Enforces amount and >=22% gross margin floor" },
          { zh: "未获批与未签认前工长不可领料开工", en: "Blocks crew dispatch until approved and signed" },
        ],
        metrics: [
          { label: { zh: "示范增项", en: "Sample CO" }, value: { zh: "¥26,800", en: "CNY 26,800" } },
          { label: { zh: "毛利红线", en: "Margin Floor" }, value: { zh: "≥ 22%", en: ">= 22%" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "reno-03-boq-audit",
        roleLabel: { zh: "角色 03 · 预算审核员（示范数据）", en: "Role 03 · BOQ Auditor (Demo Data)" },
        shortLabel: { zh: "图纸查漏", en: "BOQ Audit" },
        title: { zh: "施工图纸清点表 vs 对客预算单自动查漏标红", en: "Blueprint Schedule vs Client BOQ Omission Audit" },
        caption: {
          zh: "矩阵提取器 10 秒比对图纸点位表与报价单，精准揪出漏算 26 个强弱电点位与 8.5 ㎡ 定制柜面积。",
          en: "Matrix Extractor compares drawing schedules against BOQ in 10s, catching 26 missing electrical points and 8.5 sqm millwork.",
        },
        guardrailBadge: { zh: "漏项自动标红", en: "Omission Flagged" },
        highlights: [
          { zh: "开工前拦截图纸与报价单数量错位", en: "Catches quantity mismatches before site mobilization" },
          { zh: "每条差异附带对应图纸编号与清单行号", en: "Links every diff to drawing ID and BOQ line" },
        ],
        metrics: [
          { label: { zh: "示范查漏", en: "Sample Catch" }, value: { zh: "26 点位 + 8.5㎡", en: "26 pts + 8.5m²" } },
          { label: { zh: "核对耗时", en: "Audit Time" }, value: { zh: "~10 秒", en: "~10 sec" } },
        ],
        plugins: ["core.tables", "finance-approval"],
      },
      {
        id: "reno-04-owner-portal",
        roleLabel: { zh: "角色 04 · 业主手机端视图（示范数据）", en: "Role 04 · Owner Mobile View (Demo Data)" },
        shortLabel: { zh: "业主签认", en: "Owner E-Sign" },
        title: { zh: "业主免登录增项与水电/泥木阶段验收电子签认", en: "Passwordless Owner Change-Order & Milestone E-Sign" },
        caption: {
          zh: "业主在手机端核对增项明细与总价并一键签字，生成 SHA-256 防篡改存证，主材底价与工长结算物理隔离。",
          en: "Homeowners review and sign change orders or inspections on mobile with SHA-256 proof—supplier costs stay strictly hidden.",
        },
        guardrailBadge: { zh: "未签不动工存证", en: "Signed-First Proof" },
        highlights: [
          { zh: "7 天限时 HMAC 链接，免下载免注册", en: "7-day HMAC link with zero app install" },
          { zh: "签认凭证自动归档至对应工地 VFS 目录", en: "Signed receipts auto-file into site VFS" },
        ],
        metrics: [
          { label: { zh: "扯皮争议", en: "Disputes" }, value: { zh: "全程有据", en: "Audited Proof" } },
          { label: { zh: "存证方式", en: "Integrity" }, value: { zh: "SHA-256", en: "SHA-256" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "reno-05-gantt",
        roleLabel: { zh: "角色 05 · 工程总监排期（示范数据）", en: "Role 05 · Site Gantt Ops (Demo Data)" },
        shortLabel: { zh: "多工地甘特", en: "Site Gantt" },
        title: { zh: "多工地水电/泥木/油漆/安装甘特与 ≥3 天延期红灯", en: "Multi-Site Trade Gantt & >=3-Day Delay Red-Light Alerts" },
        caption: {
          zh: "一屏掌控全部在施工地关键路径与主材到场齐套状态，定制柜或主材延误 ≥3 天自动红灯预警避免工长窝工。",
          en: "Tracks concurrent trade schedules and material readiness—flagging >=3-day delays before crews sit idle.",
        },
        guardrailBadge: { zh: "≥3 天延期红灯", en: ">=3-Day Delay Alert" },
        highlights: [
          { zh: "水电/泥木/油漆/安装节点联动主材采购单", en: "Links trade milestones directly to material POs" },
          { zh: "主材逾期自动推送采购与工程总监", en: "Alerts procurement & engineering on material slip" },
        ],
        metrics: [
          { label: { zh: "预警阈值", en: "Alert SLA" }, value: { zh: "≥ 3 天红灯", en: ">= 3 Days" } },
          { label: { zh: "排期视图", en: "View" }, value: { zh: "多工地甘特", en: "Multi-Site Gantt" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "reno-06-margin-cockpit",
        roleLabel: { zh: "角色 06 · 装企经营驾驶舱（示范数据）", en: "Role 06 · Contractor Cockpit (Demo Data)" },
        shortLabel: { zh: "单工地毛利", en: "Site Margin" },
        title: { zh: "30/30/30/10 工程款回款与单工地动态净利穿透", en: "30/30/30/10 Milestone AR & Per-Site Live Net Profit" },
        caption: {
          zh: "实时合并业主回款、增项收入、主材采购与工长结算，竣工前即发现毛利下滑工地并及时止损。",
          en: "Combines owner AR, signed change orders, material POs, and crew payouts to spot margin drift before handover.",
        },
        guardrailBadge: { zh: "实时毛利穿透", en: "Live Margin View" },
        highlights: [
          { zh: "单工地实收/实付/预估净利一目了然", en: "Clear per-site AR, AP, and projected net profit" },
          { zh: "设计师离职一键原子交接所有在施工地", en: "1-click atomic handover on designer departure" },
        ],
        metrics: [
          { label: { zh: "回款节奏", en: "AR Stages" }, value: { zh: "30/30/30/10", en: "30/30/30/10" } },
          { label: { zh: "数据归属", en: "Ownership" }, value: { zh: "100% 自有库", en: "100% Own DB" } },
        ],
        plugins: ["core.tables", "core.workflows"],
      },
    ],
    roles: [
      {
        persona: { zh: "片区全案设计师（示范角色）", en: "Regional Designer (Demo Role)" },
        attrs: "role=designer, zone=NORTH_RES",
        visible: {
          zh: "己方片区量房线索、对客预算单、图纸与增项申请。",
          en: "Own zone leads, client BOQs, drawings, and change-order requests.",
        },
        blocked: {
          zh: "主材工厂底价、单工地真实净利及他区工地与客户电话。",
          en: "Supplier floor costs, true site margins, and other zones' sites/phones.",
        },
      },
      {
        persona: { zh: "预算与主材采购（示范角色）", en: "BOQ & Procurement (Demo Role)" },
        attrs: "role=procurement, scope=boq_po",
        visible: {
          zh: "图纸 vs 预算查漏结果、主材采购单与供应商交期。",
          en: "BOQ omission diffs, material POs, and supplier delivery dates.",
        },
        blocked: {
          zh: "超预算采购或换商必须经工程总监/老板 L1 审批。",
          en: "Over-budget POs or supplier switches require L1 executive sign-off.",
        },
      },
      {
        persona: { zh: "工程总监 / 老板（示范角色）", en: "Engineering Director / CEO (Demo Role)" },
        attrs: "role=executive, hitl=approver",
        visible: {
          zh: "全片区多工地甘特、增项与采购 L1 审批、单工地真实净利。",
          en: "All-zone Gantt, change-order/PO L1 approvals, and live site margins.",
        },
        blocked: {
          zh: "所有审批与业主签认记录写入不可篡改审计日志。",
          en: "All approvals and owner signatures are immutably logged.",
        },
      },
      {
        persona: { zh: "装修业主（免登录外部访客）", en: "Homeowner (External Guest)" },
        attrs: "token=hmac_7d, scope=site_allowlist",
        visible: {
          zh: "己方工地增项明细、阶段验收照片与电子签认表单。",
          en: "Own site change-order items, inspection photos, and e-sign form.",
        },
        blocked: {
          zh: "主材采购底价、工长结算金额与其他工地信息。",
          en: "Supplier base costs, foreman payouts, and other sites' data.",
        },
      },
    ],
    overlaySummary: {
      zh: "80% 装企交付骨架开箱即用，20% 通过 L5 叠加层按全案家装、商业工装或机电暖通扩展专属验收节点与结算口径，1–2 周私有化交付。",
      en: "80% renovation backbone ships ready-to-run; 20% L5 overlays tailor residential, commercial, or MEP milestones in 1–2 weeks.",
    },
    overlayVariants: [
      {
        industry: { zh: "全案大宅家装", en: "Turnkey Residential" },
        leadTime: { zh: "约 1 周", en: "~1 week" },
        fields: { zh: "定制柜复尺节点、软装主材选样、隐蔽工程拍照", en: "Millwork re-measure, finish selections, MEP photos" },
        rules: { zh: "水电/泥木未获业主电子签认自动锁定下阶段", en: "Next stage locked until owner signs inspection" },
      },
      {
        industry: { zh: "商业办公与连锁门店工装", en: "Commercial & Retail Fit-Out" },
        leadTime: { zh: "约 1–2 周", en: "1–2 weeks" },
        fields: { zh: "消防报审编号、物业进场许可、开业倒计时", en: "Fire-code filing, landlord permit, opening date" },
        rules: { zh: "消防/物业节点延期 ≥2 天触发项目经理升级", en: "Escalates >=2-day permit delays to PM" },
      },
      {
        industry: { zh: "定制木作与软装配套", en: "Custom Millwork & Furnishing" },
        leadTime: { zh: "约 2 周", en: "~2 weeks" },
        fields: { zh: "板材色号批次、工厂排产交期、补件原因码", en: "Panel batch code, factory ETA, remake reason" },
        rules: { zh: "补件率超 3% 自动归因工厂与设计责任", en: "Flags factory vs design accountability above 3%" },
      },
    ],
    deliveryCycle: {
      zh: "标准交付周期 1–2 周（含历史报价模板导入、片区权限验证与工长/设计师培训）。",
      en: "1–2 week private rollout including BOQ template import, zone testing, and crew onboarding.",
    },
    hardwareSpec: {
      zh: "推荐配置：2 核 4 GB RAM Linux 服务器 + PostgreSQL 17（支持企业内网与云主机自托管）。",
      en: "Recommended: 2 vCPU / 4 GB RAM Linux host + PostgreSQL 17 (on-premise or private VPC).",
    },
    demoMailSubject: {
      zh: "预约 1 对 1 演示：3 号全案装修与工装商业精装样板房",
      en: "Book 1-on-1 Demo: Commercial Fit-Out 03 (Interior Renovation)",
    },
    quoteMailSubject: {
      zh: "获取商业报价：3 号全案装修与工装商业精装样板房",
      en: "Request Commercial Quote: Commercial Fit-Out 03 (Interior Renovation)",
    },
  },

  "oem-manufacturing": {
    slug: "oem-manufacturing",
    badge: { zh: "商业精装 04 · 签名 .fdbpkg", en: "Commercial Fit-Out 04 · Signed .fdbpkg" },
    demoCompany: {
      zh: "示范数据：锐工精密示范工厂（离散制造/OEM 演示样例）",
      en: "Demo Data: Apex Precision Demo Plant (Discrete OEM Factory Sample)",
    },
    painTags: [
      { zh: "图纸底价不出厂", en: "Intranet-Only CAD" },
      { zh: "Rev.C BOM 查漏", en: "Rev.C BOM Audit" },
      { zh: "防回扣比价门户", en: "Anti-Kickback Portal" },
      { zh: "多产线甘特齐套", en: "Multi-Line Gantt" },
      { zh: "呆滞料与产线净利", en: "Line Margin & Stock" },
    ],
    positioningLead: {
      zh: "512 MB 内存起步即可部署在工厂纯内网，专注解决离散制造与 OEM 工厂的图纸 BOM 核价、透明比价、多产线齐套与车间经验沉淀。",
      en: "Starts at 512 MB RAM on your plant intranet—governing CAD/BOM costing, transparent supplier bidding, multi-line kitting, and shop-floor craft knowledge.",
    },
    notList: [
      {
        zh: "不做重型 PLC 设备数采 MES，专注接单核价、外协比价、齐套排产与经营毛利闭环。",
        en: "Not a heavy PLC-level MES; focuses on RFQ costing, sourcing, kitting schedules, and margin.",
      },
      {
        zh: "绝不把主机厂 CAD 图纸与原料采购底价上传公有云，100% 工厂内网闭环运行。",
        en: "Never uploads OEM CAD drawings or material floor costs to public clouds—100% plant intranet.",
      },
    ],
    screenshots: [
      {
        id: "oem-01-unit-osp",
        roleLabel: { zh: "角色 01 · 事业部工艺员视图（示范数据）", en: "Role 01 · Plant Unit Engineer (Demo Data)" },
        shortLabel: { zh: "事业部隔离", en: "Unit Isolation" },
        title: { zh: "三事业部 OSP 工单图纸隔离与原料底价剥敏", en: "3-Unit Plant OSP & Raw-Material Cost PSP Masking" },
        caption: {
          zh: "压铸部工艺员仅见 DIE_CAST 6 条工单与图纸，物理看不到 CNC/总装图纸、原料采购底价与产线真实净利。",
          en: "Die-casting engineers only see 6 DIE_CAST orders—physically blocked from CNC/Assembly CAD, raw-material costs, and line margins.",
        },
        guardrailBadge: { zh: "纯内网 OSP + PSP", en: "Intranet OSP + PSP" },
        highlights: [
          { zh: "按 DIE_CAST / CNC_MACH / ASSEMBLY 隔离表与 VFS 图纸", en: "Isolates tables & VFS CAD across 3 plant units" },
          { zh: "原料采购底价与内部目标价全链路物理剥敏", en: "Strips material costs and target prices across UI & AI" },
        ],
        metrics: [
          { label: { zh: "内存起步", en: "Baseline RAM" }, value: { zh: "512 MB", en: "512 MB" } },
          { label: { zh: "图纸外传", en: "Cloud Upload" }, value: { zh: "0 字节", en: "0 Bytes" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "oem-02-bom-diff",
        roleLabel: { zh: "角色 02 · 工艺核价员（示范数据）", en: "Role 02 · BOM Costing (Demo Data)" },
        shortLabel: { zh: "BOM 查漏", en: "BOM Audit" },
        title: { zh: "图纸 Rev.C vs 核价单 10 秒自动比对防亏本接单", en: "10-Second Rev.C Drawing vs Costing Sheet Diff Audit" },
        caption: {
          zh: "矩阵提取器自动核对新版图纸材质、表面处理工序与最新铝锭行情，10 秒标红旧材质 ADC12-F、漏 2 道工序与原料低估 14.5%。",
          en: "Catches stale ADC12-F material specs, 2 omitted finishing ops, and a 14.5% alloy cost gap in 10 seconds.",
        },
        guardrailBadge: { zh: "Rev.C 升版防漏算", en: "Rev.C Diff Guard" },
        highlights: [
          { zh: "年框报价 ≥¥50 万或毛利 <18% 自动挂起审批", en: "HITL gate on >=CNY 500K RFQ or <18% margin" },
          { zh: "差异项直跳图纸 Rev.C 原页标注复核", en: "Links diffs directly to Rev.C drawing callouts" },
        ],
        metrics: [
          { label: { zh: "示范防漏", en: "Sample Catch" }, value: { zh: "2 工序 + 14.5%", en: "2 Ops + 14.5%" } },
          { label: { zh: "比对耗时", en: "Audit Time" }, value: { zh: "~10 秒", en: "~10 sec" } },
        ],
        plugins: ["core.tables", "finance-approval"],
      },
      {
        id: "oem-03-supplier-portal",
        roleLabel: { zh: "角色 03 · 外协供应商门户（示范数据）", en: "Role 03 · Supplier Bidding (Demo Data)" },
        shortLabel: { zh: "透明比价", en: "Supplier Portal" },
        title: { zh: "5 家外协供应商免登录盲标比价与超目标价 8% HITL", en: "Passwordless Blind Supplier Bidding & >8% Over-Target HITL" },
        caption: {
          zh: "外协供应商通过限时链接提交 SRFQ-2026-042 报价，彼此隔离且看不到内部目标价；超目标价 12.6%（¥449,000）自动挂起待厂长批复。",
          en: "Suppliers submit blind quotes via HMAC links without seeing target floors; a +12.6% quote (CNY 449,000) pauses for plant director approval.",
        },
        guardrailBadge: { zh: "防回扣盲标 + HITL", en: "Blind Bid + HITL" },
        highlights: [
          { zh: "物理隔离内部目标底价与其他竞品报价", en: "Isolates internal target prices & rival bids" },
          { zh: "超目标价 >8%、≥¥10 万或换商强制 L1 审批", en: "L1 gate for >8% variance, >=100K, or supplier switch" },
        ],
        metrics: [
          { label: { zh: "触发阈值", en: "Gate Rule" }, value: { zh: "超目标价 > 8%", en: "> 8% Target" } },
          { label: { zh: "示范拦截", en: "Sample Block" }, value: { zh: "+12.6% 挂起", en: "+12.6% Paused" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "oem-04-line-gantt",
        roleLabel: { zh: "角色 04 · 生产计划排产（示范数据）", en: "Role 04 · Production Gantt (Demo Data)" },
        shortLabel: { zh: "多产线甘特", en: "Line Gantt" },
        title: { zh: "压铸/CNC/总装多产线齐套甘特与 ≥2 天断料红灯", en: "Multi-Line Production Gantt & >=2-Day Kitting Alerts" },
        caption: {
          zh: "串联来料 IQC 检验、外协交期与三产线工单排期，缺料或来料不良率超差（如 LOT-2026-089 不良率 6.8%）立即红灯预警。",
          en: "Connects IQC inspection, supplier ETAs, and multi-line work orders—flagging kitting gaps or 6.8% IQC defect lots before line stops.",
        },
        guardrailBadge: { zh: "齐套与 IQC 联动", en: "Kitting + IQC Alert" },
        highlights: [
          { zh: "关键物料延期 ≥2 天自动触发排产预警", en: "Flags >=2-day critical part delays automatically" },
          { zh: "IQC 不良批次一键生成 8D 整改追踪单", en: "Creates 8D corrective actions from IQC lots" },
        ],
        metrics: [
          { label: { zh: "预警阈值", en: "Alert SLA" }, value: { zh: "≥ 2 天红灯", en: ">= 2 Days" } },
          { label: { zh: "联动模块", en: "Linked" }, value: { zh: "工单 + IQC 8D", en: "WO + IQC 8D" } },
        ],
        plugins: ["core.workflows", "crm-pipeline"],
      },
      {
        id: "oem-05-craft-kb",
        roleLabel: { zh: "角色 05 · 车间活手册（示范数据）", en: "Role 05 · Shop-Floor KB (Demo Data)" },
        shortLabel: { zh: "老师傅沉淀", en: "Craft KB" },
        title: { zh: "车间语音/照片排障记录自动沉淀为私有工艺活手册", en: "Shop-Floor Voice & Photo Troubleshooting to Living Craft KB" },
        caption: {
          zh: "模具拉伤、CNC 振刀与夹具调校经验经语音快速录入结构化知识馆，新人按工单故障码秒查历史处置方案。",
          en: "Captures die wear, CNC chatter, and fixture fixes into a permission-scoped KB searchable by fault code.",
        },
        guardrailBadge: { zh: "私有工艺知识沉淀", en: "Private Craft KB" },
        highlights: [
          { zh: "按事业部权限隔离核心工艺参数与 SOP", en: "Scopes sensitive craft SOPs by plant unit" },
          { zh: "资深技师退休或调岗零经验断层", en: "Preserves master technician know-how permanently" },
        ],
        metrics: [
          { label: { zh: "检索方式", en: "Search" }, value: { zh: "PG17 原生全文与 Agent 检索", en: "PG17 Full-Text & Agent Search" } },
          { label: { zh: "数据留存", en: "Storage" }, value: { zh: "工厂内网 PG17", en: "Plant PG17" } },
        ],
        plugins: ["core.workspace", "kb-wiki-ops"],
      },
      {
        id: "oem-06-plant-cockpit",
        roleLabel: { zh: "角色 06 · 厂长经营驾驶舱（示范数据）", en: "Role 06 · Plant Director Cockpit (Demo Data)" },
        shortLabel: { zh: "产线净利", en: "Line Margin" },
        title: { zh: "单产线真实净利、应收应付账期与 90 天呆滞料穿透", en: "Per-Line True Net Margin, AR/AP & 90-Day Stagnant Stock" },
        caption: {
          zh: "60 秒洞察压铸/CNC/总装三条产线真实毛利、超期应收账款与 90 天以上呆滞库存资金占用。",
          en: "60-second view of per-line net profit, overdue AR/AP, and working capital trapped in 90-day stagnant inventory.",
        },
        guardrailBadge: { zh: "厂长专属经营穿透", en: "Director-Only View" },
        highlights: [
          { zh: "按产线与主机厂客户穿透真实成本与毛利", en: "Breaks down true cost and margin by line & OEM" },
          { zh: "自动标红 90 天呆滞料清单辅助清库回血", en: "Flags 90-day stagnant stock to free cash flow" },
        ],
        metrics: [
          { label: { zh: "呆滞预警", en: "Stagnant Alert" }, value: { zh: "> 90 天标红", en: "> 90 Days" } },
          { label: { zh: "离线能力", en: "Air-Gap" }, value: { zh: "100% 纯内网", en: "100% Intranet" } },
        ],
        plugins: ["core.tables", "core.workflows"],
      },
    ],
    roles: [
      {
        persona: { zh: "事业部工艺工程师（示范角色）", en: "Plant Unit Engineer (Demo Role)" },
        attrs: "role=engineer, unit=DIE_CAST",
        visible: {
          zh: "DIE_CAST 事业部工单、本线图纸、BOM 升版核对与车间活手册。",
          en: "DIE_CAST work orders, unit drawings, BOM diffs, and shop-floor KB.",
        },
        blocked: {
          zh: "CNC/总装跨线图纸、原料采购底价、内部目标价与产线净利。",
          en: "CNC/Assembly CAD, raw-material costs, target prices, and line margins.",
        },
      },
      {
        persona: { zh: "采购与供应链专员（示范角色）", en: "Sourcing Specialist (Demo Role)" },
        attrs: "role=buyer, scope=srfq_po",
        visible: {
          zh: "外协询比价进度、供应商交期与来料 IQC 8D 整改单。",
          en: "Supplier RFQ bids, delivery ETAs, and IQC 8D corrective actions.",
        },
        blocked: {
          zh: "超目标价 >8% 或换商定点不可绕过厂长 L1 审批。",
          en: "Cannot approve >8% over-target quotes or supplier switches without L1 sign-off.",
        },
      },
      {
        persona: { zh: "厂长 / 生产总监（示范角色）", en: "Plant Director / VP Ops (Demo Role)" },
        attrs: "role=executive, hitl=approver",
        visible: {
          zh: "全厂三产线甘特、年框与采购 L1 审批、单产线真实净利与呆滞料。",
          en: "All-line Gantt, OEM/PO L1 gates, per-line true margins, and stagnant stock.",
        },
        blocked: {
          zh: "历史定价、定点审批与审计记录不可篡改删除。",
          en: "Historical costing and supplier-award audit logs are immutable.",
        },
      },
      {
        persona: { zh: "外协供应商（免登录外部访客）", en: "External Supplier (Guest)" },
        attrs: "token=hmac_7d, scope=srfq_allowlist",
        visible: {
          zh: "仅限己方受邀询价清单、规格要求与交期确认表单。",
          en: "Strictly own invited RFQ line items, specs, and delivery commitment form.",
        },
        blocked: {
          zh: "内部目标底价、其他竞品供应商报价与主机厂机密信息。",
          en: "Internal target floor, competing supplier bids, and OEM confidential info.",
        },
      },
    ],
    overlaySummary: {
      zh: "80% 离散制造与 OEM 通用骨架固化沉淀，20% 通过 L5 叠加层适配压铸机加、钣金注塑或电子组装工艺字段与报价公式，1–2 周工厂内网落地。",
      en: "80% OEM factory backbone stays universal while 20% L5 overlays adapt die-casting, sheet metal, or PCBA formulas in 1–2 weeks.",
    },
    overlayVariants: [
      {
        industry: { zh: "压铸与精密机加工", en: "Die-Casting & CNC Machining" },
        leadTime: { zh: "约 1 周", en: "~1 week" },
        fields: { zh: "合金牌号行情、模穴数、CNC 节拍工时与表面处理", en: "Alloy index, cavity count, CNC cycle time, plating" },
        rules: { zh: "铝锭/铜价波动超 5% 自动重算 BOM 成本提醒", en: "Alerts BOM re-costing on >5% metal price swing" },
      },
      {
        industry: { zh: "注塑与钣金结构件", en: "Injection Molding & Sheet Metal" },
        leadTime: { zh: "约 1–2 周", en: "1–2 weeks" },
        fields: { zh: "模具寿命模次、克重水口率、激光折弯工序", en: "Mold shot life, runner waste %, laser/bend ops" },
        rules: { zh: "模具剩余寿命 <10% 自动触发保养或开模审批", en: "Triggers mold maintenance gate below 10% life" },
      },
      {
        industry: { zh: "工业电子与整机组装", en: "Industrial Electronics & Assembly" },
        leadTime: { zh: "约 2 周", en: "~2 weeks" },
        fields: { zh: "SMT 位号清单、替代料审批、老化测试良率", en: "SMT BOM refs, AVL alternates, burn-in yield" },
        rules: { zh: "使用非 AVL 替代料强制挂起工程与品质双签", en: "Non-AVL alternates pause for Eng + QA dual sign-off" },
      },
    ],
    deliveryCycle: {
      zh: "标准内网交付 1–2 周（含典型图纸 BOM 核价模板配置、事业部隔离压测与产线培训）。",
      en: "1–2 week plant-intranet rollout including BOM template setup, unit-isolation testing, and training.",
    },
    hardwareSpec: {
      zh: "最低起步：512 MB RAM 即可运行纯内网微核；生产推荐 2 核 4 GB RAM + PostgreSQL 17。",
      en: "Minimum: 512 MB RAM for intranet microkernel; recommended production 2 vCPU / 4 GB RAM + PG17.",
    },
    demoMailSubject: {
      zh: "预约 1 对 1 演示：4 号离散制造与 OEM 商业精装样板房",
      en: "Book 1-on-1 Demo: Commercial Fit-Out 04 (Discrete OEM Factory)",
    },
    quoteMailSubject: {
      zh: "获取商业报价：4 号离散制造与 OEM 商业精装样板房",
      en: "Request Commercial Quote: Commercial Fit-Out 04 (Discrete OEM Factory)",
    },
  },
};
