import { mount, signal, Text, View } from "nsh";
import { apiClient, configureApiClient } from "../lib/api";
import {
  getConfigEffectScope,
  requiresReconnect,
  summarizeConfigEffect,
} from "../lib/configEffectScope";
import {
  buildTrayApprovalMenuItems,
  dispatchDesktopNotification,
  getWindowRunProgress,
  handleDesktopNotificationPress,
  resetDesktopNotificationDedupeForTest,
  setDesktopNotificationDriverForTest,
} from "../lib/desktopNotifications";
import { setLocalePreference } from "../lib/i18n";
import { setNativeBridgeForTest } from "../lib/native";
import {
  dispatchEscapeDismiss,
  registerEscapeDismiss,
  resetEscapeDismissStackForTest,
} from "../lib/shortcuts";
import {
  activeRecording,
  activeRoute,
  activeRouteParams,
  activeRunCount,
  activeRunProgress,
  activeServer,
  activeServerId,
  activeSpace,
  agentAttentionDot,
  appearanceMode,
  authToken,
  bootError,
  bootState,
  botsAttentionDot,
  clearApprovalNotification,
  computeNodeState,
  currentUser,
  dispatchBotStreamEvent,
  dispatchEdgeEvent,
  effectiveSidebarMode,
  flushPendingDeepLink,
  hasActiveWorkForQuitGuard,
  highlightedTargetId,
  inspectorOpen,
  localServerStatus,
  navigate,
  newItemRequest,
  notifications,
  openDeepLink,
  pendingApprovalsCount,
  pendingDeepLink,
  pendingPairLink,
  prepareAppShutdown,
  pushNotification,
  quickCaptureDraft,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
  servers,
  setActiveRunCount,
  setWindowBounds,
  setWindowFocused,
  settingsAttentionDot,
  showReconnectBanner,
  sidebarMode,
  toastUndo,
  updateConnectionState,
  zenMode,
} from "../lib/store";
import { ToneButton, ToneInput } from "../ui";
import { WorkbenchShell } from "./WorkbenchShell";

