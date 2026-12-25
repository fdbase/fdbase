import {
  Bot,
  Clock,
  Code2,
  Database,
  Flag,
  GitBranch,
  GitMerge,
  Globe,
  Plus,
  Repeat,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Split,
  Webhook,
  Workflow,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { pickLocalized } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { WorkflowNodeCatalogItem } from "@/types";

export const DAG_DRAG_MIME = "application/fdbase-wf-node";

export interface WorkflowNodePaletteProps {
  catalog: ReadonlyArray<WorkflowNodeCatalogItem>;
  toneLocale?: "zh" | "en";
  onAddNode: (item: WorkflowNodeCatalogItem) => void;
  className?: string;
}

const PALETTE_GROUPS = [
  { id: "control", zh: "流程控制", en: "Control Flow" },
  { id: "ai", zh: "AI 与知识", en: "AI & Knowledge" },
  { id: "data", zh: "数据与审批", en: "Data & Approval" },
  { id: "integration", zh: "外部集成与工具", en: "Integrations & Tools" },
] as const;

function normalizeCategory(
  item: WorkflowNodeCatalogItem,
): "control" | "ai" | "data" | "integration" {
  const cat = (item.category || "").toLowerCase();
  const eco = (item.ecosystem || "").toLowerCase();
  if (cat === "control" || cat === "flow" || cat === "branch" || cat === "logic") return "control";
  if (cat === "ai" || cat === "knowledge" || cat === "ontology" || eco === "ontology") return "ai";
  if (cat === "data" || cat === "approval" || cat === "governance" || cat === "notify") {
    return "data";
  }
  return "integration";
}

function renderPaletteIcon(type: string) {
  const cls = "h-4 w-4 shrink-0";
  switch (type) {
    case "condition":
    case "if_else":
      return (
        <GitBranch
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "switch":
      return (
        <Split
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "merge":
      return (
        <GitMerge
          className={toneCn(cls, "text-[var(--tone-ink-secondary)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "iteration":
    case "loop":
      return (
        <Repeat className={toneCn(cls, "text-[var(--tone-info)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "wait_timer":
      return (
        <Clock
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "wait_webhook":
      return (
        <Webhook
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "end":
      return (
        <Flag
          className={toneCn(cls, "text-[var(--tone-success)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "agent_prompt":
      return (
        <Bot className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "llm_classify":
    case "llm_extract":
    case "llm_chat":
      return (
        <Sparkles className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "kb_search":
      return (
        <Search className={toneCn(cls, "text-[var(--tone-info)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "table_upsert":
      return (
        <Database
          className={toneCn(cls, "text-[var(--tone-success)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "approval_gate":
      return (
        <ShieldCheck
          className={toneCn(cls, "text-[var(--tone-danger)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "code":
      return (
        <Code2 className={toneCn(cls, "text-[var(--tone-info)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "set":
    case "transform":
      return (
        <SlidersHorizontal
          className={toneCn(cls, "text-[var(--tone-info)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "sub_workflow":
      return (
        <Workflow
          className={toneCn(cls, "text-[var(--tone-info)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "http_request":
    case "http_webhook":
      return (
        <Globe
          className={toneCn(cls, "text-[var(--tone-ink-secondary)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "tool":
      return (
        <Wrench className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    default:
      return (
        <Send
          className={toneCn(cls, "text-[var(--tone-ink-secondary)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
  }
}

export function WorkflowNodePalette({
  catalog,
  toneLocale = "zh",
  onAddNode,
  className,
}: WorkflowNodePaletteProps) {
  const locale: "zh" | "en" = toneLocale;
  const [query, setQuery] = useState("");

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = catalog.filter((item) => {
      if ((item.type || "").toLowerCase() === "trigger") return false;
      if (!q) return true;
      const hay = [
        item.name,
        item.name_zh,
        item.name_en,
        item.description,
        item.description_zh,
        item.description_en,
        item.type,
        item.tool_name,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });

    return PALETTE_GROUPS.map((group) => ({
      ...group,
      items: filtered.filter((item) => normalizeCategory(item) === group.id),
    })).filter((g) => g.items.length > 0);
  }, [catalog, query]);

  return (
    <aside
      aria-label={pickLocalized(locale, "节点与工具面板", "Node and tool palette")}
      className={toneCn(
        "flex min-w-0 flex-col rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      <div className="border-b border-[var(--tone-border-subtle)] p-2.5">
        <p className="mb-1.5 text-xs font-semibold text-[var(--tone-ink)]">
          {pickLocalized(locale, "添加节点", "Add Nodes")}
        </p>
        <ToneInput
          size="sm"
          clearable
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Escape" && query) {
              e.preventDefault();
              setQuery("");
            }
            if (e.key === "Enter" && grouped.length > 0 && grouped[0].items.length > 0) {
              e.preventDefault();
              onAddNode(grouped[0].items[0]);
            }
          }}
          placeholder={pickLocalized(locale, "搜索节点或工具...", "Search nodes or tools...")}
          aria-label={pickLocalized(locale, "搜索节点或工具", "Search nodes or tools")}
          leadingIcon={
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
        />
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-2.5">
        {grouped.length === 0 ? (
          <p className="py-6 text-center text-xs text-[var(--tone-ink-muted)]">
            {pickLocalized(locale, "没有匹配的节点或工具", "No matching nodes or tools")}
          </p>
        ) : (
          grouped.map((group) => (
            <div key={group.id} className="space-y-1.5">
              <div className="flex items-center justify-between px-1">
                <span className="text-xs font-semibold text-[var(--tone-ink-secondary)]">
                  {pickLocalized(locale, group.zh, group.en)}
                </span>
                <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                  {group.items.length}
                </span>
              </div>
              <div className="space-y-1">
                {group.items.map((item) => {
                  const title = pickLocalized(
                    locale,
                    item.name_zh || item.name,
                    item.name_en || item.name,
                  );
                  const desc = pickLocalized(
                    locale,
                    item.description_zh || item.description,
                    item.description_en || item.description,
                  );
                  return (
                    <button
                      key={item.id}
                      type="button"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(DAG_DRAG_MIME, JSON.stringify(item));
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onClick={() => onAddNode(item)}
                      className="tone-focus group flex w-full items-start gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 text-left hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)]"
                    >
                      <span className="mt-0.5">{renderPaletteIcon(item.type)}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate text-xs font-medium text-[var(--tone-ink)]">
                            {title}
                          </span>
                          <Plus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                          />
                        </div>
                        {desc && (
                          <p className="mt-0.5 line-clamp-2 text-xs text-[var(--tone-ink-muted)]">
                            {desc}
                          </p>
                        )}
                        {item.ecosystem && item.ecosystem !== "native" && (
                          <div className="mt-1">
                            <ToneBadge tone="neutral" className="text-xs">
                              {item.ecosystem === "ontology"
                                ? pickLocalized(locale, "企业本体", "Ontology")
                                : pickLocalized(locale, "扩展工具", "Extension")}
                            </ToneBadge>
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
