/**
 * TurnFileSummaryCard — Collapsible per-turn changed-file summary with
 * conflict-preflight Checkpoint safe rollback (`gitCheckpointRollback`) (ZC-18).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import type { GitCheckpointRollbackResult } from "../../lib/types";
import { FileTypeIcon, ToneButton, ToneDialog, ToneIcon } from "../../ui";
import { AGENT_MOTION, COLLAPSIBLE_SPRING, G2, resolveMotionStyle } from "./motionPresets";

export interface TurnChangedFileEntry {
  path: string;
  added: number;
  deleted: number;
}

export interface TurnFileSummaryCardProps {
  turnId: string;
  repoRoot: string;
  checkpointId?: string | null;
  files: TurnChangedFileEntry[];
  onOpenFile?: (relPath: string) => void;
  onRolledBack?: () => void;
  testID?: string;
}

export function TurnFileSummaryCard(props: TurnFileSummaryCardProps): JSX.Element {
  const expanded = signal(false);
  const preflight = signal<GitCheckpointRollbackResult | null>(null);
  const loadingPreflight = signal(false);
  const rollingBack = signal(false);

  const totalAdded = () => props.files.reduce((sum, f) => sum + f.added, 0);
  const totalDeleted = () => props.files.reduce((sum, f) => sum + f.deleted, 0);

  const runPreflight = async () => {
    if (!props.checkpointId || !props.repoRoot) return;
    loadingPreflight.set(true);
    try {
      const preview = await nativeBridge.gitCheckpointRollback(props.repoRoot, {
        checkpointId: props.checkpointId,
        dryRun: true,
      });
      preflight.set(preview);
    } catch (err) {
      pushToast({
        title: t("agent.checkpoint.previewTitle"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      loadingPreflight.set(false);
    }
  };

  const confirmRollback = async (force = false) => {
    if (!props.checkpointId || !props.repoRoot) return;
    rollingBack.set(true);
    try {
      const res = await nativeBridge.gitCheckpointRollback(props.repoRoot, {
        checkpointId: props.checkpointId,
        dryRun: false,
        force,
      });
      if (res.applied) {
        preflight.set(null);
        pushToast({ title: t("agent.checkpoint.restoredToast"), severity: "success" });
        props.onRolledBack?.();
      } else {
        preflight.set(res);
      }
    } catch (err) {
      pushToast({
        title: t("agent.checkpoint.previewTitle"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      rollingBack.set(false);
    }
  };

  return (
    <If when={props.files.length > 0}>
      <View testID={props.testID ?? `turn-files-${props.turnId}`} class="w-full gap-1.5 pt-1">
        <Collapsible
          open={expanded()}
          reveal={true}
          revealSpring={COLLAPSIBLE_SPRING}
          class="w-full gap-1.5"
          content={
            <View style={G2} class="w-full rounded-md bg-tint-field px-3 py-2 gap-1">
              <Each of={props.files} key={(f) => f.path}>
                {(file) => (
                  <Button
                    style={resolveMotionStyle(AGENT_MOTION.hover)}
                    onPress={() => props.onOpenFile?.(file().path)}
                    class="w-full py-1 px-1.5 rounded-sm hover:bg-tint-strong flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <FileTypeIcon name={file().path} size={13} />
                      <Text class="text-sm font-mono text-foreground truncate flex-1">
                        {file().path}
                      </Text>
                    </View>
                    <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
                      {t("agent.checkpoint.filesChanged", {
                        added: file().added,
                        deleted: file().deleted,
                      })}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          }
        >
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <Button
              testID={`turn-files-toggle-${props.turnId}`}
              accessibilityState={{ expanded: expanded() }}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() => expanded.update((v) => !v)}
              class="min-h-7 px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
            >
              <ToneIcon name="file-text" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm font-medium text-ink-secondary tabular-nums">
                {t("agent.checkpoint.summary", { count: props.files.length })}
              </Text>
              <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                {t("agent.checkpoint.filesChanged", {
                  added: totalAdded(),
                  deleted: totalDeleted(),
                })}
              </Text>
              <ToneIcon
                name={expanded() ? "chevron-down" : "chevron-right"}
                size={12}
                class="tint-ink-tertiary shrink-0"
              />
            </Button>

            <If when={Boolean(props.checkpointId && props.repoRoot)}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("agent.checkpoint.rollback")}
                busy={loadingPreflight()}
                testID={`turn-checkpoint-rollback-${props.turnId}`}
                onPress={() => void runPreflight()}
              />
            </If>
          </View>
        </Collapsible>

        <ToneDialog
          open={Boolean(preflight())}
          role="alertdialog"
          title={t("agent.checkpoint.previewTitle")}
          description={t("agent.checkpoint.previewDesc", {
            restoreCount: preflight()?.restoredFiles.length ?? 0,
            removeCount: preflight()?.removedFiles.length ?? 0,
          })}
          onClose={() => preflight.set(null)}
          footer={
            <>
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                onPress={() => preflight.set(null)}
              />
              <If
                when={(preflight()?.conflicts.length ?? 0) === 0 && preflight()?.headMatched !== false}
                else={
                  <ToneButton
                    variant="danger"
                    label={t("agent.checkpoint.forceRollback")}
                    busy={rollingBack()}
                    testID={`turn-checkpoint-force-${props.turnId}`}
                    onPress={() => void confirmRollback(true)}
                  />
                }
              >
                <ToneButton
                  variant="primary"
                  label={t("agent.checkpoint.confirmRollback")}
                  busy={rollingBack()}
                  testID={`turn-checkpoint-confirm-${props.turnId}`}
                  onPress={() => void confirmRollback(false)}
                />
              </If>
            </>
          }
        >
          <View class="gap-2">
            <If when={preflight()?.headMatched === false}>
              <View style={G2} class="rounded-md bg-destructive/12 px-3 py-2">
                <Text class="text-sm text-destructive">
                  {t("agent.checkpoint.headMismatchWarning")}
                </Text>
              </View>
            </If>

            <If when={(preflight()?.conflicts.length ?? 0) > 0}>
              <View style={G2} class="rounded-md bg-destructive/12 px-3 py-2 gap-1">
                <Text class="text-sm font-medium text-destructive">
                  {t("agent.checkpoint.conflictWarning", {
                    count: preflight()?.conflicts.length ?? 0,
                  })}
                </Text>
                <Each of={preflight()?.conflicts ?? []} key={(c) => c.path}>
                  {(conflict) => (
                    <Text class="text-sm font-mono text-destructive">
                      {`${conflict().path} (${conflict().reason})`}
                    </Text>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </ToneDialog>
      </View>
    </If>
  );
}
