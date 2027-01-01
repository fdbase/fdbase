/**
 * McpImportDryRunDialog — ZC-13 `{"mcpServers": ...}` JSON importer with
 * Dry-Run conflict preview and 3-state merge (`skip` [default] | `merge` | `overwrite`).
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  CreateMcpServerRequest,
  McpServerSummary,
  McpTransport,
  UpdateMcpServerRequest,
} from "../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import type { ConflictMergeStrategy } from "./ai/providerTemplateCodec";
import { st } from "./settingsI18n";

export interface ParsedMcpImportEntry {
  name: string;
  transport: McpTransport;
  endpoint_url?: string;
  command?: string;
  args: string[];
  headers_json?: Record<string, unknown>;
  allow_private: boolean;
}

export interface McpImportPlanItem {
  key: string;
  incoming: ParsedMcpImportEntry;
  existing: McpServerSummary | null;
  status: "new" | "conflict";
  strategy: ConflictMergeStrategy;
}

export function parseMcpServersImportJson(
  raw: string,
): { ok: true; entries: ParsedMcpImportEntry[] } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "JSON must be an object containing mcpServers" };
    }
    const root = parsed as Record<string, unknown>;
    const container =
      root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
        ? (root.mcpServers as Record<string, unknown>)
        : root;

    const entries: ParsedMcpImportEntry[] = [];
    for (const [serverName, rawDef] of Object.entries(container)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const def = rawDef as Record<string, unknown>;
      const urlVal =
        typeof def.url === "string"
          ? def.url.trim()
          : typeof def.endpoint_url === "string"
            ? def.endpoint_url.trim()
            : "";
      const cmdVal = typeof def.command === "string" ? def.command.trim() : "";
      if (!urlVal && !cmdVal) continue;

      const transport: McpTransport = urlVal ? "http" : "stdio";
      const args = Array.isArray(def.args)
        ? def.args.filter((a): a is string => typeof a === "string")
        : [];
      const headersObj =
        def.headers && typeof def.headers === "object" && !Array.isArray(def.headers)
          ? (def.headers as Record<string, unknown>)
          : undefined;
      const isLocalUrl =
        /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(urlVal);

      entries.push({
        name: serverName.trim(),
        transport,
        ...(urlVal ? { endpoint_url: urlVal } : {}),
        ...(cmdVal ? { command: cmdVal } : {}),
        args,
        ...(headersObj ? { headers_json: headersObj } : {}),
        allow_private: Boolean(def.allow_private ?? isLocalUrl),
      });
    }

    if (entries.length === 0) {
      return { ok: false, error: "No valid MCP servers found in mcpServers" };
    }
    return { ok: true, entries };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON",
    };
  }
}

export function planMcpImportDryRun(
  entries: readonly ParsedMcpImportEntry[],
  existingServers: readonly McpServerSummary[],
): McpImportPlanItem[] {
  return entries.map((incoming, idx) => {
    const matched =
      existingServers.find(
        (srv) => srv.name.trim().toLowerCase() === incoming.name.trim().toLowerCase(),
      ) ?? null;
    return {
      key: `${incoming.name}:${idx}`,
      incoming,
      existing: matched,
      status: matched ? "conflict" : "new",
      // Default to `skip` on conflict so existing MCP configs are never silently overwritten
      strategy: matched ? "skip" : "overwrite",
    };
  });
}

export function buildMcpConflictUpdate(
  existing: McpServerSummary,
  incoming: ParsedMcpImportEntry,
  strategy: ConflictMergeStrategy,
): UpdateMcpServerRequest | null {
  if (strategy === "skip") return null;
  if (strategy === "overwrite") {
    return {
      name: incoming.name,
      allow_private: incoming.allow_private,
      ...(incoming.transport === "http"
        ? { endpoint_url: incoming.endpoint_url }
        : { command: incoming.command, args: incoming.args }),
      ...(incoming.headers_json ? { headers_json: incoming.headers_json } : {}),
    };
  }
  // `merge`: preserve existing endpoint/command when present, union args & keep existing allow_private if true
  const mergedArgs = Array.from(
    new Set([...(existing.args ?? []), ...incoming.args]),
  );
  return {
    name: existing.name,
    allow_private: existing.allow_private || incoming.allow_private,
    ...(existing.transport === "http"
      ? { endpoint_url: existing.endpoint_url || incoming.endpoint_url }
      : { command: existing.command || incoming.command, args: mergedArgs }),
    ...(incoming.headers_json ? { headers_json: incoming.headers_json } : {}),
  };
}

export interface McpImportDryRunDialogProps {
  open: boolean;
  spaceId: string;
  existingServers: () => McpServerSummary[];
  onClose: () => void;
  onImported: (servers: McpServerSummary[]) => void;
}

export function McpImportDryRunDialog(
  props: McpImportDryRunDialogProps,
): JSX.Element {
  const rawJson = signal("");
  const parseError = signal<string | null>(null);
  const plan = signal<McpImportPlanItem[]>([]);
  const applying = signal(false);

  effect(() => {
    if (!props.open) return;
    parseError.set(null);
    plan.set([]);
    applying.set(false);
  });

  const strategyItems = (): ToneSegmentedItem<ConflictMergeStrategy>[] => [
    { value: "skip", label: st("template.strategySkip") },
    { value: "merge", label: st("template.strategyMerge") },
    { value: "overwrite", label: st("template.strategyOverwrite") },
  ];

  const handlePreview = () => {
    const parsed = parseMcpServersImportJson(rawJson());
    if (!parsed.ok) {
      parseError.set(parsed.error);
      plan.set([]);
      return;
    }
    parseError.set(null);
    plan.set(planMcpImportDryRun(parsed.entries, props.existingServers()));
  };

  const handleStrategyChange = (key: string, strategy: ConflictMergeStrategy) => {
    plan.update((items) =>
      items.map((item) => (item.key === key ? { ...item, strategy } : item)),
    );
  };

  const handleApply = async () => {
    const items = plan();
    if (items.length === 0 || applying()) return;
    applying.set(true);
    const touched: McpServerSummary[] = [];
    let created = 0;
    let updated = 0;
    let skipped = 0;

    try {
      for (const item of items) {
        if (item.status === "new") {
          const payload: CreateMcpServerRequest = {
            space_id: props.spaceId,
            name: item.incoming.name,
            transport: item.incoming.transport,
            allow_private: item.incoming.allow_private,
            ...(item.incoming.transport === "http"
              ? { endpoint_url: item.incoming.endpoint_url }
              : { command: item.incoming.command, args: item.incoming.args }),
            ...(item.incoming.headers_json
              ? { headers_json: item.incoming.headers_json }
              : {}),
          };
          const res = await apiClient.createMcpServer(payload);
          touched.push(res);
          created += 1;
        } else if (item.existing) {
          const patch = buildMcpConflictUpdate(
            item.existing,
            item.incoming,
            item.strategy,
          );
          if (!patch) {
            skipped += 1;
          } else {
            const res = await apiClient.updateMcpServer(item.existing.id, patch);
            touched.push(res);
            updated += 1;
          }
        }
      }

      pushToast({
        title: st("template.importedToast", { created, updated, skipped }),
        severity: "success",
      });
      props.onImported(touched);
      props.onClose();
    } catch (err) {
      parseError.set(err instanceof Error ? err.message : String(err));
    } finally {
      applying.set(false);
    }
  };

  return (
    <If when={props.open}>
      <ToneDialog
        open={props.open}
        title={st("mcp.importTitle")}
        widthClass="w-[560px]"
        testID="mcp-import-dryrun-dialog"
        onClose={() => {
          if (!applying()) props.onClose();
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              disabled={applying()}
              onPress={() => props.onClose()}
            />
            <If when={plan().length > 0}>
              <ToneButton
                variant="primary"
                label={st("template.applyBtn")}
                busy={applying()}
                testID="mcp-import-apply-btn"
                onPress={() => void handleApply()}
              />
            </If>
          </>
        }
      >
        <View class="gap-3">
          <ToneInput
            multiline={true}
            placeholder={st("mcp.importPlaceholder")}
            value={rawJson()}
            inputClass="font-mono text-xs min-h-[100px]"
            testID="mcp-import-json-input"
            onChange={(v) => {
              rawJson.set(v);
              if (parseError()) parseError.set(null);
            }}
          />

          <View class="flex-row justify-end">
            <ToneButton
              variant="secondary"
              size="sm"
              label={st("template.previewBtn")}
              testID="mcp-import-preview-btn"
              onPress={handlePreview}
            />
          </View>

          <If when={Boolean(parseError())}>
            <Text class="text-xs text-destructive" testID="mcp-import-error">
              {parseError()}
            </Text>
          </If>

          <If when={plan().length > 0}>
            <View
              style={G2}
              testID="mcp-import-plan-list"
              class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
            >
              <Each of={plan()} key={(item) => item.key}>
                {(item, idx) => (
                  <View
                    class={`px-3.5 py-2.5 flex-row items-center justify-between gap-2 ${idx() > 0 ? "border-t border-border" : ""}`}
                  >
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-xs font-medium text-foreground truncate">
                          {item().incoming.name}
                        </Text>
                        <ToneBadge
                          label={
                            item().status === "conflict"
                              ? st("template.statusConflict")
                              : st("template.statusNew")
                          }
                          tone={item().status === "conflict" ? "warning" : "success"}
                        />
                      </View>
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {item().incoming.transport === "http"
                          ? (item().incoming.endpoint_url ?? "")
                          : `${item().incoming.command ?? ""} ${item().incoming.args.join(" ")}`.trim()}
                      </Text>
                    </View>

                    <If when={item().status === "conflict"}>
                      <ToneSegmented
                        size="sm"
                        items={strategyItems()}
                        value={() => item().strategy}
                        accessibilityLabel={item().incoming.name}
                        class="w-[216px] shrink-0"
                        onChange={(next) => handleStrategyChange(item().key, next)}
                      />
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </ToneDialog>
    </If>
  );
}
