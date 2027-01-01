/**
 * ServerOnboardingView — Handles non-ready boot states cleanly:
 * - `booting`: local server startup indicator with live `localServerStatus().phase` (ZC-27)
 * - `local_failed`: real error surface + Retry Local Server + switch to remote
 * - `onboarding`: remote server sign-in (OIDC PKCE, Pair Code, API Token, Email/Password)
 *   with strict server-list update BEFORE `activeServerId` switch, non-empty credential guard,
 *   and reactive `bootError` sync (ZC-27).
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../lib/api";
import { type MessageKey, t } from "../lib/i18n";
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
import type { LocalServerStatus, ServerProbeResult } from "../lib/types";
import { G2, ToneButton, ToneInput } from "../ui";

const PHASE_LABEL_KEYS: Record<LocalServerStatus["phase"], MessageKey> = {
  stopped: "onboarding.phase.stopped",
  starting: "onboarding.phase.starting",
  running: "onboarding.phase.running",
  error: "onboarding.phase.error",
};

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
  const errorMsg = signal<string | null>(null);
  // ZC-27: Reactively derive displayed error from local form validation or async `bootError` without writing signals inside an effect.
  const displayedError = computed<string | null>(() => errorMsg() ?? bootError());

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
      errorMsg.set(t("onboarding.invalidUrl"));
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
    errorMsg.set(null);
    bootError.set(null);
    try {
      const res = await nativeBridge.serversProbe(targetOrigin);
      probed.set(res);
      if (!res.reachable) {
        errorMsg.set(res.error ?? t("onboarding.connectFailed"));
      }
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      probing.set(false);
    }
  };

  const handleOidcLogin = async (providerSlug: string) => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;
    oidcBusySlug.set(providerSlug);
    errorMsg.set(null);
    bootError.set(null);
    try {
      const saved = await upsertAndSelectRemoteServer(targetOrigin);
      const started = await nativeBridge.oidcStart(saved.id, providerSlug);
      oidcPending.set(true);
      await nativeBridge.openExternal(started.loginUrl);
    } catch (err) {
      oidcPending.set(false);
      errorMsg.set(err instanceof Error ? err.message : t("onboarding.oidcFailed"));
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
    errorMsg.set(null);
    bootError.set(null);
    try {
      const probe = await nativeBridge.serversProbe(targetOrigin);
      probed.set(probe);
      if (!probe.reachable) {
        errorMsg.set(probe.error ?? t("onboarding.connectFailed"));
        return;
      }

      if (!cleanPair && !cleanToken && !(cleanEmail && rawPassword)) {
        errorMsg.set(t("onboarding.credentialsRequired"));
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
        errorMsg.set(t("onboarding.credentialsRequired"));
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
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const phaseLabel = () => t(PHASE_LABEL_KEYS[localServerStatus().phase] ?? "onboarding.phase.starting");

  return (
    <View testID="server-onboarding-view" class="flex-1 bg-background items-center justify-center p-8">
      <If when={bootState() === "booting"}>
        <View testID="boot-loading-state" class="w-[380px] max-w-full gap-2 items-center">
          <Text class="text-base font-medium text-foreground">{t("onboarding.booting")}</Text>
          <Text testID="boot-phase-label" class="text-xs text-ink-secondary">
            {phaseLabel()}
          </Text>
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
                <If when={oidcPending()}>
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
            <If when={Boolean(displayedError())}>
              <Text testID="onboarding-error" class="text-xs text-destructive">
                {displayedError()}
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
