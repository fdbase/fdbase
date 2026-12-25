import { KeyRound, Plus, RefreshCw, RotateCw, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import {
  type ApiTokenItem,
  type ApiTokenScopeItem,
  apiWorkflowsStudio,
  FALLBACK_API_TOKEN_SCOPES,
} from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { pickLocalized, useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";

import { CodeSnippetPanel } from "./CodeSnippetPanel";

export function ApiKeysTab() {
  const { toneLocale, t } = useI18n();

  const [tokens, setTokens] = useState<ApiTokenItem[]>([]);
  const [scopes, setScopes] = useState<ApiTokenScopeItem[]>(FALLBACK_API_TOKEN_SCOPES);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadedTick, setLoadedTick] = useState(-1);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const loading = loadedTick !== reloadTick;

  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>(["read", "mcp:invoke"]);
  const [expiresDays, setExpiresDays] = useState("90");

  const [revealedToken, setRevealedToken] = useState<{ name: string; value: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiTokenItem | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);

  const loadData = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const tick = reloadTick;
    void Promise.all([apiWorkflowsStudio.listApiTokens(), apiWorkflowsStudio.listApiTokenScopes()])
      .then(([tokRes, scopeList]) => {
        if (!active) return;
        setTokens(tokRes.items || []);
        setScopes(scopeList);
        setLoadError(null);
        setNowMs(Date.now());
      })
      .catch((err) => {
        if (active) setLoadError(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [reloadTick, t]);

  const groupedScopes = useMemo(() => {
    const groups = new Map<string, ApiTokenScopeItem[]>();
    for (const sc of scopes) {
      const g = sc.group || "general";
      const list = groups.get(g) || [];
      list.push(sc);
      groups.set(g, list);
    }
    return Array.from(groups.entries());
  }, [scopes]);

  const toggleScope = (scope: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  const handleCreate = async () => {
    if (!name.trim() || selectedScopes.length === 0) return;
    setCreating(true);
    try {
      const days = Number(expiresDays);
      const res = await apiWorkflowsStudio.createApiToken({
        name: name.trim(),
        scopes: selectedScopes,
        ...(days > 0 ? { expires_in_days: days } : {}),
      });
      setRevealedToken({ name: res.token.name, value: res.plaintext_token });
      setCreateOpen(false);
      setName("");
      toneToast.success(t("devStudio.apiKeys.apiKeyCreatedCopyIt"));
      await loadData();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setCreating(false);
    }
  };

  const handleRotate = async (tok: ApiTokenItem) => {
    setRotatingId(tok.id);
    try {
      const res = await apiWorkflowsStudio.rotateApiToken(tok.id);
      setRevealedToken({ name: res.token.name, value: res.plaintext_token });
      toneToast.success(t("devStudio.apiKeys.apiKeyRotatedOldSecret"));
      await loadData();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setRotatingId(null);
    }
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    try {
      await apiWorkflowsStudio.revokeApiToken(revokeTarget.id);
      toneToast.success(t("devStudio.apiKeys.apiKeyRevoked"));
      setRevokeTarget(null);
      await loadData();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    }
  };

  const activeTokens = tokens.filter((t) => !t.revoked_at);

  return (
    <div className="min-w-0 max-w-full space-y-5">
      {loadError && (
        <ToneAlert
          tone="destructive"
          title={t("devStudio.apiKeys.failedToLoadApiKeys")}
          dismissible
          onDismiss={() => setLoadError(null)}
          action={
            <ToneButton size="xs" variant="secondary" onClick={loadData}>
              {t("devStudio.apiKeys.retry")}
            </ToneButton>
          }
        >
          {loadError}
        </ToneAlert>
      )}
      {revealedToken && (
        <ToneAlert
          tone="warning"
          title={t("devStudio.apiKeys.newApiKeyShownOnce", { name: revealedToken.name })}
        >
          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
            <code className="max-w-full break-all rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tone-ink)]">
              {revealedToken.value}
            </code>
            <ToneCopyButton value={revealedToken.value} />
            <ToneButton size="sm" variant="ghost" onClick={() => setRevealedToken(null)}>
              {t("devStudio.apiKeys.dismiss")}
            </ToneButton>
          </div>
        </ToneAlert>
      )}

      <ToneCard className="min-w-0">
        <ToneCardHeader className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <ToneCardTitle className="flex items-center gap-2 text-sm">
              <KeyRound
                className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                strokeWidth={TONE_ICON_STROKE}
              />
              {t("devStudio.apiKeys.apiKeysPersonalAccessTokens")}
            </ToneCardTitle>
            <p className="mt-0.5 text-sm text-[var(--tone-ink-muted)]">
              {t("devStudio.apiKeys.leastPrivilegeScopedTokensStored")}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <ToneButton
              size="icon-sm"
              variant="secondary"
              className="tone-touch-target"
              loading={loading}
              onClick={loadData}
              aria-label={t("devStudio.apiKeys.refresh")}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
            </ToneButton>
            <ToneButton
              size="sm"
              variant={tokens.length > 0 ? "primary" : "secondary"}
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              {t("devStudio.apiKeys.newApiKey")}
            </ToneButton>
          </div>
        </ToneCardHeader>

        <ToneCardContent>
          {loading && tokens.length === 0 ? (
            <div className="space-y-2">
              <ToneSkeleton className="h-10 rounded-[var(--tone-radius-md)]" />
              <ToneSkeleton className="h-10 rounded-[var(--tone-radius-md)]" />
            </div>
          ) : tokens.length === 0 ? (
            <ToneEmptyState
              icon={<ShieldCheck className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} />}
              title={t("devStudio.apiKeys.noApiKeysYet")}
              description={t("devStudio.apiKeys.mintAScopedPatToken")}
              action={
                <ToneButton size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="mr-1.5 h-3.5 w-3.5" />
                  {t("devStudio.apiKeys.createApiKey")}
                </ToneButton>
              }
            />
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <ToneTable className="min-w-[640px]">
                <ToneTableHeader>
                  <ToneTableRow>
                    <ToneTableHead>{t("devStudio.apiKeys.namePrefix")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.apiKeys.scopes")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.apiKeys.statusExpiry")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.apiKeys.lastUsed")}</ToneTableHead>
                    <ToneTableHead className="text-right">
                      {t("devStudio.apiKeys.actions")}
                    </ToneTableHead>
                  </ToneTableRow>
                </ToneTableHeader>
                <ToneTableBody>
                  {tokens.map((tok) => {
                    const isRevoked = Boolean(tok.revoked_at);
                    const isExpired =
                      !isRevoked &&
                      Boolean(tok.expires_at && new Date(tok.expires_at).getTime() < nowMs);
                    return (
                      <ToneTableRow key={tok.id}>
                        <ToneTableCell>
                          <div className="font-medium text-[var(--tone-ink)]">{tok.name}</div>
                          <div className="font-mono text-xs text-[var(--tone-ink-muted)]">
                            {tok.token_prefix}••••••••
                          </div>
                        </ToneTableCell>
                        <ToneTableCell>
                          <div className="flex max-w-xs flex-wrap gap-1">
                            {(tok.scopes || []).map((sc) => (
                              <ToneBadge
                                key={sc}
                                tone={sc === "admin" ? "destructive" : "neutral"}
                                className="font-mono text-xs"
                              >
                                {sc}
                              </ToneBadge>
                            ))}
                          </div>
                        </ToneTableCell>
                        <ToneTableCell className="text-xs tone-tabular">
                          {isRevoked ? (
                            <ToneBadge tone="destructive">
                              {t("devStudio.apiKeys.revoked")}
                            </ToneBadge>
                          ) : isExpired ? (
                            <ToneBadge tone="warning">{t("devStudio.apiKeys.expired")}</ToneBadge>
                          ) : (
                            <div className="space-y-0.5">
                              <ToneBadge tone="success">{t("devStudio.apiKeys.active")}</ToneBadge>
                              <div className="text-xs text-[var(--tone-ink-muted)]">
                                {tok.expires_at
                                  ? new Date(tok.expires_at).toLocaleDateString()
                                  : t("devStudio.apiKeys.neverExpires")}
                              </div>
                            </div>
                          )}
                        </ToneTableCell>
                        <ToneTableCell className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                          {tok.last_used_at
                            ? new Date(tok.last_used_at).toLocaleString()
                            : t("devStudio.apiKeys.never")}
                        </ToneTableCell>
                        <ToneTableCell className="whitespace-nowrap text-right">
                          {!isRevoked && (
                            <div className="inline-flex items-center gap-1">
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                onClick={() => handleRotate(tok)}
                                disabled={rotatingId === tok.id}
                              >
                                <RotateCw
                                  className={`mr-1 h-3 w-3 ${rotatingId === tok.id ? "animate-spin" : ""}`}
                                />
                                {t("devStudio.apiKeys.rotate")}
                              </ToneButton>
                              <ToneButton
                                size="icon-sm"
                                variant="ghost"
                                className="tone-touch-target"
                                onClick={() => setRevokeTarget(tok)}
                                aria-label={t("devStudio.apiKeys.revoke")}
                              >
                                <Trash2
                                  className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                                  strokeWidth={TONE_ICON_STROKE}
                                />
                              </ToneButton>
                            </div>
                          )}
                        </ToneTableCell>
                      </ToneTableRow>
                    );
                  })}
                </ToneTableBody>
              </ToneTable>
            </div>
          )}
        </ToneCardContent>
      </ToneCard>

      {/* Quickstart Multi-Language Snippets */}
      <CodeSnippetPanel
        method="GET"
        path="/api/v1/spaces"
        tokenPlaceholder={
          activeTokens[0]?.token_prefix
            ? `${activeTokens[0].token_prefix}***`
            : "fdb_your_personal_access_token"
        }
        title={t("devStudio.apiKeys.quickstartApiMcpCodeSnippets")}
      />

      {/* Create API Key Dialog */}
      <ToneDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        maxWidth="lg"
        locale={toneLocale}
        title={t("devStudio.apiKeys.createScopedApiKey")}
        description={t("devStudio.apiKeys.selectOnlyTheScopesNeeded")}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" onClick={() => setCreateOpen(false)}>
              {t("devStudio.apiKeys.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              onClick={handleCreate}
              disabled={creating || !name.trim() || selectedScopes.length === 0}
            >
              {creating ? t("devStudio.apiKeys.creating") : t("devStudio.apiKeys.mintKey")}
            </ToneButton>
          </>
        }
      >
        <div className="min-w-0 space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <ToneLabel>{t("devStudio.apiKeys.keyName")}</ToneLabel>
              <ToneInput
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter" && !creating && name.trim() && selectedScopes.length > 0) {
                    e.preventDefault();
                    void handleCreate();
                  }
                }}
                placeholder={t("devStudio.apiKeys.eGCiPipelineMcp")}
              />
            </div>
            <div className="space-y-1">
              <ToneLabel>{t("devStudio.apiKeys.expiration")}</ToneLabel>
              <ToneSelect
                value={expiresDays}
                onValueChange={setExpiresDays}
                options={[
                  { value: "7", label: t("devStudio.apiKeys.7Days") },
                  { value: "30", label: t("devStudio.apiKeys.30Days") },
                  { value: "90", label: t("devStudio.apiKeys.90DaysRecommended") },
                  { value: "365", label: t("devStudio.apiKeys.1Year") },
                  { value: "0", label: t("devStudio.apiKeys.neverExpires") },
                ]}
              />
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <ToneLabel>{t("devStudio.apiKeys.permissionScopes")}</ToneLabel>
              <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                {selectedScopes.length} {t("devStudio.apiKeys.selected")}
              </span>
            </div>
            <div className="max-h-64 space-y-3 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] p-3">
              {groupedScopes.map(([groupName, groupItems]) => (
                <div key={groupName} className="space-y-1.5">
                  <p className="text-sm font-semibold text-[var(--tone-ink-muted)]">{groupName}</p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {groupItems.map((sc) => {
                      const checked = selectedScopes.includes(sc.scope);
                      return (
                        <label
                          key={sc.scope}
                          className={`flex min-h-[44px] cursor-pointer items-start gap-2 rounded-[var(--tone-radius-md)] p-2.5 text-xs transition-colors ${
                            checked
                              ? "bg-[var(--tone-bg-selected)]"
                              : "bg-[var(--tone-bg-subtle)] hover:bg-[var(--tone-bg-hover)]"
                          }`}
                        >
                          <ToneCheckbox
                            checked={checked}
                            onCheckedChange={() => toggleScope(sc.scope)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-all font-mono font-medium text-[var(--tone-ink)]">
                                {sc.scope}
                              </span>
                              {sc.risk === "high" && (
                                <ToneBadge tone="destructive" className="text-xs">
                                  HIGH
                                </ToneBadge>
                              )}
                            </div>
                            <p className="mt-0.5 break-words text-sm text-[var(--tone-ink-muted)]">
                              {pickLocalized(
                                toneLocale,
                                sc.description_zh || sc.label_zh || sc.description || "",
                                sc.description_en || sc.label_en || sc.description || "",
                              )}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        title={t("devStudio.apiKeys.revokeApiKey")}
        message={
          revokeTarget
            ? t("devStudio.apiKeys.allRequestsUsingWillImmediately", { name: revokeTarget.name })
            : ""
        }
        confirmLabel={t("devStudio.apiKeys.revokeKey")}
        destructive
        locale={toneLocale}
        onConfirm={handleRevoke}
      />
    </div>
  );
}
