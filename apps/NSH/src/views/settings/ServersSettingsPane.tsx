/**
 * ServersSettingsPane — Clean Codync grouped rows for Local PG17 supervisor,
 * saved server profiles (with enterprise policy lock badges), LAN discovery,
 * TLS cert inspection, Pair Code & OIDC login, and collapsible Trusted Network
 * Proxy / Custom CA configuration (`ZC-23`).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeServerId,
  authToken,
  hydrateServersAndBootstrap,
  localServerStatus,
  pushToast,
  servers,
  switchServer,
} from "../../lib/store";
import type { CertInfo, LanService, ServerProbeResult, ServerProfile } from "../../lib/types";
import { ToneBadge, ToneButton, ToneDialog, ToneIcon, ToneInput, ToneSwitch } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { BackupAndSyncSection } from "./BackupAndSyncSection";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export function ServersSettingsPane(): JSX.Element {
  const busyLocal = signal(false);
  const probingOrigin = signal<string | null>(null);
  const probeResult = signal<ServerProbeResult | null>(null);
  const certInfo = signal<CertInfo | null>(null);
  const lanServices = signal<LanService[]>([]);
  const discoveringLan = signal(false);
  const deleteTarget = signal<ServerProfile | null>(null);
  const addServerOpen = signal(false);

  // Per-field signals per NSH #7538
  const serverName = signal("");
  const serverOrigin = signal("");
  const serverToken = signal("");
  const serverSpkiPin = signal("");
  const pairCode = signal("");
  const oidcSlug = signal("default");
  const savingServer = signal(false);
  const redeemingPair = signal(false);

  // Collapsible Trusted Network Proxy & Custom CA (`ZC-23`)
  const proxySectionOpen = signal(false);
  const proxyEnabled = signal(false);
  const httpProxy = signal("");
  const httpsProxy = signal("");
  const noProxy = signal("");
  const customCaPath = signal("");
  const proxyEpoch = signal<number | null>(null);
  const savingProxy = signal(false);

  const loadProxyConfig = async () => {
    try {
      const state = await nativeBridge.networkProxyGet();
      proxyEnabled.set(Boolean(state.config.enabled));
      httpProxy.set(state.config.httpProxy ?? "");
      httpsProxy.set(state.config.httpsProxy ?? "");
      noProxy.set(state.config.noProxy ?? "");
      customCaPath.set(state.config.customCaPath ?? "");
      proxyEpoch.set(state.configEpoch);
      if (state.config.enabled || state.config.customCaPath) {
        proxySectionOpen.set(true);
      }
    } catch {
      // ignore if native bridge unavailable in minimal test harness
    }
  };

  void loadProxyConfig();

  const handlePickCaFile = async () => {
    try {
      const picked = await FileDialog.openFile();
      if (picked) customCaPath.set(picked);
    } catch {
      // ignore cancelled file dialog
    }
  };

  const handleSaveProxy = async () => {
    savingProxy.set(true);
    try {
      const state = await nativeBridge.networkProxySet({
        enabled: proxyEnabled(),
        httpProxy: httpProxy().trim() || null,
        httpsProxy: httpsProxy().trim() || null,
        noProxy: noProxy().trim() || null,
        customCaPath: customCaPath().trim() || null,
      });
      proxyEpoch.set(state.configEpoch);
      pushToast({ title: t("settings.network.savedToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: t("settings.network.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingProxy.set(false);
    }
  };

  const refreshLocalStatus = async () => {
    const status = await nativeBridge.localServerStatus();
    localServerStatus.set(status);
  };

  const handleLocalStart = async () => {
    busyLocal.set(true);
    try {
      const status = await nativeBridge.localServerStart({ readyTimeoutMs: 25000 });
      localServerStatus.set(status);
      if (status.phase === "running") {
        await hydrateServersAndBootstrap();
      }
    } catch (err) {
      pushToast({
        title: t("settings.servers.localStartFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busyLocal.set(false);
    }
  };

  const handleLocalStop = async () => {
    busyLocal.set(true);
    try {
      await nativeBridge.localServerStop();
      await refreshLocalStatus();
    } catch (err) {
      pushToast({
        title: t("settings.servers.localStopFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busyLocal.set(false);
    }
  };

  const handleLocalRestart = async () => {
    busyLocal.set(true);
    try {
      await nativeBridge.localServerStop();
      const status = await nativeBridge.localServerStart({ readyTimeoutMs: 25000 });
      localServerStatus.set(status);
      if (status.phase === "running") {
        await hydrateServersAndBootstrap();
      }
    } catch (err) {
      pushToast({
        title: t("settings.servers.localRestartFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busyLocal.set(false);
    }
  };

  const handleProbe = async (origin: string) => {
    probingOrigin.set(origin);
    try {
      const res = await nativeBridge.serversProbe(origin);
      probeResult.set(res);
      if (!res.reachable) {
        pushToast({
          title: t("settings.servers.unreachable"),
          description: res.error ?? undefined,
          severity: "warning",
        });
      }
    } finally {
      probingOrigin.set(null);
    }
  };

  const handleInspectCert = async (origin: string) => {
    try {
      const info = await nativeBridge.serversInspectCert(origin, 5000);
      certInfo.set(info);
      if (info.spkiSha256) serverSpkiPin.set(info.spkiSha256);
    } catch (err) {
      pushToast({
        title: t("settings.servers.certFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleDiscoverLan = async () => {
    discoveringLan.set(true);
    try {
      const found = await nativeBridge.serversDiscoverLan(2500);
      lanServices.set(found);
    } finally {
      discoveringLan.set(false);
    }
  };

  const handleSaveServer = async () => {
    const name = serverName().trim();
    const origin = serverOrigin().trim();
    if (!name || !origin) return;
    const token = serverToken().trim();
    savingServer.set(true);
    try {
      const saved = await nativeBridge.serversUpsert({
        name,
        origin,
        apiToken: token || undefined,
        pinnedSpkiSha256: serverSpkiPin().trim() || null,
      });
      if (token) {
        await nativeBridge.vaultSetSecret(`server:${saved.id}:token`, token);
      }
      const persisted: ServerProfile = {
        ...saved,
        hasToken: saved.hasToken || Boolean(token),
      };
      animateAgentLayout(160);
      servers.update((list) => [...list.filter((s) => s.id !== persisted.id), persisted]);
      serverName.set("");
      serverOrigin.set("");
      serverToken.set("");
      serverSpkiPin.set("");
      addServerOpen.set(false);
    } catch (err) {
      pushToast({
        title: t("settings.servers.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingServer.set(false);
    }
  };

  const handleRedeemPairCode = async () => {
    const code = pairCode().trim();
    if (!code) return;
    redeemingPair.set(true);
    try {
      const res = await apiClient.redeemPairCode(code);
      if (res.token) {
        authToken.set(res.token);
        await nativeBridge.vaultSetSecret(`server:${activeServerId()}:token`, res.token);
      }
      pairCode.set("");
      await hydrateServersAndBootstrap();
    } catch (err) {
      pushToast({
        title: t("settings.servers.invalidPairCode"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      redeemingPair.set(false);
    }
  };

  const handleLaunchOidc = async (targetOrigin: string, slug: string) => {
    const cleanSlug = slug.trim() || "default";
    const cleanOrigin = targetOrigin.trim().replace(/\/$/, "");
    const matched = servers().find((s) => s.origin.replace(/\/$/, "") === cleanOrigin);
    const targetServerId = matched?.id ?? activeServerId();
    try {
      const started = await nativeBridge.oidcStart(targetServerId, cleanSlug);
      await nativeBridge.openExternal(started.loginUrl);
      pushToast({
        title: t("settings.servers.oidcStarted"),
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: t("settings.servers.oidcFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const phaseBadge = () => {
    const p = localServerStatus().phase;
    if (p === "running") return { label: t("settings.servers.phase.running"), tone: "success" as const };
    if (p === "starting") return { label: t("settings.servers.phase.starting"), tone: "warning" as const };
    if (p === "error") return { label: t("settings.servers.phase.error"), tone: "danger" as const };
    return { label: t("settings.servers.phase.stopped"), tone: "neutral" as const };
  };

  const hasPolicyLock = (srv: ServerProfile): boolean =>
    srv.allowLocalCli === false || srv.allowLocalLlm === false || srv.allowComputeNode === false;

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.servers.title")}</Text>

      {/* Local PG17 Group */}
      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-foreground">{t("settings.servers.localPg")}</Text>
              <ToneBadge label={phaseBadge().label} tone={phaseBadge().tone} />
            </View>
            <If when={Boolean(localServerStatus().url)}>
              <Text class="text-xs font-mono text-ink-tertiary">{localServerStatus().url}</Text>
            </If>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <If
              when={localServerStatus().phase === "running"}
              else={
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={t("settings.servers.start")}
                  busy={busyLocal()}
                  class="min-w-[56px]"
                  testID="settings-local-start-btn"
                  onPress={() => void handleLocalStart()}
                />
              }
            >
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("settings.servers.restart")}
                busy={busyLocal()}
                class="min-w-[56px]"
                onPress={() => void handleLocalRestart()}
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("settings.servers.stop")}
                busy={busyLocal()}
                class="min-w-[56px]"
                testID="settings-local-stop-btn"
                onPress={() => void handleLocalStop()}
              />
            </If>
          </View>
        </View>

        <If when={Boolean(localServerStatus().dataDir)}>
          <View class="min-h-[44px] px-4 py-2.5 flex-row items-center justify-between gap-4">
            <Text class="text-xs text-ink-secondary">{t("settings.servers.dataDir")}</Text>
            <Text class="text-xs font-mono text-ink-tertiary truncate max-w-[440px]">
              {localServerStatus().dataDir}
            </Text>
          </View>
        </If>

        <If when={Boolean(localServerStatus().error)}>
          <View class="px-4 py-2.5 border-t border-border">
            <Text class="text-xs text-destructive">{localServerStatus().error}</Text>
          </View>
        </If>
      </View>

      {/* Server Profiles Group */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between px-1">
          <Text class="text-xs text-ink-tertiary">{t("settings.servers.list")}</Text>
          <View class="flex-row items-center gap-1.5">
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.servers.scanLan")}
              busy={discoveringLan()}
              testID="settings-lan-discover-btn"
              onPress={() => void handleDiscoverLan()}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={addServerOpen() ? t("settings.servers.collapse") : t("settings.servers.addServer")}
              onPress={() => {
                animateAgentLayout(180);
                addServerOpen.update((v) => !v);
              }}
            />
          </View>
        </View>

        <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
          <Each of={servers()} key={(s) => s.id}>
            {(srv, idx) => {
              const isCurrent = () => activeServerId() === srv().id;
              return (
                <View
                  class={`min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() < servers().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2 flex-wrap">
                      <Text class="text-sm font-medium text-foreground">{srv().name}</Text>
                      <If when={isCurrent()}>
                        <ToneBadge label={t("settings.servers.current")} tone="accent" />
                      </If>
                      <If when={Boolean(srv().pinnedSpkiSha256)}>
                        <ToneBadge label="SPKI" tone="success" />
                      </If>
                      <If when={hasPolicyLock(srv())}>
                        <ToneBadge label={t("settings.scope.edgePolicyLocked")} tone="warning" />
                      </If>
                    </View>
                    <Text class="text-xs font-mono text-ink-tertiary truncate">
                      {srv().origin}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1 shrink-0">
                    <If when={!isCurrent()}>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        label={t("settings.servers.switch")}
                        onPress={() => void switchServer(srv().id)}
                      />
                    </If>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("settings.servers.probe")}
                      busy={probingOrigin() === srv().origin}
                      onPress={() => void handleProbe(srv().origin)}
                    />
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("settings.servers.cert")}
                      onPress={() => void handleInspectCert(srv().origin)}
                    />
                    <If when={!srv().isLocal}>
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("common.remove")}
                        onPress={() => deleteTarget.set(srv())}
                      />
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>

          <If when={lanServices().length > 0}>
            <Each of={lanServices()} key={(svc) => svc.url || svc.origin || svc.fullname}>
              {(svc) => {
                const displayName = () => svc().fullname || svc().hostname || svc().name || svc().url;
                const displayUrl = () => svc().url || svc().origin || "";
                return (
                  <View class="px-4 py-2.5 border-t border-border flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-mono text-foreground truncate flex-1">
                      {`${displayName()} · ${displayUrl()}`}
                    </Text>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("settings.servers.fill")}
                      onPress={() => {
                        serverName.set(svc().hostname || svc().fullname || svc().name || "");
                        serverOrigin.set(displayUrl());
                        addServerOpen.set(true);
                      }}
                    />
                  </View>
                );
              }}
            </Each>
          </If>
        </View>
      </View>

      <If when={certInfo()}>
        {(cert) => (
          <View style={G2} class="rounded-[14px] bg-code-bg p-3 gap-1">
            <Text class="text-xs font-medium text-foreground">SPKI SHA-256</Text>
            <Text class="text-xs font-mono text-foreground">{cert().spkiSha256 || "—"}</Text>
            <Text class="text-xs text-ink-tertiary">
              {`${cert().subject || "—"} · ${cert().issuer || "—"}`}
            </Text>
            <If when={Boolean(cert().validFrom || cert().validTo || cert().notBefore || cert().notAfter)}>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {t("settings.servers.certValidity", {
                  from: cert().validFrom || cert().notBefore || "—",
                  to: cert().validTo || cert().notAfter || "—",
                })}
              </Text>
            </If>
          </View>
        )}
      </If>

      <If when={Boolean(probeResult()?.oidcProviders && probeResult()!.oidcProviders!.length > 0)}>
        <View class="flex-row items-center gap-2">
          <Each of={probeResult()?.oidcProviders ?? []} key={(p) => p.slug}>
            {(prov) => (
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("settings.servers.oidcLogin", { name: prov().name })}
                onPress={() =>
                  void handleLaunchOidc(
                    (probeResult()?.origin ?? serverOrigin()) || "http://127.0.0.1:8787",
                    prov().slug,
                  )
                }
              />
            )}
          </Each>
        </View>
      </If>

      {/* Collapsible Add Server & Auth Panel */}
      <If when={addServerOpen()}>
        <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.servers.nameLabel")}
              value={serverName()}
              placeholder={t("settings.servers.namePlaceholder")}
              class="flex-1"
              onChange={(v) => serverName.set(v)}
            />
            <ToneInput
              label={t("settings.servers.urlLabel")}
              value={serverOrigin()}
              placeholder="https://fdbase.example.com"
              class="flex-1"
              onChange={(v) => serverOrigin.set(v)}
            />
          </View>
          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.servers.spkiLabel")}
              value={serverSpkiPin()}
              placeholder="sha256/..."
              class="flex-1"
              onChange={(v) => serverSpkiPin.set(v)}
            />
            <ToneInput
              label={t("settings.servers.tokenLabel")}
              value={serverToken()}
              masked={true}
              revealToggle={true}
              placeholder="fdb_..."
              class="flex-1"
              onChange={(v) => serverToken.set(v)}
            />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton
              variant="primary"
              size="sm"
              label={t("common.save")}
              busy={savingServer()}
              onPress={() => void handleSaveServer()}
            />
          </View>

          <View class="border-t border-border pt-3 gap-2">
            <View class="flex-row items-end gap-2">
              <ToneInput
                label={t("settings.servers.pairCodeLabel")}
                value={pairCode()}
                placeholder={t("settings.servers.pairCodePlaceholder")}
                class="flex-1"
                onChange={(v) => pairCode.set(v)}
                onSubmit={() => void handleRedeemPairCode()}
              />
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("settings.servers.redeem")}
                busy={redeemingPair()}
                onPress={() => void handleRedeemPairCode()}
              />
            </View>
            <View class="flex-row items-end gap-2">
              <ToneInput
                label={t("settings.servers.oidcProvider")}
                value={oidcSlug()}
                placeholder="default"
                class="flex-1"
                onChange={(v) => oidcSlug.set(v)}
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("settings.servers.browserLogin")}
                onPress={() =>
                  void handleLaunchOidc(
                    serverOrigin().trim() || servers()[0]?.origin || "http://127.0.0.1:8787",
                    oidcSlug(),
                  )
                }
              />
            </View>
          </View>
        </View>
      </If>

      <BackupAndSyncSection />

      {/* Collapsible Trusted Network Proxy & Custom CA (`ZC-23`) */}
      <View
        style={G2}
        testID="servers-network-proxy-card"
        class={`rounded-[16px] bg-surface overflow-hidden ${settingsHighlightAnchor() === "network-proxy" ? "outline-2 outline-ring" : ""}`}
      >
        <Button
          testID="servers-network-proxy-toggle"
          accessibilityLabel={t("settings.network.title")}
          onPress={() => {
            animateAgentLayout(160);
            proxySectionOpen.update((v) => !v);
          }}
          class="min-h-[50px] px-4 py-3 flex-row items-center justify-between gap-3 hover:bg-tint-field"
        >
          <View class="flex-row items-center gap-2 min-w-0">
            <ToneIcon
              name={proxySectionOpen() || settingsHighlightAnchor() === "network-proxy" ? "chevron-down" : "chevron-right"}
              size={14}
              class="tint-ink-tertiary"
            />
            <Text class="text-sm font-medium text-foreground">{t("settings.network.title")}</Text>
            <If when={proxyEnabled()}>
              <ToneBadge label={t("settings.runtime.proxyActive")} tone="success" />
            </If>
          </View>
          <If when={proxyEpoch() !== null}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {t("settings.runtime.configEpoch", { epoch: String(proxyEpoch()) })}
            </Text>
          </If>
        </Button>

        <If when={proxySectionOpen() || settingsHighlightAnchor() === "network-proxy"}>
          <View class="px-4 pb-4 pt-2 border-t border-border gap-3">
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-foreground">{t("settings.network.enableProxy")}</Text>
              <ToneSwitch
                size="sm"
                checked={proxyEnabled()}
                accessibilityLabel={t("settings.network.enableProxy")}
                testID="servers-proxy-enable-switch"
                onChange={(checked) => proxyEnabled.set(checked)}
              />
            </View>
            <View class="flex-row gap-2.5">
              <ToneInput
                label={t("settings.network.httpProxyLabel")}
                value={httpProxy()}
                placeholder="http://127.0.0.1:7890"
                class="flex-1"
                testID="servers-http-proxy-input"
                onChange={(v) => httpProxy.set(v)}
              />
              <ToneInput
                label={t("settings.network.httpsProxyLabel")}
                value={httpsProxy()}
                placeholder="http://127.0.0.1:7890"
                class="flex-1"
                testID="servers-https-proxy-input"
                onChange={(v) => httpsProxy.set(v)}
              />
            </View>
            <ToneInput
              label={t("settings.network.noProxyLabel")}
              value={noProxy()}
              placeholder={t("settings.network.noProxyPlaceholder")}
              testID="servers-no-proxy-input"
              onChange={(v) => noProxy.set(v)}
            />
            <View class="flex-row items-end gap-2">
              <ToneInput
                label={t("settings.network.customCaLabel")}
                value={customCaPath()}
                placeholder={t("settings.network.customCaPlaceholder")}
                class="flex-1"
                testID="servers-custom-ca-input"
                onChange={(v) => customCaPath.set(v)}
              />
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("settings.network.chooseCaFile")}
                onPress={() => void handlePickCaFile()}
              />
            </View>
            <View class="flex-row items-center justify-between gap-2 pt-1">
              <Text class="text-xs text-ink-tertiary flex-1">
                {t("settings.network.reconnectNotice")}
              </Text>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.network.save")}
                busy={savingProxy()}
                testID="servers-proxy-save-btn"
                onPress={() => void handleSaveProxy()}
              />
            </View>
          </View>
        </If>
      </View>

      <ToneDialog
        open={Boolean(deleteTarget())}
        role="alertdialog"
        title={t("settings.servers.removeTitle")}
        description={t("settings.servers.removeDesc", { name: deleteTarget()?.name ?? "" })}
        onClose={() => deleteTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => deleteTarget.set(null)} />
            <ToneButton
              variant="danger"
              label={t("settings.servers.confirmRemove")}
              onPress={async () => {
                const target = deleteTarget();
                deleteTarget.set(null);
                if (!target) return;
                await nativeBridge.serversDelete(target.id);
                animateAgentLayout(160);
                servers.update((list) => list.filter((s) => s.id !== target.id));
              }}
            />
          </>
        }
      />
    </View>
  );
}
