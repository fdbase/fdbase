/**
 * Headless test harness mounting ApprovalsView with mocked local Shim HITL sessions.
 */
import { type JSX, mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { setNativeBridgeMock } from "../../lib/native";
import { activeSpaceId, pendingApprovalsCount, syncApprovalsPendingState } from "../../lib/store";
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
      <View class="flex-row items-center gap-2 px-4 py-1">
        <Text>{`pendingCount:${pendingApprovalsCount()}`}</Text>
        <Button
          testID="approvals-seed-pending"
          onPress={() =>
            syncApprovalsPendingState([
              { id: "apr-preexisting", title: "Preexisting Server Alert", summary: "keep-me" },
            ])
          }
        >
          <Text>seed</Text>
        </Button>
        <Button
          testID="approvals-switch-space-b"
          onPress={() => activeSpaceId.set("space-b")}
        >
          <Text>space-b</Text>
        </Button>
      </View>
      <ApprovalsView />
      <ToneToastHost />
    </View>
  );
}

mount(ApprovalsTestHarness);
