/**
 * ServerOnboardingView — Handles non-ready boot states cleanly (ZC-27):
 * - `booting`: 3-stage local startup progress (PG17 -> Local Runtime -> Ready)
 * - `local_failed`: real error surface + Retry Local Server + switch to remote
 * - `onboarding`: remote server sign-in (OIDC PKCE, Pair Code, API Token, Email/Password)
 *   with reactive `bootError` sync (fixes stale `errorMsg` on async OIDC / Edge errors),
 *   strict server-list update BEFORE `activeServerId` switch, and non-empty credential guard.
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Progress } from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeServer,
  activeServerId,
  authToken,
  bootError,
  bootState,
  hydrateBootstrapData,
  hydrateServersAndBootstrap,
  localServerStatus,
  pendingPairLink,
  servers,
  switchServer,
} from "../lib/store";
import type { ServerProbeResult } from "../lib/types";
import { G2, ToneButton, ToneIcon, ToneInput } from "../ui";
import { shellText } from "./shellHelpers";

type BootStageStatus = "pending" | "active" | "done";

interface BootStageSpec {
  id: "pg17" | "runtime" | "ready";
  labelZh: string;
  labelEn: string;
  status: BootStageStatus;
}

function resolveBootStages(): { stages: BootStageSpec[]; progressPct: number } {
  const status = localServerStatus();
  const hasToken = Boolean(authToken());
  const isReady = bootState() === "ready";

  const hasPgReady =
    status.phase === "running" ||
    Boolean(status.url) ||
    Boolean(status.baseUrl) ||
    Boolean(status.ready);
  const hasRuntimeReady = status.phase === "running" && (hasToken || Boolean(status.ready));

  const pgStatus: BootStageStatus = hasPgReady ? "done" : "active";
  const runtimeStatus: BootStageStatus = hasRuntimeReady
    ? "done"
    : hasPgReady
      ? "active"
      : "pending";
  const readyStatus: BootStageStatus = isReady
    ? "done"
    : hasRuntimeReady
      ? "active"
      : "pending";

  const progressPct = isReady ? 100 : hasRuntimeReady ? 82 : hasPgReady ? 52 : 22;

  return {
    progressPct,
    stages: [
      { id: "pg17", labelZh: "PG17 数据库", labelEn: "PG17 Database", status: pgStatus },
      { id: "runtime", labelZh: "本地内核", labelEn: "Local Runtime", status: runtimeStatus },
      { id: "ready", labelZh: "就绪", labelEn: "Ready", status: readyStatus },
    ],
  };
}

export function ServerOnboardingView(): JSX.Element {
  const initialSrv = activeServer();
  const origin = signal(initialSrv && !initialSrv.isLocal ? initialSrv.origin : "");
  const pairCode = signal("");
  const apiToken = signal("");
  const email = signal("");
  const password = signal("");
  const busy = signal(false);
  const probing = signal(false);
  const oidcBusySlug = signal<string | null>(null);
  const oidcPending = signal(false);
  const probed = signal<ServerProbeResult | null>(null);
  const localError = signal<string | null>(null);
  // Fix ZC-27: reactive derived error surfaces both local validation errors and async `bootError` updates
  const errorMsg = computed<string | null>(() => localError() ?? bootError());
  const isOidcPending = computed<boolean>(() => oidcPending() && !bootError());
  const bootProgress = computed(() => resolveBootStages());

  // Apply incoming `fdb://pair` deep-link parameters automatically
  effect(() => {
    const pair = pendingPairLink();
    if (!pair) return;
    if (pair.origin) origin.set(pair.origin);
    if (pair.code) pairCode.set(pair.code);
  });

  const normalizeOrigin = (): string | null => {
    const targetOrigin = origin().trim().replace(/\/$/, "");
    if (!targetOrigin.startsWith("http://") && !targetOrigin.startsWith("https://")) {
      localError.set(t("onboarding.invalidUrl"));
      return null;
    }
    return targetOrigin;
  };

  const upsertAndSelectRemoteServer = async (targetOrigin: string) => {
    const current = activeServer();
    const pair = pendingPairLink();
    const saved = await nativeBridge.serversUpsert({
      id: current && !current.isLocal ? current.id : undefined,
      name:
        current && !current.isLocal && current.name
          ? current.name
          : targetOrigin.replace(/^https?:\/\//, ""),
      origin: targetOrigin,
      pinnedSpkiSha256: pair?.origin === targetOrigin ? (pair.fingerprint ?? null) : undefined,
    });
    // CRITICAL: update `servers` signal BEFORE setting `activeServerId` so apiClient.getOrigin()
    // resolves the target remote server immediately instead of falling back to 127.0.0.1!
    servers.update((list) => [...list.filter((s) => s.id !== saved.id), saved]);
    activeServerId.set(saved.id);
    return saved;
  };

  const handleProbe = async () => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;
    probing.set(true);
    bootError.set(null);
    localError.set(null);
    try {
      const res = await nativeBridge.serversProbe(targetOrigin);
      probed.set(res);
      if (!res.reachable) {
        localError.set(res.error ?? t("onboarding.connectFailed"));
      }
    } catch (err) {
      localError.set(err instanceof Error ? err.message : String(err));
    } finally {
      probing.set(false);
    }
  };

  const handleOidcLogin = async (providerSlug: string) => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;
    oidcBusySlug.set(providerSlug);
    bootError.set(null);
    localError.set(null);
    try {
      const saved = await upsertAndSelectRemoteServer(targetOrigin);
      const started = await nativeBridge.oidcStart(saved.id, providerSlug);
      oidcPending.set(true);
      await nativeBridge.openExternal(started.loginUrl);
    } catch (err) {
      oidcPending.set(false);
      localError.set(err instanceof Error ? err.message : t("onboarding.oidcFailed"));
    } finally {
      oidcBusySlug.set(null);
    }
  };

  const connectRemote = async () => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;

    const cleanPair = pairCode().trim();
    const cleanToken = apiToken().trim();
    const cleanEmail = email().trim();
    const rawPassword = password();

    busy.set(true);
    bootError.set(null);
    localError.set(null);
    try {
      const probe = await nativeBridge.serversProbe(targetOrigin);
      probed.set(probe);
      if (!probe.reachable) {
        localError.set(probe.error ?? t("onboarding.connectFailed"));
        return;
      }

      if (!cleanPair && !cleanToken && !(cleanEmail && rawPassword)) {
        localError.set(t("onboarding.credentialsRequired"));
        return;
      }

      const saved = await upsertAndSelectRemoteServer(targetOrigin);

      let token = "";
      if (cleanPair) {
        const res = await apiClient.redeemPairCode(cleanPair);
        token = res.token;
      } else if (cleanToken) {
        authToken.set(cleanToken);
        try {
          await apiClient.getMe();
          token = cleanToken;
        } catch (err) {
          authToken.set(null);
          throw err;
        }
      } else if (cleanEmail && rawPassword) {
        const res = await apiClient.loginWithPassword(cleanEmail, rawPassword);
        token = res.token;
      }

      if (!token) {
        localError.set(t("onboarding.credentialsRequired"));
        return;
      }

      await nativeBridge.vaultSetSecret(`server:${saved.id}:token`, token);
      servers.update((list) =>
        list.map((s) => (s.id === saved.id ? { ...s, hasToken: true } : s)),
      );
      authToken.set(token);
      pendingPairLink.set(null);
      await hydrateBootstrapData();
    } catch (err) {
      localError.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID="server-onboarding-view" class="flex-1 bg-background items-center justify-center p-8">
      <If when={bootState() === "booting"}>
        <View
          testID="boot-loading-state"
          style={G2}
          class="w-[380px] max-w-full rounded-[16px] bg-surface p-5 gap-4"
        >
          <View class="gap-1">
            <Text class="text-base font-semibold text-foreground">
              {t("onboarding.booting")}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {shellText(
                "正在按序初始化本地数据库与工作区内核",
                "Initializing embedded database and local runtime",
              )}
            </Text>
          </View>

          <Progress
            value={bootProgress().progressPct}
            accessibilityLabel={t("onboarding.booting")}
            trackClass="h-1.5 w-full rounded-full bg-tint-field overflow-hidden"
            indicatorClass="h-full rounded-full bg-foreground"
          />

          <View class="gap-2">
            <Each of={bootProgress().stages} key={(s) => s.id}>
              {(stage) => (
                <View
                  testID={`boot-stage-${stage().id}`}
                  class="flex-row items-center justify-between gap-2"
                >
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <If
                      when={stage().status === "done"}
                      else={
                        <View
                          class={`h-2 w-2 rounded-full shrink-0 ${
                            stage().status === "active"
                              ? "bg-foreground"
                              : "bg-tint-strong"
                          }`}
                        />
                      }
                    >
                      <ToneIcon name="check" size={14} class="tint-added shrink-0" />
                    </If>
                    <Text
                      class={`text-xs truncate ${
                        stage().status === "pending"
                          ? "text-ink-tertiary"
                          : "font-medium text-foreground"
                      }`}
                    >
                      {shellText(stage().labelZh, stage().labelEn)}
                    </Text>
                  </View>
                  <Text class="text-xs text-ink-tertiary shrink-0">
                    {stage().status === "done"
                      ? shellText("已完成", "Done")
                      : stage().status === "active"
                        ? shellText("进行中", "Running")
                        : shellText("等待", "Pending")}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={bootState() === "local_failed"}>
        <View testID="boot-local-failed-state" class="w-[400px] max-w-full gap-4">
          <Text class="text-xl font-semibold text-foreground">{t("onboarding.localFailedTitle")}</Text>
          <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
            <If when={Boolean(bootError())}>
              <Text class="text-xs text-destructive">{bootError()}</Text>
            </If>
            <View class="flex-row items-center justify-between gap-2 pt-1">
              <ToneButton
                variant="ghost"
                label={t("onboarding.title")}
                testID="local-failed-connect-remote-btn"
                onPress={() => bootState.set("onboarding")}
              />
              <ToneButton
                variant="primary"
                label={t("onboarding.retryLocal")}
                testID="local-failed-retry-btn"
                onPress={() => void hydrateServersAndBootstrap("local")}
              />
            </View>
          </View>
        </View>
      </If>

      <If when={bootState() === "onboarding"}>
        <View class="w-[400px] max-w-full gap-4">
          <Text class="text-xl font-semibold text-foreground">{t("onboarding.title")}</Text>

          <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
            <View class="flex-row items-end gap-2">
              <ToneInput
                label={t("onboarding.serverUrl")}
                value={origin()}
                placeholder="https://fdbase.example.com"
                testID="onboarding-origin-input"
                class="flex-1"
                onChange={(v) => origin.set(v)}
              />
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("onboarding.probeServer")}
                busy={probing()}
                testID="onboarding-probe-btn"
                onPress={() => void handleProbe()}
              />
            </View>

            <If when={Boolean(probed()?.oidcProviders && probed()!.oidcProviders!.length > 0)}>
              <View class="gap-1.5" testID="onboarding-oidc-providers">
                <Each of={probed()?.oidcProviders ?? []} key={(p) => p.slug}>
                  {(prov) => (
                    <ToneButton
                      variant="secondary"
                      label={t("settings.servers.oidcLogin", { name: prov().name })}
                      busy={oidcBusySlug() === prov().slug}
                      testID={`onboarding-oidc-${prov().slug}`}
                      onPress={() => void handleOidcLogin(prov().slug)}
                    />
                  )}
                </Each>
                <If when={isOidcPending()}>
                  <Text class="text-xs text-ink-secondary">{t("onboarding.oidcPending")}</Text>
                </If>
              </View>
            </If>

            <ToneInput
              label={t("onboarding.pairCode")}
              value={pairCode()}
              placeholder={t("onboarding.pairCodePlaceholder")}
              testID="onboarding-pair-code-input"
              onChange={(v) => pairCode.set(v)}
            />
            <ToneInput
              label={t("onboarding.apiToken")}
              value={apiToken()}
              masked={true}
              placeholder={t("onboarding.apiTokenPlaceholder")}
              testID="onboarding-api-token-input"
              onChange={(v) => apiToken.set(v)}
            />
            <View class="flex-row gap-2">
              <ToneInput
                label={t("onboarding.email")}
                value={email()}
                placeholder="name@company.com"
                testID="onboarding-email-input"
                class="flex-1"
                onChange={(v) => email.set(v)}
              />
              <ToneInput
                label={t("onboarding.password")}
                value={password()}
                masked={true}
                placeholder={t("onboarding.password")}
                testID="onboarding-password-input"
                class="flex-1"
                onChange={(v) => password.set(v)}
              />
            </View>
            <If when={Boolean(errorMsg())}>
              <Text testID="onboarding-error" class="text-xs text-destructive">
                {errorMsg()}
              </Text>
            </If>
            <View class="flex-row items-center justify-between pt-1">
              <ToneButton
                variant="ghost"
                label={t("onboarding.backLocal")}
                testID="onboarding-back-local-btn"
                onPress={() => void switchServer("local")}
              />
              <ToneButton
                variant="primary"
                label={t("onboarding.connect")}
                busy={busy()}
                testID="onboarding-connect-btn"
                onPress={() => void connectRemote()}
              />
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
