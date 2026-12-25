import { Check } from "lucide-react";
import type { KeyboardEvent } from "react";

import { ApiError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneNumberField } from "@/components/ui/number-field";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { AuthSessionItem, ComputeNodeItem } from "@/types";

export const MIN_PASSWORD_LENGTH = 8;

export function summarizeUserAgent(session: AuthSessionItem): string {
  if (session.client_label?.trim()) return session.client_label.trim();
  const ua = session.user_agent || "";
  if (!ua) return "Session";
  const client = /FDBaseDesktop|Electron/i.test(ua)
    ? "FDBase Desktop"
    : /Edg\//i.test(ua)
      ? "Edge"
      : /Chrome\//i.test(ua)
        ? "Chrome"
        : /Firefox\//i.test(ua)
          ? "Firefox"
          : /Safari\//i.test(ua)
            ? "Safari"
            : "Client";
  const os = /iPhone|iPad/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/i.test(ua)
        ? "macOS"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : "";
  return os ? `${client} · ${os}` : client;
}

export function formatScopeLabel(scopes?: string[]): string {
  if (!scopes || scopes.length === 0 || scopes.includes("*")) return "Full";
  const labels = scopes.map((s) => {
    const lower = s.toLowerCase();
    if (lower === "cli") return "CLI";
    if (lower === "mcp") return "MCP";
    if (lower === "read") return "Read";
    return s;
  });
  return labels.join(" · ");
}

export function isSsoOnlyPasswordError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  const hay = `${err.code || ""} ${err.message || ""} ${err.detail || ""}`.toLowerCase();
  return (
    err.status === 400 &&
    (hay.includes("sso") ||
      hay.includes("password_not_configured") ||
      hay.includes("no local password") ||
      hay.includes("not configured"))
  );
}

export interface AccountSecurityDialogsProps {
  pwDialogOpen: boolean;
  onClosePwDialog: () => void;
  changingPassword: boolean;
  pwError: string | null;
  onDismissPwError: () => void;
  currentPassword: string;
  onCurrentPasswordChange: (val: string) => void;
  newPassword: string;
  onNewPasswordChange: (val: string) => void;
  confirmPassword: string;
  onConfirmPasswordChange: (val: string) => void;
  revokeTokensAndNodes: boolean;
  onRevokeTokensAndNodesChange: (val: boolean) => void;
  onPasswordKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onChangePassword: () => void;

  revokeSessionTarget: AuthSessionItem | null;
  revokingSessionId: string | null;
  onCloseRevokeSession: () => void;
  onConfirmRevokeSession: (id: string) => void;

  confirmRevokeOthersOpen: boolean;
  otherSessionsCount: number;
  revokingOthers: boolean;
  onCloseRevokeOthers: () => void;
  onConfirmRevokeOthers: () => void;

  disconnectTarget: ComputeNodeItem | null;
  disconnectingDevice: boolean;
  onCloseDisconnect: () => void;
  onConfirmDisconnect: () => void;

  tokenDialogOpen: boolean;
  onCloseTokenDialog: () => void;
  creatingToken: boolean;
  tokenFormError: string | null;
  onDismissTokenFormError: () => void;
  tokenName: string;
  onTokenNameChange: (val: string) => void;
  tokenScope: "full" | "cli_mcp" | "read";
  onTokenScopeChange: (val: "full" | "cli_mcp" | "read") => void;
  scopeSelectOptions: ReadonlyArray<ToneSelectOption>;
  tokenExpiryDays: string;
  onTokenExpiryDaysChange: (val: string) => void;
  onTokenKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onCreateToken: () => void;
}

