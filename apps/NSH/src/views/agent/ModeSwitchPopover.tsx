/**
 * ModeSwitchPopover — Native `<TonePopover>` switcher for the 4 orthogonal execution
 * permission modes (`plan` / `ask` / `guarded` / `auto`) with explicit Plan read-only
 * badge and `<ToneDialog>` safety confirmation before enabling `auto` mode (ZC-12).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ExecutionPermissionMode } from "../../lib/types";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  type ToneIconName,
  TonePopover,
  TonePopoverContent,
} from "../../ui";
import { composerLocaleText } from "./composerDraftStore";

export const EXECUTION_PERMISSION_MODES: readonly ExecutionPermissionMode[] = [
  "plan",
  "ask",
  "guarded",
  "auto",
] as const;

export interface ModeSwitchPopoverProps {
  mode: ExecutionPermissionMode;
  onChange: (mode: ExecutionPermissionMode) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Compact mode hides text label on narrow toolbars while keeping `aria-label`. */
  compact?: boolean;
  /** Test/override option to bypass the Auto confirmation dialog (default `false`). */
  skipAutoConfirm?: boolean;
  testIDPrefix?: string;
}

interface ModeSpec {
  mode: ExecutionPermissionMode;
  shortLabel: () => string;
  title: () => string;
  description: () => string;
  icon: ToneIconName;
  badge?: () => { label: string; tone: "neutral" | "accent" | "warning" };
}

export function getPermissionModeShortLabel(mode: ExecutionPermissionMode): string {
  switch (mode) {
    case "plan":
      return "Plan";
    case "ask":
      return "Ask";
    case "guarded":
      return "Guarded";
    case "auto":
      return "Auto";
  }
}

export function cycleSafePermissionMode(
  current: ExecutionPermissionMode,
): ExecutionPermissionMode {
  switch (current) {
    case "plan":
      return "ask";
    case "ask":
      return "guarded";
    case "guarded":
      return "plan";
    case "auto":
      return "guarded";
  }
}

const MODE_SPECS: readonly ModeSpec[] = [
  {
    mode: "plan",
    shortLabel: () => "Plan",
    title: () => t("settings.permissions.mode.plan"),
    description: () => t("settings.permissions.mode.planDesc"),
    icon: "compass",
    badge: () => ({
      label: composerLocaleText("只读不写盘", "Read-only"),
      tone: "accent",
    }),
  },
  {
    mode: "ask",
    shortLabel: () => "Ask",
    title: () => t("settings.permissions.mode.ask"),
    description: () => t("settings.permissions.mode.askDesc"),
    icon: "shield",
  },
  {
    mode: "guarded",
    shortLabel: () => "Guarded",
    title: () => t("settings.permissions.mode.guarded"),
    description: () => t("settings.permissions.mode.guardedDesc"),
    icon: "lock",
  },
  {
    mode: "auto",
    shortLabel: () => "Auto",
    title: () => t("settings.permissions.mode.auto"),
    description: () => t("settings.permissions.mode.autoDesc"),
    icon: "zap",
    badge: () => ({
      label: composerLocaleText("自动放行", "Auto-approve"),
      tone: "warning",
    }),
  },
];

