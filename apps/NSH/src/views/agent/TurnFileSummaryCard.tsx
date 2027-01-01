/**
 * TurnFileSummaryCard — Collapsible turn-level file change summary & conflict-safe
 * checkpoint rewind preflight dialog (`ZC-18`).
 *
 * - Summarizes all files touched in a turn with `+A -D` `tabular-nums` stats and `<FileTypeIcon>`.
 * - Uses native `<Collapsible reveal revealSpring={{ stiffness: 420, damping: 34 }}>` (zero `bg-tint-field border`).
 * - Before rewinding to a checkpoint, runs conflict preflight categorizing files into:
 *   `safeFiles` (clean match), `unsafeFiles` (externally modified — NEVER silently overwritten!),
 *   and `ignoredFiles` (untouched / excluded), presented inside a `<ToneDialog>`.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import {
  FileTypeIcon,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneSwitch,
} from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  G2,
  resolveMotionStyle,
} from "./motionPresets";

export interface TurnChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  addedLines: number;
  deletedLines: number;
  baselineHash?: string | null;
  expectedHash?: string | null;
  currentHash?: string | null;
  ignored?: boolean;
}

export interface RewindPreflightResult {
  safeFiles: TurnChangedFile[];
  unsafeFiles: TurnChangedFile[];
  ignoredFiles: TurnChangedFile[];
  hasConflicts: boolean;
}

/**
 * Pure conflict preflight classifier (`ZC-18`):
 * - Files marked `ignored` go to `ignoredFiles`.
 * - Files where `currentHash` diverged from `expectedHash` (externally edited after turn)
 *   are flagged in `unsafeFiles` so rewind NEVER silently overwrites user edits.
 * - Remaining files go to `safeFiles`.
 */
export function classifyRewindPreflight(
  files: readonly TurnChangedFile[],
): RewindPreflightResult {
  const safeFiles: TurnChangedFile[] = [];
  const unsafeFiles: TurnChangedFile[] = [];
  const ignoredFiles: TurnChangedFile[] = [];

  for (const f of files) {
    if (f.ignored) {
      ignoredFiles.push(f);
      continue;
    }
    if (
      typeof f.expectedHash === "string" &&
      f.expectedHash.length > 0 &&
      typeof f.currentHash === "string" &&
      f.currentHash.length > 0 &&
      f.currentHash !== f.expectedHash
    ) {
      unsafeFiles.push(f);
      continue;
    }
    safeFiles.push(f);
  }

  return {
    safeFiles,
    unsafeFiles,
    ignoredFiles,
    hasConflicts: unsafeFiles.length > 0,
  };
}

export interface TurnFileSummaryCardProps {
  turnId: string;
  files: TurnChangedFile[];
  checkpointId?: string | null;
  defaultExpanded?: boolean;
  rewinding?: boolean;
  onInspectFile?: (path: string) => void;
  onOpenDiff?: (path: string) => void;
  onPreflightRewind?: (
    checkpointId: string,
  ) => Promise<RewindPreflightResult> | RewindPreflightResult;
  onConfirmRewind?: (
    checkpointId: string,
    options: { includeUnsafe: boolean; safePaths: string[]; unsafePaths: string[] },
  ) => void | Promise<void>;
  testIDPrefix?: string;
}

