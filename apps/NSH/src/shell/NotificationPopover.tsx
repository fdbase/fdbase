/**
 * NotificationPopover — Clean Three Dots inbox sheet (`needs-you` > `failed` > `unread`).
 * Preserves Tone UI rule: `needs-you` approvals stay unread until explicitly decided
 * (cleared automatically upon `approval_decided` SSE events or pending-approval sync).
 */
import { type JSX, Text, View } from "nsh";
import { t } from "../lib/i18n";
import {
  markAllNotificationsRead,
  markNotificationRead,
  navigate,
  notifications,
  notificationsOpen,
  setPendingHighlightTarget,
} from "../lib/store";
import { MOTION, ToneBadge, ToneButton, ToneEmpty, ToneSheet } from "../ui";

export function NotificationPopover(): JSX.Element {
  return (
    <ToneSheet
      open={notificationsOpen()}
      title={t("notif.title")}
      side="right"
      widthClass="w-[360px]"
      onClose={() => notificationsOpen.set(false)}
      headerActions={
        <ToneButton
          variant="ghost"
          size="sm"
          label={t("notif.markAllRead")}
          testID="notif-mark-all-read"
          onPress={markAllNotificationsRead}
        />
      }
    >
      <If when={notifications().length > 0} else={<ToneEmpty title={t("notif.empty")} />}>
        <View class="gap-1.5" testID="notif-list">
          <Each of={notifications()} key={(n) => n.id}>
            {(item) => (
              <View
                role="button"
                testID={`notif-item-${item().approvalId ?? item().id}`}
                style={MOTION.hover}
                onPress={() => {
                  const cur = item();
                  if (cur.severity !== "needs-you") {
                    markNotificationRead(cur.id);
                  }
                  if (cur.route) {
                    navigate(cur.route, cur.params ?? {});
                    if (cur.approvalId || cur.params?.conversationId) {
                      setPendingHighlightTarget({
                        kind: cur.category === "approvals" ? "approval" : "conversation",
                        id: cur.approvalId ?? cur.params?.conversationId ?? cur.id,
                        approvalId: cur.approvalId,
                        conversationId: cur.params?.conversationId,
                        route: cur.route,
                      });
                    }
                    notificationsOpen.set(false);
                  }
                }}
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
                    <Text class="text-sm font-medium text-foreground flex-1 truncate">
                      {item().title}
                    </Text>
                  </View>
                  <If when={item().severity !== "unread"}>
                    <ToneBadge
                      label={item().severity === "needs-you" ? t("notif.needsYou") : t("notif.failed")}
                      tone={item().severity === "needs-you" ? "warning" : "danger"}
                    />
                  </If>
                </View>
                <If when={Boolean(item().body)}>
                  <Text class="text-xs text-ink-secondary">{item().body}</Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </ToneSheet>
  );
}
