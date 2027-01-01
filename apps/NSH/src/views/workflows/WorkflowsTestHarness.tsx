import { mount, signal, Text, View } from "nsh";
import { configureApiClient } from "../../lib/api";
import {
  activeRoute,
  activeRouteParams,
  activeSpaceId,
  authToken,
  isSpacePluginEnabled,
  navigate,
  spaces,
  syncSpacePluginEnabled,
} from "../../lib/store";
import { Sidebar } from "../../shell/Sidebar";
import { ToneButton, ToneToastHost } from "../../ui";
import { WorkflowsView } from "./WorkflowsView";

function WorkflowsTestHarness() {
  const showSidebar = signal(false);

  configureApiClient({
    getOrigin: () => "http://127.0.0.1:8787",
    getToken: () => authToken() ?? "tok_workflows_test",
  });

  authToken.set("tok_workflows_test");
  spaces.set([
    {
      id: "sp-wf-1",
      name: "自动化空间",
      slug: "auto",
      enabled_plugins: ["core.workspace", "core.workflows"],
    },
  ]);
  activeSpaceId.set("sp-wf-1");
  navigate("workflows");

  return (
    <View class="flex-1 flex-col bg-background">
      {/* Harness Control Bar */}
      <View class="flex-row items-center gap-2 px-3 py-1.5 border-b border-border bg-chrome">
        <Text testID="wf-harness-state" class="text-xs font-mono text-ink-secondary">
          {`route:${activeRoute()}|wfEnabled:${String(isSpacePluginEnabled("core.workflows"))}|runParam:${activeRouteParams().runId ?? ""}`}
        </Text>
        <ToneButton
          testID="harness-toggle-sidebar"
          variant="ghost"
          size="sm"
          label="Sidebar"
          onPress={() => showSidebar.update((v) => !v)}
        />
        <ToneButton
          testID="harness-disable-plugin"
          variant="ghost"
          size="sm"
          label="Disable Plugin"
          onPress={() => syncSpacePluginEnabled("sp-wf-1", "core.workflows", false)}
        />
        <ToneButton
          testID="harness-enable-plugin"
          variant="ghost"
          size="sm"
          label="Enable Plugin"
          onPress={() => syncSpacePluginEnabled("sp-wf-1", "core.workflows", true)}
        />
        <ToneButton
          testID="harness-deeplink-run"
          variant="ghost"
          size="sm"
          label="DeepLink Run"
          onPress={() => navigate("workflows", { runId: "run-hitl-1" })}
        />
      </View>

      <View class="flex-1 flex-row overflow-hidden">
        <If when={showSidebar()}>
          <Sidebar />
        </If>
        <View class="flex-1 min-w-0">
          <WorkflowsView />
        </View>
      </View>

      <ToneToastHost />
    </View>
  );
}

mount(WorkflowsTestHarness);
