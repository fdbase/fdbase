import { Cpu } from "lucide-react";
import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from "react";

import { api } from "@/api";
import {
  RunManifestChip,
  ToolCallTimeline,
  type ToolDiffInspectPayload,
} from "@/components/hub/ToolCallTimeline";
import { ProviderLogo } from "@/components/ProviderLogo";
import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneReasoningPanel } from "@/components/tone/reasoning-panel";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import {
  ToneStreamMarkdown,
  type ToneStreamMarkdownArtifactPayload,
} from "@/components/tone/stream-markdown";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import type { ToneModelOption } from "@/components/ui/model-switcher";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { HubWelcomeIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useI18n } from "@/lib/i18n";
import { type MarkdownArtifactOpenPayload, SafeMarkdown } from "@/lib/markdown";
import { type FdbNavigateHandler, formatFdbUriLabel, parseFdbUri } from "@/lib/navigation";
import type { RunContextManifest, SkillItem, ToolCallView } from "@/types";

import type { HubApprovalMeta } from "./hub-types";
import { extractFdbCitationSources } from "./hub-utils";

export function renderUserTextWithFdbLinks(
  content: string,
  locale: "zh" | "en",
  onNavigateUri?: FdbNavigateHandler,
): ReactNode {
  if (!content || !content.includes("fdb://")) {
    return content;
  }
  const uriRe = /fdb:\/\/[^\s<>"'`)\],;]+/gi;
  const nodes: ReactNode[] = [];
  let lastIdx = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  while ((match = uriRe.exec(content)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<Fragment key={`t-${idx}`}>{content.slice(lastIdx, match.index)}</Fragment>);
    }
    const rawUri = match[0].replace(/[.,;:!?)]+$/, "");
    const trailing = match[0].slice(rawUri.length);
    const parsed = parseFdbUri(rawUri);
    if (parsed && onNavigateUri) {
      const source: ToneCitationSource = {
        id: rawUri,
        index: idx + 1,
        title: formatFdbUriLabel(rawUri),
        domain: `${parsed.spaceSlug}/${parsed.kind}`,
        url: rawUri,
        excerpt: rawUri,
      };
      nodes.push(
        <ToneCitationChip
          key={`u-${idx}`}
          source={source}
          showDomain
          onSelect={() => onNavigateUri(rawUri)}
          locale={locale}
        />,
      );
    } else {
      nodes.push(<Fragment key={`raw-${idx}`}>{rawUri}</Fragment>);
    }
    if (trailing) {
      nodes.push(<Fragment key={`tr-${idx}`}>{trailing}</Fragment>);
    }
    lastIdx = uriRe.lastIndex;
    idx += 1;
  }
  if (lastIdx < content.length) {
    nodes.push(<Fragment key="t-end">{content.slice(lastIdx)}</Fragment>);
  }
  return nodes;
}