function ShellHarness() {
  const committed = signal("");
  const undone = signal(0);
  const testLog = signal("idle");

  configureApiClient({
    getOrigin: () => activeServer()?.origin ?? "http://127.0.0.1:8787",
    getToken: () => authToken(),
  });

  // Explicit test-only doubles registered ONLY inside this test harness (zero prod mocks).
  setNativeBridgeForTest({
    appStatePatch: async (patch) => patch,
    serversProbe: async (origin) => ({
      reachable: true,
      healthy: true,
      origin,
      version: "0.9.0",
      oidcProviders: [{ slug: "okta", name: "Okta SSO" }],
    }),
    serversUpsert: async (req) => ({
      id: req.id ?? "srv-remote-1",
      name: req.name,
      origin: req.origin,
      isLocal: false,
      hasToken: Boolean(req.apiToken),
    }),
    serversList: async () => [
      {
        id: "srv-remote-1",
        name: "Remote Team",
        origin: "https://remote.fdbase.test",
        isLocal: false,
        hasToken: true,
      },
    ],
    vaultGetSecret: async (key) => (key === "server:srv-remote-1:token" ? "tok_oidc_verified" : null),
    vaultSetSecret: async (key, val) => {
      testLog.set(`vault:${key}:${val}`);
    },
    vaultDeleteSecret: async (key) => {
      testLog.set(`vaultDel:${key}`);
      return true;
    },
    localServerEnsureReady: async () => ({
      phase: "running",
      url: "http://127.0.0.1:8787",
      dataDir: "/tmp/fdbase-test",
      bundledAvailable: true,
      token: "tok_local_ready",
    }),
    localServerExchangeSession: async () => ({
      token: "tok_local_ready",
      user: { id: "local-owner", email: "local@fdbase.local", name: "" },
    }),
    oidcStart: async (serverId, providerSlug) => {
      testLog.set(`oidcStart:${serverId}:${providerSlug}`);
      return {
        serverId,
        origin: "https://remote.fdbase.test",
        loginUrl: `https://remote.fdbase.test/api/v1/auth/oidc/${providerSlug}/login?client=desktop`,
        loopbackPort: 41234,
        codeChallenge: "chal-123",
      };
    },
    oidcCompleteCallback: async (origin, code) => {
      testLog.set(`oidcCb:${origin}:${code}`);
      return { ok: true, serverId: "srv-remote-1" };
    },
    openExternal: async (url) => {
      testLog.set(`openExt:${url}`);
      return true;
    },
    localServerStop: async () => {
      testLog.update((prev) => `${prev}|localStop`);
    },
    shutdown: async () => {
      testLog.update((prev) => `${prev}|nativeShutdown`);
    },
  });

  return (
    <WorkbenchShell
      renderMain={() => (
        <View class="flex-1 p-3 gap-1.5">
          <View class="flex-row flex-wrap gap-x-3 gap-y-0.5">
            <Text testID="current-route">{`route:${activeRoute()}`}</Text>
            <Text testID="current-params">{`params:${JSON.stringify(activeRouteParams())}`}</Text>
            <Text testID="current-space">{`space:${activeSpace()?.name ?? ""}`}</Text>
            <Text testID="current-server">{`server:${activeServer()?.name ?? ""}|${activeServer()?.origin ?? ""}`}</Text>
            <Text testID="current-user">{`user:${currentUser().name}`}</Text>
            <Text testID="appearance-state">{`appearance:${appearanceMode()}`}</Text>
            <Text testID="profile-meta">{`profile:${currentUser().avatar_tone ?? "auto"}|${currentUser().status_note ?? ""}|${currentUser().avatar_url ? "img" : "monogram"}`}</Text>
            <Text testID="boot-state">{`boot:${bootState()}`}</Text>
            <Text testID="inspector-state">{`inspector:${inspectorOpen() ? "open" : "closed"}`}</Text>
            <Text testID="new-item-state">{`new:${newItemRequest().route}:${newItemRequest().seq}`}</Text>
            <Text testID="pair-state">{`pair:${pendingPairLink()?.origin ?? ""}|${pendingPairLink()?.code ?? ""}`}</Text>
            <Text testID="compute-state">{`compute:${computeNodeState()?.connected ? "on" : "off"}:${computeNodeState()?.activeJobs ?? 0}`}</Text>
            <Text testID="local-state">{`local:${localServerStatus().phase}`}</Text>
            <Text testID="recording-state">{`rec:${activeRecording() ? "on" : "off"}`}</Text>
            <Text testID="notif-counts">{`notifs:${notifications().length}|approvals:${pendingApprovalsCount()}`}</Text>
            <Text testID="sidebar-modes">{`sidebar:${sidebarMode()}|effective:${effectiveSidebarMode()}`}</Text>
            <Text testID="domain-dots">{`dots:agent=${agentAttentionDot()}|bots=${botsAttentionDot()}|settings=${settingsAttentionDot()}`}</Text>
            <Text testID="zen-state">{`zen:${zenMode() ? "on" : "off"}`}</Text>
            <Text testID="quit-guard-state">{`quitGuard:${hasActiveWorkForQuitGuard() ? "active" : "idle"}|runs:${activeRunCount()}`}</Text>
            <Text testID="reconnect-state">{`reconnect:${showReconnectBanner() ? "shown" : "hidden"}`}</Text>
            <Text testID="qc-draft-state">{`qcDraft:${quickCaptureDraft().body}`}</Text>
            <Text testID="highlight-state">{`highlight:${highlightedTargetId() ?? ""}`}</Text>
            <Text testID="test-log">{`log:${testLog()}`}</Text>
          </View>

          <ToneInput
            placeholder="测试输入"
            testID="ime-test-input"
            onCommittedChange={(v) => committed.set(v)}
          />
          <Text testID="committed-value">{`committed:${committed()}`}</Text>
          <View class="flex-row flex-wrap gap-1.5">
            <ToneButton
              variant="secondary"
              label="触发撤销提示"
              testID="trigger-undo-toast"
              onPress={() =>
                toastUndo("已移除测试条目", () => undone.update((n) => n + 1), "点击撤销恢复")
              }
            />
            <ToneButton
              variant="secondary"
              label="触发新建"
              testID="trigger-new-item"
              onPress={() => requestNewItem()}
            />
            <ToneButton
              variant="secondary"
              label="切英文"
              testID="switch-locale-en"
              onPress={() => setLocalePreference("en", false)}
            />
            <ToneButton
              variant="secondary"
              label="测试深链"
              testID="test-deeplinks"
              onPress={() => {
                openDeepLink("fdb://eng/tables/table/tbl-99#row1");
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试OIDC回调"
              testID="test-oidc-callback"
              onPress={() => {
                openDeepLink(
                  "fdb://auth-callback?origin=https://remote.fdbase.test&code=cb_code_777",
                );
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试配对深链"
              testID="test-pair-deeplink"
              onPress={() => {
                openDeepLink("fdb://pair?origin=https://remote.fdbase.test&code=PAIR-888");
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试Edge事件"
              testID="test-edge-events"
              onPress={() => {
                dispatchEdgeEvent({
                  seq: 1,
                  event_type: "meeting_detected",
                  ts_ms: Date.now(),
                  payload: { appName: "TencentMeeting" },
                });
                dispatchEdgeEvent({
                  seq: 2,
                  event_type: "compute_node_state",
                  ts_ms: Date.now(),
                  payload: { bound: true, enabled: true, connected: true, activeJobs: 2 },
                });
                dispatchEdgeEvent({
                  seq: 3,
                  event_type: "local_server_state",
                  ts_ms: Date.now(),
                  payload: { phase: "running", url: "http://127.0.0.1:9911" },
                });
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试审批清理"
              testID="test-approval-lifecycle"
              onPress={() => {
                pushNotification({
                  approvalId: "appr-42",
                  title: "审批测试",
                  severity: "needs-you",
                  category: "approvals",
                  route: "agent",
                });
                clearApprovalNotification("appr-42");
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试关机"
              testID="test-shutdown"
              onPress={() => {
                testLog.set("shutdown");
                void prepareAppShutdown();
              }}
            />
            <ToneButton
              variant="secondary"
              label="进入远程实例"
              testID="enter-remote-server"
              onPress={() => {
                servers.set([
                  {
                    id: "local",
                    name: "",
                    origin: "http://127.0.0.1:8787",
                    isLocal: true,
                    hasToken: true,
                  },
                  {
                    id: "srv-remote-1",
                    name: "Remote Team",
                    origin: "https://remote.fdbase.test",
                    isLocal: false,
                    hasToken: true,
                  },
                ]);
                activeServerId.set("srv-remote-1");
                authToken.set("tok_remote_live");
              }}
            />
            <ToneButton
              variant="secondary"
              label="进入登录"
              testID="enter-onboarding"
              onPress={() => {
                bootError.set(null);
                bootState.set("onboarding");
              }}
            />
            <ToneButton
              variant="secondary"
              label="进入本地失败"
              testID="enter-local-failed"
              onPress={() => {
                bootError.set("PG17 port bind failed");
                bootState.set("local_failed");
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试API扩展"
              testID="test-api-methods"
              onPress={async () => {
                authToken.set("tok_test_123");
                const mem = await apiClient.updateMemory("sp-1", "mem-1", {
                  pinned: true,
                  tags: ["important"],
                });
                const obs = await apiClient.exportTableObsidian("tbl-1");
                const dataUrl = await apiClient.fetchKbFileDataUrl("doc-img-1", "image/png");
                testLog.set(
                  `api:pinned=${String(mem.pinned)}|files=${obs.files.length}|img=${dataUrl.startsWith("data:image/png;base64,")}`,
                );
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试Escape栈"
              testID="test-escape-stack"
              onPress={() => {
                resetEscapeDismissStackForTest();
                const steps: string[] = [];
                zenMode.set(true);
                let streaming = true;
                let popoverOpen = true;
                const unregStream = registerEscapeDismiss(4, () => {
                  if (!streaming) return false;
                  streaming = false;
                  steps.push("stream");
                  return true;
                });
                const unregPopover = registerEscapeDismiss(2, () => {
                  if (!popoverOpen) return false;
                  popoverOpen = false;
                  steps.push("popover");
                  return true;
                });
                const r1 = dispatchEscapeDismiss();
                const r2 = dispatchEscapeDismiss();
                const r3 = dispatchEscapeDismiss();
                if (!zenMode()) steps.push("zen");
                unregPopover();
                unregStream();
                testLog.set(`esc:${steps.join(">")}|${r1},${r2},${r3}`);
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试域隔离圆点"
              testID="test-domain-dots"
              onPress={() => {
                pushNotification({
                  approvalId: "appr-iso-1",
                  title: "Agent 审批",
                  severity: "needs-you",
                  category: "approvals",
                  route: "agent",
                });
                dispatchBotStreamEvent({
                  type: "bot_activity",
                  payload: {
                    space_id: "default",
                    bot_id: "bot-1",
                    thread_id: "th-1",
                    action: "reply",
                    summary: "unread",
                    attention_dot: "unread",
                  },
                });
                pushNotification({
                  title: "目录同步完成",
                  severity: "unread",
                  category: "watch_folder",
                  route: "settings",
                });
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试窄屏让位"
              testID="test-narrow-screen"
              onPress={() => {
                setWindowBounds(900, 700);
              }}
            />
            <ToneButton
              variant="secondary"
              label="恢复宽屏"
              testID="test-wide-screen"
              onPress={() => {
                setWindowBounds(1280, 800);
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试活动任务退出守卫"
              testID="test-active-run-quit"
              onPress={() => {
                setActiveRunCount(2);
                quitConfirmOpen.set(true);
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试Zen模式"
              testID="test-enter-zen"
              onPress={() => {
                zenMode.set(true);
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试断线重连条"
              testID="test-reconnect-bar"
              onPress={() => {
                updateConnectionState({
                  status: "reconnecting",
                  consecutiveFailures: 2,
                  lastError: "network timeout",
                });
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试恢复连接"
              testID="test-reconnect-recover"
              onPress={() => {
                updateConnectionState({
                  status: "connected",
                  consecutiveFailures: 0,
                  lastError: null,
                });
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试冷启动深链"
              testID="test-cold-deeplink"
              onPress={() => {
                const now = 100_000;
                // 1. Valid cold-start queue + flush
                bootState.set("booting");
                openDeepLink("fdb://eng/tables/table/tbl-cold-1", { nowMs: now });
                const queued = Boolean(pendingDeepLink());
                bootState.set("ready");
                const flushed1 = flushPendingDeepLink(now + 2_000);
                const route1 = `${activeRoute()}:${activeRouteParams().tableId ?? ""}`;

                // 2. Stale generation invalidated by manual navigation
                bootState.set("booting");
                openDeepLink("fdb://eng/tables/table/tbl-stale", { nowMs: now });
                navigate("plugins");
                bootState.set("ready");
                const flushed2 = flushPendingDeepLink(now + 1_000);
                const route2 = activeRoute();

                // 3. Expired >15s discarded
                bootState.set("booting");
                openDeepLink("fdb://eng/tables/table/tbl-expired", { nowMs: now });
                bootState.set("ready");
                const flushed3 = flushPendingDeepLink(now + 20_000);

                testLog.set(
                  `cold:${queued}|${flushed1}:${route1}|${flushed2}:${route2}|${flushed3}`,
                );
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试启动阶段与错误同步"
              testID="test-boot-phase-sync"
              onPress={() => {
                localServerStatus.set({
                  ...localServerStatus(),
                  phase: "starting",
                });
                bootState.set("booting");
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试异步错误同步"
              testID="test-async-boot-error"
              onPress={() => {
                bootState.set("onboarding");
                bootError.set("OIDC state mismatch");
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试配置生效范围"
              testID="test-config-scope"
              onPress={() => {
                const s1 = getConfigEffectScope("appearance");
                const s2 = getConfigEffectScope("provider_default_model");
                const s3 = getConfigEffectScope("network_proxy");
                const sum = summarizeConfigEffect([
                  "appearance",
                  "provider_default_model",
                  "network_proxy",
                ]);
                const req = requiresReconnect(["network_proxy"]);
                testLog.set(`scope:${s1}|${s2}|${s3}|${sum.scope}|${req}`);
              }}
            />
            <ToneButton
              variant="secondary"
              label="测试桌面通知"
              testID="test-desktop-notifs"
              onPress={() => {
                resetDesktopNotificationDedupeForTest();
                const sent: string[] = [];
                let restored = 0;
                setDesktopNotificationDriverForTest({
                  send: (p) => {
                    sent.push(p.id);
                  },
                  restoreAndFocus: () => {
                    restored += 1;
                  },
                });
                // Focused -> suppressed
                setWindowFocused(true);
                const f1 = dispatchDesktopNotification({
                  kind: "approval",
                  requestId: "req-1",
                  title: "Allow tool",
                });
                // Unfocused -> sent, duplicate requestId suppressed
                setWindowFocused(false);
                const u1 = dispatchDesktopNotification({
                  kind: "approval",
                  requestId: "req-1",
                  title: "Allow tool",
                });
                const u2 = dispatchDesktopNotification({
                  kind: "approval",
                  requestId: "req-1",
                  title: "Allow tool",
                });
                // Run dedupe within 3000ms vs after 3000ms
                const r1 = dispatchDesktopNotification(
                  { kind: "run_completed", conversationId: "conv-9", title: "Task 9" },
                  { nowMs: 10_000 },
                );
                const r2 = dispatchDesktopNotification(
                  { kind: "run_completed", conversationId: "conv-9", title: "Task 9" },
                  { nowMs: 11_500 },
                );
                const r3 = dispatchDesktopNotification(
                  { kind: "run_completed", conversationId: "conv-9", title: "Task 9" },
                  { nowMs: 13_500 },
                );
                // Press -> restoreAndFocus + navigate + highlight
                handleDesktopNotificationPress({
                  conversationId: "conv-9",
                  highlightId: "req-1",
                });
                // Tray top-3 cap
                for (let i = 1; i <= 4; i++) {
                  pushNotification({
                    approvalId: `tray-appr-${i}`,
                    title: `Approval ${i}`,
                    severity: "needs-you",
                    category: "approvals",
                    route: "agent",
                  });
                }
                const trayItems = buildTrayApprovalMenuItems();
                // Window progress
                setActiveRunCount(1);
                activeRunProgress.set(null);
                const progIndet = getWindowRunProgress();
                activeRunProgress.set(0.6);
                const progVal = getWindowRunProgress();
                setActiveRunCount(0);
                setWindowFocused(true);
                setDesktopNotificationDriverForTest(null);

                testLog.set(
                  `notif:${f1},${u1},${u2},${r1},${r2},${r3}|sent=${sent.length}|restored=${restored}|tray=${trayItems.length}|prog=${JSON.stringify(progIndet)}:${JSON.stringify(progVal)}`,
                );
              }}
            />
            <ToneButton
              variant="secondary"
              label="打开快速捕获"
              testID="direct-open-qc"
              onPress={() => {
                quickCaptureOpen.set(true);
              }}
            />
            <ToneButton
              variant="secondary"
              label="启用令牌"
              testID="enable-auth-token"
              onPress={() => {
                authToken.set("tok_search_live");
              }}
            />
          </View>
          <Text testID="undone-count">{`undone:${undone()}`}</Text>
        </View>
      )}
    />
  );
}

mount(ShellHarness);
