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
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";

import { CodeSnippetPanel } from "./CodeSnippetPanel";

export function ApiKeysTab() {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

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
      toneToast.success(isZh ? "API Key 已签发，请立即复制保存" : "API Key created. Copy it now.");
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
      toneToast.success(
        isZh ? "密钥已平滑轮换，旧密钥已失效" : "API Key rotated; old secret revoked",
      );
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
      toneToast.success(isZh ? "API Key 已吊销" : "API Key revoked");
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
          title={isZh ? "加载 API Keys 失败" : "Failed to load API Keys"}
          dismissible
          onDismiss={() => setLoadError(null)}
          action={
            <ToneButton size="xs" variant="secondary" onClick={loadData}>
              {isZh ? "重试" : "Retry"}
            </ToneButton>
          }
        >
          {loadError}
        </ToneAlert>
      )}
      {revealedToken && (
        <ToneAlert
          tone="warning"
          title={
            isZh
              ? `新签发密钥「${revealedToken.name}」（仅此一次明文展示，关闭后不可找回）`
              : `New API Key "${revealedToken.name}" (Shown Once Only)`
          }
        >
          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
            <code className="max-w-full break-all rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tone-ink)]">
              {revealedToken.value}
            </code>
            <ToneCopyButton value={revealedToken.value} />
            <ToneButton size="sm" variant="ghost" onClick={() => setRevealedToken(null)}>
              {isZh ? "我已保存" : "Dismiss"}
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
              {isZh ? "API Keys 与个人访问令牌 (PAT)" : "API Keys & Personal Access Tokens"}
            </ToneCardTitle>
            <p className="mt-0.5 text-sm text-[var(--tone-ink-muted)]">
              {isZh
                ? "采用最小权限域（Scopes）与 SHA-256 摘要落盘，可用于 REST API、入站 Webhook 与外部 MCP 客户端鉴权。"
                : "Least-privilege scoped tokens stored as SHA-256 hashes for REST API, inbound webhooks, and MCP clients."}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <ToneButton
              size="icon-sm"
              variant="secondary"
              className="tone-touch-target"
              loading={loading}
              onClick={loadData}
              aria-label={isZh ? "刷新" : "Refresh"}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
            </ToneButton>
            <ToneButton
              size="sm"
              variant={tokens.length > 0 ? "primary" : "secondary"}
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              {isZh ? "新建 API Key" : "New API Key"}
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
              title={isZh ? "尚未签发 API Key" : "No API Keys yet"}
              description={
                isZh
                  ? "创建带精细权限域的 PAT 令牌，即可接入脚本、CI/CD 流水线或外部 MCP 客户端。"
                  : "Mint a scoped PAT token to integrate scripts, automation, or external MCP clients."
              }
              action={
                <ToneButton size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="mr-1.5 h-3.5 w-3.5" />
                  {isZh ? "立即创建" : "Create API Key"}
                </ToneButton>
              }
            />
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <ToneTable className="min-w-[640px]">
                <ToneTableHeader>
                  <ToneTableRow>
                    <ToneTableHead>{isZh ? "名称 / 前缀" : "Name / Prefix"}</ToneTableHead>
                    <ToneTableHead>{isZh ? "权限域 (Scopes)" : "Scopes"}</ToneTableHead>
                    <ToneTableHead>{isZh ? "状态 / 过期时间" : "Status / Expiry"}</ToneTableHead>
                    <ToneTableHead>{isZh ? "最近使用" : "Last Used"}</ToneTableHead>
                    <ToneTableHead className="text-right">
                      {isZh ? "操作" : "Actions"}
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
                            <ToneBadge tone="destructive">{isZh ? "已吊销" : "Revoked"}</ToneBadge>
                          ) : isExpired ? (
                            <ToneBadge tone="warning">{isZh ? "已过期" : "Expired"}</ToneBadge>
                          ) : (
                            <div className="space-y-0.5">
                              <ToneBadge tone="success">{isZh ? "有效" : "Active"}</ToneBadge>
                              <div className="text-xs text-[var(--tone-ink-muted)]">
                                {tok.expires_at
                                  ? new Date(tok.expires_at).toLocaleDateString()
                                  : isZh
                                    ? "永不过期"
                                    : "Never expires"}
                              </div>
                            </div>
                          )}
                        </ToneTableCell>
                        <ToneTableCell className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                          {tok.last_used_at
                            ? new Date(tok.last_used_at).toLocaleString()
                            : isZh
                              ? "尚未使用"
                              : "Never"}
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
                                {isZh ? "轮换" : "Rotate"}
                              </ToneButton>
                              <ToneButton
                                size="icon-sm"
                                variant="ghost"
                                className="tone-touch-target"
                                onClick={() => setRevokeTarget(tok)}
                                aria-label={isZh ? "吊销" : "Revoke"}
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
        title={isZh ? "快速接入：API & MCP 多语言代码片段" : "Quickstart: API & MCP Code Snippets"}
      />

      {/* Create API Key Dialog */}
      <ToneDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        maxWidth="lg"
        locale={toneLocale}
        title={isZh ? "新建精细权限 API Key" : "Create Scoped API Key"}
        description={
          isZh
            ? "按需勾选最小权限域；签发后的明文密钥仅展示一次。"
            : "Select only the scopes needed; the plaintext token is displayed only once."
        }
        footer={
          <>
            <ToneButton variant="secondary" size="sm" onClick={() => setCreateOpen(false)}>
              {isZh ? "取消" : "Cancel"}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              onClick={handleCreate}
              disabled={creating || !name.trim() || selectedScopes.length === 0}
            >
              {creating ? (isZh ? "签发中..." : "Creating...") : isZh ? "签发 API Key" : "Mint Key"}
            </ToneButton>
          </>
        }
      >
        <div className="min-w-0 space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <ToneLabel>{isZh ? "密钥名称" : "Key Name"}</ToneLabel>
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
                placeholder={
                  isZh ? "例如：CI 自动同步脚本 / MCP 客户端" : "e.g. CI Pipeline / MCP Client"
                }
              />
            </div>
            <div className="space-y-1">
              <ToneLabel>{isZh ? "有效期" : "Expiration"}</ToneLabel>
              <ToneSelect
                value={expiresDays}
                onValueChange={setExpiresDays}
                options={[
                  { value: "7", label: isZh ? "7 天" : "7 days" },
                  { value: "30", label: isZh ? "30 天" : "30 days" },
                  { value: "90", label: isZh ? "90 天（推荐）" : "90 days (Recommended)" },
                  { value: "365", label: isZh ? "1 年" : "1 year" },
                  { value: "0", label: isZh ? "永不过期" : "Never expires" },
                ]}
              />
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <ToneLabel>{isZh ? "精细权限域 (Scopes)" : "Permission Scopes"}</ToneLabel>
              <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                {selectedScopes.length} {isZh ? "项已选" : "selected"}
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
                              {isZh
                                ? sc.description_zh || sc.label_zh || sc.description || ""
                                : sc.description_en || sc.label_en || sc.description || ""}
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
        title={isZh ? "吊销此 API Key？" : "Revoke API Key?"}
        message={
          revokeTarget
            ? isZh
              ? `吊销「${revokeTarget.name}」后，使用该令牌的所有 API 与 MCP 客户端调用将立即返回 401。`
              : `All requests using "${revokeTarget.name}" will immediately fail with 401.`
            : ""
        }
        confirmLabel={isZh ? "确认吊销" : "Revoke Key"}
        destructive
        locale={toneLocale}
        onConfirm={handleRevoke}
      />
    </div>
  );
}
