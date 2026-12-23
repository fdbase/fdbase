"use client";

/* @tone-ui-primitive */

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSelect } from "@/components/ui/select";
import { toneCn } from "@/lib/tone-cn";
import { type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { resolveToneTransition, TONE_DURATIONS, TONE_EASE_OUT } from "@/lib/tone-motion";
import {
  isImeComposing,
  triggerToneHaptic,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { Eye, EyeOff, KeyRound, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";

export interface ToneApiKeyItem {
  id: string;
  name: string;
  prefix: string;
  secret?: string;
  scope: string;
  createdAt?: string;
  lastUsed?: string;
  expiresAt?: string;
  status?: "active" | "expiring" | "expired";
}

export interface ToneApiKeyListProps {
  items: ReadonlyArray<ToneApiKeyItem>;
  scopes?: ReadonlyArray<{ value: string; label: string }>;
  onCreate?: (payload: { name: string; scope: string }) => ToneApiKeyItem | void;
  onRotate?: (id: string) => void;
  onRevoke?: (id: string) => void;
  locale?: ToneLocale;
  className?: string;
}

export function ToneApiKeyList({
  items,
  scopes,
  onCreate,
  onRotate,
  onRevoke,
  locale: localeProp,
  className = "",
}: ToneApiKeyListProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = activeLocale === "zh" || activeLocale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const resolvedScopes = scopes ?? [
    { value: "read-write", label: "read-write" },
    { value: "read-only", label: "read-only" },
  ];
  const [name, setName] = React.useState("");
  const [scope, setScope] = React.useState(resolvedScopes[0]?.value ?? "read-write");
  const [revealedIds, setRevealedIds] = React.useState<Set<string>>(() => new Set());
  const [confirmRevokeId, setConfirmRevokeId] = React.useState<string | null>(null);
  const [justCreated, setJustCreated] = React.useState<ToneApiKeyItem | null>(null);

  const toggleReveal = (id: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || !onCreate) return;
    const created = onCreate({ name: trimmed, scope });
    if (created) {
      setJustCreated(created);
      setRevealedIds((prev) => new Set(prev).add(created.id));
    }
    setName("");
    triggerToneHaptic("success");
    triggerToneSound("confirm");
  };

  return (
    <div data-slot="tone-api-key-list" className={toneCn("space-y-3", className)}>
      {onCreate && (
        <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2">
          <div className="min-w-[180px] flex-1">
            <ToneInput
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e) && e.key === "Enter") {
                  e.preventDefault();
                }
              }}
              leadingIcon={
                <KeyRound size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
              placeholder={isZh ? "输入密钥用途，例如 Edge CI..." : "Key name, e.g. Edge CI..."}
            />
          </div>
          <div className="w-36">
            <ToneSelect size="sm" value={scope} onValueChange={setScope} options={resolvedScopes} />
          </div>
          <ToneButton type="submit" variant="primary" size="md" disabled={!name.trim()}>
            <Plus size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{isZh ? "生成密钥" : "Create key"}</span>
          </ToneButton>
        </form>
      )}

      <ToneCollapse open={Boolean(justCreated && justCreated.secret)} unmountOnExit>
        {justCreated && justCreated.secret && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <div
                style={{ fontSize: "var(--tone-text-caption)" }}
                className="font-semibold text-[var(--tone-ink)]"
              >
                {isZh ? "新密钥已生成 — 请立即复制保存" : "New key created — copy and store it now"}
              </div>
              <code
                style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                className="block truncate text-[var(--tone-ink)]"
              >
                {justCreated.secret}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <ToneCopyButton
                value={justCreated.secret}
                label={isZh ? "复制完整密钥" : "Copy secret"}
                copiedLabel={isZh ? "已复制" : "Copied"}
                variant="secondary"
                size="sm"
              />
              <button
                type="button"
                aria-label={isZh ? "关闭提示" : "Dismiss"}
                onClick={() => setJustCreated(null)}
                className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
              >
                <X size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </div>
          </div>
        )}
      </ToneCollapse>

      <div
        data-slot="card"
        className="tone-card divide-y divide-[var(--tone-border-subtle)] overflow-hidden"
      >
        {items.length === 0 ? (
          <div
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="py-8 text-center text-[var(--tone-ink-muted)]"
          >
            {isZh ? "尚未创建 API 密钥" : "No API keys configured"}
          </div>
        ) : (
          items.map((item) => {
            const hasSecret = Boolean(item.secret && item.secret.trim().length > 0);
            const revealed = hasSecret && revealedIds.has(item.id);
            const isConfirming = confirmRevokeId === item.id;
            return (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-[min(100%,14rem)] flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      style={{ fontSize: "var(--tone-text-caption)" }}
                      className="min-w-0 font-medium break-words text-[var(--tone-ink)]"
                    >
                      {item.name}
                    </span>
                    <ToneBadge tone="neutral">{item.scope}</ToneBadge>
                    {item.status === "expiring" && (
                      <ToneBadge tone="warning">{isZh ? "即将过期" : "Expiring"}</ToneBadge>
                    )}
                    {item.status === "expired" && (
                      <ToneBadge tone="destructive">{isZh ? "已过期" : "Expired"}</ToneBadge>
                    )}
                  </div>
                  <div
                    style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                    className="flex flex-wrap items-center gap-2 text-[var(--tone-ink-muted)]"
                  >
                    <span className="min-w-0 break-all">
                      {revealed ? item.secret : `${item.prefix}••••••••••••`}
                    </span>
                    {item.createdAt && (
                      <>
                        <span>·</span>
                        <span>{item.createdAt}</span>
                      </>
                    )}
                    {item.lastUsed && (
                      <>
                        <span>·</span>
                        <span>{item.lastUsed}</span>
                      </>
                    )}
                    {item.expiresAt && (
                      <>
                        <span>·</span>
                        <span>{isZh ? `到期 ${item.expiresAt}` : `Exp ${item.expiresAt}`}</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                  {hasSecret && item.secret && (
                    <>
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        aria-label={
                          revealed
                            ? isZh
                              ? "隐藏密钥"
                              : "Hide key"
                            : isZh
                              ? "显示密钥"
                              : "Reveal key"
                        }
                        onClick={() => toggleReveal(item.id)}
                      >
                        {revealed ? (
                          <EyeOff size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        ) : (
                          <Eye size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        )}
                      </ToneButton>
                      <ToneCopyButton
                        value={item.secret}
                        label={isZh ? "复制" : "Copy"}
                        copiedLabel={isZh ? "已复制" : "Copied"}
                        variant="secondary"
                        size="sm"
                      />
                    </>
                  )}
                  {onRotate && (
                    <ToneButton variant="ghost" size="sm" onClick={() => onRotate(item.id)}>
                      <RotateCcw size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      <span>{isZh ? "轮换" : "Rotate"}</span>
                    </ToneButton>
                  )}
                  {onRevoke && (
                    <AnimatePresence mode="wait" initial={false}>
                      {isConfirming ? (
                        <motion.div
                          key="confirm"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
                          transition={resolveToneTransition(
                            { duration: TONE_DURATIONS.control, ease: TONE_EASE_OUT },
                            motionMode,
                          )}
                          className="inline-flex items-center gap-1"
                        >
                          <ToneButton
                            variant="ghost"
                            size="sm"
                            onClick={() => setConfirmRevokeId(null)}
                          >
                            {isZh ? "取消" : "Cancel"}
                          </ToneButton>
                          <ToneButton
                            variant="destructive"
                            size="sm"
                            onClick={() => {
                              onRevoke(item.id);
                              setConfirmRevokeId(null);
                            }}
                          >
                            {isZh ? "确认吊销" : "Confirm"}
                          </ToneButton>
                        </motion.div>
                      ) : (
                        <motion.div
                          key="revoke"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
                          transition={resolveToneTransition(
                            { duration: TONE_DURATIONS.micro, ease: TONE_EASE_OUT },
                            motionMode,
                          )}
                          className="inline-flex"
                        >
                          <ToneButton
                            variant="ghost"
                            size="icon"
                            aria-label={isZh ? "吊销密钥" : "Revoke key"}
                            onClick={() => setConfirmRevokeId(item.id)}
                          >
                            <Trash2 size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          </ToneButton>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
