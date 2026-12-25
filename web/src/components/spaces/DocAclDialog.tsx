import { Lock, Plus, Shield, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import {
  apiKbGovernance,
  type ACLEffect,
  type ACLMode,
  type ACLPermission,
  type ACLSubjectType,
  type ACLTargetKind,
  type KBACLEntry,
} from "@/lib/api-kb-governance";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";

export interface DocAclDialogProps {
  open: boolean;
  spaceSlug: string;
  targetKind: ACLTargetKind;
  targetPath: string;
  isZh: boolean;
  onClose: () => void;
  onSaved?: () => void;
}

export function DocAclDialog({
  open,
  spaceSlug,
  targetKind,
  targetPath,
  onClose,
  onSaved,
}: DocAclDialogProps) {
  const { toneLocale, t } = useI18n();
  const [mode, setMode] = useState<ACLMode>("inherit");
  const [entries, setEntries] = useState<KBACLEntry[]>([]);
  const [loadedKey, setLoadedKey] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [newSubjectType, setNewSubjectType] = useState<ACLSubjectType>("department");
  const [newSubjectId, setNewSubjectId] = useState("");
  const [newEffect, setNewEffect] = useState<ACLEffect>("allow");
  const [newPermission, setNewPermission] = useState<ACLPermission>("read");

  const currentKey =
    open && spaceSlug && targetPath ? `${spaceSlug}:${targetKind}:${targetPath}` : "";
  const loading = Boolean(currentKey) && loadedKey !== currentKey;

  useEffect(() => {
    if (!currentKey) return;
    const ctrl = new AbortController();
    let active = true;
    apiKbGovernance
      .listAclPolicies(
        spaceSlug,
        { target_kind: targetKind, target_path: targetPath },
        { signal: ctrl.signal },
      )
      .then((list) => {
        if (!active) return;
        const existing = list[0];
        if (existing) {
          setMode(existing.mode);
          setEntries(existing.entries ?? []);
        } else {
          setMode("inherit");
          setEntries([]);
        }
        setErrorMsg(null);
        setLoadedKey(currentKey);
      })
      .catch((err) => {
        if (!active || isAbortError(err)) return;
        setErrorMsg(formatHumanError(err, t).message);
        setLoadedKey(currentKey);
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [currentKey, spaceSlug, targetKind, targetPath, t]);

  const handleAddEntry = () => {
    const trimmed = newSubjectId.trim();
    if (!trimmed) return;
    const duplicate = entries.some(
      (e) =>
        e.subject_type === newSubjectType && e.subject_id.toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      setErrorMsg(t("spaces.acl.ruleForThisSubjectAlready"));
      return;
    }
    setEntries((prev) => [
      ...prev,
      {
        subject_type: newSubjectType,
        subject_id: trimmed,
        effect: newEffect,
        permission: newPermission,
      },
    ]);
    setNewSubjectId("");
    setErrorMsg(null);
  };

  const handleRemoveEntry = (idx: number) => {
    setEntries((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSave = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      await apiKbGovernance.upsertAclPolicy(spaceSlug, {
        target_kind: targetKind,
        target_path: targetPath,
        mode,
        entries: mode === "restricted" ? entries : [],
      });
      onSaved?.();
      onClose();
    } catch (err) {
      setErrorMsg(formatHumanError(err, t).message);
    } finally {
      setSaving(false);
    }
  };

  const handleResetInherit = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      await apiKbGovernance.deleteAclPolicy(spaceSlug, {
        target_kind: targetKind,
        target_path: targetPath,
      });
      setMode("inherit");
      setEntries([]);
      onSaved?.();
      onClose();
    } catch (err) {
      setErrorMsg(formatHumanError(err, t).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      closeDisabled={saving}
      title={t("spaces.acl.fineGrainedAccessControl")}
      description={targetPath}
      maxWidth="md"
      locale={toneLocale}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <ToneButton
            variant="ghost"
            size="sm"
            disabled={saving || loading}
            onClick={() => void handleResetInherit()}
          >
            {t("spaces.acl.resetToInherit")}
          </ToneButton>
          <div className="flex items-center gap-2">
            <ToneButton variant="secondary" size="sm" disabled={saving} onClick={onClose}>
              {t("spaces.acl.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={saving}
              disabled={loading}
              onClick={() => void handleSave()}
            >
              {t("spaces.acl.saveAccess")}
            </ToneButton>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {errorMsg && (
          <ToneAlert tone="destructive" dismissible onDismiss={() => setErrorMsg(null)}>
            {errorMsg}
          </ToneAlert>
        )}

        <div className="space-y-1.5">
          <ToneLabel>{t("spaces.acl.accessMode")}</ToneLabel>
          <ToneSelect
            value={mode}
            onValueChange={(val) => setMode(val as ACLMode)}
            disabled={loading || saving}
            options={[
              {
                value: "inherit",
                label: t("spaces.acl.inheritSpacePermissions"),
              },
              {
                value: "restricted",
                label: t("spaces.acl.restrictedAllowlistOnly"),
              },
            ]}
            locale={toneLocale}
          />
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("spaces.acl.strictIntersectionWithSpaceGrants")}
          </p>
        </div>

        {mode === "restricted" && (
          <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3">
            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
              <Lock className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("spaces.acl.subjectRules")}
            </div>

            {entries.length === 0 ? (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("spaces.acl.noSubjectRulesAddedYet")}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {entries.map((entry, idx) => (
                  <li
                    key={`${entry.subject_type}-${entry.subject_id}`}
                    className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)]"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ToneBadge
                        tone={entry.effect === "deny" ? "destructive" : "success"}
                        size="sm"
                      >
                        {entry.effect === "deny" ? t("spaces.acl.deny") : t("spaces.acl.allow")}
                      </ToneBadge>
                      <ToneBadge tone="neutral" size="sm" icon={null}>
                        {entry.subject_type === "department"
                          ? t("spaces.acl.dept")
                          : t("spaces.acl.user")}
                      </ToneBadge>
                      <span className="font-mono text-[var(--tone-ink)]">{entry.subject_id}</span>
                      <ToneBadge tone="info" size="sm" icon={null}>
                        {entry.permission}
                      </ToneBadge>
                    </div>
                    <ToneButton
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("spaces.acl.removeRule")}
                      onClick={() => handleRemoveEntry(idx)}
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </li>
                ))}
              </ul>
            )}

            <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
              <ToneSelect
                value={newSubjectType}
                onValueChange={(v) => setNewSubjectType(v as ACLSubjectType)}
                size="sm"
                options={[
                  { value: "department", label: t("spaces.acl.department") },
                  { value: "user", label: t("spaces.acl.user") },
                ]}
                locale={toneLocale}
              />
              <ToneInput
                value={newSubjectId}
                onChange={(e) => setNewSubjectId(e.target.value)}
                placeholder={t("spaces.acl.departmentOrUserId")}
                size="sm"
              />
              <ToneSelect
                value={newEffect}
                onValueChange={(v) => setNewEffect(v as ACLEffect)}
                size="sm"
                options={[
                  { value: "allow", label: t("spaces.acl.allow") },
                  { value: "deny", label: t("spaces.acl.deny2") },
                ]}
                locale={toneLocale}
              />
              <div className="flex items-center gap-1.5">
                <ToneSelect
                  value={newPermission}
                  onValueChange={(v) => setNewPermission(v as ACLPermission)}
                  size="sm"
                  className="flex-1"
                  options={[
                    { value: "read", label: t("spaces.acl.read") },
                    { value: "write", label: t("spaces.acl.write") },
                    { value: "admin", label: t("spaces.acl.admin") },
                  ]}
                  locale={toneLocale}
                />
                <ToneButton
                  variant="secondary"
                  size="sm"
                  disabled={!newSubjectId.trim() || saving}
                  onClick={handleAddEntry}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("spaces.acl.add")}
                </ToneButton>
              </div>
            </div>
          </div>
        )}

        {mode === "inherit" && (
          <div className="flex items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
            <Shield
              className="h-4 w-4 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{t("spaces.acl.currentlyInheritsVisibilityFromParent")}</span>
          </div>
        )}
      </div>
    </ToneDialog>
  );
}
