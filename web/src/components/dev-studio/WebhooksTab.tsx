import { KeyRound, Plus, RefreshCw, RotateCcw, Send, Trash2, Webhook } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import {
  apiWorkflowsStudio,
  type WebhookDeliveryItem,
  type WebhookEndpointItem,
} from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { pickLocalized, useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";

const SUBSCRIBABLE_EVENTS = [
  { id: "workflow.run.succeeded", zh: "自动流程执行成功", en: "Workflow Run Succeeded" },
  { id: "workflow.run.failed", zh: "自动流程执行失败", en: "Workflow Run Failed" },
  { id: "base.record.upserted", zh: "业务表记录新增/更新", en: "Table Record Upserted" },
  { id: "vfs.file.upserted", zh: "知识库文档写入", en: "VFS Document Upserted" },
  { id: "ext.meetings.enhanced", zh: "会议纪要 AI 增强完成", en: "Meeting AI Enhanced" },
  { id: "approval.decided", zh: "人工审批决议完成", en: "Approval Decided" },
];

export function WebhooksTab() {
  const { toneLocale, t } = useI18n();

  const [endpoints, setEndpoints] = useState<WebhookEndpointItem[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryItem[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadedKey, setLoadedKey] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const [dirFilter, setDirFilter] = useState<"all" | "outbound" | "inbound">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "succeeded" | "failed">("all");
  const loading = loadedKey !== `${dirFilter}:${statusFilter}:${reloadTick}`;

  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [epName, setEpName] = useState("");
  const [epUrl, setEpUrl] = useState("");
  const [epDesc, setEpDesc] = useState("");
  const [epEvents, setEpEvents] = useState<string[]>([
    "workflow.run.succeeded",
    "base.record.upserted",
  ]);

  const [revealedSecret, setRevealedSecret] = useState<{ name: string; secret: string } | null>(
    null,
  );
  const [deleteTarget, setDeleteTarget] = useState<WebhookEndpointItem | null>(null);
  const [selectedDelivery, setSelectedDelivery] = useState<WebhookDeliveryItem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAll = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const key = `${dirFilter}:${statusFilter}:${reloadTick}`;
    void Promise.all([
      apiWorkflowsStudio.listWebhookEndpoints(),
      apiWorkflowsStudio.listWebhookDeliveries({
        direction: dirFilter === "all" ? undefined : dirFilter,
        status: statusFilter === "all" ? undefined : statusFilter,
        limit: 50,
      }),
    ])
      .then(([epRes, delRes]) => {
        if (!active) return;
        setEndpoints(epRes.items || []);
        setDeliveries(delRes.items || []);
        setLoadError(null);
      })
      .catch((err) => {
        if (active) setLoadError(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [dirFilter, statusFilter, reloadTick, t]);

  const handleCreate = async () => {
    if (!epName.trim() || !epUrl.trim()) return;
    setCreating(true);
    try {
      const created = await apiWorkflowsStudio.createWebhookEndpoint({
        name: epName.trim(),
        url: epUrl.trim(),
        description: epDesc.trim(),
        events: epEvents,
        enabled: true,
      });
      if (created.signing_secret) {
        setRevealedSecret({ name: created.name, secret: created.signing_secret });
      }
      setCreateOpen(false);
      setEpName("");
      setEpUrl("");
      setEpDesc("");
      toneToast.success(t("devStudio.webhooks.webhookEndpointCreated"));
      await loadAll();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setCreating(false);
    }
  };

  const handleToggleEndpoint = async (ep: WebhookEndpointItem, enabled: boolean) => {
    try {
      await apiWorkflowsStudio.updateWebhookEndpoint(ep.id, { enabled });
      setEndpoints((prev) => prev.map((x) => (x.id === ep.id ? { ...x, enabled } : x)));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    }
  };

  const handleTest = async (ep: WebhookEndpointItem) => {
    setBusyId(ep.id);
    try {
      const del = await apiWorkflowsStudio.testWebhookEndpoint(ep.id, {
        ping: true,
        source: "fdbase-dev-portal",
      });
      toneToast.success(
        t("devStudio.webhooks.testPingReturnedHttpMs", {
          response_status: del.response_status,
          duration_ms: del.duration_ms,
        }),
      );
      await loadAll();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRotateSecret = async (ep: WebhookEndpointItem) => {
    setBusyId(ep.id);
    try {
      const res = await apiWorkflowsStudio.rotateWebhookEndpointSecret(ep.id);
      if (res.signing_secret) {
        setRevealedSecret({ name: ep.name, secret: res.signing_secret });
      }
      toneToast.success(t("devStudio.webhooks.signingSecretRotated"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReplay = async (del: WebhookDeliveryItem) => {
    setBusyId(del.id);
    try {
      const replayed = await apiWorkflowsStudio.replayWebhookDelivery(del.id);
      toneToast.success(
        t("devStudio.webhooks.replayedHttpMs", {
          response_status: replayed.response_status,
          duration_ms: replayed.duration_ms,
        }),
      );
      await loadAll();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await apiWorkflowsStudio.deleteWebhookEndpoint(deleteTarget.id);
      setDeleteTarget(null);
      toneToast.success(t("devStudio.webhooks.webhookEndpointDeleted"));
      await loadAll();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    }
  };

  return (
    <div className="min-w-0 max-w-full space-y-5">
      {loadError && (
        <ToneAlert
          tone="destructive"
          title={t("devStudio.webhooks.failedToLoadWebhooks")}
          dismissible
          onDismiss={() => setLoadError(null)}
          action={
            <ToneButton size="xs" variant="secondary" onClick={loadAll}>
              {t("devStudio.webhooks.retry")}
            </ToneButton>
          }
        >
          {loadError}
        </ToneAlert>
      )}
      {revealedSecret && (
        <ToneAlert
          tone="warning"
          title={t("devStudio.webhooks.signingSecretForShownOnce", { name: revealedSecret.name })}
        >
          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
            <code className="max-w-full break-all rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tone-ink)]">
              {revealedSecret.secret}
            </code>
            <ToneCopyButton value={revealedSecret.secret} />
            <ToneButton size="sm" variant="ghost" onClick={() => setRevealedSecret(null)}>
              {t("devStudio.webhooks.dismiss")}
            </ToneButton>
          </div>
        </ToneAlert>
      )}

      {/* Outbound Webhook Endpoints */}
      <ToneCard className="min-w-0">
        <ToneCardHeader className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <ToneCardTitle className="flex items-center gap-2 text-sm">
              <Webhook
                className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                strokeWidth={TONE_ICON_STROKE}
              />
              {t("devStudio.webhooks.outboundWebhookEndpoints")}
            </ToneCardTitle>
            <p className="mt-0.5 text-sm text-[var(--tone-ink-muted)]">
              {t("devStudio.webhooks.signedWithXFdbaseSignature")}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <ToneButton
              size="icon-sm"
              variant="secondary"
              className="tone-touch-target"
              loading={loading}
              onClick={loadAll}
              aria-label={t("devStudio.webhooks.refresh")}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
            </ToneButton>
            <ToneButton
              size="sm"
              variant={endpoints.length > 0 ? "primary" : "secondary"}
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              {t("devStudio.webhooks.newEndpoint")}
            </ToneButton>
          </div>
        </ToneCardHeader>

        <ToneCardContent>
          {loading && endpoints.length === 0 ? (
            <ToneSkeleton className="h-24 rounded-[var(--tone-radius-md)]" />
          ) : endpoints.length === 0 ? (
            <ToneEmptyState
              icon={<Webhook className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} />}
              title={t("devStudio.webhooks.noOutboundWebhookEndpoints")}
              description={t("devStudio.webhooks.registerAnEndpointUrlTo")}
              action={
                <ToneButton size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="mr-1.5 h-3.5 w-3.5" />
                  {t("devStudio.webhooks.addEndpoint")}
                </ToneButton>
              }
            />
          ) : (
            <ToneAnimatedList className="space-y-2.5">
              {endpoints.map((ep) => (
                <ToneAnimatedItem key={ep.id}>
                  <div className="flex flex-col gap-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--tone-ink)]">
                          {ep.name}
                        </span>
                        <ToneBadge tone={ep.enabled ? "success" : "neutral"}>
                          {ep.enabled
                            ? t("devStudio.webhooks.active")
                            : t("devStudio.webhooks.disabled")}
                        </ToneBadge>
                      </div>
                      <p className="truncate font-mono text-sm text-[var(--tone-ink-muted)]">
                        {ep.url}
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {(ep.events || []).map((ev) => (
                          <ToneBadge key={ev} tone="info" className="font-mono text-xs">
                            {ev}
                          </ToneBadge>
                        ))}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <ToneSwitch
                        checked={ep.enabled}
                        onCheckedChange={(v) => handleToggleEndpoint(ep, v)}
                      />
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        onClick={() => handleTest(ep)}
                        disabled={busyId === ep.id}
                      >
                        <Send className="mr-1 h-3 w-3" />
                        {t("devStudio.webhooks.testPing")}
                      </ToneButton>
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        onClick={() => handleRotateSecret(ep)}
                        disabled={busyId === ep.id}
                      >
                        <KeyRound className="mr-1 h-3 w-3" />
                        {t("devStudio.webhooks.rotate")}
                      </ToneButton>
                      <ToneButton
                        size="icon-sm"
                        variant="ghost"
                        className="tone-touch-target"
                        onClick={() => setDeleteTarget(ep)}
                        aria-label={t("devStudio.webhooks.delete")}
                      >
                        <Trash2
                          className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                          strokeWidth={TONE_ICON_STROKE}
                        />
                      </ToneButton>
                    </div>
                  </div>
                </ToneAnimatedItem>
              ))}
            </ToneAnimatedList>
          )}
        </ToneCardContent>
      </ToneCard>

      {/* Unified Delivery Audit Log (Inbound + Outbound) */}
      <ToneCard className="min-w-0">
        <ToneCardHeader className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0">
            <ToneCardTitle className="text-sm">
              {t("devStudio.webhooks.deliveryAuditLogReplay")}
            </ToneCardTitle>
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
              <ToneSegmentedControl
                size="sm"
                locale={toneLocale}
                aria-label={t("devStudio.webhooks.filterByDirection")}
                value={dirFilter}
                onChange={setDirFilter}
                className="max-w-full"
                options={[
                  { value: "all", label: t("devStudio.webhooks.all") },
                  { value: "outbound", label: t("devStudio.webhooks.outbound") },
                  { value: "inbound", label: t("devStudio.webhooks.inbound") },
                ]}
              />
            </div>
            <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
              <ToneSegmentedControl
                size="sm"
                locale={toneLocale}
                aria-label={t("devStudio.webhooks.filterByStatus")}
                value={statusFilter}
                onChange={setStatusFilter}
                className="max-w-full"
                options={[
                  { value: "all", label: t("devStudio.webhooks.anyStatus") },
                  { value: "succeeded", label: t("devStudio.webhooks.succeeded") },
                  { value: "failed", label: t("devStudio.webhooks.failed") },
                ]}
              />
            </div>
          </div>
        </ToneCardHeader>
        <ToneCardContent>
          {deliveries.length === 0 ? (
            <ToneEmptyState
              compact
              illustration="inbox"
              title={t("devStudio.webhooks.noWebhookDeliveriesRecordedYet")}
              description={t("devStudio.webhooks.clickTestPingOnAn")}
            />
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <ToneTable className="min-w-[680px]">
                <ToneTableHeader>
                  <ToneTableRow>
                    <ToneTableHead>{t("devStudio.webhooks.dirStatus")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.webhooks.eventTarget")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.webhooks.httpLatency")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.webhooks.timestamp")}</ToneTableHead>
                    <ToneTableHead className="text-right">
                      {t("devStudio.webhooks.actions")}
                    </ToneTableHead>
                  </ToneTableRow>
                </ToneTableHeader>
                <ToneTableBody>
                  {deliveries.map((del) => (
                    <ToneTableRow key={del.id}>
                      <ToneTableCell>
                        <div className="flex items-center gap-1">
                          <ToneBadge
                            tone={del.direction === "inbound" ? "info" : "neutral"}
                            className="text-xs"
                          >
                            {del.direction}
                          </ToneBadge>
                          <ToneBadge
                            tone={del.status === "succeeded" ? "success" : "destructive"}
                            className="text-xs"
                          >
                            {del.status}
                          </ToneBadge>
                        </div>
                      </ToneTableCell>
                      <ToneTableCell>
                        <div className="font-mono text-xs font-medium text-[var(--tone-ink)]">
                          {del.event_type}
                        </div>
                        <div className="max-w-xs truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                          {del.target_url}
                        </div>
                      </ToneTableCell>
                      <ToneTableCell className="tone-tabular font-mono text-xs">
                        HTTP {del.response_status || 0} · {del.duration_ms}ms
                      </ToneTableCell>
                      <ToneTableCell className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                        {new Date(del.created_at).toLocaleString()}
                      </ToneTableCell>
                      <ToneTableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            onClick={() => setSelectedDelivery(del)}
                          >
                            {t("devStudio.webhooks.inspect")}
                          </ToneButton>
                          {del.direction === "outbound" && del.endpoint_id && (
                            <ToneButton
                              size="sm"
                              variant="secondary"
                              onClick={() => handleReplay(del)}
                              disabled={busyId === del.id}
                            >
                              <RotateCcw className="mr-1 h-3 w-3" />
                              {t("devStudio.webhooks.replay")}
                            </ToneButton>
                          )}
                        </div>
                      </ToneTableCell>
                    </ToneTableRow>
                  ))}
                </ToneTableBody>
              </ToneTable>
            </div>
          )}
        </ToneCardContent>
      </ToneCard>

      {/* Create Endpoint Dialog */}
      <ToneDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        maxWidth="md"
        locale={toneLocale}
        title={t("devStudio.webhooks.createOutboundWebhookEndpoint")}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" onClick={() => setCreateOpen(false)}>
              {t("devStudio.webhooks.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              onClick={handleCreate}
              disabled={creating || !epName.trim() || !epUrl.trim()}
            >
              {creating ? t("devStudio.webhooks.creating") : t("devStudio.webhooks.createEndpoint")}
            </ToneButton>
          </>
        }
      >
        <div className="min-w-0 space-y-3.5">
          <div className="space-y-1">
            <ToneLabel>{t("devStudio.webhooks.name")}</ToneLabel>
            <ToneInput
              value={epName}
              onChange={(e) => setEpName(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creating && epName.trim() && epUrl.trim()) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              placeholder={t("devStudio.webhooks.eGErpSyncReceiver")}
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("devStudio.webhooks.destinationUrl")}</ToneLabel>
            <ToneInput
              value={epUrl}
              onChange={(e) => setEpUrl(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creating && epName.trim() && epUrl.trim()) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              placeholder="https://api.example.com/webhooks/fdbase"
              className="font-mono sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("devStudio.webhooks.subscribedEvents")}</ToneLabel>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {SUBSCRIBABLE_EVENTS.map((ev) => {
                const checked = epEvents.includes(ev.id);
                return (
                  <label
                    key={ev.id}
                    className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 text-xs transition-colors hover:bg-[var(--tone-bg-hover)]"
                  >
                    <ToneCheckbox
                      checked={checked}
                      onCheckedChange={() =>
                        setEpEvents((prev) =>
                          prev.includes(ev.id) ? prev.filter((x) => x !== ev.id) : [...prev, ev.id],
                        )
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-xs">{ev.id}</div>
                      <div className="text-xs text-[var(--tone-ink-muted)]">
                        {pickLocalized(toneLocale, ev.zh, ev.en)}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      </ToneDialog>

      {/* Delivery Detail Inspector Dialog */}
      <ToneDialog
        open={Boolean(selectedDelivery)}
        onClose={() => setSelectedDelivery(null)}
        maxWidth="lg"
        locale={toneLocale}
        title={t("devStudio.webhooks.webhookDeliveryDetails")}
      >
        {selectedDelivery && (
          <div className="min-w-0 max-w-full space-y-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <ToneBadge tone={selectedDelivery.status === "succeeded" ? "success" : "destructive"}>
                HTTP {selectedDelivery.response_status} · {selectedDelivery.status}
              </ToneBadge>
              <span className="tone-tabular font-mono text-[var(--tone-ink-muted)]">
                {selectedDelivery.duration_ms} ms
              </span>
              <span className="break-all font-mono text-[var(--tone-ink-muted)]">
                {selectedDelivery.event_type}
              </span>
            </div>
            {selectedDelivery.error && (
              <ToneAlert
                tone="destructive"
                title={t("devStudio.webhooks.deliveryFailed")}
                action={
                  selectedDelivery.direction === "outbound" && selectedDelivery.endpoint_id ? (
                    <ToneButton
                      size="xs"
                      variant="secondary"
                      onClick={() => handleReplay(selectedDelivery)}
                      disabled={busyId === selectedDelivery.id}
                    >
                      {t("devStudio.webhooks.replay")}
                    </ToneButton>
                  ) : undefined
                }
              >
                {selectedDelivery.error}
              </ToneAlert>
            )}
            <ToneCodeBlock
              title={t("devStudio.webhooks.requestHeaders")}
              language="json"
              code={JSON.stringify(selectedDelivery.request_headers || {}, null, 2)}
              showLineNumbers={false}
              showWrapToggle={false}
              maxHeight={128}
              locale={toneLocale}
              className="min-w-0 max-w-full"
            />
            <ToneCodeBlock
              title={t("devStudio.webhooks.requestBodyPreview")}
              language="json"
              code={selectedDelivery.request_body_preview || "(empty)"}
              showLineNumbers={false}
              maxHeight={152}
              locale={toneLocale}
              className="min-w-0 max-w-full"
            />
            <ToneCodeBlock
              title={t("devStudio.webhooks.responseBodyPreview")}
              language="json"
              code={selectedDelivery.response_body_preview || "(empty)"}
              showLineNumbers={false}
              maxHeight={152}
              locale={toneLocale}
              className="min-w-0 max-w-full"
            />
          </div>
        )}
      </ToneDialog>

      <ToneConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={t("devStudio.webhooks.deleteWebhookEndpoint")}
        message={deleteTarget ? deleteTarget.url : ""}
        confirmLabel={t("devStudio.webhooks.delete2")}
        destructive
        locale={toneLocale}
        onConfirm={handleDelete}
      />
    </div>
  );
}
