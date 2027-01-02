/**
 * WorkflowDagTimeline — Structured topological DAG step timeline for a workflow definition.
 * Renders Kahn-layered stages showing `depends_on`, `when` branch guard, step kind badge,
 * HITL approval badge, timeout/retry metadata, and formatted JSON config preview.
 */
import { computed, type JSX, Text, View } from "nsh";
import type { WorkflowStepSpec } from "../../api/workflows";
import { t } from "../../lib/i18n";
import { G2, ToneBadge, ToneEmpty, ToneIcon } from "../../ui";
import {
  computeTopologicalLayers,
  formatJsonPretty,
  formatWhenCondition,
  stepKindIcon,
  stepKindLabel,
} from "./workflowsModel";

export interface WorkflowDagTimelineProps {
  steps: () => WorkflowStepSpec[];
}

export function WorkflowDagTimeline(props: WorkflowDagTimelineProps): JSX.Element {
  const layers = computed(() => computeTopologicalLayers(props.steps()));

  return (
    <View testID="workflow-dag-timeline" class="gap-4">
      <If
        when={layers().length > 0}
        else={
          <ToneEmpty
            title={t("workflows.noStepsTitle")}
            description={t("workflows.noStepsDesc")}
          />
        }
      >
        <Each of={layers()} key={(layer) => `layer-${layer.depth}`}>
          {(layer) => (
            <View testID={`workflow-dag-layer-${layer().depth}`} class="gap-2.5">
              {/* Layer Stage Header */}
              <View class="flex-row items-center gap-2">
                <View class="min-h-7 py-0.5 px-2.5 rounded-full bg-tint-field items-center justify-center">
                  <Text class="text-sm font-medium text-ink-secondary tabular-nums">
                    {t("workflows.dagLayerLabel", { index: layer().depth + 1 })}
                  </Text>
                </View>
                <View class="flex-1 h-[1px] bg-border" />
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {t("workflows.dagLayerParallelCount", { count: layer().steps.length })}
                </Text>
              </View>

              {/* Step Cards in Layer */}
              <View class="gap-2.5">
                <Each of={layer().steps} key={(step) => step.step_key}>
                  {(step) => {
                    const whenExpr = () => formatWhenCondition(step().when);
                    const hasDeps = () => (step().depends_on?.length ?? 0) > 0;
                    const configPreview = () => formatJsonPretty(step().config_json, 800);

                    return (
                      <View
                        testID={`workflow-dag-step-${step().step_key}`}
                        style={G2}
                        class="rounded-[14px] bg-surface p-3.5 gap-2.5"
                      >
                        {/* Top Line: Step Icon + Name + Key + Kind & HITL Badges */}
                        <View class="flex-row items-center justify-between gap-2 flex-wrap">
                          <View class="flex-row items-center gap-2 min-w-0 flex-1">
                            <View class="h-7 w-7 rounded-[8px] bg-tint-field items-center justify-center shrink-0">
                              <ToneIcon
                                name={stepKindIcon(step().kind)}
                                size={14}
                                class="tint-foreground"
                              />
                            </View>
                            <View class="min-w-0 flex-1 gap-0.5">
                              <Text class="text-base font-medium text-foreground truncate">
                                {step().name}
                              </Text>
                              <Text class="text-xs font-mono text-ink-tertiary truncate">
                                {step().step_key}
                              </Text>
                            </View>
                          </View>

                          <View class="flex-row items-center gap-1.5 flex-wrap shrink-0">
                            <ToneBadge label={stepKindLabel(step().kind)} tone="neutral" />
                            <If when={step().requires_approval}>
                              <ToneBadge
                                label={t("workflows.hitlApprovalBadge")}
                                tone="warning"
                              />
                            </If>
                            <If when={step().continue_on_error}>
                              <ToneBadge
                                label={t("workflows.continueOnErrorBadge")}
                                tone="neutral"
                              />
                            </If>
                          </View>
                        </View>

                        {/* Dependencies & Execution Policies */}
                        <If
                          when={
                            hasDeps() ||
                            Boolean(step().timeout_secs) ||
                            Boolean(step().max_retries)
                          }
                        >
                          <View class="flex-row items-center gap-2 flex-wrap">
                            <If when={hasDeps()}>
                              <View class="flex-row items-center gap-1 flex-wrap">
                                <Text class="text-sm text-ink-tertiary">
                                  {t("workflows.dependsOnLabel")}
                                </Text>
                                <Each of={step().depends_on} key={(dep) => dep}>
                                  {(dep) => (
                                    <View class="rounded-[6px] bg-tint-field px-1.5 py-0.5">
                                      <Text class="text-xs font-mono text-ink-secondary">
                                        {dep()}
                                      </Text>
                                    </View>
                                  )}
                                </Each>
                              </View>
                            </If>
                            <If when={Boolean(step().timeout_secs)}>
                              <Text class="text-sm font-mono text-ink-tertiary tabular-nums">
                                {`${t("workflows.timeoutLabel")} ${String(step().timeout_secs)}s`}
                              </Text>
                            </If>
                            <If when={Boolean(step().max_retries)}>
                              <Text class="text-sm font-mono text-ink-tertiary tabular-nums">
                                {`${t("workflows.retriesLabel")} ${String(step().max_retries)}`}
                              </Text>
                            </If>
                          </View>
                        </If>

                        {/* Branch Condition (`when`) Well */}
                        <If when={whenExpr().length > 0}>
                          <View
                            testID={`workflow-dag-when-${step().step_key}`}
                            class="rounded-[10px] bg-tint-field px-2.5 py-1.5 flex-row items-center gap-2"
                          >
                            <ToneIcon
                              name="git-branch"
                              size={12}
                              class="tint-ink-secondary shrink-0"
                            />
                            <Text class="text-sm font-mono text-ink-secondary flex-1">
                              {`when: ${whenExpr()}`}
                            </Text>
                          </View>
                        </If>

                        {/* Formatted Config Preview Well */}
                        <View class="rounded-[10px] bg-code-bg px-3 py-2 gap-1">
                          <Text class="text-sm font-medium text-ink-tertiary">
                            {t("workflows.configPreviewLabel")}
                          </Text>
                          <Text class="text-sm font-mono text-ink-secondary">
                            {configPreview()}
                          </Text>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          )}
        </Each>
      </If>
    </View>
  );
}
