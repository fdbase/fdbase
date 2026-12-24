import { Edit3, Eye, FileText, Link2, Mic, Pin, Plus, Search, Table2, Unlink } from "lucide-react";

import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { TonePopover, TonePopoverBody } from "@/components/ui/popover";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ProjectLink } from "@/types";

import {
  getRelationKey,
  getSourceKindKey,
  type LinkRelation,
  type PickableSource,
} from "./project-utils";

export interface ProjectSourcesTabProps {
  links: ProjectLink[];
  loadingDetail: boolean;
  sourcePickerOpen: boolean;
  sourcePickerQuery: string;
  newLinkUri: string;
  newLinkRelation: LinkRelation;
  newLinkNote: string;
  newLinkPinned: boolean;
  addingLink: boolean;
  updatingLinkId: string | null;
  removingLinkId: string | null;
  effectiveSourceRaw: string;
  hasCandidateSourceInput: boolean;
  filteredSourceCandidates: PickableSource[];
  linkCitationSources: ReadonlyArray<ToneCitationSource>;
  relationOptions: ReadonlyArray<ToneSelectOption>;
  onNavigateUri?: FdbNavigateHandler;
  resolveUriDisplayLabel: (uri: string, resolvedTitle?: string) => string;
  onChangeSourcePickerOpen: (open: boolean) => void;
  onChangeSourceInput: (query: string) => void;
  onPickCandidate: (item: PickableSource) => void;
  onChangeNewLinkRelation: (rel: LinkRelation) => void;
  onChangeNewLinkNote: (note: string) => void;
  onChangeNewLinkPinned: (pinned: boolean) => void;
  onAddLink: (overrideUri?: string) => void;
  onOpenCitationUrl: (url?: string) => void;
  onPreviewSource: (link: ProjectLink) => void;
  onToggleLinkPinned: (link: ProjectLink) => void;
  onOpenEditLink: (link: ProjectLink) => void;
  onRemoveLink: (link: ProjectLink) => void;
}

