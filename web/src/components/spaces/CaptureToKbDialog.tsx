import { BookmarkPlus, Folder } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiKb } from "@/lib/api-kb";
import { apiKbLiving, type KBProposal, type ProposalStatus } from "@/lib/api-kb-living";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { deriveDefaultCaptureTitle } from "./living-kb-p1-utils";

export interface CaptureToKbSpaceOption {
  slug: string;
  name: string;
}

export interface CaptureToKbResultInfo {
  spaceSlug: string;
  proposalId: string;
  status: ProposalStatus;
  proposal: KBProposal;
}

export interface CaptureToKbDialogProps {
  open: boolean;
  spaces: ReadonlyArray<CaptureToKbSpaceOption>;
  defaultSpaceSlug: string;
  initialTitle?: string;
  initialContent: string;
  sourceChannelId?: string;
  sourceMessageRef?: string;
  folderSuggestions?: ReadonlyArray<string>;
  onClose: () => void;
  onCaptured?: (info: CaptureToKbResultInfo) => void;
}

export function CaptureToKbDialog({
  open,
  spaces,
  defaultSpaceSlug,
  initialTitle,
  initialContent,
  sourceChannelId,
  sourceMessageRef,
  folderSuggestions,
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
  const [loadedFolders, setLoadedFolders] = useState<{ slug: string; folders: string[] }>({
    slug: "",
    folders: [],
  });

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

  const effectiveSlug = targetSpaceSlug || resolvedDefaultSpace;

  useEffect(() => {
    if (!open || !effectiveSlug) return;
    if (folderSuggestions && folderSuggestions.length > 0) return;
    let active = true;
    const ctrl = new AbortController();

    apiKb
      .getTree(effectiveSlug, "", { includeCounts: false, signal: ctrl.signal })
      .then((res) => {
        if (!active) return;
        const dirs = res.entries
          .filter((entry) => entry.is_dir || entry.kind === "folder")
          .map((entry) => entry.rel_path)
          .filter(Boolean);
        setLoadedFolders({ slug: effectiveSlug, folders: dirs });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setLoadedFolders({ slug: effectiveSlug, folders: [] });
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [effectiveSlug, folderSuggestions, open]);

  const availableFolders = useMemo(() => {
    const merged = new Set<string>();
    if (folderSuggestions) {
      for (const f of folderSuggestions) {
        const clean = f.trim().replace(/^\/+|\/+$/g, "");
        if (clean) merged.add(clean);
      }
    }
    if (loadedFolders.slug === effectiveSlug) {
      for (const f of loadedFolders.folders) {
        const clean = f.trim().replace(/^\/+|\/+$/g, "");
        if (clean) merged.add(clean);
      }
    }
    return Array.from(merged);
  }, [effectiveSlug, folderSuggestions, loadedFolders]);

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
    const slug = effectiveSlug;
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
      if (proposal.status === "quarantined") {
        toneToast.warning(t("kbLiving.capture.quarantinedToast"));
      } else {
        toneToast.success(t("kbLiving.capture.successToast"));
      }
      onCaptured?.({
        spaceSlug: slug,
        proposalId: proposal.id,
        status: proposal.status,
        proposal,
      });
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
            disabled={!title.trim() || !content.trim() || !effectiveSlug}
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
              disabled={submitting}
              value={targetSpaceSlug}
              options={spaceOptions}
              onValueChange={(nextSlug) => {
                setTargetSpaceSlug(nextSlug);
                setTargetFolder("");
              }}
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
              disabled={submitting}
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
              disabled={submitting}
              list={availableFolders.length > 0 ? "capture-kb-folder-suggestions" : undefined}
              value={targetFolder}
              placeholder={t("kbLiving.capture.folderPlaceholder")}
              onChange={(e) => setTargetFolder(e.target.value)}
            />
            {availableFolders.length > 0 && (
              <datalist id="capture-kb-folder-suggestions">
                {availableFolders.map((folder) => (
                  <option key={folder} value={folder} />
                ))}
              </datalist>
            )}
          </div>
        </div>

        {availableFolders.length > 0 && (
          <div className="space-y-1.5" data-slot="capture-folder-suggestions">
            <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("kbLiving.capture.folderSuggestionsLabel")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {availableFolders.slice(0, 8).map((folder) => {
                const selected = targetFolder.trim() === folder;
                return (
                  <button
                    key={folder}
                    type="button"
                    disabled={submitting}
                    onClick={() => setTargetFolder(selected ? "" : folder)}
                    className={
                      selected
                        ? "tone-focus inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] px-2 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent-ink)] transition-colors duration-150"
                        : "tone-focus inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                    }
                  >
                    <Folder
                      className="h-3 w-3 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span>{folder}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="space-y-1.5">
          <ToneLabel htmlFor="capture-kb-content" required>
            {t("kbLiving.capture.contentLabel")}
          </ToneLabel>
          <ToneTextarea
            id="capture-kb-content"
            rows={7}
            disabled={submitting}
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
            disabled={submitting}
            value={rationale}
            placeholder={t("kbLiving.capture.rationalePlaceholder")}
            onChange={(e) => setRationale(e.target.value)}
          />
        </div>
      </div>
    </ToneDialog>
  );
}
