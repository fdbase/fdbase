import { mount, signal, Text, View } from "nsh";
import { apiClient, configureApiClient } from "../lib/api";
import { setLocalePreference } from "../lib/i18n";
import { setNativeBridgeForTest } from "../lib/native";
import {
  activeRecording,
  activeRoute,
  activeRouteParams,
  activeRunCount,
  activeServer,
  activeServerId,
  activeSpace,
  appearanceMode,
  authToken,
  bootError,
  bootState,
  clearApprovalNotification,
  computeNodeState,
  currentUser,
  dispatchBotStreamEvent,
  dispatchEdgeEvent,
  effectiveSidebarCollapsed,
  exitSettings,
  flushPendingDeepLink,
  handleWindowBoundsChange,
  handleWindowFocusChange,
  hasActiveWorkBeforeQuit,
  inspectorOpen,
  isCustomNavOrder,
  localServerStatus,
  movePrimaryNavRoute,
  navigate,
  newItemRequest,
  notifications,
  openDeepLink,
  pendingApprovalsCount,
  pendingDeepLink,
  pendingHighlightTarget,
  pendingPairLink,
  prepareAppShutdown,
  primaryNavOrder,
  pushNotification,
  quickCaptureDraft,
  quickCaptureOpen,
  quitConfirmOpen,
  recordConversationActivity,
  requestNewItem,
  resetPrimaryNavOrder,
  servers,
  setActiveConversationForUnread,
  sidebarMode,
  toastUndo,
  unreadConversationIds,
  windowFocused,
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
        <View class="flex-1 p-4 gap-2">
          <View class="flex-row flex-wrap gap-x-3 gap-y-0.5">
            <Text testID="current-route" class="text-xs">{`route:${activeRoute()}`}</Text>
            <Text testID="current-params" class="text-xs">{`params:${JSON.stringify(activeRouteParams())}`}</Text>
            <Text testID="current-space" class="text-xs">{`space:${activeSpace()?.name ?? ""}`}</Text>
            <Text testID="current-server" class="text-xs">{`server:${activeServer()?.name ?? ""}|${activeServer()?.origin ?? ""}`}</Text>
            <Text testID="current-user" class="text-xs">{`user:${currentUser().name}`}</Text>
            <Text testID="appearance-state" class="text-xs">{`appearance:${appearanceMode()}`}</Text>
            <Text testID="profile-meta" class="text-xs">{`profile:${currentUser().avatar_tone ?? "auto"}|${currentUser().status_note ?? ""}|${currentUser().avatar_url ? "img" : "monogram"}`}</Text>
            <Text testID="boot-state" class="text-xs">{`boot:${bootState()}`}</Text>
            <Text testID="inspector-state" class="text-xs">{`inspector:${inspectorOpen() ? "open" : "closed"}`}</Text>
            <Text testID="new-item-state" class="text-xs">{`new:${newItemRequest().route}:${newItemRequest().seq}`}</Text>
            <Text testID="pair-state" class="text-xs">{`pair:${pendingPairLink()?.origin ?? ""}|${pendingPairLink()?.code ?? ""}`}</Text>
            <Text testID="compute-state" class="text-xs">{`compute:${computeNodeState()?.connected ? "on" : "off"}:${computeNodeState()?.activeJobs ?? 0}`}</Text>
            <Text testID="local-state" class="text-xs">{`local:${localServerStatus().phase}`}</Text>
            <Text testID="recording-state" class="text-xs">{`rec:${activeRecording() ? "on" : "off"}`}</Text>
            <Text testID="notif-counts" class="text-xs">{`notifs:${notifications().length}|approvals:${pendingApprovalsCount()}`}</Text>
            <Text testID="zen-state" class="text-xs">{`zen:${zenMode() ? "on" : "off"}`}</Text>
            <Text testID="narrow-state" class="text-xs">{`narrowSidebar:${effectiveSidebarCollapsed() ? "collapsed" : "shown"}|persisted:${sidebarMode()}`}</Text>
            <Text testID="focus-state" class="text-xs">{`focused:${windowFocused() ? "yes" : "no"}|unreadConvs:${unreadConversationIds().join(",")}`}</Text>
            <Text testID="runs-state" class="text-xs">{`runs:${activeRunCount()}|guard:${hasActiveWorkBeforeQuit() ? "yes" : "no"}`}</Text>
            <Text testID="pending-dl-state" class="text-xs">{`pendingDl:${pendingDeepLink() ? "queued" : "none"}`}</Text>
            <Text testID="highlight-state" class="text-xs">{`highlight:${pendingHighlightTarget()?.kind ?? "none"}:${pendingHighlightTarget()?.id ?? ""}`}</Text>
            <Text testID="draft-state" class="text-xs">{`draft:${quickCaptureDraft().mode}:${quickCaptureDraft().body}`}</Text>
            <Text testID="committed-value" class="text-xs">{`committed:${committed()}`}</Text>
            <Text testID="undone-count" class="text-xs">{`undone:${undone()}`}</Text>
            <Text testID="test-log" class="text-xs">{`log:${testLog()}`}</Text>
            <Text testID="nav-order-state" class="text-xs">{`navOrder:${primaryNavOrder().join(",")}|custom:${isCustomNavOrder() ? "yes" : "no"}`}</Text>
          </View>

          <ToneInput
            placeholder="测试输入"
            testID="ime-test-input"
            onCommittedChange={(v) => committed.set(v)}
          />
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
              label="测试导航重排"
              testID="test-nav-reorder"
              onPress={() => movePrimaryNavRoute("memory", 0, [...primaryNavOrder()])}
            />
            <ToneButton
              variant="secondary"
              label="测试导航重置"
              testID="test-nav-reset"
              onPress={() => resetPrimaryNavOrder()}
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
              label="进入启动阶段"
              testID="enter-booting"
              onPress={() => {
                localServerStatus.set({
                  phase: "starting",
                  url: "http://127.0.0.1:8787",
                  dataDir: "/tmp/fdbase-test",
                  bundledAvailable: true,
                });
                bootState.set("booting");
              }}
            />
            <ToneButton
              variant="secondary"
              label="进入登录并异步报错"
              testID="enter-onboarding-async-error"
              onPress={() => {
                bootError.set(null);
                bootState.set("onboarding");
                setTimeout(() => {
                  bootError.set("OIDC state mismatch (async)");
                }, 40);
              }}
            />
            <ToneButton
              variant="secondary"
              label="切专注模式"
              testID="enter-zen-mode"
              onPress={() => zenMode.set(true)}
            />
            <ToneButton
              variant="secondary"
              label="窄窗退让"
              testID="shrink-window-narrow"
              onPress={() => handleWindowBoundsChange({ x: 0, y: 0, width: 860, height: 600 })}
            />
            <ToneButton
              variant="secondary"
              label="宽窗恢复"
              testID="expand-window-wide"
              onPress={() => handleWindowBoundsChange({ x: 0, y: 0, width: 1280, height: 800 })}
            />
            <ToneButton
              variant="secondary"
              label="触发Bot红点"
              testID="trigger-bot-dot"
              onPress={() =>
                dispatchBotStreamEvent({
                  type: "bot_activity",
                  payload: {
                    space_id: "default",
                    bot_id: "bot-1",
                    thread_id: "th-1",
                    action: "approval",
                    summary: "Needs review",
                    attention_dot: "pending_approval",
                  },
                })
              }
            />
            <ToneButton
              variant="secondary"
              label="活跃Run守卫"
              testID="trigger-active-run-quit"
              onPress={() => {
                dispatchEdgeEvent({
                  seq: 90,
                  event_type: "run.started",
                  ts_ms: Date.now(),
                  payload: { runId: "run-local-1" },
                });
                if (hasActiveWorkBeforeQuit()) {
                  quitConfirmOpen.set(true);
                }
              }}
            />
            <ToneButton
              variant="secondary"
              label="结束Run"
              testID="finish-active-run"
              onPress={() => {
                dispatchEdgeEvent({
                  seq: 91,
                  event_type: "run.completed",
                  ts_ms: Date.now(),
                  payload: { runId: "run-local-1" },
                });
              }}
            />
            <ToneButton
              variant="secondary"
              label="窗口失焦未读测试"
              testID="test-focus-unread"
              onPress={() => {
                navigate("agent");
                setActiveConversationForUnread("conv-focus-1");
                handleWindowFocusChange(false);
                recordConversationActivity({
                  conversationId: "conv-focus-1",
                  title: "Focus Thread",
                  body: "Reply arrived",
                });
                pushNotification({
                  approvalId: "appr-keep-1",
                  title: "Keep Approval",
                  severity: "needs-you",
                  category: "approvals",
                  route: "agent",
                  params: { conversationId: "conv-focus-1" },
                });
              }}
            />
            <ToneButton
              variant="secondary"
              label="窗口回焦"
              testID="test-focus-regain"
              onPress={() => {
                handleWindowFocusChange(true);
              }}
            />
            <ToneButton
              variant="secondary"
              label="冷启动深链入队"
              testID="test-cold-deeplink-queue"
              onPress={() => {
                bootState.set("booting");
                openDeepLink("fdb://eng/tables/table/tbl-cold#r2");
                const wasQueued = Boolean(pendingDeepLink());
                bootState.set("ready");
                const flushed = flushPendingDeepLink();
                testLog.set(`coldDl:queued=${String(wasQueued)}|flushed=${String(flushed)}`);
              }}
            />
            <ToneButton
              variant="secondary"
              label="冷启动用户先跳转"
              testID="test-cold-deeplink-stale"
              onPress={() => {
                bootState.set("booting");
                openDeepLink("fdb://eng/tables/table/tbl-stale");
                navigate("memory");
                bootState.set("ready");
                const flushed = flushPendingDeepLink();
                testLog.set(`staleDl:flushed=${String(flushed)}`);
              }}
            />
            <ToneButton
              variant="secondary"
              label="进入记忆页"
              testID="test-go-memory"
              onPress={() => navigate("memory")}
            />
            <ToneButton
              variant="secondary"
              label="退出设置"
              testID="test-exit-settings"
              onPress={() => exitSettings()}
            />
            <ToneButton
              variant="secondary"
              label="打开快捕"
              testID="open-quick-capture-direct"
              onPress={() => quickCaptureOpen.set(true)}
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
          </View>
        </View>
      )}
    />
  );
}

mount(ShellHarness);
