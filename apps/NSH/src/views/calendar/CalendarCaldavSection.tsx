/**
 * CalendarCaldavSection — Open-standard CalDAV discovery & connection form
 * (iCloud, Nextcloud, Fastmail, Lark CalDAV, DingTalk CalDAV) inside CalendarSubscriptionTab.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { pushToast, triggerDataRefresh } from "../../lib/store";
import type { CalDavDiscoveredCalendar } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneInput, ToneSwitch } from "../../ui";
import { resolveCalendarDotClass } from "./calendarModel";

export interface CalendarCaldavSectionProps {
  spaceId: string;
  onConnected?: () => void;
}

export function CalendarCaldavSection(props: CalendarCaldavSectionProps): JSX.Element {
  const serverUrl = signal("");
  const username = signal("");
  const password = signal("");
  const discovered = signal<CalDavDiscoveredCalendar[]>([]);
  const hasDiscovered = signal(false);
  const selectedUrls = signal<Set<string>>(new Set());
  const allowWrite = signal(false);
  const discovering = signal(false);
  const connecting = signal(false);
  const formError = signal<string | null>(null);

  const selectedCount = () => selectedUrls().size;
  const toggleCalendar = (calendarUrl: string) => {
    selectedUrls.update((prev) => {
      const next = new Set(prev);
      if (next.has(calendarUrl)) next.delete(calendarUrl);
      else next.add(calendarUrl);
      return next;
    });
  };

  const handleDiscover = async () => {
    const url = serverUrl().trim();
    const user = username().trim();
    const pass = password();
    if (!url || !user || !pass) { formError.set(t("calendar.caldav.invalidInput")); return; }
    discovering.set(true); formError.set(null);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      const res = await apiClient.discoverCaldavCalendars({ space_id: props.spaceId, server_url: url, username: user, password: pass, timezone: tz });
      const list = Array.isArray(res.calendars) ? res.calendars : [];
      discovered.set(list); hasDiscovered.set(true); selectedUrls.set(new Set(list.map((c) => c.calendar_url)));
    } catch (err) { formError.set(err instanceof Error ? err.message : String(err)); } finally { discovering.set(false); }
  };

  const handleConnect = async () => {
    const targets = discovered().filter((c) => selectedUrls().has(c.calendar_url));
    if (targets.length === 0) { formError.set(t("calendar.caldav.selectAtLeastOne")); return; }
    connecting.set(true); formError.set(null);
    let connectedCount = 0;
    try {
      const user = username().trim(); const pass = password(); const enableWrite = allowWrite();
      for (const cal of targets) {
        await apiClient.connectCaldavCalendar({
          space_id: props.spaceId, calendar_url: cal.calendar_url, username: user, password: pass, name: cal.name,
          description: cal.description || undefined, color: cal.color ?? undefined, timezone: cal.timezone || undefined,
          allow_write: enableWrite && !cal.read_only,
        });
        connectedCount += 1;
      }
      password.set(""); discovered.set([]); hasDiscovered.set(false); selectedUrls.set(new Set()); allowWrite.set(false);
      pushToast({ title: t("calendar.caldav.connected", { count: connectedCount }), severity: "success" });
      triggerDataRefresh(); props.onConnected?.();
    } catch (err) {
      if (connectedCount > 0) { triggerDataRefresh(); props.onConnected?.(); }
      formError.set(err instanceof Error ? err.message : String(err));
    } finally { connecting.set(false); }
  };

  return (
    <View testID="cal-caldav-section" class="pt-2.5 border-t border-border gap-2.5">
      <View class="gap-0.5">
        <Text class="text-sm font-medium text-foreground">{t("calendar.caldav.title")}</Text>
        <Text class="text-xs text-ink-tertiary">{t("calendar.caldav.desc")}</Text>
      </View>

      <If when={Boolean(formError())}>
        <View testID="cal-caldav-error" class="rounded-md bg-destructive/10 px-3 py-2 flex-row items-center gap-2">
          <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
          <Text class="text-sm text-destructive flex-1">{formError() ?? ""}</Text>
        </View>
      </If>

      <ToneInput
        testID="cal-caldav-url-input" label={t("calendar.caldav.serverUrl")}
        placeholder={t("calendar.caldav.serverUrlPlaceholder")} value={serverUrl()}
        onChange={(val) => { serverUrl.set(val); formError.set(null); }}
      />
      <View class="flex-row gap-2">
        <View class="flex-1">
          <ToneInput
            testID="cal-caldav-user-input" label={t("calendar.caldav.username")}
            placeholder={t("calendar.caldav.usernamePlaceholder")} value={username()}
            onChange={(val) => { username.set(val); formError.set(null); }}
          />
        </View>
        <View class="flex-1">
          <ToneInput
            testID="cal-caldav-pass-input" label={t("calendar.caldav.password")}
            placeholder={t("calendar.caldav.passwordPlaceholder")} masked={true} revealToggle={true}
            value={password()} onChange={(val) => { password.set(val); formError.set(null); }}
          />
        </View>
      </View>

      <View class="flex-row items-center justify-end">
        <ToneButton
          testID="cal-caldav-discover-btn" variant="secondary" size="sm" busy={discovering()}
          disabled={connecting() || !serverUrl().trim() || !username().trim() || !password()}
          label={t("calendar.caldav.discoverCta")} onPress={() => void handleDiscover()}
        />
      </View>

      <If when={hasDiscovered()}>
        <View testID="cal-caldav-discovered-list" class="gap-2">
          <If
            when={discovered().length > 0}
            else={<View class="rounded-md bg-surface px-3 py-2"><Text class="text-sm text-ink-tertiary">{t("calendar.caldav.discoveredEmpty")}</Text></View>}
          >
            <View class="gap-1.5">
              <Each of={discovered()} key={(c) => c.calendar_url}>
                {(cal, idx) => {
                  const checked = () => selectedUrls().has(cal().calendar_url);
                  return (
                    <Button
                      testID={`cal-caldav-item-${idx()}`} style={{ ...G2, ...MOTION.press }}
                      onPress={() => toggleCalendar(cal().calendar_url)}
                      class={`flex-row items-center justify-between gap-2 rounded-md px-3 py-2 ${checked() ? "bg-tint-strong" : "bg-surface hover:bg-tint-field"}`}
                    >
                      <View class="flex-row items-center gap-2 min-w-0 flex-1">
                        <View class={`h-4 w-4 rounded-xs items-center justify-center shrink-0 ${checked() ? "bg-primary" : "border border-border bg-background"}`}>
                          <If when={checked()}><ToneIcon name="check" size={11} class="tint-primary-foreground" /></If>
                        </View>
                        <View class={`h-2 w-2 rounded-full shrink-0 ${resolveCalendarDotClass(cal().color ?? "")}`} />
                        <View class="min-w-0 flex-1">
                          <Text class="text-sm text-foreground truncate">{cal().name}</Text>
                          <Text class="text-xs text-ink-tertiary truncate">{cal().description || cal().timezone}</Text>
                        </View>
                      </View>
                      <If when={cal().read_only}><ToneBadge label={t("calendar.caldav.remoteReadOnly")} tone="neutral" /></If>
                    </Button>
                  );
                }}
              </Each>
            </View>
            <View class="flex-row items-center justify-between rounded-md bg-surface px-3 py-2 gap-2">
              <Text class="text-sm text-foreground flex-1">{t("calendar.caldav.allowWrite")}</Text>
              <ToneSwitch testID="cal-caldav-allow-write-switch" size="sm" checked={allowWrite()} accessibilityLabel={t("calendar.caldav.allowWrite")} onChange={(val) => allowWrite.set(val)} />
            </View>
            <View class="flex-row items-center justify-end">
              <ToneButton
                testID="cal-caldav-connect-btn" variant="primary" size="sm" busy={connecting()}
                disabled={selectedCount() === 0} label={t("calendar.caldav.connectCta", { count: selectedCount() })}
                onPress={() => void handleConnect()}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
