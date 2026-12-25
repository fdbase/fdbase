import { ExternalLink, Laptop, Monitor, Plus, Smartphone, Trash2 } from "lucide-react";

import { ToneApiKeyList, type ToneApiKeyItem } from "@/components/tone/api-key-list";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { useI18n } from "@/lib/i18n";
import type { AuthSessionItem, ComputeNodeItem, PairCodeResponse } from "@/types";

import { summarizeUserAgent } from "./AccountSecurityDialogs";

export interface AccountSessionsAndDevicesSectionProps {
  inDesktop: boolean;
  sessions: AuthSessionItem[];
  otherSessionsCount: number;
  creatingPair: boolean;
  pairCode: PairCodeResponse | null;
  revokingSessionId: string | null;
  revokingOthers: boolean;
  securityError: string | null;
  devices: ComputeNodeItem[];
  tokensCount: number;
  tokensError: string | null;
  newRawToken: string | null;
  apiKeyItems: ReadonlyArray<ToneApiKeyItem>;
  formatTimestamp: (iso?: string) => string;
  onOpenInDesktop: () => void;
  onOpenRevokeOthers: () => void;
  onDismissSecurityError: () => void;
  onClearPairCode: () => void;
  onRequestRevokeSession: (s: AuthSessionItem) => void;
  onRequestDisconnectDevice: (node: ComputeNodeItem) => void;
  onOpenNewTokenDialog: () => void;
  onDismissTokensError: () => void;
  onReloadAccountData: () => void;
  onClearNewRawToken: () => void;
  onRevokeToken: (id: string) => void;
}

