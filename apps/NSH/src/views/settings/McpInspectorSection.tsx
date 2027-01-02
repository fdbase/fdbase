/**
 * McpInspectorSection — Runtime health diagnostics, circuit-breaker recovery,
 * and interactive JSON tool playground for a connected MCP Server.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { formatLocaleDate, t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { McpDiscoveredTool, McpServerSummary } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
} from "../../ui";
import { SettingsHiddenDetail } from "./SettingsVisualCards";

export interface McpInspectorSectionProps {
  server: McpServerSummary;
  spaceId: string;
  onEdit: (server: McpServerSummary) => void;
  onServerUpdated: (server: McpServerSummary) => void;
  onDeleted: (serverId: string) => void;
}

function buildSkeletonArgsJson(schema?: Record<string, unknown> | null): string {
  if (!schema || typeof schema !== "object") return "{}";
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) {
    return "{}";
  }
  const entries = Object.entries(rawProps as Record<string, unknown>);
  if (entries.length === 0) return "{}";

  const skeleton: Record<string, unknown> = {};
  for (const [key, propDef] of entries) {
    const typeVal =
      propDef && typeof propDef === "object" && !Array.isArray(propDef)
        ? (propDef as Record<string, unknown>).type
        : undefined;
    if (typeVal === "number" || typeVal === "integer") {
      skeleton[key] = 0;
    } else if (typeVal === "boolean") {
      skeleton[key] = false;
    } else if (typeVal === "array") {
      skeleton[key] = [];
    } else if (typeVal === "object") {
      skeleton[key] = {};
    } else {
      skeleton[key] = "";
    }
  }
  return JSON.stringify(skeleton, null, 2);
}

function formatInvocationOutput(content: unknown): string {
  if (typeof content === "string") return content;
  try {
    return JSON.stringify(content, null, 2);
  } catch {
    return String(content);
  }
}

export function McpInspectorSection(props: McpInspectorSectionProps): JSX.Element {
  const syncing = signal(false);
  const resettingCircuit = signal(false);
  const deleting = signal(false);
  const deleteConfirmOpen = signal(false);

  const expandedToolName = signal<string | null>(null);
  const playgroundArgs = signal("{}");
  const playgroundError = signal("");
  const playgroundRunning = signal(false);
  const playgroundOutput = signal<string | null>(null);
  const playgroundIsError = signal(false);

  let lastServerId = props.server.id;
  effect(() => {
    const serverId = props.server.id;
    if (serverId !== lastServerId) {
      lastServerId = serverId;
      queueMicrotask(() => {
        expandedToolName.set(null);
        playgroundArgs.set("{}");
        playgroundError.set("");
        playgroundRunning.set(false);
        playgroundOutput.set(null);
        playgroundIsError.set(false);
      });
    }
  });

  const serverTarget = (): string => {
    if (props.server.transport === "http") {
      return props.server.endpoint_url ?? "—";
    }
    const cmd = props.server.command ?? "";
    const args = (props.server.args ?? []).join(" ");
    return args ? `${cmd} ${args}`.trim() : cmd || "—";
  };

  const handleSync = async () => {
    if (syncing()) return;
    syncing.set(true);
    try {
      const res = await apiClient.syncMcpServer(props.server.id);
      const updated = res.server ?? props.server;
      const count = res.tools_synced ?? updated.discovered_tools?.length ?? 0;
      props.onServerUpdated(updated);
      pushToast({
        title: t("settings.plugins.mcp.toastSynced", { count }),
        severity: "success",
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      pushToast({
        title: t("settings.plugins.mcp.toastSyncFailed", { reason }),
        severity: "danger",
      });
    } finally {
      syncing.set(false);
    }
  };

  const handleResetCircuit = async () => {
    if (resettingCircuit()) return;
    resettingCircuit.set(true);
    try {
      const updated = await apiClient.updateMcpServer(props.server.id, {
        reset_circuit: true,
      });
      props.onServerUpdated(updated);
      pushToast({
        title: t("settings.plugins.mcp.toastCircuitReset"),
        severity: "success",
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      pushToast({
        title: reason,
        severity: "danger",
      });
    } finally {
      resettingCircuit.set(false);
    }
  };

  const handleDelete = async () => {
    if (deleting()) return;
    deleting.set(true);
    try {
      const deletedId = props.server.id;
      const deletedName = props.server.name;
      await apiClient.deleteMcpServer(deletedId);
      deleteConfirmOpen.set(false);
      pushToast({
        title: t("settings.plugins.mcp.toastDeleted", { name: deletedName }),
        severity: "success",
      });
      props.onDeleted(deletedId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      pushToast({
        title: reason,
        severity: "danger",
      });
    } finally {
      deleting.set(false);
    }
  };

  const toggleTool = (tool: McpDiscoveredTool) => {
    if (expandedToolName() === tool.name) {
      expandedToolName.set(null);
      return;
    }
    expandedToolName.set(tool.name);
    playgroundArgs.set(buildSkeletonArgsJson(tool.input_schema));
    playgroundError.set("");
    playgroundOutput.set(null);
    playgroundIsError.set(false);
  };

  const handleRunTool = async (toolName: string) => {
    if (playgroundRunning()) return;

    const raw = playgroundArgs().trim() || "{}";
    let parsedArgs: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        playgroundError.set(t("settings.plugins.mcp.invalidArgsJson"));
        return;
      }
      parsedArgs = parsed as Record<string, unknown>;
    } catch {
      playgroundError.set(t("settings.plugins.mcp.invalidArgsJson"));
      return;
    }

    playgroundError.set("");
    playgroundRunning.set(true);
    try {
      const res = await apiClient.invokeMcpTool(props.server.id, {
        tool_name: toolName,
        arguments: parsedArgs,
        space_id: props.spaceId,
      });
      if (res.is_error || !res.ok) {
        playgroundIsError.set(true);
        playgroundOutput.set(
          res.error ? res.error : formatInvocationOutput(res.content),
        );
      } else {
        playgroundIsError.set(false);
        playgroundOutput.set(formatInvocationOutput(res.content));
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      playgroundIsError.set(true);
      playgroundOutput.set(reason);
    } finally {
      playgroundRunning.set(false);
    }
  };

  return (
    <View class="gap-6">
      {/* Section A: Connection & Runtime Health */}
      <View testID="mcp-inspector-health" class="gap-2.5">
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.mcp.healthSection")}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <ToneButton
              testID="mcp-sync-btn"
              variant="secondary"
              size="sm"
              busy={syncing()}
              label={
                syncing()
                  ? t("settings.plugins.action.syncing")
                  : t("settings.plugins.action.syncTools")
              }
              onPress={() => void handleSync()}
            >
              <ToneIcon name="refresh-cw" size={13} class="tint-foreground" />
            </ToneButton>
            <ToneButton
              testID="mcp-edit-btn"
              variant="secondary"
              size="sm"
              label={t("settings.plugins.action.edit")}
              onPress={() => props.onEdit(props.server)}
            >
              <ToneIcon name="pencil" size={13} class="tint-foreground" />
            </ToneButton>
            <ToneButton
              testID="mcp-delete-btn"
              variant="ghost"
              size="sm"
              label={t("settings.plugins.action.delete")}
              onPress={() => deleteConfirmOpen.set(true)}
            >
              <ToneIcon name="trash-2" size={13} class="tint-destructive" />
            </ToneButton>
          </View>
        </View>

        <View
          style={G2}
          class="rounded-[14px] bg-surface border border-border p-4 gap-2.5"
        >
          {/* Transport */}
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-sm text-ink-tertiary">
              {t("settings.plugins.mcp.transport")}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <ToneIcon
                name={props.server.transport === "stdio" ? "terminal" : "blocks"}
                size={13}
                class="tint-ink-secondary"
              />
              <Text class="text-base font-mono font-medium text-foreground">
                {props.server.transport === "stdio" ? "Stdio" : "HTTP"}
              </Text>
            </View>
          </View>

          {/* Target */}
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-sm text-ink-tertiary">
              {t("settings.plugins.mcp.target")}
            </Text>
            <SettingsHiddenDetail
              label={
                props.server.transport === "stdio"
                  ? t("settings.detail.localTool")
                  : t("settings.detail.remoteService")
              }
              value={serverTarget() === "—" ? "" : serverTarget()}
              icon={props.server.transport === "stdio" ? "terminal" : "globe"}
              testID="mcp-inspector-target-detail"
            />
          </View>

          {/* Managed Encrypted Headers */}
          <If when={Boolean(props.server.has_headers_secret)}>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-sm text-ink-tertiary">Headers</Text>
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="lock" size={12} class="tint-ink-secondary" />
                <Text class="text-sm text-ink-secondary">
                  {t("settings.plugins.mcp.headersManaged")}
                </Text>
              </View>
            </View>
          </If>

          {/* Consecutive Failures */}
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-sm text-ink-tertiary">
              {t("settings.plugins.mcp.failures")}
            </Text>
            <Text
              class={`text-base font-mono tabular-nums ${
                (props.server.consecutive_failures ?? 0) > 0
                  ? "text-destructive font-medium"
                  : "text-foreground"
              }`}
            >
              {String(props.server.consecutive_failures ?? 0)}
            </Text>
          </View>

          {/* Last Error */}
          <If when={Boolean(props.server.last_error)}>
            <View class="pt-1 border-t border-border gap-1">
              <Text class="text-sm text-ink-tertiary">
                {t("settings.plugins.mcp.lastError")}
              </Text>
              <Text class="text-sm font-mono text-destructive leading-relaxed">
                {props.server.last_error}
              </Text>
            </View>
          </If>

          {/* Circuit Breaker Open Row */}
          <If when={Boolean(props.server.circuit_open_until)}>
            <View
              style={G2}
              class="mt-1 rounded-[10px] bg-warning/10 border border-warning/30 px-3 py-2.5 flex-row items-center justify-between gap-3"
            >
              <View class="flex-1 min-w-0 flex-row items-center gap-2">
                <ToneIcon name="alert-circle" size={14} class="tint-attention" />
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-sm font-medium text-attention">
                    {t("settings.plugins.status.circuitOpen")}
                  </Text>
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums truncate">
                    {formatLocaleDate(props.server.circuit_open_until!)}
                  </Text>
                </View>
              </View>
              <ToneButton
                testID="mcp-reset-circuit-btn"
                variant="secondary"
                size="sm"
                busy={resettingCircuit()}
                label={t("settings.plugins.action.resetCircuit")}
                onPress={() => void handleResetCircuit()}
              />
            </View>
          </If>
        </View>
      </View>

      {/* Section B: Interactive Tool Playground */}
      <View testID="mcp-tool-playground" class="gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.mcp.playgroundTitle")}
          </Text>
          <If when={(props.server.discovered_tools ?? []).length > 0}>
            <ToneBadge
              label={String((props.server.discovered_tools ?? []).length)}
              tone="neutral"
            />
          </If>
        </View>

        <If
          when={(props.server.discovered_tools ?? []).length > 0}
          else={
            <View
              style={G2}
              class="rounded-[14px] bg-surface border border-border p-5 items-center gap-3"
            >
              <ToneIcon name="blocks" size={20} class="tint-ink-tertiary" />
              <Text class="text-sm text-ink-secondary text-center">
                {t("settings.plugins.mcp.noTools")}
              </Text>
              <ToneButton
                variant="secondary"
                size="sm"
                busy={syncing()}
                label={
                  syncing()
                    ? t("settings.plugins.action.syncing")
                    : t("settings.plugins.action.syncTools")
                }
                onPress={() => void handleSync()}
              >
                <ToneIcon name="refresh-cw" size={13} class="tint-foreground" />
              </ToneButton>
            </View>
          }
        >
          <View class="gap-2">
            <Each of={props.server.discovered_tools ?? []} key={(tool) => tool.name}>
              {(tool) => (
                <View
                  style={G2}
                  class="rounded-[12px] bg-surface border border-border overflow-hidden"
                >
                  <Button
                    testID={`mcp-tool-toggle-${tool().name}`}
                    accessibilityLabel={tool().name}
                    style={MOTION.hover}
                    onPress={() => toggleTool(tool())}
                    class="w-full px-4 py-3 flex-row items-start justify-between gap-3 hover:bg-tint-field"
                  >
                    <View class="flex-1 min-w-0 flex-row items-start gap-2.5">
                      <View class="pt-0.5">
                        <ToneIcon
                          name={
                            expandedToolName() === tool().name
                              ? "chevron-down"
                              : "chevron-right"
                          }
                          size={14}
                          class="tint-ink-secondary"
                        />
                      </View>
                      <View class="flex-1 min-w-0 gap-1">
                        <Text class="text-base font-mono font-medium text-foreground">
                          {tool().name}
                        </Text>
                        <If when={Boolean(tool().description)}>
                          <Text class="text-sm text-ink-secondary leading-relaxed">
                            {tool().description}
                          </Text>
                        </If>
                      </View>
                    </View>
                    <ToneBadge
                      label={
                        tool().read_only
                          ? t("settings.plugins.detail.riskReadOnly")
                          : t("settings.plugins.detail.riskApproval")
                      }
                      tone={tool().read_only ? "neutral" : "warning"}
                    />
                  </Button>

                  <If when={expandedToolName() === tool().name}>
                    <View class="px-4 pb-4 pt-3 border-t border-border gap-3">
                      <ToneInput
                        testID="mcp-playground-args"
                        multiline={true}
                        label={t("settings.plugins.mcp.argsLabel")}
                        placeholder="{}"
                        value={playgroundArgs()}
                        error={playgroundError() || null}
                        inputClass="font-mono text-sm min-h-[84px]"
                        onChange={(v) => {
                          playgroundArgs.set(v);
                          if (playgroundError()) playgroundError.set("");
                        }}
                      />

                      <View class="flex-row items-center justify-end">
                        <ToneButton
                          testID="mcp-playground-run"
                          variant="primary"
                          size="sm"
                          busy={playgroundRunning()}
                          label={
                            playgroundRunning()
                              ? t("settings.plugins.mcp.runningTool")
                              : t("settings.plugins.mcp.runTool")
                          }
                          onPress={() => void handleRunTool(tool().name)}
                        />
                      </View>

                      <If when={playgroundOutput() !== null}>
                        <View class="gap-1.5">
                          <Text class="text-sm font-medium text-ink-secondary">
                            {t("settings.plugins.mcp.resultLabel")}
                          </Text>
                          <View
                            testID="mcp-playground-output"
                            style={G2}
                            class={`rounded-[10px] border px-3 py-2.5 ${
                              playgroundIsError()
                                ? "bg-destructive/10 border-destructive/30"
                                : "bg-tint-field border-border"
                            }`}
                          >
                            <Text
                              class={`text-sm font-mono leading-relaxed ${
                                playgroundIsError() ? "text-destructive" : "text-foreground"
                              }`}
                            >
                              {playgroundOutput()}
                            </Text>
                          </View>
                        </View>
                      </If>
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* Irreversible Delete Confirmation Dialog */}
      <If when={deleteConfirmOpen()}>
        <ToneDialog
          open={deleteConfirmOpen()}
          role="alertdialog"
          testID="mcp-delete-dialog"
          title={t("settings.plugins.mcp.deleteConfirmTitle")}
          description={t("settings.plugins.mcp.deleteConfirmDesc", {
            name: props.server.name,
          })}
          onClose={() => deleteConfirmOpen.set(false)}
          footer={
            <View class="flex-row items-center justify-end gap-2">
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={deleting()}
                onPress={() => deleteConfirmOpen.set(false)}
              />
              <ToneButton
                testID="mcp-delete-confirm-btn"
                variant="danger"
                busy={deleting()}
                label={t("settings.plugins.action.delete")}
                onPress={() => void handleDelete()}
              />
            </View>
          }
        />
      </If>
    </View>
  );
}
