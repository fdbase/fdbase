/**
 * Regression tests for Wave 2 Slice 1b `store.ts` decomposition:
 * - Verifies 100% barrel re-export identity for `authServer`, `botEvents`, and `notification`.
 * - Verifies bot dot priority, space plugin toggle normalization, and notification dot isolation.
 */
import { describe, expect, test } from "nsh/test";
import * as barrel from "../store";
import * as authServerMod from "./authServer";
import * as botEventsMod from "./botEvents";
import * as notificationMod from "./notification";

describe("store Wave 2 Slice 1b modular decomposition", () => {
  test("barrel re-exports preserve exact identity for authServer, botEvents, and notification", () => {
    expect(barrel.bootState).toBe(authServerMod.bootState);
    expect(barrel.servers).toBe(authServerMod.servers);
    expect(barrel.activeServer).toBe(authServerMod.activeServer);
    expect(barrel.authToken).toBe(authServerMod.authToken);
    expect(barrel.currentUser).toBe(authServerMod.currentUser);
    expect(barrel.spaces).toBe(authServerMod.spaces);
    expect(barrel.activeSpaceId).toBe(authServerMod.activeSpaceId);
    expect(barrel.isSpacePluginEnabled).toBe(authServerMod.isSpacePluginEnabled);
    expect(barrel.syncSpacePluginEnabled).toBe(authServerMod.syncSpacePluginEnabled);

    expect(barrel.latestBotEvent).toBe(botEventsMod.latestBotEvent);
    expect(barrel.botAttentionDots).toBe(botEventsMod.botAttentionDots);
    expect(barrel.botsNotificationDot).toBe(botEventsMod.botsNotificationDot);
    expect(barrel.parseBotSystemEvent).toBe(botEventsMod.parseBotSystemEvent);
    expect(barrel.dispatchBotStreamEvent).toBe(botEventsMod.dispatchBotStreamEvent);

    expect(barrel.notifications).toBe(notificationMod.notifications);
    expect(barrel.notificationDot).toBe(notificationMod.notificationDot);
    expect(barrel.agentNotificationDot).toBe(notificationMod.agentNotificationDot);
    expect(barrel.settingsNotificationDot).toBe(notificationMod.settingsNotificationDot);
    expect(barrel.pendingApprovalsCount).toBe(notificationMod.pendingApprovalsCount);
    expect(barrel.recordConversationActivity).toBe(notificationMod.recordConversationActivity);
    expect(barrel.syncApprovalsPendingState).toBe(notificationMod.syncApprovalsPendingState);
  });

  test("botEvents dispatches attention dots with priority and clears cleanly", () => {
    barrel.botAttentionDots.set({});
    const parsed = barrel.parseBotSystemEvent({
      type: "bot_tool_step",
      rev: 1,
      space_id: "default",
      payload: {
        thread_id: "thr-1",
        bot_id: "bot-1",
        bot_slug: "coder",
        tool_name: "shell",
        status: "pending_approval",
        approval_id: "apr-1",
      },
    });
    expect(parsed?.type).toBe("bot_tool_step");
    barrel.dispatchBotStreamEvent(parsed!);
    expect(barrel.botAttentionDots()["bot-1"]).toBe("pending_approval");
    expect(barrel.botsNotificationDot()).toBe("needs-you");

    barrel.clearBotAttentionDot("bot-1", "thr-1");
    expect(barrel.botsNotificationDot()).toBe("none");
  });

  test("authServer plugin toggles and notification domain-isolated dots work without cross-talk", () => {
    barrel.activeSpaceId.set("default");
    barrel.syncSpacePluginEnabled("default", "workflows", false);
    expect(barrel.isSpacePluginEnabled("core.workflows")).toBe(false);
    barrel.syncSpacePluginEnabled("default", "workflows", true);
    expect(barrel.isSpacePluginEnabled("workflows")).toBe(true);

    barrel.notifications.set([]);
    barrel.pushNotification({
      title: "Meeting detected",
      severity: "unread",
      category: "meetings",
      route: "settings",
    });
    expect(barrel.settingsNotificationDot()).toBe("unread");
    expect(barrel.agentNotificationDot()).toBe("none");

    barrel.pushNotification({
      approvalId: "apr-s1b",
      title: "Approve command",
      severity: "needs-you",
      category: "approvals",
      route: "agent",
    });
    expect(barrel.agentNotificationDot()).toBe("needs-you");
    expect(barrel.pendingApprovalsCount()).toBe(1);

    barrel.markAllNotificationsRead();
    // needs-you approval MUST remain unread
    expect(barrel.pendingApprovalsCount()).toBe(1);
    expect(barrel.settingsNotificationDot()).toBe("none");
    barrel.clearApprovalNotification("apr-s1b");
    expect(barrel.pendingApprovalsCount()).toBe(0);
  });
});
