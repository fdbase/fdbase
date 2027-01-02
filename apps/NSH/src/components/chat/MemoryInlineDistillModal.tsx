/**
 * MemoryInlineDistillModal — M6 one-click "沉淀为记忆" dialog invoked from message action bar.
 * Pre-fills content, suggested `tier`/`category`/`topic_path`, and `fdb://` message URI.
 * Uses `ToneInput` for zero-misfire CJK IME (`isComposing`) protection.
 */
import { type JSX, linkedSignal, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { MemoryKind, MemoryTier } from "../../lib/types";
import {
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { StyledSelect } from "../../views/workspace/StyledSelect";
import type { DistillMemorySuggestion } from "./memoryInlineHelpers";

export interface MemoryInlineDistillModalProps {
  open: boolean;
  spaceId: string;
  suggestion: DistillMemorySuggestion | null;
  onClose: () => void;
  onSaved?: () => void;
}

const tierOptions = (): readonly ToneSegmentedItem<MemoryTier>[] => [
  { value: "hot_index", label: t("memory.tier.hot_index"), testID: "distill-tier-hot_index" },
  { value: "cold_note", label: t("memory.tier.cold_note"), testID: "distill-tier-cold_note" },
];

const categoryOptions = (): SelectItem[] => [
  { value: "fact", title: t("memory.cat.fact") },
  { value: "preference", title: t("memory.cat.preference") },
  { value: "decision", title: t("memory.cat.decision") },
  { value: "procedure", title: t("memory.cat.procedure") },
  { value: "episode", title: t("memory.cat.episode") },
];

export function MemoryInlineDistillModal(props: MemoryInlineDistillModalProps): JSX.Element {
  const content = linkedSignal<string>(() =>
    props.open && props.suggestion ? props.suggestion.content : "",
  );
  const category = linkedSignal<MemoryKind>(() =>
    props.open && props.suggestion ? props.suggestion.category : "fact",
  );
  const tier = linkedSignal<MemoryTier>(() =>
    props.open && props.suggestion ? props.suggestion.tier : "cold_note",
  );
  const topicPath = linkedSignal<string>(() =>
    props.open && props.suggestion ? props.suggestion.topicPath : "",
  );
  const sourceUri = linkedSignal<string>(() =>
    props.open && props.suggestion ? props.suggestion.sourceUri : "",
  );
  const error = linkedSignal<string | null>(() => {
    void props.open;
    void props.suggestion;
    return null;
  });
  const saving = signal<boolean>(false);

  const handleSave = async () => {
    const clean = content().trim();
    if (!clean) {
      error.set(t("memory.enterContent"));
      return;
    }
    saving.set(true);
    error.set(null);
    try {
      await apiClient.createMemory(props.spaceId, {
        content: clean,
        category: category(),
        tier: tier(),
        topic_path: topicPath().trim() || undefined,
        source_uri: sourceUri().trim() || undefined,
        author_kind: "user",
      });
      pushToast({ title: t("memory.inline.distillSuccess"), severity: "success" });
      props.onSaved?.();
      props.onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      error.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      saving.set(false);
    }
  };

  return (
    <ToneDialog
      open={props.open}
      title={t("memory.inline.distillTitle")}
      testID="memory-inline-distill-dialog"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2">
          <ToneButton
            label={t("common.cancel")}
            variant="ghost"
            testID="distill-cancel-btn"
            onPress={props.onClose}
          />
          <ToneButton
            label={t("common.save")}
            variant="primary"
            busy={saving()}
            testID="distill-save-btn"
            onPress={() => void handleSave()}
          />
        </View>
      }
    >
      <View class="flex-row items-end gap-3">
        <View class="gap-1 flex-1">
          <Text class="text-base font-medium text-ink-secondary">{t("memory.typeLabel")}</Text>
          <StyledSelect
            items={categoryOptions()}
            value={category()}
            accessibilityLabel={t("memory.typeA11y")}
            testID="distill-category-select"
            onChange={(v) => {
              if (v) category.set(v as MemoryKind);
            }}
          />
        </View>
        <View class="gap-1">
          <Text class="text-base font-medium text-ink-secondary">{t("memory.tierLabel")}</Text>
          <ToneSegmented
            items={tierOptions()}
            value={tier}
            accessibilityLabel={t("memory.tierA11y")}
            onChange={(v) => tier.set(v)}
          />
        </View>
      </View>

      <ToneInput
        label={t("memory.topicPathLabel")}
        value={topicPath()}
        placeholder={t("memory.topicPathPlaceholder")}
        testID="distill-topic-input"
        onChange={(v) => topicPath.set(v)}
      />

      <ToneInput
        label={t("memory.contentLabel")}
        value={content()}
        placeholder={t("memory.contentPlaceholder")}
        multiline={true}
        error={error()}
        autoFocus={true}
        testID="distill-content-input"
        inputClass="min-h-[84px]"
        onChange={(v) => {
          content.set(v);
          if (error()) error.set(null);
        }}
      />

      <ToneInput
        label={t("memory.sourceOptional")}
        value={sourceUri()}
        readonly={true}
        testID="distill-source-input"
      />
    </ToneDialog>
  );
}
