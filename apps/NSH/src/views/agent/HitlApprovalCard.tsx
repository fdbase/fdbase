/**
 * HitlApprovalCard — Unified HITL permission & server write-tool approval card
 * shared across `ChatStreamPane` (`core.chat`) and `BotsStreamPane`/`MessageRichBlocks` (`core.bots`) (ZC-05).
 * - Supports `1` (approve), `2` (allow_workspace), `3` (reject) quick keyboard approval when pending.
 * - Supports optional IME-guarded rejection reason input forwarding `note` to `onDecision`.
 * - Live-Only entrance motion (`isLive`) prevents recycled inverted `<List>` cards from replaying animations.
 * - Adaptive padding + `flex-wrap justify-end` prevents clipping at `{ en, 16px, 760px }`.
 */
import { effect, type JSX, keymap, signal, Text, View } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import { ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import { createMessageEnterMotion, G2 } from "./motionPresets";

export interface HitlApprovalCardProps {
  approvalId: string;
  title: string;
  detail?: string;
  riskLevel?: "low" | "medium" | "high";
  status?: "pending" | "approved" | "rejected";
  isLive?: boolean;
  onDecision: (decision: "approve" | "allow_workspace" | "reject", note?: string) => void;
  /** Optional concise tool identifier rendered beside title. */
  toolCode?: string | null;
  /** Optional submitting busy state (disables double clicks). */
  submitting?: boolean;
  /** Optional inline submission error. */
  error?: string | null;
  /** Whether to show the `Allow in Workspace` button (default `true`). */
  showAllowWorkspace?: boolean;
  /** Trust Ceiling (ADR-0008 §4.3): strips `allow_workspace` / permanent allow when held. */
  allowAlwaysStripped?: boolean;
  /** Enable `1`/`2`/`3` quick keyboard shortcuts while pending (default `true`). */
  enableShortcuts?: boolean;
  /** Custom settled status badge label override. */
  settledLabel?: string;
  testID?: string;
  approveTestID?: string;
  allowWorkspaceTestID?: string;
  rejectTestID?: string;
}

export function HitlApprovalCard(props: HitlApprovalCardProps): JSX.Element {
  const denyNoteOpen = signal(false);
  const denyNote = signal("");
  const submittingDecision = signal<"approve" | "allow_workspace" | "reject" | null>(null);

  const motion = createMessageEnterMotion(Boolean(props.isLive));

  const status = () => props.status ?? "pending";
  const isPending = () => status() === "pending";
  const isSubmitting = () => Boolean(props.submitting) || submittingDecision() !== null;
  const showWorkspaceBtn = () =>
    props.showAllowWorkspace !== false && !props.allowAlwaysStripped;

  const dispatchDecision = async (
    decision: "approve" | "allow_workspace" | "reject",
    note?: string,
  ) => {
    if (!isPending() || isSubmitting()) return;
    submittingDecision.set(decision);
    try {
      const cleanNote = note?.trim() ? note.trim() : undefined;
      await Promise.resolve(props.onDecision(decision, cleanNote));
      denyNoteOpen.set(false);
      denyNote.set("");
    } finally {
      submittingDecision.set(null);
    }
  };

  effect(() => {
    if (!isPending() || isSubmitting() || props.enableShortcuts === false) {
      return undefined;
    }
    const bindings: Record<string, () => void> = {
      "1": () => {
        void dispatchDecision("approve");
      },
      "3": () => {
        if (denyNoteOpen()) {
          void dispatchDecision("reject", denyNote());
        } else {
          void dispatchDecision("reject");
        }
      },
    };
    if (showWorkspaceBtn()) {
      bindings["2"] = () => {
        void dispatchDecision("allow_workspace");
      };
    }
    const unbind = keymap.bind(bindings, { when: "notEditing" });
    return () => {
      unbind();
    };
  });

  const dotClass = () => {
    if (status() === "approved") return "bg-added";
    if (status() === "rejected") return "bg-destructive";
    if (props.riskLevel === "high") return "bg-destructive";
    return "bg-warning";
  };

  const badgeLabel = () => {
    if (props.settledLabel) return props.settledLabel;
    if (status() === "approved") return t("agent.approval.approved");
    if (status() === "rejected") return t("agent.approval.rejected");
    return t("agent.approval.pending");
  };

  const badgeTone = (): "warning" | "neutral" | "danger" => {
    if (isPending()) {
      return props.riskLevel === "high" ? "danger" : "warning";
    }
    return "neutral";
  };

  const normalizedDetail = () => {
    const raw = (props.detail ?? "").trim();
    if (!raw || raw === "{}" || raw === "[]") return "";
    return raw;
  };

  const settledLineText = () => {
    const isEn = resolvedLocale() === "en";
    const prefix =
      props.settledLabel ??
      (status() === "approved"
        ? isEn
          ? "Allowed"
          : "已允许"
        : isEn
          ? "Denied"
          : "已拒绝");
    return `${prefix} · ${props.title}`;
  };

  return (
    <If
      when={isPending() || isSubmitting()}
      else={
        <View
          testID={props.testID ?? `hitl-card-${props.approvalId}`}
          class="w-full py-1 px-2 rounded-sm bg-tint-field/60 flex-row items-center gap-1.5"
        >
          <ToneIcon
            name={status() === "approved" ? "check" : "x"}
            size={12}
            class={status() === "approved" ? "tint-ink-tertiary shrink-0" : "tint-destructive shrink-0"}
          />
          <Text
            testID={`hitl-settled-line-${props.approvalId}`}
            class="text-sm text-ink-tertiary truncate flex-1"
          >
            {settledLineText()}
          </Text>
          <If when={Boolean(props.toolCode)}>
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">
              {props.toolCode ?? ""}
            </Text>
          </If>
        </View>
      }
    >
    <View
      testID={props.testID ?? `hitl-card-${props.approvalId}`}
      style={{ ...G2, ...motion.style }}
      class="w-full rounded-lg bg-panel border border-outline p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0 overflow-hidden">
          <View class={`w-2 h-2 rounded-full shrink-0 ${dotClass()}`} />
          <Text class="text-base font-medium text-foreground truncate min-w-0 shrink">
            {props.title}
          </Text>
          <If when={Boolean(props.toolCode)}>
            <Text class="text-xs font-mono text-ink-tertiary truncate min-w-0 shrink">
              {props.toolCode ?? ""}
            </Text>
          </If>
        </View>
        <View class="shrink-0">
          <ToneBadge label={badgeLabel()} tone={badgeTone()} />
        </View>
      </View>

      <If when={Boolean(normalizedDetail())}>
        <View style={G2} class="rounded-md bg-code-bg px-3 py-2">
          <Text class="text-xs font-mono text-foreground">{normalizedDetail()}</Text>
        </View>
      </If>

      <If when={Boolean(props.error)}>
        <Text class="text-sm text-destructive">{props.error}</Text>
      </If>

      <If when={isPending() && denyNoteOpen()}>
        <View class="gap-1.5">
          <ToneInput
            value={denyNote()}
            autoFocus={true}
            placeholder={t("agent.perm.denyReasonPlaceholder")}
            accessibilityLabel={t("agent.perm.denyWithReason")}
            testID={`hitl-deny-note-${props.approvalId}`}
            onChange={(val) => denyNote.set(val)}
            onSubmit={() => {
              void dispatchDecision("reject", denyNote());
            }}
          />
        </View>
      </If>

      <If when={isPending() || isSubmitting()}>
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <If when={props.enableShortcuts !== false}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {t("agent.perm.shortcutHints")}
            </Text>
          </If>

          <View class="flex-row items-center justify-end gap-2 flex-wrap ml-auto">
            <If
              when={!denyNoteOpen()}
              else={
                <ToneButton
                  variant="danger"
                  size="sm"
                  label={t("agent.perm.denyWithReason")}
                  busy={submittingDecision() === "reject"}
                  disabled={isSubmitting()}
                  class="shrink-0"
                  testID={props.rejectTestID ?? `hitl-deny-${props.approvalId}`}
                  onPress={() => void dispatchDecision("reject", denyNote())}
                />
              }
            >
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("agent.perm.deny")}
                busy={submittingDecision() === "reject"}
                disabled={isSubmitting()}
                class="shrink-0"
                testID={props.rejectTestID ?? `hitl-deny-${props.approvalId}`}
                onPress={() => void dispatchDecision("reject")}
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("agent.perm.denyWithReason")}
                disabled={isSubmitting()}
                class="shrink-0"
                testID={`hitl-deny-reason-toggle-${props.approvalId}`}
                onPress={() => denyNoteOpen.set(true)}
              />
            </If>

            <If when={showWorkspaceBtn()}>
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("agent.perm.allowWorkspace")}
                busy={submittingDecision() === "allow_workspace"}
                disabled={isSubmitting()}
                class="shrink-0"
                testID={props.allowWorkspaceTestID ?? `hitl-workspace-${props.approvalId}`}
                onPress={() => void dispatchDecision("allow_workspace")}
              />
            </If>

            <ToneButton
              variant="primary"
              size="sm"
              label={t("agent.perm.allowOnce")}
              busy={
                submittingDecision() === "approve" ||
                (Boolean(props.submitting) && submittingDecision() === null)
              }
              disabled={isSubmitting()}
              class="shrink-0"
              testID={props.approveTestID ?? `hitl-once-${props.approvalId}`}
              onPress={() => void dispatchDecision("approve")}
            />
          </View>
        </View>
      </If>
    </View>
    </If>
  );
}
