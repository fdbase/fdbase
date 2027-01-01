/**
 * EffectiveRuntimePane — Inspector pane displaying the frozen or live
 * `EffectiveRuntimeSnapshot` from `harness.inspectEffectiveRuntime` (`ZC-32`).
 *
 * - Exact 1:1 camelCase schema parity with Rust `edge-core/src/harness/runtime_inspector.rs`.
 * - Surfaces engine/protocol/sandbox/permission/folder-trust, Memory boundary (`OwnMemoryMode`
 *   & `MemoryHub` MCP bridge), effective MCP servers, redacted `appliedEnv`, explicitly
 *   `blockedEnv` (e.g. `LD_PRELOAD` / external `HTTP_PROXY`), and trusted internal proxy/CA.
 * - Shows a `reconnect_required` banner whenever `configEpoch` advances for an active session,
 *   powered by `../../lib/configEffectScope.ts`.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { getConfigEffectMeta } from "../../lib/configEffectScope";
import { resolvedLocale } from "../../lib/i18n";
import { ToneBadge, ToneButton, ToneCopyButton, ToneEmpty, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  G2,
  resolveMotionStyle,
} from "./motionPresets";

export interface RedactedEnvEntry {
  key: string;
  value: string;
  redacted: boolean;
  source: string;
}

export interface BlockedEnvEntry {
  key: string;
  reason: string;
}

export interface EffectiveMcpServerSummary {
  name: string;
  transport: string;
  source: string;
}

export interface RedactedNetworkProxyConfig {
  enabled: boolean;
  httpProxy?: string | null;
  httpsProxy?: string | null;
  allProxy?: string | null;
  noProxy?: string | null;
  customCaPemPath?: string | null;
}

/** Matches Rust `edge_core::harness::runtime_inspector::EffectiveRuntimeSnapshot` 1:1. */
export interface EffectiveRuntimeSnapshot {
  engine: string;
  protocol: string;
  resolvedBinary?: string | null;
  workingDir: string;
  model?: string | null;
  reasoningEffort?: string | null;
  planMode: boolean;
  permissionMode: string;
  folderTrustLevel?: string | null;
  ownMemoryMode: string;
  ownMemoryEffective: string;
  memoryHubMcpAttached: boolean;
  appliedEnv: RedactedEnvEntry[];
  blockedEnv: BlockedEnvEntry[];
  mcpServers: EffectiveMcpServerSummary[];
  networkProxy: RedactedNetworkProxyConfig;
  configEpoch: number;
  warnings: string[];
}

export interface EffectiveRuntimePaneProps {
  snapshot: EffectiveRuntimeSnapshot | null;
  loading?: boolean;
  error?: string | null;
  /** Latest broadcast `configEpoch` from Edge; if `> snapshot.configEpoch`, displays reconnect banner. */
  currentConfigEpoch?: number | null;
  /** Explicit override to show `reconnect_required` banner. */
  reconnectRequired?: boolean;
  reconnecting?: boolean;
  onRefresh?: () => void;
  onReconnect?: () => void | Promise<void>;
  testIDPrefix?: string;
}

function InfoRow(props: { label: string; value: string; mono?: boolean }): JSX.Element {
  return (
    <View class="flex-row items-center justify-between gap-3 py-1">
      <Text class="text-xs text-ink-tertiary shrink-0">{props.label}</Text>
      <Text
        class={`text-xs text-foreground truncate flex-1 text-right tabular-nums ${
          props.mono ? "font-mono" : "font-medium"
        }`}
      >
        {props.value}
      </Text>
    </View>
  );
}

