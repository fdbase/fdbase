import {
  ArrowDownLeft,
  ArrowUpRight,
  Briefcase,
  FileText,
  GitFork,
  Link2,
  List,
  Mic,
  Plus,
  Search,
  Table2,
  Unlink,
  X,
} from "lucide-react";
import { useMemo } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import type { CollabBacklinkV2, CollabGraphNode } from "@/lib/api-gov-ops";
import { type FdbNavigateHandler, formatFdbUriLabel } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";

import { BacklinkMiniGraph } from "./BacklinkMiniGraph";
import { formatEntityKindLabel, formatRelationLabel, type PickableEntity } from "./collab-utils";

export interface CollabBacklinksTabProps {
  isZh: boolean;
  targetUri: string;
  targetTitle?: string;
  targetNoun: string;
  inbound: CollabBacklinkV2[];
  outbound: CollabBacklinkV2[];
  graphNodes: CollabGraphNode[];
  backlinkMode: "list" | "graph";
  entityQuery: string;
  selectedEntity: PickableEntity | null;
  entityHits: PickableEntity[];
  searchingEntities: boolean;
  relation: string;
  effectiveTarget: string;
  addingLink: boolean;
  deletingLinkId: string | null;
  navigateHandler?: FdbNavigateHandler;
  onChangeBacklinkMode: (mode: "list" | "graph") => void;
  onChangeEntityQuery: (val: string) => void;
  onClearEntitySearch: () => void;
  onSelectEntity: (entity: PickableEntity) => void;
  onClearSelectedEntity: () => void;
  onChangeRelation: (relation: string) => void;
  onAddBacklink: (overrideUri?: string) => void;
  onDeleteBacklink: (link: CollabBacklinkV2) => void;
  onCloseDrawer: () => void;
}

