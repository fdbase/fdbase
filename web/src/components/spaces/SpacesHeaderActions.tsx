import {
  Activity,
  FilePlus2,
  FolderPlus,
  MessageSquarePlus,
  RefreshCw,
  Upload,
} from "lucide-react";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";

export interface SpacesHeaderActionsProps {
  hasDirtyTextDraft: boolean;
  uploading: boolean;
  refreshing: boolean;
  hubEnabled: boolean;
  onUpload: () => void;
  onNewFolder: () => void;
  onNewDoc: () => void;
  onAskAssistant: () => void;
  onOpenHealth: () => void;
  onRefresh: () => void;
}

export function SpacesHeaderActions({
  hasDirtyTextDraft,
  uploading,
  refreshing,
  hubEnabled,
  onUpload,
  onNewFolder,
  onNewDoc,
  onAskAssistant,
  onOpenHealth,
  onRefresh,
}: SpacesHeaderActionsProps) {
  const { t } = useI18n();

  return (
    <div className="flex max-w-full flex-wrap items-center gap-1.5 sm:gap-2">
      <ToneButton
        variant={hasDirtyTextDraft ? "secondary" : "primary"}
        size="sm"
        className="tone-touch-target"
        disabled={uploading}
        loading={uploading}
        onClick={onUpload}
      >
        <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("vault.uploadFile")}
      </ToneButton>
      <ToneButton variant="secondary" size="sm" className="tone-touch-target" onClick={onNewFolder}>
        <FolderPlus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("vault.newFolder")}
      </ToneButton>
      <ToneButton variant="secondary" size="sm" className="tone-touch-target" onClick={onNewDoc}>
        <FilePlus2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("vault.newDoc")}
      </ToneButton>
      {hubEnabled && (
        <ToneButton
          variant="secondary"
          size="sm"
          className="tone-touch-target"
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
      <ToneButton variant="ghost" size="sm" className="tone-touch-target" onClick={onOpenHealth}>
        <Activity className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("kbLiving.health.button")}
      </ToneButton>
      <ToneTooltip content={t("vault.refreshDir")}>
        <ToneButton
          variant="ghost"
          size="icon-sm"
          loading={refreshing}
          onClick={onRefresh}
          aria-label={t("vault.refreshDir")}
          className="tone-touch-target"
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </ToneTooltip>
    </div>
  );
}
