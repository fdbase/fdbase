import { Check, GitBranch, Link2 } from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ProjectItem, ProjectLink, ProjectMemoryKind } from "@/types";

import type { LinkRelation, PendingProjectLeaveAction } from "./project-utils";

export interface ProjectDialogsProps {
  editingLink: ProjectLink | null;
  editLinkRelation: LinkRelation;
  editLinkNote: string;
  editLinkPinned: boolean;
  savingLinkEdit: boolean;
  relationOptions: ReadonlyArray<ToneSelectOption>;
  onCloseEditLink: () => void;
  onChangeEditLinkRelation: (rel: LinkRelation) => void;
  onChangeEditLinkNote: (note: string) => void;
  onChangeEditLinkPinned: (pinned: boolean) => void;
  onSaveLinkEdit: () => void;

  pendingDeleteProject: ProjectItem | null;
  deletingProject: boolean;
  onCloseDeleteProject: () => void;
  onConfirmDeleteProject: () => void;

  proposeOpen: boolean;
  proposingMemory: boolean;
  proposeError: string | null;
  memSupersedesId: string | null;
  memKind: ProjectMemoryKind;
  memTitle: string;
  memContent: string;
  memSourceLinks: string;
  selectedMemLinksSet: ReadonlySet<string>;
  links: ProjectLink[];
  memoryKindOptions: ReadonlyArray<ToneSelectOption>;
  resolveUriDisplayLabel: (uri: string, resolvedTitle?: string) => string;
  onCloseProposeMemory: () => void;
  onClearProposeError: () => void;
  onChangeMemKind: (kind: ProjectMemoryKind) => void;
  onChangeMemTitle: (title: string) => void;
  onChangeMemContent: (content: string) => void;
  onChangeMemSourceLinks: (linksText: string) => void;
  onToggleMountedSourceInMemory: (uri: string) => void;
  onConfirmProposeMemory: () => void;

  pendingLeaveAction: PendingProjectLeaveAction | null;
  onClosePendingLeave: () => void;
  onConfirmPendingLeave: () => void;
}