export function CollabBacklinksTab({
  isZh,
  targetUri,
  targetTitle,
  targetNoun,
  inbound,
  outbound,
  graphNodes,
  backlinkMode,
  entityQuery,
  selectedEntity,
  entityHits,
  searchingEntities,
  relation,
  effectiveTarget,
  addingLink,
  deletingLinkId,
  navigateHandler,
  onChangeBacklinkMode,
  onChangeEntityQuery,
  onClearEntitySearch,
  onSelectEntity,
  onClearSelectedEntity,
  onChangeRelation,
  onAddBacklink,
  onDeleteBacklink,
  onCloseDrawer,
}: CollabBacklinksTabProps) {
  const backlinkModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"list" | "graph">>>(
    () => [
      {
        value: "list",
        label: isZh ? "列表" : "List",
        icon: <List className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
      {
        value: "graph",
        label: isZh ? "关系图" : "Graph",
        icon: (
          <GitFork className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      },
    ],
    [isZh],
  );

  const relationOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "references", label: isZh ? "引用" : "References" },
      { value: "derived_from", label: isZh ? "衍生自" : "Derived from" },
      { value: "evidence", label: isZh ? "佐证" : "Evidence" },
      { value: "related", label: isZh ? "关联" : "Related" },
    ],
    [isZh],
  );

  function renderLinkRow(link: CollabBacklinkV2, direction: "in" | "out") {
    const peerUri = direction === "in" ? link.from_uri : link.to_uri;
    const peerTitle = direction === "in" ? link.from_title : link.to_title;
    const label = peerTitle || formatFdbUriLabel(peerUri);
    const isClickable = Boolean(navigateHandler && peerUri.startsWith("fdb://"));

    return (
      <div
        key={link.id || `${direction}-${link.from_uri}-${link.to_uri}`}
        className="group flex items-center justify-between gap-2 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {direction === "in" ? (
            <ArrowDownLeft
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ) : (
            <ArrowUpRight
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          )}
          {isClickable ? (
            <ToneButton
              variant="link"
              size="xs"
              onClick={() => {
                navigateHandler?.(peerUri);
                onCloseDrawer();
              }}
              className="h-auto min-w-0 justify-start truncate px-0 py-0 text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
              title={peerUri}
            >
              <span className="truncate">{label}</span>
            </ToneButton>
          ) : (
            <span
              className="truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
              title={peerUri}
            >
              {label}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ToneBadge tone="neutral">{formatRelationLabel(link.relation, isZh)}</ToneBadge>
          {link.id && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={deletingLinkId === link.id}
              aria-label={isZh ? "移除关联" : "Remove backlink"}
              onClick={() => onDeleteBacklink(link)}
              className="tone-hover-reveal tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <Unlink className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Cross-space Federated Entity Picker */}
      <div className="space-y-2.5">
        <ToneCollapse open={Boolean(selectedEntity)} unmountOnExit>
          {selectedEntity && (
            <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <Link2
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                  {selectedEntity.title}
                </span>
                <ToneBadge tone="neutral">
                  {formatEntityKindLabel(selectedEntity.kind, isZh)}
                </ToneBadge>
              </div>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={isZh ? "清除已选" : "Clear selected"}
                onClick={onClearSelectedEntity}
                className="h-6 w-6 shrink-0"
              >
                <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
          )}
        </ToneCollapse>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <ToneInput
              size="sm"
              clearable
              value={entityQuery}
              onChange={(e) => onChangeEntityQuery(e.target.value)}
              onClear={onClearEntitySearch}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  if (effectiveTarget) onAddBacklink(effectiveTarget);
                }
              }}
              placeholder={
                isZh
                  ? "跨空间搜索文件、业务表、会议或项目…"
                  : "Search files, tables, meetings, or projects…"
              }
              aria-label={isZh ? "关联目标" : "Link target"}
              leadingIcon={
                <Search
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </div>
          <div className="w-full shrink-0 sm:w-28">
            <ToneSelect
              size="sm"
              value={relation}
              onValueChange={onChangeRelation}
              options={relationOptions}
              aria-label={isZh ? "关联关系" : "Relation"}
            />
          </div>
        </div>

        {!selectedEntity &&
          !entityQuery.trim().startsWith("fdb://") &&
          (searchingEntities ? (
            <div className="px-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {isZh ? "搜索可关联条目…" : "Searching linkable items…"}
            </div>
          ) : entityHits.length > 0 ? (
            <ToneListGroup variant="inset" className="tone-scrollbar max-h-44 overflow-y-auto">
              {entityHits.map((entity) => (
                <ToneListCell
                  key={entity.uri}
                  title={entity.title}
                  value={
                    <ToneBadge tone="neutral">{formatEntityKindLabel(entity.kind, isZh)}</ToneBadge>
                  }
                  leadingIcon={
                    entity.kind === "table" ? (
                      <Table2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ) : entity.kind === "meeting" ? (
                      <Mic
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ) : entity.kind === "project" ? (
                      <Briefcase
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ) : (
                      <FileText
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )
                  }
                  showChevron={false}
                  className="min-h-11 py-1.5"
                  onClick={() => onSelectEntity(entity)}
                />
              ))}
            </ToneListGroup>
          ) : null)}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl
            size="sm"
            options={backlinkModeOptions}
            value={backlinkMode}
            onChange={onChangeBacklinkMode}
            aria-label={isZh ? "双链展示方式" : "Backlink view mode"}
          />
          <ToneButton
            variant="primary"
            size="sm"
            loading={addingLink}
            disabled={!effectiveTarget}
            onClick={() => onAddBacklink(effectiveTarget)}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "添加关联" : "Add Link"}
          </ToneButton>
        </div>
        <ToneSeparator className="pt-1" />
      </div>

      {backlinkMode === "graph" ? (
        <BacklinkMiniGraph
          targetUri={targetUri}
          targetLabel={targetTitle || formatFdbUriLabel(targetUri)}
          nodes={graphNodes}
          isZh={isZh}
          onSelectUri={
            navigateHandler
              ? (uri) => {
                  navigateHandler(uri);
                  onCloseDrawer();
                }
              : undefined
          }
        />
      ) : (
        <>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                <ArrowDownLeft
                  className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "被以下内容引用" : `Linked to ${targetNoun}`}
              </span>
              <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {inbound.length}
              </span>
            </div>
            {inbound.length === 0 ? (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {isZh ? `暂无条目引用${targetNoun}。` : `Nothing links to ${targetNoun} yet.`}
              </p>
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                {inbound.map((link) => renderLinkRow(link, "in"))}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                <ArrowUpRight
                  className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "引用了以下内容" : `Links from ${targetNoun}`}
              </span>
              <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {outbound.length}
              </span>
            </div>
            {outbound.length === 0 ? (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {isZh
                  ? `${targetNoun}尚未主动关联其他条目。`
                  : `No outbound links from ${targetNoun} yet.`}
              </p>
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                {outbound.map((link) => renderLinkRow(link, "out"))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
