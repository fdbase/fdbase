/**
 * TemplateTransferDialog — ZC-28 Zero-secret portable template export/import
 * (`fdbase-config-template.v1.json`) with Dry-Run 3-state conflict merge (`skip` | `merge` | `overwrite`)
 * and 10-second cross-instance copy workflow.
 */
import { Clipboard, effect, type JSX, signal, Text, View } from "nsh";
import { bumpAiConfigRevision } from "../../../lib/aiSettingsPrefs";
import { t } from "../../../lib/i18n";
import {
  activeServerId,
  pushToast,
  servers,
  switchServer,
} from "../../../lib/store";
import type { ProviderSummary } from "../../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../../ui";
import {
  type ModelRolesConfig,
  type ProviderSummaryExtended,
  settingsApiCompat,
} from "../settingsApiCompat";
import { st } from "../settingsI18n";
import {
  buildMergedProviderUpdate,
  buildZeroSecretTemplate,
  type ConflictMergeStrategy,
  parseConfigTemplateJson,
  planTemplateImportDryRun,
  type TemplateImportPlanItem,
} from "./providerTemplateCodec";

export interface TemplateTransferDialogProps {
  open: boolean;
  initialMode?: "export" | "import" | "cross_instance";
  providers: () => ProviderSummary[];
  modelRoles: () => ModelRolesConfig;
  onClose: () => void;
  onImported: () => Promise<void>;
}

type DialogTab = "export" | "import" | "cross_instance";

