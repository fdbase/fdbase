import { Link2, Plus, ShieldCheck, X } from "lucide-react";
import { useState } from "react";

import { calendarApi } from "@/api/calendar";
import {
  buildRruleFromPreset,
  detectRecurrencePreset,
  isSafeExternalHttpUrl,
  type RecurrencePreset,
} from "@/components/calendar/calendar-styles";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  addDaysToDateKey,
  buildFormIsoTimestamp,
  COMMON_IANA_TIMEZONES,
  extractLocalFormParts,
  normalizeTimeZone,
  resolveRecurringMutationTargetId,
} from "@/lib/ext-calendar-grid";
import { formatHumanError, type PresentedHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { formatFdbUriLabel } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  Calendar,
  CalendarAttendee,
  CalendarEvent,
  CalendarEventTransparency,
  CalendarRecurrenceScope,
  EventOccurrence,
  FreeBusyResponse,
} from "@/types/calendar";

export interface CalendarEventFormSeed {
  dateKey: string;
  startTime?: string;
  endTime?: string;
  isAllDay?: boolean;
  calendarId?: string;
}

export interface CalendarEventFormDialogProps {
  open: boolean;
  onClose: () => void;
  calendars: Calendar[];
  displayTz: string;
  editingOccurrence: EventOccurrence | null;
  seed: CalendarEventFormSeed | null;
  onSaved: (event: CalendarEvent) => void;
}

function parseAttendeeEmails(raw: string): CalendarAttendee[] {
  const seen = new Set<string>();
  const out: CalendarAttendee[] = [];
  for (const token of raw.split(/[\n,;]+/)) {
    const email = token.trim();
    if (!email || !email.includes("@")) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ email });
  }
  return out;
}

