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
  isZh,
  onClose,
  onSaved,
}: DocAclDialogProps) {
  const { t } = useI18n();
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
      setErrorMsg(isZh ? "该主体规则已存在" : "Rule for this subject already exists");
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
      title={isZh ? "细粒度访问权限" : "Fine-Grained Access Control"}
      description={targetPath}
      maxWidth="md"
      locale={isZh ? "zh" : "en"}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <ToneButton
            variant="ghost"
            size="sm"
            disabled={saving || loading}
            onClick={() => void handleResetInherit()}
          >
            {isZh ? "恢复空间继承" : "Reset to Inherit"}
          </ToneButton>
          <div className="flex items-center gap-2">
            <ToneButton variant="secondary" size="sm" disabled={saving} onClick={onClose}>
              {isZh ? "取消" : "Cancel"}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={saving}
              disabled={loading}
              onClick={() => void handleSave()}
            >
              {isZh ? "保存权限" : "Save Access"}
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
          <ToneLabel>{isZh ? "访问模式" : "Access Mode"}</ToneLabel>
          <ToneSelect
            value={mode}
            onValueChange={(val) => setMode(val as ACLMode)}
            disabled={loading || saving}
            options={[
              {
                value: "inherit",
                label: isZh
                  ? "继承空间权限（全空间成员按空间授权访问）"
                  : "Inherit space permissions",
              },
              {
                value: "restricted",
                label: isZh ? "受限白名单（仅指定部门/成员可见）" : "Restricted allowlist only",
              },
            ]}
            locale={isZh ? "zh" : "en"}
          />
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {isZh
              ? "采用严格交集规则：不能放大空间授权；受限文档在公开频道 @AI 时默认零泄密隐藏。"
              : "Strict intersection with space grants. Restricted docs stay hidden from public channel @AI queries."}
          </p>
        </div>

        {mode === "restricted" && (
          <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3">
            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
              <Lock className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {isZh ? "主体权限规则" : "Subject Rules"}
            </div>

            {entries.length === 0 ? (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {isZh
                  ? "暂未添加白名单主体（保存后除显式授权主体外均不可访问）。"
                  : "No subject rules added yet."}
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
                        {entry.effect === "deny"
                          ? isZh
                            ? "拒绝"
                            : "Deny"
                          : isZh
                            ? "允许"
                            : "Allow"}
                      </ToneBadge>
                      <ToneBadge tone="neutral" size="sm" icon={null}>
                        {entry.subject_type === "department"
                          ? isZh
                            ? "部门"
                            : "Dept"
                          : isZh
                            ? "成员"
                            : "User"}
                      </ToneBadge>
                      <span className="font-mono text-[var(--tone-ink)]">{entry.subject_id}</span>
                      <ToneBadge tone="info" size="sm" icon={null}>
                        {entry.permission}
                      </ToneBadge>
                    </div>
                    <ToneButton
                      variant="ghost"
                      size="icon-xs"
                      aria-label={isZh ? "移除规则" : "Remove rule"}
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
                  { value: "department", label: isZh ? "部门" : "Department" },
                  { value: "user", label: isZh ? "成员" : "User" },
                ]}
                locale={isZh ? "zh" : "en"}
              />
              <ToneInput
                value={newSubjectId}
                onChange={(e) => setNewSubjectId(e.target.value)}
                placeholder={isZh ? "输入部门或成员 ID" : "Department or user ID"}
                size="sm"
              />
              <ToneSelect
                value={newEffect}
                onValueChange={(v) => setNewEffect(v as ACLEffect)}
                size="sm"
                options={[
                  { value: "allow", label: isZh ? "允许" : "Allow" },
                  { value: "deny", label: isZh ? "显式拒绝" : "Deny" },
                ]}
                locale={isZh ? "zh" : "en"}
              />
              <div className="flex items-center gap-1.5">
                <ToneSelect
                  value={newPermission}
                  onValueChange={(v) => setNewPermission(v as ACLPermission)}
                  size="sm"
                  className="flex-1"
                  options={[
                    { value: "read", label: isZh ? "只读" : "Read" },
                    { value: "write", label: isZh ? "编辑" : "Write" },
                    { value: "admin", label: isZh ? "管理" : "Admin" },
                  ]}
                  locale={isZh ? "zh" : "en"}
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
                  {isZh ? "添加" : "Add"}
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
            <span>
              {isZh
                ? "当前沿用上级目录与知识空间的默认可见范围。"
                : "Currently inherits visibility from parent folders and space grants."}
            </span>
          </div>
        )}
      </div>
    </ToneDialog>
  );
}
