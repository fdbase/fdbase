import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Filter,
  KeyRound,
  Mic,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";

import { ApiError, api } from "@/api";
import {
  type ModelCellStatus,
  type ModelMatrixItem,
  ModelMatrixStrip,
  ProbePulseIndicator,
} from "@/components/fabric-visuals/GatewayTelemetryVisual";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE, ToneStatusIcon, type ToneStatusIconTone } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import {
  ToneInputGroup,
  ToneInputGroupAddon,
  ToneInputGroupText,
} from "@/components/ui/input-group";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneNumberField } from "@/components/ui/number-field";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSlider } from "@/components/ui/slider";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { useOpsT } from "@/lib/api-ops";
import {
  apiSettingsOps,
  type MeetingASRTestResult,
  type ProviderTestResult,
} from "@/lib/api-settings-ops";
import {
  COMPAT_FLAGS_BY_PROTOCOL,
  FALLBACK_GATEWAY_PRESETS,
  buildGatewayEndpointPreview,
  extractLocalApiKeyFromPaste,
  resolveGatewayErrorMessage,
  sanitizeCompatFlags,
  shouldCallParsePaste,
} from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type {
  CatalogEntry,
  DiscoveredModel,
  GatewayAuthMode,
  GatewayProtocol,
  MeetingASRStatus,
  ModelProvider,
} from "@/types";

import { CatalogPickerDialog } from "./CatalogPickerDialog";
import { ProviderLogo } from "./ProviderLogo";

export interface SettingsIntelligenceGatewayProps {
  providers: ModelProvider[];
  defaultCurrency: string;
  onProvidersChanged: () => Promise<void>;
  onNavigateRouting?: () => void;
}

interface HeaderDraftRow {
  id: string;
  key: string;
  value: string;
  masked?: boolean;
}

interface ModelProbeStatus {
  status: "testing" | "ok" | "error";
  latencyMs?: number;
  message?: string;
}

const PROTOCOL_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "openai", label: "OpenAI Chat" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "gemini", label: "Google Gemini" },
];

const CURRENCY_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "USD", label: "USD ($)" },
  { value: "CNY", label: "CNY (¥)" },
];

function healthStatusTone(status?: string): ToneStatusIconTone {
  switch (status) {
    case "healthy":
      return "success";
    case "degraded":
      return "warning";
    case "unhealthy":
      return "destructive";
    default:
      return "neutral";
  }
}

function healthLabelKey(
  status?: string,
):
  | "fabric.gw.health.healthy"
  | "fabric.gw.health.degraded"
  | "fabric.gw.health.unhealthy"
  | "fabric.gw.health.unknown" {
  switch (status) {
    case "healthy":
      return "fabric.gw.health.healthy";
    case "degraded":
      return "fabric.gw.health.degraded";
    case "unhealthy":
      return "fabric.gw.health.unhealthy";
    default:
      return "fabric.gw.health.unknown";
  }
}

function normalizeProto(raw?: string): GatewayProtocol {
  if (raw === "anthropic" || raw === "openai_responses" || raw === "gemini") return raw;
  return "openai";
}

function slugifyName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || `provider-${Date.now().toString(36)}`
  );
}

