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
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";

export interface SpacesConnectorsTabProps {
  spaceSlug: string;
  onCountChange?: (count: number) => void;
}

function statusLabel(status: string, isZh: boolean): string {
  switch (status) {
    case "ready":
      return isZh ? "已就绪" : "Ready";
    case "syncing":
      return isZh ? "同步中" : "Syncing";
    case "reauth_required":
      return isZh ? "需重新授权" : "Re-auth Required";
    case "paused":
      return isZh ? "已暂停" : "Paused";
    case "error":
      return isZh ? "同步异常" : "Error";
    default:
      return isZh ? "待同步" : "Pending";
  }
}

function syncModeLabel(mode: KBConnectorSyncMode, isZh: boolean): string {
  if (mode === "federated_live") {
    return isZh ? "实时联邦查询" : "Federated Live";
  }
  return isZh ? "镜像索引" : "Mirror Index";
}

function aclModeLabel(mode: KBConnectorACLMirrorMode, isZh: boolean): string {
  if (mode === "space_only") {
    return isZh ? "仅空间权限" : "Space Grants Only";
  }
  if (mode === "strict_external") {
    return isZh ? "严格外部权限" : "Strict External ACL";
  }
  return isZh ? "空间与外部交集" : "Space ∩ External ACL";
}

export function SpacesConnectorsTab({ spaceSlug, onCountChange }: SpacesConnectorsTabProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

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
      const baseLabel = isZh ? preset.labelZh : preset.labelEn;
      opts.push({
        value: preset.pluginSlug,
        label: isOnline ? `${baseLabel} (${isZh ? "在线" : "Online"})` : baseLabel,
      });
    }
    for (const item of available) {
      if (seen.has(item.plugin_slug)) continue;
      const localizedName = (isZh ? item.name?.["zh-CN"] : item.name?.en) || item.plugin_slug;
      opts.push({
        value: item.plugin_slug,
        label: localizedName,
      });
    }
    return opts;
  }, [available, isZh]);

  const syncModeOptions = useMemo<ToneSelectOption[]>(
    () => [
      { value: "mirror_index", label: isZh ? "镜像索引（推荐）" : "Mirror Index (Recommended)" },
      { value: "federated_live", label: isZh ? "实时联邦查询（不落盘）" : "Federated Live" },
    ],
    [isZh],
  );

  const aclModeOptions = useMemo<ToneSelectOption[]>(
    () => [
      {
        value: "intersection",
        label: isZh ? "空间与外部权限交集（默认）" : "Space ∩ External ACL",
      },
      { value: "strict_external", label: isZh ? "严格外部文档权限" : "Strict External ACL" },
      { value: "space_only", label: isZh ? "仅按空间成员权限" : "Space Grants Only" },
    ],
    [isZh],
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
      setCreateError(
        isZh
          ? "请填写连接名称和外部知识库根标识。"
          : "Please enter a connector name and root reference.",
      );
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
      toneToast.success(isZh ? "外部知识库连接器已绑定" : "External KB connector bound");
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
        isZh
          ? `增量同步完成：更新 ${run.stats.upserted} 篇，清理 ${run.stats.deleted} 篇`
          : `Sync finished: ${run.stats.upserted} upserted, ${run.stats.deleted} deleted`,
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
        toneToast.warning(
          isZh
            ? "外部凭据已失效，请重新授权更新密钥"
            : "Credentials expired; re-authorization required",
        );
      } else if (res.ok) {
        toneToast.success(isZh ? "连接器凭据与连通性正常" : "Connector health probe passed");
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
      toneToast.success(isZh ? "连接器绑定已移除" : "Connector binding removed");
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
            ? isZh
              ? `同步成功（更新 ${run.stats.upserted} / 删除 ${run.stats.deleted}）`
              : `Succeeded (${run.stats.upserted} upserted, ${run.stats.deleted} deleted)`
            : isZh
              ? `同步状态：${run.status}`
              : `Status: ${run.status}`,
        detail: run.error || undefined,
        time: new Date(run.started_at).toLocaleString(),
        tone:
          run.status === "succeeded" ? "success" : run.status === "failed" ? "destructive" : "info",
      })),
    [isZh, syncRuns],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {isZh
              ? "连接飞书文档、Notion、Confluence 等外部企业知识库，自动同步增量内容并继承文档级权限。"
              : "Connect Feishu Docs, Notion, and Confluence with incremental delta sync and document-level ACL mirroring."}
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
            {isZh ? "刷新" : "Refresh"}
          </ToneButton>
          <ToneButton variant="primary" size="xs" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "绑定知识库" : "Connect KB"}
          </ToneButton>
        </div>
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={isZh ? "连接器操作失败" : "Connector action failed"}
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
          title={isZh ? "尚未绑定外部企业知识库" : "No external KB connectors yet"}
          description={
            isZh
              ? "支持飞书云文档、Notion 与 Confluence 连接器，凭据由安全密钥库加密托管。"
              : "Bind Feishu Docs, Notion, or Confluence with encrypted Vault credentials."
          }
          action={
            <ToneButton variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
              <PlugZap className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {isZh ? "立即绑定" : "Bind Connector"}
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
                        {statusLabel(item.status, isZh)}
                      </ToneBadge>
                      {item.has_credentials && (
                        <ToneBadge tone="neutral" size="sm">
                          <ShieldCheck
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {isZh ? "密钥已托管" : "Vault Secured"}
                        </ToneBadge>
                      )}
                    </div>
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {preset ? (isZh ? preset.labelZh : preset.labelEn) : item.plugin_slug}
                      {" · "}
                      {syncModeLabel(item.sync_mode, isZh)}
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
                      {isZh ? "增量同步" : "Sync Delta"}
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
                      {isZh ? "探活" : "Probe"}
                    </ToneButton>
                    <ToneButton variant="ghost" size="xs" onClick={() => void handleOpenRuns(item)}>
                      <History
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isZh ? "记录" : "Runs"}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className="tone-touch-target"
                      onClick={() => setPendingDelete(item)}
                      aria-label={isZh ? "删除连接器" : "Delete connector"}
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
                    {isZh ? "权限策略：" : "ACL: "}
                    {aclModeLabel(item.acl_mirror_mode, isZh)}
                  </span>
                  {item.last_synced_at && (
                    <span className="tone-tabular">
                      {isZh ? "最近同步：" : "Last synced: "}
                      {new Date(item.last_synced_at).toLocaleString()}
                    </span>
                  )}
                </div>

                {probe && (
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {probe.message || (probe.ok ? (isZh ? "连接正常" : "Healthy") : "")}
                  </p>
                )}

                {item.last_error && (
                  <ToneAlert tone="warning" title={isZh ? "最近提示" : "Last notice"}>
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
        title={isZh ? "绑定外部企业知识库" : "Bind External Knowledge Base"}
        description={
          isZh
            ? "凭据将直接加密存入安全密钥库，不在界面或日志中明文回显。"
            : "Secrets are encrypted in the Vault and never echoed back to the UI."
        }
        footer={
          <div className="flex items-center justify-end gap-2">
            <ToneButton variant="ghost" size="sm" onClick={() => setCreateOpen(false)}>
              {isZh ? "取消" : "Cancel"}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creating}
              onClick={() => void handleCreate()}
            >
              {isZh ? "确认绑定" : "Save Binding"}
            </ToneButton>
          </div>
        }
      >
        <div className="space-y-3">
          {createError && (
            <ToneAlert tone="destructive" title={isZh ? "保存失败" : "Save failed"}>
              {createError}
            </ToneAlert>
          )}

          <div className="space-y-1.5">
            <ToneLabel>{isZh ? "连接器类型" : "Connector"}</ToneLabel>
            <ToneSelect
              value={pluginSlug}
              onValueChange={handleSelectPlugin}
              options={connectorOptions}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{isZh ? "显示名称" : "Display Name"}</ToneLabel>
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
              placeholder={isZh ? "例如：研发中心飞书知识库" : "e.g. Engineering Wiki"}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{isZh ? "外部空间 / 根标识" : "Root Space / Page Ref"}</ToneLabel>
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
                  ? isZh
                    ? activePreset.rootPlaceholderZh
                    : activePreset.rootPlaceholderEn
                  : "root_ref"
              }
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel>
              {activePreset
                ? isZh
                  ? activePreset.secretLabelZh
                  : activePreset.secretLabelEn
                : isZh
                  ? "访问密钥"
                  : "API Token"}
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
              placeholder={isZh ? "输入密钥（加密存储）" : "Enter secret token (encrypted at rest)"}
            />
          </div>

          <ToneCollapsible
            trigger={
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "高级选项（同步模式、权限策略与出网域名白名单）"
                  : "Advanced (Sync Mode, ACL & Egress Domains)"}
              </span>
            }
          >
            <div className="mt-2 space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3">
              {(pluginSlug === "ext-conn-feishu-docs" || pluginSlug === "ext-conn-confluence") && (
                <div className="space-y-1.5">
                  <ToneLabel>
                    {pluginSlug === "ext-conn-feishu-docs"
                      ? isZh
                        ? "飞书 App ID"
                        : "Feishu App ID"
                      : isZh
                        ? "Atlassian 邮箱"
                        : "Atlassian Account Email"}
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
                  <ToneLabel>{isZh ? "Confluence 站点地址" : "Confluence Base URL"}</ToneLabel>
                  <ToneInput
                    value={baseUrlInput}
                    onChange={(e) => setBaseUrlInput(e.target.value)}
                    placeholder="https://your-org.atlassian.net/wiki"
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <ToneLabel>{isZh ? "同步消费模式" : "Consumption Mode"}</ToneLabel>
                <ToneSelect
                  value={syncMode}
                  onValueChange={(v) => setSyncMode(v as KBConnectorSyncMode)}
                  options={syncModeOptions}
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{isZh ? "权限镜像模式" : "ACL Mirror Mode"}</ToneLabel>
                <ToneSelect
                  value={aclMode}
                  onValueChange={(v) => setAclMode(v as KBConnectorACLMirrorMode)}
                  options={aclModeOptions}
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>
                  {isZh ? "定时同步表达式（可选）" : "Schedule Cron (Optional)"}
                </ToneLabel>
                <ToneInput
                  value={scheduleCron}
                  onChange={(e) => setScheduleCron(e.target.value)}
                  placeholder="*/30 * * * *"
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{isZh ? "允许访问的域名白名单" : "Allowed Egress Domains"}</ToneLabel>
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
            ? isZh
              ? `同步记录 · ${runsBinding.name}`
              : `Sync Runs · ${runsBinding.name}`
            : isZh
              ? "同步记录"
              : "Sync Runs"
        }
      >
        {loadingRuns ? (
          <ToneSkeleton variant="text" lines={4} />
        ) : syncRuns.length === 0 ? (
          <ToneEmptyState
            title={isZh ? "暂无同步记录" : "No sync runs yet"}
            description={
              isZh
                ? "点击“增量同步”即可触发首次增量拉取。"
                : "Trigger Sync Delta to record the first run."
            }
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
        title={isZh ? "确认移除外部知识库绑定？" : "Remove KB connector binding?"}
        message={
          isZh
            ? "移除后将停止增量同步，已同步的历史空间文件不受影响。"
            : "Incremental sync will stop; previously created workspace files remain intact."
        }
        confirmLabel={isZh ? "移除" : "Remove"}
        cancelLabel={isZh ? "取消" : "Cancel"}
        destructive
        loading={deleting}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
