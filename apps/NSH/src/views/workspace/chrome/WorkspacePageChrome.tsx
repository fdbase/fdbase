/**
 * WorkspacePageChrome — Unified Notion-grade Page & Table Chrome.
 * Shared across `PageEditorCanvas` (`PagesView`) and `TableCanvas` (`TablesView`):
 * - 45px minimal top bar (breadcrumbs + quiet save/edited status + copy link + favorite star + `•••` menu)
 * - Full-width 200px Cover banner (6 Nano Banana art presets + 8 CSS gradients + local/URL upload + reposition)
 * - Floating overlapping Icon (Emoji or monochrome Tone icon) & restrained add/change action strip
 */
import { Clipboard, computed, Image, type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { pushToast } from "../../../lib/store";
import { G2, MOTION, ToneIcon, ToneTooltip } from "../../../ui";
import { chromeCopy, formatChromeTimestamp } from "./chromeI18n";
import { CoverPickerPopover } from "./CoverPickerPopover";
import {
  clampCoverPosition,
  pickRandomCover,
  resolveCoverSource,
} from "./coverPresets";
import { ChromeIconView, IconPickerPopover } from "./IconPickerPopover";

export interface ChromeBreadcrumb {
  id: string;
  title: string;
  icon?: string | null;
}

export interface ChromeMoreAction {
  id: string;
  label: string;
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
  extraMoreActions?: ChromeMoreAction[];
  /** Optional testID overrides for backward compatibility with existing view test suites. */
  breadcrumbsTestID?: string;
  outlineBtnTestID?: string;
  deleteBtnTestID?: string;
  /** Width constraint for the centered header zone (e.g. `max-w-[760px]` for pages, `w-full` for tables). */
  contentMaxWidthClass?: string;
  /** Horizontal padding for the header zone (defaults to `px-10`). */
  headerPaddingClass?: string;
  /** Title input / heading block rendered immediately below the floating icon and hover strip. */
  headerSlot?: JSX.Element;
  /** Main body canvas (e.g., `RichEditor` or multi-view `DataTable`). */
  children?: JSX.Element;
}

export function WorkspacePageChrome(props: WorkspacePageChromeProps): JSX.Element {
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
  const effectivePosition = computed(() =>
    repositioning() ? draftPosition() : clampCoverPosition(props.coverPosition),
  );
  const formattedUpdatedAt = computed(() => formatChromeTimestamp(props.updatedAt));
  const contentMaxClass = () => props.contentMaxWidthClass ?? "max-w-[760px]";
  const headerPadClass = () => props.headerPaddingClass ?? "px-10";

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
      {/* 1. 45px Minimal Notion Top Bar */}
      <View
        class="h-[45px] shrink-0 px-4 flex-row items-center justify-between gap-3 border-b border-border bg-background"
        testID="chrome-top-bar"
      >
        {/* Left: Breadcrumbs with icon */}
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
                          class="text-xs font-medium text-foreground truncate max-w-[260px]"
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
                      <Text class="text-xs text-ink-secondary truncate max-w-[140px]">
                        {crumb().title}
                      </Text>
                    </Button>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>

        {/* Right: Quiet save/edited status + Copy Link + Favorite Star + Outline + More `•••` */}
        <View class="flex-row items-center gap-1 shrink-0">
          {/* Quiet Auto-Save / Last Edited indicator (zero big blue Save button) */}
          <View class="flex-row items-center gap-1.5 px-1.5" testID="chrome-status-area">
            <If when={props.saveStatus === "saving"}>
              <Text class="text-xs text-ink-tertiary tabular-nums" testID="pages-save-status">
                {chromeCopy().saving}
              </Text>
            </If>
            <If when={props.saveStatus === "dirty"}>
              <View class="h-1.5 w-1.5 rounded-full bg-warning" />
              <Text class="text-xs text-ink-tertiary tabular-nums" testID="pages-save-status">
                {chromeCopy().unsaved}
              </Text>
            </If>
            <If when={props.saveStatus === "saved"}>
              <Text class="text-xs text-ink-tertiary" testID="pages-save-status">
                {chromeCopy().saved}
              </Text>
              <If when={Boolean(formattedUpdatedAt())}>
                <Text class="text-xs text-ink-tertiary tabular-nums" testID="chrome-updated-at">
                  {`· ${chromeCopy().lastEditedPrefix} ${formattedUpdatedAt()}`}
                </Text>
              </If>
            </If>
            <If when={!props.saveStatus && Boolean(formattedUpdatedAt())}>
              <Text class="text-xs text-ink-tertiary tabular-nums" testID="chrome-updated-at">
                {`${chromeCopy().lastEditedPrefix} ${formattedUpdatedAt()}`}
              </Text>
            </If>
          </View>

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
              <Text class="text-xs text-ink-secondary">🔗</Text>
            </Button>
          </If>

          {/* Favorite / Pin Star ☆ / ★ */}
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
              <Text
                style={{ fontSize: 15, lineHeight: 18 }}
                class={props.isPinned ? "text-warning" : "text-ink-secondary"}
              >
                {props.isPinned ? "★" : "☆"}
              </Text>
            </Button>
          </If>

          {/* Outline / Backlinks Drawer Button (when page supports outline) */}
          <If when={Boolean(props.onOpenOutline)}>
            <Button
              testID={props.outlineBtnTestID ?? "chrome-outline-btn"}
              accessibilityLabel={chromeCopy().outlineAndBacklinks}
              tooltip={<ToneTooltip label={chromeCopy().outlineAndBacklinks} />}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => props.onOpenOutline?.()}
            >
              <ToneIcon name="panel-right" size={14} class="tint-ink-secondary" />
            </Button>
          </If>

          {/* Optional compact delete icon when caller requires direct testID handle */}
          <If when={Boolean(props.onDelete && props.deleteBtnTestID)}>
            <Button
              testID={props.deleteBtnTestID}
              accessibilityLabel={chromeCopy().delete}
              tooltip={<ToneTooltip label={chromeCopy().delete} />}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => props.onDelete?.()}
            >
              <ToneIcon name="x" size={13} class="tint-ink-tertiary" />
            </Button>
          </If>

          {/* More `•••` Popover Menu */}
          <Popover
            open={moreMenuOpen()}
            placement="bottom"
            align="end"
            offset={6}
            popupStyle={MOTION.popover}
            popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
            popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
            popupClass="w-[216px] rounded-[12px] bg-popover border border-border shadow-tone-m p-1.5 gap-0.5 flex-col"
            onOpenChange={({ open }) => moreMenuOpen.set(open)}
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
              <If when={Boolean(props.onOpenOutline)}>
                <Button
                  testID="chrome-more-outline"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    props.onOpenOutline?.();
                  }}
                >
                  <ToneIcon name="panel-right" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{chromeCopy().outlineAndBacklinks}</Text>
                </Button>
              </If>

              <If when={Boolean(props.onDuplicate)}>
                <Button
                  testID="chrome-more-duplicate"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    props.onDuplicate?.();
                  }}
                >
                  <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{chromeCopy().duplicate}</Text>
                </Button>
              </If>

              <If when={Boolean(props.onChangeCover)}>
                <Button
                  testID="chrome-more-random-cover"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    handleApplyRandomCover();
                  }}
                >
                  <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{chromeCopy().randomCover}</Text>
                </Button>
              </If>

              <Each of={props.extraMoreActions ?? []} key={(item) => item.id}>
                {(action) => (
                  <Button
                    testID={action().testID ?? `chrome-more-${action().id}`}
                    style={MOTION.hover}
                    class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                    onPress={() => {
                      moreMenuOpen.set(false);
                      action().onPress();
                    }}
                  >
                    <Text
                      class={`text-sm ${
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
                  testID="chrome-more-delete"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    props.onDelete?.();
                  }}
                >
                  <ToneIcon name="x" size={14} class="tint-destructive" />
                  <Text class="text-sm text-destructive">{chromeCopy().delete}</Text>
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
                    ? (resolvedCover() as Extract<ReturnType<typeof resolveCoverSource>, { kind: "preset" }>).preset.fallbackColor
                    : undefined,
              }}
              class="w-full h-full"
            >
              <Image
                testID="chrome-cover-image"
                src={
                  (resolvedCover() as Extract<ReturnType<typeof resolveCoverSource>, { kind: "preset" }>).asset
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
                    ? (resolvedCover() as Extract<ReturnType<typeof resolveCoverSource>, { kind: "gradient" }>).css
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
                  ? (resolvedCover() as Extract<ReturnType<typeof resolveCoverSource>, { kind: "image" }>).src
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

          {/* Top-right Notion dark glass action capsule: [ Change cover | Reposition | Remove ] */}
          <If when={Boolean(props.onChangeCover) && !repositioning()}>
            <View
              testID="chrome-cover-actions"
              style={{
                ...G2,
                ...MOTION.popover,
                position: "absolute",
                top: 12,
                right: 16,
                zIndex: 15,
                backgroundColor: "rgba(18, 18, 20, 0.68)",
                opacity: coverHovered() || coverPickerOpen() ? 1 : 0.01,
              }}
              class="flex-row items-center rounded-[8px] border border-white/15 overflow-hidden"
            >
              <CoverPickerPopover
                open={coverPickerOpen()}
                currentCoverUrl={props.coverUrl}
                align="end"
                onOpenChange={(open) => coverPickerOpen.set(open)}
                onSelectCover={(url, pos) => props.onChangeCover?.(url, pos)}
                trigger={
                  <Button
                    testID="chrome-change-cover-btn"
                    style={MOTION.hover}
                    class="px-2.5 py-1 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <Text class="text-xs font-medium text-white">{chromeCopy().changeCover}</Text>
                  </Button>
                }
              />

              <View class="w-[1px] h-3.5 bg-white/20" />

              <Button
                testID="chrome-reposition-cover-btn"
                style={MOTION.hover}
                class="px-2.5 py-1 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-ring"
                onPress={enterReposition}
              >
                <Text class="text-xs font-medium text-white">{chromeCopy().repositionCover}</Text>
              </Button>

              <View class="w-[1px] h-3.5 bg-white/20" />

              <Button
                testID="chrome-remove-cover-btn"
                style={MOTION.hover}
                class="px-2.5 py-1 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-ring"
                onPress={() => props.onChangeCover?.(null, 0.5)}
              >
                <Text class="text-xs font-medium text-white">{chromeCopy().removeCover}</Text>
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
                class="px-2 py-0.5 rounded-[5px] hover:bg-white/15"
                onPress={() => nudgePosition(-0.15)}
              >
                <Text class="text-xs text-white">{chromeCopy().repositionUp}</Text>
              </Button>
              <Button
                testID="chrome-reposition-center-btn"
                style={MOTION.hover}
                class="px-2 py-0.5 rounded-[5px] hover:bg-white/15"
                onPress={() => setExactPosition(0.5)}
              >
                <Text class="text-xs text-white">{chromeCopy().repositionCenter}</Text>
              </Button>
              <Button
                testID="chrome-reposition-down-btn"
                style={MOTION.hover}
                class="px-2 py-0.5 rounded-[5px] hover:bg-white/15"
                onPress={() => nudgePosition(0.15)}
              >
                <Text class="text-xs text-white">{chromeCopy().repositionDown}</Text>
              </Button>
              <View class="w-[1px] h-3.5 bg-white/20 mx-0.5" />
              <Button
                testID="chrome-reposition-done-btn"
                style={MOTION.hover}
                class="px-2.5 py-0.5 rounded-[5px] bg-white/20 hover:bg-white/30"
                onPress={finishReposition}
              >
                <Text class="text-xs font-medium text-white">{chromeCopy().repositionDone}</Text>
              </Button>
            </View>
          </If>
        </View>
      </If>

      {/* 3. Centered / Full-width Header Zone (Floating Icon + Hover Add Icon/Cover Strip + Title Slot) */}
      <View class={`w-full shrink-0 ${contentMaxClass()} self-center ${headerPadClass()}`}>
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
                    hasCover() ? "bg-background border border-border shadow-tone-s" : ""
                  }`}
                >
                  <ChromeIconView icon={props.icon} size={hasCover() ? 42 : 40} />
                </View>
              }
            >
              <IconPickerPopover
                open={iconPickerOpen()}
                currentIcon={props.icon}
                onOpenChange={(open) => iconPickerOpen.set(open)}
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
                        : "hover:bg-tint-field"
                    }`}
                  >
                    <ChromeIconView icon={props.icon} size={42} />
                  </Button>
                }
              />
            </If>
          </View>
        </If>

        {/* Restrained Add Icon / Add Cover action strip above title */}
        <If when={Boolean(props.onChangeIcon || props.onChangeCover)}>
          <View
            testID="chrome-hover-actions"
            class={`flex-row items-center gap-1 ${hasIcon() ? "pt-0.5 pb-1" : hasCover() ? "pt-3 pb-1" : "pt-5 pb-1"}`}
          >
            <If when={!hasIcon() && Boolean(props.onChangeIcon)}>
              <IconPickerPopover
                open={iconPickerOpen()}
                currentIcon={props.icon}
                onOpenChange={(open) => iconPickerOpen.set(open)}
                onSelect={(next) => props.onChangeIcon?.(next)}
                trigger={
                  <Button
                    testID="chrome-add-icon-btn"
                    style={MOTION.hover}
                    class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <Text class="text-xs text-ink-tertiary">☺</Text>
                    <Text class="text-xs text-ink-tertiary">{chromeCopy().addIcon}</Text>
                  </Button>
                }
              />
            </If>

            <If when={!hasCover() && Boolean(props.onChangeCover)}>
              <CoverPickerPopover
                open={coverPickerOpen()}
                currentCoverUrl={props.coverUrl}
                align="start"
                onOpenChange={(open) => coverPickerOpen.set(open)}
                onSelectCover={(url, pos) => props.onChangeCover?.(url, pos)}
                trigger={
                  <Button
                    testID="chrome-add-cover-btn"
                    style={MOTION.hover}
                    class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <Text class="text-xs text-ink-tertiary">🖼</Text>
                    <Text class="text-xs text-ink-tertiary">{chromeCopy().addCover}</Text>
                  </Button>
                }
              />

              <Button
                testID="chrome-quick-random-cover-btn"
                style={MOTION.hover}
                class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                onPress={handleApplyRandomCover}
              >
                <Text class="text-xs text-ink-tertiary">{chromeCopy().randomCover}</Text>
              </Button>
            </If>
          </View>
        </If>

        {/* Caller Title / Header Slot */}
        <If when={Boolean(props.headerSlot)}>{props.headerSlot}</If>
      </View>

      {/* 4. Body Canvas */}
      <View class="flex-1 overflow-hidden flex-col">{props.children}</View>
    </View>
  );
}
