import { ArrowRight, LayoutGrid } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { WorkflowsFlowIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { apiWorkflowsStudio, type WorkflowTemplate } from "@/lib/api-workflows-studio";

import { STEP_TYPE_META, type WorkflowDraft, type WorkflowStepV2 } from "./workflow-types";

export interface WorkflowTemplateGalleryProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplyTemplate: (draft: WorkflowDraft) => void;
}

const CATEGORIES = [
  { id: "all", zh: "全部模板", en: "All Templates" },
  { id: "meetings", zh: "会议协同", en: "Meetings" },
  { id: "tables", zh: "业务表联动", en: "Tables" },
  { id: "knowledge", zh: "知识入库", en: "Knowledge" },
  { id: "ops", zh: "巡检与告警", en: "Ops & Alerts" },
  { id: "webhook", zh: "外部 Webhook", en: "Webhooks" },
] as const;

export function WorkflowTemplateGallery({
  open,
  onOpenChange,
  onApplyTemplate,
}: WorkflowTemplateGalleryProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

  const [templates, setTemplates] = useState<WorkflowTemplate[]>([]);
  const [fetched, setFetched] = useState(false);
  const [error, setError] = useState("");
  const [category, setCategory] = useState<string>("all");
  const loading = open && !fetched && templates.length === 0;

  useEffect(() => {
    if (!open || fetched) return;
    let active = true;
    apiWorkflowsStudio
      .listWorkflowTemplates()
      .then((res) => {
        if (!active) return;
        setTemplates(res.items || []);
        setError("");
      })
      .catch((err) => {
        if (!active) return;
        setError(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setFetched(true);
      });
    return () => {
      active = false;
    };
  }, [open, fetched, t]);

  const filtered = useMemo(() => {
    if (category === "all") return templates;
    return templates.filter((t) => t.category === category);
  }, [templates, category]);

  const handleSelect = (tpl: WorkflowTemplate) => {
    const draft: WorkflowDraft = {
      name: isZh ? tpl.name_zh : tpl.name_en,
      description: isZh ? tpl.description_zh : tpl.description_en,
      trigger_type: tpl.trigger_type,
      trigger_config: { ...tpl.trigger_config },
      schedule: tpl.schedule
        ? { ...tpl.schedule }
        : {
            cron_expr: "0 9 * * 1-5",
            timezone: "Asia/Shanghai",
            workdays_only: true,
            holiday_country: "CN",
            misfire_policy: "skip",
            enabled: true,
          },
      run_as_service_principal: true,
      dedupe_window_seconds: 0,
      enabled: true,
      steps: ((tpl.steps || []) as WorkflowStepV2[]).map((st, idx) => ({
        ...st,
        id: st.id || `${st.type}_${idx + 1}`,
        config: st.config ? { ...st.config } : {},
      })),
      schema_version: tpl.schema_version === 2 && tpl.graph ? 2 : 1,
      graph: tpl.graph ?? null,
      sample_trigger_event: tpl.sample_trigger_event || {},
    };
    onApplyTemplate(draft);
    onOpenChange(false);
  };

  return (
    <ToneDialog
      open={open}
      onClose={() => onOpenChange(false)}
      maxWidth="xl"
      locale={toneLocale}
      title={isZh ? "精选自动流程模板库" : "Curated Workflow Templates"}
      description={
        isZh
          ? "一键套用高频业务自动化蓝图，自带模拟触发数据，可直接进入画布编辑并一键 Dry-Run 试跑。"
          : "Start from battle-tested automation blueprints with pre-filled sample trigger payloads ready for instant Dry-Run."
      }
    >
      <div className="min-w-0 max-w-full space-y-4">
        <div className="w-full max-w-full overflow-x-auto pb-0.5">
          <ToneSegmentedControl
            size="sm"
            locale={toneLocale}
            aria-label={isZh ? "模板分类" : "Template category"}
            value={category}
            onChange={setCategory}
            className="w-max"
            options={CATEGORIES.map((c) => ({
              value: c.id,
              label: isZh ? c.zh : c.en,
            }))}
          />
        </div>

        {loading ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {[0, 1, 2, 3].map((i) => (
              <ToneSkeleton key={i} className="h-44 rounded-[var(--tone-radius-lg)]" />
            ))}
          </div>
        ) : error ? (
          <ToneAlert
            tone="destructive"
            title={isZh ? "加载模板库失败" : "Failed to load templates"}
            action={
              <ToneButton
                size="xs"
                variant="secondary"
                onClick={() => {
                  setError("");
                  setFetched(false);
                }}
              >
                {isZh ? "重试" : "Retry"}
              </ToneButton>
            }
          >
            {error}
          </ToneAlert>
        ) : filtered.length === 0 ? (
          <ToneEmptyState
            illustration={<WorkflowsFlowIllustration size="sm" animated />}
            title={isZh ? "该分类下暂无模板" : "No templates in this category"}
            description={
              isZh
                ? "切换全部分类或直接新建空白流程。"
                : "Switch to All Templates or start from scratch."
            }
          />
        ) : (
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="grid max-h-[62vh] grid-cols-1 gap-3 overflow-y-auto pr-1 md:grid-cols-2"
          >
            {filtered.map((tpl, idx) => (
              <ToneAnimatedItem key={tpl.id} staggerIndex={idx} className="min-w-0">
                <ToneCard className="tone-card-interactive flex h-full min-w-0 flex-col justify-between overflow-hidden">
                  <ToneCardContent className="flex h-full min-w-0 flex-col justify-between gap-3 p-3.5 sm:p-4">
                    <div className="min-w-0 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <h4 className="break-words text-sm font-semibold text-[var(--tone-ink)]">
                            {isZh ? tpl.name_zh : tpl.name_en}
                          </h4>
                          <p className="mt-1 line-clamp-2 text-sm text-[var(--tone-ink-muted)]">
                            {isZh ? tpl.description_zh : tpl.description_en}
                          </p>
                        </div>
                        <ToneBadge tone="info" className="shrink-0 uppercase">
                          {tpl.trigger_type}
                        </ToneBadge>
                      </div>

                      <div className="flex flex-wrap items-center gap-1 pt-1">
                        {(tpl.steps || []).map((st, idx) => {
                          const meta = STEP_TYPE_META[st.type];
                          return (
                            <div
                              key={`${tpl.id}-s-${idx}`}
                              className="inline-flex items-center gap-1"
                            >
                              <ToneBadge tone={meta?.tone || "neutral"} className="text-xs">
                                {meta ? (isZh ? meta.labelZh : meta.labelEn) : st.type}
                              </ToneBadge>
                              {idx < tpl.steps.length - 1 && (
                                <ArrowRight
                                  className="h-3 w-3 text-[var(--tone-ink-muted)]"
                                  strokeWidth={TONE_ICON_STROKE}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex flex-col gap-2 border-t border-[var(--tone-border-subtle)] pt-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex flex-wrap gap-1">
                        {(tpl.tags || []).slice(0, 3).map((tag) => (
                          <ToneBadge key={tag} tone="neutral">
                            #{tag}
                          </ToneBadge>
                        ))}
                      </div>
                      <ToneButton
                        size="sm"
                        variant="primary"
                        className="min-h-[44px] w-full shrink-0 sm:min-h-0 sm:w-auto"
                        onClick={() => handleSelect(tpl)}
                      >
                        <LayoutGrid className="mr-1.5 h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
                        {isZh ? "套用模板" : "Use Template"}
                      </ToneButton>
                    </div>
                  </ToneCardContent>
                </ToneCard>
              </ToneAnimatedItem>
            ))}
          </ToneAnimatedList>
        )}
      </div>
    </ToneDialog>
  );
}
