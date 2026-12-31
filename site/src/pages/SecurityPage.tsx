import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  FileCheck2,
  GlobeLock,
  LockKeyhole,
  Printer,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { type MouseEvent, useMemo, useState } from "react";
import type { Locale } from "../content";
import { BUILD_SOFTWARE_VERSION } from "../data/registry";
import {
  ToneButton,
  ToneCopyButton,
  ToneSegmentedControl,
  type ToneSegmentedOption,
  ToneTransitionPanel,
} from "../tone";

export interface SecurityPageProps {
  locale: Locale;
  onNavigate: (path: string) => void;
}

type VerifyTabId = "cosign" | "update" | "conformance";

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";
const SECURITY_POLICY_URL = "https://github.com/fdbase/fdbase/security";
const SECURITY_ADVISORY_URL = "https://github.com/fdbase/fdbase/security/advisories/new";
const SECURITY_ATOM_URL = "https://fdbase.com/releases/security-atom.xml";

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

interface PillarSpec {
  label: string;
  value: string;
}

interface SecurityPillar {
  id: "isolation" | "acl" | "supply-chain" | "telemetry";
  eyebrow: string;
  title: string;
  summary: string;
  specs: PillarSpec[];
  points: string[];
}

interface VerifyCommand {
  id: VerifyTabId;
  tabLabel: string;
  title: string;
  caption: string;
  command: string;
}

interface SecurityCopy {
  eyebrow: string;
  versionTag: string;
  title: string;
  subtitle: string;
  printCta: string;
  disclosureCta: string;
  inspectExtensionsCta: string;
  metrics: ReadonlyArray<{ value: string; label: string; detail: string }>;
  pillarsHeading: string;
  pillars: ReadonlyArray<SecurityPillar>;
  verifyHeading: string;
  verifySubtitle: string;
  verifyAriaLabel: string;
  copyLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
  verifyCommands: ReadonlyArray<VerifyCommand>;
  disclosureHeading: string;
  disclosureBody: string;
  disclosureLinks: {
    policy: string;
    advisory: string;
    atom: string;
    changelog: string;
    docs: string;
  };
}

