import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  MeetingActionItem,
  MeetingASRStatus,
  MeetingItem,
  MeetingRule,
  ProjectItem,
  TableSummary,
} from "@/types";

import { MeetingIngestDialogs } from "./MeetingIngestDialogs";
import { MeetingRecipeAndRulesDialogs } from "./MeetingRecipeAndRulesDialogs";

export interface MeetingModalsProps {
  spaceSlug: string;
  meetings: ReadonlyArray<MeetingItem>;
  selectedMeeting: MeetingItem | null;
  rules: ReadonlyArray<MeetingRule>;
  spaceTables: ReadonlyArray<TableSummary>;
  spaceProjects: ReadonlyArray<ProjectItem>;
  asrStatus: MeetingASRStatus | null;
  toneLocale: ToneLocale;
  onNavigateUri?: FdbNavigateHandler;

  // Dialog open states
  importOpen: boolean;
  onCloseImport: () => void;
  transcribeOpen: boolean;
  onCloseTranscribe: () => void;
  rulesOpen: boolean;
  onCloseRules: () => void;
  recipeOpen: boolean;
  onCloseRecipe: () => void;
  renameOpen: boolean;
  onCloseRename: () => void;
  pushActionTarget: MeetingActionItem | null;
  onClosePushAction: () => void;

  // Callbacks
  onMeetingCreated: (meeting: MeetingItem) => void;
  onMeetingUpdated: (meeting: MeetingItem) => void;
  onRuleCreated: (rule: MeetingRule) => void;
}

