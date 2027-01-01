/**
 * SkillsSettingsPane — PG17 Space SKILL.md management (`/api/v1/skills*`)
 * with CRUD, enable/disable toggle, and static security scan report grouped by severity
 * (`critical`/`high`/`medium`/`low`) (ZC-13, ZC-30).
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeServer, activeServerId, activeSpaceId, pushToast } from "../../lib/store";
import type {
  SkillScanReport,
  SkillSecurityFinding,
  SkillSummary,
} from "../../lib/types";
import {
  G2,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";

export interface GroupedSkillFindings {
  critical: SkillSecurityFinding[];
  high: SkillSecurityFinding[];
  medium: SkillSecurityFinding[];
  low: SkillSecurityFinding[];
}

/** Splits comma / Chinese-comma separated trigger keywords into deduplicated tokens. */
export function parseSkillTriggers(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** Groups security scan findings by severity bucket (`critical` / `high` / `medium` / `low`). */
export function groupSkillFindingsBySeverity(
  report: SkillScanReport | null,
): GroupedSkillFindings {
  const buckets: GroupedSkillFindings = {
    critical: [],
    high: [],
    medium: [],
    low: [],
  };
  if (!report || !Array.isArray(report.findings)) return buckets;
  for (const finding of report.findings) {
    const sev = String(finding.severity).toLowerCase();
    if (sev === "critical") buckets.critical.push(finding);
    else if (sev === "high") buckets.high.push(finding);
    else if (sev === "medium") buckets.medium.push(finding);
    else buckets.low.push(finding);
  }
  return buckets;
}

export function summarizeScanStatus(report: SkillScanReport): "safe" | "blocked" {
  return report.safe && report.findings.length === 0 ? "safe" : "blocked";
}

function severityBadge(severity: string): { label: string; tone: ToneBadgeTone } {
  const norm = severity.toLowerCase();
  if (norm === "critical") {
    return { label: t("settings.skills.findingSeverity.critical"), tone: "danger" };
  }
  if (norm === "high") {
    return { label: t("settings.skills.findingSeverity.high"), tone: "danger" };
  }
  if (norm === "medium") {
    return { label: t("settings.skills.findingSeverity.medium"), tone: "warning" };
  }
  return { label: "low", tone: "neutral" };
}

export function SkillsSettingsPane(props?: { readOnly?: boolean }): JSX.Element {
  const skills = signal<SkillSummary[]>([]);
  const loading = signal(false);
  const deleteTarget = signal<SkillSummary | null>(null);

  // Create / Edit Skill form state
  const editorOpen = signal(false);
  const editingSkill = signal<SkillSummary | null>(null);
  const skillSlug = signal("");
  const skillName = signal("");
  const skillDesc = signal("");
  const skillTriggers = signal("");
  const skillContent = signal("");
  const skillEnabled = signal(true);
  const formError = signal<string | null>(null);
  const saving = signal(false);

  // Security Scan state
  const scanning = signal(false);
  const scanReport = signal<SkillScanReport | null>(null);

  const isReadOnly = computed(() => Boolean(props?.readOnly));

  const resetEditor = () => {
    editorOpen.set(false);
    editingSkill.set(null);
    skillSlug.set("");
    skillName.set("");
    skillDesc.set("");
    skillTriggers.set("");
    skillContent.set("");
    skillEnabled.set(true);
    formError.set(null);
    scanReport.set(null);
  };

  const loadSkills = async () => {
    loading.set(true);
    try {
      const list = await apiClient
        .listSkills(activeSpaceId())
        .catch(() => [] as SkillSummary[]);
      skills.set(Array.isArray(list) ? list : []);
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    void activeServerId();
    void activeSpaceId();
    resetEditor();
    void loadSkills();
  });

  const openCreateEditor = () => {
    if (isReadOnly()) return;
    resetEditor();
    animateAgentLayout(160);
    editorOpen.set(true);
  };

  const openEditEditor = (skill: SkillSummary) => {
    editingSkill.set(skill);
    skillSlug.set(skill.slug);
    skillName.set(skill.name);
    skillDesc.set(skill.description ?? "");
    skillTriggers.set((skill.triggers ?? []).join(", "));
    skillContent.set(skill.content_md ?? "");
    skillEnabled.set(Boolean(skill.enabled));
    formError.set(null);
    scanReport.set(null);
    animateAgentLayout(160);
    editorOpen.set(true);
  };

  const handleScan = async () => {
    const content = skillContent().trim();
    if (!content) {
      formError.set(t("settings.skills.contentLabel"));
      return;
    }
    formError.set(null);
    scanning.set(true);
    try {
      const report = await apiClient.scanSkill(content);
      scanReport.set(report);
      if (summarizeScanStatus(report) === "safe") {
        pushToast({ title: t("settings.skills.scanPassed"), severity: "success" });
      } else {
        pushToast({
          title: t("settings.skills.scanBlocked", { count: report.findings.length }),
          severity: "warning",
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      formError.set(msg);
      pushToast({ title: t("common.saveFailed"), description: msg, severity: "danger" });
    } finally {
      scanning.set(false);
    }
  };

  const handleSaveSkill = async () => {
    if (isReadOnly()) return;
    const slug = skillSlug().trim();
    const name = skillName().trim();
    const content = skillContent().trim();
    if (!slug) {
      formError.set(t("settings.skills.slugLabel"));
      return;
    }
    if (!name) {
      formError.set(t("settings.skills.nameLabel"));
      return;
    }
    if (!content) {
      formError.set(t("settings.skills.contentLabel"));
      return;
    }

    formError.set(null);
    saving.set(true);
    try {
      const triggers = parseSkillTriggers(skillTriggers());
      const editing = editingSkill();
      if (editing) {
        const updated = await apiClient.updateSkill(editing.id, {
          name,
          description: skillDesc().trim() || null,
          content_md: content,
          triggers,
          enabled: skillEnabled(),
        });
        skills.update((list) => list.map((s) => (s.id === updated.id ? updated : s)));
      } else {
        const created = await apiClient.createSkill({
          space_id: activeSpaceId(),
          slug,
          name,
          description: skillDesc().trim() || null,
          content_md: content,
          triggers,
          enabled: skillEnabled(),
        });
        skills.update((list) => [...list, created]);
      }
      animateAgentLayout(160);
      resetEditor();
      pushToast({ title: t("settings.skills.savedToast", { name }), severity: "success" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      formError.set(msg);
      pushToast({ title: t("common.saveFailed"), description: msg, severity: "danger" });
    } finally {
      saving.set(false);
    }
  };

  const handleToggleEnabled = async (skill: SkillSummary, enabled: boolean) => {
    if (isReadOnly()) return;
    try {
      const updated = await apiClient.updateSkill(skill.id, { enabled });
      skills.update((list) => list.map((s) => (s.id === updated.id ? updated : s)));
    } catch (e) {
      pushToast({
        title: t("common.updateFailed"),
        description: e instanceof Error ? e.message : String(e),
        severity: "danger",
      });
    }
  };

  const handleDeleteConfirmed = async () => {
    const target = deleteTarget();
    deleteTarget.set(null);
    if (!target || isReadOnly()) return;
    try {
      await apiClient.deleteSkill(target.id);
      animateAgentLayout(160);
      skills.update((list) => list.filter((s) => s.id !== target.id));
      pushToast({
        title: t("settings.skills.deletedToast", { name: target.name }),
        severity: "success",
      });
    } catch (e) {
      pushToast({
        title: t("common.updateFailed"),
        description: e instanceof Error ? e.message : String(e),
        severity: "danger",
      });
    }
  };

  const orderedFindings = computed<SkillSecurityFinding[]>(() => {
    const grouped = groupSkillFindingsBySeverity(scanReport());
    return [...grouped.critical, ...grouped.high, ...grouped.medium, ...grouped.low];
  });

  return (
    <View testID="skills-settings-pane" class="gap-5">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2">
          <Text class="text-2xl font-semibold text-foreground">{t("settings.skills.title")}</Text>
          <If when={Boolean(activeServer()?.name)}>
            <ToneBadge
              label={t("settings.scope.currentServerBadge", { name: activeServer()!.name })}
              tone="neutral"
            />
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("common.refresh")}
            busy={loading()}
            onPress={() => void loadSkills()}
          />
          <If when={!isReadOnly()}>
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.skills.addSkill")}
              testID="skills-add-btn"
              onPress={openCreateEditor}
            />
          </If>
        </View>
      </View>

      {/* Non-OrgAdmin Read-Only Banner */}
      <If when={isReadOnly()}>
        <View
          testID="skills-readonly-banner"
          style={G2}
          class="rounded-lg bg-tint-field px-4 py-2.5 flex-row items-center gap-2"
        >
          <ToneIcon name="lock" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-ink-secondary">{t("settings.scope.instanceReadOnly")}</Text>
        </View>
      </If>

      {/* Skill Create / Edit / Scan Form */}
      <If when={editorOpen()}>
        <View testID="skills-editor-form" style={G2} class="rounded-xl bg-surface p-4 gap-3">
          <Text class="text-sm font-semibold text-foreground">
            {editingSkill() ? t("settings.skills.editSkill") : t("settings.skills.addSkill")}
          </Text>

          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.skills.slugLabel")}
              value={skillSlug()}
              readonly={Boolean(editingSkill()) || isReadOnly()}
              placeholder="code-review"
              testID="skills-slug-input"
              class="flex-1"
              onChange={(v) => skillSlug.set(v)}
            />
            <ToneInput
              label={t("settings.skills.nameLabel")}
              value={skillName()}
              readonly={isReadOnly()}
              placeholder="Code Review"
              testID="skills-name-input"
              class="flex-1"
              onChange={(v) => skillName.set(v)}
            />
          </View>

          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.skills.descLabel")}
              value={skillDesc()}
              readonly={isReadOnly()}
              testID="skills-desc-input"
              class="flex-1"
              onChange={(v) => skillDesc.set(v)}
            />
            <ToneInput
              label={t("settings.skills.triggersLabel")}
              value={skillTriggers()}
              readonly={isReadOnly()}
              placeholder={t("settings.skills.triggersPlaceholder")}
              testID="skills-triggers-input"
              class="flex-1"
              onChange={(v) => skillTriggers.set(v)}
            />
          </View>

          <ToneInput
            label={t("settings.skills.contentLabel")}
            value={skillContent()}
            readonly={isReadOnly()}
            multiline={true}
            placeholder={t("settings.skills.contentPlaceholder")}
            testID="skills-content-input"
            inputClass="min-h-[120px] font-mono text-sm"
            onChange={(v) => {
              skillContent.set(v);
              if (scanReport()) scanReport.set(null);
            }}
          />

          {/* Security Scan Report */}
          <If when={scanReport() !== null}>
            <View
              testID="skills-scan-report"
              style={G2}
              class={`rounded-lg p-3 gap-2 ${
                summarizeScanStatus(scanReport()!) === "safe"
                  ? "bg-added/10"
                  : "bg-destructive/10"
              }`}
            >
              <View class="flex-row items-center gap-2">
                <ToneIcon
                  name={summarizeScanStatus(scanReport()!) === "safe" ? "check" : "alert-circle"}
                  size={14}
                  class={
                    summarizeScanStatus(scanReport()!) === "safe"
                      ? "tint-added"
                      : "tint-destructive"
                  }
                />
                <Text
                  class={`text-xs font-medium ${
                    summarizeScanStatus(scanReport()!) === "safe"
                      ? "text-added"
                      : "text-destructive"
                  }`}
                >
                  {summarizeScanStatus(scanReport()!) === "safe"
                    ? t("settings.skills.scanPassed")
                    : t("settings.skills.scanBlocked", {
                        count: scanReport()!.findings.length,
                      })}
                </Text>
              </View>

              <If when={orderedFindings().length > 0}>
                <View class="gap-2 pt-1">
                  <Each of={orderedFindings()} key={(f) => `${f.rule_id}:${f.line}`}>
                    {(finding) => {
                      const badge = () => severityBadge(finding().severity);
                      return (
                        <View class="rounded-md bg-panel p-2.5 gap-1">
                          <View class="flex-row items-center justify-between gap-2">
                            <View class="flex-row items-center gap-1.5 flex-wrap">
                              <ToneBadge label={badge().label} tone={badge().tone} />
                              <Text class="text-xs font-mono font-medium text-foreground">
                                {finding().rule_id}
                              </Text>
                              <Text class="text-xs text-ink-tertiary">{finding().category}</Text>
                            </View>
                            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                              {`L${finding().line}`}
                            </Text>
                          </View>
                          <Text class="text-xs text-foreground">{finding().description}</Text>
                          <If when={Boolean(finding().snippet)}>
                            <Text class="text-xs font-mono text-ink-secondary bg-code-bg rounded-xs px-2 py-1 truncate">
                              {finding().snippet}
                            </Text>
                          </If>
                          <If when={Boolean(finding().remediation)}>
                            <Text class="text-xs text-ink-tertiary">{finding().remediation}</Text>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </View>
          </If>

          <If when={Boolean(formError())}>
            <Text class="text-xs text-destructive">{formError()}</Text>
          </If>

          <View class="flex-row items-center justify-between gap-2 pt-1">
            <ToneButton
              variant="secondary"
              size="sm"
              label={scanning() ? t("settings.skills.scanning") : t("settings.skills.scanSecurity")}
              busy={scanning()}
              testID="skills-scan-btn"
              onPress={() => void handleScan()}
            />
            <View class="flex-row items-center gap-2">
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("common.cancel")}
                onPress={resetEditor}
              />
              <If when={!isReadOnly()}>
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={t("common.save")}
                  busy={saving()}
                  testID="skills-save-btn"
                  onPress={() => void handleSaveSkill()}
                />
              </If>
            </View>
          </View>
        </View>
      </If>

      {/* Skills List */}
      <If when={skills().length > 0} else={<ToneEmpty title={t("settings.skills.empty")} />}>
        <View style={G2} class="rounded-xl bg-surface overflow-hidden">
          <Each of={skills()} key={(s) => s.id}>
            {(skill, idx) => (
              <View
                testID={`skill-row-${skill().slug}`}
                class={`px-4 py-3 flex-row items-start justify-between gap-3 ${idx() < skills().length - 1 ? "border-b border-border" : ""}`}
              >
                <View class="flex-1 min-w-0 gap-1">
                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    <Text class="text-sm font-medium text-foreground">{skill().name}</Text>
                    <Text class="text-xs font-mono text-ink-tertiary">{skill().slug}</Text>
                    <ToneBadge
                      label={skill().scan_status || "ok"}
                      tone={skill().scan_status === "blocked" ? "danger" : "success"}
                    />
                  </View>
                  <If when={Boolean(skill().description)}>
                    <Text class="text-xs text-ink-secondary">{skill().description}</Text>
                  </If>
                  <If when={(skill().triggers ?? []).length > 0}>
                    <View class="flex-row items-center gap-1 flex-wrap pt-0.5">
                      <Each of={skill().triggers ?? []} key={(tr) => tr}>
                        {(tr) => <ToneBadge label={`/${tr()}`} tone="neutral" />}
                      </Each>
                    </View>
                  </If>
                </View>

                <View class="flex-row items-center gap-1.5 shrink-0">
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={isReadOnly() ? t("common.open") : t("common.edit")}
                    testID={`skill-edit-${skill().slug}`}
                    onPress={() => openEditEditor(skill())}
                  />
                  <If when={!isReadOnly()}>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("common.delete")}
                      testID={`skill-delete-${skill().slug}`}
                      onPress={() => deleteTarget.set(skill())}
                    />
                    <ToneSwitch
                      checked={skill().enabled}
                      size="sm"
                      accessibilityLabel={skill().name}
                      testID={`skill-switch-${skill().slug}`}
                      onChange={(checked) => void handleToggleEnabled(skill(), checked)}
                    />
                  </If>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Delete Skill Confirmation */}
      <ToneDialog
        open={Boolean(deleteTarget())}
        role="alertdialog"
        title={t("settings.skills.deleteTitle")}
        description={t("settings.skills.deleteDesc", { name: deleteTarget()?.name ?? "" })}
        onClose={() => deleteTarget.set(null)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => deleteTarget.set(null)}
            />
            <ToneButton
              variant="danger"
              label={t("settings.skills.confirmDelete")}
              onPress={() => void handleDeleteConfirmed()}
            />
          </>
        }
      />
    </View>
  );
}
