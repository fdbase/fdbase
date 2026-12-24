import { type ChangeEvent, useState } from "react";

import { calendarApi } from "@/api/calendar";
import { CALENDAR_COLOR_OPTIONS } from "@/components/calendar/calendar-styles";
import { ToneAlert } from "@/components/ui/alert";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { COMMON_IANA_TIMEZONES, normalizeTimeZone } from "@/lib/ext-calendar-grid";
import { formatHumanError, type PresentedHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  Calendar,
  CalendarColorToken,
  CalendarVisibility,
  ImportICSResponse,
} from "@/types/calendar";

export interface CalendarFormDialogProps {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  defaultTimezone: string;
  editingCalendar: Calendar | null;
  onSaved: (cal: Calendar) => void;
}

export function CalendarFormDialog({
  open,
  onClose,
  spaceSlug,
  defaultTimezone,
  editingCalendar,
  onSaved,
}: CalendarFormDialogProps) {
  const { toneLocale, t } = useI18n();
  const [name, setName] = useState(() => editingCalendar?.name ?? "");
  const [colorToken, setColorToken] = useState<CalendarColorToken>(
    () => editingCalendar?.color_token ?? "accent",
  );
  const [timezone, setTimezone] = useState(() =>
    normalizeTimeZone(editingCalendar?.timezone ?? defaultTimezone),
  );
  const [description, setDescription] = useState(() => editingCalendar?.description ?? "");
  const [visibility, setVisibility] = useState<CalendarVisibility>(
    () => editingCalendar?.visibility ?? "shared",
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<PresentedHumanError | null>(null);

  const formKey = open ? `${editingCalendar?.id ?? "new"}:${defaultTimezone}` : "closed";
  const [prevFormKey, setPrevFormKey] = useState(formKey);
  if (prevFormKey !== formKey) {
    setPrevFormKey(formKey);
    if (open) {
      setFormError(null);
      if (editingCalendar) {
        setName(editingCalendar.name);
        setColorToken(editingCalendar.color_token);
        setTimezone(normalizeTimeZone(editingCalendar.timezone));
        setDescription(editingCalendar.description ?? "");
        setVisibility(editingCalendar.visibility);
      } else {
        setName("");
        setColorToken("accent");
        setTimezone(normalizeTimeZone(defaultTimezone));
        setDescription("");
        setVisibility("shared");
      }
    }
  }

  const tzOptions: ToneSelectOption[] = Array.from(
    new Set([normalizeTimeZone(defaultTimezone), ...COMMON_IANA_TIMEZONES]),
  ).map((tz) => ({ value: tz, label: tz }));

  const visibilityOptions: ToneSelectOption[] = [
    { value: "private", label: t("calendar.l2.visibility.private") },
    { value: "shared", label: t("calendar.l2.visibility.shared") },
    { value: "public", label: t("calendar.l2.visibility.public") },
  ];

  const l2Count = (description.trim() ? 1 : 0) + (visibility !== "shared" ? 1 : 0);

  async function handleSubmit() {
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError({
        title: t("humanError.title.validation"),
        message: t("calendar.calForm.nameRequired"),
        retryable: false,
      });
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const saved = editingCalendar
        ? await calendarApi.updateCalendar(editingCalendar.id, {
            name: trimmed,
            color_token: colorToken,
            timezone,
            description: description.trim(),
            visibility,
          })
        : await calendarApi.createCalendar({
            space_slug: spaceSlug,
            name: trimmed,
            color_token: colorToken,
            timezone,
            description: description.trim() || undefined,
            visibility,
          });
      toneToast.success(
        editingCalendar
          ? t("calendar.calendarUpdated", { name: saved.name })
          : t("calendar.calendarCreated", { name: saved.name }),
      );
      onSaved(saved);
      onClose();
    } catch (err: unknown) {
      setFormError(formatHumanError(err, t, "calendar.createCalendarFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={editingCalendar ? t("calendar.editCalendar") : t("calendar.newCalendar")}
      maxWidth="md"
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

        <div className="space-y-1.5">
          <label
            htmlFor="cal-form-name"
            className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
          >
            {t("calendar.calForm.name")}
          </label>
          <ToneInput
            id="cal-form-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("calendar.calForm.namePlaceholder")}
            required
          />
        </div>

        <div className="space-y-1.5">
          <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
            {t("calendar.calForm.color")}
          </span>
          <div
            className="flex flex-wrap gap-2"
            role="radiogroup"
            aria-label={t("calendar.calForm.color")}
          >
            {CALENDAR_COLOR_OPTIONS.map((opt) => {
              const selected = colorToken === opt.token;
              return (
                <button
                  key={opt.token}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setColorToken(opt.token)}
                  className={toneCn(
                    "tone-focus inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] border px-2.5 py-1 text-[length:var(--tone-text-xs)] font-medium",
                    selected
                      ? "border-[var(--tone-ink)] bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                      : "border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                  )}
                >
                  <span className={toneCn("h-2.5 w-2.5 rounded-full", opt.swatchClass)} />
                  <span>{t(opt.labelKey)}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
            {t("calendar.calForm.timezone")}
          </span>
          <ToneSelect
            size="md"
            locale={toneLocale}
            value={timezone}
            onValueChange={setTimezone}
            options={tzOptions}
            ariaLabel={t("calendar.calForm.timezone")}
          />
        </div>

        <ToneL2Disclosure
          label={t("calendar.l2.calendarAdvancedLabel")}
          count={l2Count}
          locale={toneLocale}
          variant="bordered"
        >
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                {t("calendar.l2.visibility")}
              </span>
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={visibility}
                onValueChange={(v) => setVisibility(v as CalendarVisibility)}
                options={visibilityOptions}
                ariaLabel={t("calendar.l2.visibility")}
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="cal-form-desc"
                className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
              >
                {t("calendar.l2.calendarDescription")}
              </label>
              <ToneTextarea
                id="cal-form-desc"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t("calendar.l2.calendarDescriptionPlaceholder")}
              />
            </div>
          </div>
        </ToneL2Disclosure>
      </form>
    </ToneDialog>
  );
}

export interface CalendarImportIcsDialogProps {
  open: boolean;
  onClose: () => void;
  calendars: Calendar[];
  initialCalendarId?: string;
  onImported: (result: ImportICSResponse) => void;
}

export function CalendarImportIcsDialog({
  open,
  onClose,
  calendars,
  initialCalendarId,
  onImported,
}: CalendarImportIcsDialogProps) {
  const { toneLocale, t } = useI18n();
  const writableCalendars = calendars.filter((c) => !c.is_read_only);
  const preferredCalId =
    writableCalendars.find((c) => c.id === initialCalendarId)?.id ?? writableCalendars[0]?.id ?? "";
  const [targetCalId, setTargetCalId] = useState(preferredCalId);
  const [icsContent, setIcsContent] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<PresentedHumanError | null>(null);
  const [result, setResult] = useState<ImportICSResponse | null>(null);

  const importKey = open ? `${initialCalendarId ?? ""}:${preferredCalId}` : "closed";
  const [prevImportKey, setPrevImportKey] = useState(importKey);
  if (prevImportKey !== importKey) {
    setPrevImportKey(importKey);
    if (open) {
      setImportError(null);
      setResult(null);
      setIcsContent("");
      setTargetCalId(preferredCalId);
    }
  }

  const calOptions: ToneSelectOption[] = writableCalendars.map((c) => ({
    value: c.id,
    label: c.name,
  }));

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setIcsContent(text);
      setImportError(null);
    } catch (err: unknown) {
      setImportError(formatHumanError(err, t, "calendar.importFailed"));
    }
  }

  async function handleImport() {
    if (!targetCalId) {
      setImportError({
        title: t("humanError.title.validation"),
        message: t("calendar.field.calendarRequired"),
        retryable: false,
      });
      return;
    }
    if (!icsContent.trim()) {
      setImportError({
        title: t("humanError.title.validation"),
        message: t("calendar.ics.contentRequired"),
        retryable: false,
      });
      return;
    }
    setImporting(true);
    setImportError(null);
    try {
      const res = await calendarApi.importCalendarIcs(targetCalId, {
        ics_content: icsContent,
        trust_level: "untrusted_external",
      });
      setResult(res);
      toneToast.success(
        t("calendar.ics.importSummary", {
          imported: res.imported,
          updated: res.updated,
          skipped: res.skipped,
        }),
      );
      onImported(res);
    } catch (err: unknown) {
      setImportError(formatHumanError(err, t, "calendar.importFailed"));
    } finally {
      setImporting(false);
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={t("calendar.ics.importTitle")}
      maxWidth="md"
      mobileSheet
      locale={toneLocale}
      footer={
        <div className="flex items-center justify-end gap-2">
          <ToneDialogAction tone="secondary" onClick={onClose} disabled={importing}>
            {result ? t("common.close") : t("common.cancel")}
          </ToneDialogAction>
          <ToneDialogAction
            tone="primary"
            onClick={() => void handleImport()}
            disabled={importing || writableCalendars.length === 0}
          >
            {importing ? t("calendar.ics.importing") : t("calendar.ics.importSubmit")}
          </ToneDialogAction>
        </div>
      }
    >
      <div className="space-y-4">
        {importError && (
          <ToneAlert tone="destructive" title={importError.title}>
            <p>{importError.message}</p>
            {importError.technicalDetail && (
              <ToneL2Disclosure className="mt-2" copyValue={importError.technicalDetail}>
                <pre className="whitespace-pre-wrap break-all font-mono text-[length:var(--tone-text-xs)]">
                  {importError.technicalDetail}
                </pre>
              </ToneL2Disclosure>
            )}
          </ToneAlert>
        )}

        {result && (
          <ToneAlert tone="success">
            <p>
              {t("calendar.ics.importSummary", {
                imported: result.imported,
                updated: result.updated,
                skipped: result.skipped,
              })}
            </p>
            {result.warnings.length > 0 && (
              <ToneL2Disclosure className="mt-2" count={result.warnings.length}>
                <ul className="list-disc space-y-1 pl-4">
                  {result.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </ToneL2Disclosure>
            )}
          </ToneAlert>
        )}

        <div className="space-y-1.5">
          <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
            {t("calendar.ics.targetCalendar")}
          </span>
          <ToneSelect
            size="md"
            locale={toneLocale}
            value={targetCalId}
            onValueChange={setTargetCalId}
            options={calOptions}
            ariaLabel={t("calendar.ics.targetCalendar")}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="cal-ics-file"
            className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
          >
            {t("calendar.ics.fileLabel")}
          </label>
          <input
            id="cal-ics-file"
            type="file"
            accept=".ics,text/calendar"
            onChange={(e) => void handleFileChange(e)}
            className="block w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-input)] px-3 py-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="cal-ics-paste"
            className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
          >
            {t("calendar.ics.pasteLabel")}
          </label>
          <ToneTextarea
            id="cal-ics-paste"
            rows={5}
            value={icsContent}
            onChange={(e) => setIcsContent(e.target.value)}
            placeholder={t("calendar.ics.pastePlaceholder")}
            className="font-mono text-[length:var(--tone-text-xs)]"
          />
        </div>

        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {t("calendar.ics.externalNotice")}
        </p>
      </div>
    </ToneDialog>
  );
}
