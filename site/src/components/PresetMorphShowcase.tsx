import { ArrowRight, ShieldCheck, Terminal } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { Locale } from "../content";
import { getExtensionTitle } from "../data/extensionCopy";
import {
  getBuiltinModuleLabel,
  getPresetChassisSpec,
  getPresetCommandHint,
  getPresetGovernanceSpec,
  getPresetModeLabel,
  getPresetPositioning,
  getPresetShortLabel,
} from "../data/presetMeta";
import {
  getPresetStartCommand,
  type RegistryEntry,
  type RegistryPreset,
} from "../data/registry";
import {
  ToneCopyButton,
  ToneSegmentedControl,
  type ToneSegmentedOption,
  ToneTransitionPanel,
} from "../tone";

export interface PresetMorphShowcaseProps {
  locale: Locale;
  presets: RegistryPreset[];
  entries: RegistryEntry[];
  onNavigate: (path: string) => void;
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";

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

export function PresetMorphShowcase({
  locale,
  presets,
  entries,
  onNavigate,
}: PresetMorphShowcaseProps) {
  const isZh = locale === "zh";
  const [activeId, setActiveId] = useState<string>(presets[0]?.id ?? "personal-ai-starter");
  const [direction, setDirection] = useState<number>(1);

  const entryBySlug = useMemo(
    () => new Map(entries.map((item) => [item.slug, item])),
    [entries],
  );

  const activeIndex = Math.max(
    0,
    presets.findIndex((item) => item.id === activeId),
  );
  const current = presets[activeIndex] ?? presets[0];

  const options = useMemo<ReadonlyArray<ToneSegmentedOption<string>>>(
    () =>
      presets.map((preset) => ({
        value: preset.id,
        label: getPresetShortLabel(preset, locale),
      })),
    [locale, presets],
  );

  const handleSelect = useCallback(
    (nextId: string) => {
      const nextIndex = presets.findIndex((item) => item.id === nextId);
      if (nextIndex >= 0 && nextIndex !== activeIndex) {
        setDirection(nextIndex > activeIndex ? 1 : -1);
      }
      setActiveId(nextId);
    },
    [activeIndex, presets],
  );

  if (!current) {
    return null;
  }

  const command = getPresetStartCommand(current);
  const themeEntry = entryBySlug.get(current.theme);
  const externalSlugs = [...current.plugins, ...current.templates];

  return (
    <section
      id="preset-showcase"
      aria-labelledby="preset-morph-heading"
      className={`${CONTAINER} scroll-mt-16 pb-16 sm:pb-24`}
    >
      <div className="border-t border-[var(--tone-border-subtle)] pt-14 sm:pt-20">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="max-w-[640px]">
            <h2
              id="preset-morph-heading"
              className="text-[24px] leading-[1.24] font-semibold text-[var(--tone-ink)] sm:text-[28px]"
            >
              {isZh ? "同一底座，四种开箱形态" : "One chassis, four ready-to-run presets"}
            </h2>
            <p className="mt-2 text-[14.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
              {isZh
                ? "按需选择个人起步或团队协作组合包，装后每个模块仍可独立开关与卸载，绝不删除既有数据。"
                : "Start with a Personal or Enterprise preset. Every module stays independently toggleable or removable without dropping your data."}
            </p>
          </div>

          <a
            href="/extensions"
            onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
            className="tone-focus tone-link-transition tone-touch-target inline-flex shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] py-1 text-[14px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
          >
            <span>{isZh ? "全部预制与扩展" : "All presets & extensions"}</span>
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </a>
        </div>

        <div className="mt-7">
          <ToneSegmentedControl
            variant="track"
            size="md"
            ariaLabel={isZh ? "选择预制组合形态" : "Select workspace preset"}
            asTabs={{ idPrefix: "preset-morph-tab", panelId: "preset-morph-panel" }}
            options={options}
            value={current.id}
            onChange={handleSelect}
          />
        </div>

        <div
          id="preset-morph-panel"
          role="tabpanel"
          aria-labelledby={`preset-morph-tab-${current.id}`}
          className="tone-card mt-4 overflow-hidden"
        >
          <ToneTransitionPanel activeKey={current.id} direction={direction}>
            <div className="grid lg:grid-cols-[1.2fr_1fr]">
              {/* Left: Positioning & Pluggable Modules */}
              <div className="flex flex-col justify-between gap-6 p-5 sm:p-7">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--tone-ink)]">
                      {getPresetModeLabel(current.mode, locale)}
                    </span>
                    <code className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                      {current.id} · v{current.version}
                    </code>
                  </div>

                  <h3 className="mt-3 text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                    {isZh ? current.name["zh-CN"] : current.name.en}
                  </h3>
                  <p className="mt-2 text-[14.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                    {getPresetPositioning(current, locale)}
                  </p>

