import { Code2, Eye, PanelRightOpen } from "lucide-react";
import { createElement, memo, useEffect, useId, useMemo, useState, type ReactNode } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown-code";
import { useToneLocale } from "@/lib/tone-runtime";

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "marker",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "pattern",
  "title",
  "desc",
  "style",
  "use",
]);

const SVG_ATTR_TO_REACT: Record<string, string> = {
  class: "className",
  viewbox: "viewBox",
  preserveaspectratio: "preserveAspectRatio",
  "stroke-width": "strokeWidth",
  "stroke-dasharray": "strokeDasharray",
  "stroke-dashoffset": "strokeDashoffset",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-opacity": "strokeOpacity",
  "fill-opacity": "fillOpacity",
  "fill-rule": "fillRule",
  "clip-rule": "clipRule",
  "clip-path": "clipPath",
  "font-family": "fontFamily",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  "font-style": "fontStyle",
  "text-anchor": "textAnchor",
  "dominant-baseline": "dominantBaseline",
  "alignment-baseline": "alignmentBaseline",
  "marker-end": "markerEnd",
  "marker-start": "markerStart",
  "marker-mid": "markerMid",
  markerwidth: "markerWidth",
  markerheight: "markerHeight",
  markerunits: "markerUnits",
  refx: "refX",
  refy: "refY",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  gradientunits: "gradientUnits",
  gradienttransform: "gradientTransform",
  "xlink:href": "href",
};

const ALLOWED_SVG_ATTRS = new Set([
  "id",
  "class",
  "viewbox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-opacity",
  "opacity",
  "transform",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "dx",
  "dy",
  "marker-end",
  "marker-start",
  "marker-mid",
  "markerwidth",
  "markerheight",
  "markerunits",
  "refx",
  "refy",
  "orient",
  "clip-path",
  "clip-rule",
  "preserveaspectratio",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "href",
  "xlink:href",
  "role",
  "aria-label",
  "aria-roledescription",
]);

function isSafeSvgAttrValue(attrName: string, value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("expression(")
  ) {
    return false;
  }
  if (attrName === "href" || attrName === "xlink:href") {
    return lower.startsWith("#");
  }
  if (lower.includes("url(") && !/^url\(#[^)]+\)$/i.test(lower)) {
    return false;
  }
  return true;
}