export function TurnFileSummaryCard(props: TurnFileSummaryCardProps): JSX.Element {
  const expanded = signal<boolean>(Boolean(props.defaultExpanded));
  const preflightOpen = signal(false);
  const preflightLoading = signal(false);
  const preflight = signal<RewindPreflightResult | null>(null);
  const includeUnsafe = signal(false);
  const submittingRewind = signal(false);

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? `turn-files-${props.turnId}`;

  const totalAdded = () =>
    props.files.reduce((sum, f) => sum + Math.max(0, f.addedLines), 0);
  const totalDeleted = () =>
    props.files.reduce((sum, f) => sum + Math.max(0, f.deletedLines), 0);

  const headline = () => {
    const n = props.files.length;
    return isEn()
      ? `${n} ${n === 1 ? "file" : "files"} changed`
      : `本轮变更 ${n} 个文件`;
  };

  const handleOpenRewindDialog = async () => {
    const cpId = props.checkpointId;
    if (!cpId) return;
    includeUnsafe.set(false);
    preflightOpen.set(true);
    preflightLoading.set(true);
    try {
      const result = props.onPreflightRewind
        ? await Promise.resolve(props.onPreflightRewind(cpId))
        : classifyRewindPreflight(props.files);
      preflight.set(result);
    } finally {
      preflightLoading.set(false);
    }
  };

  const handleExecuteRewind = async () => {
    const cpId = props.checkpointId;
    const pf = preflight();
    if (!cpId || !pf || !props.onConfirmRewind || submittingRewind()) return;
    submittingRewind.set(true);
    try {
      await Promise.resolve(
        props.onConfirmRewind(cpId, {
          includeUnsafe: includeUnsafe(),
          safePaths: pf.safeFiles.map((f) => f.path),
          unsafePaths: includeUnsafe() ? pf.unsafeFiles.map((f) => f.path) : [],
        }),
      );
      preflightOpen.set(false);
    } finally {
      submittingRewind.set(false);
    }
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <If when={props.files.length > 0}>
      <View testID={prefix()} class="w-full">
        <Collapsible
          open={expanded()}
          reveal
          revealSpring={COLLAPSIBLE_REVEAL_SPRING}
          style={G2}
          class="w-full rounded-xl bg-surface px-3 py-2 gap-2"
          content={
            <View testID={`${prefix()}-list`} class="gap-1 pt-1 border-t border-border">
              <Each of={props.files} key={(f) => f.path}>
                {(file) => (
                  <View class="flex-row items-center justify-between gap-2 py-1">
                    <Button
                      style={resolveMotionStyle(AGENT_MOTION.hover)}
                      onPress={() => {
                        if (props.onOpenDiff) props.onOpenDiff(file().path);
                        else props.onInspectFile?.(file().path);
                      }}
                      class="flex-row items-center gap-2 flex-1 min-w-0 rounded-sm hover:bg-tint-field px-1 py-0.5"
                    >
                      <FileTypeIcon name={file().path} size={14} />
                      <Text class="text-xs font-mono text-foreground truncate flex-1 min-w-0">
                        {file().path}
                      </Text>
                    </Button>

                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <If when={file().addedLines > 0}>
                        <Text class="text-xs font-mono text-added tabular-nums">
                          +{file().addedLines}
                        </Text>
                      </If>
                      <If when={file().deletedLines > 0}>
                        <Text class="text-xs font-mono text-destructive tabular-nums">
                          -{file().deletedLines}
                        </Text>
                      </If>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          }
        >
          <View class="w-full flex-row items-center justify-between gap-2 flex-wrap">
            <Button
              testID={`${prefix()}-toggle`}
              accessibilityState={{ expanded: expanded() }}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() => expanded.update((v) => !v)}
              class="flex-row items-center gap-2 flex-1 min-w-0 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <View style={chevronStyle()} class="shrink-0">
                <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
              </View>
              <ToneIcon name="file-text" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs font-medium text-foreground tabular-nums truncate">
                {headline()}
              </Text>
              <View class="flex-row items-center gap-1.5 shrink-0">
                <If when={totalAdded() > 0}>
                  <Text class="text-xs font-mono font-medium text-added tabular-nums">
                    +{totalAdded()}
                  </Text>
                </If>
                <If when={totalDeleted() > 0}>
                  <Text class="text-xs font-mono font-medium text-destructive tabular-nums">
                    -{totalDeleted()}
                  </Text>
                </If>
              </View>
            </Button>

            <If when={Boolean(props.checkpointId && props.onConfirmRewind)}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={isEn() ? "Rewind" : "回滚此轮"}
                busy={Boolean(props.rewinding)}
                testID={`${prefix()}-rewind-btn`}
                onPress={() => void handleOpenRewindDialog()}
              />
            </If>
          </View>
        </Collapsible>

        {/* Conflict Preflight ToneDialog */}
        <ToneDialog
          open={preflightOpen()}
          role="alertdialog"
          title={isEn() ? "Checkpoint rewind preflight" : "回滚冲突预检"}
          description={
            isEn()
              ? "Review file status before restoring this turn checkpoint. Externally edited files are protected by default."
              : "回滚前已校验各文件哈希，外部手动修改过的文件默认不会被覆盖。"
          }
          testID={`${prefix()}-rewind-dialog`}
          onClose={() => preflightOpen.set(false)}
          footer={
            <View class="flex-row items-center gap-2 flex-wrap justify-end">
              <ToneButton
                variant="ghost"
                size="sm"
                label={isEn() ? "Cancel" : "取消"}
                disabled={submittingRewind()}
                onPress={() => preflightOpen.set(false)}
              />
              <ToneButton
                variant={includeUnsafe() ? "danger" : "primary"}
                size="sm"
                label={
                  includeUnsafe()
                    ? isEn()
                      ? "Overwrite & rewind all"
                      : "覆盖冲突并全部回滚"
                    : preflight()?.hasConflicts
                      ? isEn()
                        ? `Rewind ${preflight()?.safeFiles.length ?? 0} safe files`
                        : `仅回滚 ${preflight()?.safeFiles.length ?? 0} 个安全文件`
                      : isEn()
                        ? "Confirm rewind"
                        : "确认回滚"
                }
                disabled={
                  preflightLoading() ||
                  submittingRewind() ||
                  (!includeUnsafe() && (preflight()?.safeFiles.length ?? 0) === 0)
                }
                busy={submittingRewind()}
                testID={`${prefix()}-confirm-rewind`}
                onPress={() => void handleExecuteRewind()}
              />
            </View>
          }
        >
          <If when={preflightLoading()}>
            <Text class="text-xs text-ink-secondary">
              {isEn() ? "Checking file hashes…" : "正在比对工作区文件哈希…"}
            </Text>
          </If>

          <If when={!preflightLoading() && Boolean(preflight())}>
            <Scroll class="max-h-[280px]">
              <View class="gap-3">
                {/* Unsafe / Conflicted files */}
                <If when={(preflight()?.unsafeFiles.length ?? 0) > 0}>
                  <View
                    testID={`${prefix()}-unsafe-section`}
                    style={G2}
                    class="rounded-lg bg-destructive/8 border border-destructive/30 p-3 gap-2"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-semibold text-destructive">
                        {isEn()
                          ? `External conflicts (${preflight()!.unsafeFiles.length})`
                          : `存在外部手改冲突（${preflight()!.unsafeFiles.length}）`}
                      </Text>
                      <ToneBadge label={isEn() ? "Protected" : "默认跳过"} tone="danger" />
                    </View>
                    <Each of={preflight()!.unsafeFiles} key={(f) => f.path}>
                      {(f) => (
                        <View class="flex-row items-center gap-2">
                          <FileTypeIcon name={f().path} size={13} />
                          <Text class="text-xs font-mono text-foreground truncate flex-1">
                            {f().path}
                          </Text>
                        </View>
                      )}
                    </Each>
                    <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-destructive/20">
                      <Text class="text-xs text-ink-secondary flex-1">
                        {isEn()
                          ? "Also overwrite externally modified files"
                          : "强行覆盖上述外部修改过的文件"}
                      </Text>
                      <ToneSwitch
                        checked={includeUnsafe()}
                        size="sm"
                        accessibilityLabel={
                          isEn() ? "Overwrite conflicted files" : "覆盖冲突文件"
                        }
                        testID={`${prefix()}-include-unsafe`}
                        onChange={(v) => includeUnsafe.set(v)}
                      />
                    </View>
                  </View>
                </If>

                {/* Safe files */}
                <If when={(preflight()?.safeFiles.length ?? 0) > 0}>
                  <View
                    testID={`${prefix()}-safe-section`}
                    style={G2}
                    class="rounded-lg bg-surface p-3 gap-1.5"
                  >
                    <Text class="text-xs font-medium text-foreground tabular-nums">
                      {isEn()
                        ? `Safe to restore (${preflight()!.safeFiles.length})`
                        : `可安全回滚（${preflight()!.safeFiles.length}）`}
                    </Text>
                    <Each of={preflight()!.safeFiles} key={(f) => f.path}>
                      {(f) => (
                        <View class="flex-row items-center gap-2">
                          <FileTypeIcon name={f().path} size={13} />
                          <Text class="text-xs font-mono text-ink-secondary truncate flex-1">
                            {f().path}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>

                {/* Ignored files */}
                <If when={(preflight()?.ignoredFiles.length ?? 0) > 0}>
                  <View
                    testID={`${prefix()}-ignored-section`}
                    style={G2}
                    class="rounded-lg bg-surface p-3 gap-1.5"
                  >
                    <Text class="text-xs font-medium text-ink-tertiary tabular-nums">
                      {isEn()
                        ? `Ignored / untouched (${preflight()!.ignoredFiles.length})`
                        : `已忽略文件（${preflight()!.ignoredFiles.length}）`}
                    </Text>
                    <Each of={preflight()!.ignoredFiles} key={(f) => f.path}>
                      {(f) => (
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {f().path}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </Scroll>
          </If>
        </ToneDialog>
      </View>
    </If>
  );
}
