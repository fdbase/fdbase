import {
  CalendarCheck2,
  Clock,
  KeyRound,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  Webhook,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  apiWorkflowsStudio,
  type RotateWorkflowWebhookResult,
  type WorkflowEventCatalogItem,
} from "@/lib/api-workflows-studio";
import type { TableSummary, WorkflowSchedulePreviewOccurrence, WorkflowTriggerType } from "@/types";

import type { WorkflowDraft } from "./workflow-types";

const TIMEZONE_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai (UTC+8)" },
  { value: "UTC", label: "UTC" },
  { value: "America/New_York", label: "America/New_York (ET)" },
  { value: "America/Los_Angeles", label: "America/Los_Angeles (PT)" },
  { value: "Europe/London", label: "Europe/London (GMT/BST)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (JST)" },
  { value: "Asia/Singapore", label: "Asia/Singapore (SGT)" },
];

const HOLIDAY_COUNTRIES: ReadonlyArray<ToneSelectOption> = [
  { value: "CN", label: "CN (中国含调休补班)" },
  { value: "US", label: "US (United States)" },
  { value: "GB", label: "GB (United Kingdom)" },
  { value: "DE", label: "DE (Germany)" },
  { value: "JP", label: "JP (Japan)" },
  { value: "SG", label: "SG (Singapore)" },
  { value: "HK", label: "HK (Hong Kong)" },
];

const CRON_PRESETS: ReadonlyArray<{ expr: string; zh: string; en: string }> = [
  { expr: "0 9 * * 1-5", zh: "工作日 09:00", en: "Weekdays 09:00" },
  { expr: "0 18 * * 5", zh: "每周五 18:00", en: "Fri 18:00" },
  { expr: "0 9 * * *", zh: "每天 09:00", en: "Daily 09:00" },
  { expr: "0 * * * *", zh: "每小时整点", en: "Hourly" },
  { expr: "*/15 * * * *", zh: "每 15 分钟", en: "Every 15m" },
];

export interface WorkflowTriggerConfigProps {
  draft: WorkflowDraft;
  onChange: (updater: (prev: WorkflowDraft) => WorkflowDraft) => void;
  eventCatalog: WorkflowEventCatalogItem[];
  tables: TableSummary[];
  onWebhookRotated?: (workflowId: string, token: string) => void;
}

