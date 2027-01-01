import { ArrowRight, ArrowUpRight, Download, ShieldCheck, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DeployTerminal } from "../components/DeployTerminal";
import {
  AndroidLogo,
  AppleLogo,
  LinuxLogo,
  WindowsLogo,
} from "../components/PlatformIcons";
import { COPY, LINKS, type Locale } from "../content";
import { BUILD_SOFTWARE_VERSION } from "../data/registry";
import {
  ToneButton,
  ToneCopyButton,
  ToneSegmentedControl,
  type ToneSegmentedOption,
  ToneTransitionPanel,
} from "../tone";

export interface DownloadPageProps {
  locale: Locale;
  onNavigate: (path: string) => void;
}

type PersonalMethod = "cli" | "compose";

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";
const DEFAULT_VERSION = BUILD_SOFTWARE_VERSION;
const MIN_VALID_VERSION = "0.8.0";
const DESKTOP_RELEASES_URL = "https://github.com/fdbase/fdbase/releases";
const DESKTOP_LATEST_URL = "https://github.com/fdbase/fdbase/releases/latest";
const MANIFEST_URL = "https://fdbase.com/releases/manifest.json";

interface ReleaseManifestShape {
  channels?: { stable?: { latest?: string } };
  desktop?: { stable?: { version?: string } };
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function handleInternalLinkClick(
  e: React.MouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate: (path: string) => void,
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

const PERSONAL_COMMANDS: Record<PersonalMethod, string> = {
  cli: `fdbase local up
# 启动后访问 http://localhost:8080，在向导中选择个人预制组合
fdbase local status`,
  compose: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
POSTGRES_PASSWORD="$(openssl rand -hex 32)" \\
  FDBASE_PUBLIC_URL="http://127.0.0.1:8080" \\
  docker compose -f deploy/personal/docker-compose.yml up -d`,
};

const PERSONAL_COMMANDS_EN: Record<PersonalMethod, string> = {
  cli: `fdbase local up
# Open http://localhost:8080 and pick a Personal preset in the setup wizard
fdbase local status`,
  compose: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
POSTGRES_PASSWORD="$(openssl rand -hex 32)" \\
  FDBASE_PUBLIC_URL="http://127.0.0.1:8080" \\
  docker compose -f deploy/personal/docker-compose.yml up -d`,
};

const PAGE_COPY = {
  zh: {
    title: "下载与快速启动",
    subtitle: "个人 1 分钟本机拉起，或通过四态编排部署到企业私有服务器与集群。",
    primaryCta: "下载电脑客户端",
    enterpriseJump: "企业四态部署",
    personal: {
      heading: "个人 1 分钟极速启动",
      summary: "单二进制 Rust 微核 + PostgreSQL 17 + 本地存储（免 RustFS，约 512MB 内存），内置 7 项精简核心插件、本地算力节点与记忆中枢，随时可零迁移原地升级团队版。",
      cliTitle: "命令行或 Compose 本机启动",
      cliTab: "fdbase local up",
      composeTab: "deploy/personal/docker-compose.yml",
      cliNote: "自动生成 0600 强随机密钥并仅监听 127.0.0.1，执行 fdbase local down 时完整保留全部数据卷。",
      desktopCardTitle: "NSH 原生桌面端（开箱三轨直连）",
      desktopCardDetail: "原生 Rust GPUI 桌面旗舰（进程内零 IPC 嵌入 edge-core 与便携 PG17），首屏直通三条开箱入口：",
      desktopEntries: [
        "本机即开即用：内置便携 PG17 零 Docker 拉起本地工作区，也支持接入 Docker / OrbStack",
        "局域网发现：自动配对自有 NAS、Mac mini 或私有 VPS 服务器",
        "个人云连接：随时切换已部署的个人云或团队实例",
      ],
      desktopCardCta: "获取桌面安装包",
    },
    desktop: {
      title: "电脑客户端",
      allReleases: "历史版本",
      platforms: [
        { id: "macos", name: "macOS", spec: "Apple Silicon", cta: "下载 macOS 版" },
        { id: "windows", name: "Windows", spec: "Windows 10 / 11", cta: "下载 Windows 版" },
        { id: "linux", name: "Linux", spec: "AppImage · .deb", cta: "下载 Linux 版" },
      ],
    },
    mobile: {
      title: "手机客户端",
      clients: [
        { id: "ios", name: "iOS", cta: "前往获取" },
        { id: "android", name: "Android", cta: "前往获取" },
      ],
    },
    enterprise: {
      heading: "企业四态部署",
      summary:
        "面向团队与企业的生产级私有部署：默认开启多角色权限、双人审批、S3 对象存储与独立 UID 10002 插件沙盒。",
      securityLink: "查看企业安全审计包",
      docsLink: "完整部署文档",
    },
  },
  en: {
    title: "Download & Quickstart",
    subtitle: "Start solo in one minute on your own machine, or deploy across four Enterprise server modes.",
    primaryCta: "Download Desktop",
    enterpriseJump: "Enterprise deployment",
    personal: {
      heading: "Personal 1-Minute Quickstart",
      summary:
        "Single Rust microkernel binary + PostgreSQL 17 + local storage (~512 MB RAM, 7 lean built-in Core Plugins). Upgrade to Enterprise in place anytime.",
      cliTitle: "Local CLI or Personal Compose",
      cliTab: "fdbase local up",
      composeTab: "deploy/personal/docker-compose.yml",
      cliNote:
        "Auto-generates 0600 random secrets bound to 127.0.0.1 by default; running fdbase local down preserves all data volumes.",
      desktopCardTitle: "NSH Native Desktop (Three-Track Onboarding)",
      desktopCardDetail:
        "Native Rust GPUI desktop client (in-process zero-IPC edge-core + portable PG17) with three onboarding paths on launch:",
      desktopEntries: [
        "Instant local workspace: starts with built-in portable PG17 (zero Docker required) or pairs with local Docker/OrbStack",
        "LAN discovery: auto-discovers your home NAS, Mac mini, or private VPS",
        "Direct server switch: switch seamlessly between Personal and Team servers",
      ],
      desktopCardCta: "Get Desktop Installer",
    },
    desktop: {
      title: "Desktop Clients",
      allReleases: "All releases",
      platforms: [
        { id: "macos", name: "macOS", spec: "Apple Silicon", cta: "Download for macOS" },
        { id: "windows", name: "Windows", spec: "Windows 10 / 11", cta: "Download for Windows" },
        { id: "linux", name: "Linux", spec: "AppImage · .deb", cta: "Download for Linux" },
      ],
    },
    mobile: {
      title: "Mobile Clients",
      clients: [
        { id: "ios", name: "iOS", cta: "Get App" },
        { id: "android", name: "Android", cta: "Get App" },
      ],
    },
    enterprise: {
      heading: "Enterprise 4-Mode Deployment",
      summary:
        "Production self-hosting with role-based permissions, dual-person HITL approvals, S3 storage, and isolated UID 10002 plugin sandboxes.",
      securityLink: "Security review packet",
      docsLink: "Deployment docs",
    },
  },
} as const;

function OsBrandIcon({ id }: { id: string }) {
  if (id === "macos" || id === "ios") {
    return <AppleLogo className="h-5 w-5 text-[var(--tone-ink)]" />;
  }
  if (id === "windows") {
    return <WindowsLogo className="h-4.5 w-4.5 text-[var(--tone-accent)]" />;
  }
  if (id === "android") {
    return <AndroidLogo className="h-5 w-5 text-[#3DDC84]" />;
  }
  return <LinuxLogo className="h-5 w-5 text-[var(--tone-ink)]" />;
}

export function DownloadPage({ locale, onNavigate }: DownloadPageProps) {
  const [liveVersion, setLiveVersion] = useState<string>(DEFAULT_VERSION);
  const [personalMethod, setPersonalMethod] = useState<PersonalMethod>("cli");
  const [personalDirection, setPersonalDirection] = useState<number>(1);
  const t = PAGE_COPY[locale];
  const deployCopy = COPY[locale].deploySection;
  const isZh = locale === "zh";

  const personalOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PersonalMethod>>>(
    () => [
      { value: "cli", label: t.personal.cliTab },
      { value: "compose", label: t.personal.composeTab },
    ],
    [t.personal.cliTab, t.personal.composeTab],
  );

  const handleSelectPersonal = useCallback((next: PersonalMethod) => {
    setPersonalDirection(next === "compose" ? 1 : -1);
    setPersonalMethod(next);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    fetch(MANIFEST_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ReleaseManifestShape | null) => {
        if (!active || !data) return;
        const candidates = [data.desktop?.stable?.version, data.channels?.stable?.latest];
        for (const candidate of candidates) {
          if (typeof candidate !== "string") continue;
          const clean = candidate.replace(/^v/, "");
          if (/^\d+\.\d+\.\d+/.test(clean) && compareSemver(clean, MIN_VALID_VERSION) >= 0) {
            setLiveVersion(clean);
            return;
          }
        }
      })
      .catch(() => {
        // Silent graceful fallback
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const versionBadge = `v${liveVersion}`;
  const personalCommand = (isZh ? PERSONAL_COMMANDS : PERSONAL_COMMANDS_EN)[personalMethod];

  return (
    <div className="pb-20 sm:pb-24">
      <section className={`${CONTAINER} pt-10 pb-12 sm:pt-14 sm:pb-14`}>
        <div className="max-w-[680px]">
          <h1 className="text-[clamp(1.9rem,3.6vw,2.75rem)] leading-[1.16] font-semibold text-[var(--tone-ink)]">
            {t.title}
          </h1>
          <p className="mt-3 text-[15.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
            {t.subtitle}
          </p>
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3">
          <ToneButton
            variant="primary"
            size="md"
            className="h-10"
            render={<a href={DESKTOP_LATEST_URL} target="_blank" rel="noopener noreferrer" />}
          >
            <Download className="h-4 w-4" strokeWidth={1.6} />
            <span className="tone-tabular">
              {t.primaryCta} ({versionBadge})
            </span>
          </ToneButton>

          <a
            href="#server-deploy"
            onClick={(e) => handleInternalLinkClick(e, "/download#server-deploy", onNavigate)}
            className="tone-focus tone-link-transition tone-touch-target inline-flex min-h-10 items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 text-[14.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
          >
            <span>{t.enterpriseJump}</span>
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
          </a>
        </div>
      </section>

      {/* Track 1: Personal 1-Minute Quickstart */}
      <section
        id="personal-quickstart"
        aria-labelledby="personal-quickstart-heading"
        className={`${CONTAINER} scroll-mt-16 pb-14 sm:pb-18`}
      >
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <div className="max-w-[680px]">
            <h2
              id="personal-quickstart-heading"
              className="text-[22px] leading-[1.25] font-semibold text-[var(--tone-ink)] sm:text-[24px]"
            >
              {t.personal.heading}
            </h2>
            <p className="mt-2 text-[14.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
              {t.personal.summary}
            </p>
          </div>

          <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-[1.25fr_1fr]">
            {/* CLI / Personal Compose Card */}
            <article className="tone-card flex min-w-0 flex-col justify-between overflow-hidden">
              <div className="p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--tone-ink)]">
                    <Terminal aria-hidden="true" className="h-4 w-4 text-[var(--tone-ink-muted)]" strokeWidth={1.7} />
                    <span>{t.personal.cliTitle}</span>
                  </span>

                  <ToneCopyButton
                    value={personalCommand}
                    label={deployCopy.copyLabel}
                    copiedLabel={deployCopy.copiedLabel}
                    failedLabel={deployCopy.copyFailedLabel}
                    variant="secondary"
                    size="sm"
                  />
                </div>

                <div className="mt-4">
                  <ToneSegmentedControl
                    variant="track"
                    size="sm"
                    ariaLabel={isZh ? "个人本机启动方式" : "Personal local launch method"}
                    asTabs={{ idPrefix: "personal-tab", panelId: "personal-panel" }}
                    options={personalOptions}
                    value={personalMethod}
                    onChange={handleSelectPersonal}
                  />
                </div>

                <div
                  id="personal-panel"
                  role="tabpanel"
                  aria-labelledby={`personal-tab-${personalMethod}`}
                  className="mt-4 overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
                >
                  <ToneTransitionPanel activeKey={personalMethod} direction={personalDirection}>
                    <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[13px] leading-[1.7] text-[var(--tone-ink)]">
                      <code>{personalCommand}</code>
                    </pre>
                  </ToneTransitionPanel>
                </div>
              </div>

              <div className="flex items-start gap-2 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-3.5 sm:px-6">
                <ShieldCheck
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                  strokeWidth={1.8}
                />
                <p className="text-[12.5px] leading-[1.55] text-[var(--tone-ink-secondary)]">
                  {t.personal.cliNote}
                </p>
              </div>
            </article>

            {/* Desktop Dual-Track Guide Card */}
            <article className="tone-card flex min-w-0 flex-col justify-between gap-5 p-5 sm:p-6">
              <div>
                <h3 className="text-[16px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                  {t.personal.desktopCardTitle}
                </h3>
                <p className="mt-2 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                  {t.personal.desktopCardDetail}
                </p>

                <ul className="mt-4 space-y-2.5 text-[13.5px] leading-[1.55] text-[var(--tone-ink)]">
                  {t.personal.desktopEntries.map((item) => (
                    <li key={item} className="flex items-start gap-2.5">
                      <span
                        aria-hidden="true"
                        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-ink-muted)]"
                      />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <ToneButton
                variant="secondary"
                size="sm"
                fullWidth
                render={<a href={DESKTOP_LATEST_URL} target="_blank" rel="noopener noreferrer" />}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                <span>
                  {t.personal.desktopCardCta} ({versionBadge})
                </span>
              </ToneButton>
            </article>
          </div>
        </div>
      </section>

      {/* Desktop Clients */}
      <section className={`${CONTAINER} pb-14 sm:pb-18`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="text-[22px] leading-[1.25] font-semibold text-[var(--tone-ink)]">
              {t.desktop.title}
            </h2>

            <a
              href={DESKTOP_RELEASES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="tone-focus tone-link-transition inline-flex shrink-0 items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.desktop.allReleases}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-3">
            {t.desktop.platforms.map((platform) => (
              <article
                key={platform.id}
                className="tone-card flex min-w-0 flex-col justify-between gap-6 p-5"
              >
                <div className="flex items-center gap-3">
                  <OsBrandIcon id={platform.id} />
                  <div>
                    <h3 className="text-[16px] font-semibold text-[var(--tone-ink)]">
                      {platform.name}
                    </h3>
                    <p className="text-[12.5px] text-[var(--tone-ink-muted)]">{platform.spec}</p>
                  </div>
                </div>

                <ToneButton
                  variant="secondary"
                  size="sm"
                  fullWidth
                  render={<a href={DESKTOP_LATEST_URL} target="_blank" rel="noopener noreferrer" />}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>{platform.cta}</span>
                </ToneButton>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* Mobile Clients */}
      <section className={`${CONTAINER} pb-14 sm:pb-18`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <h2 className="text-[22px] leading-[1.25] font-semibold text-[var(--tone-ink)]">
            {t.mobile.title}
          </h2>

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            {t.mobile.clients.map((client) => (
              <a
                key={client.id}
                href={client.id === "ios" ? LINKS.ios : LINKS.android}
                target="_blank"
                rel="noopener noreferrer"
                className="tone-card tone-pressable tone-press-card tone-focus flex items-center justify-between gap-4 p-5 hover:border-[var(--tone-border-strong)]"
              >
                <div className="flex items-center gap-3">
                  <OsBrandIcon id={client.id} />
                  <span className="text-[16px] font-semibold text-[var(--tone-ink)]">
                    {client.name}
                  </span>
                </div>

                <span className="inline-flex items-center gap-1 text-[13.5px] font-medium text-[var(--tone-ink-secondary)]">
                  <span>{client.cta}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </span>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* Track 2: Enterprise 4-Mode Deployment */}
      <section
        id="server-deploy"
        aria-labelledby="enterprise-deploy-heading"
        className={`${CONTAINER} scroll-mt-16`}
      >
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <div className="flex flex-wrap items-baseline justify-between gap-4">
            <div className="max-w-[660px]">
              <h2
                id="enterprise-deploy-heading"
                className="text-[22px] leading-[1.25] font-semibold text-[var(--tone-ink)] sm:text-[24px]"
              >
                {t.enterprise.heading}
              </h2>
              <p className="mt-2 text-[14.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                {t.enterprise.summary}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <a
                href="/security"
                onClick={(e) => handleInternalLinkClick(e, "/security", onNavigate)}
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
              >
                <span>{t.enterprise.securityLink}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
              </a>

              <a
                href="/docs"
                onClick={(e) => handleInternalLinkClick(e, "/docs", onNavigate)}
                className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{t.enterprise.docsLink}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
              </a>
            </div>
          </div>

          <DeployTerminal
            tabs={deployCopy.tabs}
            copyLabel={deployCopy.copyLabel}
            copiedLabel={deployCopy.copiedLabel}
            copyFailedLabel={deployCopy.copyFailedLabel}
          />
        </div>
      </section>
    </div>
  );
}
