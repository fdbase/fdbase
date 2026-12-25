import { KeyRound, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { apiWorkflowsStudio } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { pickLocalized, useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { WorkflowCredentialSummary } from "@/types";

export interface WorkflowCredentialPickerProps {
  spaceSlug: string;
  credentials: ReadonlyArray<WorkflowCredentialSummary>;
  selectedId: string;
  onSelect: (credentialId: string) => void;
  onCredentialsChanged: () => void;
}

const CREDENTIAL_KINDS = [
  { value: "http_bearer", zh: "Bearer Token 令牌", en: "Bearer Token" },
  { value: "api_key", zh: "API Key 请求头", en: "API Key Header" },
  { value: "basic", zh: "Basic 基础认证", en: "Basic Auth" },
  { value: "oauth2", zh: "OAuth2 凭据", en: "OAuth2 Credential" },
] as const;

export function WorkflowCredentialPicker({
  spaceSlug,
  credentials,
  selectedId,
  onSelect,
  onCredentialsChanged,
}: WorkflowCredentialPickerProps) {
  const { toneLocale, t } = useI18n();

  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<string>("http_bearer");
  const [basicUsername, setBasicUsername] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [headerName, setHeaderName] = useState("X-API-Key");
  const [domainsInput, setDomainsInput] = useState("");
  const [errMsg, setErrMsg] = useState("");

  const handleCreate = async () => {
    if (!name.trim() || !secretValue.trim() || (kind === "basic" && !basicUsername.trim())) {
      setErrMsg(
        kind === "basic"
          ? pickLocalized(
              toneLocale,
              "请填写凭据名称、用户名与密码",
              "Please provide credential name, username, and password",
            )
          : pickLocalized(
              toneLocale,
              "请填写凭据名称与密钥值",
              "Please provide credential name and secret",
            ),
      );
      return;
    }
    setBusy(true);
    setErrMsg("");
    try {
      const allowedDomains = domainsInput
        .split(",")
        .map((d) => d.trim())
        .filter(Boolean);
      const secretPayload: Record<string, unknown> =
        kind === "api_key"
          ? { header_name: headerName.trim() || "X-API-Key", api_key: secretValue.trim() }
          : kind === "basic"
            ? { username: basicUsername.trim(), password: secretValue.trim() }
            : { token: secretValue.trim() };
      const created = await apiWorkflowsStudio.createWorkflowCredential(spaceSlug, {
        name: name.trim(),
        kind,
        provider_kind: kind,
        secret: secretPayload,
        allowed_domains: allowedDomains,
      });
      toneToast.success(pickLocalized(toneLocale, "加密凭据已保存", "Encrypted credential saved"));
      setName("");
      setBasicUsername("");
      setSecretValue("");
      setDomainsInput("");
      setCreating(false);
      onCredentialsChanged();
      if (created?.id) onSelect(created.id);
    } catch (err) {
      setErrMsg(formatHumanError(err, t).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (credId: string) => {
    setBusy(true);
    try {
      await apiWorkflowsStudio.deleteWorkflowCredential(credId);
      if (selectedId === credId) onSelect("");
      onCredentialsChanged();
      toneToast.success(pickLocalized(toneLocale, "凭据已删除", "Credential deleted"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
          <KeyRound
            aria-hidden="true"
            className="h-3.5 w-3.5 text-[var(--tone-accent)]"
            strokeWidth={TONE_ICON_STROKE}
          />
          {pickLocalized(toneLocale, "托管凭据（加密保存）", "Vault Credential")}
        </span>
        <ToneButton
          size="xs"
          variant="ghost"
          onClick={() => {
            setCreating((v) => !v);
            setErrMsg("");
          }}
        >
          <Plus className="mr-1 h-3 w-3" strokeWidth={TONE_ICON_STROKE} />
          {creating
            ? pickLocalized(toneLocale, "收起", "Cancel")
            : pickLocalized(toneLocale, "新建凭据", "New")}
        </ToneButton>
      </div>

      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ToneSelect
            value={selectedId || "__none__"}
            onValueChange={(v) => onSelect(v === "__none__" ? "" : v)}
            options={[
              {
                value: "__none__",
                label: pickLocalized(toneLocale, "不绑定凭据", "No credential"),
              },
              ...credentials.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.kind || c.provider_kind || "secret"})`,
              })),
            ]}
          />
        </div>
        {selectedId && (
          <ToneButton
            size="icon-sm"
            variant="ghost"
            disabled={busy}
            aria-label={pickLocalized(toneLocale, "删除当前凭据", "Delete selected credential")}
            onClick={() => handleDelete(selectedId)}
          >
            <Trash2
              className="h-3.5 w-3.5 text-[var(--tone-danger)]"
              strokeWidth={TONE_ICON_STROKE}
            />
          </ToneButton>
        )}
      </div>

      {creating && (
        <div
          className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2.5"
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              void handleCreate();
            }
          }}
        >
          <div className="space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "凭据名称", "Credential Name")}</ToneLabel>
            <ToneInput
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={pickLocalized(toneLocale, "例如：CRM 接口令牌", "e.g. CRM API Token")}
              className="sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "认证方式", "Auth Kind")}</ToneLabel>
            <ToneSelect
              value={kind}
              onValueChange={setKind}
              options={CREDENTIAL_KINDS.map((k) => ({
                value: k.value,
                label: pickLocalized(toneLocale, k.zh, k.en),
              }))}
            />
          </div>
          {kind === "api_key" && (
            <div className="space-y-1">
              <ToneLabel>{pickLocalized(toneLocale, "请求头名称", "Header Name")}</ToneLabel>
              <ToneInput
                value={headerName}
                onChange={(e) => setHeaderName(e.target.value)}
                placeholder="X-API-Key"
                className="font-mono sm:text-xs"
              />
            </div>
          )}
          {kind === "basic" && (
            <div className="space-y-1">
              <ToneLabel>{pickLocalized(toneLocale, "用户名 (Username)", "Username")}</ToneLabel>
              <ToneInput
                value={basicUsername}
                onChange={(e) => setBasicUsername(e.target.value)}
                placeholder="service-user"
                className="font-mono sm:text-xs"
              />
            </div>
          )}
          <div className="space-y-1">
            <ToneLabel>
              {kind === "basic"
                ? pickLocalized(toneLocale, "密码（保存后不可回显）", "Password (write-only)")
                : pickLocalized(
                    toneLocale,
                    "密钥值（保存后不可回显）",
                    "Secret Value (write-only)",
                  )}
            </ToneLabel>
            <ToneInput
              type="password"
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              placeholder={kind === "basic" ? "••••••••" : "sk-..."}
              className="font-mono sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>
              {pickLocalized(
                toneLocale,
                "允许发送的目标域名（逗号分隔，可选）",
                "Allowed Domains (comma-separated)",
              )}
            </ToneLabel>
            <ToneInput
              value={domainsInput}
              onChange={(e) => setDomainsInput(e.target.value)}
              placeholder="api.example.com, hooks.example.com"
              className="font-mono sm:text-xs"
            />
          </div>
          {errMsg && (
            <ToneAlert
              tone="destructive"
              title={pickLocalized(toneLocale, "无法保存凭据", "Could not save credential")}
            >
              {errMsg}
            </ToneAlert>
          )}
          <div className="flex justify-end">
            <ToneButton
              size="sm"
              variant="secondary"
              loading={busy}
              onClick={() => void handleCreate()}
            >
              {pickLocalized(toneLocale, "加密保存", "Save Encrypted")}
            </ToneButton>
          </div>
        </div>
      )}
    </div>
  );
}