export function ProjectDialogs({
  editingLink,
  editLinkRelation,
  editLinkNote,
  editLinkPinned,
  savingLinkEdit,
  relationOptions,
  onCloseEditLink,
  onChangeEditLinkRelation,
  onChangeEditLinkNote,
  onChangeEditLinkPinned,
  onSaveLinkEdit,
  pendingDeleteProject,
  deletingProject,
  onCloseDeleteProject,
  onConfirmDeleteProject,
  proposeOpen,
  proposingMemory,
  proposeError,
  memSupersedesId,
  memKind,
  memTitle,
  memContent,
  memSourceLinks,
  selectedMemLinksSet,
  links,
  memoryKindOptions,
  resolveUriDisplayLabel,
  onCloseProposeMemory,
  onClearProposeError,
  onChangeMemKind,
  onChangeMemTitle,
  onChangeMemContent,
  onChangeMemSourceLinks,
  onToggleMountedSourceInMemory,
  onConfirmProposeMemory,
  pendingLeaveAction,
  onClosePendingLeave,
  onConfirmPendingLeave,
}: ProjectDialogsProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  return (
    <>
      <ToneDialog
        open={editingLink !== null}
        onClose={() => {
          if (!savingLinkEdit) onCloseEditLink();
        }}
        closeDisabled={savingLinkEdit}
        title={td("projects.ext.editLink")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingLinkEdit}
              onClick={onCloseEditLink}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingLinkEdit}
              onClick={onSaveLinkEdit}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        {editingLink && (
          <div className="space-y-4">
            <div className="break-all rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
              {editingLink.target_uri}
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="edit-link-relation">{t("collab.relationLabel")}</ToneLabel>
              <ToneSelect
                id="edit-link-relation"
                value={editLinkRelation}
                onValueChange={(v) => onChangeEditLinkRelation(v as LinkRelation)}
                options={relationOptions}
                aria-label={t("collab.relationLabel")}
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="edit-link-note" optionalLabel={t("common.optional")}>
                {t("projects.linkNotePlaceholder")}
              </ToneLabel>
              <ToneInput
                id="edit-link-note"
                value={editLinkNote}
                onChange={(e) => onChangeEditLinkNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    onSaveLinkEdit();
                  }
                }}
                placeholder={t("projects.linkNotePlaceholder")}
              />
            </div>
            <ToneSwitch
              checked={editLinkPinned}
              onCheckedChange={onChangeEditLinkPinned}
              label={t("projects.linkPinned")}
            />
          </div>
        )}
      </ToneDialog>

      <ToneConfirmDialog
        open={pendingDeleteProject !== null}
        onClose={() => {
          if (!deletingProject) onCloseDeleteProject();
        }}
        onConfirm={onConfirmDeleteProject}
        title={td("projects.ext.deleteProject")}
        message={
          pendingDeleteProject
            ? td("projects.ext.deleteProjectConfirm", { name: pendingDeleteProject.name })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingProject}
        locale={toneLocale}
      />

      <ToneDialog
        open={proposeOpen}
        onClose={() => {
          if (!proposingMemory) onCloseProposeMemory();
        }}
        closeDisabled={proposingMemory}
        title={
          memSupersedesId ? td("projects.ext.memoryReviseTitle") : t("projects.memoryDialog.title")
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={proposingMemory}
              onClick={onCloseProposeMemory}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={proposingMemory}
              onClick={onConfirmProposeMemory}
            >
              {t("projects.memoryDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {proposeError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "提交记忆失败" : "Could not submit memory"}
              dismissible
              onDismiss={onClearProposeError}
            >
              {proposeError}
            </ToneAlert>
          )}

          {memSupersedesId && (
            <ToneCallout
              tone="info"
              icon={
                <GitBranch
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            >
              {t("projects.memorySupersedes", { id: memSupersedesId.slice(0, 8) })}
            </ToneCallout>
          )}

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-kind">{t("projects.memoryDialog.kind")}</ToneLabel>
            <ToneSelect
              id="mem-kind"
              value={memKind}
              onValueChange={(v) => onChangeMemKind(v as ProjectMemoryKind)}
              options={memoryKindOptions}
              aria-label={t("projects.memoryDialog.kind")}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-title" required>
              {t("projects.memoryDialog.memTitle")}
            </ToneLabel>
            <ToneInput
              id="mem-title"
              value={memTitle}
              onChange={(e) => {
                onChangeMemTitle(e.target.value);
                if (proposeError) onClearProposeError();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  if (memTitle.trim() && memContent.trim()) onConfirmProposeMemory();
                }
              }}
              placeholder={t("projects.memoryDialog.memTitlePlaceholder")}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-content" required>
              {t("projects.memoryDialog.content")}
            </ToneLabel>
            <ToneTextarea
              id="mem-content"
              rows={4}
              value={memContent}
              onChange={(e) => {
                onChangeMemContent(e.target.value);
                if (proposeError) onClearProposeError();
              }}
              placeholder={t("projects.memoryDialog.contentPlaceholder")}
            />
          </div>

          <div className="space-y-2">
            <ToneLabel htmlFor="mem-sources" optionalLabel={t("common.optional")}>
              {t("projects.memoryDialog.sourceLinks")}
            </ToneLabel>
            {links.length > 0 && (
              <div className="space-y-1">
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {td("projects.ext.memoryPickMounted")}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {links.map((link) => {
                    const selected = selectedMemLinksSet.has(link.target_uri);
                    const label = resolveUriDisplayLabel(link.target_uri, link.resolved_title);
                    return (
                      <ToneButton
                        key={link.id}
                        variant="secondary"
                        size="xs"
                        aria-pressed={selected}
                        onClick={() => onToggleMountedSourceInMemory(link.target_uri)}
                        className={
                          selected
                            ? "border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] text-[var(--tone-ink)]"
                            : undefined
                        }
                      >
                        {selected ? (
                          <Check
                            className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <Link2
                            className="h-3 w-3 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        <span className="max-w-[180px] truncate">{label}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              </div>
            )}
            <ToneTextarea
              id="mem-sources"
              rows={2}
              value={memSourceLinks}
              onChange={(e) => onChangeMemSourceLinks(e.target.value)}
              placeholder="fdb://org-all/vfs/file/sop/quote.md"
              className="font-mono"
            />
          </div>
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={pendingLeaveAction !== null}
        onClose={onClosePendingLeave}
        onConfirm={onConfirmPendingLeave}
        title={td("projects.ext.unsavedBriefTitle")}
        message={
          pendingLeaveAction?.kind === "openHub"
            ? td("projects.ext.unsavedBriefHubMessage")
            : td("projects.ext.unsavedBriefMessage")
        }
        confirmLabel={td("projects.ext.discardAndContinue")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </>
  );
}
