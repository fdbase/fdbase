/** Minimal headless test harness for `RemoteConnectSettingsPane` (`nsh test`). */
import { mount, Scroll, signal, Text, View } from "nsh";
import { createDefaultRemoteConnectState, type RemoteConnectState } from "../../lib/remoteConnectState";
import { ToneButton } from "../../ui";
import { RemoteConnectSettingsPane } from "./RemoteConnectSettingsPane";

const mode = signal<"dormant" | "pairing">("dormant");
const pairingOutcome = signal<string>("none");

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

mount(() => (
  <View testID="rc-harness-root" class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row items-center gap-2">
      <ToneButton size="sm" variant="secondary" label="Dormant" testID="rc-harness-mode-dormant" onPress={() => mode.set("dormant")} />
      <ToneButton size="sm" variant="secondary" label="Pairing" testID="rc-harness-mode-pairing" onPress={() => mode.set("pairing")} />
      <Text testID="rc-harness-pairing-outcome" class="text-xs text-ink-secondary">{pairingOutcome()}</Text>
    </View>
    <Scroll class="flex-1">
      <If when={mode() === "dormant"}><RemoteConnectSettingsPane initialState={baseState} /></If>
      <If when={mode() === "pairing"}>
        <RemoteConnectSettingsPane initialState={pairingState} onPairingDecision={(req, ok) => pairingOutcome.set(`${req.hostId}:${ok ? "approved" : "rejected"}`)} />
      </If>
    </Scroll>
  </View>
));
