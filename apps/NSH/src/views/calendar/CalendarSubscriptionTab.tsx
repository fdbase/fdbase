/**
 * CalendarSubscriptionTab — Subscriptions & Sync tab inside CalendarManagerDialog.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarSummary, CreateIcsSubscriptionRequest } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import { CalendarCaldavSection } from "./CalendarCaldavSection";
import { CalendarEventkitSection } from "./CalendarEventkitSection";
import { HOLIDAY_SUBSCRIPTION_PRESETS, type HolidaySubscriptionPreset } from "./calendarLunar";
import { CALENDAR_COLOR_OPTIONS, resolveCalendarDotClass } from "./calendarModel";

const INTERVALS = [
  { secs: 900, labelKey: "calendar.sub.interval15m" },
  { secs: 3600, labelKey: "calendar.sub.interval1h" },
  { secs: 21600, labelKey: "calendar.sub.interval6h" },
  { secs: 86400, labelKey: "calendar.sub.interval24h" },
] as const;

export interface CalendarSubscriptionTabProps {
  spaceId: string;
  calendars: () => CalendarSummary[];
  syncingCalendarIds?: () => Set<string>;
  onCreateSubscription: (body: CreateIcsSubscriptionRequest) => Promise<void>;
  onTriggerSync: (calendarId: string) => Promise<void>;
  onDelete: (calendarId: string) => Promise<void>;
}

const isValidUrl = (raw: string) => /^(?:https?|webcal):\/\//i.test(raw.trim());

export function CalendarSubscriptionTab(props: CalendarSubscriptionTabProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const subName = signal("");
  const subUrl = signal("");
  const subColor = signal(CALENDAR_COLOR_OPTIONS[0].hex);
  const subInterval = signal(3600);
  const busy = signal(false);
  const formError = signal<string | null>(null);

  const externalCalendars = () =>
    props.calendars().filter((c) => Boolean(c.source_kind) && c.source_kind !== "native");

  const isSubscribed = (p: HolidaySubscriptionPreset) =>
    props.calendars().some(
      (c) => (c.sync_url && c.sync_url.includes(p.syncUrl.split("?")[0])) || c.name === p.nameZh || c.name === p.nameEn,
    );

  const subscribePreset = async (p: HolidaySubscriptionPreset) => {
    busy.set(true); formError.set(null);
    try {
      await props.onCreateSubscription({
        space_id: props.spaceId, name: isZh() ? p.nameZh : p.nameEn, description: isZh() ? p.descZh : p.descEn,
        color: p.color, timezone: p.timezone, sync_url: p.syncUrl, fallback_urls: [...p.fallbackUrls], sync_interval_secs: p.syncIntervalSecs,
      });
    } catch (err) { formError.set(err instanceof Error ? err.message : String(err)); } finally { busy.set(false); }
  };

  const createCustom = async () => {
    const trimmedUrl = subUrl().trim();
    const trimmedName = subName().trim();
    if (!isValidUrl(trimmedUrl)) { formError.set(t("calendar.sub.invalidUrl")); return; }
    if (!trimmedName) return;
    busy.set(true); formError.set(null);
    try {
      await props.onCreateSubscription({ space_id: props.spaceId, name: trimmedName, color: subColor(), timezone: "Asia/Shanghai", sync_url: trimmedUrl, sync_interval_secs: subInterval() });
      subName.set(""); subUrl.set("");
    } catch (err) { formError.set(err instanceof Error ? err.message : String(err)); } finally { busy.set(false); }
  };

  const handleDelete = async (calendarId: string) => {
    busy.set(true);
    try { await props.onDelete(calendarId); } finally { busy.set(false); }
  };

  return (
    <Scroll class="max-h-[460px]" contentClass="gap-3.5 pb-1">
      <If when={Boolean(formError())}>
        <View testID="cal-sub-error" class="rounded-md bg-destructive/10 px-3 py-2 flex-row items-center gap-2">
          <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
          <Text class="text-sm text-destructive flex-1">{formError() ?? ""}</Text>
        </View>
      </If>

      <View class="gap-1.5">
        <If
          when={externalCalendars().length > 0}
          else={<View class="rounded-md bg-surface px-3 py-2.5"><Text class="text-sm text-ink-tertiary">{t("calendar.sub.empty")}</Text></View>}
        >
          <Each of={externalCalendars()} key={(cal) => cal.id}>
            {(cal) => {
              const hasError = () => cal().sync_status === "error" || cal().sync_status === "reauth_required";
              const isSyncing = () => Boolean(props.syncingCalendarIds?.().has(cal().id));
              return (
                <View testID={`cal-sub-row-${cal().id}`} style={G2} class="flex-row items-center justify-between gap-2 rounded-md bg-surface px-3 py-2">
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <View class={`h-2.5 w-2.5 rounded-full shrink-0 ${resolveCalendarDotClass(cal().color)}`} />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-base font-medium text-foreground truncate">{cal().name}</Text>
                        <If when={Boolean(cal().read_only)}><ToneBadge label={t("calendar.event.readOnlyBadge")} tone="neutral" /></If>
                        <If when={hasError()}><View class="h-1.5 w-1.5 rounded-full bg-warning shrink-0" /></If>
                      </View>
                      <Text style={{ numberOfLines: 1 }} class={`text-xs truncate ${hasError() ? "text-attention" : "text-ink-tertiary"}`}>
                        {hasError() ? (cal().last_sync_error ?? t("calendar.sync.errorHint")) : (cal().sync_url ?? t("calendar.sync.never"))}
                      </Text>
                    </View>
                  </View>
                  <View class="flex-row items-center gap-1 shrink-0">
                    <If when={cal().source_kind !== "eventkit_local"}>
                      <ToneButton testID={`cal-sub-sync-${cal().id}`} variant="ghost" size="icon" disabled={busy() || isSyncing()} accessibilityLabel={t("calendar.sync.retry")} onPress={() => void props.onTriggerSync(cal().id)}>
                        <ToneIcon name="refresh-cw" size={13} class="tint-ink-secondary" />
                      </ToneButton>
                    </If>
                    <ToneButton testID={`cal-sub-delete-${cal().id}`} variant="ghost" size="icon" disabled={busy()} accessibilityLabel={t("common.delete")} onPress={() => void handleDelete(cal().id)}>
                      <ToneIcon name="trash-2" size={13} class="tint-destructive" />
                    </ToneButton>
                  </View>
                </View>
              );
            }}
          </Each>
        </If>
      </View>

      <View class="pt-2.5 border-t border-border gap-2">
        <Text class="text-sm font-medium text-foreground">{t("calendar.sub.presetsTitle")}</Text>
        <View class="gap-1.5">
          <Each of={HOLIDAY_SUBSCRIPTION_PRESETS} key={(p) => p.id}>
            {(preset) => {
              const sub = () => isSubscribed(preset());
              return (
                <View testID={`cal-sub-preset-row-${preset().id}`} class="flex-row items-center justify-between gap-2 rounded-md bg-surface px-3 py-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-sm font-medium text-foreground truncate">{isZh() ? preset().nameZh : preset().nameEn}</Text>
                    <Text style={{ numberOfLines: 1 }} class="text-xs text-ink-tertiary truncate">{isZh() ? preset().descZh : preset().descEn}</Text>
                  </View>
                  <ToneButton
                    testID={`cal-sub-preset-${preset().id}`} variant={sub() ? "ghost" : "secondary"} size="sm"
                    disabled={busy() || sub()} label={sub() ? t("calendar.sub.subscribed") : t("calendar.sub.subscribePreset")}
                    onPress={() => void subscribePreset(preset())}
                  />
                </View>
              );
            }}
          </Each>
        </View>
      </View>

      <View class="pt-2.5 border-t border-border gap-2.5">
        <ToneInput testID="cal-sub-url-input" label={t("calendar.sub.url")} placeholder={t("calendar.sub.urlPlaceholder")} value={subUrl()} onChange={(val) => { subUrl.set(val); formError.set(null); }} />
        <ToneInput testID="cal-sub-name-input" label={t("calendar.mgr.name")} placeholder={t("calendar.mgr.namePlaceholder")} value={subName()} onChange={(val) => subName.set(val)} />
        <View class="gap-1">
          <Text class="text-sm text-ink-secondary">{t("calendar.sub.interval")}</Text>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={INTERVALS} key={(opt) => String(opt.secs)}>
              {(opt) => (
                <Button
                  testID={`cal-sub-interval-${opt().secs}`} style={MOTION.press} onPress={() => subInterval.set(opt().secs)}
                  class={`min-h-7 py-1 px-2.5 rounded-full ${subInterval() === opt().secs ? "bg-tint-strong border border-outline" : "bg-tint-group hover:bg-tint-field"}`}
                >
                  <Text class="text-sm text-foreground">{t(opt().labelKey)}</Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
        <View class="flex-row items-center justify-between gap-2 pt-1">
          <View class="flex-row items-center gap-1.5">
            <Each of={CALENDAR_COLOR_OPTIONS} key={(opt) => opt.id}>
              {(opt) => (
                <Button
                  testID={`cal-sub-color-${opt().id}`} accessibilityLabel={isZh() ? opt().labelZh : opt().labelEn}
                  style={MOTION.press} onPress={() => subColor.set(opt().hex)}
                  class={`h-6 w-6 rounded-full items-center justify-center ${subColor().toLowerCase() === opt().hex.toLowerCase() ? "border border-foreground" : ""}`}
                >
                  <View class={`h-3.5 w-3.5 rounded-full ${opt().dotClass}`} />
                </Button>
              )}
            </Each>
          </View>
          <ToneButton testID="cal-sub-add-btn" variant="primary" size="sm" busy={busy()} disabled={!subName().trim() || !subUrl().trim()} label={t("calendar.sub.addCta")} onPress={() => void createCustom()} />
        </View>
      </View>

      <CalendarCaldavSection spaceId={props.spaceId} />

      <CalendarEventkitSection spaceId={props.spaceId} />
    </Scroll>
  );
}
