import { $getNodeByKey, type LexicalEditor, type NodeKey } from "lexical";
import { ChevronRight, Edit3, ExternalLink, FileText, Trash2 } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";

import { kbApi } from "@/api/kb";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout, type ToneCalloutTone } from "@/components/ui/callout";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneTextarea } from "@/components/ui/textarea";
import { formatEntityKind } from "@/lib/human-format";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, formatFdbUriLabel } from "@/lib/navigation";
import type { ResolvedFdbResource } from "@/types";
import {
  $isWikiCalloutNode,
  $isWikiDetailsNode,
  $isWikiMathNode,
  $isWikiMermaidNode,
  type WikiCalloutKind,
  registerWikiNodeRenderers,
} from "./wiki-nodes-core";

const LazyMathRenderer = lazy(() => import("@/lib/markdown-math"));
const LazyArtifactCodeBlock = lazy(() => import("@/lib/markdown-artifact"));

const CALLOUT_KINDS: WikiCalloutKind[] = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];

function mapCalloutTone(kind: WikiCalloutKind): ToneCalloutTone {
  switch (kind) {
    case "TIP":
      return "success";
    case "IMPORTANT":
      return "ai";
    case "WARNING":
      return "warning";
    case "CAUTION":
      return "destructive";
    default:
      return "info";
  }
}

const resolvedResourceCache = new Map<string, ResolvedFdbResource>();
let activeNavigateHandler: FdbNavigateHandler | undefined;

export function setWikiNavigateHandler(handler?: FdbNavigateHandler): void {
  activeNavigateHandler = handler;
}

function removeNodeByKey(editor: LexicalEditor, nodeKey: NodeKey): void {
  editor.update(() => {
    const node = $getNodeByKey(nodeKey);
    node?.remove();
  });
}

function WikiCalloutBlock({
  nodeKey,
  kind,
  body,
  editor,
}: {
  nodeKey: NodeKey;
  kind: WikiCalloutKind;
  body: string;
  editor: LexicalEditor;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(!body.trim());
  const [draftKind, setDraftKind] = useState<WikiCalloutKind>(kind);
  const [draftBody, setDraftBody] = useState(body);

  const commit = () => {
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isWikiCalloutNode(node)) {
        node.setCallout(draftKind, draftBody);
      }
    });
    setEditing(false);
  };

  return (
    <div contentEditable={false} className="my-2">
      <ToneCallout
        tone={mapCalloutTone(editing ? draftKind : kind)}
        title={
          <div className="flex items-center justify-between gap-2">
            <span>{t(`wiki.callout.${(editing ? draftKind : kind).toLowerCase()}` as never)}</span>
            <div className="flex items-center gap-1">
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                aria-label={t("wiki.block.edit")}
                onClick={() => setEditing((v) => !v)}
              >
                <Edit3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                aria-label={t("wiki.block.delete")}
                onClick={() => removeNodeByKey(editor, nodeKey)}
              >
                <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
          </div>
        }
      >
        {editing ? (
          <div className="mt-1.5 space-y-2">
            <div className="flex flex-wrap gap-1">
              {CALLOUT_KINDS.map((k) => (
                <ToneButton
                  key={k}
                  type="button"
                  size="xs"
                  variant={draftKind === k ? "primary" : "secondary"}
                  onClick={() => setDraftKind(k)}
                >
                  {t(`wiki.callout.${k.toLowerCase()}` as never)}
                </ToneButton>
              ))}
            </div>
            <ToneTextarea
              rows={3}
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              placeholder={t("wiki.callout.placeholder")}
              className="text-[length:var(--tone-text-sm)]"
            />
            <div className="flex justify-end gap-1.5">
              <ToneButton
                type="button"
                size="xs"
                variant="secondary"
                onClick={() => setEditing(false)}
              >
                {t("common.cancel")}
              </ToneButton>
              <ToneButton type="button" size="xs" variant="primary" onClick={commit}>
                {t("wiki.block.apply")}
              </ToneButton>
            </div>
          </div>
        ) : (
          <p className="whitespace-pre-wrap text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
            {body || t("wiki.callout.placeholder")}
          </p>
        )}
      </ToneCallout>
    </div>
  );
}