export const InlineApprovalWidget = memo(function InlineApprovalWidget({
  approval,
  fallbackTitle,
  locale,
  onNavigateUri,
  openCenterLabel,
  approvedToast,
  rejectedToast,
  failFallback,
}: {
  approval: HubApprovalMeta;
  fallbackTitle: string;
  locale: "zh" | "en";
  onNavigateUri?: FdbNavigateHandler;
  openCenterLabel: string;
  approvedToast: string;
  rejectedToast: string;
  failFallback: string;
}) {
  const [status, setStatus] = useState<"pending" | "approved" | "rejected">(
    approval.status ?? "pending",
  );
  const [submitting, setSubmitting] = useState(false);
  const [note, setNote] = useState("");

  const handleDecide = async (decision: "approved" | "rejected", reason?: string) => {
    if (!approval.approvalId || submitting) return;
    setSubmitting(true);
    try {
      await api.decideApproval(approval.approvalId, {
        decision,
        note: (reason ?? note).trim() || undefined,
      });
      setStatus(decision);
      toneToast.success(decision === "approved" ? approvedToast : rejectedToast);
    } catch {
      toneToast.error(failFallback);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-2.5 space-y-2">
      <ToneApprovalCard
        title={approval.title || fallbackTitle}
        riskLevel={approval.riskLevel ?? "medium"}
        scope={approval.scope}
        status={status}
        submitting={submitting}
        noteValue={note}
        onNoteChange={approval.approvalId ? setNote : undefined}
        onApprove={approval.approvalId ? () => void handleDecide("approved") : undefined}
        onReject={approval.approvalId ? (r) => void handleDecide("rejected", r) : undefined}
        locale={locale}
      />
      {!approval.approvalId && onNavigateUri && (
        <ToneButton
          variant="secondary"
          size="xs"
          onClick={() => onNavigateUri("fdb://org-all/approvals")}
        >
          {openCenterLabel}
        </ToneButton>
      )}
    </div>
  );
});

export const AssistantMessageBody = memo(function AssistantMessageBody({
  content,
  citations,
  approval,
  contextManifest,
  isStreaming,
  waitingText,
  fallbackDomain,
  approvalFallbackTitle,
  openCenterLabel,
  approvedToast,
  rejectedToast,
  failFallback,
  locale,
  onNavigateUri,
  onOpenSource,
  onOpenArtifact,
}: {
  content: string;
  citations?: unknown[];
  approval?: HubApprovalMeta;
  contextManifest?: RunContextManifest;
  isStreaming: boolean;
  waitingText: string;
  fallbackDomain: string;
  approvalFallbackTitle: string;
  openCenterLabel: string;
  approvedToast: string;
  rejectedToast: string;
  failFallback: string;
  locale: "zh" | "en";
  onNavigateUri?: FdbNavigateHandler;
  onOpenSource?: (source: ToneCitationSource) => void;
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
}) {
  const [highlightedSourceId, setHighlightedSourceId] = useState<string | null>(null);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);

  const sources = useMemo(
    () => extractFdbCitationSources(content, citations, fallbackDomain),
    [citations, content, fallbackDomain],
  );

  const handleCitationClick = useCallback(
    (src: ToneCitationSource) => {
      setHighlightedSourceId(src.id);
      setSourcesExpanded(true);
      if (onOpenSource) {
        onOpenSource(src);
      } else if (src.url) {
        onNavigateUri?.(src.url);
      }
    },
    [onNavigateUri, onOpenSource],
  );

  const handleStreamArtifactOpen = useCallback(
    (payload: ToneStreamMarkdownArtifactPayload) => {
      onOpenArtifact?.({
        kind: payload.kind,
        title: payload.title || (payload.language ? `${payload.language} snippet` : "Artifact"),
        lang: payload.language,
        code: payload.content,
      });
    },
    [onOpenArtifact],
  );

  if (!content && !approval) {
    return isStreaming ? <ToneThinkingShimmer text={waitingText} /> : null;
  }

  const hasMathSyntax = !isStreaming && /\$\$[\s\S]+?\$\$/.test(content);

  return (
    <div className="min-w-0 max-w-full">
      {content && (
        <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
          {hasMathSyntax ? (
            <SafeMarkdown
              content={content}
              onNavigateUri={onNavigateUri}
              locale={locale}
              streaming={false}
              sources={sources}
              onCitationClick={handleCitationClick}
              onOpenArtifact={onOpenArtifact}
            />
          ) : (
            <ToneStreamMarkdown
              content={content}
              mode={isStreaming ? "streaming" : "static"}
              isAnimating={isStreaming}
              caret="circle"
              size="sm"
              citations={sources}
              onSelectCitation={handleCitationClick}
              onNavigateUri={onNavigateUri}
              onOpenArtifact={onOpenArtifact ? handleStreamArtifactOpen : undefined}
              locale={locale}
            />
          )}
        </div>
      )}
      {approval && (
        <InlineApprovalWidget
          approval={approval}
          fallbackTitle={approvalFallbackTitle}
          locale={locale}
          onNavigateUri={onNavigateUri}
          openCenterLabel={openCenterLabel}
          approvedToast={approvedToast}
          rejectedToast={rejectedToast}
          failFallback={failFallback}
        />
      )}
      {sources.length > 0 && (
        <ToneSourcesBar
          sources={sources}
          locale={locale}
          expanded={sourcesExpanded}
          onExpandedChange={setSourcesExpanded}
          highlightedSourceId={highlightedSourceId}
          onSelectSource={(src) => {
            setHighlightedSourceId(src.id);
            if (onOpenSource) onOpenSource(src);
            else if (src.url) onNavigateUri?.(src.url);
          }}
          className="mt-2.5"
        />
      )}
      {!isStreaming && contextManifest && (
        <RunManifestChip manifest={contextManifest} locale={locale} />
      )}
    </div>
  );
});