export function ModeSwitchPopover(props: ModeSwitchPopoverProps): JSX.Element {
  const internalOpen = signal(false);
  const autoConfirmOpen = signal(false);

  const prefix = () => props.testIDPrefix ?? "composer";
  const isOpen = () => (props.open !== undefined ? props.open : internalOpen());
  const setOpen = (next: boolean) => {
    if (props.open === undefined) internalOpen.set(next);
    props.onOpenChange?.(next);
  };

  const activeSpec = () =>
    MODE_SPECS.find((item) => item.mode === props.mode) ?? MODE_SPECS[2];

  const handlePickMode = (nextMode: ExecutionPermissionMode) => {
    setOpen(false);
    if (nextMode === props.mode) return;
    if (nextMode === "auto" && !props.skipAutoConfirm) {
      autoConfirmOpen.set(true);
      return;
    }
    props.onChange(nextMode);
  };

  return (
    <View class="shrink-0">
      <TonePopover
        open={isOpen()}
        placement="top"
        align="start"
        offset={6}
        accessibilityLabel={t("agent.composer.permissionModeA11y")}
        popupClass="w-[300px]"
        onOpenChange={({ open }) => setOpen(open)}
        trigger={
          <Button
            testID={`${prefix()}-mode-trigger`}
            accessibilityLabel={t("agent.perm.modeBadge", {
              mode: getPermissionModeShortLabel(props.mode),
            })}
            style={resolveMotionStyle(MOTION.press)}
            class={`h-7 px-2 rounded-md active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 ${
              props.mode === "plan" || props.mode === "auto"
                ? "bg-tint-field hover:bg-tint-strong"
                : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon
              name={activeSpec().icon}
              size={13}
              class={
                props.mode === "plan"
                  ? "tint-cobalt"
                  : props.mode === "auto"
                    ? "tint-attention"
                    : "tint-ink-secondary"
              }
            />
            <If when={!props.compact}>
              <Text
                testID={`${prefix()}-mode-label`}
                class={`text-xs font-medium ${
                  props.mode === "plan"
                    ? "text-cobalt"
                    : props.mode === "auto"
                      ? "text-attention"
                      : "text-foreground"
                }`}
              >
                {activeSpec().shortLabel()}
              </Text>
            </If>
          </Button>
        }
      >
        <TonePopoverContent testID={`${prefix()}-mode-popover`} class="gap-1">
          <View class="px-2 py-1 flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-ink-tertiary">
              {t("settings.permissions.modeLabel")}
            </Text>
            <Text class="text-xs text-ink-tertiary font-mono">⇧Tab</Text>
          </View>

          <Each of={[...MODE_SPECS]} key={(item) => item.mode}>
            {(spec) => {
              const selected = () => props.mode === spec().mode;
              const badge = () => spec().badge?.();
              return (
                <Button
                  testID={`${prefix()}-mode-opt-${spec().mode}`}
                  selected={selected()}
                  style={resolveMotionStyle(MOTION.hover)}
                  onPress={() => handlePickMode(spec().mode)}
                  class={`w-full px-2.5 py-2 rounded-sm flex-row items-start justify-between gap-2 ${
                    selected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-start gap-2 flex-1 min-w-0">
                    <View class="pt-0.5 shrink-0">
                      <ToneIcon
                        name={spec().icon}
                        size={14}
                        class={
                          spec().mode === "plan"
                            ? "tint-cobalt"
                            : spec().mode === "auto"
                              ? "tint-attention"
                              : "tint-ink-secondary"
                        }
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5 items-start">
                      <View class="flex-row items-center gap-1.5 flex-wrap">
                        <Text class="text-sm font-medium text-foreground">{spec().title()}</Text>
                        <If when={Boolean(badge())}>
                          <ToneBadge
                            label={badge()?.label ?? ""}
                            tone={badge()?.tone ?? "neutral"}
                          />
                        </If>
                      </View>
                      <Text class="text-xs text-ink-secondary">{spec().description()}</Text>
                    </View>
                  </View>
                  <If when={selected()}>
                    <View class="pt-0.5 shrink-0">
                      <ToneIcon name="check" size={14} class="tint-foreground" />
                    </View>
                  </If>
                </Button>
              );
            }}
          </Each>
        </TonePopoverContent>
      </TonePopover>

      {/* Auto Mode Irreversible-Risk Safety Confirmation Dialog (ZC-12) */}
      <ToneDialog
        testID={`${prefix()}-mode-auto-dialog`}
        open={autoConfirmOpen()}
        role="alertdialog"
        title={composerLocaleText("切换至 Auto 受限自动模式？", "Switch to Auto permission mode?")}
        description={composerLocaleText(
          "Auto 模式将在已授权工作区与沙箱边界内自动放行常规文件修改和命令执行，不再逐项弹窗确认。你可以随时切回 Plan 或 Ask 模式。",
          "Auto mode automatically approves routine edits and commands inside trusted directories and sandbox boundaries without prompting each step. You can switch back to Plan or Ask anytime.",
        )}
        onClose={() => autoConfirmOpen.set(false)}
        footer={
          <View style={G2} class="flex-row items-center gap-2">
            <ToneButton
              testID={`${prefix()}-mode-auto-cancel`}
              variant="secondary"
              size="sm"
              label={t("common.cancel")}
              onPress={() => autoConfirmOpen.set(false)}
            />
            <ToneButton
              testID={`${prefix()}-mode-auto-confirm`}
              variant="primary"
              size="sm"
              label={composerLocaleText("确认启用 Auto", "Enable Auto")}
              onPress={() => {
                autoConfirmOpen.set(false);
                props.onChange("auto");
              }}
            />
          </View>
        }
      />
    </View>
  );
}
