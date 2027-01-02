/**
 * PluginStoreHeroRow — Shelf 1 of the macOS App Store Recommended showcase.
 *
 * Renders the Dual Editorial Spotlight Hero Row:
 * - Left Hero (`core.chat`): Full-bleed Apple frosted-glass 3D hero artwork (light/dark).
 * - Right Hero (`core.workspace`): Pure-native semantic-token minimalist workspace UI
 *   wireframe composition (zero bitmap image; adapts 100% natively across light, dark,
 *   and slate themes).
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested
 * `<Button>` elements) and the Strict Two-Tier UI Weight Charter.
 */
import { colorScheme, Image, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import storeHeroBundlesDark from "../../../assets/illustrations/store-hero-bundles-dark.png";
import storeHeroBundlesLight from "../../../assets/illustrations/store-hero-bundles-light.png";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { G2, MOTION, PluginIcon } from "../../ui";

export interface PluginStoreHeroRowProps {
  heroChat: StorePluginItem | null;
  heroWorkspace: StorePluginItem | null;
  isBusy: (id: string) => boolean;
  onSelect: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onOpenRoute: (item: StorePluginItem) => void;
}

/** Pure-native semantic-token minimalist workspace UI wireframe (adapts to light/dark/slate). */
function WorkspaceWireframeArtwork(): JSX.Element {
  return (
    <View
      testID="recommended-workspace-wireframe"
      style={{
        position: "absolute",
        top: 16,
        right: 16,
        bottom: 16,
        width: "42%",
        pointerEvents: "none",
      }}
      class="rounded-[10px] border border-border bg-background overflow-hidden flex-row"
    >
      {/* Subtle Sidebar Rail */}
      <View class="w-[29%] h-full bg-surface border-r border-border p-2 justify-between">
        <View class="flex-row items-center gap-1">
          <View class="w-1.5 h-1.5 rounded-full bg-foreground/20" />
          <View class="w-1.5 h-1.5 rounded-full bg-foreground/20" />
          <View class="w-1.5 h-1.5 rounded-full bg-foreground/20" />
        </View>
        <View class="gap-1.5">
          <View class="h-1.5 w-[84%] rounded-full bg-foreground/55" />
          <View class="h-1 w-[68%] rounded-full bg-foreground/20" />
          <View class="h-1 w-[76%] rounded-full bg-foreground/20" />
          <View class="h-1 w-[56%] rounded-full bg-foreground/20" />
        </View>
        <View class="h-1 w-[50%] rounded-full bg-foreground/20" />
      </View>

      {/* Floating Miniature Document Page */}
      <View class="flex-1 h-full p-2.5 justify-between">
        {/* Tiny Header Bar */}
        <View class="flex-row items-center justify-between pb-1.5 border-b border-border">
          <View class="h-1.5 w-[44%] rounded-full bg-foreground/25" />
          <View class="w-2 h-2 rounded-full bg-foreground/20" />
        </View>

        {/* Clean Subtle Prose Bars */}
        <View class="gap-1.5 py-1">
          <View class="h-2 w-[66%] rounded-full bg-foreground/75" />
          <View class="h-1 w-[92%] rounded-full bg-foreground/20" />
          <View class="h-1 w-[82%] rounded-full bg-foreground/20" />
          <View class="h-1 w-[64%] rounded-full bg-foreground/20" />
        </View>

        {/* Linked Knowledge Card Chip */}
        <View class="rounded-[6px] border border-border bg-surface px-2 py-1.5 flex-row items-center gap-1.5">
          <View class="w-3.5 h-3.5 rounded-[4px] bg-tint-strong shrink-0" />
          <View class="flex-1 gap-1">
            <View class="h-1 w-[64%] rounded-full bg-foreground/50" />
            <View class="h-1 w-[42%] rounded-full bg-foreground/20" />
          </View>
        </View>

        {/* Micro Tag Footer */}
        <View class="flex-row items-center gap-1.5 pt-1">
          <View class="h-2 w-8 rounded-full bg-tint-field" />
          <View class="h-2 w-10 rounded-full bg-tint-field" />
        </View>
      </View>
    </View>
  );
}

function HeroActionPill(props: {
  item: StorePluginItem;
  busy: boolean;
  isZh: boolean;
  onSelect: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onOpenRoute: (item: StorePluginItem) => void;
}): JSX.Element {
  const pillLabel = () => {
    if (!props.item.installed) return t("settings.plugins.locale.install");
    if (props.item.openRoute) return props.isZh ? "打开" : "Open";
    return props.isZh ? "查看详情" : "Details";
  };
  const handlePress = () => {
    if (!props.item.installed) {
      props.onInstall(props.item);
      return;
    }
    if (props.item.openRoute) {
      props.onOpenRoute(props.item);
      return;
    }
    props.onSelect(props.item);
  };

  return (
    <Button
      testID={`recommended-hero-action-${props.item.slug}`}
      disabled={props.busy}
      accessibilityLabel={`${pillLabel()} ${props.item.title}`}
      style={MOTION.press}
      onPress={handlePress}
      class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
    >
      <Text class="text-xs text-foreground">{pillLabel()}</Text>
    </Button>
  );
}

export function PluginStoreHeroRow(props: PluginStoreHeroRowProps): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const isDark = () => colorScheme() === "dark";

  return (
    <View testID="recommended-shelf-hero" class="flex-row gap-4 items-stretch">
      {/* Left Hero: AI Chat & Agent Hub (3D Frosted-Glass Spotlight) */}
      <If when={props.heroChat !== null}>
        <View
          testID="recommended-hero-chat"
          style={G2}
          class="relative flex-1 min-w-0 min-h-[216px] rounded-[16px] border border-border bg-surface hover:border-outline overflow-hidden justify-between"
        >
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              pointerEvents: "none",
            }}
          >
            <Image
              src={isDark() ? storeHeroBundlesDark : storeHeroBundlesLight}
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
            />
          </View>

          <Button
            testID="plugin-card-open-core.chat"
            accessibilityLabel={props.heroChat!.title}
            onPress={() => props.onSelect(props.heroChat!)}
            class="relative w-full flex-1 p-5 pb-2 items-start justify-start bg-transparent"
          >
            <View class="w-[58%] gap-1.5 items-start">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "编辑精选" : "Featured"}
              </Text>
              <Text class="text-xl font-medium text-foreground leading-snug">
                {props.heroChat!.title}
              </Text>
              <Text class="text-sm text-ink-secondary leading-relaxed">
                {props.heroChat!.tagline}
              </Text>
            </View>
          </Button>

          <View class="relative w-[58%] px-5 pb-4 pt-2 flex-row items-center gap-2.5">
            <PluginIcon
              id={props.heroChat!.id}
              slug={props.heroChat!.slug}
              moduleId={props.heroChat!.moduleId}
              iconKey={props.heroChat!.iconKey}
              category={props.heroChat!.kind}
              size="sm"
            />
            <HeroActionPill
              item={props.heroChat!}
              busy={props.isBusy(props.heroChat!.id)}
              isZh={isZh()}
              onSelect={props.onSelect}
              onInstall={props.onInstall}
              onOpenRoute={props.onOpenRoute}
            />
          </View>
        </View>
      </If>

      {/* Right Hero: Knowledge Workspace (Pure-Native Minimalist UI Wireframe Spotlight) */}
      <If when={props.heroWorkspace !== null}>
        <View
          testID="recommended-hero-workspace"
          style={G2}
          class="relative flex-1 min-w-0 min-h-[216px] rounded-[16px] border border-border bg-surface hover:border-outline overflow-hidden justify-between"
        >
          <WorkspaceWireframeArtwork />

          <Button
            testID="plugin-card-open-core.workspace"
            accessibilityLabel={props.heroWorkspace!.title}
            onPress={() => props.onSelect(props.heroWorkspace!)}
            class="relative w-full flex-1 p-5 pb-2 items-start justify-start bg-transparent"
          >
            <View class="w-[56%] gap-1.5 items-start">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "知识与协作" : "Knowledge Base"}
              </Text>
              <Text class="text-xl font-medium text-foreground leading-snug">
                {props.heroWorkspace!.title}
              </Text>
              <Text class="text-sm text-ink-secondary leading-relaxed">
                {props.heroWorkspace!.tagline}
              </Text>
            </View>
          </Button>

          <View class="relative w-[56%] px-5 pb-4 pt-2 flex-row items-center gap-2.5">
            <PluginIcon
              id={props.heroWorkspace!.id}
              slug={props.heroWorkspace!.slug}
              moduleId={props.heroWorkspace!.moduleId}
              iconKey={props.heroWorkspace!.iconKey}
              category={props.heroWorkspace!.kind}
              size="sm"
            />
            <HeroActionPill
              item={props.heroWorkspace!}
              busy={props.isBusy(props.heroWorkspace!.id)}
              isZh={isZh()}
              onSelect={props.onSelect}
              onInstall={props.onInstall}
              onOpenRoute={props.onOpenRoute}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
