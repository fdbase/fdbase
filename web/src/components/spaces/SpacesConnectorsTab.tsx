import { Activity, History, PlugZap, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import {
  type AvailableKBConnector,
  KB_CONNECTOR_PRESETS,
  type KBConnectorACLMirrorMode,
  type KBConnectorBinding,
  type KBConnectorProbeResult,
  type KBConnectorSyncMode,
  type KBConnectorSyncRun,
  apiKbConnectors,
  buildCreateConnectorPayload,
  findConnectorPreset,
  resolveConnectorStatusTone,
} from "@/lib/api-kb-connectors";
import { formatHumanError } from "@/lib/human-error";
import { isAbortError } from "@/lib/http";
import { pickLocalized, useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { isImeComposing } from "@/lib/tone-runtime";

export interface SpacesConnectorsTabProps {
  spaceSlug: string;
  onCountChange?: (count: number) => void;
}

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function statusLabel(status: string, t: TranslateFn): string {
  switch (status) {
    case "ready":
      return t("spaces.connectors.status.ready");
    case "syncing":
      return t("spaces.connectors.status.syncing");
    case "reauth_required":
      return t("spaces.connectors.status.reauth");
    case "paused":
      return t("spaces.connectors.status.paused");
    case "error":
      return t("spaces.connectors.status.error");
    default:
      return t("spaces.connectors.status.pending");
  }
}

function syncModeLabel(mode: KBConnectorSyncMode, t: TranslateFn): string {
  if (mode === "federated_live") {
    return t("spaces.connectors.syncMode.federated");
  }
  return t("spaces.connectors.syncMode.mirror");
}

function aclModeLabel(mode: KBConnectorACLMirrorMode, t: TranslateFn): string {
  if (mode === "space_only") {
    return t("spaces.connectors.aclMode.spaceOnly");
  }
  if (mode === "strict_external") {
    return t("spaces.connectors.aclMode.strictExternal");
  }
  return t("spaces.connectors.aclMode.intersection");
}

export function SpacesConnectorsTab({ spaceSlug, onCountChange }: SpacesConnectorsTabProps) {
  const { toneLocale, t } = useI18n();

  const [bindings, setBindings] = useState<KBConnectorBinding[]>([]);
  const [available, setAvailable] = useState<AvailableKBConnector[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, KBConnectorProbeResult>>({});
  const [pendingDelete, setPendingDelete] = useState<KBConnectorBinding | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Sync runs history sheet
  const [runsBinding, setRunsBinding] = useState<KBConnectorBinding | null>(null);
  const [syncRuns, setSyncRuns] = useState<KBConnectorSyncRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);

  // Create binding dialog (L0 primary <= 4 fields + L2 advanced collapsible)
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [pluginSlug, setPluginSlug] = useState(KB_CONNECTOR_PRESETS[0].pluginSlug);
  const [bindingName, setBindingName] = useState("");
  const [rootRef, setRootRef] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [appIdOrEmail, setAppIdOrEmail] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [syncMode, setSyncMode] = useState<KBConnectorSyncMode>("mirror_index");
  const [aclMode, setAclMode] = useState<KBConnectorACLMirrorMode>("intersection");
  const [scheduleCron, setScheduleCron] = useState("");
  const [egressRaw, setEgressRaw] = useState(
    KB_CONNECTOR_PRESETS[0].defaultEgressDomains.join(", "),
  );

  const activePreset = useMemo(() => findConnectorPreset(pluginSlug), [pluginSlug]);

  const loadConnectors = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await apiKbConnectors.list(spaceSlug, { signal });
        setBindings(res.items);
        setAvailable(res.available);
        onCountChange?.(res.items.length);
      } catch (err) {
        if (isAbortError(err)) return;
        setError(formatHumanError(err, t).message);
      } finally {
        setLoading(false);
      }
    },
    [onCountChange, spaceSlug, t],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    void apiKbConnectors
      .list(spaceSlug, { signal: ctrl.signal })
      .then((res) => {
        if (!active) return;
        setBindings(res.items);
        setAvailable(res.available);
        setError(null);
        onCountChange?.(res.items.length);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [onCountChange, spaceSlug, t]);

  const connectorOptions = useMemo<ToneSelectOption[]>(() => {
    const seen = new Set<string>();
    const opts: ToneSelectOption[] = [];
    for (const preset of KB_CONNECTOR_PRESETS) {
      seen.add(preset.pluginSlug);
      const isOnline = available.some((a) => a.plugin_slug === preset.pluginSlug && a.connected);
      const baseLabel = pickLocalized(toneLocale, preset.labelZh, preset.labelEn);
      opts.push({
        value: preset.pluginSlug,
        label: isOnline ? `${baseLabel} (${t("spaces.connectors.online")})` : baseLabel,
      });
    }
    for (const item of available) {
      if (seen.has(item.plugin_slug)) continue;
      const localizedName =
        pickLocalized(toneLocale, item.name?.["zh-CN"], item.name?.en) || item.plugin_slug;
      opts.push({
        value: item.plugin_slug,
        label: localizedName,
      });
    }
    return opts;
  }, [available, t, toneLocale]);

  const syncModeOptions = useMemo<ToneSelectOption[]>(
    () => [
      { value: "mirror_index", label: t("spaces.connectors.mirrorIndexRecommended") },
      { value: "federated_live", label: t("spaces.connectors.federatedLive") },
    ],
    [t],
  );

  const aclModeOptions = useMemo<ToneSelectOption[]>(
    () => [
      {
        value: "intersection",
        label: t("spaces.connectors.spaceExternalAcl"),
      },
      { value: "strict_external", label: t("spaces.connectors.strictExternalAcl") },
      { value: "space_only", label: t("spaces.connectors.spaceGrantsOnly") },
    ],
    [t],
  );

  const handleSelectPlugin = (nextSlug: string) => {
    setPluginSlug(nextSlug);
    const preset = findConnectorPreset(nextSlug);
    if (preset) {
      setEgressRaw(preset.defaultEgressDomains.join(", "));
    } else {
      const live = available.find((a) => a.plugin_slug === nextSlug);
      setEgressRaw((live?.egress_domains ?? []).join(", "));
    }
  };

  const handleCreate = async () => {
    const extraConfig: Record<string, unknown> = {};
    if (pluginSlug === "ext-conn-feishu-docs" && appIdOrEmail.trim()) {
      extraConfig.app_id = appIdOrEmail.trim();
    } else if (pluginSlug === "ext-conn-confluence") {
      if (appIdOrEmail.trim()) extraConfig.auth_email = appIdOrEmail.trim();
      if (baseUrlInput.trim()) extraConfig.base_url = baseUrlInput.trim();
    }

    const payload = buildCreateConnectorPayload({
      pluginSlug,
      name: bindingName,
      rootRef,
      syncMode,
      aclMirrorMode: aclMode,
      scheduleCron,
      egressRaw,
      secretKey: activePreset?.secretKey ?? "api_token",
      secretValue,
      extraConfig,
    });
    if (!payload) {
      setCreateError(t("spaces.connectors.pleaseEnterAConnectorName"));
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      await apiKbConnectors.create(spaceSlug, payload);
      setCreateOpen(false);
      setBindingName("");
      setRootRef("");
      setSecretValue("");
      setAppIdOrEmail("");
      setBaseUrlInput("");
      toneToast.success(t("spaces.connectors.externalKbConnectorBound"));
      await loadConnectors();
    } catch (err) {
      setCreateError(formatHumanError(err, t).message);
    } finally {
      setCreating(false);
    }
  };

  const handleSync = async (item: KBConnectorBinding) => {
    setSyncingId(item.id);
    setError(null);
    try {
      const run = await apiKbConnectors.sync(spaceSlug, item.id, "manual");
      toneToast.success(
        t("spaces.connectors.syncFinishedUpsertedDeleted", {
          upserted: run.stats.upserted,
          deleted: run.stats.deleted,
        }),
      );
      await loadConnectors();
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setSyncingId(null);
    }
  };

  const handleProbe = async (item: KBConnectorBinding) => {
    setProbingId(item.id);
    setError(null);
    try {
      const res = await apiKbConnectors.probe(spaceSlug, item.id);
      setProbeResults((prev) => ({ ...prev, [item.id]: res }));
      if (res.reauth_required) {
        toneToast.warning(t("spaces.connectors.credentialsExpiredReAuthorizationRequi"));
      } else if (res.ok) {
        toneToast.success(t("spaces.connectors.connectorHealthProbePassed"));
      }
      await loadConnectors();
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setProbingId(null);
    }
  };

  const handleOpenRuns = async (item: KBConnectorBinding) => {
    setRunsBinding(item);
    setLoadingRuns(true);
    try {
      const runs = await apiKbConnectors.listRuns(spaceSlug, item.id, 20);
      setSyncRuns(runs);
    } catch (err) {
      setError(formatHumanError(err, t).message);
      setSyncRuns([]);
    } finally {
      setLoadingRuns(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await apiKbConnectors.remove(spaceSlug, pendingDelete.id);
      setPendingDelete(null);
      toneToast.success(t("spaces.connectors.connectorBindingRemoved"));
      await loadConnectors();
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setDeleting(false);
    }
  };

  const timelineItems = useMemo<ToneTimelineItem[]>(
    () =>
      syncRuns.map((run) => ({
        id: run.id,
        title:
          run.status === "succeeded"
            ? t("spaces.connectors.succeededUpsertedDeleted", {
                upserted: run.stats.upserted,
                deleted: run.stats.deleted,
              })
            : t("spaces.connectors.status", { status: run.status }),
        detail: run.error || undefined,
        time: new Date(run.started_at).toLocaleString(),
        tone:
          run.status === "succeeded" ? "success" : run.status === "failed" ? "destructive" : "info",
      })),
    [syncRuns, t],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("spaces.connectors.connectFeishuDocsNotionAnd")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ToneButton
            variant="ghost"
            size="xs"
            onClick={() => void loadConnectors()}
            disabled={loading}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("spaces.connectors.refresh")}
          </ToneButton>
          <ToneButton variant="primary" size="xs" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("spaces.connectors.connectKb")}
          </ToneButton>
        </div>
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={t("spaces.connectors.connectorActionFailed")}
          dismissible
          onDismiss={() => setError(null)}
        >
          {error}
        </ToneAlert>
      )}

      {loading ? (
        <div className="py-4">
          <ToneSkeleton variant="text" lines={4} />
        </div>
      ) : bindings.length === 0 ? (
        <ToneEmptyState
          title={t("spaces.connectors.noExternalKbConnectorsYet")}
          description={t("spaces.connectors.bindFeishuDocsNotionOr")}
          action={
            <ToneButton variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
              <PlugZap className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("spaces.connectors.bindConnector")}
            </ToneButton>
          }
        />
      ) : (
        <div className="space-y-3">
          {bindings.map((item) => {
            const preset = findConnectorPreset(item.plugin_slug);
            const probe = probeResults[item.id];
            return (
              <ToneCard key={item.id} variant="default" radius="md" className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                        {item.name}
                      </span>
                      <ToneBadge tone={resolveConnectorStatusTone(item.status)} size="sm">
                        {statusLabel(item.status, t)}
                      </ToneBadge>
                      {item.has_credentials && (
                        <ToneBadge tone="neutral" size="sm">
                          <ShieldCheck
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("spaces.connectors.vaultSecured")}
                        </ToneBadge>
                      )}
                    </div>
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {preset
                        ? pickLocalized(toneLocale, preset.labelZh, preset.labelEn)
                        : item.plugin_slug}
                      {" · "}
                      {syncModeLabel(item.sync_mode, t)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={syncingId === item.id}
                      onClick={() => void handleSync(item)}
                    >
                      <RefreshCw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("spaces.connectors.syncDelta")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      loading={probingId === item.id}
                      onClick={() => void handleProbe(item)}
                    >
                      <Activity
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("spaces.connectors.probe")}
                    </ToneButton>
                    <ToneButton variant="ghost" size="xs" onClick={() => void handleOpenRuns(item)}>
                      <History
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("spaces.connectors.runs")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className="tone-touch-target"
                      onClick={() => setPendingDelete(item)}
                      aria-label={t("spaces.connectors.deleteConnector")}
                    >
                      <Trash2
                        className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  <span>
                    {t("spaces.connectors.acl")}
                    {aclModeLabel(item.acl_mirror_mode, t)}
                  </span>
                  {item.last_synced_at && (
                    <span className="tone-tabular">
                      {t("spaces.connectors.lastSynced")}
                      {new Date(item.last_synced_at).toLocaleString()}
                    </span>
                  )}
                </div>

                {probe && (
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {probe.message || (probe.ok ? t("spaces.connectors.healthy") : "")}
                  </p>
                )}

                {item.last_error && (
                  <ToneAlert tone="warning" title={t("spaces.connectors.lastNotice")}>
                    {item.last_error}
                  </ToneAlert>
                )}
              </ToneCard>
            );
          })}
        </div>
      )}

      <ToneDialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) setCreateError(null);
        }}
        title={t("spaces.connectors.bindExternalKnowledgeBase")}
        description={t("spaces.connectors.secretsAreEncryptedInThe")}
        footer={
          <div className="flex items-center justify-end gap-2">
            <ToneButton variant="ghost" size="sm" onClick={() => setCreateOpen(false)}>
              {t("spaces.connectors.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creating}
              onClick={() => void handleCreate()}
            >
              {t("spaces.connectors.saveBinding")}
            </ToneButton>
          </div>
        }
      >
        <div className="space-y-3">
          {createError && (
            <ToneAlert tone="destructive" title={t("spaces.connectors.saveFailed")}>
              {createError}
            </ToneAlert>
          )}

          <div className="space-y-1.5">
            <ToneLabel>{t("spaces.connectors.connector")}</ToneLabel>
            <ToneSelect
              value={pluginSlug}
              onValueChange={handleSelectPlugin}
              options={connectorOptions}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{t("spaces.connectors.displayName")}</ToneLabel>
            <ToneInput
              value={bindingName}
              onChange={(e) => setBindingName(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creating && bindingName.trim() && rootRef.trim()) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              placeholder={t("spaces.connectors.eGEngineeringWiki")}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{t("spaces.connectors.rootSpacePageRef")}</ToneLabel>
            <ToneInput
              value={rootRef}
              onChange={(e) => setRootRef(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creating && bindingName.trim() && rootRef.trim()) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              placeholder={
                activePreset
                  ? pickLocalized(
                      toneLocale,
                      activePreset.rootPlaceholderZh,
                      activePreset.rootPlaceholderEn,
                    )
                  : "root_ref"
              }
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel>
              {activePreset
                ? pickLocalized(toneLocale, activePreset.secretLabelZh, activePreset.secretLabelEn)
                : t("spaces.connectors.apiToken")}
            </ToneLabel>
            <ToneInput
              type="password"
              autoComplete="new-password"
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creating && bindingName.trim() && rootRef.trim()) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              placeholder={t("spaces.connectors.enterSecretTokenEncryptedAt")}
            />
          </div>

          <ToneCollapsible
            trigger={
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {t("spaces.connectors.advancedSyncModeAclEgress")}
              </span>
            }
          >
            <div className="mt-2 space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3">
              {(pluginSlug === "ext-conn-feishu-docs" || pluginSlug === "ext-conn-confluence") && (
                <div className="space-y-1.5">
                  <ToneLabel>
                    {pluginSlug === "ext-conn-feishu-docs"
                      ? t("spaces.connectors.feishuAppId")
                      : t("spaces.connectors.atlassianAccountEmail")}
                  </ToneLabel>
                  <ToneInput
                    value={appIdOrEmail}
                    onChange={(e) => setAppIdOrEmail(e.target.value)}
                    placeholder={
                      pluginSlug === "ext-conn-feishu-docs" ? "cli_xxxx" : "bot@company.com"
                    }
                  />
                </div>
              )}

              {pluginSlug === "ext-conn-confluence" && (
                <div className="space-y-1.5">
                  <ToneLabel>{t("spaces.connectors.confluenceBaseUrl")}</ToneLabel>
                  <ToneInput
                    value={baseUrlInput}
                    onChange={(e) => setBaseUrlInput(e.target.value)}
                    placeholder="https://your-org.atlassian.net/wiki"
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <ToneLabel>{t("spaces.connectors.consumptionMode")}</ToneLabel>
                <ToneSelect
                  value={syncMode}
                  onValueChange={(v) => setSyncMode(v as KBConnectorSyncMode)}
                  options={syncModeOptions}
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{t("spaces.connectors.aclMirrorMode")}</ToneLabel>
                <ToneSelect
                  value={aclMode}
                  onValueChange={(v) => setAclMode(v as KBConnectorACLMirrorMode)}
                  options={aclModeOptions}
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{t("spaces.connectors.scheduleCronOptional")}</ToneLabel>
                <ToneInput
                  value={scheduleCron}
                  onChange={(e) => setScheduleCron(e.target.value)}
                  placeholder="*/30 * * * *"
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{t("spaces.connectors.allowedEgressDomains")}</ToneLabel>
                <ToneInput
                  value={egressRaw}
                  onChange={(e) => setEgressRaw(e.target.value)}
                  placeholder="open.feishu.cn, api.notion.com"
                />
              </div>
            </div>
          </ToneCollapsible>
        </div>
      </ToneDialog>

      <ToneSheet
        open={Boolean(runsBinding)}
        onOpenChange={(open) => {
          if (!open) setRunsBinding(null);
        }}
        title={
          runsBinding
            ? t("spaces.connectors.syncRuns", { name: runsBinding.name })
            : t("spaces.connectors.syncRuns2")
        }
      >
        {loadingRuns ? (
          <ToneSkeleton variant="text" lines={4} />
        ) : syncRuns.length === 0 ? (
          <ToneEmptyState
            title={t("spaces.connectors.noSyncRunsYet")}
            description={t("spaces.connectors.triggerSyncDeltaToRecord")}
          />
        ) : (
          <ToneTimeline items={timelineItems} />
        )}
      </ToneSheet>

      <ToneConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={t("spaces.connectors.removeKbConnectorBinding")}
        message={t("spaces.connectors.incrementalSyncWillStopPreviously")}
        confirmLabel={t("spaces.connectors.remove")}
        cancelLabel={t("spaces.connectors.cancel")}
        destructive
        loading={deleting}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
