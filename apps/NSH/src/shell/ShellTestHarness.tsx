import { mount, signal, Text, View } from "nsh";
import { apiClient, configureApiClient } from "../lib/api";
import { setLocalePreference } from "../lib/i18n";
import { setNativeBridgeForTest } from "../lib/native";
import {
  activeRecording,
  activeRoute,
  activeRouteParams,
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
  dispatchEdgeEvent,
  inspectorOpen,
  localServerStatus,
  newItemRequest,
  notifications,
  openDeepLink,
  pendingApprovalsCount,
  pendingPairLink,
  prepareAppShutdown,
  pushNotification,
  requestNewItem,
  servers,
  toastUndo,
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
        <View class="flex-1 p-6 gap-3">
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
          <Text testID="test-log">{`log:${testLog()}`}</Text>

          <ToneInput
            placeholder="测试输入"
            testID="ime-test-input"
            onCommittedChange={(v) => committed.set(v)}
          />
          <Text testID="committed-value">{`committed:${committed()}`}</Text>
          <View class="flex-row flex-wrap gap-2">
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
          </View>
          <Text testID="undone-count">{`undone:${undone()}`}</Text>
        </View>
      )}
    />
  );
}

mount(ShellHarness);
