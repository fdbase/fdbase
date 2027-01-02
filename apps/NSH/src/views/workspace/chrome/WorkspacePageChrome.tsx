/**
 * WorkspacePageChrome — Unified Notion-grade Page & Table Chrome.
 * Shared across `PageEditorCanvas` (`PagesView`) and `TableCanvas` (`TablesView`):
 * - 46px minimal top bar (breadcrumbs + concise 3-state save status + monochrome ToneIcon actions + `•••` menu)
 * - Full-width 200px Cover banner (6 Nano Banana art presets + 8 CSS gradients + local/URL upload + reposition)
 * - Floating overlapping monochrome Icon & hover-disclosed Add Icon / Add Cover strip aligned via `headerInsetClass`
 */
import { Clipboard, computed, Image, type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { pushToast } from "../../../lib/store";
import { G2, MOTION, ToneIcon, type ToneIconName, ToneTooltip } from "../../../ui";
import { chromeCopy, formatChromeSaveStatus } from "./chromeI18n";
import { CoverPickerPopover } from "./CoverPickerPopover";
import {
  clampCoverPosition,
  pickRandomCover,
  resolveCoverSource,
} from "./coverPresets";
import { ChromeIconView, IconPickerPopover } from "./IconPickerPopover";

export type ChromePageWidth = "narrow" | "wide";
export type ChromeFontSize = "small" | "default" | "large";

export interface ChromeBreadcrumb {
  id: string;
  title: string;
  icon?: string | null;
}

export interface ChromeMoreAction {
  id: string;
  label: string;
  icon?: ToneIconName;
  onPress: () => void;
  danger?: boolean;
  testID?: string;
}

export interface PageChromeMeta {
  icon?: string | null;
  coverUrl?: string | null;
  coverPosition?: number;
  isPinned?: boolean;
  updatedAt?: string | null;
  shareUri?: string | null;
}

export interface WorkspacePageChromeProps {
  breadcrumbs: ChromeBreadcrumb[];
  onBreadcrumbPress?: (id: string) => void;
  icon?: string | null;
  coverUrl?: string | null;
  coverPosition?: number;
  isPinned?: boolean;
  saveStatus?: "saved" | "dirty" | "saving";
  updatedAt?: string | null;
  shareUri?: string | null;
  onChangeIcon?: (icon: string | null) => void;
  onChangeCover?: (coverUrl: string | null, coverPosition?: number) => void;
  onTogglePin?: () => void;
  onCopyLink?: () => void;
  onOpenOutline?: () => void;
  onDuplicate?: () => void;
  onDelete?: () => void;
  /** Reading width toggle surfaced inside `•••` more menu (W13). */
  pageWidth?: ChromePageWidth;
  onChangePageWidth?: (width: ChromePageWidth) => void;
  /** Legacy alias for `pageWidth === "wide"`. */
  fullWidth?: boolean;
  onToggleFullWidth?: () => void;
  /** Reading font size tier surfaced inside `•••` more menu (W13). */
  fontSize?: ChromeFontSize;
  onChangeFontSize?: (size: ChromeFontSize) => void;
  /** Opens document version history drawer inside `•••` more menu (W13/W18). */
  onOpenHistory?: () => void;
  /** Legacy alias for `onOpenHistory`. */
  onOpenVersionHistory?: () => void;
  /** Optional subtle `<` `>` navigation history controls at left of breadcrumbs (W12/W13). */
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  extraMoreActions?: ChromeMoreAction[];
  /** Optional testID overrides for backward compatibility with existing view test suites. */
  breadcrumbsTestID?: string;
  outlineBtnTestID?: string;
  /** Attached to the danger Delete item at the bottom of the `•••` more menu. */
  deleteBtnTestID?: string;
  /** Width constraint for the centered header zone (e.g. `max-w-[760px]` for pages, `w-full` for tables). */
  contentMaxWidthClass?: string;
  /** Horizontal padding for the header zone (defaults to `px-10`). */
  headerPaddingClass?: string;
  /** Additional inset applied to floating icon + hover-action strip (e.g. `pl-12 pr-2` for pages). */
  headerInsetClass?: string;
  /** Title input / heading block rendered immediately below the floating icon and hover strip. */
  headerSlot?: JSX.Element;
  /** Main body canvas (e.g., `RichEditor` or multi-view `DataTable`). */
  children?: JSX.Element;
}

const FONT_SIZE_OPTIONS: readonly ChromeFontSize[] = ["small", "default", "large"];

export function WorkspacePageChrome(props: WorkspacePageChromeProps): JSX.Element {
  const headerHovered = signal<boolean>(false);
  const coverHovered = signal<boolean>(false);
  const coverPickerOpen = signal<boolean>(false);
  const iconPickerOpen = signal<boolean>(false);
  const moreMenuOpen = signal<boolean>(false);
  const repositioning = signal<boolean>(false);
  const draftPosition = signal<number>(clampCoverPosition(props.coverPosition));

  let draggingCover = false;
  let dragStartY = 0;
  let dragStartPos = 0.5;

  const resolvedCover = computed(() => resolveCoverSource(props.coverUrl));
  const hasCover = computed(() => resolvedCover().kind !== "none");
  const hasIcon = computed(() => Boolean((props.icon ?? "").trim()));
  const canAddIcon = computed(() => !hasIcon() && Boolean(props.onChangeIcon));
  const canAddCover = computed(() => !hasCover() && Boolean(props.onChangeCover));
  const effectivePosition = computed(() =>
    repositioning() ? draftPosition() : clampCoverPosition(props.coverPosition),
  );
  const statusText = computed(() => formatChromeSaveStatus(props.saveStatus, props.updatedAt));
  const isWide = () => props.pageWidth === "wide" || Boolean(props.fullWidth);
  const contentMaxClass = () =>
    isWide() ? "max-w-none w-full" : (props.contentMaxWidthClass ?? "max-w-[760px]");
  const headerPadClass = () => props.headerPaddingClass ?? "px-10";
  const headerInset = () => props.headerInsetClass ?? "";
  const activeFontSize = (): ChromeFontSize => props.fontSize ?? "default";
  const canToggleWidth = () => Boolean(props.onChangePageWidth || props.onToggleFullWidth);
  const canOpenHistory = () => Boolean(props.onOpenHistory || props.onOpenVersionHistory);

  const handleToggleWidth = () => {
    const nextWidth: ChromePageWidth = isWide() ? "narrow" : "wide";
    props.onChangePageWidth?.(nextWidth);
    props.onToggleFullWidth?.();
  };

  const dismissCoverOverlay = () => {
    coverHovered.set(false);
    coverPickerOpen.set(false);
    repositioning.set(false);
  };

  const handleOpenHistory = () => {
    dismissCoverOverlay();
    moreMenuOpen.set(false);
    props.onOpenHistory?.();
    props.onOpenVersionHistory?.();
  };

  const fontSizeLabelFor = (size: ChromeFontSize): string => {
    const copy = chromeCopy();
    if (size === "small") return copy.fontSizeSmall;
    if (size === "large") return copy.fontSizeLarge;
    return copy.fontSizeNormal;
  };

  const handleCopyLink = async () => {
    if (props.onCopyLink) {
      props.onCopyLink();
      return;
    }
    const target = props.shareUri?.trim();
    if (!target) return;
    try {
      await Clipboard.writeText(target);
      pushToast({ title: chromeCopy().linkCopied, severity: "success", timeout: 2200 });
    } catch {
      pushToast({ title: chromeCopy().copyLinkFailed, severity: "danger" });
    }
  };

  const enterReposition = () => {
    draftPosition.set(clampCoverPosition(props.coverPosition));
    repositioning.set(true);
  };

  const nudgePosition = (delta: number) => {
    const next = clampCoverPosition(effectivePosition() + delta);
    draftPosition.set(next);
    props.onChangeCover?.(props.coverUrl ?? null, next);
  };

  const setExactPosition = (next: number) => {
    const clamped = clampCoverPosition(next);
    draftPosition.set(clamped);
    props.onChangeCover?.(props.coverUrl ?? null, clamped);
  };

  const finishReposition = () => {
    const finalPos = clampCoverPosition(draftPosition());
    repositioning.set(false);
    draggingCover = false;
    props.onChangeCover?.(props.coverUrl ?? null, finalPos);
  };

  const handleApplyRandomCover = () => {
    const next = pickRandomCover(props.coverUrl, "gallery");
    repositioning.set(false);
    props.onChangeCover?.(next, 0.5);
  };

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="workspace-page-chrome">
      {/* 1. 46px Minimal Notion Top Bar (aligned with left sidebar topbar) */}
      <View
        class="h-[46px] shrink-0 px-4 flex-row items-center justify-between gap-3 border-b border-border bg-background"
        testID="chrome-top-bar"
      >
        {/* Left: Optional `<` `>` history nav + Breadcrumbs with monochrome icon */}
        <View class="flex-1 flex-row items-center gap-1 min-w-0">
          <If when={Boolean(props.onNavigateBack || props.onNavigateForward)}>
            <View class="flex-row items-center gap-0.5 shrink-0 mr-1" testID="chrome-nav-history">
              <Button
                testID="chrome-nav-back-btn"
                accessibilityLabel={chromeCopy().navigateBack}
                tooltip={<ToneTooltip label={chromeCopy().navigateBack} shortcut="⌘[" />}
                disabled={!props.canNavigateBack}
                style={MOTION.press}
                class={`h-6 w-6 rounded-[6px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
                  props.canNavigateBack ? "hover:bg-tint-field active:scale-[0.95]" : ""
                }`}
                onPress={() => {
                  if (props.canNavigateBack) props.onNavigateBack?.();
                }}
              >
                <ToneIcon
                  name="chevron-left"
                  size={14}
                  class={props.canNavigateBack ? "tint-ink-secondary" : "tint-ink-tertiary"}
                />
              </Button>
              <Button
                testID="chrome-nav-forward-btn"
                accessibilityLabel={chromeCopy().navigateForward}
                tooltip={<ToneTooltip label={chromeCopy().navigateForward} shortcut="⌘]" />}
                disabled={!props.canNavigateForward}
                style={MOTION.press}
                class={`h-6 w-6 rounded-[6px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
                  props.canNavigateForward ? "hover:bg-tint-field active:scale-[0.95]" : ""
                }`}
                onPress={() => {
                  if (props.canNavigateForward) props.onNavigateForward?.();
                }}
              >
                <ToneIcon
                  name="chevron-right"
                  size={14}
                  class={props.canNavigateForward ? "tint-ink-secondary" : "tint-ink-tertiary"}
                />
              </Button>
            </View>
          </If>

          <View
            class="flex-1 flex-row items-center gap-1 min-w-0"
            testID={props.breadcrumbsTestID ?? "chrome-breadcrumbs"}
          >
          <Each of={props.breadcrumbs} key={(crumb) => crumb.id}>
            {(crumb, index) => {
              const isLast = () => index() === props.breadcrumbs.length - 1;
              return (
                <View class="flex-row items-center gap-1 min-w-0">
                  <If when={index() > 0}>
                    <Text class="text-xs text-ink-tertiary select-none px-0.5">/</Text>
                  </If>
                  <If
                    when={!isLast() && Boolean(props.onBreadcrumbPress)}
                    else={
                      <View class="flex-row items-center gap-1.5 min-w-0 px-1 py-0.5">
                        <If when={Boolean(crumb().icon)}>
                          <ChromeIconView icon={crumb().icon} size={14} />
                        </If>
                        <Text
                          class="text-base font-medium text-foreground truncate max-w-[260px]"
                          testID="pages-breadcrumb-current"
                        >
                          {crumb().title}
                        </Text>
                      </View>
                    }
                  >
                    <Button
                      testID={`pages-breadcrumb-folder-${crumb().id}`}
                      accessibilityLabel={crumb().title}
                      style={MOTION.hover}
                      class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => props.onBreadcrumbPress?.(crumb().id)}
                    >
                      <If when={Boolean(crumb().icon)}>
                        <ChromeIconView icon={crumb().icon} size={13} />
                      </If>
                      <Text class="text-base text-ink-secondary truncate max-w-[140px]">
                        {crumb().title}
                      </Text>
                    </Button>
                  </If>
                </View>
              );
            }}
          </Each>
          </View>
        </View>

        {/* Right: Concise 3-state save status + Copy Link + Favorite Star + Outline + More `•••` */}
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(statusText())}>
            <View class="flex-row items-center px-1.5" testID="chrome-status-area">
              <Text
                class="text-xs text-ink-tertiary tabular-nums"
                testID={props.saveStatus ? "pages-save-status" : "chrome-updated-at"}
              >
                {statusText()}
              </Text>
            </View>
          </If>

          {/* Copy Link */}
          <If when={Boolean(props.onCopyLink || props.shareUri)}>
            <Button
              testID="chrome-copy-link-btn"
              accessibilityLabel={chromeCopy().copyLink}
              tooltip={<ToneTooltip label={chromeCopy().copyLink} />}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => void handleCopyLink()}
            >
              <ToneIcon name="link" size={14} class="tint-ink-secondary" />
            </Button>
          </If>

          {/* Favorite / Pin Star */}
          <If when={Boolean(props.onTogglePin)}>
            <Button
              testID="chrome-pin-btn"
              accessibilityLabel={props.isPinned ? chromeCopy().unpinPage : chromeCopy().pinPage}
              tooltip={
                <ToneTooltip
                  label={props.isPinned ? chromeCopy().unpinPage : chromeCopy().pinPage}
                />
              }
              selected={Boolean(props.isPinned)}
              style={MOTION.press}
              class={`h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                props.isPinned ? "bg-tint-field" : ""
              }`}
              onPress={() => props.onTogglePin?.()}
            >
              <ToneIcon
                name={props.isPinned ? "star-filled" : "star"}
                size={14}
                class={props.isPinned ? "tint-warning" : "tint-ink-secondary"}
              />
            </Button>
          </If>

          {/* Outline / Backlinks Drawer Button */}
          <If when={Boolean(props.onOpenOutline)}>
            <Button
              testID={props.outlineBtnTestID ?? "chrome-outline-btn"}
              accessibilityLabel={chromeCopy().outlineAndBacklinks}
              tooltip={<ToneTooltip label={chromeCopy().outlineAndBacklinks} />}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => {
                dismissCoverOverlay();
                props.onOpenOutline?.();
              }}
            >
              <ToneIcon name="panel-right" size={14} class="tint-ink-secondary" />
            </Button>
          </If>

          {/* More `•••` Popover Menu (Delete lives safely at the bottom of this menu) */}
          <Popover
            open={moreMenuOpen()}
            placement="bottom"
            align="end"
            offset={6}
            popupStyle={MOTION.popover}
            popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
            popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
            popupClass="w-[236px] rounded-[12px] bg-popover border border-border shadow-tone-m p-1.5 gap-0.5 flex-col"
            onOpenChange={({ open }) => {
              if (open) dismissCoverOverlay();
              moreMenuOpen.set(open);
            }}
            trigger={
              <Button
                testID="chrome-more-btn"
                accessibilityLabel={chromeCopy().moreActions}
                tooltip={<ToneTooltip label={chromeCopy().moreActions} />}
                style={MOTION.press}
                class={`h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                  moreMenuOpen() ? "bg-tint-strong" : ""
                }`}
              >
                <ToneIcon name="more-horizontal" size={15} class="tint-ink-secondary" />
              </Button>
            }
          >
            <View testID="chrome-more-menu" class="flex-col gap-0.5">
              {/* Reading Preferences (W13): Font Size + Wide/Narrow Toggle */}
              <If when={Boolean(props.onChangeFontSize) || canToggleWidth()}>
                <If when={Boolean(props.onChangeFontSize)}>
                  <View
                    testID="chrome-more-fontsize-group"
                    class="px-2 py-1.5 flex-col gap-1.5"
                  >
                    <View class="flex-row items-center gap-1.5">
                      <ToneIcon name="type" size={13} class="tint-ink-tertiary" />
                      <Text class="text-sm font-medium text-ink-tertiary">{chromeCopy().fontSizeLabel}</Text>
                    </View>
                    <View class="flex-row items-center gap-1 bg-tint-group rounded-[8px] p-0.5">
                      <Each of={FONT_SIZE_OPTIONS} key={(sz) => sz}>
                        {(sz) => {
                          const isCurrent = () => activeFontSize() === sz();
                          return (
                            <Button
                              testID={`chrome-more-fontsize-${sz()}`}
                              accessibilityLabel={fontSizeLabelFor(sz())}
                              selected={isCurrent()}
                              style={MOTION.hover}
                              class={`flex-1 min-h-7 py-1 rounded-[6px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
                                isCurrent() ? "bg-background shadow-tone-s" : "hover:bg-tint-field"
                              }`}
                              onPress={() => props.onChangeFontSize?.(sz())}
                            >
                              <Text
                                class={`text-base ${
                                  isCurrent()
                                    ? "font-medium text-foreground"
                                    : "text-ink-secondary"
                                }`}
                              >
                                {fontSizeLabelFor(sz())}
                              </Text>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </View>
                </If>

                <If when={canToggleWidth()}>
                  <Button
                    testID="chrome-more-full-width"
                    accessibilityLabel={
                      isWide() ? chromeCopy().centeredWidth : chromeCopy().fullWidth
                    }
                    selected={isWide()}
                    style={MOTION.hover}
                    class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={handleToggleWidth}
                  >
                    <View class="flex-row items-center gap-2">
                      <ToneIcon
                        name={isWide() ? "minimize-2" : "maximize-2"}
                        size={14}
                        class="tint-ink-secondary"
                      />
                      <Text class="text-base text-foreground">
                        {isWide() ? chromeCopy().centeredWidth : chromeCopy().fullWidth}
                      </Text>
                    </View>
                    <If when={isWide()}>
                      <ToneIcon name="check" size={13} class="tint-foreground" />
                    </If>
                  </Button>
                </If>

                <View class="h-[1px] bg-border my-1" />
              </If>

              <If when={Boolean(props.onOpenOutline)}>
                <Button
                  testID="chrome-more-outline"
                  accessibilityLabel={chromeCopy().outlineAndBacklinks}
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => {
                    dismissCoverOverlay();
                    moreMenuOpen.set(false);
                    props.onOpenOutline?.();
                  }}
                >
                  <ToneIcon name="panel-right" size={14} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{chromeCopy().outlineAndBacklinks}</Text>
                </Button>
              </If>

              <If when={canOpenHistory()}>
                <Button
                  testID="chrome-more-version-history"
                  accessibilityLabel={chromeCopy().versionHistory}
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={handleOpenHistory}
                >
                  <ToneIcon name="history" size={14} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{chromeCopy().versionHistory}</Text>
                </Button>
              </If>

              <If when={Boolean(props.onDuplicate)}>
                <Button
                  testID="chrome-more-duplicate"
                  accessibilityLabel={chromeCopy().duplicate}
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => {
                    dismissCoverOverlay();
                    moreMenuOpen.set(false);
                    props.onDuplicate?.();
                  }}
                >
                  <ToneIcon name="copy" size={14} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{chromeCopy().duplicate}</Text>
                </Button>
              </If>

              <If when={Boolean(props.onChangeCover)}>
                <Button
                  testID="chrome-more-random-cover"
                  accessibilityLabel={chromeCopy().randomCover}
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    handleApplyRandomCover();
                  }}
                >
                  <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{chromeCopy().randomCover}</Text>
                </Button>
              </If>

              <Each of={props.extraMoreActions ?? []} key={(item) => item.id}>
                {(action) => (
                  <Button
                    testID={action().testID ?? `chrome-more-${action().id}`}
                    accessibilityLabel={action().label}
                    style={MOTION.hover}
                    class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={() => {
                      dismissCoverOverlay();
                      moreMenuOpen.set(false);
                      action().onPress();
                    }}
                  >
                    <If when={Boolean(action().icon)}>
                      <ToneIcon
                        name={action().icon!}
                        size={14}
                        class={action().danger ? "tint-destructive" : "tint-ink-secondary"}
                      />
                    </If>
                    <Text
                      class={`text-base ${
                        action().danger ? "text-destructive" : "text-foreground"
                      }`}
                    >
                      {action().label}
                    </Text>
                  </Button>
                )}
              </Each>

              <If when={Boolean(props.onDelete)}>
                <View class="h-[1px] bg-border my-1" />
                <Button
                  testID={props.deleteBtnTestID ?? "chrome-more-delete"}
                  accessibilityLabel={chromeCopy().delete}
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => {
                    dismissCoverOverlay();
                    moreMenuOpen.set(false);
                    props.onDelete?.();
                  }}
                >
                  <ToneIcon name="trash-2" size={14} class="tint-destructive" />
                  <Text class="text-base text-destructive">{chromeCopy().delete}</Text>
                </Button>
              </If>
            </View>
          </Popover>
        </View>
      </View>

      {/* 2. Full-Width 200px Cover Banner */}
      <If when={hasCover()}>
        <View
          testID="chrome-cover-banner"
          class="h-[200px] w-full shrink-0 relative overflow-hidden bg-surface"
          onMouseEnter={() => coverHovered.set(true)}
          onMouseLeave={() => {
            coverHovered.set(false);
            draggingCover = false;
          }}
          onMouseMove={(e) => {
            if (!repositioning()) return;
            if (e.button === "left") {
              if (!draggingCover) {
                draggingCover = true;
                dragStartY = e.position.y;
                dragStartPos = effectivePosition();
              } else {
                const dy = e.position.y - dragStartY;
                draftPosition.set(clampCoverPosition(dragStartPos - dy / 220));
              }
            } else {
              draggingCover = false;
            }
          }}
          onMouseUp={() => {
            if (draggingCover) {
              draggingCover = false;
              props.onChangeCover?.(props.coverUrl ?? null, clampCoverPosition(draftPosition()));
            }
          }}
        >
          {/* Layer A: Built-in Nano Banana Art Cover */}
          <If when={resolvedCover().kind === "preset"}>
            <View
              style={{
                backgroundColor:
                  resolvedCover().kind === "preset"
                    ? (
                        resolvedCover() as Extract<
                          ReturnType<typeof resolveCoverSource>,
                          { kind: "preset" }
                        >
                      ).preset.fallbackColor
                    : undefined,
              }}
              class="w-full h-full"
            >
              <Image
                testID="chrome-cover-image"
                src={
                  (
                    resolvedCover() as Extract<
                      ReturnType<typeof resolveCoverSource>,
                      { kind: "preset" }
                    >
                  ).asset
                }
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                  objectPosition: `50% ${Math.round(effectivePosition() * 100)}%`,
                }}
              />
            </View>
          </If>

          {/* Layer B: Restrained CSS Linear-Gradient Cover */}
          <If when={resolvedCover().kind === "gradient"}>
            <View
              testID="chrome-cover-gradient"
              style={{
                width: "100%",
                height: "100%",
                backgroundImage:
                  resolvedCover().kind === "gradient"
                    ? (
                        resolvedCover() as Extract<
                          ReturnType<typeof resolveCoverSource>,
                          { kind: "gradient" }
                        >
                      ).css
                    : undefined,
              }}
            />
          </If>

          {/* Layer C: Custom Local / Remote Image Cover */}
          <If when={resolvedCover().kind === "image"}>
            <Image
              testID="chrome-cover-image"
              src={
                resolvedCover().kind === "image"
                  ? (
                      resolvedCover() as Extract<
                        ReturnType<typeof resolveCoverSource>,
                        { kind: "image" }
                      >
                    ).src
                  : ""
              }
              style={{
                width: "100%",
                height: "100%",
                objectFit: "cover",
                objectPosition: `50% ${Math.round(effectivePosition() * 100)}%`,
              }}
            />
          </If>

          {/* Strict conditional mount for cover overlay controls (W6: zero opacity:0.01 misfires) */}
          <If
            when={
              Boolean(props.onChangeCover) &&
              (coverHovered() || coverPickerOpen() || repositioning())
            }
          >
            {/* Top-right Notion dark glass action capsule: [ Change cover | Reposition | Remove ] */}
            <If when={!repositioning()}>
              <View
                testID="chrome-cover-actions"
                style={{
                  ...G2,
                  ...MOTION.popover,
                  position: "absolute",
                  top: 12,
                  right: 16,
                  zIndex: 15,
                  backgroundColor: "rgba(18, 18, 20, 0.72)",
                }}
                class="flex-row items-center rounded-[8px] border border-white/15 overflow-hidden"
              >
                <CoverPickerPopover
                  open={coverPickerOpen()}
                  currentCoverUrl={props.coverUrl}
                  currentCoverPosition={effectivePosition()}
                  align="end"
                  onOpenChange={(open) => coverPickerOpen.set(open)}
                  onSelectCover={(url, pos) => props.onChangeCover?.(url, pos)}
                  onChangePosition={(pos) => setExactPosition(pos)}
                  trigger={
                    <Button
                      testID="chrome-change-cover-btn"
                      style={MOTION.hover}
                      class="min-h-7 px-2.5 py-1 items-center justify-center hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <Text class="text-base font-medium text-white">{chromeCopy().changeCover}</Text>
                    </Button>
                  }
                />

                <View class="w-[1px] h-3.5 bg-white/20" />

                <Button
                  testID="chrome-reposition-cover-btn"
                  style={MOTION.hover}
                  class="min-h-7 px-2.5 py-1 items-center justify-center hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={enterReposition}
                >
                  <Text class="text-base font-medium text-white">{chromeCopy().repositionCover}</Text>
                </Button>

                <View class="w-[1px] h-3.5 bg-white/20" />

                <Button
                  testID="chrome-remove-cover-btn"
                  style={MOTION.hover}
                  class="min-h-7 px-2.5 py-1 items-center justify-center hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => props.onChangeCover?.(null, 0.5)}
                >
                  <Text class="text-base font-medium text-white">{chromeCopy().removeCover}</Text>
                </Button>
              </View>
            </If>

            {/* Reposition Mode Bar */}
            <If when={repositioning()}>
              <View
                testID="chrome-reposition-bar"
                style={{
                  ...G2,
                  ...MOTION.popover,
                  position: "absolute",
                  top: 12,
                  right: 16,
                  zIndex: 20,
                  backgroundColor: "rgba(18, 18, 20, 0.78)",
                }}
                class="flex-row items-center gap-1 px-2 py-1 rounded-[8px] border border-white/20"
              >
                <Text class="text-xs text-white/80 tabular-nums px-1" testID="chrome-reposition-pct">
                  {`${Math.round(effectivePosition() * 100)}%`}
                </Text>
                <Button
                  testID="chrome-reposition-up-btn"
                  style={MOTION.hover}
                  class="min-h-7 px-2.5 py-1 rounded-[5px] items-center justify-center hover:bg-white/15"
                  onPress={() => nudgePosition(-0.15)}
                >
                  <Text class="text-base text-white">{chromeCopy().repositionUp}</Text>
                </Button>
                <Button
                  testID="chrome-reposition-center-btn"
                  style={MOTION.hover}
                  class="min-h-7 px-2.5 py-1 rounded-[5px] items-center justify-center hover:bg-white/15"
                  onPress={() => setExactPosition(0.5)}
                >
                  <Text class="text-base text-white">{chromeCopy().repositionCenter}</Text>
                </Button>
                <Button
                  testID="chrome-reposition-down-btn"
                  style={MOTION.hover}
                  class="min-h-7 px-2.5 py-1 rounded-[5px] items-center justify-center hover:bg-white/15"
                  onPress={() => nudgePosition(0.15)}
                >
                  <Text class="text-base text-white">{chromeCopy().repositionDown}</Text>
                </Button>
                <View class="w-[1px] h-3.5 bg-white/20 mx-0.5" />
                <Button
                  testID="chrome-reposition-done-btn"
                  style={MOTION.hover}
                  class="min-h-7 px-2.5 py-1 rounded-[5px] items-center justify-center bg-white/20 hover:bg-white/30"
                  onPress={finishReposition}
                >
                  <Text class="text-base font-medium text-white">{chromeCopy().repositionDone}</Text>
                </Button>
              </View>
            </If>
          </If>
        </View>
      </If>

      {/* 3. Centered / Full-width Header Zone (Floating Icon + Hover-Disclosed Strip + Title Slot) */}
      <View
        testID="chrome-header-zone"
        class={`w-full shrink-0 ${contentMaxClass()} self-center ${headerPadClass()}`}
        onMouseEnter={() => headerHovered.set(true)}
        onMouseLeave={() => headerHovered.set(false)}
      >
        <View class={headerInset()} testID="chrome-header-inset">
          {/* Floating Icon (overlaps Cover bottom edge by 36px when Cover is active) */}
          <If when={hasIcon()}>
            <View
              style={hasCover() ? { marginTop: -36, zIndex: 10 } : { marginTop: 18 }}
              class="self-start mb-1.5"
              testID="chrome-icon-display"
            >
              <If
                when={Boolean(props.onChangeIcon)}
                else={
                    <View
                      style={G2}
                      class={`h-[64px] w-[64px] rounded-[14px] items-center justify-center ${
                        hasCover()
                          ? "bg-background border border-border shadow-tone-s"
                          : "bg-surface border border-border"
                      }`}
                    >
                      <ChromeIconView icon={props.icon} size={hasCover() ? 38 : 34} />
                    </View>
                  }
                >
                  <IconPickerPopover
                    open={iconPickerOpen()}
                    currentIcon={props.icon}
                    onOpenChange={(open) => {
                      if (open) dismissCoverOverlay();
                      iconPickerOpen.set(open);
                    }}
                    onSelect={(next) => props.onChangeIcon?.(next)}
                    trigger={
                      <Button
                        testID="chrome-icon-btn"
                        accessibilityLabel={chromeCopy().changeIcon}
                        tooltip={<ToneTooltip label={chromeCopy().changeIcon} />}
                        style={{ ...G2, ...MOTION.press }}
                        class={`h-[68px] w-[68px] rounded-[16px] items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                          hasCover()
                            ? "bg-background border border-border shadow-tone-s hover:bg-surface"
                            : "bg-surface border border-border hover:bg-tint-field"
                        }`}
                      >
                        <ChromeIconView icon={props.icon} size={38} />
                      </Button>
                    }
                  />
              </If>
            </View>
          </If>

          {/* Progressive disclosure strip above title (W3): fixed compact slot avoids title jump */}
          <If when={canAddIcon() || canAddCover()}>
            <View
              testID="chrome-hover-actions-slot"
              class={`min-h-8 flex-row items-center ${
                hasIcon() ? "mt-0.5 mb-0.5" : hasCover() ? "mt-2.5 mb-0.5" : "mt-4 mb-0.5"
              }`}
            >
              <If when={headerHovered() || iconPickerOpen() || coverPickerOpen()}>
                <View testID="chrome-hover-actions" class="-ml-2 flex-row items-center gap-1">
                  <If when={canAddIcon()}>
                    <IconPickerPopover
                      open={iconPickerOpen()}
                      currentIcon={props.icon}
                      onOpenChange={(open) => iconPickerOpen.set(open)}
                      onSelect={(next) => props.onChangeIcon?.(next)}
                      trigger={
                        <Button
                          testID="chrome-add-icon-btn"
                          accessibilityLabel={chromeCopy().addIcon}
                          style={MOTION.hover}
                          class="min-h-7 flex-row items-center gap-1.5 px-2 py-1 rounded-[6px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <ToneIcon name="sparkles" size={13} class="tint-ink-tertiary" />
                          <Text class="text-sm text-ink-tertiary">{chromeCopy().addIcon}</Text>
                        </Button>
                      }
                    />
                  </If>

                  <If when={canAddCover()}>
                    <CoverPickerPopover
                      open={coverPickerOpen()}
                      currentCoverUrl={props.coverUrl}
                      currentCoverPosition={effectivePosition()}
                      align="start"
                      onOpenChange={(open) => coverPickerOpen.set(open)}
                      onSelectCover={(url, pos) => props.onChangeCover?.(url, pos)}
                      onChangePosition={(pos) => setExactPosition(pos)}
                      trigger={
                        <Button
                          testID="chrome-add-cover-btn"
                          accessibilityLabel={chromeCopy().addCover}
                          style={MOTION.hover}
                          class="min-h-7 flex-row items-center gap-1.5 px-2 py-1 rounded-[6px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <ToneIcon name="image" size={13} class="tint-ink-tertiary" />
                          <Text class="text-sm text-ink-tertiary">{chromeCopy().addCover}</Text>
                        </Button>
                      }
                    />
                  </If>
                </View>
              </If>
            </View>
          </If>
        </View>

        {/* Caller Title / Header Slot */}
        <If when={Boolean(props.headerSlot)}>{props.headerSlot}</If>
      </View>

      {/* 4. Body Canvas */}
      <View class="flex-1 overflow-hidden flex-col">{props.children}</View>
    </View>
  );
}
