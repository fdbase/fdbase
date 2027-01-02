/**
 * SkillInspectorSection — Detail inspector blocks for a saved AI Skill (SKILL.md):
 * triggers & scan status metadata, on-demand live security rescan, full SKILL.md reader,
 * and ToneDialog-confirmed deletion.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  SkillFindingSeverity,
  SkillScanReport,
  SkillSummary,
} from "../../lib/types";
import {
  G2,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneDialog,
  ToneIcon,
} from "../../ui";

export interface SkillInspectorSectionProps {
  skill: SkillSummary;
  onEdit: (skill: SkillSummary) => void;
  onDeleted: (skillId: string) => void;
}

function isScanPassed(status: string): boolean {
  const normalized = (status ?? "").trim().toLowerCase();
  return normalized === "passed" || normalized === "safe";
}

function severityTone(severity: SkillFindingSeverity): ToneBadgeTone {
  if (severity === "critical") return "danger";
  if (severity === "high") return "warning";
  return "neutral";
}

export function SkillInspectorSection(props: SkillInspectorSectionProps): JSX.Element {
  const rescanReport = signal<SkillScanReport | null>(null);
  const rescanning = signal(false);
  const deleteConfirmOpen = signal(false);
  const deleting = signal(false);

  let lastSkillId = props.skill.id;
  effect(() => {
    const id = props.skill.id;
    if (id !== lastSkillId) {
      lastSkillId = id;
      queueMicrotask(() => {
        rescanReport.set(null);
        deleteConfirmOpen.set(false);
      });
    }
  });

  const handleRescan = async () => {
    rescanning.set(true);
    try {
      const report = await apiClient.scanSkill(props.skill.content_md);
      rescanReport.set(report);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      pushToast({ title: msg, severity: "danger" });
    } finally {
      rescanning.set(false);
    }
  };

  const handleConfirmDelete = async () => {
    deleting.set(true);
    try {
      const targetId = props.skill.id;
      const targetName = props.skill.name;
      await apiClient.deleteSkill(targetId);
      deleteConfirmOpen.set(false);
      pushToast({
        title: t("settings.plugins.skill.toastDeleted", { name: targetName }),
        severity: "success",
      });
      props.onDeleted(targetId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      pushToast({ title: msg, severity: "danger" });
    } finally {
      deleting.set(false);
    }
  };

  return (
    <View class="gap-5">
      {/* Section A: Triggers & Security Scan Metadata */}
      <View testID="skill-inspector-meta" class="gap-2.5">
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.skill.triggersSection")}
          </Text>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <ToneButton
              variant="secondary"
              size="sm"
              testID="skill-rescan-btn"
              label={
                rescanning()
                  ? t("settings.plugins.skill.scanning")
                  : t("settings.plugins.skill.scanBtn")
              }
              busy={rescanning()}
              onPress={() => void handleRescan()}
            >
              <ToneIcon name="refresh-cw" size={13} class="tint-foreground" />
            </ToneButton>

            <ToneButton
              variant="secondary"
              size="sm"
              testID="skill-edit-btn"
              label={t("common.edit")}
              onPress={() => props.onEdit(props.skill)}
            >
              <ToneIcon name="pencil" size={13} class="tint-foreground" />
            </ToneButton>

            <ToneButton
              variant="ghost"
              size="sm"
              testID="skill-delete-btn"
              label={t("common.delete")}
              onPress={() => deleteConfirmOpen.set(true)}
            >
              <ToneIcon name="trash-2" size={13} class="tint-destructive" />
            </ToneButton>
          </View>
        </View>

        <View
          style={G2}
          class="rounded-[14px] bg-surface border border-border p-4 gap-3"
        >
          <View class="flex-row items-center gap-2">
            <ToneIcon name="shield" size={14} class="tint-ink-secondary" />
            <ToneBadge
              label={props.skill.scan_status || "unknown"}
              tone={isScanPassed(props.skill.scan_status) ? "success" : "warning"}
            />
          </View>

          <If
            when={(props.skill.triggers ?? []).length > 0}
            else={
              <Text class="text-sm text-ink-tertiary">
                {t("settings.plugins.skill.noTriggers")}
              </Text>
            }
          >
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={props.skill.triggers ?? []} key={(tr) => tr}>
                {(trigger) => <ToneBadge label={trigger()} tone="accent" />}
              </Each>
            </View>
          </If>
        </View>

        {/* On-demand Live Rescan Report */}
        <If when={rescanReport() !== null}>
          <View
            testID="skill-inspector-scan-result"
            style={G2}
            class="rounded-[14px] bg-surface border border-border p-4 gap-2.5"
          >
            <If
              when={Boolean(rescanReport()?.safe)}
              else={
                <View class="gap-2.5">
                  <View class="flex-row items-center gap-2">
                    <ToneBadge
                      label={String(rescanReport()?.findings.length ?? 0)}
                      tone="danger"
                    />
                    <Text class="flex-1 text-base font-medium text-foreground">
                      {t("settings.plugins.skill.scanFailed", {
                        count: rescanReport()?.findings.length ?? 0,
                      })}
                    </Text>
                  </View>

                  <View class="gap-2">
                    <Each
                      of={rescanReport()?.findings ?? []}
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
                            <Text class="text-sm font-mono font-medium text-foreground">
                              {finding().rule_id}
                            </Text>
                            <Text class="text-xs text-ink-tertiary tabular-nums">
                              {t("settings.plugins.skill.lineLabel", {
                                line: finding().line,
                              })}
                            </Text>
                          </View>
                          <Text class="text-base text-foreground">
                            {finding().description}
                          </Text>
                          <If when={Boolean(finding().remediation)}>
                            <Text class="text-sm text-ink-secondary">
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
                <Text class="flex-1 text-base text-foreground">
                  {t("settings.plugins.skill.scanPassed")}
                </Text>
              </View>
            </If>
          </View>
        </If>
      </View>

      {/* Section B: SKILL.md Full Instructions Reader */}
      <View testID="skill-inspector-content" class="gap-2.5">
        <Text class="text-lg font-semibold text-foreground">
          {t("settings.plugins.skill.contentSection")}
        </Text>
        <View
          style={G2}
          class="rounded-[14px] bg-surface border border-border p-4"
        >
          <Text class="text-sm font-mono text-foreground leading-relaxed">
            {props.skill.content_md}
          </Text>
        </View>
      </View>

      {/* Delete Confirmation Dialog */}
      <If when={deleteConfirmOpen()}>
        <ToneDialog
          open={deleteConfirmOpen()}
          role="alertdialog"
          testID="skill-delete-dialog"
          title={t("settings.plugins.skill.deleteConfirmTitle")}
          description={t("settings.plugins.skill.deleteConfirmDesc", {
            name: props.skill.name,
          })}
          onClose={() => {
            if (!deleting()) deleteConfirmOpen.set(false);
          }}
          footer={
            <View class="flex-row items-center gap-2">
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={deleting()}
                onPress={() => deleteConfirmOpen.set(false)}
              />
              <ToneButton
                variant="danger"
                testID="skill-delete-confirm-btn"
                label={t("common.delete")}
                busy={deleting()}
                onPress={() => void handleConfirmDelete()}
              />
            </View>
          }
        />
      </If>
    </View>
  );
}
