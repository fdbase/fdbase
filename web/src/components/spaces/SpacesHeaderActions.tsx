import {
  Activity,
  ClipboardCheck,
  FilePlus2,
  FolderPlus,
  Globe,
  MessageSquarePlus,
  RefreshCw,
  Upload,
} from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import { useOptionalShellAuth } from "@/shell/shell-hooks";

export interface SpacesHeaderActionsProps {
  hasDirtyTextDraft: boolean;
  uploading: boolean;
  refreshing: boolean;
  hubEnabled: boolean;
  isPersonalMode?: boolean;
  pendingProposalsCount?: number;
  onUpload: () => void;
  onNewFolder: () => void;
  onNewDoc: () => void;
  onAskAssistant: () => void;
  onOpenProposals?: () => void;
  onOpenHealth: () => void;
  onOpenSharePortal?: () => void;
  onRefresh: () => void;
}

export function SpacesHeaderActions({
  hasDirtyTextDraft,
  uploading,
  refreshing,
  hubEnabled,
  isPersonalMode,
  pendingProposalsCount = 0,
  onUpload,
  onNewFolder,
  onNewDoc,
  onAskAssistant,
  onOpenProposals,
  onOpenHealth,
  onOpenSharePortal,
  onRefresh,
}: SpacesHeaderActionsProps) {
  const { t } = useI18n();
  const shellAuth = useOptionalShellAuth();
  const isPersonal = isPersonalMode ?? shellAuth?.isPersonalMode ?? false;
  const showProposalsTrigger =
    Boolean(onOpenProposals) && (!isPersonal || pendingProposalsCount > 0);

  return (
    <div
      data-slot="spaces-header-actions"
      className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 sm:gap-2"
    >
      <ToneButton
        variant={hasDirtyTextDraft ? "secondary" : "primary"}
        size="sm"
        className="tone-touch-target shrink-0 whitespace-nowrap"
        disabled={uploading}
        loading={uploading}
        onClick={onUpload}
      >
        <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("vault.uploadFile")}
      </ToneButton>
      <ToneButton
        variant="secondary"
        size="sm"
        className="tone-touch-target shrink-0 whitespace-nowrap"
        onClick={onNewFolder}
      >
        <FolderPlus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("vault.newFolder")}
      </ToneButton>
      <ToneButton
        variant="secondary"
        size="sm"
        className="tone-touch-target shrink-0 whitespace-nowrap"
        onClick={onNewDoc}
      >
        <FilePlus2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("vault.newDoc")}
      </ToneButton>
      {hubEnabled && (
        <ToneButton
          variant="secondary"
          size="sm"
          className="tone-touch-target shrink-0 whitespace-nowrap"
          onClick={onAskAssistant}
        >
          <MessageSquarePlus
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          {t("vault.askAssistant")}
        </ToneButton>
      )}
      {showProposalsTrigger && onOpenProposals && (
        <ToneButton
          variant={pendingProposalsCount > 0 ? "secondary" : "ghost"}
          size="sm"
          className="tone-touch-target shrink-0 whitespace-nowrap"
          onClick={onOpenProposals}
          data-slot="spaces-proposals-trigger"
        >
          <ClipboardCheck
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span>{t("kbLiving.proposals.button")}</span>
          {pendingProposalsCount > 0 && (
            <ToneBadge tone="accent" size="sm" className="tone-tabular">
              {pendingProposalsCount}
            </ToneBadge>
          )}
        </ToneButton>
      )}
      <ToneButton
        variant="ghost"
        size="sm"
        className="tone-touch-target shrink-0 whitespace-nowrap"
        onClick={onOpenHealth}
      >
        <Activity className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("kbLiving.health.button")}
      </ToneButton>
      {onOpenSharePortal && (
        <ToneButton
          variant="ghost"
          size="sm"
          className="tone-touch-target shrink-0 whitespace-nowrap"
          onClick={onOpenSharePortal}
          data-slot="spaces-share-portal-trigger"
        >
          <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("kbLiving.portal.shareButton")}
        </ToneButton>
      )}
      <ToneTooltip content={t("vault.refreshDir")}>
        <ToneButton
          variant="ghost"
          size="icon-sm"
          loading={refreshing}
          onClick={onRefresh}
          aria-label={t("vault.refreshDir")}
          className="tone-touch-target shrink-0"
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </ToneTooltip>
    </div>
  );
}
