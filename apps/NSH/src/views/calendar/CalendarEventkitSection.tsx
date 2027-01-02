/**
 * CalendarEventkitSection — Local macOS Apple Calendar (EventKit) aggregation section
 * inside CalendarSubscriptionTab. Gracefully degrades on headless/non-macOS runtimes.
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  createEventKitSyncController,
  type EventKitAuthStatus,
  type EventKitSyncState,
} from "../../lib/eventkitSync";
import { t } from "../../lib/i18n";
import { pushToast, triggerDataRefresh } from "../../lib/store";
import { G2, MOTION, ToneButton, ToneIcon } from "../../ui";
import { resolveCalendarDotClass } from "./calendarModel";

export interface CalendarEventkitSectionProps {
  spaceId: string;
  onSynced?: () => void;
}

function resolveAuthStatusLabel(status: EventKitAuthStatus): string {
  if (status === "authorized") return t("calendar.eventkit.statusAuthorized");
  if (status === "denied") return t("calendar.eventkit.statusDenied");
  if (status === "restricted") return t("calendar.eventkit.statusRestricted");
  if (status === "write_only") return t("calendar.eventkit.statusWriteOnly");
  return t("calendar.eventkit.statusNotDetermined");
}

export function CalendarEventkitSection(props: CalendarEventkitSectionProps): JSX.Element {
  const controller = createEventKitSyncController({
    getSpaceId: () => props.spaceId,
    onSynced: (res) => {
      pushToast({ title: t("calendar.eventkit.syncedToast", { upserted: res.total_upserted, unchanged: res.total_unchanged }), severity: "success" });
      triggerDataRefresh(); props.onSynced?.();
    },
  });

  const ekState = signal<EventKitSyncState>(controller.getState());
  const unsub = controller.subscribe((next) => ekState.set(next));
  const stopPump = controller.start();

  void controller.refreshStatus().then((res) => (res.authorized ? controller.listCalendars() : undefined)).catch(() => {
    // Graceful degradation on headless/non-macOS platforms
  });
  cleanup(() => { unsub(); stopPump(); });

  const isSupported = () => ekState().supported && ekState().status !== "unsupported";

  return (
    <View testID="cal-eventkit-section" class="pt-2.5 border-t border-border gap-2">
      <Text class="text-sm font-medium text-foreground">{t("calendar.eventkit.title")}</Text>
      <If
        when={isSupported()}
        else={
          <View testID="cal-ek-unsupported" class="rounded-md bg-surface px-3 py-2 flex-row items-center gap-2">
            <ToneIcon name="info" size={14} class="tint-ink-tertiary shrink-0" />
            <Text class="text-sm text-ink-secondary flex-1">{t("calendar.eventkit.unsupportedNotice")}</Text>
          </View>
        }
      >
        <If when={Boolean(ekState().lastError)}>
          <View testID="cal-ek-error" class="rounded-md bg-destructive/10 px-3 py-2 flex-row items-center gap-2">
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="text-sm text-destructive flex-1">{ekState().lastError ?? ""}</Text>
          </View>
        </If>

        <View class="rounded-md bg-surface px-3 py-2 flex-row items-center justify-between gap-2">
          <Text testID="cal-ek-status-label" class="text-sm text-ink-secondary flex-1">{resolveAuthStatusLabel(ekState().status)}</Text>
          <If when={!ekState().authorized}>
            <ToneButton
              testID="cal-ek-request-access-btn" variant="secondary" size="sm" busy={ekState().requestingAccess}
              label={t("calendar.eventkit.requestAccessCta")} onPress={() => void controller.requestAccess().catch(() => {})}
            />
          </If>
        </View>

        <If when={ekState().authorized}>
          <View class="gap-1.5">
            <If
              when={ekState().calendars.length > 0}
              else={<View class="rounded-md bg-surface px-3 py-2"><Text class="text-sm text-ink-tertiary">{t("calendar.eventkit.emptyCalendars")}</Text></View>}
            >
              <Each of={ekState().calendars} key={(c) => c.calendarIdentifier}>
                {(cal) => {
                  const selected = () => ekState().selectedCalendarIds.includes(cal().calendarIdentifier);
                  return (
                    <Button
                      testID={`cal-ek-cal-${cal().calendarIdentifier}`} style={{ ...G2, ...MOTION.press }}
                      onPress={() => controller.toggleCalendar(cal().calendarIdentifier)}
                      class={`flex-row items-center justify-between gap-2 rounded-md px-3 py-2 ${selected() ? "bg-tint-strong" : "bg-surface hover:bg-tint-field"}`}
                    >
                      <View class="flex-row items-center gap-2 min-w-0 flex-1">
                        <View class={`h-4 w-4 rounded-xs items-center justify-center shrink-0 ${selected() ? "bg-primary" : "border border-border bg-background"}`}>
                          <If when={selected()}><ToneIcon name="check" size={11} class="tint-primary-foreground" /></If>
                        </View>
                        <View class={`h-2 w-2 rounded-full shrink-0 ${resolveCalendarDotClass(cal().colorHex ?? "")}`} />
                        <View class="min-w-0 flex-1">
                          <Text class="text-sm text-foreground truncate">{cal().title}</Text>
                          <If when={Boolean(cal().sourceTitle)}><Text class="text-xs text-ink-tertiary truncate">{cal().sourceTitle}</Text></If>
                        </View>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </If>

            <If when={Boolean(ekState().lastResult)}>
              <Text testID="cal-ek-last-sync" class="text-xs text-ink-tertiary tabular-nums">
                {t("calendar.eventkit.lastSyncedSummary", {
                  upserted: ekState().lastResult?.total_upserted ?? 0,
                  unchanged: ekState().lastResult?.total_unchanged ?? 0,
                  deleted: ekState().lastResult?.total_soft_deleted ?? 0,
                })}
              </Text>
            </If>

            <View class="flex-row items-center justify-end pt-0.5">
              <ToneButton
                testID="cal-ek-sync-btn" variant="primary" size="sm" busy={ekState().syncing}
                disabled={ekState().selectedCalendarIds.length === 0} label={t("calendar.eventkit.syncNowCta")}
                onPress={() => void controller.syncNow({ spaceId: props.spaceId }).catch(() => {})}
              />
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}
