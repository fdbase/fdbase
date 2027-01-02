/** Minimal headless test harness for `RemoteConnectSettingsPane` (`nsh test`). */
import { mount, Scroll, signal, Text, View } from "nsh";
import { type ConnectApiClient, type ConnectStatusResponse, createConnectApi } from "../../lib/connectApi";
import { createDefaultRemoteConnectState, type RemoteConnectState } from "../../lib/remoteConnectState";
import { ToneButton } from "../../ui";
import { RemoteConnectSettingsPane } from "./RemoteConnectSettingsPane";

const mode = signal<"dormant" | "pairing" | "live" | "offline">("dormant");
const pairingOutcome = signal<string>("none");
const liveApiLog = signal<string>("");

const baseState: RemoteConnectState = {
  ...createDefaultRemoteConnectState(),
  tailscaleIp: "100.88.1.42",
  sshProfiles: [
    { alias: "prod-vps", hostName: "203.0.113.10", user: "ops", port: 2222 },
    { alias: "gpu-box", hostName: "198.51.100.8", user: "dev", port: 22 },
  ],
  sshSelectedAlias: "prod-vps",
  sshExpectedHostId: "host_prod_01",
  authorizedDevices: [
    { id: "dev-iphone", name: "iPhone 16 Pro", platform: "ios", pubkeyFingerprint: "sha256:9a3f...c1e2", source: "qr", scopes: ["read", "chat", "approve"], status: "active", lastSeenAt: "2027-01-02T10:00:00Z" },
    { id: "dev-web", name: "Safari Web", platform: "web", pubkeyFingerprint: "sha256:4b10...88aa", source: "connect.cloud", scopes: ["read", "chat"], status: "active", lastSeenAt: "2027-01-02T10:05:00Z" },
  ],
};

const pairingState: RemoteConnectState = {
  ...baseState,
  pendingPairing: { hostId: "host_lab_99", hostFingerprint: "fp_ed25519_7c2e19ab", relayHost: "relay.fdbase.com", sourceLabel: "fdb://pair?v=2", pairUri: "fdb://pair?v=2&host=host_lab_99" },
};

const liveState: RemoteConnectState = {
  ...createDefaultRemoteConnectState(),
  pendingSasApproval: { grantId: "grant-live-42", deviceName: "iPad Pro", expectedDevicePubkeyB64: "pk_ipad_live", state: "revealed" },
};

const mockStatus: ConnectStatusResponse = {
  host_id: "fdb_host_live9988", host_sign_pub_b64: "C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE",
  identity_recovery_required: false, offline_only: false, dormant: true, parent_enabled: true,
  drivers: [
    { id: "core.connect", parent_id: null, uninstallable: false, installed: true, self_enabled: true, effective_enabled: true, dormant: false, runtime_state: "active", config: {}, advertised_routes: [] },
    { id: "connect.lan", parent_id: "core.connect", uninstallable: false, installed: true, self_enabled: true, effective_enabled: true, dormant: false, runtime_state: "active", config: {}, advertised_routes: [{ driver_id: "connect.lan", kind: "lan", url: "ws://192.168.1.9:8080", priority: 20, direct: true }] },
    { id: "connect.tailscale", parent_id: "core.connect", uninstallable: false, installed: true, self_enabled: true, effective_enabled: true, dormant: false, runtime_state: "active", config: {}, advertised_routes: [] },
    { id: "connect.cloud", parent_id: "core.connect", uninstallable: true, installed: true, self_enabled: true, effective_enabled: true, dormant: true, runtime_state: "dormant", config: {}, advertised_routes: [] },
    { id: "connect.self_relay", parent_id: "core.connect", uninstallable: false, installed: true, self_enabled: false, effective_enabled: false, dormant: true, runtime_state: "dormant", config: {}, advertised_routes: [] },
  ],
  outbound_endpoints: [],
  netcheck: { identity_state: "bound", lan_addresses: ["192.168.1.9"], tailscale_ip: null, tailscale_dns: null, recommended_path: "direct_lan", warnings: [] },
};

const mockLiveApi: ConnectApiClient = createConnectApi({
  request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    liveApiLog.update((prev) => `${prev ? `${prev}|` : ""}${method}:${path}`);
    if (path === "/api/v1/connect/status") return mockStatus as T;
    if (path === "/api/v1/connect/devices") return { devices: [] } as T;
    if (path === "/api/v1/connect/pair") return { pair_id: "pair-1", uri: "fdb://pair?v=2&id=fdb_host_live9988&code=9F2A-771C", short_code: "9F2A-771C", urls: ["ws://192.168.1.9:8080"], expires_at: "2027-01-02T10:15:00Z" } as T;
    if (path.endsWith("/approve")) {
      if ((body as { sas_code?: string })?.sas_code !== "178721") throw new Error("6-digit SAS code mismatch");
      return { grant_id: "grant-live-42", device_id: "dev-ipad-1", device_key_fingerprint: "fp_ipad_1", state: "approved" } as T;
    }
    return mockStatus.drivers[0] as T;
  },
});

const mockOfflineApi: ConnectApiClient = createConnectApi({ request: async () => { throw new Error("connection refused"); } });

mount(() => (
  <View testID="rc-harness-root" class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row items-center gap-2">
      <ToneButton size="sm" variant="secondary" label="Dormant" testID="rc-harness-mode-dormant" onPress={() => mode.set("dormant")} />
      <ToneButton size="sm" variant="secondary" label="Pairing" testID="rc-harness-mode-pairing" onPress={() => mode.set("pairing")} />
      <ToneButton size="sm" variant="secondary" label="Live" testID="rc-harness-mode-live" onPress={() => mode.set("live")} />
      <ToneButton size="sm" variant="secondary" label="Offline" testID="rc-harness-mode-offline" onPress={() => mode.set("offline")} />
      <Text testID="rc-harness-pairing-outcome" class="text-xs text-ink-secondary">{pairingOutcome()}</Text>
      <Text testID="rc-harness-live-log" class="text-xs text-ink-tertiary">{liveApiLog()}</Text>
    </View>
    <Scroll class="flex-1">
      <If when={mode() === "dormant"}><RemoteConnectSettingsPane initialState={baseState} /></If>
      <If when={mode() === "pairing"}>
        <RemoteConnectSettingsPane initialState={pairingState} onPairingDecision={(req, ok) => pairingOutcome.set(`${req.hostId}:${ok ? "approved" : "rejected"}`)} />
      </If>
      <If when={mode() === "live"}><RemoteConnectSettingsPane initialState={liveState} api={mockLiveApi} liveSync={true} /></If>
      <If when={mode() === "offline"}><RemoteConnectSettingsPane api={mockOfflineApi} liveSync={true} /></If>
    </Scroll>
  </View>
));
