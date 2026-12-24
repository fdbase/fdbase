import {
  KeyRound,
  Laptop,
  LogOut,
  Monitor,
  Plus,
  Search,
  ShieldAlert,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { type KeyboardEvent, Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { apiOps, type OrgUserItem, type SpaceGrantItem, useOpsT } from "@/lib/api-ops";
import { apiSettingsOps, formatRoleLabel, type OrgSessionItem } from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { AuthMeResponse, SpaceSummary } from "@/types";

const LazySettingsOidcSection = lazy(() =>
  import("@/components/SettingsOidcSection").then((mod) => ({
    default: mod.SettingsOidcSection,
  })),
);

export interface SettingsTeamTabProps {
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  spaces?: SpaceSummary[];
  refreshTick?: number;
}

export function SettingsTeamTab({
  auth,
  authDisabled,
  spaces: sharedSpaces,
  refreshTick = 0,
}: SettingsTeamTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const isOwner = authDisabled || auth?.user.role === "owner";

  const [orgUsers, setOrgUsers] = useState<OrgUserItem[]>([]);
  const [fetchedOrgSpaces, setFetchedOrgSpaces] = useState<SpaceSummary[]>([]);
  const orgSpaces = sharedSpaces ?? fetchedOrgSpaces;
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const effectiveRefreshTick = refreshTick + localRefreshTick;
  const [loadedTick, setLoadedTick] = useState(-1);
  const teamLoading = loadedTick !== effectiveRefreshTick;
  const [teamLoadError, setTeamLoadError] = useState<string | null>(null);

  // Member search & filters
  const [memberSearch, setMemberSearch] = useState("");
  const [memberRoleFilter, setMemberRoleFilter] = useState("all");

  // Space grants
  const [selectedGrantSpace, setSelectedGrantSpace] = useState("");
  const [spaceGrants, setSpaceGrants] = useState<SpaceGrantItem[]>([]);
  const [grantUserId, setGrantUserId] = useState("");
  const [grantPermission, setGrantPermission] = useState<"read" | "write" | "admin">("write");
  const [savingGrant, setSavingGrant] = useState(false);
  const [revokeGrantTarget, setRevokeGrantTarget] = useState<SpaceGrantItem | null>(null);
  const [revokingGrant, setRevokingGrant] = useState(false);

  // Add Member Dialog
  const [userDialogOpen, setUserDialogOpen] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [userFormError, setUserFormError] = useState<string | null>(null);
  const [newUsername, setNewUsername] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newUserRole, setNewUserRole] = useState("member");

  // Role Change
  const [roleChangeTarget, setRoleChangeTarget] = useState<{
    user: OrgUserItem;
    nextRole: "owner" | "admin" | "fde" | "member";
  } | null>(null);
  const [updatingRole, setUpdatingRole] = useState(false);

  // Member Active Sessions Drawer/Dialog
  const [sessionsUser, setSessionsUser] = useState<OrgUserItem | null>(null);
  const [userSessions, setUserSessions] = useState<OrgSessionItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [revokingAllSessions, setRevokingAllSessions] = useState(false);

  // Disable / Enable / Reset Password
  const [disableUserTarget, setDisableUserTarget] = useState<OrgUserItem | null>(null);
  const [disablingUser, setDisablingUser] = useState(false);
  const [enablingUserId, setEnablingUserId] = useState<string | null>(null);
  const [resetPwTarget, setResetPwTarget] = useState<OrgUserItem | null>(null);
  const [resetPwInput, setResetPwInput] = useState("");
  const [resetPwRequireChange, setResetPwRequireChange] = useState(true);
  const [resettingPw, setResettingPw] = useState(false);
  const [resetPwError, setResetPwError] = useState<string | null>(null);
  const [resetTempPassword, setResetTempPassword] = useState<{
    username: string;
    password: string;
  } | null>(null);

  const roleOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "admin", label: formatRoleLabel("admin", isZh) },
      { value: "fde", label: formatRoleLabel("fde", isZh) },
      { value: "member", label: formatRoleLabel("member", isZh) },
    ],
    [isZh],
  );

  const editableRoleOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      isOwner
        ? [{ value: "owner", label: formatRoleLabel("owner", isZh) }, ...roleOptions]
        : roleOptions,
    [isOwner, isZh, roleOptions],
  );

  const roleFilterOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全部角色" : "All Roles" },
      { value: "owner", label: formatRoleLabel("owner", isZh) },
      { value: "admin", label: formatRoleLabel("admin", isZh) },
      { value: "fde", label: formatRoleLabel("fde", isZh) },
      { value: "member", label: formatRoleLabel("member", isZh) },
      { value: "disabled", label: isZh ? "已停用" : "Disabled" },
    ],
    [isZh],
  );

  const grantPermissionOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "read", label: tOps("ops.settings.grants.perm.read") },
      { value: "write", label: tOps("ops.settings.grants.perm.write") },
      { value: "admin", label: tOps("ops.settings.grants.perm.admin") },
    ],
    [tOps],
  );

  const grantSpaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => orgSpaces.map((sp) => ({ value: sp.slug, label: `${sp.name} (${sp.slug})` })),
    [orgSpaces],
  );

  const grantUserOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      orgUsers
        .filter((u) => u.status !== "disabled")
        .map((u) => ({
          value: u.id,
          label: u.display_name ? `${u.display_name} (@${u.username})` : `@${u.username}`,
        })),
    [orgUsers],
  );

  const filteredUsers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    return orgUsers.filter((u) => {
      if (memberRoleFilter === "disabled") {
        if (u.status !== "disabled") return false;
      } else if (memberRoleFilter !== "all" && u.role !== memberRoleFilter) {
        return false;
      }
      if (!q) return true;
      return (
        u.username.toLowerCase().includes(q) ||
        (u.display_name || "").toLowerCase().includes(q) ||
        (u.email || "").toLowerCase().includes(q)
      );
    });
  }, [memberRoleFilter, memberSearch, orgUsers]);

  useEffect(() => {
    let active = true;
    const tick = effectiveRefreshTick;
    const spacesPromise =
      sharedSpaces !== undefined
        ? Promise.resolve(sharedSpaces)
        : api.listSpaces().then((res) => (Array.isArray(res) ? res : (res.items ?? [])));
    void Promise.allSettled([apiOps.listUsers(), spacesPromise])
      .then(([usersRes, spacesRes]) => {
        if (!active) return;
        const usersList = usersRes.status === "fulfilled" ? usersRes.value : [];
        const spacesList = spacesRes.status === "fulfilled" ? spacesRes.value : [];
        if (usersRes.status === "rejected" || spacesRes.status === "rejected") {
          const reason =
            usersRes.status === "rejected"
              ? usersRes.reason
              : spacesRes.status === "rejected"
                ? spacesRes.reason
                : null;
          setTeamLoadError(formatHumanError(reason, tRef.current, "settings.loadFailed").message);
        } else {
          setTeamLoadError(null);
        }
        setOrgUsers(usersList);
        if (sharedSpaces === undefined) {
          setFetchedOrgSpaces(spacesList);
        }
        setSelectedGrantSpace((prev) => prev || spacesList[0]?.slug || "");
        const firstActiveUser = usersList.find((u) => u.status !== "disabled");
        setGrantUserId((prev) =>
          prev && usersList.some((u) => u.id === prev && u.status !== "disabled")
            ? prev
            : firstActiveUser?.id || "",
        );
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [sharedSpaces, effectiveRefreshTick]);

  useEffect(() => {
    if (!selectedGrantSpace) return;
    let active = true;
    apiOps
      .listSpaceGrants(selectedGrantSpace)
      .then((list) => {
        if (active) setSpaceGrants(list);
      })
      .catch((err) => {
        if (active) {
          setSpaceGrants([]);
          setTeamLoadError(formatHumanError(err, tRef.current, "settings.loadFailed").message);
        }
      });
    return () => {
      active = false;
    };
  }, [selectedGrantSpace, effectiveRefreshTick]);

  async function openMemberSessions(user: OrgUserItem) {
    setSessionsUser(user);
    setUserSessions([]);
    setSessionsLoading(true);
    try {
      const list = await apiSettingsOps.listUserSessions(user.id);
      setUserSessions(list);
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.loadFailed").message);
    } finally {
      setSessionsLoading(false);
    }
  }

  async function handleRevokeSingleMemberSession(sessionId: string) {
    if (revokingSessionId) return;
    setRevokingSessionId(sessionId);
    try {
      await api.revokeSession(sessionId);
      setUserSessions((prev) => prev.filter((s) => s.id !== sessionId));
      toneToast.success(isZh ? "已强制踢出该会话" : "Session revoked");
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.deleteFailed").message);
    } finally {
      setRevokingSessionId(null);
    }
  }

  async function handleRevokeAllMemberSessions() {
    if (!sessionsUser || revokingAllSessions) return;
    setRevokingAllSessions(true);
    try {
      const res = await apiSettingsOps.revokeAllUserSessions(sessionsUser.id, false);
      setUserSessions([]);
      toneToast.success(
        isZh
          ? `已下线 @${sessionsUser.username} 的 ${res.revoked_sessions} 个活跃会话`
          : `Revoked ${res.revoked_sessions} session(s) for @${sessionsUser.username}`,
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.deleteFailed").message);
    } finally {
      setRevokingAllSessions(false);
    }
  }

  async function handleConfirmRoleChange() {
    if (!roleChangeTarget || updatingRole) return;
    const { user, nextRole } = roleChangeTarget;
    setUpdatingRole(true);
    try {
      await apiSettingsOps.updateUserRole(user.id, nextRole);
      setOrgUsers((prev) => prev.map((u) => (u.id === user.id ? { ...u, role: nextRole } : u)));
      setRoleChangeTarget(null);
      toneToast.success(
        isZh
          ? `已将 @${user.username} 角色调整为「${formatRoleLabel(nextRole, true)}」`
          : `Updated @${user.username} role to ${formatRoleLabel(nextRole, false)}`,
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.saveFailed").message);
      setRoleChangeTarget(null);
    } finally {
      setUpdatingRole(false);
    }
  }

  async function handleCreateUser() {
    if (creatingUser) return;
    if (!newUsername.trim() || !newPassword.trim()) {
      setUserFormError(tOps("ops.settings.team.requiredError"));
      return;
    }
    if (newPassword.length < 8) {
      setUserFormError(t("setup.error.passwordLength"));
      return;
    }
    const trimmedEmail = newEmail.trim();
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setUserFormError(tOps("ops.settings.team.invalidEmail"));
      return;
    }
    setCreatingUser(true);
    setUserFormError(null);
    try {
      const created = await apiOps.createUser({
        username: newUsername.trim(),
        password: newPassword,
        role: newUserRole,
        display_name: newDisplayName.trim() || undefined,
        email: newEmail.trim() || undefined,
      });
      setOrgUsers((prev) => [created, ...prev]);
      setUserDialogOpen(false);
      setNewUsername("");
      setNewDisplayName("");
      setNewEmail("");
      setNewPassword("");
      toneToast.success(tOps("ops.settings.team.userCreatedToast", { username: created.username }));
    } catch (err) {
      setUserFormError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setCreatingUser(false);
    }
  }

  async function handleDisableUser() {
    if (!disableUserTarget || disablingUser) return;
    const target = disableUserTarget;
    setDisablingUser(true);
    try {
      const updated = await apiOps.disableUser(target.id);
      setOrgUsers((prev) =>
        prev.map((u) => (u.id === target.id ? { ...u, ...updated, status: "disabled" } : u)),
      );
      setDisableUserTarget(null);
      toneToast.success(tOps("ops.settings.team.userDisabledToast", { username: target.username }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.saveFailed").message);
      setDisableUserTarget(null);
    } finally {
      setDisablingUser(false);
    }
  }

  async function handleEnableUser(target: OrgUserItem) {
    if (enablingUserId) return;
    setEnablingUserId(target.id);
    try {
      const updated = await apiOps.enableUser(target.id);
      setOrgUsers((prev) =>
        prev.map((u) => (u.id === target.id ? { ...u, ...updated, status: "active" } : u)),
      );
      toneToast.success(tOps("ops.settings.team.userEnabledToast", { username: target.username }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setEnablingUserId(null);
    }
  }

  async function handleResetUserPassword() {
    if (!resetPwTarget || resettingPw) return;
    const target = resetPwTarget;
    const trimmed = resetPwInput.trim();
    if (trimmed && trimmed.length < 8) {
      setResetPwError(t("setup.error.passwordLength"));
      return;
    }
    setResettingPw(true);
    setResetPwError(null);
    try {
      const res = await apiOps.adminResetUserPassword(target.id, {
        ...(trimmed ? { new_password: trimmed } : {}),
        require_change: resetPwRequireChange,
      });
      setResetPwTarget(null);
      setResetPwInput("");
      if (res.temporary_password) {
        setResetTempPassword({ username: target.username, password: res.temporary_password });
      }
      toneToast.success(tOps("ops.settings.team.resetPasswordDone", { username: target.username }));
    } catch (err) {
      setResetPwError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setResettingPw(false);
    }
  }

  async function handleUpsertSpaceGrant() {
    if (!selectedGrantSpace || !grantUserId || savingGrant) return;
    setSavingGrant(true);
    try {
      const saved = await apiOps.upsertSpaceGrant(selectedGrantSpace, {
        subject_type: "user",
        subject_id: grantUserId,
        permission: grantPermission,
      });
      setSpaceGrants((prev) => {
        const exists = prev.some((g) => g.subject_id === saved.subject_id);
        return exists
          ? prev.map((g) => (g.subject_id === saved.subject_id ? saved : g))
          : [saved, ...prev];
      });
      toneToast.success(tOps("ops.settings.grants.savedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setSavingGrant(false);
    }
  }

  async function handleConfirmRevokeGrant() {
    if (!revokeGrantTarget || !selectedGrantSpace || revokingGrant) return;
    const target = revokeGrantTarget;
    setRevokingGrant(true);
    try {
      await apiSettingsOps.deleteSpaceGrant(
        selectedGrantSpace,
        target.subject_type,
        target.subject_id,
      );
      setSpaceGrants((prev) => prev.filter((g) => g.id !== target.id));
      setRevokeGrantTarget(null);
      toneToast.success(isZh ? "已撤销空间访问授权" : "Space grant revoked");
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.deleteFailed").message);
      setRevokeGrantTarget(null);
    } finally {
      setRevokingGrant(false);
    }
  }

  function handleUserDialogKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !isImeComposing(e)) {
      e.preventDefault();
      void handleCreateUser();
    }
  }

  function handleResetPwKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !isImeComposing(e)) {
      e.preventDefault();
      void handleResetUserPassword();
    }
  }

  const dateLocale = isZh ? "zh-CN" : "en-US";
  const formatTs = (iso?: string) => {
    if (!iso) return "";
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? new Date(ms).toLocaleString(dateLocale) : iso;
  };

  return (
    <div className="min-w-0 space-y-6">
      {teamLoadError && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "加载团队成员失败" : "Failed to load team"}
          dismissible
          onDismiss={() => setTeamLoadError(null)}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => setLocalRefreshTick((n) => n + 1)}
            >
              {tOps("ops.settings.ops.retryBtn")}
            </ToneButton>
          }
        >
          {teamLoadError}
        </ToneAlert>
      )}

      {resetTempPassword && (
        <ToneCallout
          tone="success"
          title={`${tOps("ops.settings.team.tempPasswordBanner")} · @${resetTempPassword.username}`}
          action={
            <ToneButton variant="ghost" size="xs" onClick={() => setResetTempPassword(null)}>
              {t("common.close")}
            </ToneButton>
          }
          locale={toneLocale}
        >
          <div className="mt-1.5 flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              {resetTempPassword.password}
            </code>
            <div className="shrink-0">
              <ToneCopyButton
                value={resetTempPassword.password}
                label={t("settings.ops.copy")}
                copiedLabel={t("settings.ops.copied")}
                size="sm"
                locale={toneLocale}
              />
            </div>
          </div>
        </ToneCallout>
      )}

      {/* 1. Organization Members, Roles & Active Sessions */}
      <ToneSettingsSection
        title={tOps("ops.settings.team.usersTitle")}
        status={
          <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {filteredUsers.length} / {orgUsers.length}
          </span>
        }
        contentClassName="p-0"
        footer={
          <div className="flex w-full justify-end">
            <ToneButton
              variant="primary"
              size="sm"
              onClick={() => {
                setUserFormError(null);
                setNewUsername("");
                setNewDisplayName("");
                setNewEmail("");
                setNewPassword("");
                setNewUserRole("member");
                setUserDialogOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {tOps("ops.settings.team.addUser")}
            </ToneButton>
          </div>
        }
      >
        {/* Search + Role Filter Bar */}
        <div className="grid gap-2.5 border-b border-[var(--tone-border-subtle)] px-4 py-3 sm:grid-cols-12">
          <div className="sm:col-span-8">
            <ToneInputGroup size="sm">
              <ToneInputGroupAddon align="inline-start">
                <Search
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneInputGroupAddon>
              <ToneInput
                size="sm"
                value={memberSearch}
                onChange={(e) => setMemberSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !isImeComposing(e) && memberSearch) {
                    e.preventDefault();
                    setMemberSearch("");
                  }
                }}
                placeholder={
                  isZh
                    ? "按姓名、账号或邮箱搜索成员…"
                    : "Search members by name, username, or email…"
                }
                aria-label={isZh ? "搜索成员" : "Search members"}
              />
              {memberSearch && (
                <ToneInputGroupAddon align="inline-end">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="h-6 w-6"
                    aria-label={isZh ? "清除搜索" : "Clear search"}
                    onClick={() => setMemberSearch("")}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </ToneInputGroupAddon>
              )}
            </ToneInputGroup>
          </div>
          <div className="sm:col-span-4">
            <ToneSelect
              size="sm"
              value={memberRoleFilter}
              onValueChange={setMemberRoleFilter}
              options={roleFilterOptions}
              aria-label={isZh ? "按角色筛选" : "Filter by role"}
            />
          </div>
        </div>

        {teamLoading && orgUsers.length === 0 ? (
          <div className="space-y-2.5 p-5">
            {[0, 1, 2].map((idx) => (
              <ToneSkeleton key={idx} variant="text" className="h-10 w-full" />
            ))}
          </div>
        ) : filteredUsers.length === 0 ? (
          <p className="px-5 py-5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {orgUsers.length === 0
              ? tOps("ops.settings.team.empty")
              : isZh
                ? "没有匹配的成员"
                : "No matching members"}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {filteredUsers.map((u) => {
              const isSelf = auth?.user.id === u.id;
              const isDisabled = u.status === "disabled";
              const canManage = !isSelf && (u.role !== "owner" || isOwner);
              const displayName = u.display_name || u.username;
              return (
                <div
                  key={u.id}
                  className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <ToneAvatar name={displayName} seed={u.username} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                          {displayName}
                        </span>
                        <span className="font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                          @{u.username}
                        </span>
                        <ToneBadge tone={u.role === "owner" ? "info" : "neutral"}>
                          {formatRoleLabel(u.role, isZh)}
                        </ToneBadge>
                        {isDisabled && <ToneBadge tone="warning">{t("common.disabled")}</ToneBadge>}
                      </div>
                      {u.email && (
                        <div className="mt-0.5 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {u.email}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {canManage && !isDisabled && (
                      <div className="w-[116px]">
                        <ToneSelect
                          size="sm"
                          value={u.role}
                          onValueChange={(nextRole) => {
                            if (nextRole !== u.role) {
                              setRoleChangeTarget({
                                user: u,
                                nextRole: nextRole as "owner" | "admin" | "fde" | "member",
                              });
                            }
                          }}
                          options={editableRoleOptions}
                          aria-label={`${isZh ? "调整角色" : "Change role"} ${displayName}`}
                        />
                      </div>
                    )}
                    {!isDisabled && (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        onClick={() => void openMemberSessions(u)}
                      >
                        <Monitor
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {isZh ? "会话" : "Sessions"}
                      </ToneButton>
                    )}
                    {canManage && !isDisabled && (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setResetPwError(null);
                          setResetPwInput("");
                          setResetPwRequireChange(true);
                          setResetPwTarget(u);
                        }}
                      >
                        <KeyRound
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {tOps("ops.settings.team.resetPasswordBtn")}
                      </ToneButton>
                    )}
                    {canManage &&
                      (isDisabled ? (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          loading={enablingUserId === u.id}
                          onClick={() => void handleEnableUser(u)}
                        >
                          {tOps("ops.settings.team.enableBtn")}
                        </ToneButton>
                      ) : (
                        <ToneButton
                          variant="ghost"
                          size="xs"
                          aria-label={`${tOps("ops.settings.team.disableBtn")} ${displayName}`}
                          className="text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                          onClick={() => setDisableUserTarget(u)}
                        >
                          {tOps("ops.settings.team.disableBtn")}
                        </ToneButton>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </ToneSettingsSection>

      {/* 2. Space RBAC Grants (with Revoke) */}
      <ToneSettingsSection title={tOps("ops.settings.grants.title")} bordered>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
            <ToneField
              controlId="grant-space"
              label={tOps("ops.settings.grants.space")}
              className="sm:col-span-4"
            >
              <ToneSelect
                id="grant-space"
                size="sm"
                value={selectedGrantSpace}
                onValueChange={setSelectedGrantSpace}
                options={grantSpaceOptions}
                aria-label={tOps("ops.settings.grants.space")}
              />
            </ToneField>
            <ToneField
              controlId="grant-user"
              label={tOps("ops.settings.grants.user")}
              className="sm:col-span-4"
            >
              <ToneSelect
                id="grant-user"
                size="sm"
                value={grantUserId}
                onValueChange={setGrantUserId}
                options={grantUserOptions}
                aria-label={tOps("ops.settings.grants.user")}
              />
            </ToneField>
            <ToneField
              controlId="grant-perm"
              label={tOps("ops.settings.grants.permission")}
              className="sm:col-span-2"
            >
              <ToneSelect
                id="grant-perm"
                size="sm"
                value={grantPermission}
                onValueChange={(v) => setGrantPermission(v as "read" | "write" | "admin")}
                options={grantPermissionOptions}
                aria-label={tOps("ops.settings.grants.permission")}
              />
            </ToneField>
            <div className="sm:col-span-2">
              <ToneButton
                variant="secondary"
                size="sm"
                className="w-full"
                loading={savingGrant}
                disabled={!selectedGrantSpace || !grantUserId}
                onClick={() => void handleUpsertSpaceGrant()}
              >
                {tOps("ops.settings.grants.saveBtn")}
              </ToneButton>
            </div>
          </div>

          {spaceGrants.length === 0 ? (
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {tOps("ops.settings.grants.empty")}
            </p>
          ) : (
            <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
              {spaceGrants.map((g) => {
                const matchedUser = orgUsers.find((u) => u.id === g.subject_id);
                const permLabel =
                  g.permission === "admin"
                    ? tOps("ops.settings.grants.perm.admin")
                    : g.permission === "write"
                      ? tOps("ops.settings.grants.perm.write")
                      : tOps("ops.settings.grants.perm.read");
                return (
                  <ToneListCell
                    key={g.id}
                    showChevron={false}
                    wrap
                    title={
                      <span className="font-mono text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]">
                        {matchedUser
                          ? `${matchedUser.display_name || matchedUser.username} (@${matchedUser.username})`
                          : `${g.subject_type}:${g.subject_id}`}
                      </span>
                    }
                    trailing={
                      <span className="inline-flex items-center gap-2">
                        <ToneBadge tone={g.permission === "admin" ? "info" : "neutral"}>
                          {permLabel}
                        </ToneBadge>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isZh ? "撤销空间授权" : "Revoke space grant"}
                          className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                          onClick={() => setRevokeGrantTarget(g)}
                        >
                          <Trash2
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </span>
                    }
                    className="min-h-[44px] px-0 py-2"
                  />
                );
              })}
            </div>
          )}
        </div>
      </ToneSettingsSection>

      {/* 3. Enterprise OIDC SSO */}
      <Suspense
        fallback={
          <div className="flex min-h-[120px] items-center justify-center">
            <ToneSpinner size="sm" label={t("common.loading")} />
          </div>
        }
      >
        <LazySettingsOidcSection refreshTick={effectiveRefreshTick} />
      </Suspense>

      {/* Member Active Sessions Dialog */}
      <ToneDialog
        open={sessionsUser !== null}
        onClose={() => {
          if (!revokingAllSessions) setSessionsUser(null);
        }}
        title={
          sessionsUser
            ? `${isZh ? "活跃会话管理" : "Active Sessions"} · @${sessionsUser.username}`
            : ""
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            {sessionsUser && userSessions.length > 0 && sessionsUser.id !== auth?.user.id && (
              <ToneButton
                variant="destructive"
                size="sm"
                loading={revokingAllSessions}
                onClick={() => void handleRevokeAllMemberSessions()}
              >
                <ShieldAlert
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "强制全部下线" : "Revoke All Sessions"}
              </ToneButton>
            )}
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={revokingAllSessions}
              onClick={() => setSessionsUser(null)}
            >
              {t("common.close")}
            </ToneButton>
          </>
        }
      >
        {sessionsLoading ? (
          <div className="space-y-2 py-4">
            <ToneSkeleton variant="text" className="h-10 w-full" />
            <ToneSkeleton variant="text" className="h-10 w-full" />
          </div>
        ) : userSessions.length === 0 ? (
          <p className="py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {isZh
              ? "该成员当前没有活跃登录会话。"
              : "No active interactive sessions for this member."}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {userSessions.map((s) => {
              const Icon =
                s.client_kind === "desktop"
                  ? Laptop
                  : s.client_kind === "mobile"
                    ? Smartphone
                    : Monitor;
              return (
                <ToneListCell
                  key={s.id}
                  showChevron={false}
                  wrap
                  className="px-0 py-2.5"
                  leadingIcon={
                    <Icon
                      className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                        {s.client_label || s.user_agent || "Session"}
                      </span>
                      {s.current && (
                        <ToneBadge tone="success">{isZh ? "当前会话" : "Current"}</ToneBadge>
                      )}
                    </span>
                  }
                  description={
                    <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)]">
                      {[s.ip_addr, formatTs(s.last_seen_at || s.created_at)]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  }
                  trailing={
                    !s.current ? (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        loading={revokingSessionId === s.id}
                        className="text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                        onClick={() => void handleRevokeSingleMemberSession(s.id)}
                      >
                        <LogOut
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {isZh ? "踢出" : "Revoke"}
                      </ToneButton>
                    ) : undefined
                  }
                />
              );
            })}
          </div>
        )}
      </ToneDialog>

      {/* Role Change Confirm */}
      <ToneConfirmDialog
        open={roleChangeTarget !== null}
        onClose={() => {
          if (!updatingRole) setRoleChangeTarget(null);
        }}
        onConfirm={() => void handleConfirmRoleChange()}
        title={isZh ? "确认变更成员角色" : "Confirm Role Change"}
        message={
          roleChangeTarget
            ? isZh
              ? `确定将 @${roleChangeTarget.user.username} 的角色由「${formatRoleLabel(roleChangeTarget.user.role, true)}」变更为「${formatRoleLabel(roleChangeTarget.nextRole, true)}」？该变更将立即生效并记录审计日志。`
              : `Change @${roleChangeTarget.user.username} from ${formatRoleLabel(roleChangeTarget.user.role, false)} to ${formatRoleLabel(roleChangeTarget.nextRole, false)}? This takes effect immediately and is audited.`
            : undefined
        }
        confirmLabel={isZh ? "确认变更" : "Update Role"}
        cancelLabel={t("common.cancel")}
        loading={updatingRole}
        locale={toneLocale}
      />

      {/* Revoke Space Grant Confirm */}
      <ToneConfirmDialog
        open={revokeGrantTarget !== null}
        onClose={() => {
          if (!revokingGrant) setRevokeGrantTarget(null);
        }}
        onConfirm={() => void handleConfirmRevokeGrant()}
        title={isZh ? "撤销空间访问授权" : "Revoke Space Grant"}
        message={
          isZh
            ? `确定撤销该主体对空间「${selectedGrantSpace}」的访问权限？`
            : `Revoke this subject's access grant on space "${selectedGrantSpace}"?`
        }
        confirmLabel={isZh ? "撤销授权" : "Revoke"}
        cancelLabel={t("common.cancel")}
        destructive
        loading={revokingGrant}
        locale={toneLocale}
      />

      {/* Add Org User Dialog */}
      <ToneDialog
        open={userDialogOpen}
        onClose={() => {
          if (!creatingUser) setUserDialogOpen(false);
        }}
        closeDisabled={creatingUser}
        title={tOps("ops.settings.team.addUser")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingUser}
              onClick={() => setUserDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingUser}
              onClick={() => void handleCreateUser()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {userFormError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "创建成员失败" : "Unable to create user"}
              dismissible
              onDismiss={() => setUserFormError(null)}
            >
              {userFormError}
            </ToneAlert>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <ToneField
              controlId="new-user-username"
              label={tOps("ops.settings.team.username")}
              required
            >
              <ToneInput
                id="new-user-username"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                onKeyDown={handleUserDialogKeyDown}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="new-user-role" label={tOps("ops.settings.team.role")}>
              <ToneSelect
                id="new-user-role"
                value={newUserRole}
                onValueChange={setNewUserRole}
                options={roleOptions}
                aria-label={tOps("ops.settings.team.role")}
              />
            </ToneField>
          </div>
          <ToneField
            controlId="new-user-display"
            label={tOps("ops.settings.team.displayName")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="new-user-display"
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              onKeyDown={handleUserDialogKeyDown}
            />
          </ToneField>
          <ToneField
            controlId="new-user-email"
            label={tOps("ops.settings.team.email")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="new-user-email"
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              onKeyDown={handleUserDialogKeyDown}
            />
          </ToneField>
          <ToneField controlId="new-user-pass" label={tOps("ops.settings.team.password")} required>
            <ToneInput
              id="new-user-pass"
              type="password"
              togglePassword
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              onKeyDown={handleUserDialogKeyDown}
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Admin Reset Member Password Dialog */}
      <ToneDialog
        open={resetPwTarget !== null}
        onClose={() => {
          if (!resettingPw) setResetPwTarget(null);
        }}
        closeDisabled={resettingPw}
        title={
          resetPwTarget
            ? `${tOps("ops.settings.team.resetPasswordTitle")} · @${resetPwTarget.username}`
            : tOps("ops.settings.team.resetPasswordTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={resettingPw}
              onClick={() => setResetPwTarget(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={resettingPw}
              onClick={() => void handleResetUserPassword()}
            >
              {tOps("ops.settings.team.resetPasswordBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {resetPwError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "重置密码失败" : "Unable to reset password"}
              dismissible
              onDismiss={() => setResetPwError(null)}
            >
              {resetPwError}
            </ToneAlert>
          )}
          <ToneField
            controlId="admin-reset-pw"
            label={t("auth.newPassword")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="admin-reset-pw"
              type="password"
              togglePassword
              value={resetPwInput}
              onChange={(e) => {
                setResetPwInput(e.target.value);
                if (resetPwError) setResetPwError(null);
              }}
              onKeyDown={handleResetPwKeyDown}
              placeholder={tOps("ops.settings.team.resetPasswordOptional")}
            />
          </ToneField>
          <ToneSwitch
            tone="primary"
            checked={resetPwRequireChange}
            onCheckedChange={setResetPwRequireChange}
            label={tOps("ops.settings.team.requireChange")}
            locale={toneLocale}
          />
        </div>
      </ToneDialog>

      {/* Disable User Confirm */}
      <ToneConfirmDialog
        open={disableUserTarget !== null}
        onClose={() => {
          if (!disablingUser) setDisableUserTarget(null);
        }}
        onConfirm={() => void handleDisableUser()}
        title={tOps("ops.settings.team.disableBtn")}
        message={
          disableUserTarget
            ? tOps("ops.settings.team.disableConfirm", { username: disableUserTarget.username })
            : undefined
        }
        confirmLabel={tOps("ops.settings.team.disableBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={disablingUser}
        locale={toneLocale}
      />
    </div>
  );
}

export default SettingsTeamTab;
