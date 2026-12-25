import { apiKbGovernance, type KBDocGovernance } from "@/lib/api-kb-governance";
import type { TranslationKey } from "@/lib/locales/zh-CN";

export type DocGovernanceSignalKind =
  | "healthy_live"
  | "deprecated"
  | "in_review"
  | "draft"
  | "review_overdue"
  | "review_due_soon"
  | "restricted";

export type DocGovernanceAction = "publish" | "verify" | "deprecate";

export function resolveDocGovernanceSignal(gov: KBDocGovernance): DocGovernanceSignalKind {
  if (gov.lifecycle_status === "deprecated" || gov.lifecycle_status === "archived") {
    return "deprecated";
  }
  if (gov.lifecycle_status === "in_review") return "in_review";
  const hasUnpublished =
    typeof gov.candidate_version_no === "number" &&
    (typeof gov.published_version_no !== "number" ||
      gov.candidate_version_no > gov.published_version_no);
  if (gov.lifecycle_status === "draft" || hasUnpublished) return "draft";
  if (gov.review_state === "overdue") return "review_overdue";
  if (gov.review_state === "due_soon") return "review_due_soon";
  if (gov.acl_scope_id) return "restricted";
  return "healthy_live";
}

export async function executeGovernanceAction(
  action: DocGovernanceAction,
  spaceSlug: string,
  relPath: string,
): Promise<{ gov?: KBDocGovernance; tone: "info" | "warning"; textKey: TranslationKey }> {
  if (action === "publish") {
    const res = await apiKbGovernance.publishFile(spaceSlug, { path: relPath });
    return {
      gov: res.governance,
      tone: "info",
      textKey: res.direct_published ? "kbLiving.gov.publishedToast" : "kbLiving.gov.submittedToast",
    };
  }
  if (action === "verify") {
    const gov = await apiKbGovernance.verifyFile(spaceSlug, { path: relPath });
    return { gov, tone: "info", textKey: "kbLiving.gov.verifiedToast" };
  }
  const res = await apiKbGovernance.deprecateFile(spaceSlug, {
    path: relPath,
    target_status: "deprecated",
  });
  return {
    gov: res.governance,
    tone: "warning",
    textKey: res.approval_id
      ? "kbLiving.gov.deprecateSubmittedToast"
      : "kbLiving.gov.deprecatedToast",
  };
}

export const DOC_GOVERNANCE_SIGNAL_STYLE: Record<
  Exclude<DocGovernanceSignalKind, "healthy_live">,
  {
    badgeKey: TranslationKey;
    msgKey: TranslationKey;
    tone: "info" | "accent" | "warning" | "destructive";
    border: string;
  }
> = {
  draft: {
    badgeKey: "kbLiving.statusDraft",
    msgKey: "kbLiving.gov.draftNotice",
    tone: "info",
    border: "border-[var(--tone-border)]",
  },
  in_review: {
    badgeKey: "kbLiving.statusInReview",
    msgKey: "kbLiving.gov.inReviewNotice",
    tone: "accent",
    border: "border-[var(--tone-border)]",
  },
  deprecated: {
    badgeKey: "kbLiving.statusDeprecated",
    msgKey: "kbLiving.gov.deprecatedNotice",
    tone: "warning",
    border: "border-[var(--tone-warning-border)]",
  },
  review_overdue: {
    badgeKey: "kbLiving.health.overdueBadge",
    msgKey: "kbLiving.gov.overdueNotice",
    tone: "destructive",
    border: "border-[var(--tone-danger-border)]",
  },
  review_due_soon: {
    badgeKey: "kbLiving.health.dueSoonBadge",
    msgKey: "kbLiving.gov.dueSoonNotice",
    tone: "warning",
    border: "border-[var(--tone-warning-border)]",
  },
  restricted: {
    badgeKey: "kbLiving.gov.accessAction",
    msgKey: "kbLiving.gov.restrictedNotice",
    tone: "warning",
    border: "border-[var(--tone-warning-border)]",
  },
};