export function SettingsIntelligenceGateway({
  providers,
  defaultCurrency,
  onProvidersChanged,
  onNavigateRouting,
}: SettingsIntelligenceGatewayProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  const [asrStatus, setAsrStatus] = useState<MeetingASRStatus | null>(null);
  const [testingAsr, setTestingAsr] = useState(false);
  const [asrTestResult, setAsrTestResult] = useState<MeetingASRTestResult | null>(null);
  const [probingAllProviders, setProbingAllProviders] = useState<{
    done: number;
    total: number;
  } | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getMeetingASRStatus()
      .then((res) => {
        if (active) setAsrStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [providers.length]);

  async function handleTestAsr() {
    if (testingAsr) return;
    setTestingAsr(true);
    try {
      const res = await apiSettingsOps.testMeetingASR();
      setAsrTestResult(res);
      if (res.ok) {
        toneToast.success(
          isZh
            ? `ASR 语音转写实测通过（${res.latency_ms}ms · ${res.model || res.source}）`
            : `ASR endpoint reachable (${res.latency_ms}ms · ${res.model || res.source})`,
        );
      } else {
        toneToast.error(res.error || (isZh ? "ASR 实测未通过" : "ASR probe failed"));
      }
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingAsr(false);
    }
  }

  async function handleProbeAllProviders() {
    const enabled = providers.filter((p) => p.enabled);
    if (probingAllProviders || enabled.length === 0) return;
    const total = enabled.length;
    let done = 0;
    let okCount = 0;
    let cursor = 0;
    setProbingAllProviders({ done: 0, total });
    const workers = Array.from({ length: Math.min(3, total) }, async () => {
      while (cursor < enabled.length) {
        const idx = cursor++;
        try {
          const r = await apiSettingsOps.testGatewayProvider(enabled[idx].id);
          if (r.ok) okCount += 1;
        } catch {
          // Recorded via provider health refresh
        }
        done += 1;
        setProbingAllProviders({ done, total });
      }
    });
    await Promise.all(workers);
    setProbingAllProviders(null);
    await onProvidersChanged();
    toneToast.info(
      isZh
        ? `模型网关巡检完成：${okCount}/${total} 个提供商连通正常`
        : `Gateway check complete: ${okCount}/${total} providers healthy`,
    );
  }

  const [catalogMap, setCatalogMap] = useState<Map<string, CatalogEntry>>(() => {
    const map = new Map<string, CatalogEntry>();
    for (const p of FALLBACK_GATEWAY_PRESETS) {
      map.set(p.slug, p as CatalogEntry);
    }
    return map;
  });

  useEffect(() => {
    let active = true;
    api
      .searchGatewayCatalog({ limit: 500 })
      .then((res) => {
        if (!active || res.items.length === 0) return;
        const map = new Map<string, CatalogEntry>();
        for (const item of res.items) {
          map.set(item.slug, item);
        }
        setCatalogMap(map);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const sortedProviders = useMemo(
    () => [...providers].sort((a, b) => Number(b.enabled) - Number(a.enabled)),
    [providers],
  );
  const [providerFilter, setProviderFilter] = useState("");
  const visibleProviders = useMemo(() => {
    const q = providerFilter.trim().toLowerCase();
    if (!q) return sortedProviders;
    return sortedProviders.filter(
      (p) =>
        (p.name || "").toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        (p.protocol || "").toLowerCase().includes(q),
    );
  }, [providerFilter, sortedProviders]);

  const [selectedId, setSelectedId] = useState<string | null>(() => sortedProviders[0]?.id ?? null);
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [newDraft, setNewDraft] = useState<{
    nonce: number;
    entry: CatalogEntry | null;
  } | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);

  // Delete confirmation & unsaved-changes guard
  const [pendingDelete, setPendingDelete] = useState<ModelProvider | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [pendingSwitchAction, setPendingSwitchAction] = useState<(() => void) | null>(null);

  function requestGuardedAction(action: () => void) {
    if (editorDirty) {
      setPendingSwitchAction(() => action);
      return;
    }
    action();
  }

  const effectiveSelectedId = useMemo(() => {
    if (newDraft !== null) return null;
    if (selectedId && sortedProviders.some((p) => p.id === selectedId)) return selectedId;
    return sortedProviders[0]?.id ?? null;
  }, [newDraft, selectedId, sortedProviders]);

  const activeProvider = useMemo(
    () =>
      effectiveSelectedId ? (providers.find((p) => p.id === effectiveSelectedId) ?? null) : null,
    [effectiveSelectedId, providers],
  );

  function lookupLogoMeta(provider: Pick<ModelProvider, "provider_preset" | "slug">) {
    if (provider.provider_preset && catalogMap.has(provider.provider_preset)) {
      return catalogMap.get(provider.provider_preset);
    }
    if (catalogMap.has(provider.slug)) {
      return catalogMap.get(provider.slug);
    }
    const base = provider.slug.replace(/-\d+$/, "");
    return catalogMap.get(base);
  }

  async function handleConfirmDelete() {
    if (!pendingDelete || deleting) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await api.deleteGatewayProvider(target.id);
      setPendingDelete(null);
      toneToast.success(t("settings.providers.deletedToast", { name: target.name || target.slug }));
      if (selectedId === target.id) setSelectedId(null);
      setMobileView("list");
      await onProvidersChanged();
    } catch (err) {
      toneToast.error(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.deleteFailed")),
      );
    } finally {
      setDeleting(false);
    }
  }

  const editorKey = newDraft
    ? `new-${newDraft.nonce}`
    : activeProvider
      ? `${activeProvider.id}-${activeProvider.revision ?? 0}`
      : "empty";

  return (
    <div className="min-w-0 space-y-4">
      {sortedProviders.length === 0 && newDraft === null ? (
        <ToneEmptyState
          illustration="empty"
          title={t("settings.providers.empty")}
          description={t("fabric.gw.empty")}
          action={
            <ToneButton variant="primary" size="sm" onClick={() => setCatalogOpen(true)}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("fabric.gw.addProvider")}
            </ToneButton>
          }
        />
      ) : (
        <div className="grid min-w-0 gap-4 lg:grid-cols-12 lg:items-start">
          {/* Left Master List */}
          <ToneCard
            className={toneCn(
              "min-w-0 flex-col lg:col-span-4 lg:flex",
              mobileView === "detail" || newDraft !== null ? "hidden" : "flex",
            )}
          >
            {(sortedProviders.length >= 6 || providerFilter.trim().length > 0) && (
              <div className="border-b border-[var(--tone-border-subtle)] p-2.5">
                <ToneInputGroup size="sm">
                  <ToneInputGroupAddon align="inline-start">
                    <Search
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneInputGroupAddon>
                  <ToneInput
                    size="sm"
                    value={providerFilter}
                    onChange={(e) => setProviderFilter(e.target.value)}
                    placeholder={tOps("ops.settings.providers.filterPlaceholder")}
                    aria-label={tOps("ops.settings.providers.filterPlaceholder")}
                  />
                  {providerFilter.trim() && (
                    <ToneInputGroupAddon align="inline-end" className="px-1.5">
                      <ToneInputGroupText className="tone-tabular px-1 text-[length:var(--tone-text-xs)]">
                        {visibleProviders.length}
                      </ToneInputGroupText>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        className="h-6 w-6"
                        aria-label={tOps("ops.settings.providers.clearFilter")}
                        onClick={() => setProviderFilter("")}
                      >
                        <X
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </ToneInputGroupAddon>
                  )}
                </ToneInputGroup>
              </div>
            )}
            <div className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-t-[var(--tone-radius-lg)]">
              {visibleProviders.length === 0 ? (
                <div className="space-y-2 px-3 py-6 text-center">
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {tOps("ops.settings.providers.filterEmpty")}
                  </p>
                  {providerFilter.trim() && (
                    <ToneButton variant="ghost" size="xs" onClick={() => setProviderFilter("")}>
                      {tOps("ops.settings.providers.clearFilter")}
                    </ToneButton>
                  )}
                </div>
              ) : (
                visibleProviders.map((provider) => {
                  const selected = newDraft === null && provider.id === effectiveSelectedId;
                  const meta = lookupLogoMeta(provider);
                  const displayName = provider.name || provider.slug;
                  const healthLabel = t(healthLabelKey(provider.health_status));
                  return (
                    <ToneListCell
                      key={provider.id}
                      showChevron={false}
                      onClick={() => {
                        if (selected) {
                          setMobileView("detail");
                          return;
                        }
                        requestGuardedAction(() => {
                          setNewDraft(null);
                          setSelectedId(provider.id);
                          setMobileView("detail");
                        });
                      }}
                      leadingIcon={
                        <ProviderLogo
                          providerKey={provider.provider_preset || provider.slug}
                          name={displayName}
                          iconPath={meta?.icon_path}
                          iconTone={meta?.icon_tone}
                          iconFrame={meta?.icon_frame}
                          size={20}
                          variant="duotone"
                        />
                      }
                      title={
                        <span
                          className={toneCn(
                            "text-[length:var(--tone-text-caption)] font-medium",
                            provider.enabled
                              ? "text-[var(--tone-ink)]"
                              : "text-[var(--tone-ink-muted)]",
                          )}
                        >
                          {displayName}
                        </span>
                      }
                      trailing={
                        <span className="inline-flex shrink-0 items-center gap-1.5">
                          <span
                            title={healthLabel}
                            aria-label={healthLabel}
                            className="inline-flex shrink-0 items-center"
                          >
                            <ToneStatusIcon
                              tone={healthStatusTone(provider.health_status)}
                              size={13}
                            />
                          </span>
                          <ChevronRight
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] lg:hidden"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                        </span>
                      }
                      className={toneCn(
                        "min-h-[46px] px-3 py-2",
                        selected && "bg-[var(--tone-bg-selected)]",
                      )}
                    />
                  );
                })
              )}
            </div>

            <div className="mt-auto space-y-2 border-t border-[var(--tone-border-subtle)] p-2.5">
              {sortedProviders.some((p) => p.enabled) && (
                <ToneButton
                  variant="ghost"
                  size="sm"
                  className="tone-tabular w-full"
                  loading={probingAllProviders !== null}
                  onClick={() => void handleProbeAllProviders()}
                >
                  <Activity
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {probingAllProviders
                    ? isZh
                      ? `巡检中 ${probingAllProviders.done}/${probingAllProviders.total}`
                      : `Checking ${probingAllProviders.done}/${probingAllProviders.total}`
                    : isZh
                      ? "全部提供商一键巡检"
                      : "Check All Providers"}
                </ToneButton>
              )}
              <ToneButton
                variant="secondary"
                size="sm"
                className="w-full"
                onClick={() => requestGuardedAction(() => setCatalogOpen(true))}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("fabric.gw.addProvider")}
              </ToneButton>
            </div>
          </ToneCard>

          {/* Right Detail Editor */}
          <ToneCard
            className={toneCn(
              "min-w-0 p-4 sm:p-5 lg:col-span-8 lg:block",
              mobileView === "list" && newDraft === null ? "hidden" : "block",
            )}
          >
            {sortedProviders.length > 0 && (
              <div className="mb-4 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2.5 lg:hidden">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  className="-ml-2 min-h-[44px] px-2"
                  onClick={() =>
                    requestGuardedAction(() => {
                      setNewDraft(null);
                      setMobileView("list");
                    })
                  }
                >
                  <ArrowLeft
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {isZh ? "返回供应商列表" : "Back to providers"}
                </ToneButton>
              </div>
            )}
            {!activeProvider && newDraft === null ? (
              <div className="py-12 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {t("fabric.gw.selectHint")}
              </div>
            ) : (
              <ToneTransitionPanel activeKey={editorKey}>
                <ProviderDetailEditor
                  key={editorKey}
                  provider={newDraft ? null : activeProvider}
                  catalogEntry={newDraft?.entry ?? null}
                  existingProviders={providers}
                  catalogMap={catalogMap}
                  defaultCurrency={defaultCurrency}
                  onCreated={(created) => {
                    setEditorDirty(false);
                    setNewDraft(null);
                    setSelectedId(created.id);
                  }}
                  onDirtyChange={setEditorDirty}
                  onProvidersChanged={onProvidersChanged}
                  onRequestDelete={(p) => setPendingDelete(p)}
                />
              </ToneTransitionPanel>
            )}
          </ToneCard>
        </div>
      )}

      {/* Voice ASR Endpoint Diagnostics & Live Probe */}
      <ToneCard className="min-w-0 space-y-3 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-2.5">
            <Mic
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  {isZh ? "语音转写（ASR）端点诊断" : "Speech-to-Text (ASR) Endpoint"}
                </span>
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  <ToneStatusIcon tone={asrStatus?.configured ? "success" : "neutral"} size={13} />
                  <span>
                    {asrStatus?.configured
                      ? isZh
                        ? "已就绪"
                        : "Configured"
                      : isZh
                        ? "未配置"
                        : "Unconfigured"}
                  </span>
                </span>
                {asrStatus?.model && (
                  <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {asrStatus.model}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {asrStatus?.configured
                  ? isZh
                    ? `当前来源：${asrStatus.provider_name || asrStatus.source}（用于会议中心实时录音与音频转写）`
                    : `Active backend: ${asrStatus.provider_name || asrStatus.source} (powers Meeting Center transcription)`
                  : asrStatus?.hint ||
                    (isZh
                      ? "配置 FDBASE_ASR_URL 或在模型网关添加兼容接口后即可一键实测语音转写。"
                      : "Configure FDBASE_ASR_URL or an OpenAI-compatible gateway provider to enable voice transcription.")}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onNavigateRouting && (
              <ToneButton variant="ghost" size="xs" onClick={onNavigateRouting}>
                {isZh ? "配置 ASR 槽位" : "Configure ASR Slot"}
                <ArrowUpRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            )}
            <ToneButton
              variant="secondary"
              size="xs"
              loading={testingAsr}
              onClick={() => void handleTestAsr()}
            >
              <Activity
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "实测 ASR 端点" : "Test ASR Endpoint"}
            </ToneButton>
          </div>
        </div>

        {asrTestResult && (
          <ToneCallout
            tone={asrTestResult.ok ? "success" : "warning"}
            title={null}
            locale={toneLocale}
          >
            {asrTestResult.ok
              ? isZh
                ? `实测通过 · 延迟 ${asrTestResult.latency_ms}ms · 来源 ${asrTestResult.provider_name || asrTestResult.source}${asrTestResult.model ? ` (${asrTestResult.model})` : ""}`
                : `Probe succeeded · ${asrTestResult.latency_ms}ms · ${asrTestResult.provider_name || asrTestResult.source}${asrTestResult.model ? ` (${asrTestResult.model})` : ""}`
              : asrTestResult.error ||
                asrTestResult.hint ||
                (isZh ? "ASR 端点不可达" : "ASR endpoint unreachable")}
          </ToneCallout>
        )}
      </ToneCard>

      {/* 226+ Provider Catalog Picker */}
      <CatalogPickerDialog
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        onSelect={(entry) => {
          setEditorDirty(false);
          setNewDraft({ nonce: Date.now(), entry });
          setMobileView("detail");
        }}
        onSelectCustom={() => {
          setEditorDirty(false);
          setNewDraft({ nonce: Date.now(), entry: null });
          setMobileView("detail");
        }}
      />

      {/* Unsaved Changes Confirm */}
      <ToneConfirmDialog
        open={pendingSwitchAction !== null}
        onClose={() => setPendingSwitchAction(null)}
        onConfirm={() => {
          const action = pendingSwitchAction;
          setPendingSwitchAction(null);
          setEditorDirty(false);
          action?.();
        }}
        title={tOps("ops.settings.providers.unsavedTitle")}
        message={tOps("ops.settings.providers.unsavedMessage")}
        confirmLabel={tOps("ops.settings.providers.discardBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />

      {/* Delete Provider Confirm */}
      <ToneConfirmDialog
        open={pendingDelete !== null}
        onClose={() => {
          if (!deleting) setPendingDelete(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
        title={t("settings.providers.deleteTitle")}
        message={
          pendingDelete
            ? t("settings.providers.deleteConfirm", {
                name: pendingDelete.name || pendingDelete.slug,
              })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />
    </div>
  );
}

interface ProviderDetailEditorProps {
  provider: ModelProvider | null;
  catalogEntry: CatalogEntry | null;
  existingProviders: ModelProvider[];
  catalogMap: Map<string, CatalogEntry>;
  defaultCurrency: string;
  onCreated: (created: ModelProvider) => void;
  onDirtyChange: (dirty: boolean) => void;
  onProvidersChanged: () => Promise<void>;
  onRequestDelete: (provider: ModelProvider) => void;
}

function ProviderDetailEditor({
  provider,
  catalogEntry,
  existingProviders,
  catalogMap,
  defaultCurrency,
  onCreated,
  onDirtyChange,
  onProvidersChanged,
  onRequestDelete,
}: ProviderDetailEditorProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();
  const creatingNew = provider === null;

  const [draftPresetSlug] = useState(() =>
    provider ? provider.provider_preset || "custom" : catalogEntry?.slug || "custom",
  );
  const [draftSlug] = useState(() => {
    if (provider) return provider.slug;
    if (!catalogEntry) return "";
    const count = existingProviders.filter(
      (p) => p.slug === catalogEntry.slug || p.slug.startsWith(`${catalogEntry.slug}-`),
    ).length;
    return count === 0 ? catalogEntry.slug : `${catalogEntry.slug}-${count + 1}`;
  });
  const [draftName, setDraftName] = useState(() => {
    if (provider) return provider.name || provider.slug;
    if (!catalogEntry) return "";
    return locale === "zh-CN" && catalogEntry.name_zh ? catalogEntry.name_zh : catalogEntry.name;
  });
  const [draftProtocol, setDraftProtocol] = useState<GatewayProtocol>(() =>
    normalizeProto(provider?.protocol ?? catalogEntry?.protocol),
  );
  const [draftAuthMode, setDraftAuthMode] = useState<GatewayAuthMode>(() => {
    if (provider) return provider.auth_mode || (provider.is_local ? "none" : "api_key");
    return catalogEntry?.is_local ? "none" : "api_key";
  });
  const [draftCurrency, setDraftCurrency] = useState(
    () => provider?.pricing_currency || catalogEntry?.pricing_currency || defaultCurrency || "USD",
  );
  const [draftBaseUrl, setDraftBaseUrl] = useState(
    () => provider?.base_url ?? catalogEntry?.base_url ?? "https://api.openai.com/v1",
  );
  const [draftApiKey, setDraftApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [draftIsLocal, setDraftIsLocal] = useState(() =>
    Boolean(provider ? provider.is_local : catalogEntry?.is_local),
  );
  const [draftEnabled, setDraftEnabled] = useState(() =>
    provider ? Boolean(provider.enabled) : true,
  );
  const [draftRewriteProfile] = useState(
    () => provider?.gateway_rewrite_profile || catalogEntry?.gateway_rewrite_profile || "",
  );
  const [draftModels, setDraftModels] = useState<DiscoveredModel[]>(() => {
    if (provider)
      return Array.isArray(provider.discovered_models) ? provider.discovered_models : [];
    return (catalogEntry?.sample_models ?? []).map((id) => ({ id }));
  });
  const initialHeaderKeys = useMemo(
    () =>
      provider
        ? (provider.extra_header_keys ?? Object.keys(provider.extra_headers_masked ?? {}))
        : [],
    [provider],
  );
  const [draftHeaders, setDraftHeaders] = useState<HeaderDraftRow[]>(() => {
    if (!provider) return [];
    const maskedHeaders = provider.extra_headers_masked ?? {};
    const headerKeys = provider.extra_header_keys ?? Object.keys(maskedHeaders);
    return headerKeys.map((k, idx) => ({
      id: `h-${idx}-${k}`,
      key: k,
      value: maskedHeaders[k] ?? "****",
      masked: true,
    }));
  });
  const [removedHeaderKeys, setRemovedHeaderKeys] = useState<string[]>([]);
  const [draftTimeoutMs, setDraftTimeoutMs] = useState(() => {
    const reqOpts = (provider?.request_options ?? {}) as Record<string, unknown>;
    return typeof reqOpts.timeout_ms === "number" && reqOpts.timeout_ms > 0
      ? String(reqOpts.timeout_ms)
      : "";
  });
  const [draftMaxRetries, setDraftMaxRetries] = useState(() => {
    const reqOpts = (provider?.request_options ?? {}) as Record<string, unknown>;
    return typeof reqOpts.max_retries === "number" && reqOpts.max_retries >= 0
      ? String(reqOpts.max_retries)
      : "";
  });
  const [draftCompatFlags, setDraftCompatFlags] = useState<Record<string, unknown>>(() =>
    provider ? sanitizeCompatFlags(provider.protocol, provider.compat_flags) : {},
  );

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [manualModelInput, setManualModelInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastFailedAction, setLastFailedAction] = useState<"save" | "discover" | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);

  // Model discovery dialog
  const [discoverDialogOpen, setDiscoverDialogOpen] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveredCandidates, setDiscoveredCandidates] = useState<DiscoveredModel[]>([]);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<string>>(new Set());

  // Probe states per model + provider-level quick connectivity test
  const [modelProbes, setModelProbes] = useState<Record<string, ModelProbeStatus>>({});
  const [batchProbing, setBatchProbing] = useState<{ done: number; total: number } | null>(null);
  const [testingProvider, setTestingProvider] = useState(false);
  const [providerTestResult, setProviderTestResult] = useState<ProviderTestResult | null>(null);

  const activeProvider = provider;

  async function handleTestProviderConnectivity() {
    if (!activeProvider || testingProvider) return;
    setTestingProvider(true);
    setProviderTestResult(null);
    try {
      const res = await apiSettingsOps.testGatewayProvider(activeProvider.id);
      setProviderTestResult(res);
      await onProvidersChanged();
      if (res.ok) {
        toneToast.success(
          locale === "zh-CN"
            ? `连接测速通过：${res.latency_ms}ms（HTTP ${res.status_code}）`
            : `Connectivity OK: ${res.latency_ms}ms (HTTP ${res.status_code})`,
        );
      } else {
        toneToast.error(
          res.message || (locale === "zh-CN" ? "提供商连通性测速失败" : "Provider test failed"),
        );
      }
    } catch (err) {
      const msg = resolveGatewayErrorMessage(
        err,
        t as (k: string) => string,
        t("gateway.err.PROBE_FAILED"),
      );
      setProviderTestResult({
        ok: false,
        latency_ms: 0,
        status_code: 0,
        models_sample: [],
        message: msg,
      });
    } finally {
      setTestingProvider(false);
    }
  }

  const isDirty = useMemo(() => {
    if (creatingNew || !activeProvider) {
      return Boolean(draftName.trim() || draftApiKey.trim() || draftModels.length > 0);
    }
    const baseReqOpts = (activeProvider.request_options ?? {}) as Record<string, unknown>;
    const baseTimeout =
      typeof baseReqOpts.timeout_ms === "number" && baseReqOpts.timeout_ms > 0
        ? String(baseReqOpts.timeout_ms)
        : "";
    const baseRetries =
      typeof baseReqOpts.max_retries === "number" && baseReqOpts.max_retries >= 0
        ? String(baseReqOpts.max_retries)
        : "";
    const baseModels = (activeProvider.discovered_models ?? []).map((m) => m.id).join("\0");
    const curModels = draftModels.map((m) => m.id).join("\0");
    const baseCompat = JSON.stringify(
      sanitizeCompatFlags(activeProvider.protocol, activeProvider.compat_flags),
    );
    const curCompat = JSON.stringify(sanitizeCompatFlags(draftProtocol, draftCompatFlags));
    return (
      draftName.trim() !== (activeProvider.name || activeProvider.slug) ||
      draftProtocol !== normalizeProto(activeProvider.protocol) ||
      draftAuthMode !==
        (activeProvider.auth_mode || (activeProvider.is_local ? "none" : "api_key")) ||
      draftCurrency !== (activeProvider.pricing_currency || defaultCurrency || "USD") ||
      draftBaseUrl.trim() !== (activeProvider.base_url || "") ||
      draftApiKey.trim().length > 0 ||
      clearApiKey ||
      draftIsLocal !== Boolean(activeProvider.is_local) ||
      draftEnabled !== Boolean(activeProvider.enabled) ||
      draftTimeoutMs.trim() !== baseTimeout ||
      draftMaxRetries.trim() !== baseRetries ||
      curModels !== baseModels ||
      curCompat !== baseCompat ||
      removedHeaderKeys.length > 0 ||
      draftHeaders.some((h) => !h.masked && (h.key.trim() || h.value.trim()))
    );
  }, [
    activeProvider,
    clearApiKey,
    creatingNew,
    defaultCurrency,
    draftApiKey,
    draftAuthMode,
    draftBaseUrl,
    draftCompatFlags,
    draftCurrency,
    draftEnabled,
    draftHeaders,
    draftIsLocal,
    draftMaxRetries,
    draftModels,
    draftName,
    draftProtocol,
    draftTimeoutMs,
    removedHeaderKeys,
  ]);

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const hasUnsavedConnectionEdits = useMemo(() => {
    if (!activeProvider || creatingNew) return true;
    return (
      draftBaseUrl.trim() !== (activeProvider.base_url || "") ||
      draftProtocol !== normalizeProto(activeProvider.protocol) ||
      draftAuthMode !==
        (activeProvider.auth_mode || (activeProvider.is_local ? "none" : "api_key")) ||
      draftIsLocal !== Boolean(activeProvider.is_local) ||
      draftApiKey.trim().length > 0 ||
      clearApiKey
    );
  }, [
    activeProvider,
    clearApiKey,
    creatingNew,
    draftApiKey,
    draftAuthMode,
    draftBaseUrl,
    draftIsLocal,
    draftProtocol,
  ]);

  const endpointPreview = useMemo(
    () => buildGatewayEndpointPreview(draftProtocol, draftBaseUrl, draftModels[0]?.id),
    [draftProtocol, draftBaseUrl, draftModels],
  );

  const authModeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "api_key", label: t("fabric.gw.authMode.api_key") },
      { value: "none", label: t("fabric.gw.authMode.none") },
    ],
    [t],
  );

  const protocolCompatSpecs = useMemo(
    () => COMPAT_FLAGS_BY_PROTOCOL[draftProtocol] ?? [],
    [draftProtocol],
  );

  const advancedCount = useMemo(() => {
    let count = 0;
    const defaultAuth: GatewayAuthMode = draftIsLocal ? "none" : "api_key";
    if (draftAuthMode !== defaultAuth) count += 1;
    count += draftHeaders.filter((h) => h.key.trim()).length;
    if (draftTimeoutMs.trim()) count += 1;
    if (draftMaxRetries.trim()) count += 1;
    count += Object.keys(draftCompatFlags).length;
    return count;
  }, [
    draftAuthMode,
    draftCompatFlags,
    draftHeaders,
    draftIsLocal,
    draftMaxRetries,
    draftTimeoutMs,
  ]);

  function handleProtocolChange(next: GatewayProtocol) {
    setDraftProtocol(next);
    setDraftCompatFlags((prev) => sanitizeCompatFlags(next, prev));
  }

  async function handleSmartPasteKey(raw: string) {
    if (!shouldCallParsePaste(raw)) return;
    try {
      const parsed = await api.parseGatewayPaste(raw);
      const isDefaultTemplateUrl =
        creatingNew && !catalogEntry && draftBaseUrl.trim() === "https://api.openai.com/v1";
      if (parsed.base_url && (!draftBaseUrl.trim() || isDefaultTemplateUrl)) {
        setDraftBaseUrl(parsed.base_url);
      }
      if (parsed.protocol) handleProtocolChange(normalizeProto(parsed.protocol));
      if (parsed.model && !draftModels.some((m) => m.id === parsed.model)) {
        setDraftModels((prev) => [{ id: parsed.model as string }, ...prev]);
      }
      if (parsed.format !== "api_key" && parsed.format !== "key_pool") {
        const extracted = extractLocalApiKeyFromPaste(raw, parsed.format);
        if (extracted) setDraftApiKey(extracted);
      }
    } catch {
      // ignore non-structured paste
    }
  }

  function buildExtraHeadersMutation(): {
    extra_headers?: Record<string, string>;
    clear_extra_headers?: boolean;
    remove_extra_header_keys?: string[];
  } {
    const remainingKeys = new Set(
      draftHeaders.map((r) => r.key.trim()).filter((k) => k.length > 0),
    );
    const out: Record<string, string> = {};
    let hasUnmaskedChange = false;
    for (const row of draftHeaders) {
      const k = row.key.trim();
      const v = row.value.trim();
      if (!k || !v) continue;
      if (!row.masked) {
        out[k] = v;
        hasUnmaskedChange = true;
      }
    }
    if (creatingNew) {
      return hasUnmaskedChange ? { extra_headers: out } : {};
    }
    if (initialHeaderKeys.length > 0 && remainingKeys.size === 0) {
      return { clear_extra_headers: true };
    }
    const removedSet = new Set<string>(removedHeaderKeys);
    for (const origKey of initialHeaderKeys) {
      if (!remainingKeys.has(origKey)) removedSet.add(origKey);
    }
    const removeList = [...removedSet].filter((k) => !(k in out));
    return {
      ...(hasUnmaskedChange ? { extra_headers: out } : {}),
      ...(removeList.length > 0 ? { remove_extra_header_keys: removeList } : {}),
    };
  }

  function buildRequestOptionsPayload(): Record<string, unknown> {
    const opts: Record<string, unknown> = {};
    const timeout = Number(draftTimeoutMs);
    if (Number.isFinite(timeout) && timeout > 0) opts.timeout_ms = Math.round(timeout);
    const retries = Number(draftMaxRetries);
    if (Number.isFinite(retries) && retries >= 0 && draftMaxRetries.trim() !== "") {
      opts.max_retries = Math.round(retries);
    }
    return opts;
  }

  async function handleSave() {
    if (saving) return;
    const name = draftName.trim();
    const baseUrl = draftBaseUrl.trim();
    if (!name || !baseUrl) {
      setSaveError(t("settings.providers.requiredError"));
      return;
    }

    setSaving(true);
    setSaveError(null);
    setLastFailedAction(null);
    setConflictDetected(false);

    const sanitizedCompat = sanitizeCompatFlags(draftProtocol, draftCompatFlags);
    const reqOpts = buildRequestOptionsPayload();
    const headersMutation = buildExtraHeadersMutation();

    try {
      if (creatingNew || !activeProvider) {
        const slug = draftSlug.trim() || slugifyName(name);
        const created = await api.createGatewayProvider({
          slug,
          name,
          provider_preset: draftPresetSlug,
          protocol: draftProtocol,
          auth_mode: draftAuthMode,
          pricing_currency: draftCurrency,
          base_url: baseUrl,
          ...(draftApiKey.trim() ? { api_key: draftApiKey.trim() } : {}),
          ...(headersMutation.extra_headers
            ? { extra_headers: headersMutation.extra_headers }
            : {}),
          is_local: draftIsLocal,
          ...(draftRewriteProfile ? { gateway_rewrite_profile: draftRewriteProfile } : {}),
          compat_flags: sanitizedCompat,
          request_options: reqOpts,
          discovered_models: draftModels,
          enabled: draftEnabled,
        });
        onCreated(created);
        toneToast.success(
          t("settings.providers.addedToast", { name: created.name || created.slug }),
        );
        await onProvidersChanged();
      } else {
        const updated = await api.updateGatewayProvider(activeProvider.id, {
          name,
          protocol: draftProtocol,
          auth_mode: draftAuthMode,
          pricing_currency: draftCurrency,
          base_url: baseUrl,
          ...(clearApiKey
            ? { api_key: "" }
            : draftApiKey.trim()
              ? { api_key: draftApiKey.trim() }
              : {}),
          ...headersMutation,
          is_local: draftIsLocal,
          gateway_rewrite_profile: draftRewriteProfile,
          compat_flags: sanitizedCompat,
          request_options: reqOpts,
          discovered_models: draftModels,
          expected_revision: activeProvider.revision,
          enabled: draftEnabled,
        });
        setRemovedHeaderKeys([]);
        onDirtyChange(false);
        toneToast.success(t("fabric.gw.savedToast", { name: updated.name || updated.slug }));
        await onProvidersChanged();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "SETTINGS_CONFLICT") {
        setConflictDetected(true);
      } else {
        setLastFailedAction("save");
      }
      setSaveError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleOpenDiscover() {
    if (discovering) return;
    setDiscovering(true);
    setSaveError(null);
    setLastFailedAction(null);
    try {
      const canUseDraft =
        creatingNew ||
        !activeProvider ||
        (hasUnsavedConnectionEdits &&
          (draftAuthMode === "none" || Boolean(draftApiKey.trim()) || clearApiKey));
      const res = !canUseDraft
        ? await api.discoverGatewayProvider(activeProvider.id, { persist: false })
        : await api.discoverGatewayDraft({
            preset_slug: draftPresetSlug === "custom" ? undefined : draftPresetSlug,
            protocol: draftProtocol,
            base_url: draftBaseUrl.trim(),
            api_key: draftAuthMode === "none" ? undefined : draftApiKey.trim() || undefined,
            auth_mode: draftAuthMode,
            is_local: draftIsLocal,
          });
      setDiscoveredCandidates(res.models);
      const existingIds = new Set(draftModels.map((m) => m.id));
      const initialSelected = new Set(
        res.models
          .slice(0, 12)
          .map((m) => m.id)
          .filter((id) => !existingIds.has(id)),
      );
      setSelectedCandidateIds(initialSelected);
      setDiscoverFilter("");
      setDiscoverDialogOpen(true);
    } catch (err) {
      setLastFailedAction("discover");
      setSaveError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("gateway.err.DISCOVER_HTTP")),
      );
    } finally {
      setDiscovering(false);
    }
  }

  function handleApplyDiscoveredSelection() {
    const byId = new Map<string, DiscoveredModel>();
    for (const m of draftModels) byId.set(m.id, m);
    for (const c of discoveredCandidates) {
      if (selectedCandidateIds.has(c.id)) {
        byId.set(c.id, c);
      }
    }
    setDraftModels([...byId.values()]);
    setDiscoverDialogOpen(false);
  }

  function handleAddManualModel() {
    const id = manualModelInput.trim();
    if (!id) return;
    if (!draftModels.some((m) => m.id === id)) {
      setDraftModels((prev) => [{ id }, ...prev]);
    }
    setManualModelInput("");
  }

  const probeSingleModel = useCallback(
    async (modelId: string) => {
      setModelProbes((prev) => ({ ...prev, [modelId]: { status: "testing" } }));
      try {
        const canUseDraft =
          creatingNew ||
          !activeProvider ||
          (hasUnsavedConnectionEdits &&
            (draftAuthMode === "none" || Boolean(draftApiKey.trim()) || clearApiKey));
        const res = !canUseDraft
          ? await api.probeGatewayProvider(activeProvider.id, modelId)
          : await api.probeGatewayDraft({
              protocol: draftProtocol,
              base_url: draftBaseUrl.trim(),
              api_key: draftAuthMode === "none" ? undefined : draftApiKey.trim() || undefined,
              auth_mode: draftAuthMode,
              model: modelId,
              is_local: draftIsLocal,
            });
        if (res.ok) {
          setModelProbes((prev) => ({
            ...prev,
            [modelId]: { status: "ok", latencyMs: res.latency_ms },
          }));
        } else {
          const msg = resolveGatewayErrorMessage(
            res.error_code || res.message,
            t as (k: string) => string,
            t("gateway.err.PROBE_FAILED"),
          );
          setModelProbes((prev) => ({ ...prev, [modelId]: { status: "error", message: msg } }));
        }
      } catch (err) {
        const msg = resolveGatewayErrorMessage(
          err,
          t as (k: string) => string,
          t("gateway.err.PROBE_FAILED"),
        );
        setModelProbes((prev) => ({ ...prev, [modelId]: { status: "error", message: msg } }));
      }
    },
    [
      activeProvider,
      clearApiKey,
      creatingNew,
      draftApiKey,
      draftAuthMode,
      draftBaseUrl,
      draftIsLocal,
      draftProtocol,
      hasUnsavedConnectionEdits,
      t,
    ],
  );

  async function handleTestAllModels() {
    if (batchProbing || draftModels.length === 0) return;
    const queue = draftModels.map((m) => m.id);
    const total = queue.length;
    let done = 0;
    let cursor = 0;
    setBatchProbing({ done: 0, total });

    const workers = Array.from({ length: Math.min(3, total) }, async () => {
      while (cursor < queue.length) {
        const idx = cursor++;
        const modelId = queue[idx];
        await probeSingleModel(modelId);
        done += 1;
        setBatchProbing({ done, total });
      }
    });

    await Promise.all(workers);
    setBatchProbing(null);
    if (activeProvider && !creatingNew) {
      await onProvidersChanged();
    }
  }

  function handleKeepReachableOnly() {
    const reachable = draftModels.filter((m) => modelProbes[m.id]?.status === "ok");
    if (reachable.length === 0) return;
    setDraftModels(reachable);
    toneToast.success(t("fabric.gw.keepReachableToast", { count: reachable.length }));
  }

  const reachableCount = useMemo(
    () => draftModels.filter((m) => modelProbes[m.id]?.status === "ok").length,
    [draftModels, modelProbes],
  );

  const filteredCandidates = useMemo(() => {
    const q = discoverFilter.trim().toLowerCase();
    if (!q) return discoveredCandidates;
    return discoveredCandidates.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.name || "").toLowerCase().includes(q),
    );
  }, [discoverFilter, discoveredCandidates]);

  const activeLogoMeta = activeProvider
    ? (catalogMap.get(activeProvider.provider_preset || activeProvider.slug) ??
      catalogMap.get(activeProvider.slug.replace(/-\d+$/, "")))
    : (catalogEntry ?? catalogMap.get(draftPresetSlug));

  const providerLatencyMs =
    typeof activeProvider?.last_probe_latency_ms === "number" &&
    Number.isFinite(activeProvider.last_probe_latency_ms) &&
    activeProvider.last_probe_latency_ms >= 0
      ? activeProvider.last_probe_latency_ms
      : null;

  const matrixModels = useMemo<ModelMatrixItem[]>(() => {
    if (draftModels.length > 0) {
      return draftModels.map((model) => {
        const probe = modelProbes[model.id];
        const status: ModelCellStatus =
          probe?.status === "testing"
            ? "probing"
            : probe?.status === "ok"
              ? "ok"
              : probe?.status === "error"
                ? "error"
                : "idle";
        return {
          id: model.id,
          label: model.name || model.id,
          status,
          latencyMs: probe?.latencyMs ?? null,
        };
      });
    }
    if (activeProvider && providerLatencyMs !== null) {
      return [
        {
          id: activeProvider.slug,
          label: activeProvider.name || activeProvider.slug,
          status: activeProvider.health_status === "unhealthy" ? "error" : "ok",
          latencyMs: providerLatencyMs,
        },
      ];
    }
    return [];
  }, [activeProvider, draftModels, modelProbes, providerLatencyMs]);

  function handleCoreInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSave();
    }
  }

  return (
    <div className="space-y-5">
      {/* Editor Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <ProviderLogo
            providerKey={activeProvider?.provider_preset || draftSlug || draftName}
            name={draftName || draftSlug || "Provider"}
            iconPath={activeLogoMeta?.icon_path}
            iconTone={activeLogoMeta?.icon_tone}
            iconFrame={activeLogoMeta?.icon_frame}
            size={24}
            variant="duotone"
          />
          <h2 className="min-w-0 truncate text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
            {draftName || t("fabric.catalog.custom")}
          </h2>
          {isDirty && (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-warning)]">
              <ToneStatusIcon tone="warning" size={13} />
              {tOps("ops.settings.providers.unsavedBadge")}
            </span>
          )}
          {activeProvider?.health_status === "unhealthy" ? (
            <ProbePulseIndicator status="error" className="shrink-0" />
          ) : providerLatencyMs !== null ? (
            <ProbePulseIndicator status="ok" latencyMs={providerLatencyMs} className="shrink-0" />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeProvider && !creatingNew && (
            <ToneButton
              variant="secondary"
              size="sm"
              loading={testingProvider}
              onClick={() => void handleTestProviderConnectivity()}
            >
              <Activity
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {locale === "zh-CN" ? "测速 / 测通" : "Test"}
            </ToneButton>
          )}
          <ToneStatefulButton
            variant="primary"
            size="sm"
            locale={toneLocale}
            status={saving ? "loading" : "idle"}
            idleIcon={
              <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            idleLabel={t("common.save")}
            loadingLabel={t("common.save")}
            onClick={() => void handleSave()}
          />
          {activeProvider && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={`${t("common.delete")} ${activeProvider.name || activeProvider.slug}`}
              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
              onClick={() => onRequestDelete(activeProvider)}
            >
              <Trash2 className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      </div>

      {providerTestResult && (
        <ToneCallout
          tone={providerTestResult.ok ? "success" : "warning"}
          title={null}
          locale={toneLocale}
        >
          {providerTestResult.ok
            ? locale === "zh-CN"
              ? `连通正常 · 响应 ${providerTestResult.latency_ms}ms · HTTP ${providerTestResult.status_code}${providerTestResult.models_sample.length > 0 ? ` · 发现 ${providerTestResult.models_sample.length} 个示例模型` : ""}`
              : `Reachable · ${providerTestResult.latency_ms}ms · HTTP ${providerTestResult.status_code}${providerTestResult.models_sample.length > 0 ? ` · ${providerTestResult.models_sample.length} sample models` : ""}`
            : providerTestResult.message ||
              (locale === "zh-CN" ? "连通测试失败" : "Connectivity test failed")}
        </ToneCallout>
      )}

      {activeProvider?.health_status === "unhealthy" && activeProvider.last_probe_error && (
        <ToneAlert
          tone="warning"
          title={
            activeProvider.last_probe_error === "credential_decrypt_failed"
              ? locale === "zh-CN"
                ? "API 密钥需要重新保存"
                : "API key needs to be re-entered"
              : locale === "zh-CN"
                ? "上次连通探测异常"
                : "Last connectivity probe failed"
          }
          locale={toneLocale}
        >
          {activeProvider.last_probe_error === "credential_decrypt_failed"
            ? locale === "zh-CN"
              ? "实例主密钥已更换，旧密文无法解密。请在下方重新填写 API Key 并保存，或移除该供应商。"
              : "The instance master key changed and the stored key can no longer be decrypted. Enter a new API key below and save, or remove this provider."
            : tOps("ops.settings.providers.lastProbeError", {
                error: activeProvider.last_probe_error,
              })}
        </ToneAlert>
      )}

      {saveError && (
        <ToneAlert
          tone="destructive"
          title={locale === "zh-CN" ? "操作未能完成" : "Action failed"}
          dismissible
          locale={toneLocale}
          onDismiss={() => {
            setSaveError(null);
            setLastFailedAction(null);
          }}
          action={
            conflictDetected ? (
              <ToneButton variant="secondary" size="xs" onClick={() => void onProvidersChanged()}>
                {t("fabric.gw.conflictReload")}
              </ToneButton>
            ) : lastFailedAction ? (
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() =>
                  void (lastFailedAction === "discover" ? handleOpenDiscover() : handleSave())
                }
              >
                {toneLocale === "zh" ? "重试" : "Retry"}
              </ToneButton>
            ) : undefined
          }
        >
          {saveError}
        </ToneAlert>
      )}

      {/* Core Form Fields */}
      <div className="grid gap-3.5 sm:grid-cols-12">
        <ToneField
          controlId="gw-name"
          label={t("settings.providers.name")}
          required
          className="sm:col-span-5"
        >
          <ToneInput
            id="gw-name"
            size="sm"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={handleCoreInputKeyDown}
            placeholder="OpenAI / DeepSeek"
          />
        </ToneField>

        <ToneField
          controlId="gw-protocol"
          label={t("settings.providers.protocol")}
          className="sm:col-span-4"
        >
          <ToneSelect
            id="gw-protocol"
            size="sm"
            value={draftProtocol}
            onValueChange={(val) => handleProtocolChange(val as GatewayProtocol)}
            options={PROTOCOL_OPTIONS}
            aria-label={t("settings.providers.protocol")}
          />
        </ToneField>

        <ToneField
          controlId="gw-currency"
          label={t("settings.providers.currency")}
          className="sm:col-span-3"
        >
          <ToneSelect
            id="gw-currency"
            size="sm"
            value={draftCurrency}
            onValueChange={setDraftCurrency}
            options={CURRENCY_OPTIONS}
            aria-label={t("settings.providers.currency")}
          />
        </ToneField>
      </div>

      {/* Base URL + live computed endpoint preview & conditional Anthropic /v1 guard */}
      <ToneField
        controlId="gw-base-url"
        label={t("settings.providers.baseUrl")}
        required
        description={
          endpointPreview.url || endpointPreview.anthropicTrailingV1Warning ? (
            <span className="flex min-w-0 flex-col gap-0.5">
              {endpointPreview.url && (
                <span className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:truncate">
                  {t("fabric.setup.endpointPreview", {
                    method: endpointPreview.method,
                    url: endpointPreview.url,
                  })}
                </span>
              )}
              {endpointPreview.anthropicTrailingV1Warning && (
                <span className="text-[var(--tone-warning)]">
                  {t("fabric.setup.anthropicV1Hint")}
                </span>
              )}
            </span>
          ) : undefined
        }
      >
        <ToneInput
          id="gw-base-url"
          size="sm"
          value={draftBaseUrl}
          onChange={(e) => setDraftBaseUrl(e.target.value)}
          onKeyDown={handleCoreInputKeyDown}
          className="font-mono"
        />
      </ToneField>

      {/* API Key (masked display + replace/clear + multi-key pool) */}
      {draftAuthMode !== "none" && (
        <ToneField
          controlId="gw-api-key"
          label={t("settings.providers.apiKey")}
          hint={
            (activeProvider?.api_key_masked && !clearApiKey) ||
            (activeProvider?.has_api_key && !clearApiKey) ? (
              <span className="inline-flex items-center gap-2">
                {activeProvider?.api_key_masked && !clearApiKey && (
                  <span className="tone-tabular inline-flex items-center gap-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <KeyRound
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {activeProvider.api_key_masked}
                    {activeProvider.key_count && activeProvider.key_count > 1
                      ? ` · ${t("fabric.gw.keyPoolCount", { count: activeProvider.key_count })}`
                      : ""}
                  </span>
                )}
                {activeProvider?.has_api_key && !clearApiKey && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setClearApiKey(true);
                      setDraftApiKey("");
                    }}
                  >
                    {t("fabric.gw.clearKey")}
                  </ToneButton>
                )}
              </span>
            ) : undefined
          }
        >
          <ToneInput
            id="gw-api-key"
            size="sm"
            type="password"
            togglePassword
            autoComplete="off"
            data-1p-ignore="true"
            data-lpignore="true"
            value={draftApiKey}
            onChange={(e) => {
              setDraftApiKey(e.target.value);
              if (clearApiKey && e.target.value) setClearApiKey(false);
            }}
            onKeyDown={handleCoreInputKeyDown}
            onPaste={(e) => {
              const raw = e.clipboardData?.getData("text") ?? "";
              const trimmed = raw.trim();
              const isStructured =
                raw.includes("\n") ||
                /^curl\s+/i.test(trimmed) ||
                (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
                /^(export\s+)?[A-Z0-9_]{3,}\s*=/m.test(trimmed);
              if (isStructured && shouldCallParsePaste(raw)) {
                e.preventDefault();
                const extracted = extractLocalApiKeyFromPaste(raw);
                setDraftApiKey(extracted ?? trimmed);
                void handleSmartPasteKey(raw);
              }
            }}
            placeholder={
              activeProvider
                ? t("fabric.gw.keyPoolPlaceholder")
                : t("fabric.gw.keyPoolNewPlaceholder")
            }
            className="font-mono"
          />
        </ToneField>
      )}

      {/* Local & Enabled Toggles */}
      <div className="flex flex-wrap items-center gap-6">
        <ToneSwitch
          tone="primary"
          checked={draftEnabled}
          onCheckedChange={setDraftEnabled}
          label={t("common.enabled")}
          locale={toneLocale}
        />
        <ToneSwitch
          tone="primary"
          checked={draftIsLocal}
          onCheckedChange={(checked) => {
            setDraftIsLocal(checked);
            if (checked && !draftApiKey && !activeProvider?.has_api_key) {
              setDraftAuthMode("none");
            }
          }}
          label={t("settings.providers.isLocal")}
          locale={toneLocale}
        />
      </div>

      <ToneSeparator />

      {/* Models Section: Discover, Add, Per-Row Probe, Test All (Concurrency 3), Keep Reachable */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              {t("fabric.gw.modelsTitle")}
            </h3>
            <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {draftModels.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              variant="secondary"
              size="xs"
              loading={discovering}
              onClick={() => void handleOpenDiscover()}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("fabric.gw.fetchModels")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="xs"
              className="tone-tabular"
              disabled={draftModels.length === 0}
              loading={batchProbing !== null}
              onClick={() => void handleTestAllModels()}
            >
              <Radio className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {batchProbing
                ? t("fabric.gw.testingAll", {
                    done: batchProbing.done,
                    total: batchProbing.total,
                  })
                : t("fabric.gw.testAll")}
            </ToneButton>
            {reachableCount > 0 && reachableCount < draftModels.length && (
              <ToneButton variant="ghost" size="xs" onClick={handleKeepReachableOnly}>
                <Filter
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("fabric.gw.keepReachable")}
              </ToneButton>
            )}
          </div>
        </div>

        {(matrixModels.length > 1 ||
          matrixModels.some((m) => m.status !== "idle" || m.latencyMs != null)) && (
          <div className="flex min-w-0 max-w-full items-center overflow-x-auto pb-0.5">
            <ModelMatrixStrip models={matrixModels} />
          </div>
        )}

        {/* Manual Add Model Row */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <ToneInput
              size="sm"
              value={manualModelInput}
              onChange={(e) => setManualModelInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  handleAddManualModel();
                }
              }}
              placeholder={t("fabric.gw.addModelPlaceholder")}
              aria-label={t("fabric.gw.addModelPlaceholder")}
              className="font-mono"
            />
          </div>
          <ToneButton
            variant="secondary"
            size="sm"
            className="w-full shrink-0 sm:w-auto"
            disabled={!manualModelInput.trim()}
            onClick={handleAddManualModel}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("common.add")}
          </ToneButton>
        </div>

        {draftModels.length > 0 && (
          <div className="tone-scrollbar max-h-64 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]">
            {draftModels.map((model) => {
              const probe = modelProbes[model.id];
              return (
                <div key={model.id} className="space-y-1 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                        {model.id}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {probe?.status === "testing" && <ProbePulseIndicator status="probing" />}
                      {probe?.status === "ok" && (
                        <ProbePulseIndicator status="ok" latencyMs={probe.latencyMs} />
                      )}
                      {probe?.status === "error" && <ProbePulseIndicator status="error" />}
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        disabled={probe?.status === "testing"}
                        onClick={() => void probeSingleModel(model.id)}
                      >
                        {probe?.status === "error"
                          ? toneLocale === "zh"
                            ? "重试"
                            : "Retry"
                          : t("fabric.gw.testModel")}
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        className="tone-touch-target"
                        aria-label={`${toneLocale === "zh" ? "移出" : "Remove"} ${model.id}`}
                        onClick={() =>
                          setDraftModels((prev) => prev.filter((m) => m.id !== model.id))
                        }
                      >
                        <X
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  </div>
                  {probe?.status === "error" && probe.message && (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-danger-ink)]">
                      {probe.message}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ToneSeparator />

      {/* Collapsible Advanced (N): Auth Mode, Headers, Request Options, Protocol Compat Flags */}
      <ToneCollapsible
        open={showAdvanced}
        onOpenChange={setShowAdvanced}
        trigger={
          advancedCount > 0
            ? t("fabric.gw.advancedCount", { count: advancedCount })
            : t("fabric.gw.advancedTitle")
        }
      >
        <div className="space-y-5 pt-2">
          {/* Auth Mode */}
          <ToneField controlId="gw-auth" label={t("fabric.gw.authMode")} className="max-w-xs">
            <ToneSelect
              id="gw-auth"
              size="sm"
              value={draftAuthMode}
              onValueChange={(val) => setDraftAuthMode(val as GatewayAuthMode)}
              options={authModeOptions}
              aria-label={t("fabric.gw.authMode")}
            />
          </ToneField>

          {/* Custom HTTP Headers */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {t("fabric.gw.headersTitle")}
              </span>
              <ToneButton
                variant="ghost"
                size="xs"
                onClick={() =>
                  setDraftHeaders((prev) => [
                    ...prev,
                    { id: `h-${Date.now()}`, key: "", value: "", masked: false },
                  ])
                }
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("fabric.gw.addHeader")}
              </ToneButton>
            </div>

            {initialHeaderKeys.length > 0 && (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {tOps("ops.settings.providers.maskedHeaderHint")}
              </p>
            )}

            {draftHeaders.map((row) => (
              <div
                key={row.id}
                className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 sm:grid sm:grid-cols-12 sm:items-center sm:bg-transparent sm:p-0"
              >
                <div className="sm:col-span-5">
                  <ToneInput
                    size="sm"
                    value={row.key}
                    onChange={(e) =>
                      setDraftHeaders((prev) =>
                        prev.map((r) =>
                          r.id === row.id ? { ...r, key: e.target.value, masked: false } : r,
                        ),
                      )
                    }
                    placeholder={t("fabric.gw.headerKeyPlaceholder")}
                    className="font-mono"
                  />
                </div>
                <div className="sm:col-span-6">
                  <ToneInput
                    size="sm"
                    value={row.value}
                    onChange={(e) =>
                      setDraftHeaders((prev) =>
                        prev.map((r) =>
                          r.id === row.id ? { ...r, value: e.target.value, masked: false } : r,
                        ),
                      )
                    }
                    placeholder={t("fabric.gw.headerValPlaceholder")}
                    className="font-mono"
                  />
                </div>
                <div className="flex justify-end sm:col-span-1">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="tone-touch-target"
                    aria-label={`${toneLocale === "zh" ? "移出请求头" : "Remove header"} ${row.key || ""}`.trim()}
                    onClick={() => {
                      if (row.key.trim() && initialHeaderKeys.includes(row.key.trim())) {
                        setRemovedHeaderKeys((prev) =>
                          prev.includes(row.key.trim()) ? prev : [...prev, row.key.trim()],
                        );
                      }
                      setDraftHeaders((prev) => prev.filter((r) => r.id !== row.id));
                    }}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </div>
              </div>
            ))}
          </div>

          {/* Request Options: Timeout & Retries */}
          <div className="space-y-2">
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("fabric.gw.requestOptionsTitle")}
            </span>
            <div className="grid gap-4 sm:grid-cols-2">
              <ToneField controlId="gw-timeout-ms" label={t("fabric.gw.timeoutMs")}>
                <div className="space-y-2">
                  <ToneNumberField
                    id="gw-timeout-ms"
                    size="sm"
                    layout="stacked"
                    min={1000}
                    max={300000}
                    step={1000}
                    value={draftTimeoutMs.trim() ? Number(draftTimeoutMs) : null}
                    onValueChange={(val) => setDraftTimeoutMs(val === null ? "" : String(val))}
                    placeholder="60000"
                    suffix="ms"
                    locale={toneLocale}
                  />
                  <ToneSlider
                    id="gw-timeout-ms-slider"
                    min={1000}
                    max={300000}
                    step={1000}
                    value={Math.min(
                      300000,
                      Math.max(
                        1000,
                        draftTimeoutMs.trim() && Number.isFinite(Number(draftTimeoutMs))
                          ? Number(draftTimeoutMs)
                          : 60000,
                      ),
                    )}
                    onValueChange={(val) => setDraftTimeoutMs(String(val))}
                    formatValue={(v) => `${Math.round(v / 1000)}s`}
                    showValue={false}
                    aria-label={t("fabric.gw.timeoutMs")}
                    locale={toneLocale}
                  />
                </div>
              </ToneField>
              <ToneField controlId="gw-max-retries" label={t("fabric.gw.maxRetries")}>
                <div className="space-y-2">
                  <ToneNumberField
                    id="gw-max-retries"
                    size="sm"
                    layout="stacked"
                    min={0}
                    max={5}
                    step={1}
                    value={draftMaxRetries.trim() ? Number(draftMaxRetries) : null}
                    onValueChange={(val) => setDraftMaxRetries(val === null ? "" : String(val))}
                    placeholder="2"
                    locale={toneLocale}
                  />
                  <ToneSlider
                    id="gw-max-retries-slider"
                    min={0}
                    max={5}
                    step={1}
                    marks={[0, 1, 2, 3, 4, 5]}
                    value={Math.min(
                      5,
                      Math.max(
                        0,
                        draftMaxRetries.trim() && Number.isFinite(Number(draftMaxRetries))
                          ? Number(draftMaxRetries)
                          : 2,
                      ),
                    )}
                    onValueChange={(val) => setDraftMaxRetries(String(val))}
                    showValue={false}
                    aria-label={t("fabric.gw.maxRetries")}
                    locale={toneLocale}
                  />
                </div>
              </ToneField>
            </div>
          </div>

          {/* Protocol-Filtered Compat Flags */}
          {protocolCompatSpecs.length > 0 && (
            <div className="space-y-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {t("fabric.gw.compatTitle", { protocol: draftProtocol })}
              </span>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {protocolCompatSpecs.map((spec) => {
                  const label = locale === "zh-CN" ? spec.labelZh : spec.labelEn;
                  if (spec.type === "select" && spec.options) {
                    const cur =
                      typeof draftCompatFlags[spec.key] === "string"
                        ? (draftCompatFlags[spec.key] as string)
                        : "";
                    return (
                      <ToneField key={spec.key} controlId={`compat-${spec.key}`} label={label}>
                        <ToneSelect
                          id={`compat-${spec.key}`}
                          size="sm"
                          value={cur}
                          onValueChange={(val) =>
                            setDraftCompatFlags((prev) => {
                              const next = { ...prev };
                              if (!val) delete next[spec.key];
                              else next[spec.key] = val;
                              return next;
                            })
                          }
                          options={[
                            { value: "", label: toneLocale === "zh" ? "默认" : "Default" },
                            ...spec.options.map((o) => ({ value: o, label: o })),
                          ]}
                          aria-label={label}
                        />
                      </ToneField>
                    );
                  }
                  const checked = Boolean(draftCompatFlags[spec.key]);
                  return (
                    <ToneSwitch
                      key={spec.key}
                      tone="primary"
                      checked={checked}
                      onCheckedChange={(val) =>
                        setDraftCompatFlags((prev) => {
                          const next = { ...prev };
                          if (!val) delete next[spec.key];
                          else next[spec.key] = true;
                          return next;
                        })
                      }
                      label={label}
                      locale={toneLocale}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </ToneCollapsible>

      {/* Fetch Models Batch Picker Dialog */}
      <ToneDialog
        open={discoverDialogOpen}
        onClose={() => setDiscoverDialogOpen(false)}
        title={t("fabric.gw.fetchDialogTitle")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" onClick={() => setDiscoverDialogOpen(false)}>
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              className="tone-tabular"
              disabled={selectedCandidateIds.size === 0}
              onClick={handleApplyDiscoveredSelection}
            >
              <Check className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("fabric.gw.addSelected", { count: selectedCandidateIds.size })}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[180px] flex-1">
              <ToneInputGroup size="sm">
                <ToneInputGroupAddon align="inline-start">
                  <Search
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneInputGroupAddon>
                <ToneInput
                  size="sm"
                  value={discoverFilter}
                  onChange={(e) => setDiscoverFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
                      e.preventDefault();
                    }
                  }}
                  placeholder={t("fabric.gw.fetchSearchPlaceholder")}
                  aria-label={t("fabric.gw.fetchSearchPlaceholder")}
                />
                {discoverFilter.trim() && (
                  <ToneInputGroupAddon align="inline-end" className="px-1.5">
                    <ToneInputGroupText className="tone-tabular px-1 text-[length:var(--tone-text-xs)]">
                      {filteredCandidates.length}
                    </ToneInputGroupText>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className="h-6 w-6"
                      aria-label={toneLocale === "zh" ? "清除筛选" : "Clear filter"}
                      onClick={() => setDiscoverFilter("")}
                    >
                      <X
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </ToneInputGroupAddon>
                )}
              </ToneInputGroup>
            </div>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => setSelectedCandidateIds(new Set(filteredCandidates.map((m) => m.id)))}
            >
              {t("fabric.gw.selectAll")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => setSelectedCandidateIds(new Set())}
            >
              {t("fabric.gw.clearSelection")}
            </ToneButton>
          </div>

          <div className="tone-scrollbar max-h-72 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]">
            {filteredCandidates.length === 0 ? (
              <p className="px-3 py-6 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("fabric.catalog.empty")}
              </p>
            ) : (
              filteredCandidates.map((model) => {
                const checked = selectedCandidateIds.has(model.id);
                return (
                  <div key={model.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <ToneCheckbox
                        checked={checked}
                        onCheckedChange={(val) =>
                          setSelectedCandidateIds((prev) => {
                            const next = new Set(prev);
                            if (val) next.add(model.id);
                            else next.delete(model.id);
                            return next;
                          })
                        }
                        label={model.id}
                        labelClassName="break-all font-mono text-[length:var(--tone-text-xs)]"
                        locale={toneLocale}
                      />
                    </div>
                    {model.context_window ? (
                      <span className="shrink-0 font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {Math.round(model.context_window / 1000)}k
                      </span>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </ToneDialog>
    </div>
  );
}
