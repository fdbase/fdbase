/**
 * NotificationPopover — Clean Three Dots Actionable Inbox (`needs-you` > `failed` > `unread`).
 *
 * Preserves Tone UI rule: `needs-you` approvals stay unread until explicitly decided.
 * Pending approval entries (server L1 gateway + local Shim HITL) support progressive-disclosure
 * payload inspection and one-click Approve / Reject directly inside the sheet without navigating away.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeSpaceId,
  authToken,
  clearApprovalNotification,
  markAllNotificationsRead,
  markNotificationRead,
  navigate,
  notifications,
  notificationsOpen,
  pushToast,
  setPendingHighlightTarget,
  syncApprovalsPendingState,
} from "../lib/store";
import type { NotificationItem, ShimSessionInfo } from "../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneEmpty, ToneSheet } from "../ui";
import {
  formatApprovalPayload,
  fromServerApproval,
  fromShimSessions,
  redactSensitivePayloadText,
  riskLabel,
  type UnifiedApprovalRecord,
} from "../views/approvals/approvalsModel";

export function NotificationPopover(): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const liveApprovals = signal<Record<string, UnifiedApprovalRecord>>({});
  const expandedPayloadId = signal<string | null>(null);
  const busyApprovalId = signal<string | null>(null);
  let refreshSeq = 0;
  let lastSyncedSpaceId: string | null = null;

  const refreshLiveApprovals = async (targetSpaceId = activeSpaceId()) => {
    const seq = ++refreshSeq;
    const canFetchServer = Boolean(authToken() && targetSpaceId);
    const [serverRes, shimRes] = await Promise.all([
      canFetchServer
        ? apiClient.listApprovals(targetSpaceId).catch(() => null)
        : Promise.resolve(null),
      nativeBridge.shimList().catch(() => [] as ShimSessionInfo[]),
    ]);

    if (seq !== refreshSeq || activeSpaceId() !== targetSpaceId) {
      return;
    }

    const nextMap: Record<string, UnifiedApprovalRecord> = {};
    const shimRecords = fromShimSessions(shimRes, isZh());
    for (const rec of shimRecords) {
      nextMap[rec.id] = rec;
    }

    if (serverRes) {
      lastSyncedSpaceId = targetSpaceId;
      const serverRecords = serverRes.approvals
        .map(fromServerApproval)
        .filter((r) => r.status === "pending");
      for (const rec of serverRecords) {
        nextMap[rec.id] = rec;
      }
      const allPending = [...shimRecords, ...serverRecords];
      syncApprovalsPendingState(
        allPending.map((r) => ({
          id: r.id,
          title: r.title,
          summary: r.payloadPreview || r.toolName,
          createdAt: r.createdAt,
        })),
      );
    } else {
      if (lastSyncedSpaceId === targetSpaceId) {
        for (const [key, existing] of Object.entries(liveApprovals())) {
          if (existing.source === "server") {
            nextMap[key] = existing;
          }
        }
      }
      syncApprovalsPendingState(
        shimRecords.map((r) => ({
          id: r.id,
          title: r.title,
          summary: r.payloadPreview || r.toolName,
          createdAt: r.createdAt,
        })),
        { scope: "shim_only" },
      );
    }

    liveApprovals.set(nextMap);
  };

  effect(() => {
    const open = notificationsOpen();
    const spaceId = activeSpaceId();
    if (open) {
      queueMicrotask(() => {
        void refreshLiveApprovals(spaceId);
      });
    }
  });

  const handleClose = () => {
    expandedPayloadId.set(null);
    notificationsOpen.set(false);
  };

  const handleOpenApprovalLog = () => {
    expandedPayloadId.set(null);
    notificationsOpen.set(false);
    navigate("settings", { settingsSection: "approvals" });
  };

  const handleDecideInline = async (
    item: NotificationItem,
    decision: "approved" | "rejected",
  ) => {
    const approvalId = item.approvalId ?? item.id;
    if (!approvalId || busyApprovalId()) return;
    const detail = liveApprovals()[approvalId];
    busyApprovalId.set(approvalId);
    try {
      if (detail?.source === "local_shim" && detail.shimSessionId) {
        await nativeBridge.shimResolveHitl(
          detail.shimSessionId,
          detail.id,
          decision === "approved" ? "allow_once" : "deny",
        );
      } else if (approvalId.startsWith("shim:")) {
        const sessionId = approvalId.slice("shim:".length);
        await nativeBridge.shimResolveHitl(
          sessionId,
          approvalId,
          decision === "approved" ? "allow_once" : "deny",
        );
      } else {
        await apiClient.decideApproval(approvalId, decision);
      }
      clearApprovalNotification(approvalId);
      liveApprovals.update((prev) => {
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
      if (expandedPayloadId() === approvalId) {
        expandedPayloadId.set(null);
      }
      pushToast({
        title:
          decision === "approved"
            ? t("notif.approvalApproved", { title: item.title })
            : t("notif.approvalRejected", { title: item.title }),
        severity: decision === "approved" ? "success" : "warning",
      });
    } catch (err) {
      pushToast({
        title: t("notif.approvalFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busyApprovalId.set(null);
    }
  };

  const handleOpenContext = (cur: NotificationItem) => {
    if (cur.severity !== "needs-you") {
      markNotificationRead(cur.id);
    }
    const targetRoute = cur.route ?? (cur.category === "approvals" ? "settings" : undefined);
    const targetParams =
      cur.route === "approvals"
        ? { ...cur.params, settingsSection: "approvals" as const }
        : cur.params ?? (cur.category === "approvals" ? { settingsSection: "approvals" as const } : {});
    if (targetRoute) {
      navigate(targetRoute, targetParams);
      if (cur.approvalId || cur.params?.conversationId) {
        setPendingHighlightTarget({
          kind: cur.category === "approvals" ? "approval" : "conversation",
          id: cur.approvalId ?? cur.params?.conversationId ?? cur.id,
          approvalId: cur.approvalId,
          conversationId: cur.params?.conversationId,
          route: targetRoute === "approvals" ? "settings" : targetRoute,
        });
      }
      notificationsOpen.set(false);
    }
  };

  return (
    <ToneSheet
      open={notificationsOpen()}
      title={t("notif.title")}
      side="right"
      widthClass="w-[380px]"
      onClose={handleClose}
      headerActions={
        <View class="flex-row items-center gap-1">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("notif.approvalLog")}
            testID="notif-open-approval-log"
            onPress={handleOpenApprovalLog}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("notif.markAllRead")}
            testID="notif-mark-all-read"
            onPress={markAllNotificationsRead}
          />
        </View>
      }
    >
      <If when={notifications().length > 0} else={<ToneEmpty title={t("notif.empty")} />}>
        <View class="gap-2" testID="notif-list">
          <Each of={notifications()} key={(n) => n.id}>
            {(item) => {
              const isActionableApproval = () =>
                item().category === "approvals" &&
                item().severity === "needs-you" &&
                Boolean(item().approvalId);
              const approvalKey = () => item().approvalId ?? item().id;
              const detail = () => liveApprovals()[approvalKey()];
              const isExpanded = () => expandedPayloadId() === approvalKey();
              const isAnyBusy = () => busyApprovalId() !== null;
              const rawPayload = () => detail()?.formattedPayload || formatApprovalPayload(item().body ?? "");
              const safeSummary = () =>
                detail()?.payloadPreview || redactSensitivePayloadText(item().body ?? "");
              const hasPayload = () => Boolean(detail()?.payloadPreview || item().body);
              const conversationId = () => detail()?.conversationId ?? item().params?.conversationId;

              return (
                <If
                  when={isActionableApproval()}
                  else={
                    <View
                      role="button"
                      testID={`notif-item-${item().approvalId ?? item().id}`}
                      style={MOTION.hover}
                      onPress={() => handleOpenContext(item())}
                      class={`rounded-[12px] p-3 gap-1 hover:bg-tint-field ${
                        item().read ? "bg-transparent" : "bg-surface"
                      }`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2 flex-1 min-w-0">
                          <View
                            class={`h-2 w-2 shrink-0 rounded-full ${
                              item().severity === "needs-you"
                                ? "bg-warning"
                                : item().severity === "failed"
                                  ? "bg-dot-failed"
                                  : "bg-foreground"
                            }`}
                          />
                          <Text class="text-base font-medium text-foreground flex-1 truncate">
                            {item().title}
                          </Text>
                        </View>
                        <If when={item().severity !== "unread"}>
                          <ToneBadge
                            label={
                              item().severity === "needs-you"
                                ? t("notif.needsYou")
                                : t("notif.failed")
                            }
                            tone={item().severity === "needs-you" ? "warning" : "danger"}
                          />
                        </If>
                      </View>
                      <If when={Boolean(item().body)}>
                        <Text class="text-sm text-ink-secondary">{item().body}</Text>
                      </If>
                    </View>
                  }
                >
                  <View
                    testID={`notif-item-${approvalKey()}`}
                    class="rounded-[12px] bg-surface p-3 gap-2.5"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <View class="h-2 w-2 shrink-0 rounded-full bg-warning" />
                        <Text class="text-base font-medium text-foreground flex-1 truncate">
                          {item().title}
                        </Text>
                      </View>
                      <If when={detail()?.riskLevel === "high"}>
                        <ToneBadge
                          label={riskLabel("high", isZh())}
                          tone="danger"
                        />
                      </If>
                    </View>

                    <If when={Boolean(detail()?.toolName)}>
                      <Text class="text-sm font-mono text-ink-tertiary truncate">
                        {detail()?.toolName ?? ""}
                      </Text>
                    </If>

                    <If when={hasPayload() && !isExpanded()}>
                      <Text class="text-sm text-ink-secondary truncate">
                        {safeSummary()}
                      </Text>
                    </If>

                    <If when={hasPayload() && isExpanded()}>
                      <View
                        testID={`notif-payload-${approvalKey()}`}
                        class="rounded-[8px] bg-tint-field px-2.5 py-2"
                      >
                        <Text class="text-sm font-mono text-ink-secondary">
                          {rawPayload()}
                        </Text>
                      </View>
                    </If>

                    <View class="flex-row items-center justify-between gap-2 pt-0.5">
                      <View class="flex-row items-center gap-2">
                        <If when={hasPayload()}>
                          <Button
                            testID={`notif-toggle-payload-${approvalKey()}`}
                            onPress={() =>
                              expandedPayloadId.set(isExpanded() ? null : approvalKey())
                            }
                            class="min-h-7 px-2 rounded-[6px] items-center justify-center hover:bg-tint-field"
                          >
                            <Text class="text-base text-ink-secondary">
                              {isExpanded() ? t("notif.hidePayload") : t("notif.inspectPayload")}
                            </Text>
                          </Button>
                        </If>
                        <If when={Boolean(conversationId())}>
                          <Button
                            testID={`notif-open-thread-${approvalKey()}`}
                            onPress={() => {
                              const cid = conversationId();
                              if (!cid) return;
                              notificationsOpen.set(false);
                              navigate("agent", { conversationId: cid });
                            }}
                            class="min-h-7 px-2 rounded-[6px] items-center justify-center hover:bg-tint-field"
                          >
                            <Text class="text-base text-ink-secondary">
                              {t("notif.openThread")}
                            </Text>
                          </Button>
                        </If>
                      </View>

                      <View class="flex-row items-center gap-1.5">
                        <ToneButton
                          testID={`notif-reject-${approvalKey()}`}
                          variant="ghost"
                          size="sm"
                          disabled={isAnyBusy()}
                          label={t("notif.reject")}
                          onPress={() => void handleDecideInline(item(), "rejected")}
                        />
                        <ToneButton
                          testID={`notif-approve-${approvalKey()}`}
                          variant="secondary"
                          size="sm"
                          disabled={isAnyBusy()}
                          label={t("notif.approve")}
                          onPress={() => void handleDecideInline(item(), "approved")}
                        />
                      </View>
                    </View>
                  </View>
                </If>
              );
            }}
          </Each>
        </View>
      </If>
    </ToneSheet>
  );
}
