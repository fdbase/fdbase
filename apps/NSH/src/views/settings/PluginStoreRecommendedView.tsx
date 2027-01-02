/**
 * PluginStoreRecommendedView — macOS App Store-inspired 4-shelf editorial showcase
 * for the default `Recommended` tab of the FDBase Plugin Marketplace.
 *
 * 4-Shelf Editorial Architecture:
 * 1. Dual Editorial Spotlight Hero Row (`PluginStoreHeroRow`).
 * 2. Featured Themes: 3-column `ThemePreviewCard` miniature desktop window gallery + `See All`.
 * 3. Core Capabilities & Extensions: Classic macOS App Store 2-column borderless compact grid.
 * 4. Language Postcards: Serene 5-column horizontal cultural postcard strip for official locales.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested
 * `<Button>` elements) and the Strict Two-Tier UI Weight Charter.
 */
import { colorScheme, Image, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import type { StoreThemeSlug } from "../../lib/store";
import { G2, MOTION, PluginIcon, ToneIcon } from "../../ui";
import { AGENT_MOTION } from "../agent/motionPresets";
import { resolvePluginCover } from "./pluginCovers";
import type { PluginStoreTab } from "./PluginStoreHeader";
import { PluginStoreHeroRow } from "./PluginStoreHeroRow";
import { ThemePreviewCard } from "./ThemePreviewCard";

const RECOMMENDED_THEME_SLUGS: readonly StoreThemeSlug[] = [
  "tone-obsidian-dark",
  "tone-slate-pro",
];
const FEATURED_THEME_ORDER: readonly StoreThemeSlug[] = [
  "tone-paper-light",
  "tone-obsidian-dark",
  "tone-slate-pro",
];
const CAPABILITY_CORE_ORDER: readonly string[] = [
  "core.bots",
  "core.workflows",
  "core.harness",
  "core.agent.harness",
  "core.tables",
  "core.calendar",
  "core.meetings",
];
const OFFICIAL_LOCALE_ORDER: readonly string[] = ["zh-cn", "en", "zh-tw", "ja", "ko"];
const RECOMMENDED_EXTENSION_CAP = 4;

/**
 * Curates the top-level Recommended feed for backward-compatible callers:
 * top-level Core suites + up to 4 extensions + featured dark/slate themes.
 */
export function selectRecommendedPlugins(
  topLevel: readonly StorePluginItem[],
): StorePluginItem[] {
  const cores = topLevel.filter((item) => item.kind === "core");
  const extensions = topLevel
    .filter((item) => item.kind === "plugin")
    .slice(0, RECOMMENDED_EXTENSION_CAP);
  const themes: StorePluginItem[] = [];
  for (const slug of RECOMMENDED_THEME_SLUGS) {
    const match = topLevel.find(
      (item) => item.kind === "theme" && (item.slug === slug || item.id === `fdbase.theme.${slug}`),
    );
    if (match) themes.push(match);
  }
  return [...cores, ...extensions, ...themes];
}

export interface RecommendedShelves {
  heroChat: StorePluginItem | null;
  heroWorkspace: StorePluginItem | null;
  themes: StorePluginItem[];
  capabilities: StorePluginItem[];
  locales: StorePluginItem[];
}

function findPluginByKey(
  items: readonly StorePluginItem[],
  key: string,
): StorePluginItem | undefined {
  const norm = key.toLowerCase();
  return items.find(
    (item) => item.id.toLowerCase() === norm || item.slug.toLowerCase() === norm,
  );
}

/** Curates the 4 editorial shelves cleanly from the unified Store catalog. */
export function selectRecommendedShelves(
  allItems: readonly StorePluginItem[],
): RecommendedShelves {
  const heroChat = findPluginByKey(allItems, "core.chat") ?? null;
  const heroWorkspace = findPluginByKey(allItems, "core.workspace") ?? null;

  // Shelf 2: 3 Official Themes in canonical showcase order
  const themes: StorePluginItem[] = [];
  for (const slug of FEATURED_THEME_ORDER) {
    const match = allItems.find(
      (item) => item.kind === "theme" && (item.slug === slug || item.id === `fdbase.theme.${slug}`),
    );
    if (match) themes.push(match);
  }
  if (themes.length < 3) {
    for (const item of allItems) {
      if (item.kind === "theme" && !themes.some((tItem) => tItem.id === item.id)) {
        themes.push(item);
        if (themes.length >= 3) break;
      }
    }
  }

  // Shelf 3: Child Core Modules + up to 4 third-party extensions
  const capabilities: StorePluginItem[] = [];
  const seenCap = new Set<string>();
  for (const key of CAPABILITY_CORE_ORDER) {
    const match = findPluginByKey(allItems, key);
    if (match && !seenCap.has(match.id)) {
      capabilities.push(match);
      seenCap.add(match.id);
    }
  }
  for (const item of allItems) {
    if (item.kind === "core" && item.parentId && !seenCap.has(item.id)) {
      capabilities.push(item);
      seenCap.add(item.id);
    }
  }
  const extensions = allItems
    .filter((item) => item.kind === "plugin")
    .slice(0, RECOMMENDED_EXTENSION_CAP);
  for (const ext of extensions) {
    if (!seenCap.has(ext.id)) {
      capabilities.push(ext);
      seenCap.add(ext.id);
    }
  }

  // Shelf 4: 5 Official Cultural Postcard Language Packs
  const locales: StorePluginItem[] = [];
  for (const key of OFFICIAL_LOCALE_ORDER) {
    const match = allItems.find(
      (item) =>
        item.kind === "locale" &&
        (item.localePack?.locale.toLowerCase() === key ||
          item.slug.toLowerCase() === `locale-${key}` ||
          item.id.toLowerCase() === `fdbase.locale.${key}`),
    );
    if (match) locales.push(match);
  }

  return { heroChat, heroWorkspace, themes, capabilities, locales };
}

function pairCapabilityRows(
  items: readonly StorePluginItem[],
): Array<{ key: string; left: StorePluginItem; right: StorePluginItem | null }> {
  const rows: Array<{ key: string; left: StorePluginItem; right: StorePluginItem | null }> = [];
  for (let i = 0; i < items.length; i += 2) {
    const left = items[i];
    const right = items[i + 1] ?? null;
    rows.push({ key: `${left.id}:${right?.id ?? "empty"}`, left, right });
  }
  return rows;
}

export interface PluginStoreRecommendedViewProps {
  allItems: StorePluginItem[];
  isBusy: (id: string) => boolean;
  onSelect: (item: StorePluginItem) => void;
  onSelectTab: (tab: PluginStoreTab) => void;
  onInstall: (item: StorePluginItem) => void;
  onApplyTheme: (item: StorePluginItem) => void;
  onOpenRoute: (item: StorePluginItem) => void;
}

function ShelfHeader(props: {
  title: string;
  seeAllLabel: string;
  seeAllTestID: string;
  onSeeAll: () => void;
}): JSX.Element {
  return (
    <View class="flex-row items-center justify-between gap-2">
      <Text class="text-base font-medium text-foreground">{props.title}</Text>
      <Button
        testID={props.seeAllTestID}
        accessibilityLabel={`${props.seeAllLabel} ${props.title}`}
        style={MOTION.press}
        onPress={() => props.onSeeAll()}
        class="flex-row items-center gap-0.5 px-1.5 py-0.5 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.98]"
      >
        <Text class="text-sm text-ink-secondary">{props.seeAllLabel}</Text>
        <ToneIcon name="chevron-right" size={13} class="tint-ink-secondary" />
      </Button>
    </View>
  );
}

function CapabilityCompactCell(props: {
  item: StorePluginItem;
  busy: boolean;
  isZh: boolean;
  onSelect: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onOpenRoute: (item: StorePluginItem) => void;
}): JSX.Element {
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);

  return (
    <View
      testID={`plugin-card-${props.item.slug}`}
      style={AGENT_MOTION.hover}
      class={`flex-1 min-w-0 flex-row items-center gap-3 rounded-[12px] px-3 py-2.5 bg-transparent hover:bg-tint-field ${
        isInheritedOff() ? "opacity-55" : ""
      }`}
    >
      <Button
        testID={`plugin-card-open-${props.item.slug}`}
        accessibilityLabel={props.item.title}
        onPress={() => props.onSelect(props.item)}
        class="flex-1 min-w-0 flex-row items-center gap-3 bg-transparent"
      >
        <PluginIcon
          id={props.item.id}
          slug={props.item.slug}
          moduleId={props.item.moduleId}
          iconKey={props.item.iconKey}
          category={props.item.kind}
          size="md"
        />
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-base text-foreground truncate">{props.item.title}</Text>
          <Text class="text-sm text-ink-tertiary truncate">
            {props.item.tagline || props.item.runtimeLabel}
          </Text>
        </View>
      </Button>

      <View class="shrink-0">
        <If
          when={props.item.installed}
          else={
            <Button
              testID={`plugin-install-${props.item.slug}`}
              disabled={props.busy || isInheritedOff()}
              accessibilityLabel={`${t("settings.plugins.locale.install")} ${props.item.title}`}
              style={MOTION.press}
              onPress={() => props.onInstall(props.item)}
              class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
            >
              <Text class="text-xs text-foreground">
                {t("settings.plugins.locale.install")}
              </Text>
            </Button>
          }
        >
          <If
            when={Boolean(props.item.openRoute)}
            else={
              <Button
                testID={`plugin-installed-${props.item.slug}`}
                accessibilityLabel={props.item.title}
                style={MOTION.press}
                onPress={() => props.onSelect(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
              >
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.tab.installed")}
                </Text>
              </Button>
            }
          >
            <Button
              testID={`plugin-open-${props.item.slug}`}
              accessibilityLabel={`${props.isZh ? "打开" : "Open"} ${props.item.title}`}
              style={MOTION.press}
              onPress={() => props.onOpenRoute(props.item)}
              class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
            >
              <Text class="text-xs text-foreground">
                {props.isZh ? "打开" : "Open"}
              </Text>
            </Button>
          </If>
        </If>
      </View>
    </View>
  );
}

export function PluginStoreRecommendedView(
  props: PluginStoreRecommendedViewProps,
): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const isDark = () => colorScheme() === "dark";
  const shelves = () => selectRecommendedShelves(props.allItems);
  const capabilityRows = () => pairCapabilityRows(shelves().capabilities);
  const seeAllLabel = () => (isZh() ? "查看全部" : "See All");

  return (
    <View testID="plugins-recommended-showcase" class="gap-7 pb-4">
      {/* Shelf 1 — Dual Editorial Spotlight Hero Row */}
      <If when={shelves().heroChat !== null || shelves().heroWorkspace !== null}>
        <PluginStoreHeroRow
          heroChat={shelves().heroChat}
          heroWorkspace={shelves().heroWorkspace}
          isBusy={props.isBusy}
          onSelect={props.onSelect}
          onInstall={props.onInstall}
          onOpenRoute={props.onOpenRoute}
        />
      </If>

      {/* Shelf 2 — Featured Appearance Themes (3-Column Miniature Desktop Window Gallery) */}
      <If when={shelves().themes.length > 0}>
        <View testID="recommended-shelf-themes" class="gap-3">
          <ShelfHeader
            title={isZh() ? "精选外观主题" : "Featured Themes"}
            seeAllLabel={seeAllLabel()}
            seeAllTestID="recommended-see-all-themes"
            onSeeAll={() => props.onSelectTab("theme")}
          />
          <View class="flex-row gap-3.5 items-stretch">
            <Each of={shelves().themes} key={(item) => item.id}>
              {(theme) => (
                <ThemePreviewCard
                  item={theme()}
                  busy={props.isBusy(theme().id)}
                  onSelect={props.onSelect}
                  onInstall={props.onInstall}
                  onApplyTheme={props.onApplyTheme}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Shelf 3 — Core Capabilities & Extensions (2-Column Borderless Compact Grid) */}
      <If when={shelves().capabilities.length > 0}>
        <View testID="recommended-shelf-capabilities" class="gap-3">
          <ShelfHeader
            title={isZh() ? "核心能力与扩展" : "Core Capabilities & Extensions"}
            seeAllLabel={seeAllLabel()}
            seeAllTestID="recommended-see-all-core"
            onSeeAll={() => props.onSelectTab("core")}
          />
          <View class="gap-1">
            <Each of={capabilityRows()} key={(row) => row.key}>
              {(row) => (
                <View class="flex-row gap-3 items-stretch">
                  <CapabilityCompactCell
                    item={row().left}
                    busy={props.isBusy(row().left.id)}
                    isZh={isZh()}
                    onSelect={props.onSelect}
                    onInstall={props.onInstall}
                    onOpenRoute={props.onOpenRoute}
                  />
                  <If
                    when={row().right !== null}
                    else={<View class="flex-1 min-w-0" />}
                  >
                    <CapabilityCompactCell
                      item={row().right!}
                      busy={props.isBusy(row().right!.id)}
                      isZh={isZh()}
                      onSelect={props.onSelect}
                      onInstall={props.onInstall}
                      onOpenRoute={props.onOpenRoute}
                    />
                  </If>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Shelf 4 — Global Language Postcards (5-Column Humanistic Cultural Postcard Gallery) */}
      <If when={shelves().locales.length > 0}>
        <View testID="recommended-shelf-locales" class="gap-3">
          <ShelfHeader
            title={isZh() ? "全球语言明信片" : "Language Postcards"}
            seeAllLabel={seeAllLabel()}
            seeAllTestID="recommended-see-all-locales"
            onSeeAll={() => props.onSelectTab("locale")}
          />
          <View class="flex-row gap-3 items-stretch">
            <Each of={shelves().locales} key={(item) => item.id}>
              {(localeItem) => {
                const cover = () => resolvePluginCover(localeItem());
                const subline = () => {
                  const pack = localeItem().localePack;
                  if (pack?.isActive) return isZh() ? "使用中" : "Active";
                  if (localeItem().installed) return t("settings.plugins.tab.installed");
                  return pack?.bcp47 ?? localeItem().slug;
                };
                return (
                  <Button
                    testID={`recommended-locale-${localeItem().slug}`}
                    accessibilityLabel={localeItem().title}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => props.onSelect(localeItem())}
                    class="flex-1 min-w-0 rounded-[12px] border border-border bg-surface hover:bg-tint-field hover:border-outline overflow-hidden items-stretch active:scale-[0.985]"
                  >
                    <View class="relative w-full h-[78px] border-b border-border overflow-hidden bg-tint-field">
                      <If when={cover() !== null}>
                        <Image
                          src={cover()!.image}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            height: "100%",
                            objectFit: "cover",
                          }}
                        />
                        <If when={isDark()}>
                          <View
                            style={{
                              position: "absolute",
                              top: 0,
                              left: 0,
                              right: 0,
                              bottom: 0,
                              backgroundColor: "rgba(7, 7, 8, 0.2)",
                              pointerEvents: "none",
                            }}
                          />
                        </If>
                      </If>
                    </View>

                    <View class="w-full px-2.5 py-2 gap-0.5 items-start">
                      <Text class="text-sm text-foreground truncate w-full">
                        {localeItem().localePack?.nativeName ?? localeItem().title}
                      </Text>
                      <Text class="text-xs text-ink-tertiary truncate w-full">
                        {subline()}
                      </Text>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}
