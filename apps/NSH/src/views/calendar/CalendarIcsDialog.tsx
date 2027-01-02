/**
 * CalendarIcsDialog — RFC 5545 (.ics) import & export modal.
 */
import { type JSX, Picker, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { CalendarSummary, ImportIcsResponse } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneInput,
} from "../../ui";
import { resolveCalendarDotClass } from "./calendarModel";

export interface CalendarIcsDialogProps {
  open: boolean;
  calendars: () => CalendarSummary[];
  initialCalendarId: string | null;
  onClose: () => void;
  onImport: (calendarId: string, icsContent: string) => Promise<ImportIcsResponse>;
  onExport: (calendarId: string) => Promise<string>;
}

export function CalendarIcsDialog(props: CalendarIcsDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CalendarIcsDialogInner
        calendars={props.calendars}
        initialCalendarId={props.initialCalendarId}
        onClose={props.onClose}
        onImport={props.onImport}
        onExport={props.onExport}
      />
    </If>
  );
}

interface InnerProps {
  calendars: () => CalendarSummary[];
  initialCalendarId: string | null;
  onClose: () => void;
  onImport: (calendarId: string, icsContent: string) => Promise<ImportIcsResponse>;
  onExport: (calendarId: string) => Promise<string>;
}

function CalendarIcsDialogInner(props: InnerProps): JSX.Element {
  const defaultId =
    props.initialCalendarId ??
    props.calendars().find((c) => c.is_default)?.id ??
    props.calendars()[0]?.id ??
    "";
  const targetCalendarId = signal(defaultId);
  const icsInput = signal("");
  const exportedIcs = signal("");
  const pickingFile = signal(false);
  const importing = signal(false);
  const exporting = signal(false);

  const handlePickFile = async () => {
    if (pickingFile() || importing()) return;
    pickingFile.set(true);
    try {
      const picked = await Picker.pickFiles({
        multiple: false,
        filters: [{ name: "iCalendar", extensions: ["ics"] }],
      });
      const first = picked[0];
      if (!first) return;
      if (first.status === "tooLarge" || !first.file) {
        pushToast({ title: t("calendar.ics.pickFileTooLarge"), severity: "warning" });
        return;
      }
      const rawText = await first.file.text();
      const normalized = rawText.replace(/^\uFEFF/, "");
      if (!normalized.trim()) {
        pushToast({ title: t("calendar.ics.pickFileEmpty"), severity: "warning" });
        return;
      }
      icsInput.set(normalized);
      if (first.name) {
        pushToast({
          title: t("calendar.ics.pickFileLoaded", { name: first.name }),
          severity: "neutral",
        });
      }
    } catch (err) {
      pushToast({
        title: t("calendar.ics.pickFileFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      pickingFile.set(false);
    }
  };

  const handleImport = async () => {
    const calId = targetCalendarId();
    const content = icsInput().trim();
    if (!calId || !content) return;
    importing.set(true);
    try {
      await props.onImport(calId, content);
      icsInput.set("");
    } finally {
      importing.set(false);
    }
  };

  const handleExport = async () => {
    const calId = targetCalendarId();
    if (!calId) return;
    exporting.set(true);
    try {
      const content = await props.onExport(calId);
      exportedIcs.set(content);
    } finally {
      exporting.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      testID="cal-ics-dialog"
      title={t("calendar.ics.title")}
      description={t("calendar.ics.desc")}
      widthClass="w-[560px]"
      showCloseButton={true}
      onClose={props.onClose}
    >
      {/* Target Calendar Selector */}
      <View class="gap-1.5">
        <Text class="text-base text-ink-secondary">{t("calendar.ics.targetCalendar")}</Text>
        <View class="flex-row items-center gap-1.5 flex-wrap">
          <Each of={props.calendars()} key={(cal) => cal.id}>
            {(cal) => {
              const selected = () => targetCalendarId() === cal().id;
              return (
                <Button
                  testID={`cal-ics-cal-${cal().id}`}
                  style={{ ...G2, ...MOTION.press }}
                  onPress={() => targetCalendarId.set(cal().id)}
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

      {/* Import Section */}
      <View class="gap-2 pt-2 border-t border-border">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-lg font-medium text-foreground">{t("calendar.ics.importSection")}</Text>
          <ToneButton
            testID="cal-ics-pick-file-btn"
            variant="secondary"
            size="sm"
            busy={pickingFile()}
            disabled={importing()}
            label={t("calendar.ics.pickFileCta")}
            onPress={() => void handlePickFile()}
          />
        </View>
        <ToneInput
          testID="cal-ics-input"
          multiline={true}
          placeholder={t("calendar.ics.importPlaceholder")}
          value={icsInput()}
          inputClass="min-h-[110px] font-mono text-sm"
          onChange={(val) => icsInput.set(val)}
        />
        <View class="flex-row justify-end">
          <ToneButton
            testID="cal-ics-import-btn"
            variant="primary"
            size="sm"
            busy={importing()}
            disabled={!targetCalendarId() || !icsInput().trim()}
            label={t("calendar.ics.importCta")}
            onPress={() => void handleImport()}
          />
        </View>
      </View>

      {/* Export Section */}
      <View class="gap-2 pt-2 border-t border-border">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-lg font-medium text-foreground">{t("calendar.ics.exportSection")}</Text>
          <View class="flex-row items-center gap-1.5">
            <If when={Boolean(exportedIcs())}>
              <ToneCopyButton
                testID="cal-ics-copy-btn"
                text={() => exportedIcs()}
                size="sm"
                label={t("settings.detail.copy")}
              />
            </If>
            <ToneButton
              testID="cal-ics-export-btn"
              variant="secondary"
              size="sm"
              busy={exporting()}
              disabled={!targetCalendarId()}
              label={t("calendar.ics.exportCta")}
              onPress={() => void handleExport()}
            />
          </View>
        </View>
        <If when={Boolean(exportedIcs())}>
          <Scroll
            testID="cal-ics-export-preview"
            style={G2}
            class="rounded-md bg-code-bg border border-border max-h-[130px]"
            contentClass="p-2.5"
          >
            <Text class="text-sm font-mono text-ink-secondary">{exportedIcs()}</Text>
          </Scroll>
        </If>
      </View>
    </ToneDialog>
  );
}
