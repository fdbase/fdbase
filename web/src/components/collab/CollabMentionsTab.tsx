import { ArrowUpRight } from "lucide-react";

import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import type { CollabCommentV2 } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, formatFdbUriLabel } from "@/lib/navigation";

import { resolveAuthorDisplay } from "./collab-utils";

export interface CollabMentionsTabProps {
  mentionsInbox: CollabCommentV2[];
  userNameMap: ReadonlyMap<string, string>;
  navigateHandler?: FdbNavigateHandler;
  onCloseDrawer: () => void;
}

export function CollabMentionsTab({
  mentionsInbox,
  userNameMap,
  navigateHandler,
  onCloseDrawer,
}: CollabMentionsTabProps) {
  const { locale, toneLocale } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <div className="space-y-3">
      {mentionsInbox.length === 0 ? (
        <ToneEmptyState
          compact
          illustration="inbox"
          title={isZh ? "暂无 @你的协同提及" : "No @mentions for you yet"}
          description={
            isZh
              ? "当同事在任意资料、项目、会议或业务表中 @你 时，会实时汇总在这里。"
              : "Comments mentioning you across files, projects, meetings, or tables appear here."
          }
        />
      ) : (
        <ToneAnimatedList className="space-y-2.5">
          {mentionsInbox.map((cm, idx) => {
            const authorName = resolveAuthorDisplay(cm, userNameMap, isZh);
            return (
              <ToneAnimatedItem key={cm.id} staggerIndex={idx}>
                <ToneCard radius="md">
                  <ToneCardContent className="space-y-1.5 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <ToneAvatar name={authorName} size="xs" locale={toneLocale} />
                        <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          {authorName}
                        </span>
                        {cm.resolved_at && (
                          <ToneBadge tone="success">{isZh ? "已解决" : "Resolved"}</ToneBadge>
                        )}
                      </div>
                      <ToneButton
                        variant="link"
                        size="xs"
                        onClick={() => {
                          navigateHandler?.(cm.target_uri);
                          onCloseDrawer();
                        }}
                      >
                        {isZh ? "前往" : "Open"}
                        <ArrowUpRight
                          className="h-3 w-3"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                    <p className="line-clamp-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                      {cm.body}
                    </p>
                    <div className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {formatFdbUriLabel(cm.target_uri)}
                    </div>
                  </ToneCardContent>
                </ToneCard>
              </ToneAnimatedItem>
            );
          })}
        </ToneAnimatedList>
      )}
    </div>
  );
}