export function CalendarEventFormDialog({
  open,
  onClose,
  calendars,
  displayTz,
  editingOccurrence,
  seed,
  onSaved,
}: CalendarEventFormDialogProps) {
  const { toneLocale, t } = useI18n();
  const writableCalendars = calendars.filter((c) => !c.is_read_only);

  // L0 Quick Create fields (strictly <= 4 groups: Title, Date/Time+AllDay, Calendar, Location/Meeting link)
  const [title, setTitle] = useState("");
  const [isAllDay, setIsAllDay] = useState(false);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [startTime, setStartTime] = useState("09:00");
  const [endTime, setEndTime] = useState("10:00");
  const [calendarId, setCalendarId] = useState("");
  const [locationOrLink, setLocationOrLink] = useState("");

  // L2 Advanced fields (collapsed by default inside ToneL2Disclosure)
  const [recurrencePreset, setRecurrencePreset] = useState<RecurrencePreset>("none");
  const [customRrule, setCustomRrule] = useState("");
  const [eventTz, setEventTz] = useState(displayTz);
  const [attendeesText, setAttendeesText] = useState("");
  const [description, setDescription] = useState("");
  const [linkedUris, setLinkedUris] = useState<string[]>([]);
  const [newUriDraft, setNewUriDraft] = useState("");
  const [transparency, setTransparency] = useState<CalendarEventTransparency>("opaque");
  const [editScope, setEditScope] = useState<CalendarRecurrenceScope>("single");

  const [freeBusyLoading, setFreeBusyLoading] = useState(false);
  const [freeBusyResult, setFreeBusyResult] = useState<FreeBusyResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<PresentedHumanError | null>(null);
  const [fallbackToday] = useState(() => new Date().toISOString().slice(0, 10));

  const preferredCreateCalId =
    writableCalendars.find((c) => c.id === seed?.calendarId)?.id ?? writableCalendars[0]?.id ?? "";

  const formKey = open
    ? `${editingOccurrence?.occurrence_id ?? "new"}:${seed?.dateKey ?? ""}:${seed?.startTime ?? ""}:${seed?.endTime ?? ""}:${seed?.isAllDay ? "1" : "0"}:${preferredCreateCalId}:${displayTz}`
    : "closed";
  const [prevFormKey, setPrevFormKey] = useState(formKey);

  if (prevFormKey !== formKey) {
    setPrevFormKey(formKey);
    if (open) {
      setFormError(null);
      setFreeBusyResult(null);
      setNewUriDraft("");

      if (editingOccurrence) {
        const tz = normalizeTimeZone(editingOccurrence.start_tz || displayTz);
        setTitle(editingOccurrence.title);
        setIsAllDay(editingOccurrence.is_all_day);
        if (editingOccurrence.is_all_day) {
          const sDate =
            editingOccurrence.start_date?.slice(0, 10) ||
            editingOccurrence.start_local.slice(0, 10);
          const rawEnd =
            editingOccurrence.end_date?.slice(0, 10) || editingOccurrence.end_local.slice(0, 10);
          const inclusiveEnd = rawEnd ? addDaysToDateKey(rawEnd, -1) : sDate;
          setStartDate(sDate);
          setEndDate(inclusiveEnd >= sDate ? inclusiveEnd : sDate);
          setStartTime("09:00");
          setEndTime("10:00");
        } else {
          const sParts = extractLocalFormParts(editingOccurrence.start_utc, tz, false);
          const eParts = extractLocalFormParts(editingOccurrence.end_utc, tz, false);
          setStartDate(sParts.date);
          setEndDate(eParts.date);
          setStartTime(sParts.time);
          setEndTime(eParts.time);
        }
        setCalendarId(editingOccurrence.calendar_id);
        setLocationOrLink(editingOccurrence.conference_url || editingOccurrence.location || "");
        const preset = detectRecurrencePreset(editingOccurrence.rrule);
        setRecurrencePreset(preset);
        setCustomRrule(preset === "custom" ? editingOccurrence.rrule : "");
        setEventTz(tz);
        setAttendeesText(editingOccurrence.attendees.map((a) => a.email).join(", "));
        setDescription(editingOccurrence.description ?? "");
        setLinkedUris(editingOccurrence.linked_uris ?? []);
        setTransparency(editingOccurrence.transparency || "opaque");
        setEditScope("single");
      } else {
        const baseDate = seed?.dateKey ?? fallbackToday;
        setTitle("");
        setIsAllDay(Boolean(seed?.isAllDay));
        setStartDate(baseDate);
        setEndDate(baseDate);
        setStartTime(seed?.startTime ?? "09:00");
        setEndTime(seed?.endTime ?? "10:00");
        setCalendarId(preferredCreateCalId);
        setLocationOrLink("");
        setRecurrencePreset("none");
        setCustomRrule("");
        setEventTz(normalizeTimeZone(displayTz));
        setAttendeesText("");
        setDescription("");
        setLinkedUris([]);
        setTransparency("opaque");
        setEditScope("single");
      }
    }
  }

  const calendarOptions: ToneSelectOption[] = writableCalendars.map((c) => ({
    value: c.id,
    label: c.name,
  }));

  const tzOptions: ToneSelectOption[] = Array.from(
    new Set([normalizeTimeZone(displayTz), normalizeTimeZone(eventTz), ...COMMON_IANA_TIMEZONES]),
  ).map((tz) => ({ value: tz, label: tz }));

  const recurrenceOptions: ToneSelectOption[] = [
    { value: "none", label: t("calendar.l2.recurrence.none") },
    { value: "daily", label: t("calendar.l2.recurrence.daily") },
    { value: "weekdays", label: t("calendar.l2.recurrence.weekdays") },
    { value: "weekly", label: t("calendar.l2.recurrence.weekly") },
    { value: "monthly", label: t("calendar.l2.recurrence.monthly") },
    { value: "custom", label: t("calendar.l2.recurrence.custom") },
  ];

  const showAsOptions: ToneSelectOption[] = [
    { value: "opaque", label: t("calendar.l2.showAsOpaque") },
    { value: "transparent", label: t("calendar.l2.showAsTransparent") },
  ];

  const scopeOptions: ToneSelectOption[] = [
    { value: "single", label: t("calendar.editScopeSingle") },
    { value: "this_and_following", label: t("calendar.editScopeFollowing") },
    { value: "series", label: t("calendar.editScopeSeries") },
  ];

  const l2ConfiguredCount =
    (recurrencePreset !== "none" ? 1 : 0) +
    (eventTz !== normalizeTimeZone(displayTz) ? 1 : 0) +
    (attendeesText.trim() ? 1 : 0) +
    (description.trim() ? 1 : 0) +
    (linkedUris.length > 0 ? 1 : 0) +
    (transparency !== "opaque" ? 1 : 0);

  function computeStartEndPayload(): { start: string; end: string } | null {
    if (!startDate) return null;
    const effectiveEndDate = endDate && endDate >= startDate ? endDate : startDate;
    if (isAllDay) {
      // RFC 5545 exclusive end_date: inclusive end + 1 day
      return {
        start: startDate,
        end: addDaysToDateKey(effectiveEndDate, 1),
      };
    }
    const startIso = buildFormIsoTimestamp(startDate, startTime, false, eventTz);
    const endIso = buildFormIsoTimestamp(effectiveEndDate, endTime, false, eventTz);
    if (new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      return null;
    }
    return { start: startIso, end: endIso };
  }

  async function handleCheckFreeBusy() {
    const range = computeStartEndPayload();
    if (!range) {
      setFormError({
        title: t("humanError.title.validation"),
        message: t("calendar.field.endBeforeStart"),
        retryable: false,
      });
      return;
    }
    const targetIds = calendarId ? [calendarId] : calendars.map((c) => c.id);
    if (targetIds.length === 0) return;

    setFreeBusyLoading(true);
    setFormError(null);
    try {
      const res = await calendarApi.freeBusy({
        calendar_ids: targetIds,
        start: range.start,
        end: range.end,
        timezone: eventTz,
      });
      setFreeBusyResult(res);
    } catch (err: unknown) {
      setFormError(formatHumanError(err, t, "calendar.freeBusyFailed"));
    } finally {
      setFreeBusyLoading(false);
    }
  }

  function handleAddLinkedUri() {
    const trimmed = newUriDraft.trim();
    if (!trimmed) return;
    if (!linkedUris.includes(trimmed)) {
      setLinkedUris((prev) => [...prev, trimmed]);
    }
    setNewUriDraft("");
  }

  async function handleSubmit() {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError({
        title: t("humanError.title.validation"),
        message: t("calendar.field.titleRequired"),
        retryable: false,
      });
      return;
    }
    if (!calendarId) {
      setFormError({
        title: t("humanError.title.validation"),
        message: t("calendar.field.calendarRequired"),
        retryable: false,
      });
      return;
    }
    const range = computeStartEndPayload();
    if (!range) {
      setFormError({
        title: t("humanError.title.validation"),
        message: t("calendar.field.endBeforeStart"),
        retryable: false,
      });
      return;
    }

    const locTrimmed = locationOrLink.trim();
    const isLink = isSafeExternalHttpUrl(locTrimmed);
    const rrule = buildRruleFromPreset(recurrencePreset, customRrule);
    const attendees = parseAttendeeEmails(attendeesText);

    setSaving(true);
    setFormError(null);
    try {
      let saved: CalendarEvent;
      if (editingOccurrence) {
        const effectiveScope = editingOccurrence.is_recurring ? editScope : undefined;
        const targetEventId = resolveRecurringMutationTargetId(editingOccurrence, effectiveScope);
        saved = await calendarApi.updateCalendarEvent(targetEventId, {
          scope: effectiveScope,
          recurrence_id: editingOccurrence.recurrence_id,
          title: trimmedTitle,
          is_all_day: isAllDay,
          start: range.start,
          end: range.end,
          start_tz: eventTz,
          end_tz: eventTz,
          location: isLink ? "" : locTrimmed,
          conference_url: isLink ? locTrimmed : "",
          rrule,
          attendees,
          description: description.trim(),
          linked_uris: linkedUris,
          transparency,
        });
        toneToast.success(t("calendar.eventUpdated", { title: saved.title }));
      } else {
        saved = await calendarApi.createCalendarEvent({
          calendar_id: calendarId,
          title: trimmedTitle,
          is_all_day: isAllDay,
          start: range.start,
          end: range.end,
          start_tz: eventTz,
          end_tz: eventTz,
          location: isLink ? undefined : locTrimmed || undefined,
          conference_url: isLink ? locTrimmed : undefined,
          rrule: rrule || undefined,
          attendees: attendees.length > 0 ? attendees : undefined,
          description: description.trim() || undefined,
          linked_uris: linkedUris.length > 0 ? linkedUris : undefined,
          transparency,
        });
        toneToast.success(t("calendar.eventCreated", { title: saved.title }));
      }
      onSaved(saved);
      onClose();
    } catch (err: unknown) {
      setFormError(formatHumanError(err, t, "calendar.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={editingOccurrence ? t("calendar.editEvent") : t("calendar.newEvent")}
      maxWidth="lg"
      mobileSheet
      locale={toneLocale}
      footer={
        <div className="flex items-center justify-end gap-2">
          <ToneDialogAction tone="secondary" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </ToneDialogAction>
          <ToneDialogAction tone="primary" onClick={() => void handleSubmit()} disabled={saving}>
            {saving ? t("common.saving") : t("common.save")}
          </ToneDialogAction>
        </div>
      }
    >
      <form
        className="space-y-4"
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeComposing(e)) {
            e.preventDefault();
          }
        }}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        {formError && (
          <ToneAlert tone="destructive" title={formError.title}>
            <p>{formError.message}</p>
            {formError.technicalDetail && (
              <ToneL2Disclosure className="mt-2" copyValue={formError.technicalDetail}>
                <pre className="whitespace-pre-wrap break-all font-mono text-[length:var(--tone-text-xs)]">
                  {formError.technicalDetail}
                </pre>
              </ToneL2Disclosure>
            )}
          </ToneAlert>
        )}

        {editingOccurrence?.is_recurring && (
          <div className="space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3">
            <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
              {t("calendar.editScopeLabel")}
            </span>
            <ToneSelect
              size="sm"
              locale={toneLocale}
              value={editScope}
              onValueChange={(v) => setEditScope(v as CalendarRecurrenceScope)}
              options={scopeOptions}
              ariaLabel={t("calendar.editScopeLabel")}
            />
          </div>
        )}

        {/* L0 Field 1: Title */}
        <div className="space-y-1.5">
          <label
            htmlFor="cal-event-title"
            className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
          >
            {t("calendar.field.title")}
          </label>
          <ToneInput
            id="cal-event-title"
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("calendar.field.titlePlaceholder")}
            required
          />
        </div>

        {/* L0 Field 2: Date / Time + All-Day toggle */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
              {t("calendar.detail.time")}
            </span>
            <ToneSwitch
              size="sm"
              locale={toneLocale}
              checked={isAllDay}
              onCheckedChange={setIsAllDay}
              label={t("calendar.field.allDay")}
            />
          </div>
          <div className={isAllDay ? "grid grid-cols-1 gap-2.5 sm:grid-cols-2" : "space-y-2"}>
            <div className="flex items-center gap-2">
              <ToneInput
                type="date"
                aria-label={t("calendar.field.startDate")}
                value={startDate}
                onChange={(e) => {
                  const next = e.target.value;
                  setStartDate(next);
                  if (!endDate || endDate < next) setEndDate(next);
                }}
                wrapperClassName="min-w-[160px] flex-1"
                className="tone-tabular"
                required
              />
              {!isAllDay && (
                <ToneInput
                  type="time"
                  aria-label={t("calendar.field.startTime")}
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  wrapperClassName="w-[132px] shrink-0"
                  className="tone-tabular"
                  required
                />
              )}
            </div>
            <div className="flex items-center gap-2">
              <ToneInput
                type="date"
                aria-label={t("calendar.field.endDate")}
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                wrapperClassName="min-w-[160px] flex-1"
                className="tone-tabular"
                required
              />
              {!isAllDay && (
                <ToneInput
                  type="time"
                  aria-label={t("calendar.field.endTime")}
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  wrapperClassName="w-[132px] shrink-0"
                  className="tone-tabular"
                  required
                />
              )}
            </div>
          </div>
        </div>

        {/* L0 Field 3: Calendar selector */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
              {t("calendar.field.calendar")}
            </span>
            <ToneSelect
              size="md"
              locale={toneLocale}
              value={calendarId}
              onValueChange={setCalendarId}
              options={calendarOptions}
              disabled={Boolean(editingOccurrence)}
              ariaLabel={t("calendar.field.calendar")}
            />
          </div>

          {/* L0 Field 4: Location / Meeting link */}
          <div className="space-y-1.5">
            <label
              htmlFor="cal-event-location"
              className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
            >
              {t("calendar.field.location")}
            </label>
            <ToneInput
              id="cal-event-location"
              value={locationOrLink}
              onChange={(e) => setLocationOrLink(e.target.value)}
              placeholder={t("calendar.field.locationPlaceholder")}
            />
          </div>
        </div>

        {/* L2 Advanced Disclosure (collapsed by default) */}
        <ToneL2Disclosure
          label={t("calendar.l2.advancedLabel")}
          count={l2ConfiguredCount}
          locale={toneLocale}
          variant="bordered"
        >
          <div className="space-y-3.5 pt-1">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                  {t("calendar.l2.recurrence")}
                </span>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={recurrencePreset}
                  onValueChange={(v) => setRecurrencePreset(v as RecurrencePreset)}
                  options={recurrenceOptions}
                  ariaLabel={t("calendar.l2.recurrence")}
                />
              </div>

              <div className="space-y-1.5">
                <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                  {t("calendar.l2.timezone")}
                </span>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={eventTz}
                  onValueChange={setEventTz}
                  options={tzOptions}
                  ariaLabel={t("calendar.l2.timezone")}
                />
              </div>
            </div>

            {recurrencePreset === "custom" && (
              <div className="space-y-1.5">
                <label
                  htmlFor="cal-event-rrule"
                  className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
                >
                  {t("calendar.l2.customRrule")}
                </label>
                <ToneInput
                  id="cal-event-rrule"
                  size="sm"
                  value={customRrule}
                  onChange={(e) => setCustomRrule(e.target.value)}
                  placeholder={t("calendar.l2.customRrulePlaceholder")}
                  className="font-mono"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="cal-event-attendees"
                  className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
                >
                  {t("calendar.l2.attendees")}
                </label>
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={freeBusyLoading}
                  onClick={() => void handleCheckFreeBusy()}
                >
                  <ShieldCheck size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  {freeBusyLoading
                    ? t("calendar.l2.checkingFreeBusy")
                    : t("calendar.l2.checkFreeBusy")}
                </ToneButton>
              </div>
              <ToneInput
                id="cal-event-attendees"
                size="sm"
                value={attendeesText}
                onChange={(e) => setAttendeesText(e.target.value)}
                placeholder={t("calendar.l2.attendeesPlaceholder")}
              />
              {freeBusyResult && (
                <div className="pt-0.5">
                  {freeBusyResult.merged_busy.length === 0 ? (
                    <ToneBadge tone="success">{t("calendar.l2.freeBusyClear")}</ToneBadge>
                  ) : (
                    <ToneBadge tone="warning" className="tone-tabular">
                      {t("calendar.l2.freeBusyBusy", { count: freeBusyResult.merged_busy.length })}
                    </ToneBadge>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="cal-event-desc"
                className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
              >
                {t("calendar.l2.description")}
              </label>
              <ToneTextarea
                id="cal-event-desc"
                size="sm"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t("calendar.l2.descriptionPlaceholder")}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                  {t("calendar.l2.showAs")}
                </span>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={transparency}
                  onValueChange={(v) => setTransparency(v as CalendarEventTransparency)}
                  options={showAsOptions}
                  ariaLabel={t("calendar.l2.showAs")}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="cal-event-uri-add"
                  className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
                >
                  {t("calendar.l2.linkedResources")}
                </label>
                <div className="flex items-center gap-1.5">
                  <ToneInput
                    id="cal-event-uri-add"
                    size="sm"
                    value={newUriDraft}
                    onChange={(e) => setNewUriDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddLinkedUri();
                      }
                    }}
                    placeholder={t("calendar.l2.linkedResourcePlaceholder")}
                  />
                  <ToneButton
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleAddLinkedUri}
                  >
                    <Plus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    {t("calendar.l2.addLink")}
                  </ToneButton>
                </div>
              </div>
            </div>

            {linkedUris.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {linkedUris.map((uri) => (
                  <span
                    key={uri}
                    className="inline-flex items-center gap-1 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                  >
                    <Link2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    <span className="max-w-[200px] truncate">{formatFdbUriLabel(uri)}</span>
                    <button
                      type="button"
                      onClick={() => setLinkedUris((prev) => prev.filter((u) => u !== uri))}
                      aria-label={t("common.delete")}
                      className="tone-focus tone-touch-target rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    >
                      <X size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </ToneL2Disclosure>
      </form>
    </ToneDialog>
  );
}
