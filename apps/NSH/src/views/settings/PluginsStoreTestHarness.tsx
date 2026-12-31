/**
 * Minimal headless test harness mounting PluginsSettingsPane with activeRoute readout.
 */
import { type JSX, mount, Scroll, Text, View } from "nsh";
import { setNativeBridgeMock } from "../../lib/native";
import { activeRoute, activeSpaceId } from "../../lib/store";
import { ToneToastHost } from "../../ui";
import { PluginsSettingsPane } from "./PluginsSettingsPane";

setNativeBridgeMock({
  harnessRegistry: async () => [
    {
      id: "claude",
      name: "Claude Code",
      tier: "L1",
      command: "claude",
      available: true,
      version: "1.0.24",
    },
  ],
});

function PluginsStoreTestHarness(): JSX.Element {
  activeSpaceId.set("default");
  return (
    <View class="flex-1 bg-background">
      <Text testID="harness-route" class="text-xs text-ink-tertiary px-2">
        {`route:${activeRoute()}`}
      </Text>
      <Scroll class="flex-1" contentClass="px-10 py-8 items-center">
        <View class="w-full max-w-[920px]">
          <PluginsSettingsPane />
        </View>
      </Scroll>
      <ToneToastHost />
    </View>
  );
}

mount(PluginsStoreTestHarness);