const SECURITY_COPY: Record<Locale, SecurityCopy> = {
  zh: {
    eyebrow: "企业信息安全与 CTO 审阅简报",
    versionTag: `FDBase v${BUILD_SOFTWARE_VERSION} · Rust Microkernel`,
    title: "安全架构与独立核验",
    subtitle:
      "面向安全团队与架构师的单页审查包。不堆砌虚构合规徽章——每一项隔离边界、权限约束与签名链路均可直接从源码与制品独立复核。",
    printCta: "打印 / 导出 PDF",
    disclosureCta: "安全响应与披露",
    inspectExtensionsCta: "查看插件出网白名单",
    metrics: [
      {
        value: "10001 / 10002",
        label: "双 UID 进程隔离",
        detail: "核心守护进程与 Agent 运行时严格分离",
      },
      {
        value: "Ed25519 + Cosign",
        label: "双层签名信任链",
        detail: "Manifest 离线根签与 OCI 无密验签",
      },
      {
        value: "30s",
        label: "Kill-Switch 熔断窗口",
        detail: "签名版本控制面紧急阻断传播时延",
      },
      {
        value: "0",
        label: "遥测上报与 docker.sock",
        detail: "零回传端点、零宿主机套接字挂载",
      },
    ],
    pillarsHeading: "四层纵深安全防线",
    pillars: [
      {
        id: "isolation",
        eyebrow: "01 · 运行时隔离",
        title: "双 UID 进程隔离与最小权限容器",
        summary: "将主密钥持有者与不可信 AI 工具执行面从操作系统内核边界彻底拆离。",
        specs: [
          { label: "fdbased", value: "UID 10001 · 0600 .master.key · ProtectSystem=strict" },
          { label: "fdbase-agent", value: "UID 10002 · 零主密钥访问权限" },
          { label: "容器基线", value: "no-new-privileges:true · cap_drop: [ALL] · 零 docker.sock" },
        ],
        points: [
          "仅 fdbased (UID 10001) 持有 0600 权限的 .master.key，并在 systemd ProtectSystem=strict 与只读根文件系统下运行。",
          "fdbase-agent (UID 10002) 独立承载工具调用与扩展执行，无权读取主密钥或跨越进程边界访问宿主机守护进程。",
          "容器镜像默认启用 no-new-privileges:true 与 cap_drop: [ALL]，全程不挂载 docker.sock。",
        ],
      },
      {
        id: "acl",
        eyebrow: "02 · 数据与 AI 权限",
        title: "数据库原生 ACL、动态脱敏与不可绕过审批",
        summary: "权限裁决发生在数据进入模型上下文之前，高风险写回强制人工复核。",
        specs: [
          { label: "租户边界", value: "PG17 原生 Space ACL" },
          { label: "行 / 字段策略", value: "OSP / PSP 动态权限裁剪" },
          { label: "公共群防护", value: "$caller_principals = ['space:<id>']" },
        ],
        points: [
          "基于 PostgreSQL 17 原生 Space ACL 实施空间级数据隔离，未授权行在数据库层直接过滤。",
          "OSP / PSP（对象与属性安全策略）按岗位动态隐藏成本价、底价等敏感字段，数据送入 LLM 前已完成裁剪。",
          "任何改价、付款或外部系统写回必须经过不可绕过的 HITL（Human-in-the-Loop）人工审批门禁并写入审计账本。",
          "多人公共 #channel 强制启用最小交集检索守卫（$caller_principals = ['space:<id>']），防止私人文档在群聊中串味泄露。",
        ],
      },
      {
        id: "supply-chain",
        eyebrow: "03 · 供应链与离线校验",
        title: "双层 Ed25519 签名、防回滚与容器溯源",
        summary: "每一次内核升级与扩展安装都可在离线环境下完成密码学完整性核验。",
        specs: [
          { label: "发布清单", value: "manifest.json (seq + expires_at + 30s Kill-Switch)" },
          { label: "扩展索引", value: "registry/index.json 双层 Ed25519 签名" },
          { label: "镜像溯源", value: "Cosign Keyless · SLSA Provenance · SPDX SBOM" },
        ],
        points: [
          "manifest.json 与 registry/index.json 均采用双层 Ed25519 签名；单调递增 seq 防止版本回滚，expires_at 防止冻结攻击，并内置 30s Kill-Switch。",
          "所有官方容器镜像附带 Cosign 无密钥签名、SLSA 构建溯源证明及 SPDX SBOM 物料清单。",
          "每个 .fdbpkg 扩展包通过确定性打包与 SHA-256 校验，并经 fdbase-conformance 合规门禁测试。",
        ],
      },
      {
        id: "telemetry",
        eyebrow: "04 · 网络透明度",
        title: "更新源零遥测、可审计可关闭诊断与断网交付",
        summary: "更新下载源永久零遥测，崩溃反馈与基础版本遥测完全透明可预览，支持一键关闭与气隙零出网。",
        specs: [
          { label: "更新源遥测", value: "releases-worker 永久 100% 零回传" },
          { label: "诊断与遥测", value: "仅 ingest.fdbase.com · 可取消 · 零业务/Prompt/密钥" },
          { label: "离线交付", value: "FDBASE_OFFLINE_MODE=true 物理零出网" },
        ],
        points: [
          "fdbase.com/releases 与 /registry（releases-worker）永久保持 100% 零遥测，绝不记录实例标识或版本号。",
          "可选崩溃报告与匿名版本遥测仅走独立通道 ingest.fdbase.com，在本地强制脱敏且支持 L2 完整预览；初始化向导与运维设置页均可一键取消，启用 FDBASE_OFFLINE_MODE=true 后物理零出网并自动切换为离线脱敏 ZIP 导出。",
          "应用商店中所有插件均强制声明 egressDomains 白名单，支持在完全断网环境通过离线 .fdbpkg 介质完成安装、校验与原子回滚。",
        ],
      },
    ],
    verifyHeading: "独立核验命令清单",
    verifySubtitle: "直接在你自己的终端对容器镜像、签名清单与 .fdbpkg 制品执行本地密码学校验。",
    verifyAriaLabel: "核验方式",
    copyLabel: "复制",
    copiedLabel: "已复制",
    copyFailedLabel: "失败",
    verifyCommands: [
      {
        id: "cosign",
        tabLabel: "镜像验签",
        title: "Cosign 无密钥镜像验签与 SLSA / SBOM 核查",
        caption: `校验 ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} 的 OIDC 签名身份、SLSA 溯源证明与 SPDX 物料清单。`,
        command: `# 1. Verify keyless Cosign signature against GitHub OIDC identity
cosign verify ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} \\
  --certificate-identity-regexp '^https://github\\.com/fdbase/fdbase/' \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# 2. Verify SLSA provenance & download SPDX SBOM
cosign verify-attestation --type slsaprovenance ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} \\
  --certificate-identity-regexp '^https://github\\.com/fdbase/fdbase/' \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign download sbom ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} > fdbase-${BUILD_SOFTWARE_VERSION}.spdx.json`,
      },
      {
        id: "update",
        tabLabel: "升级校验",
        title: "Ed25519 Manifest 与离线 .fdbpkg 校验",
        caption: "核验双层 Ed25519 签名、seq 防回滚序号、expires_at 有效期及离线升级包摘要。",
        command: `# Verify signed release manifest (Ed25519 + seq anti-rollback + expires_at)
fdbase update verify \\
  --manifest https://fdbase.com/releases/manifest.json \\
  --channel stable

# Air-gapped offline package verification (zero outbound network)
fdbase update verify \\
  --offline \\
  --bundle ./fdbase-${BUILD_SOFTWARE_VERSION}-offline.fdbpkg \\
  --trust-root /etc/fdbase/root-pubkeys.json`,
      },
      {
        id: "conformance",
        tabLabel: "合规测试",
        title: "fdbase-conformance 扩展安全与出网审计",
        caption: "在安装第三方或自研 .fdbpkg 前校验归档确定性、Manifest 边界与 egressDomains 声明。",
        command: `# Audit package manifest, SHA-256 integrity, and egressDomains allowlist
fdbase-conformance verify ./ext-office-refinery-1.0.0.fdbpkg \\
  --strict-egress \\
  --require-signed`,
      },
    ],
    disclosureHeading: "负责任的安全漏洞披露",
    disclosureBody:
      "如你在 fdbased、客户端或官方扩展中发现安全隐患，请勿通过公开 Issue 披露。请直接通过 GitHub Security Advisories 私密提交复现步骤，我们将在确认后发布签名修复与安全公告。",
    disclosureLinks: {
      policy: "查看 SECURITY.md 策略",
      advisory: "提交私密安全报告 (GHSA)",
      atom: "订阅安全公告 Atom",
      changelog: "查看版本更新日志",
      docs: "快速开始文档",
    },
  },
  en: {
    eyebrow: "Enterprise InfoSec & CTO Review Packet",
    versionTag: `FDBase v${BUILD_SOFTWARE_VERSION} · Rust Microkernel`,
    title: "Security Architecture & Verification",
    subtitle:
      "A single-page review packet for InfoSec and architecture teams. Zero fabricated compliance badges — every isolation boundary, access rule, and signature chain can be independently verified from source and signed artifacts.",
    printCta: "Print / Save PDF",
    disclosureCta: "Responsible Disclosure",
    inspectExtensionsCta: "Inspect plugin egress allowlists",
    metrics: [
      {
        value: "10001 / 10002",
        label: "Dual-UID isolation",
        detail: "Core daemon and agent workloads strictly separated",
      },
      {
        value: "Ed25519 + Cosign",
        label: "Signed supply chain",
        detail: "Dual-layer manifest trust + keyless OCI signing",
      },
      {
        value: "30s",
        label: "Kill-Switch SLA",
        detail: "Signed control-plane emergency halt window",
      },
      {
        value: "0",
        label: "Telemetry & docker.sock",
        detail: "Zero phone-home endpoints, zero host socket mounts",
      },
    ],
    pillarsHeading: "Four-Layer Defense in Depth",
    pillars: [
      {
        id: "isolation",
        eyebrow: "01 · Process Isolation",
        title: "Dual-UID Process Isolation & Hardened Runtime",
        summary: "Separates secret custody from untrusted AI tool execution at the OS kernel boundary.",
        specs: [
          { label: "fdbased", value: "UID 10001 · 0600 .master.key · ProtectSystem=strict" },
          { label: "fdbase-agent", value: "UID 10002 · Zero master-key access" },
          { label: "Container", value: "no-new-privileges:true · cap_drop: [ALL] · Zero docker.sock" },
        ],
        points: [
          "fdbased (UID 10001) exclusively owns the 0600 .master.key and runs under systemd ProtectSystem=strict with a read-only rootfs.",
          "fdbase-agent (UID 10002) executes AI tool invocations and plugins with zero filesystem or IPC access to .master.key.",
          "Official container manifests enforce no-new-privileges:true, cap_drop: [ALL], non-root execution, and zero docker.sock mounts.",
        ],
      },
      {
        id: "acl",
        eyebrow: "02 · Data & AI Access Control",
        title: "PG17 Space ACL, Dynamic Masking & Non-Bypassable HITL",
        summary: "Authorization runs before data reaches any model context; mutations require explicit human sign-off.",
        specs: [
          { label: "Tenant boundary", value: "PostgreSQL 17 native Space ACL" },
          { label: "Row & field policy", value: "OSP / PSP dynamic evaluation" },
          { label: "Public channel guard", value: "$caller_principals = ['space:<id>']" },
        ],
        points: [
          "PostgreSQL 17-native Space ACL enforces tenant and workspace isolation before any retrieval query touches an LLM.",
          "OSP / PSP (Object & Property Security Policies) strip sensitive rows and fields — such as cost prices or floor margins — per role.",
          "Mutations, quote overrides, payouts, and external writebacks pause at a non-bypassable HITL approval gate with an append-only audit ledger.",
          "Public #channel queries enforce a minimal-intersection retrieval guard ($caller_principals = ['space:<id>']) to prevent cross-user leakage.",
        ],
      },
      {
        id: "supply-chain",
        eyebrow: "03 · Supply-Chain Integrity",
        title: "Dual-Layer Ed25519 Manifests & Cosign Provenance",
        summary: "Every server upgrade and extension bundle is cryptographically verifiable online or air-gapped.",
        specs: [
          { label: "Release feed", value: "manifest.json (seq + expires_at + 30s Kill-Switch)" },
          { label: "Registry feed", value: "registry/index.json dual-layer Ed25519" },
          { label: "OCI provenance", value: "Cosign Keyless · SLSA Provenance · SPDX SBOM" },
        ],
        points: [
          "Both manifest.json and registry/index.json carry dual-layer Ed25519 signatures with monotonic seq anti-rollback, expires_at anti-freeze, and a 30s Kill-Switch.",
          "Every official container image ships with Cosign keyless signatures, SLSA build provenance attestations, and an SPDX SBOM.",
          "Deterministic .fdbpkg archives are SHA-256 pinned and audited via fdbase-conformance prior to Gold certification.",
        ],
      },
      {
        id: "telemetry",
        eyebrow: "04 · Network Transparency",
        title: "Zero-Telemetry Releases, Auditable Diagnostics & Air-Gapped Mode",
        summary: "Release feeds stay 100% zero-telemetry; optional crash & version diagnostics are redacted, inspectable, and fully disableable.",
        specs: [
          { label: "Release feeds", value: "100% zero phone-home in releases-worker" },
          { label: "Diagnostics", value: "ingest.fdbase.com · Opt-out · Zero secrets/prompts" },
          { label: "Offline mode", value: "FDBASE_OFFLINE_MODE=true hard zero-egress" },
        ],
        points: [
          "fdbase.com/releases and /registry (releases-worker) remain permanently zero-telemetry and never log instance IDs or versions.",
          "Crash reports and anonymized version telemetry use a separate auditable endpoint (ingest.fdbase.com), redact all secrets and workspace content locally, can be turned off during setup or in Ops Settings, and hard-circuit to zero egress (with offline ZIP export) when FDBASE_OFFLINE_MODE=true.",
          "Every plugin in /extensions declares its exact egressDomains allowlist enforced at runtime, with full air-gapped .fdbpkg installation and atomic rollback.",
        ],
      },
    ],
    verifyHeading: "Independent Verification Commands",
    verifySubtitle: "Run cryptographic verification locally against official images, signed manifests, and .fdbpkg bundles.",
    verifyAriaLabel: "Verification methods",
    copyLabel: "Copy",
    copiedLabel: "Copied",
    copyFailedLabel: "Failed",
    verifyCommands: [
      {
        id: "cosign",
        tabLabel: "Cosign",
        title: "Cosign keyless image signature, SLSA provenance & SPDX SBOM",
        caption: `Verify ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} against the GitHub Actions OIDC issuer and inspect its SBOM.`,
        command: `# 1. Verify keyless Cosign signature against GitHub OIDC identity
cosign verify ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} \\
  --certificate-identity-regexp '^https://github\\.com/fdbase/fdbase/' \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# 2. Verify SLSA provenance & download SPDX SBOM
cosign verify-attestation --type slsaprovenance ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} \\
  --certificate-identity-regexp '^https://github\\.com/fdbase/fdbase/' \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign download sbom ghcr.io/fdbase/fdbase:${BUILD_SOFTWARE_VERSION} > fdbase-${BUILD_SOFTWARE_VERSION}.spdx.json`,
      },
      {
        id: "update",
        tabLabel: "Update",
        title: "Ed25519 manifest & offline .fdbpkg verification",
        caption: "Verify dual-layer Ed25519 signatures, monotonic seq anti-rollback, expires_at freshness, and offline bundles.",
        command: `# Verify signed release manifest (Ed25519 + seq anti-rollback + expires_at)
fdbase update verify \\
  --manifest https://fdbase.com/releases/manifest.json \\
  --channel stable

# Air-gapped offline package verification (zero outbound network)
fdbase update verify \\
  --offline \\
  --bundle ./fdbase-${BUILD_SOFTWARE_VERSION}-offline.fdbpkg \\
  --trust-root /etc/fdbase/root-pubkeys.json`,
      },
      {
        id: "conformance",
        tabLabel: "Conformance",
        title: "fdbase-conformance package & egress allowlist audit",
        caption: "Audit archive determinism, manifest schema, signature trust, and declared egressDomains before install.",
        command: `# Audit package manifest, SHA-256 integrity, and egressDomains allowlist
fdbase-conformance verify ./ext-office-refinery-1.0.0.fdbpkg \\
  --strict-egress \\
  --require-signed`,
      },
    ],
    disclosureHeading: "Responsible Security Disclosure",
    disclosureBody:
      "If you discover a vulnerability in fdbased, official clients, or signed extensions, please do not open a public issue. Report privately via GitHub Security Advisories so we can coordinate a signed patch and advisory.",
    disclosureLinks: {
      policy: "Read SECURITY.md policy",
      advisory: "Report privately via GHSA",
      atom: "Security Advisories Atom",
      changelog: "View Changelog",
      docs: "Quickstart Docs",
    },
  },
};

