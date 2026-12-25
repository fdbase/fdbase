import {
  Ban,
  ExternalLink,
  Folder,
  Globe,
  KeyRound,
  Lock,
  LockOpen,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { apiKbPortal, type PortalScopeType, type PortalShareLink } from "@/lib/api-kb-portal";
import { ApiError, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { buildPortalShareUrl } from "@/lib/portal-route";
import { isImeComposing } from "@/lib/tone-runtime";
import { formatPortalTimestamp } from "../portal/portal-helpers";

type ExpiryPreset = "never" | "7" | "30" | "90";

export interface SharePortalDialogProps {
  open: boolean;
  spaceSlug: string;
  spaceName?: string;
  folderPath?: string;
  onClose: () => void;
}

export function SharePortalDialog({
  open,
  spaceSlug,
  spaceName,
  folderPath = "",
  onClose,
}: SharePortalDialogProps) {
  const { locale, toneLocale, t } = useI18n();
  const cleanFolderPath = folderPath.replace(/^\/+|\/+$/g, "");
  const hasFolderContext = cleanFolderPath.length > 0;

  const [scopeType, setScopeType] = useState<PortalScopeType>(
    hasFolderContext ? "folder" : "space",
  );
  const [title, setTitle] = useState("");
  const [passcode, setPasscode] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");

  const [creating, setCreating] = useState(false);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [listState, setListState] = useState<{
    key: string;
    items: PortalShareLink[];
    error: string | null;
    permissionDenied: boolean;
  }>({ key: "", items: [], error: null, permissionDenied: false });
  const [reloadTick, setReloadTick] = useState(0);

  // Inline passcode editing
  const [editingPasscodeId, setEditingPasscodeId] = useState<string | null>(null);
  const [editingPasscodeValue, setEditingPasscodeValue] = useState("");
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  // Confirm revoke / delete dialogs
  const [pendingRevoke, setPendingRevoke] = useState<PortalShareLink | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PortalShareLink | null>(null);
  const [mutatingConfirm, setMutatingConfirm] = useState(false);

  const listCtrlRef = useRef<AbortController | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const passcodeInputRef = useRef<HTMLInputElement | null>(null);

  const openKey = open ? `${spaceSlug}:${cleanFolderPath}` : "";
  const requestKey = open ? `${openKey}:${reloadTick}` : "";
  const [prevOpenKey, setPrevOpenKey] = useState("");
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey);
    if (openKey) {
      setScopeType(hasFolderContext ? "folder" : "space");
      setTitle("");
      setPasscode("");
      setExpiryPreset("never");
      setCreatedUrl(null);
      setFormError(null);
      setEditingPasscodeId(null);
      setEditingPasscodeValue("");
    }
  }

  // Prevent browser password managers from polluting uncontrolled DOM values with
  // saved admin login credentials when opening the portal creation dialog.
  useEffect(() => {
    if (!open) return;
    if (!title && titleInputRef.current && titleInputRef.current.value) {
      titleInputRef.current.value = "";
    }
    if (!passcode && passcodeInputRef.current && passcodeInputRef.current.value) {
      passcodeInputRef.current.value = "";
    }
  }, [open, openKey, passcode, title]);

  const isSameSpace = listState.key.startsWith(`${openKey}:`);
  const items = isSameSpace ? listState.items : [];
  const loadingList = open && listState.key !== requestKey;
  const listError = listState.key === requestKey ? listState.error : null;
  const permissionDenied = listState.key === requestKey ? listState.permissionDenied : false;

  const defaultTitle = useMemo(() => {
    if (scopeType === "folder" && hasFolderContext) {
      const segs = cleanFolderPath.split("/");
      return segs[segs.length - 1] || spaceName || "";
    }
    return spaceName || "";
  }, [cleanFolderPath, hasFolderContext, scopeType, spaceName]);

  useEffect(() => {
    if (!open || !requestKey) return;
    listCtrlRef.current?.abort();
    const ctrl = new AbortController();
    listCtrlRef.current = ctrl;
    const key = requestKey;
    apiKbPortal
      .listSpacePortals(spaceSlug, { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setListState({ key, items: res.items, error: null, permissionDenied: false });
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 403) {
          setListState({ key, items: [], error: null, permissionDenied: true });
        } else {
          setListState((prev) => ({
            key,
            items: prev.key.startsWith(`${openKey}:`) ? prev.items : [],
            error: formatHumanError(err, t, "kbLiving.portal.loadFailed").message,
            permissionDenied: false,
          }));
        }
      });
    return () => {
      ctrl.abort();
    };
  }, [open, openKey, requestKey, spaceSlug, t]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating || permissionDenied) return;
    setCreating(true);
    setFormError(null);
    try {
      const effectiveScope: PortalScopeType =
        scopeType === "folder" && hasFolderContext ? "folder" : "space";
      const days = expiryPreset === "never" ? undefined : Number.parseInt(expiryPreset, 10);
      const res = await apiKbPortal.createSpacePortal(spaceSlug, {
        target_type: effectiveScope,
        ...(effectiveScope === "folder" ? { target_path: cleanFolderPath } : {}),
        title: title.trim() || defaultTitle || undefined,
        ...(passcode.trim() ? { password: passcode.trim() } : {}),
        ...(days ? { expires_in_days: days } : {}),
      });
      setCreatedUrl(buildPortalShareUrl(res.token));
      setTitle("");
      setPasscode("");
      setListState((prev) => ({
        ...prev,
        key: requestKey,
        items: [res.portal, ...prev.items.filter((item) => item.id !== res.portal.id)],
      }));
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 403) {
        setListState({ key: requestKey, items: [], error: null, permissionDenied: true });
        setFormError(t("kbLiving.portal.permissionDenied"));
      } else {
        setFormError(formatHumanError(err, t, "kbLiving.portal.createFailed").message);
      }
    } finally {
      setCreating(false);
    }
  };

  const handleSavePasscode = async (portal: PortalShareLink) => {
    if (updatingId) return;
    setUpdatingId(portal.id);
    setFormError(null);
    try {
      const trimmed = editingPasscodeValue.trim();
      const updated = await apiKbPortal.updateSpacePortal(
        spaceSlug,
        portal.id,
        trimmed ? { password: trimmed } : { clear_password: true },
      );
      setListState((prev) => ({
        ...prev,
        items: prev.items.map((item) => (item.id === updated.id ? updated : item)),
      }));
      setEditingPasscodeId(null);
      setEditingPasscodeValue("");
      toneToast.success(t("kbLiving.portal.passcodeUpdated"));
    } catch (err: unknown) {
      setFormError(formatHumanError(err, t, "kbLiving.portal.updateFailed").message);
    } finally {
      setUpdatingId(null);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!pendingRevoke || mutatingConfirm) return;
    setMutatingConfirm(true);
    setFormError(null);
    try {
      const updated = await apiKbPortal.updateSpacePortal(spaceSlug, pendingRevoke.id, {
        revoked: true,
      });
      setListState((prev) => ({
        ...prev,
        items: prev.items.map((item) => (item.id === updated.id ? updated : item)),
      }));
      setPendingRevoke(null);
      toneToast.success(t("kbLiving.portal.revokedSuccess"));
    } catch (err: unknown) {
      setFormError(formatHumanError(err, t, "kbLiving.portal.revokeFailed").message);
    } finally {
      setMutatingConfirm(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || mutatingConfirm) return;
    setMutatingConfirm(true);
    setFormError(null);
    try {
      await apiKbPortal.deleteSpacePortal(spaceSlug, pendingDelete.id);
      setListState((prev) => ({
        ...prev,
        items: prev.items.filter((item) => item.id !== pendingDelete.id),
      }));
      setPendingDelete(null);
      toneToast.success(t("kbLiving.portal.deletedSuccess"));
    } catch (err: unknown) {
      setFormError(formatHumanError(err, t, "kbLiving.portal.revokeFailed").message);
    } finally {
      setMutatingConfirm(false);
    }
  };

  const scopeOptions = useMemo(
    () =>
      hasFolderContext
        ? [
            {
              value: "folder" as const,
              label: t("kbLiving.portal.scopeFolder"),
              icon: (
                <Folder
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
            },
            {
              value: "space" as const,
              label: t("kbLiving.portal.scopeSpace"),
              icon: (
                <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
            },
          ]
        : [
            {
              value: "space" as const,
              label: t("kbLiving.portal.scopeSpace"),
              icon: (
                <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
            },
          ],
    [hasFolderContext, t],
  );

  const expiryOptions = useMemo(
    () => [
      { value: "never" as const, label: t("kbLiving.portal.expiryNever") },
      { value: "7" as const, label: t("kbLiving.portal.expiry7d") },
      { value: "30" as const, label: t("kbLiving.portal.expiry30d") },
      { value: "90" as const, label: t("kbLiving.portal.expiry90d") },
    ],
    [t],
  );

  return (
    <>
      <ToneDialog
        open={open}
        onClose={() => {
          if (!creating && !mutatingConfirm) onClose();
        }}
        closeDisabled={creating || mutatingConfirm}
        title={t("kbLiving.portal.dialogTitle")}
        description={t("kbLiving.portal.dialogDesc")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <ToneDialogAction variant="secondary" onClick={onClose} disabled={creating}>
            {t("common.close")}
          </ToneDialogAction>
        }
      >
        <div className="space-y-5 pb-4" data-slot="share-portal-dialog">
          {permissionDenied && (
            <ToneAlert tone="warning" locale={toneLocale}>
              {t("kbLiving.portal.permissionDenied")}
            </ToneAlert>
          )}

          {formError && !permissionDenied && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              dismissible
              onDismiss={() => setFormError(null)}
            >
              {formError}
            </ToneAlert>
          )}

          {createdUrl && (
            <ToneCard
              radius="md"
              variant="subtle"
              className="space-y-2.5 border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] p-3.5"
              data-slot="portal-created-link-banner"
            >
              <div className="space-y-0.5">
                <div className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {t("kbLiving.portal.createdBannerTitle")}
                </div>
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                  {t("kbLiving.portal.createdBannerHint")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  {createdUrl}
                </code>
                <ToneCopyButton
                  value={createdUrl}
                  size="sm"
                  variant="primary"
                  label={t("kbLiving.portal.copyLink")}
                  copiedLabel={t("kbLiving.portal.copiedLink")}
                  locale={toneLocale}
                />
                <a
                  href={createdUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="tone-focus inline-flex h-[var(--tone-control-h-sm)] items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)]"
                >
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{t("kbLiving.portal.previewNewTab")}</span>
                </a>
              </div>
            </ToneCard>
          )}

          {!permissionDenied && (
            <form
              autoComplete="off"
              onSubmit={(e) => void handleCreate(e)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && isImeComposing(e)) e.preventDefault();
              }}
              className="space-y-4 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
            >
              <div className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("kbLiving.portal.createSectionTitle")}
              </div>

              <div className="grid gap-3.5 sm:grid-cols-2">
                <div className="space-y-1.5 sm:col-span-2">
                  <ToneLabel>{t("kbLiving.portal.scopeLabel")}</ToneLabel>
                  <div className="flex flex-wrap items-center gap-2">
                    <ToneSegmentedControl
                      options={scopeOptions}
                      value={scopeType}
                      onChange={setScopeType}
                      variant="track"
                      size="sm"
                      disabled={creating}
                      ariaLabel={t("kbLiving.portal.scopeLabel")}
                      locale={toneLocale}
                    />
                    {scopeType === "folder" && hasFolderContext && (
                      <span className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("kbLiving.portal.scopeFolderPath", { path: cleanFolderPath })}
                      </span>
                    )}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <ToneLabel htmlFor="share-portal-heading">
                    {t("kbLiving.portal.titleLabel")}
                  </ToneLabel>
                  <ToneInput
                    ref={titleInputRef}
                    id="share-portal-heading"
                    name="portal-display-heading"
                    autoComplete="off"
                    data-lpignore="true"
                    data-1p-ignore="true"
                    size="sm"
                    disabled={creating}
                    value={title}
                    placeholder={defaultTitle || t("kbLiving.portal.titlePlaceholder")}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </div>

                <div className="space-y-1.5">
                  <ToneLabel htmlFor="share-portal-passcode">
                    {t("kbLiving.portal.passcodeLabel")}
                  </ToneLabel>
                  <ToneInput
                    ref={passcodeInputRef}
                    id="share-portal-passcode"
                    name="portal-access-code"
                    autoComplete="new-password"
                    data-lpignore="true"
                    data-1p-ignore="true"
                    size="sm"
                    type="password"
                    togglePassword
                    disabled={creating}
                    value={passcode}
                    placeholder={t("kbLiving.portal.passcodePlaceholder")}
                    onChange={(e) => setPasscode(e.target.value)}
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <ToneLabel>{t("kbLiving.portal.expiryLabel")}</ToneLabel>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <ToneSegmentedControl
                      options={expiryOptions}
                      value={expiryPreset}
                      onChange={setExpiryPreset}
                      variant="track"
                      size="sm"
                      disabled={creating}
                      ariaLabel={t("kbLiving.portal.expiryLabel")}
                      locale={toneLocale}
                    />
                    <ToneButton
                      type="submit"
                      variant="primary"
                      size="sm"
                      loading={creating}
                      disabled={creating}
                    >
                      <Plus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("kbLiving.portal.createSubmit")}
                    </ToneButton>
                  </div>
                </div>
              </div>
            </form>
          )}

          <div className="space-y-2.5">
            <div className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {t("kbLiving.portal.existingTitle")}
            </div>

            {listError && (
              <ToneAlert
                tone="destructive"
                locale={toneLocale}
                action={
                  <ToneButton
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => setReloadTick((n) => n + 1)}
                  >
                    {t("common.retry")}
                  </ToneButton>
                }
              >
                {listError}
              </ToneAlert>
            )}

            {loadingList ? (
              <div className="space-y-2">
                <ToneSkeleton className="h-16 w-full" rounded="md" />
                <ToneSkeleton className="h-16 w-full" rounded="md" />
              </div>
            ) : items.length === 0 ? (
              <div className="pb-2" data-slot="portal-links-empty">
                <ToneEmptyState
                  compact
                  illustration="empty"
                  title={t("kbLiving.portal.existingEmpty")}
                  description={t("kbLiving.portal.existingEmptyDesc")}
                />
              </div>
            ) : (
              <ul className="space-y-2" data-slot="portal-links-list">
                {items.map((item) => {
                  const isActive = item.status === "active";
                  const isEditingPass = editingPasscodeId === item.id;
                  const formattedExpiry = formatPortalTimestamp(item.expires_at, locale);
                  return (
                    <li
                      key={item.id}
                      className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                              {item.title || spaceName || t("kbLiving.portal.dialogTitle")}
                            </span>
                            <ToneBadge
                              tone={
                                item.status === "active"
                                  ? "success"
                                  : item.status === "revoked"
                                    ? "destructive"
                                    : "warning"
                              }
                              size="sm"
                            >
                              {item.status === "active"
                                ? t("kbLiving.portal.badgeActive")
                                : item.status === "revoked"
                                  ? t("kbLiving.portal.badgeRevoked")
                                  : t("kbLiving.portal.badgeExpired")}
                            </ToneBadge>
                            <ToneBadge tone="neutral" size="sm">
                              {item.has_password ? (
                                <Lock
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : (
                                <LockOpen
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              )}
                              {item.has_password
                                ? t("kbLiving.portal.badgeProtected")
                                : t("kbLiving.portal.badgeOpen")}
                            </ToneBadge>
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            <span>
                              {item.target_type === "folder" && item.target_path
                                ? t("kbLiving.portal.scopeFolderPath", { path: item.target_path })
                                : t("kbLiving.portal.scopeSpace")}
                            </span>
                            {formattedExpiry && (
                              <span>
                                {t("kbLiving.portal.expiresAt", { time: formattedExpiry })}
                              </span>
                            )}
                          </div>
                        </div>

                        {!permissionDenied && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {isActive ? (
                              <>
                                <ToneButton
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  disabled={updatingId === item.id}
                                  onClick={() => {
                                    if (isEditingPass) {
                                      setEditingPasscodeId(null);
                                      setEditingPasscodeValue("");
                                    } else {
                                      setEditingPasscodeId(item.id);
                                      setEditingPasscodeValue("");
                                    }
                                  }}
                                >
                                  <KeyRound
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  {t("kbLiving.portal.editPasscode")}
                                </ToneButton>
                                <ToneButton
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  className="text-[var(--tone-danger-ink)] hover:text-[var(--tone-danger-ink)]"
                                  onClick={() => setPendingRevoke(item)}
                                >
                                  <Ban
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  {t("kbLiving.portal.revokeAction")}
                                </ToneButton>
                              </>
                            ) : (
                              <ToneButton
                                type="button"
                                variant="ghost"
                                size="xs"
                                onClick={() => setPendingDelete(item)}
                              >
                                <Trash2
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {t("kbLiving.portal.deleteAction")}
                              </ToneButton>
                            )}
                          </div>
                        )}
                      </div>

                      {isEditingPass && (
                        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
                          <div className="min-w-0 flex-1">
                            <ToneInput
                              name="portal-access-code-edit"
                              autoComplete="new-password"
                              data-lpignore="true"
                              data-1p-ignore="true"
                              size="sm"
                              type="password"
                              togglePassword
                              value={editingPasscodeValue}
                              placeholder={t("kbLiving.portal.newPasscodePlaceholder")}
                              aria-label={t("kbLiving.portal.newPasscodePlaceholder")}
                              disabled={updatingId === item.id}
                              onChange={(e) => setEditingPasscodeValue(e.target.value)}
                            />
                          </div>
                          <ToneButton
                            type="button"
                            variant="primary"
                            size="xs"
                            loading={updatingId === item.id}
                            disabled={updatingId === item.id}
                            onClick={() => void handleSavePasscode(item)}
                          >
                            {t("kbLiving.portal.savePasscode")}
                          </ToneButton>
                          <ToneButton
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={updatingId === item.id}
                            onClick={() => {
                              setEditingPasscodeId(null);
                              setEditingPasscodeValue("");
                            }}
                          >
                            {t("common.cancel")}
                          </ToneButton>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={Boolean(pendingRevoke)}
        onClose={() => setPendingRevoke(null)}
        onConfirm={() => void handleConfirmRevoke()}
        title={t("kbLiving.portal.revokeConfirmTitle")}
        message={t("kbLiving.portal.revokeConfirmDesc")}
        confirmLabel={t("kbLiving.portal.revokeConfirmSubmit")}
        destructive
        loading={mutatingConfirm}
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={t("kbLiving.portal.deleteAction")}
        message={t("kbLiving.portal.revokeConfirmDesc")}
        confirmLabel={t("kbLiving.portal.deleteAction")}
        destructive
        loading={mutatingConfirm}
        locale={toneLocale}
      />
    </>
  );
}
