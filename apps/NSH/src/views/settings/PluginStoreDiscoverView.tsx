/**
 * PluginStoreDiscoverView — macOS App Store editorial "Discover" home for FDBase Plugin Marketplace.
 *
 * Structure:
 * 1. Dual Editorial Hero Cards backed by light/dark Nano Banana 3D still-life illustrations:
 *    - Left Hero: Curated Starter Bundles (one-click space assembly)
 *    - Right Hero: Open Ecosystem (MCP Servers, AI Skills & Local CLI Engines)
 * 2. Curated Shelves with `See All ›` links directly into dedicated channels:
 *    - Solution Templates (with typed table count preview)
 *    - Appearance Themes (miniature window swatch preview cards)
 *    - Core Space Capabilities (2-column compact rows)
 *    - Connected Extensions & Local Engines (when present)
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { colorScheme, Image, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import heroBundlesDark from "../../../assets/illustrations/store-hero-bundles-dark.png";
import heroBundlesLight from "../../../assets/illustrations/store-hero-bundles-light.png";
import heroEcosystemDark from "../../../assets/illustrations/store-hero-ecosystem-dark.png";
import heroEcosystemLight from "../../../assets/illustrations/store-hero-ecosystem-light.png";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import {
  AI_STARTER_BUNDLES,
  type AiStarterBundle,
  pickPresetText,
} from "../../lib/pluginPresets";
import { G2, MOTION, ToneButton, ToneIcon } from "../../ui";
import { PluginStoreCard } from "./PluginStoreCard";
import type { PluginStoreTab } from "./PluginStoreHeader";
import { ThemePreviewCard } from "./ThemePreviewCard";

export interface PluginStoreDiscoverViewProps {
  items: StorePluginItem[];
  applyingBundleId: string | null;
  isBusy: (id: string) => boolean;
  onSelectTab: (tab: PluginStoreTab) => void;
  onSelectPlugin: (item: StorePluginItem) => void;
  onTogglePlugin: (item: StorePluginItem, enabled: boolean) => void;
  onOpenRoute: (item: StorePluginItem) => void;
  onDeployTemplate: (item: StorePluginItem) => void;
  onApplyTheme: (item: StorePluginItem) => void;
  onApplyBundle: (bundle: AiStarterBundle) => void;
  onAddMcp: () => void;
}

interface CardPairRow {
  key: string;
  left: StorePluginItem;
  right: StorePluginItem | null;
}

function pairItems(list: StorePluginItem[]): CardPairRow[] {
  const rows: CardPairRow[] = [];
  for (let i = 0; i < list.length; i += 2) {
    const left = list[i];
    const right = list[i + 1] ?? null;
    rows.push({
      key: right ? `${left.id}::${right.id}` : `${left.id}::single`,
      left,
      right,
    });
  }
  return rows;
}

function isBundleReady(bundle: AiStarterBundle, items: StorePluginItem[]): boolean {
  let ready = 0;
  for (const coreId of bundle.corePlugins) {
    if (items.some((item) => item.id === coreId && item.enabled === true)) {
      ready += 1;
    }
  }
  for (const tplSlug of bundle.templateSlugs) {
    const templateId = `fdbase.template.${tplSlug}`;
    if (
      items.some(
        (item) =>
          (item.slug === tplSlug || item.id === templateId) &&
          (item.status === "installed" || item.enabled === true),
      )
    ) {
      ready += 1;
    }
  }
  const total = bundle.corePlugins.length + bundle.templateSlugs.length;
  return total > 0 && ready >= total;
}

function ShelfHeader(props: {
  title: string;
  seeAllTestId: string;
  onSeeAll: () => void;
}): JSX.Element {
  return (
    <View class="flex-row items-center justify-between gap-2 pb-2 border-b border-border mb-2">
      <Text class="text-lg font-semibold text-foreground">{props.title}</Text>
      <Button
        testID={props.seeAllTestId}
        style={MOTION.hover}
        onPress={() => props.onSeeAll()}
        class="flex-row items-center gap-0.5 px-2 py-1 rounded-sm bg-transparent hover:bg-tint-field"
      >
        <Text class="text-sm font-medium text-ink-secondary">
          {t("settings.plugins.discover.seeAll")}
        </Text>
        <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary" />
      </Button>
    </View>
  );
}

export function PluginStoreDiscoverView(props: PluginStoreDiscoverViewProps): JSX.Element {
  const isDark = () => colorScheme() === "dark";

  const templateItems = () => props.items.filter((i) => i.kind === "template").slice(0, 4);
  const themeItems = () => props.items.filter((i) => i.kind === "theme").slice(0, 3);
  const coreItems = () => props.items.filter((i) => i.kind === "core").slice(0, 6);
  const ecosystemItems = () =>
    props.items
      .filter((i) => i.kind === "mcp" || i.kind === "skill" || i.kind === "plugin" || i.kind === "harness")
      .slice(0, 4);

  const mcpCount = () => props.items.filter((i) => i.kind === "mcp").length;
  const skillCount = () => props.items.filter((i) => i.kind === "skill").length;
  const harnessCount = () => props.items.filter((i) => i.kind === "harness").length;

  const renderShelfRows = (list: () => StorePluginItem[]) => (
    <View class="gap-1">
      <Each of={pairItems(list())} key={(row) => row.key}>
        {(row) => (
          <View class="flex-row gap-3 items-center">
            <PluginStoreCard
              item={row().left}
              mode="discover"
              busy={props.isBusy(row().left.id)}
              onSelect={props.onSelectPlugin}
              onToggle={props.onTogglePlugin}
              onOpenRoute={props.onOpenRoute}
              onDeployTemplate={props.onDeployTemplate}
              onApplyTheme={props.onApplyTheme}
            />
            <If when={row().right !== null} else={<View class="flex-1 min-w-0" />}>
              <PluginStoreCard
                item={row().right!}
                mode="discover"
                busy={props.isBusy(row().right!.id)}
                onSelect={props.onSelectPlugin}
                onToggle={props.onTogglePlugin}
                onOpenRoute={props.onOpenRoute}
                onDeployTemplate={props.onDeployTemplate}
                onApplyTheme={props.onApplyTheme}
              />
            </If>
          </View>
        )}
      </Each>
    </View>
  );

  return (
    <View testID="plugins-discover-view" class="gap-7">
      {/* 1. Dual Editorial Hero Cards (Nano Banana Light / Dark) */}
      <View testID="plugins-discover-hero" class="flex-row gap-4 items-stretch">
        {/* Left Editorial Hero: Starter Bundles */}
        <View
          testID="plugins-starter-bundles"
          style={G2}
          class="flex-1 min-w-0 min-h-[212px] rounded-[16px] border border-border overflow-hidden relative bg-surface"
        >
          <Image
            src={isDark() ? heroBundlesDark : heroBundlesLight}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />

          <View class="relative z-10 w-[56%] flex-1 p-5 justify-between gap-4">
            <View class="gap-1">
              <Text class="text-xs font-medium text-ink-tertiary">
                {t("settings.plugins.discover.heroBundlesEyebrow")}
              </Text>
              <Text class="text-xl font-semibold text-foreground leading-tight">
                {t("settings.plugins.discover.heroBundlesTitle")}
              </Text>
              <Text class="text-sm text-ink-secondary leading-snug pt-0.5">
                {t("settings.plugins.discover.heroBundlesSubtitle")}
              </Text>
            </View>

            <View class="flex-row items-center gap-1.5 flex-wrap">
              <Each of={AI_STARTER_BUNDLES} key={(b) => b.id}>
                {(b) => {
                  const ready = () => isBundleReady(b(), props.items);
                  const applying = () => props.applyingBundleId === b().id;
                  return (
                    <Button
                      testID={`starter-bundle-apply-${b().id}`}
                      disabled={ready() || Boolean(props.applyingBundleId)}
                      style={MOTION.press}
                      onPress={() => props.onApplyBundle(b())}
                      class={`min-h-7 px-2.5 py-1 rounded-full border flex-row items-center gap-1.5 active:scale-[0.97] ${
                        ready()
                          ? "border-border bg-surface/85"
                          : "border-border bg-background/85 hover:bg-tint-strong"
                      }`}
                    >
                      <If when={ready()}>
                        <ToneIcon name="check" size={11} class="tint-foreground" />
                      </If>
                      <Text class="text-xs font-medium text-foreground">
                        {applying()
                          ? t("settings.plugins.bundles.applying")
                          : pickPresetText(b().title, resolvedLocale())}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </View>

        {/* Right Editorial Hero: Open Ecosystem (MCP, Skills & Local Engines) */}
        <View
          testID="plugins-hero-ecosystem"
          style={G2}
          class="flex-1 min-w-0 min-h-[212px] rounded-[16px] border border-border overflow-hidden relative bg-surface"
        >
          <Image
            src={isDark() ? heroEcosystemDark : heroEcosystemLight}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />

          <View class="relative z-10 w-[56%] flex-1 p-5 justify-between gap-4">
            <View class="gap-1">
              <Text class="text-xs font-medium text-ink-tertiary">
                {t("settings.plugins.discover.heroEcoEyebrow")}
              </Text>
              <Text class="text-xl font-semibold text-foreground leading-tight">
                {t("settings.plugins.discover.heroEcoTitle")}
              </Text>
              <Text class="text-sm text-ink-secondary leading-snug pt-0.5">
                {t("settings.plugins.discover.heroEcoStats", {
                  mcp: mcpCount(),
                  skills: skillCount(),
                  engines: harnessCount(),
                })}
              </Text>
            </View>

            <View class="flex-row items-center gap-2">
              <ToneButton
                variant="primary"
                size="sm"
                testID="plugins-hero-add-mcp"
                label={t("settings.plugins.discover.connectMcp")}
                onPress={() => props.onAddMcp()}
              />
              <Button
                testID="plugins-hero-browse-ext"
                style={MOTION.press}
                onPress={() => props.onSelectTab("extensions")}
                class="min-h-8 px-3 py-1 rounded-sm border border-border bg-background/80 hover:bg-tint-strong flex-row items-center gap-1 active:scale-[0.98]"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.discover.browseExtensions")}
                </Text>
                <ToneIcon name="chevron-right" size={13} class="tint-ink-secondary" />
              </Button>
            </View>
          </View>
        </View>
      </View>

      {/* 2. Shelf: Solution Templates */}
      <If when={templateItems().length > 0}>
        <View testID="plugins-section-templates" class="gap-1">
          <ShelfHeader
            title={t("settings.plugins.discover.shelfTemplates")}
            seeAllTestId="plugins-see-all-templates"
            onSeeAll={() => props.onSelectTab("template")}
          />
          {renderShelfRows(templateItems)}
        </View>
      </If>

      {/* 3. Shelf: Appearance Themes (3-column live miniature swatch cards) */}
      <If when={themeItems().length > 0}>
        <View testID="plugins-section-themes" class="gap-1">
          <ShelfHeader
            title={t("settings.plugins.discover.shelfThemes")}
            seeAllTestId="plugins-see-all-themes"
            onSeeAll={() => props.onSelectTab("theme")}
          />
          <View class="flex-row gap-3.5 items-stretch pt-1">
            <Each of={themeItems()} key={(item) => item.id}>
              {(item) => (
                <ThemePreviewCard
                  item={item()}
                  onSelect={props.onSelectPlugin}
                  onApplyTheme={props.onApplyTheme}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* 4. Shelf: Core Space Capabilities */}
      <If when={coreItems().length > 0}>
        <View testID="plugins-section-core-discover" class="gap-1">
          <ShelfHeader
            title={t("settings.plugins.discover.shelfCore")}
            seeAllTestId="plugins-see-all-core"
            onSeeAll={() => props.onSelectTab("core")}
          />
          {renderShelfRows(coreItems)}
        </View>
      </If>

      {/* 5. Shelf: Extensions, Skills & Local Engines */}
      <If when={ecosystemItems().length > 0}>
        <View testID="plugins-section-ecosystem-discover" class="gap-1">
          <ShelfHeader
            title={t("settings.plugins.discover.shelfEcosystem")}
            seeAllTestId="plugins-see-all-ecosystem"
            onSeeAll={() => props.onSelectTab("extensions")}
          />
          {renderShelfRows(ecosystemItems)}
        </View>
      </If>
    </View>
  );
}
