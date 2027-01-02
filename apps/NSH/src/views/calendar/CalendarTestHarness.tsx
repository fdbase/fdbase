/**
 * Headless test harness for native Flagship CalendarView (`core.calendar`).
 * Mounted via `mount(CalendarTestHarness)` for `nsh/test` `open("./calendar/CalendarTestHarness.tsx", ...)`.
 */
import { type JSX, mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { configureApiClient } from "../../lib/api";
import { setNativeBridgeForTest } from "../../lib/native";
import {
  activeRoute,
  activeRouteParams,
  navigate,
  syncSpacePluginEnabled,
} from "../../lib/store";
import { Sidebar } from "../../shell/Sidebar";
import { ToneToastHost } from "../../ui";
import { CalendarView } from "../CalendarView";
import { dispatchHomeWidgetUri } from "../home/useHomeCanvasController";

configureApiClient({
  getOrigin: () => "http://127.0.0.1:8787",
  getToken: () => "test-token",
});

setNativeBridgeForTest({
  appStatePatch: async () => ({}),
  appStateGet: async () => ({}),
});

navigate("calendar", {}, { bumpGeneration: false });

export function CalendarTestHarness(): JSX.Element {
  return (
    <View testID="calendar-test-harness" class="flex-1 flex-row bg-background overflow-hidden">
      <Sidebar />
      <View class="flex-1 flex-col overflow-hidden">
        <View class="flex-row items-center gap-2 px-3 py-1.5 bg-surface border-b border-border">
          <Text testID="harness-route" class="text-xs font-mono text-ink-secondary">
            {`route:${activeRoute()}`}
          </Text>
          <Text testID="harness-params" class="text-xs font-mono text-ink-tertiary">
            {`params:${JSON.stringify(activeRouteParams())}`}
          </Text>
          <Button
            testID="harness-deeplink-event"
            onPress={() => dispatchHomeWidgetUri("fdb://default/calendar/event/ev-deep-1")}
            class="px-2 py-0.5 rounded-xs bg-tint-field"
          >
            <Text class="text-base text-foreground">deeplink-event</Text>
          </Button>
          <Button
            testID="harness-disable-cal-plugin"
            onPress={() => syncSpacePluginEnabled("default", "core.calendar", false)}
            class="px-2 py-0.5 rounded-xs bg-tint-field"
          >
            <Text class="text-base text-foreground">disable-plugin</Text>
          </Button>
          <Button
            testID="harness-enable-cal-plugin"
            onPress={() => syncSpacePluginEnabled("default", "core.calendar", true)}
            class="px-2 py-0.5 rounded-xs bg-tint-field"
          >
            <Text class="text-base text-foreground">enable-plugin</Text>
          </Button>
        </View>
        <If when={activeRoute() === "calendar"}>
          <CalendarView />
        </If>
      </View>
      <ToneToastHost />
    </View>
  );
}

mount(CalendarTestHarness);
