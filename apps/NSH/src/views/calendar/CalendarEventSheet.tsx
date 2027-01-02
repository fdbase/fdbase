/**
 * CalendarEventSheet — Full Create / Edit / Delete ToneSheet for Calendar events.
 * Supports all-day switch, RRULE presets + custom, single-instance EXDATE exclusion,
 * transparency (`opaque`/`transparent`), status, location, attendees, clickable `linked_uris`,
 * and description with CJK IME-safe per-field signals.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { findLinkedMeetingUri } from "../../lib/calendarApi";
import { t } from "../../lib/i18n";
import { openDeepLink, pushToast, triggerDataRefresh } from "../../lib/store";
import { openCalendarEventInSidePane } from "../../shell/sidepane";
import type {
  CalendarEventStatus,
  CalendarEventSummary,
  CalendarEventTransparency,
  CalendarSummary,
  CreateCalendarEventRequest,
  UpdateCalendarEventRequest,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  ToneSheet,
  ToneSwitch,
} from "../../ui";
import { dispatchHomeWidgetUri } from "../home/useHomeCanvasController";
import {
  combineDateTimeToIso,
  detectRrulePreset,
  formatLocalDateKey,
  isoToLocalDateInput,
  isoToLocalTimeInput,
  parseCommaSeparatedList,
  presetToRrule,
  resolveCalendarDotClass,
  type RrulePreset,
} from "./calendarModel";

export interface EventDraftSeed {
  calendarId?: string;
  startsAt?: string;
  endsAt?: string;
  dateKey?: string;
  allDay?: boolean;
  title?: string;
}

export interface CalendarEventSheetProps {
  open: boolean;
  calendars: () => CalendarSummary[];
  editingEvent: CalendarEventSummary | null;
  occurrenceStartIso?: string | null;
  draftSeed?: EventDraftSeed | null;
  onClose: () => void;
  onCreate: (body: CreateCalendarEventRequest) => Promise<void>;
  onUpdate: (eventId: string, body: UpdateCalendarEventRequest) => Promise<void>;
  onDelete: (eventId: string) => Promise<void>;
}

export function CalendarEventSheet(props: CalendarEventSheetProps): JSX.Element {
  return (
    <If when={props.open}>
      <CalendarEventSheetInner
        calendars={props.calendars} editingEvent={props.editingEvent}
        occurrenceStartIso={props.occurrenceStartIso} draftSeed={props.draftSeed}
        onClose={props.onClose} onCreate={props.onCreate} onUpdate={props.onUpdate} onDelete={props.onDelete}
      />
    </If>
  );
}

type InnerProps = Omit<CalendarEventSheetProps, "open">;

function CalendarEventSheetInner(props: InnerProps): JSX.Element {
  const ev = props.editingEvent;
  const seed = props.draftSeed;
  const calendars = props.calendars();
  const writable = calendars.filter((c) => !c.read_only);
  const isReadOnly = Boolean(ev && calendars.find((c) => c.id === ev.calendar_id)?.read_only);
  const selectableCalendars = () => (ev ? props.calendars() : props.calendars().filter((c) => !c.read_only));
  const defaultCalId =
    ev?.calendar_id ??
    (seed?.calendarId && writable.some((c) => c.id === seed.calendarId) ? seed.calendarId : undefined) ??
    writable.find((c) => c.is_default)?.id ??
    writable[0]?.id ??
    calendars[0]?.id ??
    "";

  const todayKey = seed?.dateKey ?? formatLocalDateKey(new Date());
  const initAllDay = ev ? ev.all_day : Boolean(seed?.allDay);
  const initStartDate = ev
    ? isoToLocalDateInput(ev.starts_at, ev.all_day)
    : seed?.startsAt
      ? isoToLocalDateInput(seed.startsAt, initAllDay)
      : todayKey;
  const initEndDate = ev
    ? ev.all_day
      ? isoToLocalDateInput(
          new Date(Math.max(Date.parse(ev.starts_at), Date.parse(ev.ends_at) - 1)).toISOString(),
          true,
        )
      : isoToLocalDateInput(ev.ends_at, false)
    : seed?.endsAt
      ? isoToLocalDateInput(seed.endsAt, initAllDay)
      : initStartDate;
  const initStartTime = ev
    ? isoToLocalTimeInput(ev.starts_at)
    : seed?.startsAt
      ? isoToLocalTimeInput(seed.startsAt)
      : "10:00";
  const initEndTime = ev
    ? isoToLocalTimeInput(ev.ends_at)
    : seed?.endsAt
      ? isoToLocalTimeInput(seed.endsAt)
      : "11:00";

  const title = signal(ev?.title ?? seed?.title ?? "");
  const calendarId = signal(defaultCalId);
  const allDay = signal(initAllDay);
  const startDate = signal(initStartDate);
  const startTime = signal(initStartTime);
  const endDate = signal(initEndDate);
  const endTime = signal(initEndTime);
  const rrulePreset = signal<RrulePreset>(detectRrulePreset(ev?.rrule));
  const customRrule = signal(ev?.rrule ?? "");
  const exdates = signal<string[]>([...(ev?.exdates ?? [])]);
  const transparency = signal<CalendarEventTransparency>(ev?.transparency ?? "opaque");
  const status = signal<CalendarEventStatus>(ev?.status ?? "confirmed");
  const location = signal(ev?.location ?? "");
  const attendeesText = signal((ev?.attendees ?? []).join(", "));
  const linkedUrisText = signal((ev?.linked_uris ?? []).join(", "));
  const description = signal(ev?.description ?? "");
  const formError = signal<string | null>(null);
  const saving = signal(false);
  const deleting = signal(false);
  const startingMeeting = signal(false);

  const rruleOptions: readonly { value: RrulePreset; labelKey: Parameters<typeof t>[0] }[] = [
    { value: "none", labelKey: "calendar.event.repeatNone" },
    { value: "DAILY", labelKey: "calendar.event.repeatDaily" },
    { value: "WEEKLY", labelKey: "calendar.event.repeatWeekly" },
    { value: "MONTHLY", labelKey: "calendar.event.repeatMonthly" },
    { value: "YEARLY", labelKey: "calendar.event.repeatYearly" },
    { value: "custom", labelKey: "calendar.event.repeatCustom" },
  ];

  const transparencyItems = () => [
    { value: "opaque" as CalendarEventTransparency, label: t("calendar.event.opaque"), testID: "cal-transp-opaque" },
    { value: "transparent" as CalendarEventTransparency, label: t("calendar.event.transparent"), testID: "cal-transp-transparent" },
  ];

  const statusItems = () => [
    { value: "confirmed" as CalendarEventStatus, label: t("calendar.event.statusConfirmed"), testID: "cal-status-confirmed" },
    { value: "tentative" as CalendarEventStatus, label: t("calendar.event.statusTentative"), testID: "cal-status-tentative" },
    { value: "cancelled" as CalendarEventStatus, label: t("calendar.event.statusCancelled"), testID: "cal-status-cancelled" },
  ];

  const parsedLinkedUris = () => parseCommaSeparatedList(linkedUrisText());
  const linkedMeetingUri = () => findLinkedMeetingUri(parsedLinkedUris());

  const handleMeetingAction = async () => {
    if (!ev) return;
    const existing = linkedMeetingUri();
    if (existing) { props.onClose(); openDeepLink(existing); return; }
    startingMeeting.set(true);
    try {
      const res = await apiClient.startCalendarEventMeeting(ev.id, { space_id: ev.space_id });
      if (res.event?.linked_uris) linkedUrisText.set(res.event.linked_uris.join(", "));
      pushToast({ title: t("calendar.event.meetingStarted"), severity: "success" });
      triggerDataRefresh();
      props.onClose();
      openDeepLink(res.meeting_uri);
    } catch (err) {
      pushToast({ title: t("calendar.event.meetingStartFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
    } finally { startingMeeting.set(false); }
  };

  const handleSave = async () => {
    if (isReadOnly) return;
    const trimmedTitle = title().trim();
    if (!trimmedTitle) {
      formError.set(t("calendar.event.titleRequired"));
      return;
    }
    const startsIso = combineDateTimeToIso(startDate(), startTime(), allDay(), false);
    const endsIso = combineDateTimeToIso(endDate(), endTime(), allDay(), true);
    if (!startsIso || !endsIso || Date.parse(endsIso) <= Date.parse(startsIso)) {
      formError.set(t("calendar.event.invalidRange"));
      return;
    }
    formError.set(null);
    saving.set(true);
    try {
      const targetCal = props.calendars().find((c) => c.id === calendarId());
      const rruleValue = presetToRrule(rrulePreset(), customRrule());
      const attendees = parseCommaSeparatedList(attendeesText());
      const linkedUris = parsedLinkedUris();
      const currentExdates = exdates();

      if (ev) {
        await props.onUpdate(ev.id, {
          calendar_id: calendarId() || ev.calendar_id,
          title: trimmedTitle,
          description: description().trim(),
          location: location().trim(),
          starts_at: startsIso,
          ends_at: endsIso,
          all_day: allDay(),
          timezone: targetCal?.timezone ?? ev.timezone,
          rrule: rruleValue,
          status: status(),
          transparency: transparency(),
          exdates: currentExdates,
          attendees,
          linked_uris: linkedUris,
        });
      } else {
        await props.onCreate({
          calendar_id: calendarId(),
          title: trimmedTitle,
          description: description().trim() || undefined,
          location: location().trim() || undefined,
          starts_at: startsIso,
          ends_at: endsIso,
          all_day: allDay(),
          timezone: targetCal?.timezone ?? "UTC",
          rrule: rruleValue ?? undefined,
          status: status(),
          transparency: transparency(),
          exdates: currentExdates.length > 0 ? currentExdates : undefined,
          attendees,
          linked_uris: linkedUris,
        });
      }
      props.onClose();
    } finally {
      saving.set(false);
    }
  };

  const handleExcludeThisOccurrence = async () => {
    if (isReadOnly || !ev || !props.occurrenceStartIso) return;
    const token = ev.all_day ? props.occurrenceStartIso.slice(0, 10) : props.occurrenceStartIso;
    const next = exdates().includes(token) ? exdates() : [...exdates(), token];
    exdates.set(next);
    saving.set(true);
    try {
      await props.onUpdate(ev.id, { exdates: next });
      props.onClose();
    } finally {
      saving.set(false);
    }
  };

  const handleDelete = async () => {
    if (isReadOnly || !ev) return;
    deleting.set(true);
    try {
      await props.onDelete(ev.id);
      props.onClose();
    } finally {
      deleting.set(false);
    }
  };

  const removeExdate = (target: string) => {
    exdates.update((list) => list.filter((d) => d !== target));
  };

  return (
    <ToneSheet
      open={true}
      title={ev ? t("calendar.event.editTitle") : t("calendar.event.createTitle")}
      subtitle={ev?.rrule ? `${t("calendar.recurring")} · ${ev.rrule}` : undefined}
      widthClass="w-[520px]"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center justify-between w-full gap-2">
          <View class="flex-row items-center gap-2">
            <If when={Boolean(ev)}>
              <ToneButton
                testID="cal-event-start-meeting-btn" variant="secondary" size="sm" busy={startingMeeting()}
                label={linkedMeetingUri() ? t("calendar.event.openMeeting") : t("calendar.event.startMeeting")}
                onPress={() => void handleMeetingAction()}
              >
                <ToneIcon name="mic" size={13} class="tint-ink-secondary" />
              </ToneButton>
              <ToneButton
                testID="cal-event-open-sidepane-btn" variant="ghost" size="sm" label={t("sidepane.openInSidePane")}
                onPress={() => { if (ev) { openCalendarEventInSidePane(ev); props.onClose(); } }}
              >
                <ToneIcon name="panel-right" size={13} class="tint-ink-secondary" />
              </ToneButton>
              <ToneButton
                testID="cal-event-delete-btn" variant="danger" size="sm" disabled={isReadOnly}
                busy={deleting()} label={t("calendar.event.deleteConfirm")} onPress={() => void handleDelete()}
              />
            </If>
            <If when={Boolean(ev && ev.rrule && props.occurrenceStartIso && !isReadOnly)}>
              <ToneButton
                testID="cal-event-exclude-occurrence-btn" variant="secondary" size="sm"
                busy={saving()} label={t("calendar.event.excludeThis")} onPress={() => void handleExcludeThisOccurrence()}
              />
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <ToneButton testID="cal-event-cancel-btn" variant="ghost" size="sm" label={t("common.cancel")} onPress={props.onClose} />
            <ToneButton
              testID="cal-event-save-btn" variant="primary" size="sm" disabled={isReadOnly}
              busy={saving()} label={ev ? t("common.save") : t("common.create")} onPress={() => void handleSave()}
            />
          </View>
        </View>
      }
    >
      <View testID="cal-event-sheet" class="gap-3.5">
        <If when={isReadOnly}>
          <View testID="cal-event-readonly-banner" class="rounded-md bg-surface px-3 py-2 flex-row items-center gap-2">
            <ToneIcon name="lock" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-ink-secondary flex-1">{t("calendar.event.readOnlyNotice")}</Text>
          </View>
        </If>
        <If when={Boolean(formError())}>
          <View
            testID="cal-event-error"
            class="rounded-md bg-destructive/10 px-3 py-2 flex-row items-center gap-2"
          >
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="text-base text-destructive flex-1">{formError() ?? ""}</Text>
          </View>
        </If>

        <ToneInput
          testID="cal-event-title-input"
          label={t("calendar.event.title")}
          placeholder={t("calendar.event.titlePlaceholder")}
          value={title()}
          autoFocus={true}
          onChange={(val) => title.set(val)}
        />

        {/* Calendar Selector */}
        <View class="gap-1.5">
          <Text class="text-base text-ink-secondary">{t("calendar.event.calendar")}</Text>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={selectableCalendars()} key={(c) => c.id}>
              {(cal) => {
                const selected = () => calendarId() === cal().id;
                return (
                  <Button
                    testID={`cal-event-cal-${cal().id}`}
                    disabled={isReadOnly}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => { if (!isReadOnly) calendarId.set(cal().id); }}
                    class={`min-h-8 py-1 px-2.5 rounded-full flex-row items-center gap-1.5 ${
                      selected()
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-group hover:bg-tint-field"
                    }`}
                  >
                    <View class={`h-2 w-2 rounded-full ${resolveCalendarDotClass(cal().color)}`} />
                    <Text class="text-base text-foreground">{cal().name}</Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        {/* All-Day Switch */}
        <View class="flex-row items-center justify-between rounded-md bg-surface border border-border px-3 py-2">
          <Text class="text-base text-foreground">{t("calendar.event.allDay")}</Text>
          <ToneSwitch
            testID="cal-event-allday-switch"
            size="sm"
            checked={allDay()}
            accessibilityLabel={t("calendar.event.allDay")}
            onChange={(checked) => allDay.set(checked)}
          />
        </View>

        {/* Date & Time Inputs */}
        <View class="flex-row gap-2.5">
          <View class="flex-1">
            <ToneInput
              testID="cal-event-start-date"
              label={t("calendar.event.startDate")}
              placeholder="YYYY-MM-DD"
              value={startDate()}
              onChange={(val) => startDate.set(val)}
            />
          </View>
          <If when={!allDay()}>
            <View class="w-[120px]">
              <ToneInput
                testID="cal-event-start-time"
                label={t("calendar.event.startTime")}
                placeholder="09:00"
                value={startTime()}
                onChange={(val) => startTime.set(val)}
              />
            </View>
          </If>
        </View>

        <View class="flex-row gap-2.5">
          <View class="flex-1">
            <ToneInput
              testID="cal-event-end-date"
              label={t("calendar.event.endDate")}
              placeholder="YYYY-MM-DD"
              value={endDate()}
              onChange={(val) => endDate.set(val)}
            />
          </View>
          <If when={!allDay()}>
            <View class="w-[120px]">
              <ToneInput
                testID="cal-event-end-time"
                label={t("calendar.event.endTime")}
                placeholder="10:00"
                value={endTime()}
                onChange={(val) => endTime.set(val)}
              />
            </View>
          </If>
        </View>

        {/* RRULE Presets */}
        <View class="gap-1.5">
          <Text class="text-base text-ink-secondary">{t("calendar.event.repeat")}</Text>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={rruleOptions} key={(opt) => opt.value}>
              {(opt) => {
                const selected = () => rrulePreset() === opt().value;
                return (
                  <Button
                    testID={`cal-rrule-${opt().value}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => rrulePreset.set(opt().value)}
                    class={`min-h-8 py-1 px-2.5 rounded-full items-center justify-center ${
                      selected()
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-group hover:bg-tint-field"
                    }`}
                  >
                    <Text class={`text-base ${selected() ? "text-foreground" : "text-ink-secondary"}`}>
                      {t(opt().labelKey)}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
          <If when={rrulePreset() === "custom"}>
            <ToneInput
              testID="cal-event-rrule-custom"
              placeholder={t("calendar.event.rruleCustomPlaceholder")}
              value={customRrule()}
              inputClass="font-mono text-sm"
              onChange={(val) => customRrule.set(val)}
            />
          </If>
        </View>

        {/* EXDATE chips */}
        <If when={exdates().length > 0}>
          <View class="gap-1.5">
            <Text class="text-sm text-ink-secondary">{t("calendar.event.exdates")}</Text>
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <Each of={exdates()} key={(d) => d}>
                {(d) => (
                  <View class="flex-row items-center gap-1 rounded-full bg-tint-field px-2 py-0.5">
                    <Text class="text-xs font-mono text-ink-secondary">{d()}</Text>
                    <Button
                      testID={`cal-exdate-remove-${d()}`}
                      accessibilityLabel={t("common.remove")}
                      onPress={() => removeExdate(d())}
                      class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                    >
                      <ToneIcon name="x" size={10} class="tint-ink-secondary" />
                    </Button>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* Transparency & Status */}
        <View class="gap-1.5">
          <Text class="text-base text-ink-secondary">{t("calendar.event.transparency")}</Text>
          <ToneSegmented
            testID="cal-event-transparency"
            size="sm"
            items={transparencyItems()}
            value={transparency}
            onChange={(val) => transparency.set(val)}
          />
        </View>

        <View class="gap-1.5">
          <Text class="text-base text-ink-secondary">{t("calendar.event.status")}</Text>
          <ToneSegmented
            testID="cal-event-status"
            size="sm"
            items={statusItems()}
            value={status}
            onChange={(val) => status.set(val)}
          />
        </View>

        <ToneInput
          testID="cal-event-location-input"
          label={t("calendar.event.location")}
          placeholder={t("calendar.event.locationPlaceholder")}
          value={location()}
          onChange={(val) => location.set(val)}
        />

        <ToneInput
          testID="cal-event-attendees-input"
          label={t("calendar.event.attendees")}
          placeholder={t("calendar.event.attendeesPlaceholder")}
          value={attendeesText()}
          onChange={(val) => attendeesText.set(val)}
        />

        <View class="gap-1.5">
          <ToneInput
            testID="cal-event-linked-uris-input"
            label={t("calendar.event.linkedUris")}
            placeholder={t("calendar.event.linkedUrisPlaceholder")}
            value={linkedUrisText()}
            onChange={(val) => linkedUrisText.set(val)}
          />
          <If when={parsedLinkedUris().length > 0}>
            <View class="flex-row items-center gap-1.5 flex-wrap pt-0.5">
              <Each of={parsedLinkedUris()} key={(u, idx) => `${idx}-${u}`}>
                {(uri, idx) => (
                  <Button
                    testID={`cal-linked-uri-${idx()}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => {
                      props.onClose();
                      if (findLinkedMeetingUri([uri()])) openDeepLink(uri());
                      else dispatchHomeWidgetUri(uri());
                    }}
                    class="min-h-7 py-0.5 px-2.5 rounded-full bg-cobalt/10 hover:bg-cobalt/20 flex-row items-center gap-1"
                  >
                    <ToneIcon name="link" size={11} class="tint-cobalt shrink-0" />
                    <Text class="text-sm font-mono text-cobalt truncate max-w-[220px]">{uri()}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>

        <ToneInput
          testID="cal-event-description-input"
          label={t("calendar.event.description")}
          placeholder={t("calendar.event.descriptionPlaceholder")}
          multiline={true}
          value={description()}
          inputClass="min-h-[96px]"
          onChange={(val) => description.set(val)}
        />

        <If when={Boolean(ev?.external_uid)}>
          <View class="flex-row items-center gap-2">
            <ToneBadge label={`UID: ${ev?.external_uid ?? ""}`} tone="neutral" />
          </View>
        </If>
      </View>
    </ToneSheet>
  );
}