export function EffectiveRuntimePane(props: EffectiveRuntimePaneProps): JSX.Element {
  const envExpanded = signal(false);
  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "effective-runtime-pane";

  const needsReconnect = (): boolean => {
    if (props.reconnectRequired) return true;
    const snap = props.snapshot;
    if (
      snap &&
      typeof props.currentConfigEpoch === "number" &&
      Number.isFinite(props.currentConfigEpoch) &&
      props.currentConfigEpoch > snap.configEpoch
    ) {
      return true;
    }
    return false;
  };

  const reconnectMeta = () => getConfigEffectMeta("reconnect_required");

  const copyJson = (): string => {
    if (!props.snapshot) return "";
    try {
      return JSON.stringify(props.snapshot, null, 2);
    } catch {
      return "";
    }
  };

  return (
    <View testID={prefix()} class="flex-1 min-h-0 flex-col bg-background">
      {/* Header */}
      <View class="px-3.5 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="shield" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm font-semibold text-foreground truncate">
            {isEn() ? "Effective runtime" : "生效环境摘要"}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(props.snapshot)}>
            <ToneCopyButton
              text={() => copyJson()}
              size="icon"
              tooltip={isEn() ? "Copy redacted snapshot" : "复制脱敏快照"}
              testID={`${prefix()}-copy`}
            />
          </If>
          <If when={Boolean(props.onRefresh)}>
            <ToneButton
              variant="ghost"
              size="icon"
              busy={Boolean(props.loading)}
              accessibilityLabel={isEn() ? "Refresh runtime snapshot" : "刷新生效环境"}
              testID={`${prefix()}-refresh`}
              onPress={() => props.onRefresh?.()}
            >
              <ToneIcon name="refresh-cw" size={13} class="tint-ink-secondary" />
            </ToneButton>
          </If>
        </View>
      </View>

      {/* Reconnect Required Banner (ZC-32) */}
      <If when={needsReconnect()}>
        <View
          testID={`${prefix()}-reconnect-banner`}
          class="px-3.5 py-2.5 bg-warning/10 border-b border-warning/30 flex-row items-center justify-between gap-2 flex-wrap"
        >
          <View class="flex-1 min-w-[180px] gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <ToneBadge label={reconnectMeta().label} tone="warning" />
              <Text class="text-xs font-medium text-foreground">
                {isEn() ? "Runtime config updated" : "底层运行配置已更新"}
              </Text>
            </View>
            <Text class="text-xs text-ink-secondary">{reconnectMeta().description}</Text>
          </View>
          <If when={Boolean(props.onReconnect)}>
            <ToneButton
              variant="primary"
              size="sm"
              label={isEn() ? "Smooth reconnect" : "平滑重连"}
              busy={Boolean(props.reconnecting)}
              testID={`${prefix()}-reconnect-btn`}
              onPress={() => void props.onReconnect?.()}
            />
          </If>
        </View>
      </If>

      <If when={Boolean(props.error)}>
        <View class="px-3.5 py-2 bg-destructive/8 border-b border-destructive/20">
          <Text class="text-xs text-destructive">{props.error ?? ""}</Text>
        </View>
      </If>

      <If
        when={Boolean(props.snapshot)}
        else={
          <View testID={`${prefix()}-empty`} class="flex-1 items-center justify-center p-6">
            <ToneEmpty
              title={
                props.loading
                  ? isEn()
                    ? "Inspecting runtime…"
                    : "正在采集生效环境…"
                  : isEn()
                    ? "No runtime snapshot"
                    : "暂无生效环境快照"
              }
              description={
                isEn()
                  ? "Start or inspect a local harness session to view exact sanitized env, MCP, memory, and sandbox boundaries."
                  : "启动或探测本地引擎会话后，可在此查看脱敏环境变量、拦截键、MCP 与沙箱权限边界。"
              }
            />
          </View>
        }
      >
        <Scroll class="flex-1 min-h-0">
          <View class="p-3.5 gap-3">
            {/* 1. Engine & Sandbox */}
            <View style={G2} class="rounded-xl bg-surface p-3 gap-1">
              <View class="flex-row items-center justify-between gap-2 pb-1">
                <Text class="text-xs font-semibold text-foreground">
                  {isEn() ? "Engine & Sandbox" : "引擎与沙箱权限"}
                </Text>
                <ToneBadge
                  label={`epoch #${props.snapshot!.configEpoch}`}
                  tone="neutral"
                />
              </View>
              <InfoRow label={isEn() ? "Engine" : "引擎"} value={props.snapshot!.engine} mono />
              <InfoRow label={isEn() ? "Protocol" : "协议"} value={props.snapshot!.protocol} mono />
              <If when={Boolean(props.snapshot!.resolvedBinary)}>
                <InfoRow
                  label={isEn() ? "Binary" : "二进制路径"}
                  value={props.snapshot!.resolvedBinary ?? ""}
                  mono
                />
              </If>
              <InfoRow
                label={isEn() ? "Working dir" : "工作目录"}
                value={props.snapshot!.workingDir}
                mono
              />
              <If when={Boolean(props.snapshot!.model)}>
                <InfoRow
                  label={isEn() ? "Model" : "模型"}
                  value={props.snapshot!.model ?? ""}
                  mono
                />
              </If>
              <InfoRow
                label={isEn() ? "Permission mode" : "执行权限"}
                value={
                  props.snapshot!.planMode
                    ? `${props.snapshot!.permissionMode} · Plan`
                    : props.snapshot!.permissionMode
                }
              />
              <If when={Boolean(props.snapshot!.folderTrustLevel)}>
                <InfoRow
                  label={isEn() ? "Folder trust" : "目录信任"}
                  value={props.snapshot!.folderTrustLevel ?? ""}
                />
              </If>
            </View>

            {/* 2. Memory Boundary */}
            <View style={G2} class="rounded-xl bg-surface p-3 gap-1">
              <Text class="text-xs font-semibold text-foreground pb-1">
                {isEn() ? "Memory boundary" : "记忆隔离边界"}
              </Text>
              <InfoRow
                label={isEn() ? "Own memory mode" : "自有记忆策略"}
                value={props.snapshot!.ownMemoryMode}
              />
              <InfoRow
                label={isEn() ? "Effective" : "生效状态"}
                value={props.snapshot!.ownMemoryEffective}
              />
              <InfoRow
                label={isEn() ? "Space MemoryHub MCP" : "空间 MemoryHub 桥接"}
                value={
                  props.snapshot!.memoryHubMcpAttached
                    ? isEn()
                      ? "Attached"
                      : "已自动桥接"
                    : isEn()
                      ? "Detached"
                      : "未挂载"
                }
              />
            </View>

            {/* 3. Blocked Env (Explicit security transparency) */}
            <If when={props.snapshot!.blockedEnv.length > 0}>
              <View
                testID={`${prefix()}-blocked-env`}
                style={G2}
                class="rounded-xl bg-destructive/8 border border-destructive/30 p-3 gap-2"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-semibold text-destructive">
                    {isEn() ? "Blocked environment variables" : "已拦截的敏感环境变量"}
                  </Text>
                  <ToneBadge
                    label={String(props.snapshot!.blockedEnv.length)}
                    tone="danger"
                  />
                </View>
                <Each of={props.snapshot!.blockedEnv} key={(entry) => entry.key}>
                  {(entry) => (
                    <View class="gap-0.5 py-0.5">
                      <Text class="text-xs font-mono font-medium text-foreground">
                        {entry().key}
                      </Text>
                      <Text class="text-xs text-ink-secondary">{entry().reason}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* 4. MCP Servers */}
            <View style={G2} class="rounded-xl bg-surface p-3 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-semibold text-foreground">
                  {isEn() ? "Effective MCP servers" : "生效 MCP 服务"}
                </Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {props.snapshot!.mcpServers.length}
                </Text>
              </View>
              <If
                when={props.snapshot!.mcpServers.length > 0}
                else={
                  <Text class="text-xs text-ink-tertiary">
                    {isEn() ? "No MCP servers attached." : "未挂载外部 MCP 服务。"}
                  </Text>
                }
              >
                <View class="gap-1.5">
                  <Each of={props.snapshot!.mcpServers} key={(m) => `${m.name}:${m.source}`}>
                    {(mcp) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-medium text-foreground truncate flex-1">
                          {mcp().name}
                        </Text>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                          <ToneBadge label={mcp().transport} tone="neutral" />
                          <Text class="text-xs text-ink-tertiary">{mcp().source}</Text>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>

            {/* 5. Network Proxy & Custom CA */}
            <View style={G2} class="rounded-xl bg-surface p-3 gap-1">
              <View class="flex-row items-center justify-between gap-2 pb-1">
                <Text class="text-xs font-semibold text-foreground">
                  {isEn() ? "Network proxy & CA" : "受信任代理与 CA"}
                </Text>
                <ToneBadge
                  label={
                    props.snapshot!.networkProxy.enabled
                      ? isEn()
                        ? "Active"
                        : "已启用"
                      : isEn()
                        ? "Direct"
                        : "直连"
                  }
                  tone={props.snapshot!.networkProxy.enabled ? "accent" : "neutral"}
                />
              </View>
              <If when={Boolean(props.snapshot!.networkProxy.httpsProxy)}>
                <InfoRow
                  label="HTTPS_PROXY"
                  value={props.snapshot!.networkProxy.httpsProxy ?? ""}
                  mono
                />
              </If>
              <If when={Boolean(props.snapshot!.networkProxy.httpProxy)}>
                <InfoRow
                  label="HTTP_PROXY"
                  value={props.snapshot!.networkProxy.httpProxy ?? ""}
                  mono
                />
              </If>
              <If when={Boolean(props.snapshot!.networkProxy.customCaPemPath)}>
                <InfoRow
                  label={isEn() ? "Custom CA" : "自定义 CA"}
                  value={props.snapshot!.networkProxy.customCaPemPath ?? ""}
                  mono
                />
              </If>
            </View>

            {/* 6. Applied Env (Collapsible, redacted) */}
            <Collapsible
              open={envExpanded()}
              reveal
              revealSpring={COLLAPSIBLE_REVEAL_SPRING}
              style={G2}
              class="rounded-xl bg-surface p-3 gap-2"
              content={
                <View testID={`${prefix()}-applied-env-list`} class="gap-1.5 pt-1 border-t border-border">
                  <Each of={props.snapshot!.appliedEnv} key={(e) => e.key}>
                    {(entry) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-mono text-foreground shrink-0">
                          {entry().key}
                        </Text>
                        <View class="flex-row items-center gap-1.5 flex-1 min-w-0 justify-end">
                          <Text class="text-xs font-mono text-ink-secondary truncate">
                            {entry().value}
                          </Text>
                          <If when={entry().redacted}>
                            <ToneBadge label={isEn() ? "Masked" : "已打码"} tone="neutral" />
                          </If>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              }
            >
              <Button
                testID={`${prefix()}-applied-env-toggle`}
                accessibilityState={{ expanded: envExpanded() }}
                style={resolveMotionStyle(AGENT_MOTION.hover)}
                onPress={() => envExpanded.update((v) => !v)}
                class="w-full flex-row items-center justify-between gap-2"
              >
                <Text class="text-xs font-semibold text-foreground tabular-nums">
                  {isEn()
                    ? `Applied env (${props.snapshot!.appliedEnv.length})`
                    : `生效环境变量（${props.snapshot!.appliedEnv.length}）`}
                </Text>
                <ToneIcon
                  name={envExpanded() ? "chevron-down" : "chevron-right"}
                  size={12}
                  class="tint-ink-tertiary"
                />
              </Button>
            </Collapsible>

            {/* 7. Warnings */}
            <If when={props.snapshot!.warnings.length > 0}>
              <View style={G2} class="rounded-xl bg-warning/10 border border-warning/30 p-3 gap-1">
                <Text class="text-xs font-semibold text-attention">
                  {isEn() ? "Warnings" : "注意事项"}
                </Text>
                <Each of={props.snapshot!.warnings} key={(w, idx) => `w-${idx}-${w}`}>
                  {(w) => <Text class="text-xs text-ink-secondary">{w()}</Text>}
                </Each>
              </View>
            </If>
          </View>
        </Scroll>
      </If>
    </View>
  );
}
