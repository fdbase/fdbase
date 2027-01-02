/**
 * EffectiveRuntimePane — Pre-run & live "Effective Runtime Snapshot" inspector
 * powered by `harnessInspectEffectiveRuntime` and `local_run_runtime_snapshot` events (ZC-32).
 * - Displays engine/protocol/model, sandbox backend & allowed roots, sanitized applied env,
 *   explicitly blocked env keys, mounted MCP servers, MemoryHub bridge status, and config epoch.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import type { EffectiveRuntimeSnapshot } from "../../lib/types";
import { ToneBadge, ToneButton, ToneCopyButton, ToneEmpty } from "../../ui";
import { G2 } from "./motionPresets";

export interface EffectiveRuntimePaneProps {
  snapshot: EffectiveRuntimeSnapshot | null;
  loading?: boolean;
  configStaleEpoch?: number | null;
  onRefresh: () => void;
  onReconnect?: () => void;
  testID?: string;
}

export function EffectiveRuntimePane(props: EffectiveRuntimePaneProps): JSX.Element {
  const memoryHubLabel = () => {
    const state = props.snapshot?.memoryHub.state;
    if (state === "active") return t("settings.runtime.memoryHub.active");
    if (state === "degraded_noop") return t("settings.runtime.memoryHub.degraded_noop");
    if (state === "disabled") return t("settings.runtime.memoryHub.disabled");
    return t("settings.runtime.memoryHub.unbound");
  };

  return (
    <View
      testID={props.testID ?? "agent-effective-runtime-pane"}
      class="flex-1 bg-background flex-col min-h-0"
    >
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
        <Text class="text-base font-medium text-ink-secondary">
          {t("settings.runtime.title")}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <If when={Boolean(props.snapshot)}>
            <ToneCopyButton
              text={() => JSON.stringify(props.snapshot, null, 2)}
              tooltip={t("settings.diag.copySnapshot")}
              size="icon"
            />
          </If>
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("common.refresh")}
            busy={Boolean(props.loading)}
            testID="runtime-inspect-refresh-btn"
            onPress={props.onRefresh}
          />
        </View>
      </View>

      <If
        when={Boolean(props.snapshot)}
        else={
          <ToneEmpty
            title={t("settings.runtime.title")}
            actionLabel={t("settings.runtime.inspect")}
            onAction={props.onRefresh}
          />
        }
      >
        <Scroll class="flex-1" contentClass="p-3 gap-3">
          <If when={props.configStaleEpoch != null}>
            <View
              testID="runtime-epoch-stale-card"
              style={G2}
              class="rounded-md bg-warning/12 px-3 py-2 gap-2"
            >
              <Text class="text-base text-foreground">
                {t("settings.runtime.configChangedBanner", {
                  epoch: props.configStaleEpoch ?? props.snapshot?.configEpoch ?? 1,
                })}
              </Text>
              <If when={Boolean(props.onReconnect)}>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("settings.runtime.reconnectAction")}
                  testID="runtime-reconnect-btn"
                  onPress={() => props.onReconnect?.()}
                />
              </If>
            </View>
          </If>

          {/* Engine, Sandbox, Permission & MemoryHub */}
          <View style={G2} class="rounded-lg bg-surface p-3 gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">{t("settings.runtime.engine")}</Text>
              <Text class="text-sm font-mono text-foreground">{props.snapshot?.engine ?? ""}</Text>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">{t("settings.runtime.protocol")}</Text>
              <Text class="text-sm font-mono text-foreground">{props.snapshot?.protocol ?? ""}</Text>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">{t("settings.runtime.sandbox")}</Text>
              <Text class="text-sm font-mono text-foreground">
                {props.snapshot?.sandboxBackend ?? ""}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">{t("settings.permissions.modeLabel")}</Text>
              <ToneBadge
                label={props.snapshot?.permissionMode ?? "guarded"}
                tone={props.snapshot?.planMode ? "neutral" : "warning"}
              />
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">{t("settings.runtime.memoryHub")}</Text>
              <ToneBadge
                label={memoryHubLabel()}
                tone={props.snapshot?.memoryHub.bridged ? "success" : "neutral"}
              />
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">
                {t("settings.runtime.configEpoch", { epoch: props.snapshot?.configEpoch ?? 1 })}
              </Text>
              <If when={Boolean(props.snapshot?.trustedProxyActive)}>
                <ToneBadge label={t("settings.runtime.proxyActive")} tone="neutral" />
              </If>
            </View>
          </View>

          {/* Allowed Roots */}
          <If when={(props.snapshot?.allowedRoots.length ?? 0) > 0}>
            <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
              <Text class="text-base font-medium text-ink-secondary">
                {t("settings.runtime.allowedRoots")}
              </Text>
              <Each of={props.snapshot?.allowedRoots ?? []} key={(r) => r}>
                {(root) => (
                  <Text class="text-sm font-mono text-foreground truncate">{root()}</Text>
                )}
              </Each>
            </View>
          </If>

          {/* Mounted MCP Servers */}
          <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base font-medium text-ink-secondary">
                {t("settings.runtime.mountedMcp")}
              </Text>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {t("settings.runtime.mcpToolsCount", {
                  count: props.snapshot?.totalMcpTools ?? 0,
                })}
              </Text>
            </View>
            <Each of={props.snapshot?.mcpServers ?? []} key={(s) => s.name}>
              {(srv) => (
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-sm font-mono text-foreground truncate">{srv().name}</Text>
                  <Text class="text-sm text-ink-tertiary">{srv().transport}</Text>
                </View>
              )}
            </Each>
          </View>

          {/* Applied Env (Redacted) */}
          <If when={(props.snapshot?.appliedEnv.length ?? 0) > 0}>
            <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
              <Text class="text-base font-medium text-ink-secondary">
                {t("settings.runtime.appliedEnv")}
              </Text>
              <Each of={props.snapshot?.appliedEnv ?? []} key={(e) => e.key}>
                {(entry) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-sm font-mono text-foreground">{entry().key}</Text>
                    <Text class="text-sm font-mono text-ink-tertiary truncate">
                      {entry().valuePreview}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Blocked Env */}
          <If when={(props.snapshot?.blockedEnv.length ?? 0) > 0}>
            <View style={G2} class="rounded-lg bg-destructive/8 p-3 gap-1.5">
              <Text class="text-base font-medium text-destructive">
                {t("settings.runtime.blockedEnv")}
              </Text>
              <Each of={props.snapshot?.blockedEnv ?? []} key={(e) => e.key}>
                {(entry) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-sm font-mono text-destructive">{entry().key}</Text>
                    <Text class="text-sm text-ink-secondary truncate">{entry().reason}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </Scroll>
      </If>
    </View>
  );
}
