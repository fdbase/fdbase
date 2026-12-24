import {
  AlertTriangle,
  Calendar as CalendarIcon,
  Clock,
  ExternalLink,
  Globe,
  Link2,
  MapPin,
  MessageSquare,
  Pencil,
  Repeat,
  Trash2,
  Users,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { calendarApi } from "@/api/calendar";
import {
  formatRruleHuman,
  getCalendarColorStyle,
  isSafeExternalHttpUrl,
} from "@/components/calendar/calendar-styles";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSheet } from "@/components/ui/sheet";
import { toneToast } from "@/components/ui/toaster";
import {
  addDaysToDateKey,
  formatDateLabel,
  formatDateTimeInTz,
  resolveRecurringMutationTargetId,
} from "@/lib/ext-calendar-grid";
import { formatHumanError, type PresentedHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, formatFdbUriLabel } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { EventOccurrence } from "@/types/calendar";

const LazyCollabDrawer = lazy(() =>
  import("@/components/CollabDrawer").then((m) => ({ default: m.CollabDrawer })),
);

export interface CalendarEventDetailDrawerProps {
  occurrence: EventOccurrence | null;
  displayTz: string;
  currentUserId?: string;
  readOnlyCalendar?: boolean;
  onClose: () => void;
  onEdit: (occ: EventOccurrence) => void;
  onDeleted: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function CalendarEventDetailDrawer({
  occurrence,
  displayTz,
  currentUserId,
  readOnlyCalendar = false,
  onClose,
  onEdit,
  onDeleted,
  onNavigateUri,
}: CalendarEventDetailDrawerProps) {
  const { locale, toneLocale, t } = useI18n();
  const shellCaps = useShellCapabilities();
  const collabEnabled = shellCaps.isExtensionEnabled("mod-collab", ["ext-collab", "collab"]);

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [recurringDeleteOpen, setRecurringDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<PresentedHumanError | null>(null);
  const [collabOpen, setCollabOpen] = useState(false);

  async function executeDelete(scope?: "single" | "series") {
    if (!occurrence) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const targetEventId = resolveRecurringMutationTargetId(occurrence, scope);
      await calendarApi.deleteCalendarEvent(targetEventId, {
        scope,
        recurrence_id: scope === "single" ? occurrence.recurrence_id : undefined,
      });
      toneToast.success(t("calendar.eventDeleted"));
      setConfirmDeleteOpen(false);
      setRecurringDeleteOpen(false);
      onDeleted();
      onClose();
    } catch (err: unknown) {
      setDeleteError(formatHumanError(err, t, "calendar.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  }

  const color = getCalendarColorStyle(occurrence?.color_token);

  function renderTimeSummary(occ: EventOccurrence): string {
    if (occ.is_all_day) {
      const start = occ.start_date?.slice(0, 10) || occ.start_local.slice(0, 10);
      const rawEnd = occ.end_date?.slice(0, 10) || occ.end_local.slice(0, 10);
      const endInc = rawEnd ? addDaysToDateKey(rawEnd, -1) : start;
      if (endInc > start) {
        return `${formatDateLabel(start, locale)} – ${formatDateLabel(endInc, locale)} (${t("calendar.allDay")})`;
      }
      return `${formatDateLabel(start, locale)} (${t("calendar.allDay")})`;
    }
    return `${formatDateTimeInTz(occ.start_utc, displayTz, locale)} – ${formatDateTimeInTz(occ.end_utc, displayTz, locale)}`;
  }

  return (
    <>
      <ToneSheet
        open={Boolean(occurrence)}
        onClose={onClose}
        title={occurrence?.title ?? t("calendar.detail.title")}
        side="right"
        size="md"
        locale={toneLocale}
        footer={
          occurrence && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {collabEnabled && occurrence.uri && (
                  <ToneButton variant="secondary" size="sm" onClick={() => setCollabOpen(true)}>
                    <MessageSquare size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    {t("calendar.detail.collabAction")}
                  </ToneButton>
                )}
              </div>
              {!readOnlyCalendar && (
                <div className="flex items-center gap-2">
                  <ToneButton variant="secondary" size="sm" onClick={() => onEdit(occurrence)}>
                    <Pencil size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    {t("calendar.editEvent")}
                  </ToneButton>
                  <ToneButton
                    variant="destructive"
                    size="sm"
                    onClick={() => {
                      setDeleteError(null);
                      if (occurrence.is_recurring || occurrence.rrule) {
                        setRecurringDeleteOpen(true);
                      } else {
                        setConfirmDeleteOpen(true);
                      }
                    }}
                  >
                    <Trash2 size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    {t("common.delete")}
                  </ToneButton>
                </div>
              )}
            </div>
          )
        }
      >
        {occurrence && (
          <div className="space-y-4">
            {deleteError && (
              <ToneAlert tone="destructive" title={deleteError.title}>
                <p>{deleteError.message}</p>
                {deleteError.technicalDetail && (
                  <ToneL2Disclosure className="mt-2" copyValue={deleteError.technicalDetail}>
                    <pre className="whitespace-pre-wrap break-all font-mono text-[length:var(--tone-text-xs)]">
                      {deleteError.technicalDetail}
                    </pre>
                  </ToneL2Disclosure>
                )}
              </ToneAlert>
            )}

            {/* Untrusted external source warning banner (neutral paper surface + semantic warning border per Tone UI v1.3) */}
            {occurrence.trust_level === "untrusted_external" && (
              <div
                role="status"
                data-testid="calendar-untrusted-warning"
                className="flex items-start gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-warning-border)] bg-[var(--tone-bg-subtle)] p-3 text-[length:var(--tone-text-xs)]"
              >
                <AlertTriangle
                  size={16}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="mt-0.5 shrink-0 text-[var(--tone-warning)]"
                />
                <div className="min-w-0 space-y-0.5">
                  <p className="font-semibold text-[var(--tone-ink)]">
                    {t("calendar.detail.untrustedTitle")}
                  </p>
                  <p className="text-[var(--tone-ink-secondary)]">
                    {t("calendar.detail.untrustedBody")}
                  </p>
                </div>
              </div>
            )}

            {/* Status & Calendar badges */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                <span className={toneCn("h-2 w-2 rounded-full", color.swatchClass)} />
                {occurrence.calendar_name || t("calendar.detail.calendar")}
              </span>
              <ToneBadge
                tone={
                  occurrence.status === "cancelled"
                    ? "destructive"
                    : occurrence.status === "tentative"
                      ? "warning"
                      : "success"
                }
              >
                {t(`calendar.detail.status.${occurrence.status}`)}
              </ToneBadge>
              {(occurrence.is_recurring || occurrence.rrule) && (
                <ToneBadge
                  tone="neutral"
                  icon={<Repeat size={11} strokeWidth={TONE_ICON_STROKE} />}
                >
                  {t("calendar.detail.recurringBadge")}
                </ToneBadge>
              )}
            </div>

            {/* Key details list */}
            <dl className="space-y-3 text-[length:var(--tone-text-sm)]">
              <div className="flex items-start gap-2.5">
                <Clock
                  size={15}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                />
                <div className="min-w-0">
                  <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("calendar.detail.time")}
                  </dt>
                  <dd className="tone-tabular text-[var(--tone-ink)]">
                    {renderTimeSummary(occurrence)}
                  </dd>
                </div>
              </div>

              <div className="flex items-start gap-2.5">
                <Globe
                  size={15}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                />
                <div className="min-w-0">
                  <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("calendar.detail.timezone")}
                  </dt>
                  <dd className="text-[var(--tone-ink)]">{occurrence.start_tz || displayTz}</dd>
                </div>
              </div>

              {occurrence.rrule && (
                <div className="flex items-start gap-2.5">
                  <Repeat
                    size={15}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                  />
                  <div className="min-w-0">
                    <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("calendar.detail.recurrence")}
                    </dt>
                    <dd className="text-[var(--tone-ink)]">
                      {formatRruleHuman(occurrence.rrule, t)}
                    </dd>
                  </div>
                </div>
              )}

              {occurrence.location && (
                <div className="flex items-start gap-2.5">
                  <MapPin
                    size={15}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                  />
                  <div className="min-w-0">
                    <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("calendar.detail.location")}
                    </dt>
                    <dd className="break-words text-[var(--tone-ink)]">{occurrence.location}</dd>
                  </div>
                </div>
              )}

              {isSafeExternalHttpUrl(occurrence.conference_url) && (
                <div className="flex items-start gap-2.5">
                  <ExternalLink
                    size={15}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                  />
                  <div className="min-w-0">
                    <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("calendar.detail.conference")}
                    </dt>
                    <dd>
                      <a
                        href={occurrence.conference_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 break-all font-medium text-[var(--tone-accent-ink)] underline underline-offset-2"
                      >
                        {t("calendar.detail.joinMeeting")}
                      </a>
                    </dd>
                  </div>
                </div>
              )}

              <div className="flex items-start gap-2.5">
                <CalendarIcon
                  size={15}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                />
                <div className="min-w-0">
                  <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("calendar.detail.showAs")}
                  </dt>
                  <dd className="text-[var(--tone-ink)]">
                    {occurrence.transparency === "transparent"
                      ? t("calendar.l2.showAsTransparent")
                      : t("calendar.l2.showAsOpaque")}
                  </dd>
                </div>
              </div>

              {occurrence.attendees.length > 0 && (
                <div className="flex items-start gap-2.5">
                  <Users
                    size={15}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                  />
                  <div className="min-w-0 flex-1">
                    <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("calendar.detail.attendees")}
                    </dt>
                    <dd className="mt-1 flex flex-wrap gap-1.5">
                      {occurrence.attendees.map((att) => (
                        <ToneBadge key={att.email} tone="neutral">
                          {att.name ? `${att.name} (${att.email})` : att.email}
                        </ToneBadge>
                      ))}
                    </dd>
                  </div>
                </div>
              )}

              {occurrence.linked_uris.length > 0 && (
                <div className="flex items-start gap-2.5">
                  <Link2
                    size={15}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]"
                  />
                  <div className="min-w-0 flex-1">
                    <dt className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("calendar.detail.linkedResources")}
                    </dt>
                    <dd className="mt-1 flex flex-wrap gap-1.5">
                      {occurrence.linked_uris.map((uri) => (
                        <button
                          key={uri}
                          type="button"
                          onClick={() => onNavigateUri?.(uri)}
                          className="tone-focus inline-flex items-center gap-1 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
                        >
                          <Link2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          <span className="max-w-[220px] truncate">{formatFdbUriLabel(uri)}</span>
                        </button>
                      ))}
                    </dd>
                  </div>
                </div>
              )}
            </dl>