function WikiDetailsBlock({
  nodeKey,
  summary,
  body,
  editor,
}: {
  nodeKey: NodeKey;
  summary: string;
  body: string;
  editor: LexicalEditor;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState(!summary.trim() && !body.trim());
  const [draftSummary, setDraftSummary] = useState(summary);
  const [draftBody, setDraftBody] = useState(body);

  const commit = () => {
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isWikiDetailsNode(node)) {
        node.setDetails(draftSummary.trim() || t("wiki.details.defaultSummary"), draftBody);
      }
    });
    setEditing(false);
  };

  return (
    <div
      contentEditable={false}
      className="my-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="tone-focus flex min-w-0 flex-1 items-center gap-1.5 text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
        >
          <ChevronRight
            className={`h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)] transition-transform ${open ? "rotate-90" : ""}`}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span className="truncate">{summary || t("wiki.details.defaultSummary")}</span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={t("wiki.block.edit")}
            onClick={() => {
              setOpen(true);
              setEditing((v) => !v);
            }}
          >
            <Edit3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={t("wiki.block.delete")}
            onClick={() => removeNodeByKey(editor, nodeKey)}
          >
            <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>
      </div>
      {open && (
        <div className="mt-2 border-t border-[var(--tone-border-subtle)] pt-2">
          {editing ? (
            <div className="space-y-2">
              <ToneInput
                value={draftSummary}
                onChange={(e) => setDraftSummary(e.target.value)}
                placeholder={t("wiki.details.summaryPlaceholder")}
              />
              <ToneTextarea
                rows={3}
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
                placeholder={t("wiki.details.bodyPlaceholder")}
              />
              <div className="flex justify-end gap-1.5">
                <ToneButton
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => setEditing(false)}
                >
                  {t("common.cancel")}
                </ToneButton>
                <ToneButton type="button" size="xs" variant="primary" onClick={commit}>
                  {t("wiki.block.apply")}
                </ToneButton>
              </div>
            </div>
          ) : (
            <div className="whitespace-pre-wrap text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
              {body || t("wiki.details.bodyPlaceholder")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function WikiMathBlock({
  nodeKey,
  equation,
  editor,
}: {
  nodeKey: NodeKey;
  equation: string;
  editor: LexicalEditor;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(!equation.trim());
  const [draft, setDraft] = useState(equation);

  const commit = () => {
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isWikiMathNode(node)) {
        node.setEquation(draft.trim());
      }
    });
    setEditing(false);
  };

  return (
    <div
      contentEditable={false}
      className="my-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/40 p-2.5"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
          {t("wiki.slash.math")}
        </span>
        <div className="flex items-center gap-1">
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={t("wiki.block.edit")}
            onClick={() => setEditing((v) => !v)}
          >
            <Edit3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={t("wiki.block.delete")}
            onClick={() => removeNodeByKey(editor, nodeKey)}
          >
            <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>
      </div>
      {editing ? (
        <div className="space-y-2">
          <ToneTextarea
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="E = mc^2"
            className="font-mono!"
          />
          <div className="flex justify-end gap-1.5">
            <ToneButton
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => setEditing(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton type="button" size="xs" variant="primary" onClick={commit}>
              {t("wiki.block.apply")}
            </ToneButton>
          </div>
        </div>
      ) : (
        <Suspense
          fallback={
            <pre className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              <code>{equation}</code>
            </pre>
          }
        >
          <LazyMathRenderer expr={equation} display />
        </Suspense>
      )}
    </div>
  );
}

function WikiMermaidBlock({
  nodeKey,
  code,
  editor,
}: {
  nodeKey: NodeKey;
  code: string;
  editor: LexicalEditor;
}) {
  const { t, toneLocale } = useI18n();
  const [editing, setEditing] = useState(!code.trim());
  const [draft, setDraft] = useState(code);

  const commit = () => {
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isWikiMermaidNode(node)) {
        node.setCode(draft);
      }
    });
    setEditing(false);
  };

  return (
    <div contentEditable={false} className="my-2">
      {editing ? (
        <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 p-3">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
              {t("wiki.slash.mermaid")}
            </span>
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t("wiki.block.delete")}
              onClick={() => removeNodeByKey(editor, nodeKey)}
            >
              <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          </div>
          <ToneTextarea
            rows={5}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={"flowchart LR\n  A[Start] --> B[End]"}
            className="font-mono!"
          />
          <div className="flex justify-end gap-1.5">
            <ToneButton
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => setEditing(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton type="button" size="xs" variant="primary" onClick={commit}>
              {t("wiki.block.apply")}
            </ToneButton>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <div className="flex justify-end gap-1">
            <ToneButton type="button" variant="ghost" size="xs" onClick={() => setEditing(true)}>
              <Edit3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("wiki.block.edit")}
            </ToneButton>
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t("wiki.block.delete")}
              onClick={() => removeNodeByKey(editor, nodeKey)}
            >
              <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          </div>
          <Suspense
            fallback={
              <pre className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 font-mono text-[length:var(--tone-text-xs)]">
                <code>{code}</code>
              </pre>
            }
          >
            <LazyArtifactCodeBlock kind="mermaid" code={code} locale={toneLocale} />
          </Suspense>
        </div>
      )}
    </div>
  );
}

