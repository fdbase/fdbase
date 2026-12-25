import { Archive, CheckCircle2, History, Lock, MoreHorizontal, Send, Shield } from "lucide-react";
import { useEffect, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { apiKbGovernance, type KBDocGovernance } from "@/lib/api-kb-governance";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import {
  DOC_GOVERNANCE_SIGNAL_STYLE,
  executeGovernanceAction,
  resolveDocGovernanceSignal,
  type DocGovernanceAction,
  type DocGovernanceSignalKind,
} from "./doc-governance-signal";

export { resolveDocGovernanceSignal, type DocGovernanceSignalKind };

export interface DocGovernanceHeaderProps {
  spaceSlug: string;
  relPath: string;
  isZh: boolean;
  onOpenAcl?: (targetKind: "file" | "folder", targetPath: string) => void;
  onOpenVersions?: (relPath: string) => void;
  onGovernanceUpdated?: (gov: KBDocGovernance) => void;
}

const ICO = {
  className: "h-3.5 w-3.5",
  strokeWidth: TONE_ICON_STROKE,
  absoluteStrokeWidth: true,
} as const;

export function DocGovernanceHeader({
  spaceSlug,
  relPath,
  onOpenAcl,
  onOpenVersions,
  onGovernanceUpdated,
}: DocGovernanceHeaderProps) {
  const { t, toneLocale } = useI18n();
  const [gov, setGov] = useState<KBDocGovernance | null>(null);
  const [busy, setBusy] = useState<DocGovernanceAction | null>(null);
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

  const run = async (action: DocGovernanceAction) => {
    setBusy(action);
    setNotice(null);
    try {
      const res = await executeGovernanceAction(action, spaceSlug, relPath);
      if (res.gov) {
        setGov(res.gov);
        onGovernanceUpdated?.(res.gov);
      }
      setNotice({ tone: res.tone, text: t(res.textKey) });
    } catch (err) {
      setNotice({ tone: "destructive", text: formatHumanError(err, t).message });
    } finally {
      setBusy(null);
    }
  };

  if (!gov) return null;

  const signal = resolveDocGovernanceSignal(gov);
  const canPublish = signal === "draft" || signal === "deprecated";
  const disabled = busy !== null;

  const menuItems: ToneDropdownMenuItem[] = [
    {
      id: "verify",
      label: t("kbLiving.gov.verifyAction"),
      icon: <CheckCircle2 {...ICO} />,
      disabled,
      onSelect: () => void run("verify"),
    },
    ...(onOpenVersions
      ? [
          {
            id: "versions",
            label: t("kbLiving.gov.versionsAction"),
            icon: <History {...ICO} />,
            onSelect: () => onOpenVersions(relPath),
          },
        ]
      : []),
    ...(onOpenAcl
      ? [
          {
            id: "access",
            label: t("kbLiving.gov.accessAction"),
            icon: <Shield {...ICO} />,
            disabled,
            onSelect: () => onOpenAcl("file", relPath),
          },
        ]
      : []),
    ...(gov.lifecycle_status === "published"
      ? [
          { type: "separator" as const },
          {
            id: "deprecate",
            label: t("kbLiving.gov.deprecateAction"),
            destructive: true,
            icon: <Archive {...ICO} />,
            disabled,
            onSelect: () => void run("deprecate"),
          },
        ]
      : []),
  ];

  const moreMenu = (
    <ToneDropdownMenu
      items={menuItems}
      locale={toneLocale}
      align="end"
      trigger={
        <ToneButton
          variant="ghost"
          size="icon-sm"
          aria-label={t("kbLiving.gov.moreActions")}
          disabled={disabled}
          className="h-7 w-7 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
        >
          <MoreHorizontal {...ICO} />
        </ToneButton>
      }
    />
  );

  const alertNode = notice && (
    <ToneAlert
      tone={notice.tone}
      dismissible
      onDismiss={() => setNotice(null)}
      className="text-[length:var(--tone-text-xs)]"
    >
      {notice.text}
    </ToneAlert>
  );

  if (signal === "healthy_live") {
    return (
      <div data-slot="doc-governance-quiet" className="space-y-2">
        <div className="flex items-center justify-end">{moreMenu}</div>
        {alertNode}
      </div>
    );
  }

  const cfg = DOC_GOVERNANCE_SIGNAL_STYLE[signal];
  const lockIcon =
    signal === "restricted" ? (
      <Lock className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    ) : undefined;

  return (
    <div data-slot="doc-governance-signal" className="space-y-2">
      <div
        className={toneCn(
          "flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-subtle)] px-3 py-2",
          cfg.border,
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ToneBadge tone={cfg.tone} shape="pill" size="sm" icon={lockIcon}>
            {t(cfg.badgeKey)}
          </ToneBadge>
          <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
            {t(cfg.msgKey)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {canPublish && (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={busy === "publish"}
              disabled={disabled}
              onClick={() => void run("publish")}
            >
              <Send {...ICO} />
              {t("kbLiving.gov.publishAction")}
            </ToneButton>
          )}
          {(signal === "review_overdue" || signal === "review_due_soon") && (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={busy === "verify"}
              disabled={disabled}
              onClick={() => void run("verify")}
            >
              <CheckCircle2 {...ICO} />
              {t("kbLiving.gov.verifyAction")}
            </ToneButton>
          )}
          {moreMenu}
        </div>
      </div>
      {alertNode}
    </div>
  );
}
