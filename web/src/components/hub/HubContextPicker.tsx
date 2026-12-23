import {
  AtSign,
  Check,
  ChevronDown,
  Cloud,
  FileText,
  Folder,
  FolderPlus,
  Laptop,
  Search,
} from "lucide-react";

import { EcosystemLogo, hasBuiltinLogo } from "@/components/ProviderLogo";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { TonePopover } from "@/components/ui/popover";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { type DesktopDiscoveredCliAgent, formatDesktopPathTail } from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri } from "@/lib/navigation";
import type { FileEntry } from "@/types";

export interface HubContextPickerProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  spaceName: string;
  selectedSpaceSlug: string;
  contextSearch: string;
  onContextSearchChange: (q: string) => void;
  loadingFiles: boolean;
  searchingContext: boolean;
  spaceFiles: ReadonlyArray<FileEntry>;
  contextSearchHits: ReadonlyArray<{ uri: string; label: string; kind: string }>;
  onInsertResourceMention: (uri: string, label: string) => void;
  onInsertFileByPath: (relPath: string) => void;
}

export function HubContextPicker({
  open,
  onOpenChange,
  spaceName,
  selectedSpaceSlug,
  contextSearch,
  onContextSearchChange,
  loadingFiles,
  searchingContext,
  spaceFiles,
  contextSearchHits,
  onInsertResourceMention,
  onInsertFileByPath,
}: HubContextPickerProps) {
  const { toneLocale, t } = useI18n();

  return (
    <TonePopover
      open={open}
      onOpenChange={onOpenChange}
      side="top"
      align="start"
      showClose
      title={t("hub.contextPickerTitle", { space: spaceName })}
      locale={toneLocale}
      className="w-80 max-w-[calc(100vw-2rem)] p-3"
      trigger={
        <ToneButton
          variant={open ? "secondary" : "ghost"}
          size="icon-sm"
          className="tone-touch-target shrink-0"
          aria-label={t("hub.insertContext")}
          title={t("hub.insertContext")}
        >
          <AtSign aria-hidden="true" size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      }
    >
      <div className="space-y-2">
        <ToneInput
          size="sm"
          clearable
          value={contextSearch}
          onChange={(e) => onContextSearchChange(e.target.value)}
          onClear={() => onContextSearchChange("")}
          placeholder={t("hub.contextPickerSearch")}
          aria-label={t("hub.contextPickerSearch")}
          leadingIcon={
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
        />
        <ToneScrollArea maxHeight="13rem">
          {loadingFiles || searchingContext ? (
            <div className="space-y-2 py-1">
              <ToneSkeleton className="h-7 w-full" />
              <ToneSkeleton className="h-7 w-full" />
              <ToneSkeleton className="h-7 w-4/5" />
            </div>
          ) : contextSearch.trim() ? (
            (() => {
              const qLower = contextSearch.trim().toLowerCase();
              const localMatches = spaceFiles
                .filter((f) => f.rel_path.toLowerCase().includes(qLower))
                .map((f) => ({
                  uri: buildFdbUri({
                    spaceSlug: selectedSpaceSlug,
                    kind: "file",
                    target: f.rel_path,
                  }),
                  label: f.rel_path,
                  kind: "file",
                }));
              const merged = [...localMatches];
              const seenUris = new Set(localMatches.map((m) => m.uri));
              for (const hit of contextSearchHits) {
                if (!seenUris.has(hit.uri)) {
                  seenUris.add(hit.uri);
                  merged.push(hit);
                }
              }
              if (merged.length === 0) {
                return (
                  <div className="py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("hub.contextPickerEmpty")}
                  </div>
                );
              }
              return (
                <div className="space-y-0.5">
                  {merged.slice(0, 25).map((item) => (
                    <ToneButton
                      key={item.uri}
                      variant="ghost"
                      size="sm"
                      onClick={() => onInsertResourceMention(item.uri, item.label)}
                      className="w-full justify-start gap-2 px-2 text-left font-mono text-[length:var(--tone-text-xs)] font-normal"
                    >
                      <FileText
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="truncate">{item.label}</span>
                    </ToneButton>
                  ))}
                </div>
              );
            })()
          ) : spaceFiles.length === 0 ? (
            <div className="py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("hub.contextPickerEmpty")}
            </div>
          ) : (
            <div className="space-y-0.5">
              {spaceFiles.slice(0, 25).map((f) => (
                <ToneButton
                  key={f.rel_path}
                  variant="ghost"
                  size="sm"
                  onClick={() => onInsertFileByPath(f.rel_path)}
                  className="w-full justify-start gap-2 px-2 text-left font-mono text-[length:var(--tone-text-xs)] font-normal"
                >
                  <FileText
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="truncate">{f.rel_path}</span>
                </ToneButton>
              ))}
            </div>
          )}
        </ToneScrollArea>
      </div>
    </TonePopover>
  );
}

export interface HubExecTargetPickerProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  execTarget: string;
  onSelectExecTarget: (target: string) => void;
  desktopHarnesses: ReadonlyArray<DesktopDiscoveredCliAgent>;
  desktopAllowedRoots: ReadonlyArray<string>;
  selectedWorkDir: string;
  onSelectWorkDir: (dir: string) => void;
  onAddWorkDir: () => void;
}