export const AssistantMessageMeta = memo(function AssistantMessageMeta({
  thinking,
  thinkingDurationSec,
  hasContent,
  isStreaming,
  toolCalls,
  locale,
  onInspectDiff,
}: {
  thinking?: string;
  thinkingDurationSec?: number;
  hasContent: boolean;
  isStreaming: boolean;
  toolCalls?: ToolCallView[];
  locale: "zh" | "en";
  onInspectDiff?: (payload: ToolDiffInspectPayload) => void;
}) {
  if (!thinking && (!toolCalls || toolCalls.length === 0)) return null;
  return (
    <>
      {thinking && (
        <ToneReasoningPanel
          status={isStreaming && !hasContent ? "thinking" : "done"}
          durationSec={thinkingDurationSec}
          content={
            <ToneStreamMarkdown
              content={thinking}
              mode={isStreaming && !hasContent ? "streaming" : "static"}
              isAnimating={isStreaming && !hasContent}
              size="sm"
              controls={false}
              locale={locale}
              className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
            />
          }
          locale={locale}
        />
      )}
      {toolCalls && toolCalls.length > 0 && (
        <ToolCallTimeline toolCalls={toolCalls} locale={locale} onInspectDiff={onInspectDiff} />
      )}
    </>
  );
});

export interface HubEmptyWelcomeStateProps {
  spaceTitle: string;
  activeProviderBrandKey: string;
  activeModelOption?: ToneModelOption;
  activeModelValue: string;
  starterPrompts: ReadonlyArray<string>;
  enabledSkills: ReadonlyArray<SkillItem>;
  onSelectStarter: (starter: string) => void;
  onSelectSkillPrompt: (promptText: string) => void;
}

export function HubEmptyWelcomeState({
  spaceTitle,
  activeProviderBrandKey,
  activeModelOption,
  activeModelValue,
  starterPrompts,
  enabledSkills,
  onSelectStarter,
  onSelectSkillPrompt,
}: HubEmptyWelcomeStateProps) {
  const { t } = useI18n();

  return (
    <div className="mx-auto flex max-w-xl flex-col items-center justify-center py-3 lg:min-h-[280px] lg:py-8">
      <HubWelcomeIllustration size="md" animated className="tone-view-enter mb-3" />

      <h2 className="mb-1.5 inline-flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
        <span>{spaceTitle}</span>
      </h2>

      {activeProviderBrandKey && (
        <div className="mb-5 inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-subtle)] px-2.5 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          <ProviderLogo
            name={activeModelOption?.provider || activeProviderBrandKey}
            providerKey={activeProviderBrandKey}
            size={14}
            variant="duotone"
          />
          <span className="max-w-[200px] truncate font-medium text-[var(--tone-ink-secondary)]">
            {activeModelOption?.label ?? activeModelValue}
          </span>
        </div>
      )}

      <ToneAnimatedList
        disableLayout
        staggerMs={28}
        maxTotalMs={112}
        className="grid w-full gap-2 sm:grid-cols-2"
      >
        {starterPrompts.map((starter, idx) => (
          <ToneAnimatedItem key={starter} staggerIndex={idx}>
            <ToneButton
              variant="ghost"
              size="md"
              onClick={() => onSelectStarter(starter)}
              className="tone-card-interactive tone-pressable h-auto w-full justify-start whitespace-normal rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-left text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-secondary)] shadow-none hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              {starter}
            </ToneButton>
          </ToneAnimatedItem>
        ))}
      </ToneAnimatedList>

      {enabledSkills.length > 0 && (
        <div className="mt-5 w-full space-y-2">
          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            <Cpu
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
            <span>{t("hub.starter.skillsHeading")}</span>
          </div>
          <ToneAnimatedList
            disableLayout
            staggerMs={28}
            maxTotalMs={112}
            className="grid w-full gap-2 sm:grid-cols-2"
          >
            {enabledSkills.slice(0, 4).map((skill, idx) => {
              const desc =
                skill.description || skill.frontmatter?.description || skill.name || skill.slug;
              return (
                <ToneAnimatedItem key={skill.id} staggerIndex={idx}>
                  <ToneButton
                    variant="ghost"
                    size="md"
                    onClick={() =>
                      onSelectSkillPrompt(t("hub.starter.skillPrompt", { slug: skill.slug, desc }))
                    }
                    className="tone-card-interactive tone-pressable h-auto w-full flex-col items-start gap-1 whitespace-normal rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-left font-normal shadow-none hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)]"
                  >
                    <span className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                      <Cpu
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        aria-hidden="true"
                      />
                      <span className="truncate">{skill.name || skill.slug}</span>
                    </span>
                    <span className="line-clamp-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {desc}
                    </span>
                  </ToneButton>
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        </div>
      )}
    </div>
  );
}
