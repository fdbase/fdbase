import { Search } from "lucide-react";
import { useMemo } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneHoverHighlight, type ToneHoverHighlightItem } from "@/components/ui/hover-highlight";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import type { ApprovalCountsSummary } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { SpaceSummary } from "@/types";

export type ApprovalStatusFilter =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "cancelled"
  | "all";
export type ApprovalRiskFilter = "all" | "high_plus" | "medium" | "low";
export type ApprovalSortMode = "sla_asc" | "risk_desc" | "created_desc";

export interface ApprovalsFilterBarProps {
  spaces: SpaceSummary[];
  counts: ApprovalCountsSummary;
  statusFilter: ApprovalStatusFilter;
  onStatusFilterChange: (next: ApprovalStatusFilter) => void;
  searchInput: string;
  onSearchInputChange: (val: string) => void;
  spaceFilter: string;
  onSpaceFilterChange: (val: string) => void;
  kindFilter: string;
  onKindFilterChange: (val: string) => void;
  riskFilter: ApprovalRiskFilter;
  onRiskFilterChange: (val: ApprovalRiskFilter) => void;
  sortMode: ApprovalSortMode;
  onSortModeChange: (val: ApprovalSortMode) => void;
  hiddenOnMobile: boolean;
}

export function ApprovalsFilterBar({
  spaces,
  counts,
  statusFilter,
  onStatusFilterChange,
  searchInput,
  onSearchInputChange,
  spaceFilter,
  onSpaceFilterChange,
  kindFilter,
  onKindFilterChange,
  riskFilter,
  onRiskFilterChange,
  sortMode,
  onSortModeChange,
  hiddenOnMobile,
}: ApprovalsFilterBarProps) {
  const { t } = useI18n();

  const statusHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () => [
      {
        id: "pending",
        label: t("approvals.status.pending"),
        badge:
          counts.pending > 0 ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {counts.pending}
            </ToneBadge>
          ) : undefined,
      },
      { id: "approved", label: t("approvals.status.approved") },
      { id: "rejected", label: t("approvals.status.rejected") },
      { id: "expired", label: t("approvals.status.expired") },
      { id: "cancelled", label: t("approvals.status.cancelled") },
      { id: "all", label: t("approvals.status.all") },
    ],
    [counts.pending, t],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: t("approvals.filter.allSpaces") },
      ...spaces.map((sp) => ({ value: sp.slug, label: sp.name })),
    ],
    [spaces, t],
  );

  const kindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: t("approvals.filter.allTypes") },
      { value: "kb:doc_publish", label: t("approvals.filter.kind.kbDocPublish") },
      { value: "kb:proposal_apply", label: t("approvals.filter.kind.kbProposalApply") },
      { value: "tool_l3", label: t("approvals.filter.kind.toolL3") },
      { value: "workflow_gate", label: t("approvals.filter.kind.workflowGate") },
      { value: "extract_import", label: t("approvals.filter.kind.extractImport") },
      { value: "dev_work_publish", label: t("approvals.filter.kind.devWorkPublish") },
      { value: "git_write", label: t("approvals.filter.kind.gitWrite") },
    ],
    [t],
  );

  const riskOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: t("approvals.filter.allRisk") },
      { value: "high_plus", label: t("approvals.filter.risk.highPlus") },
      { value: "medium", label: t("approvals.filter.risk.medium") },
      { value: "low", label: t("approvals.filter.risk.low") },
    ],
    [t],
  );

  const sortOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "sla_asc", label: t("approvals.sort.slaAsc") },
      { value: "risk_desc", label: t("approvals.sort.riskDesc") },
      { value: "created_desc", label: t("approvals.sort.createdDesc") },
    ],
    [t],
  );

  return (
    <div className={toneCn("min-w-0 space-y-2.5", hiddenOnMobile && "hidden lg:block")}>
      <div className="w-full max-w-full overflow-x-auto pb-0.5">
        <ToneHoverHighlight
          orientation="horizontal"
          role="tablist"
          showActiveIndicator
          ariaLabel={t("approvals.title")}
          items={statusHighlightItems}
          activeId={statusFilter}
          onSelect={(val) => onStatusFilterChange(val as ApprovalStatusFilter)}
          className="w-max rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-1"
        />
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
        <div className="min-w-0 sm:col-span-2 lg:col-span-2">
          <ToneInput
            size="sm"
            clearable
            value={searchInput}
            onChange={(e) => onSearchInputChange(e.target.value)}
            onClear={() => onSearchInputChange("")}
            placeholder={t("approvals.search.placeholder")}
            aria-label={t("approvals.search.aria")}
            leadingIcon={
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
          />
        </div>
        <ToneSelect
          size="sm"
          value={spaceFilter}
          onValueChange={onSpaceFilterChange}
          options={spaceOptions}
          aria-label={t("approvals.filter.spaceAria")}
        />
        <ToneSelect
          size="sm"
          value={kindFilter}
          onValueChange={onKindFilterChange}
          options={kindOptions}
          aria-label={t("approvals.filter.kindAria")}
        />
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <ToneSelect
            size="sm"
            value={riskFilter}
            onValueChange={(v) => onRiskFilterChange(v as ApprovalRiskFilter)}
            options={riskOptions}
            aria-label={t("approvals.filter.riskAria")}
          />
          <ToneSelect
            size="sm"
            value={sortMode}
            onValueChange={(v) => onSortModeChange(v as ApprovalSortMode)}
            options={sortOptions}
            aria-label={t("approvals.filter.sortAria")}
          />
        </div>
      </div>
    </div>
  );
}
