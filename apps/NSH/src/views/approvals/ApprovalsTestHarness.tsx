/**
 * Headless test harness mounting ApprovalsView with mocked local Shim HITL sessions.
 */
import { type JSX, mount, View } from "nsh";
import { setNativeBridgeMock } from "../../lib/native";
import { activeSpaceId } from "../../lib/store";
import { ToneToastHost } from "../../ui";
import { ApprovalsView } from "../ApprovalsView";

setNativeBridgeMock({
  shimList: async () => [
    {
      session_id: "shim-sess-01",
      pid: 42100,
      socket_path: "/tmp/fdbase-shim-01.sock",
      state: "waiting_hitl",
      latest_seq: 12,
      last_acked_seq: 11,
      pending_hitl_count: 1,
    },
  ],
  shimResolveHitl: async () => undefined,
});

function ApprovalsTestHarness(): JSX.Element {
  activeSpaceId.set("default");
  return (
    <View class="flex-1 bg-background">
      <ApprovalsView />
      <ToneToastHost />
    </View>
  );
}

mount(ApprovalsTestHarness);