export function TemplateTransferDialog(props: TemplateTransferDialogProps): JSX.Element {
  const activeTab = signal<DialogTab>("export");
  const importRaw = signal("");
  const parseError = signal<string | null>(null);
  const dryRunPlan = signal<TemplateImportPlanItem[]>([]);
  const applying = signal(false);

  effect(() => {
    if (!props.open) return;
    activeTab.set(props.initialMode ?? "export");
    parseError.set(null);
    dryRunPlan.set([]);
    applying.set(false);
  });

  const exportedJson = () =>
    JSON.stringify(
      buildZeroSecretTemplate(
        props.providers() as ProviderSummaryExtended[],
        props.modelRoles(),
      ),
      null,
      2,
    );

  const tabItems = (): ToneSegmentedItem<DialogTab>[] => [
    { value: "export", label: st("template.exportTab"), testID: "template-tab-export" },
    { value: "import", label: st("template.importTab"), testID: "template-tab-import" },
    {
      value: "cross_instance",
      label: st("template.copyCrossInstance"),
      testID: "template-tab-cross",
    },
  ];

  const strategyItems = (): ToneSegmentedItem<ConflictMergeStrategy>[] => [
    { value: "skip", label: st("template.strategySkip") },
    { value: "merge", label: st("template.strategyMerge") },
    { value: "overwrite", label: st("template.strategyOverwrite") },
  ];

  const otherServers = () =>
    servers().filter((s) => s.id !== activeServerId());

  const handleCopyExport = async () => {
    const text = exportedJson();
    try {
      await Clipboard.writeText(text);
    } catch {
      // headless fallback
    }
    pushToast({ title: st("template.copiedToast"), severity: "success" });
  };

  const handlePreviewDryRun = () => {
    const parsed = parseConfigTemplateJson(importRaw());
    if (!parsed.ok) {
      parseError.set(parsed.error);
      dryRunPlan.set([]);
      return;
    }
    parseError.set(null);
    dryRunPlan.set(planTemplateImportDryRun(parsed.template, props.providers()));
  };

  const updateItemStrategy = (key: string, strategy: ConflictMergeStrategy) => {
    dryRunPlan.update((items) =>
      items.map((item) => (item.key === key ? { ...item, strategy } : item)),
    );
  };

  const handleApplyImport = async () => {
    const plan = dryRunPlan();
    if (plan.length === 0 || applying()) return;
    applying.set(true);
    let created = 0;
    let updated = 0;
    let skipped = 0;

    try {
      for (const item of plan) {
        if (item.status === "new") {
          await settingsApiCompat.createProviderExtended({
            name: item.incoming.name,
            kind: item.incoming.kind,
            base_url: item.incoming.base_url,
            default_model: item.incoming.default_model,
            models: item.incoming.models,
            enabled: item.incoming.enabled,
            ...(item.incoming.extra_headers_json
              ? { extra_headers_json: item.incoming.extra_headers_json }
              : {}),
            ...(item.incoming.model_configs_json
              ? { model_configs_json: item.incoming.model_configs_json }
              : {}),
          });
          created += 1;
        } else if (item.existing) {
          const patch = buildMergedProviderUpdate(
            item.existing,
            item.incoming,
            item.strategy,
          );
          if (!patch) {
            skipped += 1;
          } else {
            await settingsApiCompat.updateProviderExtended(item.existing.id, patch);
            updated += 1;
          }
        }
      }

      bumpAiConfigRevision();
      pushToast({
        title: st("template.importedToast", { created, updated, skipped }),
        severity: "success",
      });
      await props.onImported();
      props.onClose();
    } catch (err) {
      parseError.set(err instanceof Error ? err.message : String(err));
    } finally {
      applying.set(false);
    }
  };

  const handleCrossInstanceCopy = async (targetServerId: string) => {
    const text = exportedJson();
    try {
      await Clipboard.writeText(text);
    } catch {
      // headless fallback
    }
    pushToast({ title: st("template.copiedToast"), severity: "success" });
    props.onClose();
    await switchServer(targetServerId);
  };

  return (
    <If when={props.open}>
      <ToneDialog
        open={props.open}
        title={st("template.title")}
        widthClass="w-[580px]"
        testID="template-transfer-dialog"
        onClose={() => {
          if (!applying()) props.onClose();
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              disabled={applying()}
              onPress={() => props.onClose()}
            />
            <If when={activeTab() === "export"}>
              <ToneButton
                variant="primary"
                label={st("template.copyJson")}
                testID="template-copy-json-btn"
                onPress={() => void handleCopyExport()}
              />
            </If>
            <If when={activeTab() === "import" && dryRunPlan().length > 0}>
              <ToneButton
                variant="primary"
                label={st("template.applyBtn")}
                busy={applying()}
                testID="template-apply-import-btn"
                onPress={() => void handleApplyImport()}
              />
            </If>
          </>
        }
      >
        <View class="gap-3">
          <ToneSegmented
            size="sm"
            items={tabItems()}
            value={() => activeTab()}
            accessibilityLabel={st("template.title")}
            onChange={(next) => activeTab.set(next)}
          />

          <If when={activeTab() === "export"}>
            <View class="gap-2">
              <Text class="text-xs text-ink-secondary">{st("template.exportHint")}</Text>
              <View
                style={G2}
                testID="template-export-preview"
                class="rounded-[10px] bg-code-bg border border-border p-3 max-h-[260px] overflow-hidden"
              >
                <Text class="text-xs font-mono text-foreground">{exportedJson()}</Text>
              </View>
            </View>
          </If>

          <If when={activeTab() === "import"}>
            <View class="gap-2.5">
              <ToneInput
                multiline={true}
                placeholder={st("template.pastePlaceholder")}
                value={importRaw()}
                inputClass="font-mono text-xs min-h-[96px]"
                testID="template-import-input"
                onChange={(v) => {
                  importRaw.set(v);
                  if (parseError()) parseError.set(null);
                }}
              />
              <View class="flex-row justify-end">
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={st("template.previewBtn")}
                  testID="template-dry-run-btn"
                  onPress={handlePreviewDryRun}
                />
              </View>

              <If when={Boolean(parseError())}>
                <Text class="text-xs text-destructive" testID="template-import-error">
                  {parseError()}
                </Text>
              </If>

              <If when={dryRunPlan().length > 0}>
                <View
                  style={G2}
                  testID="template-dry-run-list"
                  class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
                >
                  <Each of={dryRunPlan()} key={(item) => item.key}>
                    {(item, idx) => (
                      <View
                        class={`px-3.5 py-2.5 flex-row items-center justify-between gap-2 ${idx() > 0 ? "border-t border-border" : ""}`}
                      >
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text class="text-xs font-medium text-foreground truncate">
                              {item().incoming.name}
                            </Text>
                            <ToneBadge
                              label={
                                item().status === "conflict"
                                  ? st("template.statusConflict")
                                  : st("template.statusNew")
                              }
                              tone={item().status === "conflict" ? "warning" : "success"}
                            />
                          </View>
                          <Text class="text-xs font-mono text-ink-tertiary truncate">
                            {item().incoming.base_url}
                          </Text>
                        </View>

                        <If when={item().status === "conflict"}>
                          <ToneSegmented
                            size="sm"
                            items={strategyItems()}
                            value={() => item().strategy}
                            accessibilityLabel={item().incoming.name}
                            class="w-[216px] shrink-0"
                            onChange={(next) => updateItemStrategy(item().key, next)}
                          />
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>

          <If when={activeTab() === "cross_instance"}>
            <View class="gap-2.5">
              <Text class="text-xs text-ink-secondary">
                {st("template.crossInstanceDesc")}
              </Text>
              <If
                when={otherServers().length > 0}
                else={
                  <Text class="text-xs text-ink-tertiary">
                    {st("template.noOtherInstances")}
                  </Text>
                }
              >
                <View
                  style={G2}
                  class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
                >
                  <Each of={otherServers()} key={(s) => s.id}>
                    {(srv, idx) => (
                      <View
                        class={`px-3.5 py-2.5 flex-row items-center justify-between gap-2 ${idx() > 0 ? "border-t border-border" : ""}`}
                      >
                        <View class="flex-1 min-w-0">
                          <Text class="text-xs font-medium text-foreground">
                            {srv().name}
                          </Text>
                          <Text class="text-xs font-mono text-ink-tertiary truncate">
                            {srv().origin}
                          </Text>
                        </View>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          label={st("template.copyCrossInstance")}
                          onPress={() => void handleCrossInstanceCopy(srv().id)}
                        />
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </View>
      </ToneDialog>
    </If>
  );
}