function PillarIcon({ id }: { id: SecurityPillar["id"] }) {
  const cls = "h-5 w-5 text-[var(--tone-ink)]";
  switch (id) {
    case "isolation":
      return <LockKeyhole className={cls} strokeWidth={1.6} />;
    case "acl":
      return <ShieldCheck className={cls} strokeWidth={1.6} />;
    case "supply-chain":
      return <FileCheck2 className={cls} strokeWidth={1.6} />;
    case "telemetry":
      return <GlobeLock className={cls} strokeWidth={1.6} />;
  }
}

export function SecurityPage({ locale, onNavigate }: SecurityPageProps) {
  const t = SECURITY_COPY[locale];
  const [activeTab, setActiveTab] = useState<VerifyTabId>("cosign");
  const [direction, setDirection] = useState<number>(1);

  const activeIndex = Math.max(
    0,
    t.verifyCommands.findIndex((item) => item.id === activeTab),
  );
  const activeCommand = t.verifyCommands[activeIndex] ?? t.verifyCommands[0];

  const tabOptions = useMemo<ReadonlyArray<ToneSegmentedOption<VerifyTabId>>>(
    () =>
      t.verifyCommands.map((cmd) => ({
        value: cmd.id,
        label: cmd.tabLabel,
      })),
    [t.verifyCommands],
  );

  const handleSelectTab = (nextId: VerifyTabId) => {
    const nextIndex = t.verifyCommands.findIndex((item) => item.id === nextId);
    if (nextIndex >= 0 && nextIndex !== activeIndex) {
      setDirection(nextIndex > activeIndex ? 1 : -1);
    }
    setActiveTab(nextId);
  };

  return (
    <div className="pb-20 sm:pb-24 print:pb-6">
      {/* Header & Print Action */}
      <section className={`${CONTAINER} pt-10 pb-8 sm:pt-14 sm:pb-10 print:pt-4 print:pb-4`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12.5px] font-medium tracking-[0.02em] text-[var(--tone-ink-muted)]">
            {t.eyebrow}
          </p>
          <span className="tone-tabular rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1 font-mono text-[12px] text-[var(--tone-ink-secondary)]">
            {t.versionTag}
          </span>
        </div>

        <h1 className="mt-3 text-[clamp(1.9rem,3.6vw,2.75rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {t.title}
        </h1>

        <p className="mt-3.5 max-w-[70ch] text-[15.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
          {t.subtitle}
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3 print:hidden">
          <ToneButton
            variant="primary"
            size="md"
            className="h-10"
            onClick={() => {
              if (typeof window !== "undefined") {
                window.print();
              }
            }}
          >
            <Printer className="h-4 w-4" strokeWidth={1.6} />
            <span>{t.printCta}</span>
          </ToneButton>

          <ToneButton
            variant="secondary"
            size="md"
            className="h-10"
            render={
              <a
                href="/extensions"
                onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
              />
            }
          >
            <span>{t.inspectExtensionsCta}</span>
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </ToneButton>

          <a
            href={SECURITY_POLICY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <span>{t.disclosureCta}</span>
            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>
        </div>
      </section>

      {/* Executive Spec Strip */}
      <section className={`${CONTAINER} pb-10 sm:pb-12 print:pb-6`}>
        <div className="grid grid-cols-1 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          {t.metrics.map((metric) => (
            <div key={metric.label} className="px-0 py-4 sm:px-4 lg:first:pl-0 lg:last:pr-0">
              <div className="tone-tabular font-mono text-[17px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                {metric.value}
              </div>
              <div className="mt-1 text-[13.5px] font-medium text-[var(--tone-ink)]">
                {metric.label}
              </div>
              <p className="mt-0.5 text-[12.5px] leading-[1.55] text-[var(--tone-ink-muted)]">
                {metric.detail}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* Four-Layer Security Pillars */}
      <section className={`${CONTAINER} pb-12 sm:pb-14 print:pb-6`}>
        <h2 className="text-[20px] leading-[1.28] font-semibold text-[var(--tone-ink)]">
          {t.pillarsHeading}
        </h2>

        <div className="mt-5 grid gap-5 md:grid-cols-2">
          {t.pillars.map((pillar) => (
            <article
              key={pillar.id}
              className="tone-card flex flex-col gap-4 p-6 print:break-inside-avoid print:shadow-none"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                    {pillar.eyebrow}
                  </p>
                  <h3 className="mt-1 text-[17px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                    {pillar.title}
                  </h3>
                </div>
                <PillarIcon id={pillar.id} />
              </div>

              <p className="text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                {pillar.summary}
              </p>

              {/* Hairline key-value spec table (flat, zero nested cards) */}
              <dl className="divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                {pillar.specs.map((spec) => (
                  <div
                    key={spec.label}
                    className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
                  >
                    <dt className="shrink-0 text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
                      {spec.label}
                    </dt>
                    <dd className="tone-tabular font-mono text-[12px] text-[var(--tone-ink)] sm:text-right">
                      {spec.value}
                    </dd>
                  </div>
                ))}
              </dl>

              <ul className="space-y-2 text-[13.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                {pillar.points.map((point) => (
                  <li key={point} className="flex items-start gap-2.5">
                    <CheckCircle2
                      aria-hidden="true"
                      className="mt-1 h-3.5 w-3.5 shrink-0 text-[var(--tone-success)]"
                      strokeWidth={1.8}
                    />
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </section>

      {/* Independent Verification Commands */}
      <section className={`${CONTAINER} pb-12 sm:pb-14 print:break-inside-avoid print:pb-6`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12 print:pt-6">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-5 w-5 text-[var(--tone-ink)]" strokeWidth={1.6} />
            <h2 className="text-[20px] leading-[1.28] font-semibold text-[var(--tone-ink)]">
              {t.verifyHeading}
            </h2>
          </div>
          <p className="mt-2 max-w-[68ch] text-[14.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
            {t.verifySubtitle}
          </p>

          {/* Interactive segmented command switcher (screen) */}
          <div className="mt-5 print:hidden">
            <div className="flex flex-col gap-3">
              <ToneSegmentedControl
                variant="track"
                size="sm"
                fullWidth
                ariaLabel={t.verifyAriaLabel}
                asTabs={{ idPrefix: "security-verify-tab", panelId: "security-verify-panel" }}
                options={tabOptions}
                value={activeCommand.id}
                onChange={handleSelectTab}
              />
            </div>

            <div
              id="security-verify-panel"
              role="tabpanel"
              aria-labelledby={`security-verify-tab-${activeCommand.id}`}
              className="tone-card mt-4 overflow-hidden"
            >
              <ToneTransitionPanel activeKey={activeCommand.id} direction={direction}>
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] px-5 py-3.5">
                    <div className="min-w-0">
                      <h3 className="text-[14.5px] font-semibold text-[var(--tone-ink)]">
                        {activeCommand.title}
                      </h3>
                      <p className="mt-0.5 text-[12.5px] text-[var(--tone-ink-muted)]">
                        {activeCommand.caption}
                      </p>
                    </div>
                    <ToneCopyButton
                      value={activeCommand.command}
                      label={t.copyLabel}
                      copiedLabel={t.copiedLabel}
                      failedLabel={t.copyFailedLabel}
                      variant="secondary"
                      size="sm"
                      locale={locale}
                    />
                  </div>
                  <pre className="overflow-x-auto bg-[var(--tone-bg-subtle)] px-5 py-4 font-mono text-[13px] leading-[1.72] text-[var(--tone-ink)]">
                    <code>{activeCommand.command}</code>
                  </pre>
                </div>
              </ToneTransitionPanel>
            </div>
          </div>

          {/* Complete verification commands block for Print / PDF output */}
          <div className="mt-4 hidden space-y-4 print:block">
            {t.verifyCommands.map((cmd) => (
              <div
                key={cmd.id}
                className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] p-4"
              >
                <div className="text-[13.5px] font-semibold text-[var(--tone-ink)]">{cmd.title}</div>
                <pre className="mt-2 overflow-x-auto font-mono text-[12px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                  <code>{cmd.command}</code>
                </pre>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Responsible Disclosure */}
      <section className={`${CONTAINER} print:break-inside-avoid`}>
        <div className="tone-card flex flex-col gap-4 p-6 sm:p-7 print:shadow-none">
          <div className="flex items-start gap-3">
            <ShieldAlert
              aria-hidden="true"
              className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tone-ink)]"
              strokeWidth={1.6}
            />
            <div>
              <h2 className="text-[18px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                {t.disclosureHeading}
              </h2>
              <p className="mt-1.5 max-w-[70ch] text-[14.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                {t.disclosureBody}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-[var(--tone-border-subtle)] pt-4">
            <ToneButton
              variant="primary"
              size="sm"
              render={<a href={SECURITY_ADVISORY_URL} target="_blank" rel="noopener noreferrer" />}
            >
              <span>{t.disclosureLinks.advisory}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </ToneButton>

            <a
              href={SECURITY_POLICY_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.disclosureLinks.policy}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href={SECURITY_ATOM_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.disclosureLinks.atom}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href="/changelog"
              onClick={(e) => handleInternalLinkClick(e, "/changelog", onNavigate)}
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)] print:hidden"
            >
              <span>{t.disclosureLinks.changelog}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href="/docs"
              onClick={(e) => handleInternalLinkClick(e, "/docs", onNavigate)}
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)] print:hidden"
            >
              <span>{t.disclosureLinks.docs}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
