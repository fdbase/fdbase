import { PlugZap } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";

import type { WorkflowDraft } from "../workflow-types";

const DEFAULT_TOOL_SCHEMA_TEMPLATE = {
  type: "object",
  properties: {
    input: {
      type: "string",
      description: "Primary input payload passed to the workflow trigger",
    },
  },
  required: ["input"],
};

function sanitizeSlugToken(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
}

export interface WorkflowMcpPublishControlProps {
  spaceSlug: string;
  draft: WorkflowDraft;
  onChangeDraft: (updater: (prev: WorkflowDraft) => WorkflowDraft) => void;
}

export function WorkflowMcpPublishControl({
  spaceSlug,
  draft,
  onChangeDraft,
}: WorkflowMcpPublishControlProps) {
  const { toneLocale, t } = useI18n();
  const [schemaText, setSchemaText] = useState<string>(() =>
    draft.tool_schema && Object.keys(draft.tool_schema).length > 0
      ? JSON.stringify(draft.tool_schema, null, 2)
      : "",
  );
  const [schemaError, setSchemaError] = useState("");

  const previewToolName = useMemo(() => {
    const sp = sanitizeSlugToken(spaceSlug) || "space";
    const wf =
      sanitizeSlugToken(draft.name) ||
      (draft.id ? draft.id.replace(/-/g, "").slice(0, 8) : "workflow");
    return `wf__${sp}__${wf}`;
  }, [spaceSlug, draft.name, draft.id]);

  const handleTogglePublish = (checked: boolean) => {
    onChangeDraft((prev) => ({
      ...prev,
      published_as_tool: checked,
    }));
  };

  const handleSchemaChange = (value: string) => {
    setSchemaText(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setSchemaError("");
      onChangeDraft((prev) => ({ ...prev, tool_schema: {} }));
      return;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setSchemaError(t("workflows.mcp.schemaInvalidJson"));
        return;
      }
      setSchemaError("");
      onChangeDraft((prev) => ({
        ...prev,
        tool_schema: parsed as Record<string, unknown>,
      }));
    } catch {
      setSchemaError(t("workflows.mcp.schemaInvalidJson"));
    }
  };

  const handleInsertTemplate = () => {
    const formatted = JSON.stringify(DEFAULT_TOOL_SCHEMA_TEMPLATE, null, 2);
    setSchemaText(formatted);
    setSchemaError("");
    onChangeDraft((prev) => ({
      ...prev,
      tool_schema: DEFAULT_TOOL_SCHEMA_TEMPLATE,
    }));
  };

  const published = Boolean(draft.published_as_tool);

  return (
    <div
      data-slot="workflow-mcp-publish-control"
      className="space-y-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <PlugZap
            className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
            strokeWidth={TONE_ICON_STROKE}
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-[var(--tone-ink)]">
                {t("workflows.mcp.publishLabel")}
              </span>
              {published && (
                <ToneBadge tone="info" className="font-mono text-xs">
                  {previewToolName}
                </ToneBadge>
              )}
            </div>
            <p className="text-xs text-[var(--tone-ink-muted)]">{t("workflows.mcp.publishHint")}</p>
          </div>
        </div>
        <ToneSwitch
          checked={published}
          onCheckedChange={handleTogglePublish}
          aria-label={t("workflows.mcp.publishLabel")}
        />
      </div>

      {published && (
        <ToneL2Disclosure label={t("workflows.mcp.schemaDisclosureLabel")} locale={toneLocale}>
          <div className="space-y-2">
            <div className="flex justify-end">
              <ToneButton type="button" size="xs" variant="ghost" onClick={handleInsertTemplate}>
                {t("workflows.mcp.schemaInsertTemplate")}
              </ToneButton>
            </div>
            <ToneTextarea
              rows={5}
              value={schemaText}
              onChange={(e) => handleSchemaChange(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
              }}
              placeholder={t("workflows.mcp.schemaPlaceholder")}
              className="font-mono text-xs"
            />
            {schemaError && <p className="text-xs text-[var(--tone-danger-ink)]">{schemaError}</p>}
          </div>
        </ToneL2Disclosure>
      )}
    </div>
  );
}