const SAFE_IMAGE_SRC_RE = /^(https?:\/\/|\/(?!\/))/i;

function WikiImageBlock({
  nodeKey,
  src,
  altText,
  editor,
}: {
  nodeKey: NodeKey;
  src: string;
  altText: string;
  editor: LexicalEditor;
}) {
  const { t } = useI18n();
  const safeSrc = SAFE_IMAGE_SRC_RE.test(src.trim()) ? src.trim() : "";

  return (
    <span contentEditable={false} className="group relative my-2 inline-block max-w-full">
      {safeSrc ? (
        <img
          src={safeSrc}
          alt={altText || t("wiki.image.defaultAlt")}
          className="max-h-[420px] max-w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] object-contain"
        />
      ) : (
        <span className="inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          {altText || t("wiki.image.invalidSrc")}
        </span>
      )}
      <ToneButton
        type="button"
        variant="secondary"
        size="icon-sm"
        aria-label={t("wiki.block.delete")}
        onClick={() => removeNodeByKey(editor, nodeKey)}
        className="absolute top-1.5 right-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
      >
        <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </ToneButton>
    </span>
  );
}

function WikiResourceCardBlock({
  nodeKey,
  uri,
  editor,
}: {
  nodeKey: NodeKey;
  uri: string;
  editor: LexicalEditor;
}) {
  const { t } = useI18n();
  const cached = resolvedResourceCache.get(uri) ?? null;
  const [fetchState, setFetchState] = useState<{ uri: string; data: ResolvedFdbResource | null }>({
    uri: cached ? uri : "",
    data: cached,
  });

  useEffect(() => {
    if (resolvedResourceCache.has(uri)) return;
    let active = true;
    const controller = new AbortController();
    kbApi
      .resolveResource(uri, { signal: controller.signal })
      .then((res) => {
        if (!active) return;
        resolvedResourceCache.set(uri, res);
        setFetchState({ uri, data: res });
      })
      .catch(() => {
        if (active) setFetchState({ uri, data: null });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [uri]);

  const resolved = cached ?? (fetchState.uri === uri ? fetchState.data : null);
  const loading = !cached && fetchState.uri !== uri;

  const title = resolved?.title || formatFdbUriLabel(uri);
  const kindLabel = resolved?.kind ? formatEntityKind(resolved.kind, t) : t("wiki.resource.card");

  return (
    <div
      contentEditable={false}
      className="my-2 flex items-center justify-between gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/60 px-3 py-2.5"
    >
      <button
        type="button"
        onClick={() => activeNavigateHandler?.(uri)}
        className="tone-focus flex min-w-0 flex-1 items-center gap-2.5 text-left"
      >
        <FileText
          className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
              {loading ? t("common.loading") : title}
            </span>
            <ToneBadge tone="neutral" className="shrink-0">
              {kindLabel}
            </ToneBadge>
            {resolved?.space_name && (
              <span className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {resolved.space_name}
              </span>
            )}
          </div>
          {resolved?.snippet && (
            <p className="mt-0.5 truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {resolved.snippet}
            </p>
          )}
        </div>
        <ExternalLink
          className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
      </button>
      <ToneButton
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t("wiki.block.delete")}
        onClick={() => removeNodeByKey(editor, nodeKey)}
      >
        <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </ToneButton>
    </div>
  );
}

let renderersRegistered = false;

export function ensureWikiNodeRenderersRegistered(): void {
  if (renderersRegistered) return;
  renderersRegistered = true;
  registerWikiNodeRenderers({
    renderCallout: (props) => <WikiCalloutBlock {...props} />,
    renderDetails: (props) => <WikiDetailsBlock {...props} />,
    renderMath: (props) => <WikiMathBlock {...props} />,
    renderMermaid: (props) => <WikiMermaidBlock {...props} />,
    renderImage: (props) => <WikiImageBlock {...props} />,
    renderResourceCard: (props) => <WikiResourceCardBlock {...props} />,
  });
}