export function ProjectSourcesTab({
  links,
  loadingDetail,
  sourcePickerOpen,
  sourcePickerQuery,
  newLinkUri,
  newLinkRelation,
  newLinkNote,
  newLinkPinned,
  addingLink,
  updatingLinkId,
  removingLinkId,
  effectiveSourceRaw,
  hasCandidateSourceInput,
  filteredSourceCandidates,
  linkCitationSources,
  relationOptions,
  onNavigateUri,
  resolveUriDisplayLabel,
  onChangeSourcePickerOpen,
  onChangeSourceInput,
  onPickCandidate,
  onChangeNewLinkRelation,
  onChangeNewLinkNote,
  onChangeNewLinkPinned,
  onAddLink,
  onOpenCitationUrl,
  onPreviewSource,
  onToggleLinkPinned,
  onOpenEditLink,
  onRemoveLink,
}: ProjectSourcesTabProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  return (
    <div className="space-y-4">
      {/* Searchable Resource Picker (Desktop horizontal / Mobile stacked without height squash) */}
      <div className="space-y-2.5 border-b border-[var(--tone-border-subtle)] pb-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <ToneInputGroup size="sm" className="min-w-0 sm:flex-1">
            <ToneInputGroupAddon align="inline-start">
              <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneInputGroupAddon>
            <ToneInput
              size="sm"
              value={newLinkUri || sourcePickerQuery}
              onChange={(e) => onChangeSourceInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  if (hasCandidateSourceInput) onAddLink(effectiveSourceRaw);
                }
              }}
              placeholder={td("projects.ext.pickSourcePlaceholder")}
              aria-label={t("projects.linksTitle")}
            />
          </ToneInputGroup>
          <div className="w-full sm:w-28 sm:shrink-0">
            <ToneSelect
              size="sm"
              value={newLinkRelation}
              onValueChange={(v) => onChangeNewLinkRelation(v as LinkRelation)}
              options={relationOptions}
              aria-label={t("collab.relationLabel")}
            />
          </div>
          <ToneInput
            size="sm"
            value={newLinkNote}
            onChange={(e) => onChangeNewLinkNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                if (hasCandidateSourceInput) onAddLink(effectiveSourceRaw);
              }
            }}
            placeholder={t("projects.linkNotePlaceholder")}
            aria-label={t("projects.linkNotePlaceholder")}
            wrapperClassName="sm:w-36 sm:shrink-0"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <TonePopover
              open={sourcePickerOpen}
              onOpenChange={onChangeSourcePickerOpen}
              align="start"
              locale={toneLocale}
              trigger={
                <ToneButton
                  variant="secondary"
                  size="sm"
                  aria-label={td("projects.ext.pickSourcePlaceholder")}
                >
                  <Search
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("projects.ext.pickSourcePlaceholder").replace(/\.\.\.$/, "")}
                </ToneButton>
              }
            >
              <TonePopoverBody className="w-72 max-w-[calc(100vw-2rem)] space-y-2">
                <ToneInput
                  size="sm"
                  value={sourcePickerQuery}
                  onChange={(e) => onChangeSourceInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      e.preventDefault();
                      const first = filteredSourceCandidates[0];
                      if (first) onPickCandidate(first);
                    }
                  }}
                  placeholder={td("projects.ext.pickSourcePlaceholder")}
                  aria-label={td("projects.ext.pickSourcePlaceholder")}
                />
                {filteredSourceCandidates.length === 0 ? (
                  <p className="py-2 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {td("projects.ext.pickSourceEmpty")}
                  </p>
                ) : (
                  <ToneScrollArea maxHeight="14rem" viewportClassName="space-y-0.5">
                    {filteredSourceCandidates.map((item) => (
                      <ToneButton
                        key={item.uri}
                        variant="ghost"
                        size="sm"
                        onClick={() => onPickCandidate(item)}
                        className="w-full justify-between px-2 font-normal"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {item.kind === "table" ? (
                            <Table2
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          ) : item.kind === "meeting" ? (
                            <Mic
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          ) : (
                            <FileText
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          )}
                          <span className="truncate font-medium text-[var(--tone-ink)]">
                            {item.title}
                          </span>
                        </span>
                        <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                          {td(getSourceKindKey(item.kind))}
                        </span>
                      </ToneButton>
                    ))}
                  </ToneScrollArea>
                )}
              </TonePopoverBody>
            </TonePopover>
            <ToneSwitch
              checked={newLinkPinned}
              onCheckedChange={onChangeNewLinkPinned}
              label={t("projects.linkPinned")}
            />
          </div>
          <ToneButton
            variant="secondary"
            size="sm"
            loading={addingLink}
            disabled={!hasCandidateSourceInput}
            onClick={() => onAddLink(effectiveSourceRaw)}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("projects.linkAdd")}
          </ToneButton>
        </div>
      </div>

      {linkCitationSources.length > 0 && (
        <ToneSourcesBar
          sources={linkCitationSources}
          locale={toneLocale}
          onSelectSource={(src) => onOpenCitationUrl(src.url)}
          className="border-0 bg-[var(--tone-bg-subtle)]/55"
        />
      )}

      {loadingDetail && links.length === 0 ? (
        <div className="py-4">
          <ToneSkeleton variant="text" lines={3} />
        </div>
      ) : links.length === 0 ? (
        <p className="py-4 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {t("projects.linksEmpty")}
        </p>
      ) : (
        <div className="divide-y divide-[var(--tone-border-subtle)]">
          {links.map((link) => {
            const isFdb = link.target_uri.startsWith("fdb://");
            const label = resolveUriDisplayLabel(link.target_uri, link.resolved_title);
            return (
              <div key={link.id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link2
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {isFdb && onNavigateUri ? (
                      <ToneButton
                        variant="link"
                        size="xs"
                        onClick={() => onNavigateUri(link.target_uri)}
                        className="h-auto min-w-0 justify-start truncate px-0 py-0 text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
                        title={link.target_uri}
                      >
                        <span className="truncate">{label}</span>
                      </ToneButton>
                    ) : (
                      <a
                        href={link.target_uri}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] underline-offset-2 hover:underline"
                        title={link.target_uri}
                      >
                        {label}
                      </a>
                    )}
                    <ToneBadge tone="neutral">{td(getRelationKey(link.relation))}</ToneBadge>
                    {link.pinned && (
                      <Pin
                        className="h-3 w-3 shrink-0 text-[var(--tone-info-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )}
                  </div>
                  {link.note && (
                    <p className="pl-5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {link.note}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {isFdb && (
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={td("projects.ext.previewSource")}
                      onClick={() => onPreviewSource(link)}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    >
                      <Eye
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  )}
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    loading={updatingLinkId === link.id}
                    aria-label={t("projects.linkPinned")}
                    onClick={() => onToggleLinkPinned(link)}
                    className={
                      link.pinned
                        ? "tone-touch-target text-[var(--tone-info-ink)] hover:bg-[var(--tone-bg-hover)]"
                        : "tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    }
                  >
                    <Pin
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label={td("projects.ext.editLink")}
                    onClick={() => onOpenEditLink(link)}
                    className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  >
                    <Edit3
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    loading={removingLinkId === link.id}
                    aria-label={t("projects.removeSourceAria")}
                    onClick={() => onRemoveLink(link)}
                    className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  >
                    <Unlink
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