export function HubExecTargetPicker({
  open,
  onOpenChange,
  execTarget,
  onSelectExecTarget,
  desktopHarnesses,
  desktopAllowedRoots,
  selectedWorkDir,
  onSelectWorkDir,
  onAddWorkDir,
}: HubExecTargetPickerProps) {
  const { toneLocale, t } = useI18n();

  return (
    <TonePopover
      open={open}
      onOpenChange={onOpenChange}
      side="top"
      align="start"
      showClose
      title={t("hub.exec.targetAria")}
      locale={toneLocale}
      className="w-72 max-w-[calc(100vw-2rem)] p-2.5"
      trigger={
        <ToneButton
          variant="ghost"
          size="sm"
          className="tone-touch-target max-w-[200px] shrink-0 gap-1 px-2 whitespace-nowrap text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          aria-label={t("hub.exec.targetAria")}
        >
          {execTarget === "cloud" ? (
            <>
              <Cloud
                aria-hidden="true"
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 text-[var(--tone-ink-muted)]"
              />
              <span>{t("hub.exec.cloud")}</span>
            </>
          ) : (
            <>
              {hasBuiltinLogo(execTarget.slice("local:".length)) ? (
                <EcosystemLogo
                  tool={execTarget.slice("local:".length)}
                  size={14}
                  variant="duotone"
                  className="shrink-0"
                />
              ) : (
                <Laptop
                  aria-hidden="true"
                  size={13}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="shrink-0 text-[var(--tone-ink-muted)]"
                />
              )}
              <span className="truncate">
                {desktopHarnesses.find((h) => h.id === execTarget.slice("local:".length))
                  ?.display_name || execTarget.slice("local:".length)}
                {selectedWorkDir ? ` (${formatDesktopPathTail(selectedWorkDir)})` : ""}
              </span>
            </>
          )}
          <ChevronDown
            aria-hidden="true"
            size={12}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-ink-faint)]"
          />
        </ToneButton>
      }
    >
      <div className="space-y-2">
        <div className="space-y-0.5">
          <ToneButton
            variant={execTarget === "cloud" ? "secondary" : "ghost"}
            size="sm"
            onClick={() => {
              onSelectExecTarget("cloud");
              onOpenChange(false);
            }}
            className="w-full justify-between px-2 font-normal"
          >
            <span className="inline-flex items-center gap-2">
              <Cloud
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("hub.exec.cloud")}</span>
            </span>
            {execTarget === "cloud" && (
              <Check
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--tone-accent)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            )}
          </ToneButton>
          {desktopHarnesses.map((agent) => {
            const val = `local:${agent.id}`;
            const active = execTarget === val;
            return (
              <ToneButton
                key={agent.id}
                variant={active ? "secondary" : "ghost"}
                size="sm"
                onClick={() => onSelectExecTarget(val)}
                className="w-full justify-between px-2 font-normal"
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  {hasBuiltinLogo(agent.id) ? (
                    <EcosystemLogo
                      tool={agent.id}
                      size={14}
                      variant="duotone"
                      className="shrink-0"
                    />
                  ) : (
                    <Laptop
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  <span className="truncate">{agent.display_name || agent.id}</span>
                </span>
                {active && (
                  <Check
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
              </ToneButton>
            );
          })}
        </div>

        {execTarget.startsWith("local:") && (
          <div className="space-y-1 border-t border-[var(--tone-border-subtle)] pt-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("hub.exec.workDir")}
              </span>
              <ToneButton variant="ghost" size="xs" onClick={onAddWorkDir}>
                <FolderPlus
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("hub.exec.pickFolder")}
              </ToneButton>
            </div>
            <ToneScrollArea maxHeight="8rem" viewportClassName="space-y-0.5">
              {desktopAllowedRoots.map((root) => (
                <ToneButton
                  key={root}
                  variant={selectedWorkDir === root ? "secondary" : "ghost"}
                  size="xs"
                  onClick={() => {
                    onSelectWorkDir(root);
                    onOpenChange(false);
                  }}
                  title={root}
                  className="w-full justify-between gap-2 px-2 font-mono font-normal"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <Folder
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span className="truncate">{formatDesktopPathTail(root)}</span>
                  </span>
                  {selectedWorkDir === root && (
                    <Check
                      aria-hidden="true"
                      className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                </ToneButton>
              ))}
            </ToneScrollArea>
          </div>
        )}
      </div>
    </TonePopover>
  );
}
