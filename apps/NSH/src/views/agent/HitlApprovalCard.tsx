/**
 * HitlApprovalCard — Unified Human-in-the-Loop approval card (`ZC-05` & `ZC-14` & `ZC-25`).
 *
 * Shared by BOTH local Harness permission requests (`PendingPermissionRequest`) and
 * server / Bots write-tool approvals (`ApprovalItem`):
 * - Semantic command / file preview (`<FileTypeIcon>` / monospace command card)
 * - IME-safe optional rejection reason input (`<ToneInput onCommittedChange>`)
 * - Keyboard fast-approval hotkeys (`1` / `2` / `3` via `keymap.bind(..., { when: "notEditing" })`
 *   and `Esc` via `EscapeDismissStack`)
 * - Width-locked busy buttons, narrow-screen safe `flex-wrap justify-end` layout
 * - Live-only entrance motion gated by `isLive` (zero replay in `<List inverted>`)
 * - Approvals NEVER auto-continue.
 */
import { cleanup, effect, type JSX, keymap, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type { ApprovalItem } from "../../lib/types";
import { FileTypeIcon, ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import type { PendingPermissionRequest } from "./edgeEventReducer";
import {
  AGENT_MOTION,
  createMessageEnterMotion,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import { formatApprovalPresentation } from "./zcodeChatModel";

export type HitlDecision = "approve_once" | "allow_workspace" | "deny";

export type HitlApprovalStatus =
  | "pending"
  | "submitting"
  | "approve_once"
  | "allow_workspace"
  | "approved"
  | "rejected"
  | "deny";

export interface HitlApprovalItem {
  id: string;
  kind: "harness" | "server";
  title: string;
  toolName?: string | null;
  payloadPreview?: string | null;
  command?: string | null;
  filePath?: string | null;
  riskLevel?: "low" | "medium" | "high";
  status: HitlApprovalStatus;
  error?: string | null;
}

export interface HitlApprovalCardProps {
  item: HitlApprovalItem;
  /** Gates entrance animation so history / recycled `<List inverted>` rows never replay. */
  isLive?: boolean;
  /** Enables `1/2/3` and `Esc` fast approval hotkeys while pending (default `true`). */
  enableHotkeys?: boolean;
  /** Receives unified decision plus optional rejection reason. */
  onDecide: (decision: HitlDecision, reason?: string) => void | Promise<void>;
  testIDPrefix?: string;
}

export function fromServerApproval(approval: ApprovalItem): HitlApprovalItem {
  return {
    id: approval.id,
    kind: "server",
    title: approval.title,
    toolName: approval.tool_name,
    payloadPreview: approval.payload_preview,
    riskLevel: approval.risk_level,
    status: approval.status,
  };
}

export function fromHarnessPermission(req: PendingPermissionRequest): HitlApprovalItem {
  return {
    id: req.requestId,
    kind: "harness",
    title: req.title,
    toolName: req.toolName,
    payloadPreview: req.payloadPreview,
    riskLevel: req.riskLevel,
    status: req.status,
    error: req.error,
  };
}

function isCommandLike(toolName?: string | null, preview?: string | null): boolean {
  const name = (toolName ?? "").toLowerCase();
  if (/(exec|shell|bash|terminal|command|run)/i.test(name)) return true;
  const text = (preview ?? "").trim();
  return text.startsWith("$ ") || text.startsWith("git ") || text.startsWith("npm ");
}

function extractFilePathHint(item: HitlApprovalItem): string | null {
  if (item.filePath && item.filePath.trim()) return item.filePath.trim();
  const preview = (item.payloadPreview ?? "").trim();
  const match = /(?:^|\s)((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)\b/.exec(preview);
  return match ? match[1] : null;
}

export function HitlApprovalCard(props: HitlApprovalCardProps): JSX.Element {
  const localSubmitting = signal<HitlDecision | null>(null);
  const rejectReasonOpen = signal(false);
  const rejectReasonDraft = signal("");
  const rejectReasonCommitted = signal("");
  const motion = createMessageEnterMotion(Boolean(props.isLive));

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? `hitl-card-${props.item.id}`;
  const isPending = () => props.item.status === "pending";
  const isSubmitting = () => props.item.status === "submitting" || localSubmitting() !== null;
  const isActionable = () => isPending() || isSubmitting();
  const isHarness = () => props.item.kind === "harness";

  const presentation = () =>
    formatApprovalPresentation({
      title: props.item.title,
      toolName: props.item.toolName,
      payloadPreview: props.item.payloadPreview,
      locale: resolvedLocale(),
    });

  const commandText = () => {
    if (props.item.command && props.item.command.trim()) return props.item.command.trim();
    if (isCommandLike(props.item.toolName, presentation().payloadPreview)) {
      return presentation().payloadPreview;
    }
    return "";
  };

  const filePathHint = () =>
    commandText() ? null : extractFilePathHint(props.item);

  const settledBadge = (): { label: string; tone: "neutral" | "warning" | "success" | "danger" } => {
    const s = props.item.status;
    if (s === "pending" || s === "submitting") {
      return { label: t("agent.approval.pending"), tone: "warning" };
    }
    if (s === "approve_once") {
      return { label: t("agent.perm.approvedOnce"), tone: "success" };
    }
    if (s === "allow_workspace") {
      return { label: t("agent.perm.allowedWorkspace"), tone: "success" };
    }
    if (s === "approved") {
      return { label: t("agent.approval.approved"), tone: "success" };
    }
    if (s === "rejected" || s === "deny") {
      return {
        label: s === "deny" ? t("agent.perm.denied") : t("agent.approval.rejected"),
        tone: "danger",
      };
    }
    return { label: t("agent.approval.pending"), tone: "neutral" };
  };

  const statusDotClass = (): string => {
    const s = props.item.status;
    if (s === "pending" || s === "submitting") return "bg-warning";
    if (s === "rejected" || s === "deny") return "bg-destructive";
    return "bg-added";
  };

  const submitDecision = async (decision: HitlDecision) => {
    if (isSubmitting() || !isPending()) return;
    localSubmitting.set(decision);
    try {
      const reason =
        decision === "deny"
          ? (rejectReasonCommitted().trim() || rejectReasonDraft().trim() || undefined)
          : undefined;
      await Promise.resolve(props.onDecide(decision, reason));
    } finally {
      localSubmitting.set(null);
    }
  };

  let unbindKeys: (() => void) | null = null;
  let unregisterEsc: (() => void) | null = null;

  const clearBindings = () => {
    if (unbindKeys) {
      unbindKeys();
      unbindKeys = null;
    }
    if (unregisterEsc) {
      unregisterEsc();
      unregisterEsc = null;
    }
  };

  effect(() => {
    clearBindings();
    const active = isPending() && !isSubmitting() && props.enableHotkeys !== false;
    if (!active) return;

    const bindings: Record<string, () => void> = {
      "1": () => {
        void submitDecision("approve_once");
      },
      "3": () => {
        void submitDecision("deny");
      },
    };
    if (isHarness()) {
      bindings["2"] = () => {
        void submitDecision("allow_workspace");
      };
    } else {
      bindings["2"] = () => {
        void submitDecision("deny");
      };
    }

    try {
      unbindKeys = keymap.bind(bindings, { when: "notEditing" });
    } catch {
      unbindKeys = null;
    }

    unregisterEsc = registerEscapeDismiss(
      2,
      () => {
        if (!isPending() || isSubmitting()) return false;
        if (rejectReasonOpen()) {
          rejectReasonOpen.set(false);
          return true;
        }
        void submitDecision("deny");
        return true;
      },
      `hitl-esc-${props.item.id}`,
    );
  });

  cleanup(() => {
    clearBindings();
  });

  const allowOnceLabel = () =>
    isHarness() ? t("agent.perm.allowOnce") : t("agent.approval.approve");
  const allowWorkspaceLabel = () => t("agent.perm.allowWorkspace");
  const denyLabel = () => t("agent.perm.deny");
  const reasonToggleLabel = () =>
    rejectReasonOpen()
      ? isEn()
        ? "Hide note"
        : "收起理由"
      : isEn()
        ? "Add rejection note"
        : "填写拒绝理由";

  return (
    <View
      testID={prefix()}
      style={{ ...G2, ...motion.style }}
      class="w-full rounded-xl bg-panel border border-outline p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2 flex-wrap">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View class={`w-2 h-2 rounded-full shrink-0 ${statusDotClass()}`} />
          <Text class="text-sm font-medium text-foreground truncate flex-1 min-w-0">
            {presentation().title}
          </Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={props.item.riskLevel === "high"}>
            <ToneBadge
              label={isEn() ? "High risk" : "高风险"}
              tone="danger"
            />
          </If>
          <ToneBadge label={settledBadge().label} tone={settledBadge().tone} />
        </View>
      </View>

      <If when={Boolean(commandText())}>
        <View
          testID={`${prefix()}-command-preview`}
          style={G2}
          class="rounded-md bg-code-bg px-3 py-2 flex-row items-start gap-2"
        >
          <ToneIcon name="terminal" size={14} class="tint-ink-tertiary shrink-0 mt-0.5" />
          <Text
            style={{
              fontSize: typographyPrefs().codeFontSize,
              fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
            }}
            class="text-xs font-mono text-foreground flex-1"
          >
            {commandText()}
          </Text>
        </View>
      </If>

      <If when={!commandText() && Boolean(filePathHint())}>
        <View
          testID={`${prefix()}-file-preview`}
          style={G2}
          class="rounded-md bg-surface px-3 py-2 flex-row items-center gap-2"
        >
          <FileTypeIcon name={filePathHint() ?? ""} size={15} />
          <Text class="text-xs font-mono text-foreground truncate flex-1">
            {filePathHint() ?? ""}
          </Text>
        </View>
      </If>

      <If when={!commandText() && Boolean(presentation().payloadPreview)}>
        <View style={G2} class="rounded-md bg-surface px-3 py-2">
          <Text class="text-xs text-ink-secondary leading-relaxed">
            {presentation().payloadPreview}
          </Text>
        </View>
      </If>

      <If when={Boolean(props.item.error)}>
        <Text class="text-xs text-destructive">{props.item.error ?? ""}</Text>
      </If>

      <If when={isActionable()}>
        <View class="gap-2">
          <If when={rejectReasonOpen()}>
            <ToneInput
              value={rejectReasonDraft()}
              placeholder={
                isEn()
                  ? "Optional reason or guidance when rejecting…"
                  : "可选：说明拒绝理由或调整建议…"
              }
              accessibilityLabel={
                isEn() ? "Rejection reason" : "拒绝理由"
              }
              testID={`${prefix()}-reject-reason`}
              onChange={(val) => rejectReasonDraft.set(val)}
              onCommittedChange={(val) => rejectReasonCommitted.set(val)}
              onSubmit={() => {
                void submitDecision("deny");
              }}
            />
          </If>

          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <Button
              testID={`${prefix()}-reason-toggle`}
              disabled={isSubmitting()}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() => rejectReasonOpen.update((v) => !v)}
              class="px-2 py-1 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center gap-1 shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ToneIcon name="pencil" size={12} class="tint-ink-tertiary shrink-0" />
              <Text class="text-xs text-ink-secondary">{reasonToggleLabel()}</Text>
            </Button>

            <View class="flex-row items-center justify-end gap-2 flex-wrap">
              <ToneButton
                variant="ghost"
                size="sm"
                label={denyLabel()}
                disabled={isSubmitting()}
                busy={localSubmitting() === "deny"}
                class="shrink-0 px-3"
                testID={`hitl-deny-${props.item.id}`}
                onPress={() => void submitDecision("deny")}
              />
              <If when={isHarness()}>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={allowWorkspaceLabel()}
                  disabled={isSubmitting()}
                  busy={localSubmitting() === "allow_workspace"}
                  class="shrink-0 px-3"
                  testID={`hitl-workspace-${props.item.id}`}
                  onPress={() => void submitDecision("allow_workspace")}
                />
              </If>
              <ToneButton
                variant="primary"
                size="sm"
                label={allowOnceLabel()}
                disabled={isSubmitting()}
                busy={localSubmitting() === "approve_once" || props.item.status === "submitting"}
                class="shrink-0 px-3"
                testID={`hitl-once-${props.item.id}`}
                onPress={() => void submitDecision("approve_once")}
              />
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