export function WorkflowTriggerConfig({
  draft,
  onChange,
  eventCatalog,
  tables,
  onWebhookRotated,
}: WorkflowTriggerConfigProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewOccurrences, setPreviewOccurrences] = useState<WorkflowSchedulePreviewOccurrence[]>(
    [],
  );
  const [previewErr, setPreviewErr] = useState("");
  const [rotatingHook, setRotatingHook] = useState(false);
  const [rotatedResult, setRotatedResult] = useState<RotateWorkflowWebhookResult | null>(null);
  const [matchKey, setMatchKey] = useState("");
  const [matchVal, setMatchVal] = useState("");
  const [showScheduleAdvanced, setShowScheduleAdvanced] = useState(false);
  const [showEventAdvanced, setShowEventAdvanced] = useState(false);
  const [showWebhookAdvanced, setShowWebhookAdvanced] = useState(false);
  const [showGuardrailsAdvanced, setShowGuardrailsAdvanced] = useState(false);

  const triggerCards: Array<{
    type: WorkflowTriggerType;
    icon: typeof Clock;
    zh: string;
    en: string;
  }> = [
    { type: "manual", icon: Play, zh: "手动运行", en: "Manual" },
    { type: "schedule", icon: Clock, zh: "定时执行", en: "Schedule" },
    { type: "event", icon: Radio, zh: "事件触发", en: "Event" },
    { type: "webhook", icon: Webhook, zh: "外部触发", en: "External" },
  ];

  const loadSchedulePreview = useCallback(async () => {
    if (draft.trigger_type !== "schedule" || !draft.schedule.cron_expr.trim()) return;
    setPreviewLoading(true);
    setPreviewErr("");
    try {
      const res = await api.previewWorkflowSchedule({
        cron_expr: draft.schedule.cron_expr,
        timezone: draft.schedule.timezone || "Asia/Shanghai",
        workdays_only: draft.schedule.workdays_only,
        holiday_country: draft.schedule.holiday_country || "CN",
        count: 5,
      });
      setPreviewOccurrences(res.occurrences || []);
    } catch (err) {
      setPreviewErr(formatHumanError(err, t).message);
      setPreviewOccurrences([]);
    } finally {
      setPreviewLoading(false);
    }
  }, [
    draft.trigger_type,
    draft.schedule.cron_expr,
    draft.schedule.timezone,
    draft.schedule.workdays_only,
    draft.schedule.holiday_country,
    t,
  ]);

  useEffect(() => {
    if (draft.trigger_type === "schedule") {
      const t = window.setTimeout(() => {
        void loadSchedulePreview();
      }, 300);
      return () => window.clearTimeout(t);
    }
  }, [draft.trigger_type, loadSchedulePreview]);

  const selectedEvent = useMemo(() => {
    const ev = String(draft.trigger_config.event_type || "");
    return eventCatalog.find((e) => e.event_type === ev) || null;
  }, [draft.trigger_config.event_type, eventCatalog]);

  const matchMap = useMemo(() => {
    const raw = draft.trigger_config.match;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, string>;
    }
    return {};
  }, [draft.trigger_config.match]);

  const handleRotateWebhook = async () => {
    if (!draft.id) {
      toneToast.info(
        isZh
          ? "请先保存该流程，保存后将自动生成入站 Webhook 地址与签名密钥。"
          : "Save this workflow first to generate its inbound webhook URL and signing secret.",
      );
      return;
    }
    setRotatingHook(true);
    try {
      const res = await apiWorkflowsStudio.rotateWorkflowWebhook(draft.id);
      setRotatedResult(res);
      onChange((prev) => ({ ...prev, webhook_token: res.webhook_token }));
      onWebhookRotated?.(draft.id, res.webhook_token);
      toneToast.success(
        isZh ? "Webhook 密钥已轮换，请立即复制保存。" : "Webhook secret rotated. Copy it now.",
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setRotatingHook(false);
    }
  };

  const webhookToken = rotatedResult?.webhook_token || draft.webhook_token || "";
  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://your-fdbase.example.com";
  const webhookUrl = webhookToken ? `${origin}/api/v1/webhooks/workflows/${webhookToken}` : "";
  const webhookCurl = webhookUrl
    ? `TS=$(date +%s)
BODY='{"event":"ping","priority":"high"}'
SIG="v1=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "${rotatedResult?.webhook_secret || "<YOUR_WEBHOOK_SECRET>"}" -hex | awk '{print $NF}')"
curl -X POST "${webhookUrl}" \\
  -H "Authorization: Bearer <YOUR_FDBASE_PAT>" \\
  -H "Content-Type: application/json" \\
  -H "X-FDBase-Timestamp: $TS" \\
  -H "X-FDBase-Signature: $SIG" \\
  -d "$BODY"`
    : "";

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <div className="min-w-0 space-y-1.5">
        <ToneLabel>{isZh ? "触发方式" : "Trigger Type"}</ToneLabel>
        <div className="w-full max-w-full overflow-x-auto pb-0.5">
          <ToneSegmentedControl
            size="sm"
            locale={toneLocale}
            aria-label={isZh ? "触发方式" : "Trigger Type"}
            value={draft.trigger_type}
            onChange={(next) =>
              onChange((prev) => ({
                ...prev,
                trigger_type: next,
              }))
            }
            className="w-max min-w-full"
            options={triggerCards.map((item) => {
              const Icon = item.icon;
              return {
                value: item.type,
                label: isZh ? item.zh : item.en,
                icon: <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={TONE_ICON_STROKE} />,
              };
            })}
          />
        </div>
      </div>

      {/* SCHEDULE TRIGGER */}
      {draft.trigger_type === "schedule" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
          <div className="space-y-1.5">
            <ToneLabel>{isZh ? "快捷频率预设" : "Frequency Presets"}</ToneLabel>
            <div className="flex flex-wrap gap-1.5">
              {CRON_PRESETS.map((p) => (
                <ToneButton
                  key={p.expr}
                  size="sm"
                  variant={draft.schedule.cron_expr === p.expr ? "primary" : "secondary"}
                  onClick={() =>
                    onChange((prev) => ({
                      ...prev,
                      schedule: { ...prev.schedule, cron_expr: p.expr },
                    }))
                  }
                >
                  {isZh ? p.zh : p.en}
                </ToneButton>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <ToneLabel>{isZh ? "时区" : "Timezone"}</ToneLabel>
              <ToneSelect
                value={draft.schedule.timezone}
                onValueChange={(v) =>
                  onChange((prev) => ({
                    ...prev,
                    schedule: { ...prev.schedule, timezone: v },
                  }))
                }
                options={[...TIMEZONE_OPTIONS]}
              />
            </div>
            {draft.schedule.workdays_only && (
              <div className="space-y-1">
                <ToneLabel>{isZh ? "国家/地区节假日库" : "Holiday Country"}</ToneLabel>
                <ToneSelect
                  value={draft.schedule.holiday_country || "CN"}
                  onValueChange={(v) =>
                    onChange((prev) => ({
                      ...prev,
                      schedule: { ...prev.schedule, holiday_country: v },
                    }))
                  }
                  options={[...HOLIDAY_COUNTRIES]}
                />
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-[var(--tone-ink)]">
                {isZh ? "仅法定工作日执行（含调休补班）" : "Workdays Only (Holiday-Aware)"}
              </p>
              <p className="text-sm text-[var(--tone-ink-muted)]">
                {isZh
                  ? "自动跳过法定节假日，并在调休补班日正常触发"
                  : "Skip public holidays and honor makeup workdays"}
              </p>
            </div>
            <ToneSwitch
              checked={draft.schedule.workdays_only}
              onCheckedChange={(checked) =>
                onChange((prev) => ({
                  ...prev,
                  schedule: { ...prev.schedule, workdays_only: checked },
                }))
              }
            />
          </div>

          {/* L2 Collapsible: Custom Cron Expression & Misfire Policy */}
          <ToneCollapsible
            variant="bordered"
            open={showScheduleAdvanced}
            onOpenChange={setShowScheduleAdvanced}
            trigger={
              <span className="tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "高级调度参数（自定义 Cron 表达式与停机补发策略）"
                  : "Advanced Schedule Settings (Cron Expression & Misfire Policy)"}
              </span>
            }
          >
            <div className="grid grid-cols-1 gap-2.5 pt-1.5 sm:grid-cols-2">
              <div className="space-y-1">
                <ToneLabel>{isZh ? "Cron 表达式 (5段)" : "Cron Expression"}</ToneLabel>
                <ToneInput
                  value={draft.schedule.cron_expr}
                  onChange={(e) =>
                    onChange((prev) => ({
                      ...prev,
                      schedule: { ...prev.schedule, cron_expr: e.target.value },
                    }))
                  }
                  placeholder="0 9 * * 1-5"
                  className="font-mono sm:text-xs"
                />
              </div>
              <div className="space-y-1">
                <ToneLabel>{isZh ? "停机补发策略 (Misfire)" : "Misfire Policy"}</ToneLabel>
                <ToneSelect
                  value={draft.schedule.misfire_policy || "skip"}
                  onValueChange={(v) =>
                    onChange((prev) => ({
                      ...prev,
                      schedule: {
                        ...prev.schedule,
                        misfire_policy: v === "fire_once" ? "fire_once" : "skip",
                      },
                    }))
                  }
                  options={[
                    { value: "skip", label: isZh ? "错过后跳过 (skip)" : "Skip missed (skip)" },
                    {
                      value: "fire_once",
                      label: isZh ? "错过后补发一次 (fire_once)" : "Fire once (fire_once)",
                    },
                  ]}
                />
              </div>
            </div>
          </ToneCollapsible>

          <div className="space-y-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-3">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                <CalendarCheck2
                  className="h-3.5 w-3.5 text-[var(--tone-accent)]"
                  strokeWidth={TONE_ICON_STROKE}
                />
                {isZh ? "未来 5 次执行预览" : "Next 5 Scheduled Runs"}
              </span>
              <ToneButton
                size="icon-sm"
                variant="ghost"
                loading={previewLoading}
                onClick={loadSchedulePreview}
                aria-label={isZh ? "刷新执行预览" : "Refresh schedule preview"}
              >
                <RefreshCw className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
            </div>
            {previewErr ? (
              <ToneAlert
                tone="destructive"
                title={isZh ? "执行时间预览计算失败" : "Schedule Preview Failed"}
                action={
                  <ToneButton size="xs" variant="secondary" onClick={loadSchedulePreview}>
                    {isZh ? "重试" : "Retry"}
                  </ToneButton>
                }
              >
                {previewErr}
              </ToneAlert>
            ) : previewOccurrences.length === 0 ? (
              <p className="text-sm text-[var(--tone-ink-muted)]">
                {isZh ? "选择执行频率后自动预览" : "Select a frequency to preview next runs"}
              </p>
            ) : (
              <div className="space-y-1">
                {previewOccurrences.slice(0, 5).map((occ, idx) => (
                  <div
                    key={`${occ.run_at}-${idx}`}
                    className="tone-tabular flex flex-wrap items-center justify-between gap-1.5 text-xs"
                  >
                    <span className="font-mono text-[var(--tone-ink)]">
                      {occ.local_time || new Date(occ.run_at).toLocaleString()}
                    </span>
                    <ToneBadge
                      tone={
                        occ.adjusted || (occ.skipped_holidays?.length ?? 0) > 0
                          ? "warning"
                          : "success"
                      }
                      className="text-xs"
                    >
                      {occ.note || occ.skipped_holidays?.[0]?.name || (isZh ? "执行" : "Run")}
                    </ToneBadge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* EVENT TRIGGER */}
      {draft.trigger_type === "event" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
          <div className="space-y-1">
            <ToneLabel>{isZh ? "触发事件" : "Trigger Event"}</ToneLabel>
            <ToneSelect
              value={String(draft.trigger_config.event_type || "")}
              onValueChange={(v) => {
                const found = eventCatalog.find((e) => e.event_type === v);
                onChange((prev) => ({
                  ...prev,
                  trigger_config: { ...prev.trigger_config, event_type: v },
                  sample_trigger_event: found?.sample_payload || prev.sample_trigger_event,
                }));
              }}
              placeholder={isZh ? "选择业务触发事件..." : "Select an event..."}
              options={eventCatalog.map((ev) => ({
                value: ev.event_type,
                label: isZh ? ev.label_zh : ev.label_en,
              }))}
            />
            {selectedEvent && (
              <p className="text-sm text-[var(--tone-ink-muted)]">
                {isZh ? selectedEvent.description_zh : selectedEvent.description_en}
              </p>
            )}
          </div>

          {String(draft.trigger_config.event_type || "").startsWith("base.") && (
            <div className="space-y-1">
              <ToneLabel>
                {isZh ? "限定业务表（可选）" : "Filter Business Table (Optional)"}
              </ToneLabel>
              <ToneSelect
                value={String(draft.trigger_config.table_slug || "__all__")}
                onValueChange={(v) =>
                  onChange((prev) => ({
                    ...prev,
                    trigger_config: {
                      ...prev.trigger_config,
                      table_slug: v === "__all__" ? "" : v,
                    },
                  }))
                }
                options={[
                  { value: "__all__", label: isZh ? "全部业务表" : "All Tables" },
                  ...tables.map((t) => ({ value: t.slug, label: t.name })),
                ]}
              />
            </div>
          )}

          {String(draft.trigger_config.event_type || "").startsWith("vfs.") && (
            <div className="space-y-1">
              <ToneLabel>
                {isZh ? "限定文件夹路径（可选）" : "Folder Path Prefix (Optional)"}
              </ToneLabel>
              <ToneInput
                value={String(draft.trigger_config.path_prefix || "")}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    trigger_config: { ...prev.trigger_config, path_prefix: e.target.value },
                  }))
                }
                placeholder="docs/meetings/"
                className="font-mono sm:text-xs"
              />
            </div>
          )}

          <ToneCollapsible
            variant="bordered"
            open={showEventAdvanced}
            onOpenChange={setShowEventAdvanced}
            trigger={
              <span className="tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {Object.keys(matchMap).length > 0
                  ? isZh
                    ? `高级字段过滤条件（已配置 ${Object.keys(matchMap).length} 项）`
                    : `Advanced Field Filters (${Object.keys(matchMap).length})`
                  : isZh
                    ? "高级字段过滤条件（按事件载荷 match 匹配）"
                    : "Advanced Field Filters (Payload match)"}
              </span>
            }
          >
            <div className="space-y-1.5 pt-1.5">
              <ToneLabel>
                {isZh ? "事件载荷字段过滤 (match)" : "Payload Field Filters (match)"}
              </ToneLabel>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(matchMap).map(([k, v]) => (
                  <ToneBadge key={k} tone="info" className="gap-1 font-mono text-xs">
                    <span>
                      {k}={String(v)}
                    </span>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className="tone-touch-target h-4 w-4 p-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger)]"
                      aria-label={isZh ? `移除过滤字段 ${k}` : `Remove filter ${k}`}
                      onClick={() => {
                        const next = { ...matchMap };
                        delete next[k];
                        onChange((prev) => ({
                          ...prev,
                          trigger_config: { ...prev.trigger_config, match: next },
                        }));
                      }}
                    >
                      <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} />
                    </ToneButton>
                  </ToneBadge>
                ))}
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <ToneInput
                  value={matchKey}
                  onChange={(e) => setMatchKey(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter" && matchKey.trim()) {
                      e.preventDefault();
                      onChange((prev) => ({
                        ...prev,
                        trigger_config: {
                          ...prev.trigger_config,
                          match: { ...matchMap, [matchKey.trim()]: matchVal.trim() },
                        },
                      }));
                      setMatchKey("");
                      setMatchVal("");
                    }
                  }}
                  placeholder={isZh ? "字段名，如 category" : "field key"}
                  className="sm:text-xs"
                />
                <ToneInput
                  value={matchVal}
                  onChange={(e) => setMatchVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter" && matchKey.trim()) {
                      e.preventDefault();
                      onChange((prev) => ({
                        ...prev,
                        trigger_config: {
                          ...prev.trigger_config,
                          match: { ...matchMap, [matchKey.trim()]: matchVal.trim() },
                        },
                      }));
                      setMatchKey("");
                      setMatchVal("");
                    }
                  }}
                  placeholder={isZh ? "匹配值，如 exec" : "expected value"}
                  className="sm:text-xs"
                />
                <ToneButton
                  size="sm"
                  variant="secondary"
                  className="min-h-[44px] shrink-0 sm:min-h-0"
                  onClick={() => {
                    if (!matchKey.trim()) return;
                    onChange((prev) => ({
                      ...prev,
                      trigger_config: {
                        ...prev.trigger_config,
                        match: { ...matchMap, [matchKey.trim()]: matchVal.trim() },
                      },
                    }));
                    setMatchKey("");
                    setMatchVal("");
                  }}
                >
                  {isZh ? "添加" : "Add"}
                </ToneButton>
              </div>
            </div>
          </ToneCollapsible>
        </div>
      )}

      {/* WEBHOOK TRIGGER */}
      {draft.trigger_type === "webhook" && (
        <div className="min-w-0 max-w-full space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
          {webhookUrl ? (
            <div className="min-w-0 max-w-full space-y-2.5">
              <ToneLabel>{isZh ? "外部触发专用地址" : "External Trigger URL"}</ToneLabel>
              <div className="flex min-w-0 items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <ToneInput value={webhookUrl} readOnly className="font-mono sm:text-xs" />
                </div>
                <ToneCopyButton value={webhookUrl} />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <ToneButton
                  size="sm"
                  variant="secondary"
                  className="min-h-[44px] sm:min-h-0"
                  onClick={handleRotateWebhook}
                  disabled={rotatingHook}
                >
                  <KeyRound className="mr-1.5 h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
                  {isZh ? "重新生成地址与密钥" : "Rotate URL & Secret"}
                </ToneButton>
              </div>
              {rotatedResult && (
                <ToneAlert
                  tone="warning"
                  title={
                    isZh
                      ? "新签名密钥（仅展示一次，请立即保存）"
                      : "New Signing Secret (Shown Once)"
                  }
                >
                  <div className="mt-1 flex min-w-0 items-center gap-1.5">
                    <code className="min-w-0 flex-1 break-all rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-1 font-mono text-xs">
                      {rotatedResult.webhook_secret}
                    </code>
                    <ToneCopyButton value={rotatedResult.webhook_secret} />
                  </div>
                </ToneAlert>
              )}
            </div>
          ) : (
            <ToneAlert
              tone="info"
              title={isZh ? "保存流程后自动生成触发地址" : "Trigger URL Issued on Save"}
            >
              {isZh
                ? "点击右上角保存流程后，系统将自动生成专属的外部触发地址与加密校验密钥。"
                : "Save this workflow to generate its dedicated external trigger URL and signing secret."}
            </ToneAlert>
          )}

          {/* L2 Collapsible: HMAC Security & cURL Example */}
          <ToneCollapsible
            variant="bordered"
            open={showWebhookAdvanced}
            onOpenChange={setShowWebhookAdvanced}
            trigger={
              <span className="tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "高级接入参数（HMAC 签名校验与 cURL 调用示例）"
                  : "Advanced Integration (HMAC Signing & cURL Example)"}
              </span>
            }
          >
            <div className="min-w-0 max-w-full space-y-3 pt-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-[var(--tone-ink)]">
                    {isZh
                      ? "强制 HMAC-SHA256 签名与 ±300s 防重放"
                      : "Enforce HMAC-SHA256 & ±300s Replay Check"}
                  </p>
                  <p className="text-sm text-[var(--tone-ink-muted)]">
                    {isZh
                      ? "校检 X-FDBase-Signature 与 X-FDBase-Timestamp 请求头"
                      : "Verifies X-FDBase-Signature and X-FDBase-Timestamp"}
                  </p>
                </div>
                <ToneSwitch
                  checked={draft.trigger_config.require_signature !== false}
                  onCheckedChange={(checked) =>
                    onChange((prev) => ({
                      ...prev,
                      trigger_config: { ...prev.trigger_config, require_signature: checked },
                    }))
                  }
                />
              </div>

              {webhookCurl && (
                <div className="min-w-0 max-w-full overflow-x-auto">
                  <ToneCodeBlock
                    title={isZh ? "签名调用 cURL 示例" : "Signed cURL Example"}
                    language="bash"
                    code={webhookCurl}
                    showLineNumbers={false}
                    maxHeight={160}
                    locale={toneLocale}
                    className="min-w-0 max-w-full"
                  />
                </div>
              )}
            </div>
          </ToneCollapsible>
        </div>
      )}

      {/* L2 Collapsible: COMMON GUARDRAILS (Service Principal & Dedupe Window) */}
      <ToneCollapsible
        variant="bordered"
        open={showGuardrailsAdvanced}
        onOpenChange={setShowGuardrailsAdvanced}
        trigger={
          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
            <ShieldCheck
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
            />
            <span>
              {isZh
                ? "高级调度与接入参数（执行身份与防重复触发）"
                : "Advanced Execution Settings (Service Principal & Deduplication)"}
            </span>
          </span>
        }
      >
        <div className="space-y-2.5 pt-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 flex-1 text-xs text-[var(--tone-ink-muted)]">
              {isZh
                ? "使用空间服务主体执行 (Run as Service Principal)"
                : "Run as Space Service Principal"}
            </span>
            <ToneSwitch
              checked={draft.run_as_service_principal}
              onCheckedChange={(checked) =>
                onChange((prev) => ({ ...prev, run_as_service_principal: checked }))
              }
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToneLabel className="min-w-0 flex-1 text-xs text-[var(--tone-ink-muted)]">
              {isZh ? "幂等去重窗口（秒，0=关闭）" : "Dedupe Window (sec, 0=off)"}
            </ToneLabel>
            <ToneInput
              type="number"
              min={0}
              max={86400}
              value={String(draft.dedupe_window_seconds || 0)}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  dedupe_window_seconds: Math.max(0, Number(e.target.value) || 0),
                }))
              }
              className="w-24 text-right font-mono tone-tabular sm:text-xs"
            />
          </div>
        </div>
      </ToneCollapsible>
    </div>
  );
}