            {occurrence.description && (
              <div className="space-y-1 border-t border-[var(--tone-border)] pt-3">
                <h4 className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("calendar.detail.description")}
                </h4>
                <p className="whitespace-pre-wrap break-words text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                  {occurrence.description}
                </p>
              </div>
            )}
          </div>
        )}
      </ToneSheet>

      {/* Standalone event delete confirmation */}
      <ToneConfirmDialog
        open={confirmDeleteOpen}
        onClose={() => setConfirmDeleteOpen(false)}
        onConfirm={() => void executeDelete("single")}
        title={t("calendar.deleteEventTitle")}
        message={t("calendar.deleteEventMessage", { title: occurrence?.title ?? "" })}
        confirmLabel={deleting ? t("common.deleting") : t("common.delete")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />

      {/* Recurring event single-instance vs entire-series delete prompt */}
      <ToneDialog
        open={recurringDeleteOpen}
        onClose={() => setRecurringDeleteOpen(false)}
        title={t("calendar.deleteRecurringTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ToneDialogAction
              tone="secondary"
              onClick={() => setRecurringDeleteOpen(false)}
              disabled={deleting}
            >
              {t("common.cancel")}
            </ToneDialogAction>
            <ToneDialogAction
              tone="secondary"
              onClick={() => void executeDelete("single")}
              disabled={deleting}
            >
              {t("calendar.deleteScopeSingle")}
            </ToneDialogAction>
            <ToneDialogAction
              tone="destructive"
              onClick={() => void executeDelete("series")}
              disabled={deleting}
            >
              {t("calendar.deleteScopeSeries")}
            </ToneDialogAction>
          </div>
        }
      >
        <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          {t("calendar.deleteRecurringMessage", { title: occurrence?.title ?? "" })}
        </p>
      </ToneDialog>

      {/* Optional CollabDrawer integration */}
      {collabEnabled && collabOpen && occurrence && (
        <Suspense fallback={null}>
          <LazyCollabDrawer
            open={collabOpen}
            onClose={() => setCollabOpen(false)}
            spaceSlug={occurrence.space_slug}
            targetUri={occurrence.uri}
            targetTitle={occurrence.title}
            onNavigateUri={onNavigateUri}
            currentUserId={currentUserId}
          />
        </Suspense>
      )}
    </>
  );
}