export function AccountSecurityDialogs({
  pwDialogOpen,
  onClosePwDialog,
  changingPassword,
  pwError,
  onDismissPwError,
  currentPassword,
  onCurrentPasswordChange,
  newPassword,
  onNewPasswordChange,
  confirmPassword,
  onConfirmPasswordChange,
  revokeTokensAndNodes,
  onRevokeTokensAndNodesChange,
  onPasswordKeyDown,
  onChangePassword,
  revokeSessionTarget,
  revokingSessionId,
  onCloseRevokeSession,
  onConfirmRevokeSession,
  confirmRevokeOthersOpen,
  otherSessionsCount,
  revokingOthers,
  onCloseRevokeOthers,
  onConfirmRevokeOthers,
  disconnectTarget,
  disconnectingDevice,
  onCloseDisconnect,
  onConfirmDisconnect,
  tokenDialogOpen,
  onCloseTokenDialog,
  creatingToken,
  tokenFormError,
  onDismissTokenFormError,
  tokenName,
  onTokenNameChange,
  tokenScope,
  onTokenScopeChange,
  scopeSelectOptions,
  tokenExpiryDays,
  onTokenExpiryDaysChange,
  onTokenKeyDown,
  onCreateToken,
}: AccountSecurityDialogsProps) {
  const { toneLocale, t } = useI18n();
  const newPasswordMet = newPassword.length >= MIN_PASSWORD_LENGTH;

  return (
    <>
      {/* Change Password Dialog */}
      <ToneDialog
        open={pwDialogOpen}
        onClose={() => {
          if (!changingPassword) onClosePwDialog();
        }}
        closeDisabled={changingPassword}
        title={t("auth.changePasswordBtn")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={changingPassword}
              onClick={onClosePwDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={changingPassword}
              disabled={!currentPassword || !newPasswordMet || newPassword !== confirmPassword}
              onClick={onChangePassword}
            >
              {t("auth.changePasswordBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {pwError && (
            <ToneAlert
              tone="destructive"
              title={t("account.passwordUpdateFailed")}
              dismissible
              onDismiss={onDismissPwError}
            >
              {pwError}
            </ToneAlert>
          )}

          <ToneField controlId="acct-cur-pw" label={t("auth.currentPassword")} required>
            <ToneInput
              id="acct-cur-pw"
              type="password"
              togglePassword
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => {
                onCurrentPasswordChange(e.target.value);
                if (pwError) onDismissPwError();
              }}
              onKeyDown={onPasswordKeyDown}
            />
          </ToneField>

          <div className="space-y-1.5">
            <ToneField controlId="acct-new-pw" label={t("auth.newPassword")} required>
              <ToneInput
                id="acct-new-pw"
                type="password"
                togglePassword
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => {
                  onNewPasswordChange(e.target.value);
                  if (pwError) onDismissPwError();
                }}
                onKeyDown={onPasswordKeyDown}
              />
            </ToneField>
            <div
              className={toneCn(
                "tone-tabular flex items-center gap-1.5 text-[length:var(--tone-text-xs)]",
                newPasswordMet ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
              )}
            >
              <Check
                className={toneCn(
                  "h-3.5 w-3.5 shrink-0",
                  newPasswordMet ? "text-[var(--tone-success)]" : "text-[var(--tone-ink-faint)]",
                )}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>
                {newPasswordMet
                  ? t("setup.passwordRuleMet")
                  : t("setup.passwordRuleProgress", {
                      count: Math.min(newPassword.length, MIN_PASSWORD_LENGTH),
                    })}
              </span>
            </div>
          </div>

          <ToneField controlId="acct-confirm-pw" label={t("auth.confirmPassword")} required>
            <ToneInput
              id="acct-confirm-pw"
              type="password"
              togglePassword
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => {
                onConfirmPasswordChange(e.target.value);
                if (pwError) onDismissPwError();
              }}
              onKeyDown={onPasswordKeyDown}
            />
          </ToneField>

          <ToneCheckbox
            checked={revokeTokensAndNodes}
            onCheckedChange={onRevokeTokensAndNodesChange}
            label={t("auth.revokeTokensAndNodes")}
            locale={toneLocale}
          />
        </div>
      </ToneDialog>

      {/* Revoke Single Session Confirm */}
      <ToneConfirmDialog
        open={revokeSessionTarget !== null}
        onClose={() => {
          if (!revokingSessionId) onCloseRevokeSession();
        }}
        onConfirm={() => {
          if (revokeSessionTarget) onConfirmRevokeSession(revokeSessionTarget.id);
        }}
        title={t("account.revokeSessionTitle")}
        message={
          revokeSessionTarget
            ? t("account.revokeSessionConfirm", { name: summarizeUserAgent(revokeSessionTarget) })
            : undefined
        }
        confirmLabel={t("account.revokeSession")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={Boolean(revokingSessionId)}
        locale={toneLocale}
      />

      {/* Revoke Other Sessions Confirm */}
      <ToneConfirmDialog
        open={confirmRevokeOthersOpen}
        onClose={() => {
          if (!revokingOthers) onCloseRevokeOthers();
        }}
        onConfirm={onConfirmRevokeOthers}
        title={t("account.revokeOthersTitle")}
        message={t("account.revokeOthersConfirm", { count: otherSessionsCount })}
        confirmLabel={t("account.revokeOthers")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={revokingOthers}
        locale={toneLocale}
      />

      {/* Disconnect Compute Node Confirm */}
      <ToneConfirmDialog
        open={disconnectTarget !== null}
        onClose={() => {
          if (!disconnectingDevice) onCloseDisconnect();
        }}
        onConfirm={onConfirmDisconnect}
        title={t("account.deviceDisconnect")}
        message={
          disconnectTarget
            ? t("account.deviceDisconnectConfirm", {
                name: disconnectTarget.name || disconnectTarget.slug,
              })
            : undefined
        }
        confirmLabel={t("account.deviceDisconnect")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={disconnectingDevice}
        locale={toneLocale}
      />

      {/* Create Personal Access Token Dialog */}
      <ToneDialog
        open={tokenDialogOpen}
        onClose={() => {
          if (!creatingToken) onCloseTokenDialog();
        }}
        closeDisabled={creatingToken}
        title={t("ops.settings.tokens.newBtn")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingToken}
              onClick={onCloseTokenDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingToken}
              disabled={!tokenName.trim()}
              onClick={onCreateToken}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {tokenFormError && (
            <ToneAlert
              tone="destructive"
              title={t("account.tokenCreateFailed")}
              dismissible
              onDismiss={onDismissTokenFormError}
            >
              {tokenFormError}
            </ToneAlert>
          )}
          <ToneField controlId="pat-name" label={t("ops.settings.tokens.name")} required>
            <ToneInput
              id="pat-name"
              value={tokenName}
              onChange={(e) => onTokenNameChange(e.target.value)}
              onKeyDown={onTokenKeyDown}
              placeholder={t("ops.settings.tokens.namePlaceholder")}
            />
          </ToneField>
          <div className="grid gap-3 sm:grid-cols-2">
            <ToneField controlId="pat-scope" label={t("account.tokenScope")}>
              <ToneSelect
                id="pat-scope"
                size="sm"
                value={tokenScope}
                onValueChange={(val) => onTokenScopeChange(val as "full" | "cli_mcp" | "read")}
                options={scopeSelectOptions}
                aria-label={t("account.tokenScope")}
              />
            </ToneField>
            <ToneField
              controlId="pat-expiry"
              label={t("ops.settings.tokens.expiresDays")}
              optionalLabel={t("common.optional")}
            >
              <ToneNumberField
                id="pat-expiry"
                size="sm"
                layout="stacked"
                min={1}
                max={365}
                step={1}
                value={tokenExpiryDays.trim() ? Number(tokenExpiryDays) : null}
                onValueChange={(val) => onTokenExpiryDaysChange(val === null ? "" : String(val))}
                locale={toneLocale}
              />
            </ToneField>
          </div>
        </div>
      </ToneDialog>
    </>
  );
}
