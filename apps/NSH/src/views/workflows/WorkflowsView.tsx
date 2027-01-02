/**
 * WorkflowsView — First-class native `core.workflows` desktop workbench for FDBase NSH.
 *
 * Thin declarative shell composing:
 * - `useWorkflowsController` (signals, space/deep-link effects, API mutations)
 * - `WorkflowsSidebarRail` (276px Tone UI roster)
 * - `WorkflowDagTimeline` (topological Kahn layers, `depends_on`, `when`, HITL badges)
 * - `WorkflowRunInspector` (run history with Three Dots, per-step checkpoints, HITL resume)
 * - Conditionally mounted `<If>` overlays (`WorkflowEditorSheet`, `WorkflowTriggerDialog`, delete `ToneDialog`)
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { buildWorkflowWebhookUrl } from "../../api/workflows";
import { resolvedLocale, t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneSegmented,
  ToneSwitch,
} from "../../ui";
import { SopGraphBuilder } from "../bots/SopGraphBuilder";
import { useWorkflowsController, type WorkflowMainTab } from "./useWorkflowsController";
import { WorkflowDagTimeline } from "./WorkflowDagTimeline";
import { WorkflowEditorSheet } from "./WorkflowEditorSheet";
import { WorkflowRunInspector } from "./WorkflowRunInspector";
import { WorkflowsSidebarRail } from "./WorkflowsSidebarRail";
import {
  formatShortTimestamp,
  summarizeTriggerConfig,
  triggerKindIcon,
  triggerKindLabel,
} from "./workflowsModel";
import { WorkflowTriggerDialog } from "./WorkflowTriggerDialog";

export function WorkflowsView(): JSX.Element {
  const ctrl = useWorkflowsController();
  const sopDraftJson = signal("");

  const mainTabs = () => [
    {
      value: "dag" as WorkflowMainTab,
      label: t("workflows.tabDag"),
      testID: "workflows-tab-dag",
    },
    {
      value: "runs" as WorkflowMainTab,
      label: t("workflows.tabRuns", { count: ctrl.runs().length }),
      testID: "workflows-tab-runs",
    },
    {
      value: "sop" as WorkflowMainTab,
      label: resolvedLocale() === "en" ? "SOP Graph" : "SOP 画布",
      testID: "workflows-tab-sop",
    },
  ];

  return (
    <View testID="workflows-view" class="flex-1 flex-row bg-background overflow-hidden">
      {/* Left Rail: Space Workflow Roster */}
      <WorkflowsSidebarRail
        workflows={ctrl.filteredWorkflows}
        totalCount={() => ctrl.workflows().length}
        selectedId={() => ctrl.selectedWorkflow()?.id ?? null}
        loading={ctrl.loading}
        togglingId={ctrl.togglingWorkflowId}
        triggerFilter={ctrl.triggerFilter}
        onSearchCommitted={(q) => ctrl.searchQuery.set(q)}
        onTriggerFilterChange={(f) => ctrl.triggerFilter.set(f)}
        onSelect={ctrl.handleSelectWorkflow}
        onToggleEnabled={(wf, next) => void ctrl.handleToggleEnabled(wf, next)}
        onCreate={() => {
          ctrl.editingWorkflow.set(null);
          ctrl.editorOpen.set(true);
        }}
        onRefresh={() => void ctrl.loadSpaceWorkflows(activeSpaceId())}
      />

      {/* Right Main Pane */}
      <View class="flex-1 min-w-0 flex-col bg-background overflow-hidden">
        {/* Load Error Banner */}
        <If when={Boolean(ctrl.loadError())}>
          <View
            testID="workflows-error-banner"
            class="mx-6 mt-4 rounded-[12px] bg-destructive/10 px-3.5 py-2.5 flex-row items-center justify-between gap-3"
          >
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
              <Text class="text-sm text-destructive flex-1 truncate">
                {ctrl.loadError() ?? ""}
              </Text>
            </View>
            <ToneButton
              testID="workflows-error-retry-btn"
              variant="secondary"
              size="sm"
              label={t("common.retry")}
              onPress={() => void ctrl.loadSpaceWorkflows(activeSpaceId())}
            />
          </View>
        </If>

        <If
          when={ctrl.selectedWorkflow() !== null}
          else={
            <View class="flex-1 items-center justify-center px-8">
              <ToneEmpty
                title={t("workflows.selectOrCreateTitle")}
                description={t("workflows.selectOrCreateDesc")}
                actionLabel={t("workflows.create")}
                onAction={() => {
                  ctrl.editingWorkflow.set(null);
                  ctrl.editorOpen.set(true);
                }}
              />
            </View>
          }
        >
          {/* Selected Workflow Header */}
          <View
            testID="workflow-detail-header"
            class="px-6 py-4 border-b border-border gap-3 shrink-0"
          >
            <View class="flex-row items-center justify-between gap-4">
              <View class="flex-1 min-w-0 gap-1">
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Text
                    testID="workflow-detail-name"
                    class="text-xl font-semibold text-foreground truncate"
                  >
                    {ctrl.selectedWorkflow()!.name}
                  </Text>
                  <ToneBadge
                    label={triggerKindLabel(ctrl.selectedWorkflow()!.trigger_kind)}
                    tone="neutral"
                  />
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                    {`v${ctrl.selectedWorkflow()!.version}`}
                  </Text>
                </View>
                <If when={ctrl.selectedWorkflow()!.description.trim().length > 0}>
                  <Text class="text-sm text-ink-secondary truncate">
                    {ctrl.selectedWorkflow()!.description}
                  </Text>
                </If>
              </View>

              {/* Header Controls (Single Primary CTA: Trigger) */}
              <View class="flex-row items-center gap-2 shrink-0">
                <ToneSwitch
                  testID="workflow-header-enabled-switch"
                  size="sm"
                  checked={ctrl.selectedWorkflow()!.enabled}
                  disabled={ctrl.togglingWorkflowId() === ctrl.selectedWorkflow()!.id}
                  accessibilityLabel={t("workflows.enabledLabel")}
                  onChange={(next) => void ctrl.handleToggleEnabled(ctrl.selectedWorkflow()!, next)}
                />
                <If when={ctrl.selectedWorkflow()!.trigger_kind === "webhook"}>
                  <ToneCopyButton
                    testID="workflow-copy-webhook-btn"
                    text={() => buildWorkflowWebhookUrl(ctrl.selectedWorkflow()!.id)}
                    label={t("workflows.copyWebhookUrl")}
                    copiedLabel={t("workflows.copiedWebhookUrl")}
                    tooltip={buildWorkflowWebhookUrl(ctrl.selectedWorkflow()!.id)}
                    onCopied={() =>
                      pushToast({
                        title: t("workflows.webhookUrlCopiedToast"),
                        severity: "neutral",
                      })
                    }
                  />
                </If>
                <ToneButton
                  testID="workflow-edit-btn"
                  variant="secondary"
                  size="sm"
                  label={t("common.edit")}
                  onPress={() => {
                    ctrl.editingWorkflow.set(ctrl.selectedWorkflow());
                    ctrl.editorOpen.set(true);
                  }}
                >
                  <ToneIcon name="pencil" size={13} class="tint-foreground" />
                </ToneButton>
                <ToneButton
                  testID="workflow-delete-btn"
                  variant="ghost"
                  size="icon"
                  accessibilityLabel={t("common.delete")}
                  tooltip={t("common.delete")}
                  onPress={() => ctrl.deleteConfirmOpen.set(true)}
                >
                  <ToneIcon name="trash-2" size={14} class="tint-ink-secondary" />
                </ToneButton>
                <ToneButton
                  testID="workflow-trigger-btn"
                  variant="primary"
                  size="sm"
                  disabled={!ctrl.selectedWorkflow()!.enabled}
                  label={t("workflows.trigger")}
                  onPress={() => ctrl.triggerDialogOpen.set(true)}
                >
                  <ToneIcon name="zap" size={13} class="tint-primary-foreground" />
                </ToneButton>
              </View>
            </View>

            {/* Sub-bar: Segmented Tabs + Trigger Metadata */}
            <View class="flex-row items-center justify-between gap-3 flex-wrap">
              <ToneSegmented
                testID="workflows-main-tabs"
                items={mainTabs()}
                value={ctrl.activeTab}
                onChange={(val) => ctrl.activeTab.set(val)}
              />

              <View class="flex-row items-center gap-3 flex-wrap">
                <View class="flex-row items-center gap-1.5">
                  <ToneIcon
                    name={triggerKindIcon(ctrl.selectedWorkflow()!.trigger_kind)}
                    size={13}
                    class="tint-ink-tertiary"
                  />
                  <Text class="text-sm font-mono text-ink-secondary">
                    {summarizeTriggerConfig(ctrl.selectedWorkflow()!)}
                  </Text>
                </View>
                <If when={Boolean(ctrl.selectedWorkflow()!.last_run_at)}>
                  <Text class="text-xs text-ink-tertiary tabular-nums">
                    {`${t("workflows.lastRunLabel")} ${formatShortTimestamp(ctrl.selectedWorkflow()!.last_run_at)}`}
                  </Text>
                </If>
                <If when={Boolean(ctrl.selectedWorkflow()!.next_run_at)}>
                  <Text class="text-xs text-ink-tertiary tabular-nums">
                    {`${t("workflows.nextRunLabel")} ${formatShortTimestamp(ctrl.selectedWorkflow()!.next_run_at)}`}
                  </Text>
                </If>
              </View>
            </View>
          </View>

          {/* Main Scrollable Content */}
          <Scroll class="flex-1" contentClass="px-6 py-5 gap-5">
            <If when={ctrl.activeTab() === "dag"}>
              <View class="gap-4">
                <If when={ctrl.selectedWorkflow()!.trigger_kind === "webhook"}>
                  <View
                    testID="workflow-webhook-url-well"
                    style={G2}
                    class="rounded-[12px] bg-tint-field px-3.5 py-2.5 flex-row items-center justify-between gap-3"
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm text-ink-tertiary">
                        {t("workflows.webhookEndpointLabel")}
                      </Text>
                      <Text class="text-base font-mono text-foreground truncate">
                        {buildWorkflowWebhookUrl(ctrl.selectedWorkflow()!.id)}
                      </Text>
                    </View>
                    <ToneBadge
                      label={
                        ctrl.selectedWorkflow()!.has_webhook_secret
                          ? t("workflows.webhookSecretConfigured")
                          : t("workflows.webhookSecretMissing")
                      }
                      tone={ctrl.selectedWorkflow()!.has_webhook_secret ? "success" : "warning"}
                    />
                  </View>
                </If>
                <WorkflowDagTimeline steps={() => ctrl.selectedWorkflow()!.steps} />
              </View>
            </If>

            <If when={ctrl.activeTab() === "runs"}>
              <WorkflowRunInspector
                runs={ctrl.runs}
                selectedRunId={ctrl.selectedRunId}
                runDetail={ctrl.runDetail}
                loadingRuns={ctrl.loadingRuns}
                loadingDetail={ctrl.loadingRunDetail}
                actionBusy={ctrl.actionBusy}
                onSelectRun={(runId) => void ctrl.loadRunDetail(runId)}
                onRefreshRuns={() =>
                  void ctrl.loadRunsForWorkflow(
                    activeSpaceId(),
                    ctrl.selectedWorkflow()?.id ?? null,
                    ctrl.selectedRunId(),
                  )
                }
                onCancelRun={(runId) => void ctrl.handleCancelRun(runId)}
                onRetryRun={(runId, fromScratch) => void ctrl.handleRetryRun(runId, fromScratch)}
                onResumeRun={(runId, stepRunId, approved, note) =>
                  void ctrl.handleResumeRun(runId, stepRunId, approved, note)
                }
              />
            </If>

            <If when={ctrl.activeTab() === "sop"}>
              <View testID="workflows-sop-builder-pane" class="gap-3">
                <SopGraphBuilder
                  value={sopDraftJson()}
                  onChange={(next) => sopDraftJson.set(next)}
                  triggerLabel={ctrl.selectedWorkflow()?.name}
                />
              </View>
            </If>
          </Scroll>
        </If>
      </View>

      {/* Conditionally Mounted Overlays */}
      <WorkflowEditorSheet
        open={ctrl.editorOpen}
        spaceId={activeSpaceId}
        editingWorkflow={ctrl.editingWorkflow}
        busy={ctrl.savingWorkflow}
        onClose={() => {
          ctrl.editorOpen.set(false);
          ctrl.editingWorkflow.set(null);
        }}
        onCreateSubmit={(req) => void ctrl.handleCreateSubmit(req)}
        onUpdateSubmit={(id, req) => void ctrl.handleUpdateSubmit(id, req)}
      />

      <WorkflowTriggerDialog
        open={ctrl.triggerDialogOpen}
        workflowName={() => ctrl.selectedWorkflow()?.name ?? ""}
        busy={ctrl.triggering}
        onClose={() => ctrl.triggerDialogOpen.set(false)}
        onSubmit={(payload) => void ctrl.handleTriggerSubmit(payload)}
      />

      <If when={ctrl.deleteConfirmOpen()}>
        <ToneDialog
          open={true}
          role="alertdialog"
          testID="workflow-delete-confirm-dialog"
          title={t("workflows.deleteConfirmTitle")}
          description={t("workflows.deleteConfirmDesc", {
            name: ctrl.selectedWorkflow()?.name ?? "",
          })}
          onClose={() => ctrl.deleteConfirmOpen.set(false)}
          footer={
            <>
              <ToneButton
                testID="workflow-delete-cancel-btn"
                variant="ghost"
                label={t("common.cancel")}
                disabled={ctrl.deleting()}
                onPress={() => ctrl.deleteConfirmOpen.set(false)}
              />
              <ToneButton
                testID="workflow-delete-confirm-btn"
                variant="danger"
                label={t("common.delete")}
                busy={ctrl.deleting()}
                onPress={() => void ctrl.handleDeleteConfirm()}
              />
            </>
          }
        />
      </If>
    </View>
  );
}

export default WorkflowsView;