function sanitizeStyleText(cssText: string): string {
  return cssText
    .replace(/@import[^;]*;?/gi, "")
    .replace(/url\((?!\s*['"]?#)[^)]*\)/gi, "")
    .replace(/expression\s*\(/gi, "");
}

const ALLOWED_SVG_STYLE_PROPS = new Set([
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "color",
  "font-size",
  "font-weight",
  "font-family",
  "text-anchor",
  "display",
  "visibility",
  "max-width",
]);

function parseSafeSvgInlineStyle(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let count = 0;
  for (const decl of raw.split(";")) {
    const colonIdx = decl.indexOf(":");
    if (colonIdx <= 0) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const val = decl.slice(colonIdx + 1).trim();
    if (!prop || !val || !ALLOWED_SVG_STYLE_PROPS.has(prop)) continue;
    const lowerVal = val.toLowerCase();
    if (
      lowerVal.includes("javascript:") ||
      lowerVal.includes("vbscript:") ||
      lowerVal.includes("expression(") ||
      (lowerVal.includes("url(") && !/^url\(['"]?#[^)'"]+['"]?\)$/i.test(lowerVal))
    ) {
      continue;
    }
    const camel = prop.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
    out[camel] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function svgDomToSafeReact(node: Node, key: string, extractedStyles: string[]): ReactNode {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1) return null;
  const el = node as Element;
  const tag = el.localName.toLowerCase();

  // Safely convert any residual Mermaid <foreignObject> plain text label into native SVG <text> (zero HTML injection)
  if (tag === "foreignobject") {
    const labelText = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!labelText) return null;
    const w = Number.parseFloat(el.getAttribute("width") ?? "0") || 0;
    const h = Number.parseFloat(el.getAttribute("height") ?? "0") || 0;
    const x = Number.parseFloat(el.getAttribute("x") ?? "0") || 0;
    const y = Number.parseFloat(el.getAttribute("y") ?? "0") || 0;
    return createElement(
      "text",
      {
        key,
        x: x + w / 2,
        y: y + h / 2,
        textAnchor: "middle",
        dominantBaseline: "central",
        fill: "currentColor",
        fontSize: "13",
      },
      labelText,
    );
  }

  if (!ALLOWED_SVG_TAGS.has(tag)) return null;

  if (tag === "style") {
    const safeCss = sanitizeStyleText(el.textContent ?? "").trim();
    if (safeCss) extractedStyles.push(safeCss);
    return null;
  }

  const reactTag =
    tag === "lineargradient"
      ? "linearGradient"
      : tag === "radialgradient"
        ? "radialGradient"
        : tag === "clippath"
          ? "clipPath"
          : tag;

  const props: Record<string, unknown> = { key };
  for (const attr of Array.from(el.attributes)) {
    const rawName = attr.name.toLowerCase();
    if (rawName.startsWith("on")) continue;
    if (rawName === "style") {
      const parsedStyle = parseSafeSvgInlineStyle(attr.value);
      if (parsedStyle) props.style = parsedStyle;
      continue;
    }
    if (!ALLOWED_SVG_ATTRS.has(rawName)) continue;
    if (!isSafeSvgAttrValue(rawName, attr.value)) continue;
    const reactName = SVG_ATTR_TO_REACT[rawName] ?? rawName;
    props[reactName] = attr.value;
  }

  if (tag === "svg") {
    const preservedClass = typeof props.className === "string" ? props.className : "";
    props.className = [preservedClass, "mx-auto block h-auto max-h-[420px] max-w-full"]
      .filter(Boolean)
      .join(" ");
    const existingStyle =
      props.style && typeof props.style === "object" ? (props.style as Record<string, string>) : {};
    if (!existingStyle.maxWidth && typeof props.viewBox === "string") {
      const vbParts = props.viewBox.trim().split(/[\s,]+/);
      const vbWidth = Number.parseFloat(vbParts[2] ?? "");
      if (Number.isFinite(vbWidth) && vbWidth > 0) {
        props.style = { ...existingStyle, maxWidth: `${Math.ceil(vbWidth)}px` };
      }
    }
    delete props.width;
    delete props.height;
  }

  const children: ReactNode[] = [];
  el.childNodes.forEach((child, idx) => {
    const rendered = svgDomToSafeReact(child, `${key}-${idx}`, extractedStyles);
    if (rendered !== null) children.push(rendered);
  });

  return createElement(reactTag, props, ...children);
}

function sanitizeMermaidSource(raw: string): string {
  return raw.replace(/%%\{[\s\S]*?\}%%/g, "").trim();
}

function detectDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  return (
    root.classList.contains("dark") ||
    root.getAttribute("data-theme") === "dark" ||
    root.getAttribute("data-tone-mode") === "dark" ||
    root.getAttribute("data-tn-mode") === "dark"
  );
}

function resolveToneSandboxThemeVars(): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return "color-scheme:light dark;";
  }
  const style = window.getComputedStyle(document.documentElement);
  const bg = style.getPropertyValue("--tone-bg-surface").trim();
  const ink = style.getPropertyValue("--tone-ink").trim();
  const font = style.getPropertyValue("--tone-font-sans").trim();
  const parts = [`color-scheme:${detectDarkMode() ? "dark" : "light"};`];
  if (bg) parts.push(`--tone-bg-surface:${bg};`);
  if (ink) parts.push(`--tone-ink:${ink};`);
  if (font) parts.push(`--tone-font-sans:${font};`);
  return parts.join("");
}

function buildSandboxedHtmlSrcDoc(kind: "html" | "svg", code: string): string {
  const body =
    kind === "svg"
      ? `<div style="display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px;box-sizing:border-box;">${code}</div>`
      : code;
  const rootVars = resolveToneSandboxThemeVars();
  return `<!doctype html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><style>:root{${rootVars}}html,body{margin:0;padding:0;font-family:var(--tone-font-sans,system-ui,sans-serif);background:var(--tone-bg-surface,Canvas);color:var(--tone-ink,CanvasText);}svg{max-width:100%;height:auto;}</style></head><body>${body}</body></html>`;
}

export interface ArtifactCodeBlockProps {
  kind: "mermaid" | "html" | "svg";
  code: string;
  streamingFence?: boolean;
  locale?: "zh" | "en";
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
  tall?: boolean;
}

export const ArtifactCodeBlock = memo(function ArtifactCodeBlock({
  kind,
  code,
  streamingFence = false,
  locale,
  onOpenArtifact,
  tall = false,
}: ArtifactCodeBlockProps) {
  const resolvedLocale = useToneLocale(locale);
  const isZh = resolvedLocale === "zh";
  const reactId = useId();
  const [userView, setUserView] = useState<"preview" | "source" | null>(null);
  const view: "preview" | "source" = streamingFence
    ? "source"
    : (userView ?? (kind === "html" ? "source" : "preview"));
  const [mermaidState, setMermaidState] = useState<{
    key: string;
    svg: string | null;
    failed: boolean;
    errorDetail: string | null;
  }>({ key: "", svg: null, failed: false, errorDetail: null });

  const sanitizedMermaid = useMemo(
    () => (kind === "mermaid" ? sanitizeMermaidSource(code) : ""),
    [code, kind],
  );
  const mermaidKey =
    kind === "mermaid" && !streamingFence && view === "preview" && sanitizedMermaid
      ? `${sanitizedMermaid}`
      : "";
  const renderingMermaid = Boolean(mermaidKey && mermaidState.key !== mermaidKey);
  const mermaidSvgText = mermaidKey && mermaidState.key === mermaidKey ? mermaidState.svg : null;
  const mermaidFailed = Boolean(
    mermaidKey && mermaidState.key === mermaidKey && mermaidState.failed,
  );
  const mermaidErrorDetail =
    mermaidKey && mermaidState.key === mermaidKey ? mermaidState.errorDetail : null;

  useEffect(() => {
    if (!mermaidKey) return;
    let cancelled = false;
    const key = mermaidKey;
    const safeRenderId = `mmd-${reactId.replace(/[^a-zA-Z0-9]/g, "")}-${Date.now()}`;
    void import("mermaid")
      .then(async (mod) => {
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          theme: detectDarkMode() ? "dark" : "neutral",
        } as Parameters<typeof mermaid.initialize>[0]);
        const rendered = await mermaid.render(safeRenderId, key);
        if (!cancelled) {
          setMermaidState({ key, svg: rendered.svg, failed: false, errorDetail: null });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const rawDetail =
            typeof err === "object" &&
            err !== null &&
            "message" in err &&
            typeof (err as { message?: unknown }).message === "string"
              ? (err as { message: string }).message.trim()
              : "";
          setMermaidState({
            key,
            svg: null,
            failed: true,
            errorDetail: rawDetail || null,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mermaidKey, reactId]);

  const mermaidParsed = useMemo(() => {
    if (!mermaidSvgText || typeof DOMParser === "undefined") return null;
    try {
      const doc = new DOMParser().parseFromString(mermaidSvgText, "image/svg+xml");
      const svgEl = doc.querySelector("svg");
      if (!svgEl || doc.querySelector("parsererror")) return null;
      const styles: string[] = [];
      const svgNode = svgDomToSafeReact(svgEl, "mmd-svg", styles);
      return svgNode ? { svgNode, cssText: styles.join("\n") } : null;
    } catch {
      return null;
    }
  }, [mermaidSvgText]);

  const sandboxSrcDoc = useMemo(() => {
    if (kind === "mermaid") return "";
    return buildSandboxedHtmlSrcDoc(kind, code);
  }, [code, kind]);

  const titleLabel = kind === "mermaid" ? "Mermaid" : kind === "svg" ? "SVG" : "HTML";

  return (
    <div className="my-2 overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
            {titleLabel}
          </span>
          {streamingFence && (
            <span className="tone-shimmer-text text-[length:var(--tone-text-xs)] font-medium">
              {isZh ? "输出中…" : "Streaming…"}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!streamingFence && (
            <ToneSegmentedControl<"preview" | "source">
              ariaLabel={isZh ? "切换预览与源码" : "Toggle preview and source"}
              size="sm"
              value={view}
              onChange={setUserView}
              options={[
                {
                  value: "preview",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Eye className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      <span>{isZh ? "预览" : "Preview"}</span>
                    </span>
                  ),
                },
                {
                  value: "source",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Code2
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span>{isZh ? "源码" : "Source"}</span>
                    </span>
                  ),
                },
              ]}
            />
          )}

          {kind === "mermaid" && mermaidSvgText && !streamingFence && (
            <ToneCopyButton
              value={mermaidSvgText}
              variant="ghost"
              size="xs"
              label={isZh ? "复制 SVG" : "Copy SVG"}
              copiedLabel={isZh ? "已复制" : "Copied"}
              sound={false}
              className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            />
          )}

          {onOpenArtifact && !streamingFence && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={isZh ? "在右侧速览栏展开" : "Expand in inspector"}
              onClick={() =>
                onOpenArtifact({
                  kind,
                  title: isZh ? `${titleLabel} 预览` : `${titleLabel} Preview`,
                  lang: kind,
                  code,
                })
              }
              className="h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <PanelRightOpen
                className="h-3 w-3 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span className="hidden sm:inline">{isZh ? "侧栏" : "Inspect"}</span>
            </ToneButton>
          )}

          <ToneCopyButton
            value={code}
            variant="ghost"
            size="xs"
            label={isZh ? "复制" : "Copy"}
            copiedLabel={isZh ? "已复制" : "Copied"}
            sound={false}
            className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          />
        </div>
      </div>

      {view === "source" || streamingFence ? (
        <pre className="tone-scrollbar overflow-x-auto p-3 font-mono text-[length:var(--tone-text-xs)] leading-[var(--tone-leading-normal)] text-[var(--tone-ink)]">
          <code>{code}</code>
        </pre>
      ) : kind === "mermaid" ? (
        <div className="bg-[var(--tone-bg-surface)] p-4">
          {renderingMermaid ? (
            <div className="py-6 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <span className="tone-shimmer-text">
                {isZh ? "正在渲染 Mermaid 图表…" : "Rendering Mermaid diagram…"}
              </span>
            </div>
          ) : mermaidParsed ? (
            <div className="tone-mermaid-stage tone-scrollbar overflow-x-auto">
              {mermaidParsed.cssText && <style>{mermaidParsed.cssText}</style>}
              {mermaidParsed.svgNode}
            </div>
          ) : (
            <div className="space-y-2.5">
              {mermaidFailed && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
                    {isZh
                      ? "图表语法有误，暂时无法预览，可切换至源码查看。"
                      : "Unable to preview this diagram due to a syntax issue. Switch to Source to inspect."}
                  </div>
                  {mermaidErrorDetail && (
                    <details className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <summary className="cursor-pointer select-none hover:text-[var(--tone-ink)]">
                        {isZh ? "查看技术详情" : "View technical details"}
                      </summary>
                      <pre className="tone-scrollbar mt-1.5 overflow-x-auto rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] p-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        <code>{mermaidErrorDetail}</code>
                      </pre>
                    </details>
                  )}
                </div>
              )}
              <pre className="tone-scrollbar overflow-x-auto rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                <code>{code}</code>
              </pre>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-[var(--tone-bg-surface)]">
          <iframe
            sandbox=""
            srcDoc={sandboxSrcDoc}
            referrerPolicy="no-referrer"
            title={isZh ? `${titleLabel} 安全沙箱预览` : `${titleLabel} sandboxed preview`}
            className={
              tall
                ? "h-[520px] w-full border-0 bg-[var(--tone-bg-surface)]"
                : "h-[300px] w-full border-0 bg-[var(--tone-bg-surface)]"
            }
          />
        </div>
      )}
    </div>
  );
});

export default ArtifactCodeBlock;