                  {/* Enabled built-in modules */}
                  <div className="mt-6">
                    <p className="text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
                      {isZh
                        ? `启用内置模块（${current.builtin_modules.enable.length}）`
                        : `Built-in modules (${current.builtin_modules.enable.length})`}
                    </p>
                    <ul className="mt-2.5 flex flex-wrap gap-2">
                      {current.builtin_modules.enable.map((mod) => (
                        <li
                          key={mod}
                          className="inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1 text-[13px] font-medium text-[var(--tone-ink)]"
                        >
                          {getBuiltinModuleLabel(mod, locale)}
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* External plugins & templates */}
                  {externalSlugs.length > 0 ? (
                    <div className="mt-5">
                      <p className="text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
                        {isZh
                          ? `联动预装扩展与模板（${externalSlugs.length}）`
                          : `Bundled plugins & templates (${externalSlugs.length})`}
                      </p>
                      <ul className="mt-2.5 flex flex-wrap gap-2">
                        {externalSlugs.map((slug) => {
                          const matched = entryBySlug.get(slug);
                          const label = matched ? getExtensionTitle(matched, locale) : slug;
                          return (
                            <li key={slug}>
                              <a
                                href={`/extensions/${slug}`}
                                onClick={(e) =>
                                  handleInternalLinkClick(e, `/extensions/${slug}`, onNavigate)
                                }
                                className="tone-focus tone-color-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1 text-[13px] font-medium text-[var(--tone-ink)] hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-subtle)]"
                              >
                                <span>{label}</span>
                                <ArrowRight
                                  className="h-3 w-3 text-[var(--tone-ink-faint)]"
                                  strokeWidth={1.7}
                                />
                              </a>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : (
                    <p className="mt-5 text-[13px] text-[var(--tone-ink-muted)]">
                      {isZh
                        ? "零额外外置依赖，开箱即最轻运行态；需要时随时在商店按需加装。"
                        : "Zero extra external dependencies out of the box; snap on plugins anytime from the Store."}
                    </p>
                  )}
                </div>

                {/* Data sovereignty guarantee */}
                <div className="flex items-start gap-2.5 border-t border-[var(--tone-border-subtle)] pt-4">
                  <ShieldCheck
                    aria-hidden="true"
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                    strokeWidth={1.8}
                  />
                  <p className="text-[13px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                    {isZh
                      ? "数据主权保证：全部模块可独立停用、替换或卸载，绝不删除底层数据表；个人版随时零迁移原地升级团队版。"
                      : "Data sovereignty guarantee: every module can be disabled, swapped, or uninstalled without dropping tables. Upgrade Personal to Enterprise in place anytime."}
                  </p>
                </div>
              </div>

              {/* Right: Industrial Quickstart Command & Chassis Specs */}
              <div className="flex flex-col justify-between gap-6 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-5 sm:p-7 lg:border-t-0 lg:border-l">
                <div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
                      <Terminal aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.7} />
                      <span>{isZh ? "1 条即用命令" : "One-line start"}</span>
                    </span>

                    <ToneCopyButton
                      value={command}
                      label={isZh ? "复制" : "Copy"}
                      copiedLabel={isZh ? "已复制" : "Copied"}
                      failedLabel={isZh ? "失败" : "Failed"}
                      variant="secondary"
                      size="sm"
                    />
                  </div>

                  <pre className="mt-3 overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3.5 font-mono text-[13.5px] leading-[1.6] text-[var(--tone-ink)]">
                    <code>{command}</code>
                  </pre>

                  <p className="mt-2.5 text-[12.5px] leading-[1.55] text-[var(--tone-ink-muted)]">
                    {getPresetCommandHint(current, locale)}
                  </p>

                  <dl className="mt-6 divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)] text-[13px]">
                    <div className="py-3">
                      <dt className="text-[12px] font-medium text-[var(--tone-ink-muted)]">
                        {isZh ? "运行底盘" : "Runtime chassis"}
                      </dt>
                      <dd className="tone-tabular mt-1 text-[var(--tone-ink)]">
                        {getPresetChassisSpec(current.mode, locale)}
                      </dd>
                    </div>

                    <div className="py-3">
                      <dt className="text-[12px] font-medium text-[var(--tone-ink-muted)]">
                        {isZh ? "权限与审批" : "Governance"}
                      </dt>
                      <dd className="mt-1 text-[var(--tone-ink)]">
                        {getPresetGovernanceSpec(current.mode, locale)}
                      </dd>
                    </div>

                    <div className="py-3">
                      <dt className="text-[12px] font-medium text-[var(--tone-ink-muted)]">
                        {isZh ? "默认主题" : "Default theme"}
                      </dt>
                      <dd className="mt-1">
                        {themeEntry ? (
                          <a
                            href={`/extensions/${themeEntry.slug}`}
                            onClick={(e) =>
                              handleInternalLinkClick(
                                e,
                                `/extensions/${themeEntry.slug}`,
                                onNavigate,
                              )
                            }
                            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink)] underline underline-offset-4 hover:text-[var(--tone-ink-secondary)]"
                          >
                            <span>{getExtensionTitle(themeEntry, locale)}</span>
                            <ArrowRight className="h-3 w-3" strokeWidth={1.7} />
                          </a>
                        ) : (
                          <span className="font-mono text-[var(--tone-ink)]">{current.theme}</span>
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--tone-border-subtle)] pt-4">
                  <a
                    href={current.mode === "opc" ? "/download#personal-quickstart" : "/download#server-deploy"}
                    onClick={(e) =>
                      handleInternalLinkClick(
                        e,
                        current.mode === "opc"
                          ? "/download#personal-quickstart"
                          : "/download#server-deploy",
                        onNavigate,
                      )
                    }
                    className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
                  >
                    <span>
                      {current.mode === "opc"
                        ? isZh
                          ? "查看个人 1 分钟启动指南"
                          : "Personal 1-min quickstart"
                        : isZh
                          ? "查看企业四态部署指南"
                          : "Enterprise 4-mode deployment"}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                  </a>
                </div>
              </div>
            </div>
          </ToneTransitionPanel>
        </div>
      </div>
    </section>
  );
}
