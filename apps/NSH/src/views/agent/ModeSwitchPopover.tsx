/**
 * ModeSwitchPopover — Clean directional `<Popover placement="top">` in Composer toolbar
 * switching orthogonal `planMode` (`Plan`) and `permissionMode` (`ask` / `guarded` / `auto`),
 * requiring explicit `ToneDialog` confirmation before enabling `auto` (ZC-12).
 *
 * Strict invariants:
 * - Zero `onPress` on `<Popover>` trigger (`nsh-no-popover-trigger-onpress`).
 * - Direction-aware `directionalPopupClasses` + `onPosition` flip sync.
 * - Registers in `EscapeDismissStack` layer 2 and restores composer focus/selection on close.
 * - Zero Emoji, minimum `text-xs` (>=12px), fill-only surfaces, full zh/en bilingual copy.
 */
import { cleanup, type JSX, type Placement, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import {
  directionalPopupClasses,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  type ToneIconName,
  ToneSwitch,
  ToneTooltip,
} from "../../ui";

export type ExecutionPermissionMode = "ask" | "guarded" | "auto";

export const EXECUTION_PERMISSION_MODES: readonly ExecutionPermissionMode[] = [
  "ask",
  "guarded",
  "auto",
] as const;

export interface ModeSwitchPopoverProps {
  planMode: boolean;
  permissionMode: ExecutionPermissionMode;
  disabled?: boolean;
  /** Compact narrow-toolbar mode (icon-only trigger). */
  compact?: boolean;
  /** Optional controlled open state for shortcut-triggered opens. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** External request to open the `auto` confirmation dialog (e.g. from `⇧Tab` cycle). */
  confirmAutoOpen?: boolean;
  onDismissConfirmAuto?: () => void;
  onChangePlanMode: (enabled: boolean) => void;
  onChangePermissionMode: (mode: ExecutionPermissionMode) => void;
  onCloseRestoreFocus?: () => void;
  testIDPrefix?: string;
}

/** Cycles permission mode (`ask` -> `guarded` -> `auto` -> `ask`). */
export function nextExecutionPermissionMode(
  current: ExecutionPermissionMode,
): ExecutionPermissionMode {
  const idx = EXECUTION_PERMISSION_MODES.indexOf(current);
  if (idx < 0) return "ask";
  return EXECUTION_PERMISSION_MODES[(idx + 1) % EXECUTION_PERMISSION_MODES.length];
}

interface PermissionOptionMeta {
  mode: ExecutionPermissionMode;
  icon: ToneIconName;
  zhLabel: string;
  enLabel: string;
  zhShort: string;
  enShort: string;
  zhDesc: string;
  enDesc: string;
}

const PERMISSION_OPTIONS: readonly PermissionOptionMeta[] = [
  {
    mode: "ask",
    icon: "shield",
    zhLabel: "每次询问",
    enLabel: "Ask",
    zhShort: "询问",
    enShort: "Ask",
    zhDesc: "写入文件与终端命令均需人工确认",
    enDesc: "Confirm before file edits and shell commands",
  },
  {
    mode: "guarded",
    icon: "lock",
    zhLabel: "受控工作区",
    enLabel: "Guarded",
    zhShort: "受控",
    enShort: "Guarded",
    zhDesc: "工作区安全写入免重复确认，高危命令仍拦截",
    enDesc: "Allow scoped workspace edits; prompt on risky commands",
  },
  {
    mode: "auto",
    icon: "zap",
    zhLabel: "自动执行",
    enLabel: "Auto",
    zhShort: "自动",
    enShort: "Auto",
    zhDesc: "免人工确认直接执行写工具与命令（需确认开启）",
    enDesc: "Execute file edits and commands without confirmation",
  },
] as const;

export function ModeSwitchPopover(props: ModeSwitchPopoverProps): JSX.Element {
  const internalOpen = signal(false);
  const internalAutoDialogOpen = signal(false);
  const popupPlacement = signal<Placement>("top");

  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";

  const isOpen = () => (props.open !== undefined ? props.open : internalOpen());
  const setOpen = (next: boolean) => {
    const prev = isOpen();
    if (props.open === undefined) {
      internalOpen.set(next);
    }
    props.onOpenChange?.(next);
    if (prev && !next) {
      props.onCloseRestoreFocus?.();
    }
  };

  const isAutoConfirmOpen = () =>
    Boolean(props.confirmAutoOpen) || internalAutoDialogOpen();

  const closeAutoConfirm = () => {
    internalAutoDialogOpen.set(false);
    props.onDismissConfirmAuto?.();
    props.onCloseRestoreFocus?.();
  };

  const unregisterEsc = registerEscapeDismiss(
    2,
    () => {
      if (isAutoConfirmOpen()) {
        closeAutoConfirm();
        return true;
      }
      if (!isOpen()) return false;
      setOpen(false);
      return true;
    },
    `${prefix()}-mode-switch-popover`,
  );

  cleanup(() => {
    unregisterEsc();
  });

  const activeMeta = () =>
    PERMISSION_OPTIONS.find((opt) => opt.mode === props.permissionMode) ?? PERMISSION_OPTIONS[0];

  const triggerLabel = () => {
    const permText = isZh() ? activeMeta().zhShort : activeMeta().enShort;
    if (props.planMode) {
      return isZh() ? `计划 · ${permText}` : `Plan · ${permText}`;
    }
    return permText;
  };

  const triggerIcon = (): ToneIconName =>
    props.planMode ? "compass" : activeMeta().icon;

  const dirClasses = () => directionalPopupClasses(popupPlacement());

  const handleSelectMode = (mode: ExecutionPermissionMode) => {
    if (mode === "auto" && props.permissionMode !== "auto") {
      setOpen(false);
      internalAutoDialogOpen.set(true);
      return;
    }
    props.onChangePermissionMode(mode);
    setOpen(false);
  };

  const handleConfirmAuto = () => {
    internalAutoDialogOpen.set(false);
    props.onDismissConfirmAuto?.();
    props.onChangePermissionMode("auto");
    props.onCloseRestoreFocus?.();
  };

  return (
    <View class="shrink-0">
      <Popover
        open={isOpen()}
        placement="top"
        align="start"
        offset={8}
        closeOnEscape={true}
        closeOnPressOutside={true}
        popupStyle={resolveMotionStyle(MOTION.popover)}
        popupStartingClass={dirClasses().startingClass}
        popupEndingClass={dirClasses().endingClass}
        popupClass="w-[296px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
        onPosition={({ placement }) => popupPlacement.set(placement)}
        onOpenChange={({ open }) => {
          if (props.disabled && open) return;
          setOpen(open);
        }}
        trigger={
          <Button
            testID={`${prefix()}-mode-trigger`}
            disabled={props.disabled}
            selected={isOpen() || props.planMode || props.permissionMode === "auto"}
            accessibilityLabel={
              isZh() ? "切换执行模式与权限" : "Switch execution and permission mode"
            }
            tooltip={
              <ToneTooltip
                label={isZh() ? "执行模式与权限" : "Execution & permission mode"}
                shortcut="⇧Tab"
                placement="top"
              />
            }
            style={resolveMotionStyle(MOTION.press)}
            class={`h-7 rounded-[12px] active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
              props.compact ? "px-2" : "px-2.5"
            } ${
              props.permissionMode === "auto"
                ? "bg-tint-strong hover:bg-tint-strong"
                : props.planMode || isOpen()
                  ? "bg-tint-field hover:bg-tint-strong"
                  : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon
              name={triggerIcon()}
              size={13}
              class={
                props.permissionMode === "auto"
                  ? "tint-attention shrink-0"
                  : props.planMode
                    ? "tint-foreground shrink-0"
                    : "tint-ink-secondary shrink-0"
              }
            />
            <If when={!props.compact}>
              <Text
                testID={`${prefix()}-mode-label`}
                class={`text-xs font-medium shrink-0 ${
                  props.permissionMode === "auto"
                    ? "text-attention"
                    : props.planMode
                      ? "text-foreground"
                      : "text-ink-secondary"
                }`}
              >
                {triggerLabel()}
              </Text>
            </If>
          </Button>
        }
      >
        <View testID={`${prefix()}-mode-popover`} class="gap-1.5">
          {/* Orthogonal Plan Mode Toggle */}
          <View
            testID={`${prefix()}-mode-plan-row`}
            style={G2}
            class="px-2.5 py-2 rounded-[10px] bg-tint-field flex-row items-center justify-between gap-2.5"
          >
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <ToneIcon name="compass" size={14} class="tint-foreground shrink-0" />
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-xs font-medium text-foreground">
                  {isZh() ? "计划模式 (Plan)" : "Plan Mode"}
                </Text>
                <Text class="text-xs text-ink-tertiary">
                  {isZh()
                    ? "仅只读分析与规划，禁止写入与执行命令"
                    : "Read-only planning; blocks writes and shell"}
                </Text>
              </View>
            </View>
            <ToneSwitch
              size="sm"
              checked={props.planMode}
              accessibilityLabel={isZh() ? "切换计划模式" : "Toggle Plan mode"}
              testID={`${prefix()}-mode-plan-switch`}
              onChange={(checked) => props.onChangePlanMode(checked)}
            />
          </View>

          <View class="h-[1px] bg-border mx-1" />

          {/* Execution Permission Modes */}
          <View class="gap-0.5">
            <View class="px-2 py-0.5">
              <Text class="text-xs font-medium text-ink-tertiary">
                {isZh() ? "执行权限策略" : "Permission Policy"}
              </Text>
            </View>

            <Each of={PERMISSION_OPTIONS} key={(opt) => opt.mode}>
              {(opt) => {
                const isSelected = () => props.permissionMode === opt().mode;
                const isAuto = () => opt().mode === "auto";
                return (
                  <Button
                    testID={`${prefix()}-mode-opt-${opt().mode}`}
                    selected={isSelected()}
                    accessibilityLabel={isZh() ? opt().zhLabel : opt().enLabel}
                    style={resolveMotionStyle(MOTION.hover)}
                    onPress={() => handleSelectMode(opt().mode)}
                    class={`w-full px-2.5 py-2 rounded-[8px] flex-row items-start justify-between gap-2 focus-visible:outline-2 focus-visible:outline-ring ${
                      isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-start gap-2 flex-1 min-w-0">
                      <ToneIcon
                        name={opt().icon}
                        size={14}
                        class={`mt-0.5 shrink-0 ${
                          isAuto() ? "tint-attention" : "tint-ink-secondary"
                        }`}
                      />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <Text class="text-xs font-medium text-foreground">
                            {isZh() ? opt().zhLabel : opt().enLabel}
                          </Text>
                          <If when={isAuto()}>
                            <ToneBadge
                              label={isZh() ? "高权限" : "Elevated"}
                              tone="warning"
                            />
                          </If>
                        </View>
                        <Text class="text-xs text-ink-tertiary">
                          {isZh() ? opt().zhDesc : opt().enDesc}
                        </Text>
                      </View>
                    </View>
                    <If when={isSelected()}>
                      <ToneIcon name="check" size={14} class="tint-foreground mt-0.5 shrink-0" />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>

          <View class="h-[1px] bg-border mx-1" />

          {/* Shortcut Hint Footer */}
          <View class="px-2 py-0.5 flex-row items-center justify-between gap-2">
            <Text class="text-xs text-ink-tertiary">
              {isZh() ? "快捷键切换权限" : "Cycle permission"}
            </Text>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              ⇧Tab · ⌃⇧M
            </Text>
          </View>
        </View>
      </Popover>

      {/* Mandatory ToneDialog Confirmation before switching to Auto mode */}
      <ToneDialog
        open={isAutoConfirmOpen()}
        role="alertdialog"
        testID={`${prefix()}-mode-auto-dialog`}
        title={isZh() ? "确认开启自动执行模式？" : "Enable Auto-Execute Mode?"}
        description={
          isZh()
            ? "自动执行模式下，Agent 将跳过人工确认直接修改工作区文件并运行终端命令。请确保已在可信仓库中运行并随时可撤销。"
            : "In Auto mode, the agent will modify workspace files and run shell commands without asking for confirmation. Continue only in trusted repositories."
        }
        onClose={closeAutoConfirm}
        footer={
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              label={isZh() ? "取消" : "Cancel"}
              testID={`${prefix()}-mode-auto-cancel`}
              onPress={closeAutoConfirm}
            />
            <ToneButton
              variant="danger"
              size="sm"
              label={isZh() ? "开启自动执行" : "Enable Auto"}
              testID={`${prefix()}-mode-auto-confirm`}
              onPress={handleConfirmAuto}
            />
          </View>
        }
      />
    </View>
  );
}
