/**
 * SkillEditorSheet — ToneSheet drawer for creating and editing AI Skills (SKILL.md)
 * with starter templates, CJK IME-safe inputs, and built-in static security scanning.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  pickPresetText,
  SKILL_TEMPLATE_PRESETS,
  type SkillTemplatePreset,
} from "../../lib/pluginPresets";
import { pushToast } from "../../lib/store";
import type {
  SkillFindingSeverity,
  SkillScanReport,
  SkillSummary,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSheet,
} from "../../ui";

export interface SkillEditorSheetProps {
  open: boolean;
  spaceId: string;
  editing?: SkillSummary | null;
  onClose: () => void;
  onSaved: (skill: SkillSummary) => void;
}

function toKebabSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function parseTriggers(raw: string): string[] {
  const parts = raw.split(/[,，]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function severityTone(severity: SkillFindingSeverity): ToneBadgeTone {
  if (severity === "critical") return "danger";
  if (severity === "high") return "warning";
  return "neutral";
}

export function SkillEditorSheet(props: SkillEditorSheetProps): JSX.Element {
  const name = signal("");
  const slug = signal("");
  const slugTouched = signal(false);
  const description = signal("");
  const triggersText = signal("");
  const contentMd = signal("");
  const scanReport = signal<SkillScanReport | null>(null);
  const scanning = signal(false);
  const saving = signal(false);
  const errorMsg = signal<string | null>(null);

  const isEditMode = () => Boolean(props.editing);

  let lastHydratedKey = "";

  effect(() => {
    const open = props.open;
    const editing = props.editing ?? null;
    if (!open) {
      lastHydratedKey = "";
      return;
    }
    const key = editing ? `edit:${editing.id}:${editing.updated_at}` : "create";
    if (key === lastHydratedKey) return;
    lastHydratedKey = key;

    queueMicrotask(() => {
      if (editing) {
        name.set(editing.name ?? "");
        slug.set(editing.slug ?? "");
        slugTouched.set(true);
        description.set(editing.description ?? "");
        triggersText.set((editing.triggers ?? []).join(", "));
        contentMd.set(editing.content_md ?? "");
      } else {
        name.set("");
        slug.set("");
        slugTouched.set(false);
        description.set("");
        triggersText.set("");
        contentMd.set("");
      }
      scanReport.set(null);
      scanning.set(false);
      saving.set(false);
      errorMsg.set(null);
    });
  });

  const runScan = async (overrideContent?: string) => {
    const md = (overrideContent ?? contentMd()).trim();
    if (!md) {
      scanReport.set(null);
      return;
    }
    scanning.set(true);
    errorMsg.set(null);
    try {
      const report = await apiClient.scanSkill(md);
      scanReport.set(report);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      errorMsg.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      scanning.set(false);
    }
  };

  const applyPreset = (preset: SkillTemplatePreset) => {
    const loc = resolvedLocale();
    const md = pickPresetText(preset.contentMd, loc);
    name.set(pickPresetText(preset.name, loc));
    slug.set(preset.slug);
    slugTouched.set(true);
    description.set(pickPresetText(preset.description, loc));
    triggersText.set(preset.triggers.join(", "));
    contentMd.set(md);
    errorMsg.set(null);
    void runScan(md);
  };

  const handleSave = async () => {
    const trimmedName = name().trim();
    const trimmedSlug = slug().trim();
    const trimmedContent = contentMd().trim();
    if (!trimmedName || !trimmedSlug || !trimmedContent) {
      errorMsg.set(t("settings.plugins.skill.requiredFields"));
      return;
    }

    const triggers = parseTriggers(triggersText());
    const trimmedDesc = description().trim();
    saving.set(true);
    errorMsg.set(null);
    try {
      const editing = props.editing ?? null;
      if (editing) {
        const saved = await apiClient.updateSkill(editing.id, {
          name: trimmedName,
          description: trimmedDesc,
          content_md: trimmedContent,
          triggers,
        });
        pushToast({
          title: t("settings.plugins.skill.toastUpdated", { name: saved.name }),
          severity: "success",
        });
        props.onSaved(saved);
      } else {
        const saved = await apiClient.createSkill({
          space_id: props.spaceId,
          slug: trimmedSlug,
          name: trimmedName,
          description: trimmedDesc,
          content_md: trimmedContent,
          triggers,
          enabled: true,
        });
        pushToast({
          title: t("settings.plugins.skill.toastCreated", { name: saved.name }),
          severity: "success",
        });
        props.onSaved(saved);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      errorMsg.set(msg);
      pushToast({
        title: t("common.saveFailed"),
        description: msg,
        severity: "danger",
      });
    } finally {
      saving.set(false);
    }
  };

  return (
    <ToneSheet
      open={props.open}
      title={
        isEditMode()
          ? t("settings.plugins.skill.editTitle")
          : t("settings.plugins.skill.createTitle")
      }
      subtitle={t("settings.plugins.skill.subtitle")}
      widthClass="w-[560px]"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <ToneButton
            variant="ghost"
            label={t("common.cancel")}
            disabled={saving()}
            onPress={props.onClose}
          />
          <ToneButton
            variant="secondary"
            label={
              scanning()
                ? t("settings.plugins.skill.scanning")
                : t("settings.plugins.skill.scanBtn")
            }
            busy={scanning()}
            disabled={saving() || contentMd().trim().length === 0}
            onPress={() => void runScan()}
          >
            <ToneIcon name="shield" size={14} class="tint-foreground" />
          </ToneButton>
          <ToneButton
            variant="primary"
            testID="skill-submit-btn"
            label={t("settings.plugins.skill.saveBtn")}
            busy={saving()}
            disabled={scanning()}
            onPress={() => void handleSave()}
          />
        </View>
      }
    >
      {/* Curated Starter Skill Templates (Create mode only) */}
      <If when={!isEditMode()}>
        <View class="gap-2">
          <Text class="text-xs font-medium text-ink-secondary">
            {t("settings.plugins.skill.presetsLabel")}
          </Text>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={SKILL_TEMPLATE_PRESETS} key={(p) => p.id}>
              {(p) => (
                <Button
                  testID={`skill-preset-${p().id}`}
                  accessibilityLabel={pickPresetText(p().name, resolvedLocale())}
                  style={MOTION.press}
                  onPress={() => applyPreset(p())}
                  class="h-7 px-3 rounded-full bg-tint-field hover:bg-tint-strong border border-border flex-row items-center gap-1.5 active:scale-[0.98]"
                >
                  <ToneIcon name="sparkles" size={12} class="tint-ink-secondary" />
                  <Text class="text-xs font-medium text-foreground">
                    {pickPresetText(p().name, resolvedLocale())}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Inline validation / API error banner */}
      <If when={Boolean(errorMsg())}>
        <View
          style={G2}
          class="rounded-[10px] bg-destructive/10 border border-destructive/30 px-3 py-2 flex-row items-center gap-2"
        >
          <ToneIcon name="alert-circle" size={14} class="tint-destructive" />
          <Text class="flex-1 text-xs text-destructive">{errorMsg()}</Text>
        </View>
      </If>

      {/* Skill Form Fields */}
      <View class="gap-3">
        <ToneInput
          label={t("settings.plugins.skill.fieldName")}
          value={name()}
          testID="skill-input-name"
          onChange={(val) => {
            name.set(val);
            if (!isEditMode() && !slugTouched()) {
              slug.set(toKebabSlug(val));
            }
            if (errorMsg()) errorMsg.set(null);
          }}
        />

        <ToneInput
          label={t("settings.plugins.skill.fieldSlug")}
          value={slug()}
          readonly={isEditMode()}
          testID="skill-input-slug"
          inputClass={`font-mono ${isEditMode() ? "text-ink-tertiary" : ""}`}
          onChange={(val) => {
            if (isEditMode()) return;
            slugTouched.set(true);
            slug.set(val);
            if (errorMsg()) errorMsg.set(null);
          }}
        />

        <ToneInput
          label={t("settings.plugins.skill.fieldDescription")}
          value={description()}
          testID="skill-input-desc"
          onChange={(val) => description.set(val)}
        />

        <ToneInput
          label={t("settings.plugins.skill.fieldTriggers")}
          value={triggersText()}
          placeholder="review, pr, 代码审查"
          testID="skill-input-triggers"
          onChange={(val) => triggersText.set(val)}
        />

        <ToneInput
          label={t("settings.plugins.skill.fieldContent")}
          value={contentMd()}
          multiline={true}
          submitBehavior="newline"
          testID="skill-input-content"
          inputClass="min-h-[180px] font-mono text-sm"
          onChange={(val) => {
            contentMd.set(val);
            if (errorMsg()) errorMsg.set(null);
          }}
        />
      </View>

      {/* Built-in Static Security Scan Section */}
      <View class="gap-2.5 pt-1">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="shield" size={14} class="tint-ink-secondary" />
            <Text class="text-xs font-medium text-ink-secondary">
              {t("settings.plugins.skill.scanBtn")}
            </Text>
          </View>
          <ToneButton
            variant="secondary"
            size="sm"
            testID="skill-scan-btn"
            label={
              scanning()
                ? t("settings.plugins.skill.scanning")
                : t("settings.plugins.skill.scanBtn")
            }
            busy={scanning()}
            disabled={contentMd().trim().length === 0}
            onPress={() => void runScan()}
          >
            <ToneIcon name="shield" size={13} class="tint-foreground" />
          </ToneButton>
        </View>

        <If when={scanReport() !== null}>
          <View
            testID="skill-scan-report"
            style={G2}
            class="rounded-[12px] bg-surface border border-border p-3.5 gap-2.5"
          >
            <If
              when={Boolean(scanReport()?.safe)}
              else={
                <View class="gap-2.5">
                  <View class="flex-row items-center gap-2">
                    <ToneBadge
                      label={String(scanReport()?.findings.length ?? 0)}
                      tone="danger"
                    />
                    <Text class="flex-1 text-xs font-medium text-foreground">
                      {t("settings.plugins.skill.scanFailed", {
                        count: scanReport()?.findings.length ?? 0,
                      })}
                    </Text>
                  </View>

                  <View class="gap-2">
                    <Each
                      of={scanReport()?.findings ?? []}
                      key={(f, idx) => `${f.rule_id}-${f.line}-${idx}`}
                    >
                      {(finding) => (
                        <View
                          style={G2}
                          class="rounded-[10px] bg-tint-group border border-border p-2.5 gap-1"
                        >
                          <View class="flex-row items-center gap-2 flex-wrap">
                            <ToneBadge
                              label={finding().severity.toUpperCase()}
                              tone={severityTone(finding().severity)}
                            />
                            <Text class="text-xs font-mono font-medium text-foreground">
                              {finding().rule_id}
                            </Text>
                            <Text class="text-xs text-ink-tertiary tabular-nums">
                              {t("settings.plugins.skill.lineLabel", {
                                line: finding().line,
                              })}
                            </Text>
                          </View>
                          <Text class="text-xs text-foreground">
                            {finding().description}
                          </Text>
                          <If when={Boolean(finding().remediation)}>
                            <Text class="text-xs text-ink-secondary">
                              {finding().remediation}
                            </Text>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              }
            >
              <View class="flex-row items-center gap-2">
                <ToneBadge
                  label={t("settings.plugins.skill.scanBtn")}
                  tone="success"
                />
                <Text class="flex-1 text-xs text-foreground">
                  {t("settings.plugins.skill.scanPassed")}
                </Text>
              </View>
            </If>
          </View>
        </If>
      </View>
    </ToneSheet>
  );
}
