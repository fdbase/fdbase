/**
 * Isolated headless test harness for `BotsView` (`nsh/test`).
 * Exercises real `/api/v1/spaces/{space_id}/bots*` OpenAPI contracts via `nsh/test` `network` stubs.
 */
import { mount, View } from "nsh";
import { ToneToastHost } from "../../ui";
import { BotsView } from "../BotsView";

function BotsTestHarness() {
  return (
    <View class="flex-1 bg-background flex-col" testID="bots-harness">
      <BotsView />
      <ToneToastHost />
    </View>
  );
}

mount(BotsTestHarness);
