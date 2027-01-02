/**
 * MemoryVersionModal — 30-day version history modal for a MemoryHub entry (ADR-0006 P1).
 * Lists snapshots from `GET /api/v1/spaces/{space_id}/memory/{entry_id}/versions`
 * and supports one-click restore via `POST .../restore`.
 */
import { effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { MemoryAuthorKind, MemoryEntry, MemoryVersionView } from "../../lib/types";
import { G2, ToneBadge, ToneButton, ToneDialog } from "../../ui";
import { formatShortDateTime } from "../workspace/workspaceData";
import { computeLineDiff, type DiffLine, estimateTextTokens } from "./memoryModel";

export interface MemoryVersionModalProps {
  open: boolean;
  spaceId: string;
  entry: MemoryEntry | null;
  onClose: () => void;
  onRestored: (restored: MemoryEntry) => void;
}

const AUTHOR_LABEL_KEYS: Record<MemoryAuthorKind, MessageKey> = {
  user: "memory.author.user",
  agent_hitl: "memory.author.agent_hitl",
  dream: "memory.author.dream",
  import: "memory.author.import",
  system: "memory.author.system",
};

function authorKindLabel(kind: MemoryAuthorKind | undefined): string {
  const key = kind ? AUTHOR_LABEL_KEYS[kind] : undefined;
  return key ? t(key) : t("memory.author.user");
}

interface IndexedDiffLine {
  idx: number;
  type: DiffLine["type"];
  text: string;
}

function buildIndexedDiff(oldText: string, newText: string): IndexedDiffLine[] {
  return computeLineDiff(oldText, newText).map((line, idx) => ({
    idx,
    type: line.type,
    text: line.text,
  }));
}

function formatTokenDelta(delta: number): string {
  const signed = delta > 0 ? `+${delta}` : String(delta);
  return t("memory.versions.tokenDelta", { delta: signed });
}

export function MemoryVersionModal(props: MemoryVersionModalProps): JSX.Element {
  const versions = signal<MemoryVersionView[]>([]);
  const loading = signal<boolean>(false);
  const loadError = signal<string | null>(null);
  const restoringRev = signal<number | null>(null);
  const expandedDiffRev = signal<number | null>(null);

  const loadVersions = async (spaceId: string, entryId: string) => {
    loading.set(true);
    loadError.set(null);
    expandedDiffRev.set(null);
    try {
      const list = await apiClient.listMemoryVersions(spaceId, entryId, 50);
      versions.set(list);
    } catch (err) {
      versions.set([]);
      loadError.set(err instanceof Error ? err.message : t("memory.versions.loadFailed"));
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    const isOpen = props.open;
    const entry = props.entry;
    const spaceId = props.spaceId;
    if (isOpen && entry) {
      void Promise.resolve().then(() => loadVersions(spaceId, entry.id));
    } else if (!isOpen) {
      void Promise.resolve().then(() => {
        versions.set([]);
        loadError.set(null);
        restoringRev.set(null);
        expandedDiffRev.set(null);
      });
    }
  });

  const handleRestore = async (versionRev: number) => {
    const entry = props.entry;
    if (!entry) return;
    restoringRev.set(versionRev);
    try {
      const restored = await apiClient.restoreMemoryVersion(props.spaceId, entry.id, versionRev);
      pushToast({
        title: t("memory.versions.restoredToast", { rev: String(versionRev) }),
        severity: "success",
      });
      props.onRestored(restored);
      props.onClose();
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("memory.versions.restoreFailed"),
        severity: "danger",
      });
    } finally {
      restoringRev.set(null);
    }
  };

  const toggleDiff = (versionRev: number) => {
    expandedDiffRev.set(expandedDiffRev() === versionRev ? null : versionRev);
  };

  return (
    <ToneDialog
      open={props.open}
      title={t("memory.versions.title")}
      description={t("memory.versions.retentionNotice")}
      widthClass="w-[620px]"
      showCloseButton={true}
      testID="memory-version-dialog"
      onClose={props.onClose}
      footer={
        <ToneButton
          label={t("common.close")}
          variant="ghost"
          testID="memory-version-close-btn"
          onPress={props.onClose}
        />
      }
    >
      <If when={loading()}>
        <View class="gap-2">
          <View style={G2} class="h-[68px] rounded-[12px] bg-tint-field" />
          <View style={G2} class="h-[68px] rounded-[12px] bg-tint-field" />
        </View>
      </If>

      <If when={!loading() && Boolean(loadError())}>
        <View class="rounded-[12px] bg-destructive/10 px-3 py-2.5 flex-row items-center justify-between gap-2">
          <Text class="text-sm text-destructive flex-1">{loadError() ?? ""}</Text>
          <ToneButton
            label={t("common.retry")}
            variant="ghost"
            size="sm"
            onPress={() => {
              const entry = props.entry;
              if (entry) void loadVersions(props.spaceId, entry.id);
            }}
          />
        </View>
      </If>

      <If when={!loading() && !loadError() && versions().length === 0}>
        <View class="py-6 items-center">
          <Text class="text-sm text-ink-tertiary">{t("memory.versions.empty")}</Text>
        </View>
      </If>

      <If when={!loading() && !loadError() && versions().length > 0}>
        <Scroll class="max-h-[420px]" contentClass="gap-2.5 pb-2">
          <Each of={versions()} key={(ver) => ver.id}>
            {(ver) => {
              const isCurrent = () =>
                props.entry?.version_rev !== undefined &&
                ver().version_rev === props.entry.version_rev;
              const isDiffOpen = () => !isCurrent() && expandedDiffRev() === ver().version_rev;
              const tokenDelta = () =>
                estimateTextTokens(ver().content) -
                estimateTextTokens(props.entry?.content ?? "");
              const tokenDeltaClass = () => {
                const delta = tokenDelta();
                if (delta > 0) return "text-xs font-mono text-added tabular-nums shrink-0";
                if (delta < 0) return "text-xs font-mono text-destructive tabular-nums shrink-0";
                return "text-xs font-mono text-ink-tertiary tabular-nums shrink-0";
              };
              const diffLines = () =>
                buildIndexedDiff(ver().content, props.entry?.content ?? "");
              const hasDiffChanges = () =>
                diffLines().some((line) => line.type !== "same");

              return (
                <View
                  style={G2}
                  class="rounded-[12px] bg-surface border border-border px-3.5 py-3 gap-1.5"
                  testID={`memory-version-item-v${ver().version_rev}`}
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <ToneBadge
                        label={`v${ver().version_rev}`}
                        tone={isCurrent() ? "accent" : "neutral"}
                      />
                      <ToneBadge
                        label={
                          ver().tier === "hot_index"
                            ? t("memory.tier.hot_index")
                            : t("memory.tier.cold_note")
                        }
                        tone={ver().tier === "hot_index" ? "accent" : "neutral"}
                      />
                      <ToneBadge label={authorKindLabel(ver().author_kind)} tone="neutral" />
                      <If when={!isCurrent()}>
                        <Text class={tokenDeltaClass()}>
                          {formatTokenDelta(tokenDelta())}
                        </Text>
                      </If>
                      <If when={Boolean(ver().topic_path)}>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {ver().topic_path}
                        </Text>
                      </If>
                    </View>
                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {formatShortDateTime(ver().created_at)}
                      </Text>
                      <If
                        when={!isCurrent()}
                        else={<ToneBadge label={t("memory.versions.current")} tone="success" />}
                      >
                        <ToneButton
                          label={
                            isDiffOpen()
                              ? t("memory.versions.hideDiff")
                              : t("memory.versions.showDiff")
                          }
                          variant="ghost"
                          size="sm"
                          testID={`memory-version-diff-toggle-v${ver().version_rev}`}
                          onPress={() => toggleDiff(ver().version_rev)}
                        />
                        <ToneButton
                          label={t("memory.versions.restore")}
                          variant="ghost"
                          size="sm"
                          busy={restoringRev() === ver().version_rev}
                          disabled={restoringRev() !== null}
                          testID={`memory-restore-v${ver().version_rev}`}
                          onPress={() => void handleRestore(ver().version_rev)}
                        />
                      </If>
                    </View>
                  </View>
                  <If when={Boolean(ver().summary_line?.trim())}>
                    <Text class="text-sm font-medium text-ink-secondary">
                      {ver().summary_line}
                    </Text>
                  </If>
                  <Text class="text-base text-foreground">{ver().content}</Text>
                  <If when={Boolean(ver().change_reason)}>
                    <Text class="text-sm text-ink-tertiary">{ver().change_reason}</Text>
                  </If>
                  <If when={isDiffOpen()}>
                    <View
                      style={G2}
                      class="mt-1 mb-0.5 rounded-[10px] bg-tint-field border border-border overflow-hidden pt-1.5 pb-2.5"
                      testID={`memory-version-diff-v${ver().version_rev}`}
                    >
                      <If
                        when={hasDiffChanges()}
                        else={
                          <View class="px-2.5 py-1.5">
                            <Text class="text-sm text-ink-tertiary">
                              {t("memory.versions.diffUnchanged")}
                            </Text>
                          </View>
                        }
                      >
                        <Each of={diffLines()} key={(line) => String(line.idx)}>
                          {(line) => {
                            const rowClass = () => {
                              if (line().type === "added") return "px-2.5 py-0.5 bg-added/12";
                              if (line().type === "removed")
                                return "px-2.5 py-0.5 bg-destructive/12";
                              return "px-2.5 py-0.5";
                            };
                            const textClass = () => {
                              if (line().type === "added")
                                return "text-sm font-mono text-added";
                              if (line().type === "removed")
                                return "text-sm font-mono text-destructive";
                              return "text-sm font-mono text-ink-secondary";
                            };
                            const prefix = () => {
                              if (line().type === "added") return "+ ";
                              if (line().type === "removed") return "- ";
                              return "  ";
                            };
                            return (
                              <View class={rowClass()}>
                                <Text class={textClass()}>{`${prefix()}${line().text}`}</Text>
                              </View>
                            );
                          }}
                        </Each>
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </ToneDialog>
  );
}
