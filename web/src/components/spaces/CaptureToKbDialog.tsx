import { BookmarkPlus } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiKbLiving, type KBProposal } from "@/lib/api-kb-living";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { deriveDefaultCaptureTitle } from "./living-kb-p1-utils";

export interface CaptureToKbSpaceOption {
  slug: string;
  name: string;
}

export interface CaptureToKbDialogProps {
  open: boolean;
  spaces: ReadonlyArray<CaptureToKbSpaceOption>;
  defaultSpaceSlug: string;
  initialTitle?: string;
  initialContent: string;
  sourceChannelId?: string;
  sourceMessageRef?: string;
  onClose: () => void;
  onCaptured?: (proposal: KBProposal, spaceSlug: string) => void;
}

export function CaptureToKbDialog({
  open,
  spaces,
  defaultSpaceSlug,
  initialTitle,
  initialContent,
  sourceChannelId,
  sourceMessageRef,
  onClose,
  onCaptured,
}: CaptureToKbDialogProps) {
  const { t, toneLocale } = useI18n();

  const resolvedDefaultSpace = useMemo(() => {
    if (defaultSpaceSlug && spaces.some((s) => s.slug === defaultSpaceSlug)) {
      return defaultSpaceSlug;
    }
    return spaces[0]?.slug ?? defaultSpaceSlug;
  }, [defaultSpaceSlug, spaces]);

  const [targetSpaceSlug, setTargetSpaceSlug] = useState(resolvedDefaultSpace);
  const [title, setTitle] = useState(() => deriveDefaultCaptureTitle(initialContent, initialTitle));
  const [targetFolder, setTargetFolder] = useState("");
  const [content, setContent] = useState(initialContent);
  const [rationale, setRationale] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openSeed = open ? `${resolvedDefaultSpace}::${initialTitle ?? ""}::${initialContent}` : "";
  const [prevSeed, setPrevSeed] = useState(openSeed);
  if (openSeed !== prevSeed) {
    setPrevSeed(openSeed);
    if (open) {
      setTargetSpaceSlug(resolvedDefaultSpace);
      setTitle(deriveDefaultCaptureTitle(initialContent, initialTitle));
      setTargetFolder("");
      setContent(initialContent);
      setRationale("");
      setError(null);
    }
  }

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((s) => ({ value: s.slug, label: s.name || s.slug })),
    [spaces],
  );

  const handleSubmit = async () => {
    if (submitting) return;
    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();
    if (!trimmedTitle) {
      setError(t("kbLiving.capture.titleRequired"));
      return;
    }
    if (!trimmedContent) {
      setError(t("kbLiving.capture.contentRequired"));
      return;
    }
    const slug = targetSpaceSlug || resolvedDefaultSpace;
    if (!slug) return;

    setSubmitting(true);
    setError(null);
    try {
      const proposal = await apiKbLiving.captureToKb(slug, {
        title: trimmedTitle,
        content: trimmedContent,
        target_folder: targetFolder.trim() || undefined,
        source_channel_id: sourceChannelId || undefined,
        source_message_ref: sourceMessageRef || undefined,
        rationale: rationale.trim() || undefined,
      });
      toneToast.success(t("kbLiving.capture.successToast"));
      onCaptured?.(proposal, slug);
      onClose();
    } catch (err) {
      setError(formatHumanError(err, t, "kbLiving.capture.failed").message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      closeDisabled={submitting}
      title={t("kbLiving.capture.title")}
      description={t("kbLiving.capture.desc")}
      maxWidth="md"
      locale={toneLocale}
      footer={
        <>
          <ToneDialogAction variant="ghost" disabled={submitting} onClick={onClose}>
            {t("common.cancel")}
          </ToneDialogAction>
          <ToneDialogAction
            variant="primary"
            loading={submitting}
            disabled={
              !title.trim() || !content.trim() || !(targetSpaceSlug || resolvedDefaultSpace)
            }
            onClick={() => void handleSubmit()}
          >
            <BookmarkPlus className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("kbLiving.capture.submit")}
          </ToneDialogAction>
        </>
      }
    >
      <div data-slot="capture-to-kb-dialog" className="space-y-3.5">
        {error && (
          <ToneAlert tone="destructive" dismissible onDismiss={() => setError(null)}>
            {error}
          </ToneAlert>
        )}

        {spaceOptions.length > 0 && (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="capture-kb-space">{t("kbLiving.capture.spaceLabel")}</ToneLabel>
            <ToneSelect
              id="capture-kb-space"
              size="sm"
              value={targetSpaceSlug}
              options={spaceOptions}
              onValueChange={setTargetSpaceSlug}
              aria-label={t("kbLiving.capture.spaceLabel")}
            />
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <ToneLabel htmlFor="capture-kb-title" required>
              {t("kbLiving.capture.docTitleLabel")}
            </ToneLabel>
            <ToneInput
              id="capture-kb-title"
              size="sm"
              value={title}
              placeholder={t("kbLiving.capture.docTitlePlaceholder")}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <ToneLabel htmlFor="capture-kb-folder">{t("kbLiving.capture.folderLabel")}</ToneLabel>
            <ToneInput
              id="capture-kb-folder"
              size="sm"
              value={targetFolder}
              placeholder={t("kbLiving.capture.folderPlaceholder")}
              onChange={(e) => setTargetFolder(e.target.value)}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <ToneLabel htmlFor="capture-kb-content" required>
            {t("kbLiving.capture.contentLabel")}
          </ToneLabel>
          <ToneTextarea
            id="capture-kb-content"
            rows={7}
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              if (error) setError(null);
            }}
          />
        </div>

        <div className="space-y-1.5">
          <ToneLabel htmlFor="capture-kb-rationale">
            {t("kbLiving.capture.rationaleLabel")}
          </ToneLabel>
          <ToneInput
            id="capture-kb-rationale"
            size="sm"
            value={rationale}
            placeholder={t("kbLiving.capture.rationalePlaceholder")}
            onChange={(e) => setRationale(e.target.value)}
          />
        </div>
      </div>
    </ToneDialog>
  );
}