export function AccountSessionsAndDevicesSection({
  inDesktop,
  sessions,
  otherSessionsCount,
  creatingPair,
  pairCode,
  revokingSessionId,
  revokingOthers,
  securityError,
  devices,
  tokensCount,
  tokensError,
  newRawToken,
  apiKeyItems,
  formatTimestamp,
  onOpenInDesktop,
  onOpenRevokeOthers,
  onDismissSecurityError,
  onClearPairCode,
  onRequestRevokeSession,
  onRequestDisconnectDevice,
  onOpenNewTokenDialog,
  onDismissTokensError,
  onReloadAccountData,
  onClearNewRawToken,
  onRevokeToken,
}: AccountSessionsAndDevicesSectionProps) {
  const { toneLocale, t } = useI18n();

  return (
    <>
      {/* 3. Active Sessions */}
      <ToneSettingsSection
        title={t("account.sessionsTitle")}
        bordered
        contentClassName="p-0"
        action={
          otherSessionsCount > 0 || !inDesktop ? (
            <>
              {!inDesktop && (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={creatingPair}
                  onClick={onOpenInDesktop}
                >
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("account.openInDesktop")}
                </ToneButton>
              )}
              {otherSessionsCount > 0 && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  loading={revokingOthers}
                  className="text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                  onClick={onOpenRevokeOthers}
                >
                  {t("account.revokeOthers")}
                </ToneButton>
              )}
            </>
          ) : undefined
        }
      >
        {securityError && (
          <div className="p-4 pb-0">
            <ToneAlert
              tone="destructive"
              title={t("account.actionFailed")}
              dismissible
              locale={toneLocale}
              onDismiss={onDismissSecurityError}
            >
              {securityError}
            </ToneAlert>
          </div>
        )}

        {pairCode && !inDesktop && (
          <div className="p-4 pb-0">
            <ToneCallout
              tone="info"
              title={t("account.pairCodeReady")}
              action={
                <ToneButton variant="ghost" size="xs" onClick={onClearPairCode}>
                  {t("common.close")}
                </ToneButton>
              }
              locale={toneLocale}
            >
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  {pairCode.code}
                </code>
                <div className="flex shrink-0 items-center gap-1.5">
                  <ToneCopyButton
                    value={pairCode.code}
                    label={t("settings.ops.copy")}
                    copiedLabel={t("settings.ops.copied")}
                    size="sm"
                    locale={toneLocale}
                  />
                  <ToneCopyButton
                    value={pairCode.pair_uri}
                    label={t("account.pairUriCopy")}
                    copiedLabel={t("settings.ops.copied")}
                    size="sm"
                    locale={toneLocale}
                  />
                </div>
              </div>
            </ToneCallout>
          </div>
        )}

        {sessions.length === 0 ? (
          <p className="px-5 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("account.sessionsEmpty")}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {sessions.map((s) => {
              const isCurrent = Boolean(s.is_current || s.current);
              const Icon =
                s.client_kind === "desktop"
                  ? Laptop
                  : s.client_kind === "mobile"
                    ? Smartphone
                    : Monitor;
              return (
                <div
                  key={s.id}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <Icon
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                          {summarizeUserAgent(s)}
                        </span>
                        {isCurrent && (
                          <ToneBadge tone="success">{t("account.currentSession")}</ToneBadge>
                        )}
                      </div>
                      <div className="tone-tabular mt-0.5 break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {[s.ip_addr, formatTimestamp(s.last_seen_at || s.created_at)]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                  </div>
                  {!isCurrent && (
                    <div className="flex shrink-0 justify-end">
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        loading={revokingSessionId === s.id}
                        className="tone-touch-target text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                        onClick={() => onRequestRevokeSession(s)}
                      >
                        {t("account.revokeSession")}
                      </ToneButton>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </ToneSettingsSection>

      {/* 4. My Compute Devices */}
      <ToneSettingsSection title={t("account.devicesTitle")} bordered contentClassName="p-0">
        {devices.length === 0 ? (
          <p className="px-5 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("account.devicesEmpty")}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {devices.map((node) => {
              const online = node.status === "online";
              return (
                <div
                  key={node.slug}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <Laptop
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                          {node.name || node.slug}
                        </span>
                        <ToneBadge tone={online ? "success" : "neutral"}>
                          {online ? t("account.online") : t("account.offline")}
                        </ToneBadge>
                      </div>
                      {node.last_heartbeat_at && (
                        <div
                          title={`@${node.slug}`}
                          className="tone-tabular mt-0.5 break-words text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]"
                        >
                          {formatTimestamp(node.last_heartbeat_at)}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 justify-end">
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      className="tone-touch-target text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                      onClick={() => onRequestDisconnectDevice(node)}
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("account.deviceDisconnect")}
                    </ToneButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </ToneSettingsSection>

      {/* 5. Personal Access Tokens (L2 Developer / External Tool Keys — collapsed by default) */}
      <ToneL2Disclosure
        variant="bordered"
        label={t("ops.settings.tokens.title")}
        count={tokensCount > 0 ? tokensCount : undefined}
        defaultOpen={Boolean(newRawToken || tokensError)}
        locale={toneLocale}
      >
        <div className="space-y-3 pt-1">
          <div className="flex justify-end">
            <ToneButton variant="secondary" size="sm" onClick={onOpenNewTokenDialog}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("ops.settings.tokens.newBtn")}
            </ToneButton>
          </div>
          {tokensError && (
            <ToneAlert
              tone="destructive"
              title={t("settings.loadFailed")}
              dismissible
              locale={toneLocale}
              onDismiss={onDismissTokensError}
              action={
                <ToneButton variant="secondary" size="xs" onClick={onReloadAccountData}>
                  {t("common.retry")}
                </ToneButton>
              }
            >
              {tokensError}
            </ToneAlert>
          )}

          {newRawToken && (
            <ToneCallout
              tone="success"
              title={t("ops.settings.tokens.createdBanner")}
              action={
                <ToneButton variant="ghost" size="xs" onClick={onClearNewRawToken}>
                  {t("common.close")}
                </ToneButton>
              }
              locale={toneLocale}
            >
              <div className="mt-1 flex items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  {newRawToken}
                </code>
                <div className="shrink-0">
                  <ToneCopyButton
                    value={newRawToken}
                    label={t("settings.ops.copy")}
                    copiedLabel={t("settings.ops.copied")}
                    size="sm"
                    locale={toneLocale}
                  />
                </div>
              </div>
            </ToneCallout>
          )}

          <ToneApiKeyList items={apiKeyItems} onRevoke={onRevokeToken} locale={toneLocale} />
        </div>
      </ToneL2Disclosure>
    </>
  );
}
