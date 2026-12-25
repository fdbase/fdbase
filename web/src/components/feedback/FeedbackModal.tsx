import { CheckCircle2, Download, ImagePlus, Send, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { detectBrowserOs, getBreadcrumbs, redactSensitiveText } from "@/lib/crash-capture";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";

export type FeedbackCategory = "bug" | "help" | "feature";

interface ScreenshotDraft {
  id: string;
  filename: string;
  mimeType: string;
  dataUrl: string;
}

export interface FeedbackModalProps {
  open: boolean;
  onClose: () => void;
  defaultCategory?: FeedbackCategory;
  relatedCrashId?: string;
  routeHint?: string;
}

const MAX_SCREENSHOTS = 3;
const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024;

export function FeedbackModal({
  open,
  onClose,
  defaultCategory = "bug",
  relatedCrashId,
  routeHint,
}: FeedbackModalProps) {
  const { locale, toneLocale, t } = useI18n();

  const [category, setCategory] = useState<FeedbackCategory>(defaultCategory);
  const [description, setDescription] = useState("");
  const [contact, setContact] = useState("");
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [screenshots, setScreenshots] = useState<ScreenshotDraft[]>([]);
  const [offlineMode, setOfflineMode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ticketCode, setTicketCode] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .getDiagnosticsPreferences()
      .then((prefs) => {
        if (!cancelled) setOfflineMode(Boolean(prefs.offline_mode));
      })
      .catch(() => {
        // Non-blocking check.
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const categoryOptions = useMemo<ReadonlyArray<ToneSegmentedOption<FeedbackCategory>>>(
    () => [
      { value: "bug", label: t("feedback.category.bug") },
      { value: "help", label: t("feedback.category.help") },
      { value: "feature", label: t("feedback.category.feature") },
    ],
    [t],
  );

  const previewJson = useMemo(() => {
    const activeRoute =
      routeHint || (typeof window !== "undefined" ? window.location.pathname : "/");
    return JSON.stringify(
      {
        category,
        route: redactSensitiveText(activeRoute),
        os: detectBrowserOs(),
        locale,
        include_diagnostics: includeDiagnostics,
        related_crash_id: relatedCrashId || undefined,
        screenshots_count: screenshots.length,
        recent_breadcrumbs: includeDiagnostics ? getBreadcrumbs().slice(-5) : [],
      },
      null,
      2,
    );
  }, [category, includeDiagnostics, locale, relatedCrashId, routeHint, screenshots.length]);

  const appendImageFiles = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files);
      for (const file of list) {
        if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
          setError(t("feedback.errImageType"));
          continue;
        }
        if (file.size > MAX_SINGLE_IMAGE_BYTES) {
          setError(t("feedback.errImageSize"));
          continue;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = typeof reader.result === "string" ? reader.result : "";
          if (!dataUrl) return;
          setScreenshots((prev) => {
            if (prev.length >= MAX_SCREENSHOTS) return prev;
            return [
              ...prev,
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                filename: file.name || `screenshot-${prev.length + 1}.png`,
                mimeType: file.type,
                dataUrl,
              },
            ];
          });
        };
        reader.readAsDataURL(file);
      }
    },
    [t],
  );

  const buildPayload = () => ({
    client: "web" as const,
    category,
    description: description.trim(),
    contact: contact.trim() || undefined,
    route: routeHint || (typeof window !== "undefined" ? window.location.pathname : "/"),
    related_crash_id: relatedCrashId || undefined,
    locale,
    os: detectBrowserOs(),
    include_diagnostics: includeDiagnostics,
    screenshots: screenshots.map((s) => ({
      filename: s.filename,
      mime_type: s.mimeType,
      data_base64: s.dataUrl,
    })),
  });

  const handleDownloadOffline = async () => {
    if (!description.trim()) {
      setError(t("feedback.errDescRequired"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const { blob, filename } = await api.downloadOfflineFeedbackBundle(buildPayload());
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      toneToast.success(t("feedback.offlineSavedToast", { filename }));
      setDescription("");
      setScreenshots([]);
      onClose();
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if (!description.trim()) {
      setError(t("feedback.errDescRequired"));
      return;
    }
    if (offlineMode) {
      await handleDownloadOffline();
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.submitFeedback(buildPayload());
      if (res.offline || res.export_needed) {
        setOfflineMode(true);
        await handleDownloadOffline();
        return;
      }
      const code = res.ticket_code || "FB-RECEIVED";
      setTicketCode(code);
      setDescription("");
      setScreenshots([]);
      toneToast.success(t("feedback.submittedToast", { ticket: code }));
    } catch (err) {
      setError(`${formatHumanError(err, t).message} ${t("feedback.errOfflineHint")}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      locale={toneLocale}
      maxWidth="md"
      title={t("feedback.title")}
      description={t("feedback.desc")}
      footer={
        ticketCode ? (
          <ToneButton variant="primary" size="sm" onClick={onClose}>
            {t("feedback.done")}
          </ToneButton>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <ToneButton
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => void handleDownloadOffline()}
            >
              <Download
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("feedback.exportZip")}
            </ToneButton>
            <div className="flex items-center gap-2">
              <ToneButton variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
                {t("feedback.cancel")}
              </ToneButton>
              <ToneDialogAction loading={submitting} onClick={() => void handleSubmit()}>
                {offlineMode ? (
                  <Download
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : (
                  <Send
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
                {offlineMode ? t("feedback.exportOfflineBundle") : t("feedback.send")}
              </ToneDialogAction>
            </div>
          </div>
        )
      }
    >
      {ticketCode ? (
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <CheckCircle2
            className="h-10 w-10 text-[var(--tone-success)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <div className="space-y-1">
            <p className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
              {t("feedback.receivedTitle")}
            </p>
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {t("feedback.ticketLabel")}
              <code className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[var(--tone-ink)]">
                {ticketCode}
              </code>
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <ToneSegmentedControl
            value={category}
            onChange={setCategory}
            options={categoryOptions}
            aria-label={t("feedback.categoryLabel")}
            size="sm"
          />

          <ToneField
            htmlFor="fdb-feedback-desc"
            label={t("feedback.whatHappened")}
            required
            error={error || undefined}
          >
            <ToneTextarea
              id="fdb-feedback-desc"
              rows={4}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                if (error) setError(null);
              }}
              onPaste={(e) => {
                const imgs = Array.from(e.clipboardData?.files ?? []).filter((f) =>
                  f.type.startsWith("image/"),
                );
                if (imgs.length > 0) {
                  e.preventDefault();
                  appendImageFiles(imgs);
                }
              }}
              placeholder={t("feedback.placeholder")}
            />
          </ToneField>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) appendImageFiles(e.target.files);
                e.target.value = "";
              }}
            />
            {screenshots.length < MAX_SCREENSHOTS && (
              <ToneButton
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("feedback.addScreenshot", {
                  count: screenshots.length,
                  max: MAX_SCREENSHOTS,
                })}
              </ToneButton>
            )}
            {screenshots.map((shot) => (
              <div
                key={shot.id}
                className="inline-flex items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
              >
                <span className="max-w-[120px] truncate">{shot.filename}</span>
                <button
                  type="button"
                  aria-label={t("feedback.removeScreenshot")}
                  onClick={() =>
                    setScreenshots((prev) => prev.filter((item) => item.id !== shot.id))
                  }
                  className="tone-focus rounded-[var(--tone-radius-sm)] p-0.5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger)]"
                >
                  <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </button>
              </div>
            ))}
          </div>

          <ToneField htmlFor="fdb-feedback-contact" label={t("feedback.contactLabel")}>
            <ToneInput
              id="fdb-feedback-contact"
              size="sm"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder={t("feedback.contactPlaceholder")}
            />
          </ToneField>

          <ToneCheckbox
            checked={includeDiagnostics}
            onCheckedChange={setIncludeDiagnostics}
            label={t("feedback.includeDiagnostics")}
          />

          <ToneL2Disclosure
            variant="bordered"
            locale={toneLocale}
            label={t("feedback.previewPayload")}
            copyValue={previewJson}
            copyLabel={t("feedback.copyJson")}
          >
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {previewJson}
            </pre>
          </ToneL2Disclosure>
        </div>
      )}
    </ToneDialog>
  );
}