export function MeetingModals({
  spaceSlug,
  meetings,
  selectedMeeting,
  rules,
  spaceTables,
  spaceProjects,
  asrStatus,
  toneLocale,
  onNavigateUri,
  importOpen,
  onCloseImport,
  transcribeOpen,
  onCloseTranscribe,
  rulesOpen,
  onCloseRules,
  recipeOpen,
  onCloseRecipe,
  renameOpen,
  onCloseRename,
  pushActionTarget,
  onClosePushAction,
  onMeetingCreated,
  onMeetingUpdated,
  onRuleCreated,
}: MeetingModalsProps) {
  const { t } = useI18n();
  const td = useDataT();

  // Rename meeting state
  const [renameDraft, setRenameDraft] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  // Push action item state
  const [pushKind, setPushKind] = useState<"table" | "project" | null>(null);
  const [pushTableId, setPushTableId] = useState("");
  const [pushProjectId, setPushProjectId] = useState("");
  const [pushingAction, setPushingAction] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);

  const activeRenameDraft = renameDraft ?? selectedMeeting?.title ?? "";
  const activePushKind = pushKind ?? (spaceTables.length > 0 ? "table" : "project");
  const activePushTableId = pushTableId || spaceTables[0]?.id || "";
  const activePushProjectId = pushProjectId || spaceProjects[0]?.id || "";

  function handleCloseRenameDialog() {
    setRenameDraft(null);
    setRenameError(null);
    onCloseRename();
  }

  function handleClosePushDialog() {
    setPushKind(null);
    setPushTableId("");
    setPushProjectId("");
    setPushError(null);
    onClosePushAction();
  }

  const pushKindOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"table" | "project">>>(
    () => [
      { value: "table", label: td("meetings.ext.pushToTable") },
      { value: "project", label: td("meetings.ext.pushToProject") },
    ],
    [td],
  );

  async function handleConfirmRename() {
    if (!selectedMeeting || !activeRenameDraft.trim() || renaming) return;
    setRenaming(true);
    setRenameError(null);
    try {
      const updated = await api.updateMeeting(selectedMeeting.id, {
        title: activeRenameDraft.trim(),
      });
      onMeetingUpdated(updated);
      toneToast.success(td("meetings.ext.renamedToast"));
      handleCloseRenameDialog();
    } catch (err) {
      setRenameError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setRenaming(false);
    }
  }

  async function handleConfirmPushAction() {
    if (!selectedMeeting || !pushActionTarget?.id || pushingAction) return;
    const targetId = activePushKind === "table" ? activePushTableId : activePushProjectId;
    if (!targetId) return;
    setPushingAction(true);
    setPushError(null);
    try {
      const res = await api.pushMeetingActionItem(selectedMeeting.id, pushActionTarget.id, {
        target_kind: activePushKind,
        target_id: targetId,
      });
      if (res.meeting) onMeetingUpdated(res.meeting);
      toneToast.success(td("meetings.ext.pushSuccessToast"));
      handleClosePushDialog();
    } catch (err) {
      setPushError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setPushingAction(false);
    }
  }

  return (
    <>
      <MeetingRecipeAndRulesDialogs
        spaceSlug={spaceSlug}
        meetings={meetings}
        selectedMeeting={selectedMeeting}
        rules={rules}
        spaceTables={spaceTables}
        toneLocale={toneLocale}
        onNavigateUri={onNavigateUri}
        rulesOpen={rulesOpen}
        onCloseRules={onCloseRules}
        recipeOpen={recipeOpen}
        onCloseRecipe={onCloseRecipe}
        onRuleCreated={onRuleCreated}
      />

      <MeetingIngestDialogs
        spaceSlug={spaceSlug}
        asrStatus={asrStatus}
        toneLocale={toneLocale}
        importOpen={importOpen}
        onCloseImport={onCloseImport}
        transcribeOpen={transcribeOpen}
        onCloseTranscribe={onCloseTranscribe}
        onMeetingCreated={onMeetingCreated}
      />

      {/* Rename Meeting Dialog */}
      <ToneDialog
        open={renameOpen}
        onClose={() => {
          if (!renaming) handleCloseRenameDialog();
        }}
        closeDisabled={renaming}
        title={td("meetings.ext.renameMeeting")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={renaming}
              onClick={handleCloseRenameDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={renaming}
              disabled={!activeRenameDraft.trim()}
              onClick={() => void handleConfirmRename()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3">
          {renameError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "重命名失败" : "Rename failed"}
              dismissible
              onDismiss={() => setRenameError(null)}
            >
              {renameError}
            </ToneAlert>
          )}
          <ToneField htmlFor="rename-meeting-input" label={t("meetings.importDialog.meetingTitle")}>
            <ToneInput
              id="rename-meeting-input"
              value={activeRenameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && activeRenameDraft.trim()) {
                  e.preventDefault();
                  void handleConfirmRename();
                }
              }}
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Push Action Item to Table / Project Dialog */}
      <ToneDialog
        open={pushActionTarget !== null}
        onClose={() => {
          if (!pushingAction) handleClosePushDialog();
        }}
        closeDisabled={pushingAction}
        title={td("meetings.ext.pushActionTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={pushingAction}
              onClick={handleClosePushDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={pushingAction}
              disabled={activePushKind === "table" ? !activePushTableId : !activePushProjectId}
              onClick={() => void handleConfirmPushAction()}
            >
              {td("meetings.ext.pushConfirm")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {pushError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "推送行动项失败" : "Failed to push action item"}
              dismissible
              onDismiss={() => setPushError(null)}
            >
              {pushError}
            </ToneAlert>
          )}
          {pushActionTarget && (
            <ToneCard
              variant="subtle"
              radius="md"
              className="px-3 py-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
            >
              {pushActionTarget.title || pushActionTarget.task}
            </ToneCard>
          )}
          <ToneSegmentedControl
            size="sm"
            options={pushKindOptions}
            value={activePushKind}
            onChange={setPushKind}
            aria-label={td("meetings.ext.pushActionTitle")}
          />
          {activePushKind === "table" ? (
            <ToneField htmlFor="push-table" label={td("meetings.ext.pushTargetTable")}>
              <ToneSelect
                id="push-table"
                value={activePushTableId}
                onValueChange={setPushTableId}
                options={spaceTables.map((tb) => ({ value: tb.id, label: tb.name }))}
                disabled={spaceTables.length === 0}
              />
            </ToneField>
          ) : (
            <ToneField htmlFor="push-project" label={td("meetings.ext.pushTargetProject")}>
              <ToneSelect
                id="push-project"
                value={activePushProjectId}
                onValueChange={setPushProjectId}
                options={spaceProjects.map((pr) => ({ value: pr.id, label: pr.name }))}
                disabled={spaceProjects.length === 0}
              />
            </ToneField>
          )}
        </div>
      </ToneDialog>
    </>
  );
}
