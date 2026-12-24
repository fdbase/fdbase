import { Archive, CheckCircle2, Lock, Send, Shield, Tag } from "lucide-react";
import { useEffect, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  apiKbGovernance,
  getLifecycleBadgeTone,
  getLifecycleLabel,
  getReviewBadgeTone,
  getReviewStateLabel,
  type KBDocGovernance,
} from "@/lib/api-kb-governance";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";

export interface DocGovernanceHeaderProps {
  spaceSlug: string;
  relPath: string;
  isZh: boolean;
  onOpenAcl: (targetKind: "file" | "folder", targetPath: string) => void;
  onGovernanceUpdated?: (gov: KBDocGovernance) => void;
}

export function DocGovernanceHeader({
  spaceSlug,
  relPath,
  isZh,
  onOpenAcl,
  onGovernanceUpdated,
}: DocGovernanceHeaderProps) {
  const { t } = useI18n();
  const [gov, setGov] = useState<KBDocGovernance | null>(null);
  const [busyAction, setBusyAction] = useState<"publish" | "verify" | "deprecate" | null>(null);
  const [notice, setNotice] = useState<{
    tone: "info" | "warning" | "destructive";
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!spaceSlug || !relPath) return;
    const ctrl = new AbortController();
    let active = true;
    apiKbGovernance
      .getFileGovernance(spaceSlug, relPath, { signal: ctrl.signal })
      .then((data) => {
        if (!active) return;
        setGov(data);
        setNotice(null);
      })
      .catch((err) => {
        if (!active || isAbortError(err)) return;
        setGov(null);
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [spaceSlug, relPath]);

  const runAction = async (
    action: "publish" | "verify" | "deprecate",
    fn: () => Promise<{ gov?: KBDocGovernance; tone: "info" | "warning"; text: string }>,
  ) => {
    setBusyAction(action);
    setNotice(null);
    try {
      const res = await fn();
      if (res.gov) {
        setGov(res.gov);
        onGovernanceUpdated?.(res.gov);
      }
      setNotice({ tone: res.tone, text: res.text });
    } catch (err) {
      setNotice({ tone: "destructive", text: formatHumanError(err, t).message });
    } finally {
      setBusyAction(null);
    }
  };

  if (!gov) return null;

  const isRestricted = Boolean(gov.acl_scope_id);
  const canPublish = gov.lifecycle_status === "draft" || gov.lifecycle_status === "deprecated";
  const canDeprecate = gov.lifecycle_status === "published";

  return (
    <div className="mb-3 space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <ToneBadge tone={getLifecycleBadgeTone(gov.lifecycle_status)} shape="pill" size="sm">
            {getLifecycleLabel(gov.lifecycle_status, isZh)}
          </ToneBadge>
          {typeof gov.published_version_no === "number" && (
            <ToneBadge tone="info" size="sm" icon={null}>
              {isZh ? `生效版 v${gov.published_version_no}` : `Live v${gov.published_version_no}`}
            </ToneBadge>
          )}
          {gov.next_review_at && (
            <ToneBadge tone={getReviewBadgeTone(gov.review_state)} size="sm">
              {getReviewStateLabel(gov.review_state, isZh)}
            </ToneBadge>
          )}
          {isRestricted && (
            <ToneBadge
              tone="warning"
              size="sm"
              icon={<Lock className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
            >
              {isZh ? "受限访问" : "Restricted"}
            </ToneBadge>
          )}
          {gov.tags?.slice(0, 3).map((tag) => (
            <ToneBadge
              key={tag.tag_name}
              tone="neutral"
              size="sm"
              icon={<Tag className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
            >
              {tag.tag_name}
            </ToneBadge>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {canPublish && (
            <ToneButton
              variant="primary"
              size="xs"
              loading={busyAction === "publish"}
              disabled={busyAction !== null}
              onClick={() =>
                void runAction("publish", async () => {
                  const res = await apiKbGovernance.publishFile(spaceSlug, { path: relPath });
                  return {
                    gov: res.governance,
                    tone: "info",
                    text: res.direct_published
                      ? isZh
                        ? "文档已发布生效"
                        : "Document published"
                      : isZh
                        ? "已提交发布审批，等待独立审批人确认"
                        : "Submitted for publish approval",
                  };
                })
              }
            >
              <Send className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {isZh ? "发布生效" : "Publish"}
            </ToneButton>
          )}

          <ToneButton
            variant="secondary"
            size="xs"
            loading={busyAction === "verify"}
            disabled={busyAction !== null}
            onClick={() =>
              void runAction("verify", async () => {
                const updated = await apiKbGovernance.verifyFile(spaceSlug, { path: relPath });
                return {
                  gov: updated,
                  tone: "info",
                  text: isZh
                    ? "已确认内容有效并顺延复审周期"
                    : "Verified and extended review schedule",
                };
              })
            }
          >
            <CheckCircle2
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {isZh ? "确认有效" : "Verify"}
          </ToneButton>

          <ToneButton
            variant="ghost"
            size="xs"
            disabled={busyAction !== null}
            onClick={() => onOpenAcl("file", relPath)}
          >
            <Shield className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "访问权限" : "Access"}
          </ToneButton>

          {canDeprecate && (
            <ToneButton
              variant="ghost"
              size="xs"
              loading={busyAction === "deprecate"}
              disabled={busyAction !== null}
              onClick={() =>
                void runAction("deprecate", async () => {
                  const res = await apiKbGovernance.deprecateFile(spaceSlug, {
                    path: relPath,
                    target_status: "deprecated",
                  });
                  return {
                    gov: res.governance,
                    tone: "warning",
                    text: res.approval_id
                      ? isZh
                        ? "已提交废弃审批请求"
                        : "Submitted deprecation approval"
                      : isZh
                        ? "文档已标记为废弃"
                        : "Document marked deprecated",
                  };
                })
              }
            >
              <Archive className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {isZh ? "标记废弃" : "Deprecate"}
            </ToneButton>
          )}
        </div>
      </div>

      {notice && (
        <ToneAlert
          tone={notice.tone}
          dismissible
          onDismiss={() => setNotice(null)}
          className="text-[length:var(--tone-text-xs)]"
        >
          {notice.text}
        </ToneAlert>
      )}
    </div>
  );
}
