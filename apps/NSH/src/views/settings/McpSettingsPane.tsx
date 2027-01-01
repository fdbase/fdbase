/**
 * McpSettingsPane — PG17 Outbound MCP Server management (`/api/v1/mcp/servers*`)
 * with Stdio/HTTP/SSE form, JSON paste import with Dry-Run conflict preview & 3-way merge
 * (`skip` default / `merge` / `overwrite`), live health/circuit reset, Sync, per-tool
 * `disabled_tools` toggle (prunes LLM schema to save tokens), and per-tool latency/error stats
 * (ZC-13, ZC-30).
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeServer, activeServerId, activeSpaceId, pushToast } from "../../lib/store";
import type {
  CreateMcpServerRequest,
  ImportMergeAction,
  McpDiscoveredTool,
  McpServerSummary,
  McpTransport,
  UpdateMcpServerRequest,
} from "../../lib/types";
import {
  G2,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";

export interface ParsedMcpImportEntry {
  name: string;
  transport: McpTransport;
  endpoint_url?: string | null;
  command?: string | null;
  args: string[];
  headers_json?: Record<string, unknown> | null;
  allow_private?: boolean;
}

export interface McpImportPreviewRow {
  entry: ParsedMcpImportEntry;
  existing: McpServerSummary | null;
  conflictStatus: "new" | "conflict";
  action: ImportMergeAction;
}

function normalizeImportObject(name: string, raw: Record<string, unknown>): ParsedMcpImportEntry {
  const rawUrl =
    typeof raw.url === "string"
      ? raw.url
      : typeof raw.endpoint_url === "string"
        ? raw.endpoint_url
        : typeof raw.serverUrl === "string"
          ? raw.serverUrl
          : null;
  const rawCmd = typeof raw.command === "string" ? raw.command : null;
  const rawTransport = String(raw.transport ?? raw.type ?? "").toLowerCase();
  const transport: McpTransport =
    rawTransport === "stdio" || (!rawUrl && Boolean(rawCmd)) ? "stdio" : "http";
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
  const rawHeaders = raw.headers ?? raw.headers_json;
  const headers =
    rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)
      ? (rawHeaders as Record<string, unknown>)
      : null;
  return {
    name: name.trim(),
    transport,
    endpoint_url: transport === "http" ? (rawUrl?.trim() || null) : null,
    command: transport === "stdio" ? (rawCmd?.trim() || null) : null,
    args,
    headers_json: headers,
    allow_private: Boolean(raw.allow_private),
  };
}

/** Parses standard `{"mcpServers": {...}}` or direct name->config JSON into import entries. */
export function parseMcpJsonImport(rawJson: string): {
  entries: ParsedMcpImportEntry[];
  error: string | null;
} {
  const trimmed = rawJson.trim();
  if (!trimmed) return { entries: [], error: t("settings.providers.invalidJson") };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { entries: [], error: t("settings.providers.invalidJson") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { entries: [], error: t("settings.providers.invalidJson") };
  }
  const obj = parsed as Record<string, unknown>;
  const mapSource =
    obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : obj;

  const entries: ParsedMcpImportEntry[] = [];
  for (const [key, val] of Object.entries(mapSource)) {
    if (!key.trim() || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const entry = normalizeImportObject(key, val as Record<string, unknown>);
    if (entry.transport === "http" && !entry.endpoint_url) continue;
    if (entry.transport === "stdio" && !entry.command) continue;
    entries.push(entry);
  }
  return entries.length === 0
    ? { entries: [], error: t("settings.providers.invalidJson") }
    : { entries, error: null };
}

/** Builds a Dry-Run conflict preview where conflicts default to `skip` (never silent overwrite). */
export function buildMcpImportDryRun(
  entries: readonly ParsedMcpImportEntry[],
  existing: readonly McpServerSummary[],
): McpImportPreviewRow[] {
  const byName = new Map(existing.map((s) => [s.name.trim().toLowerCase(), s]));
  return entries.map((entry) => {
    const matched = byName.get(entry.name.trim().toLowerCase()) ?? null;
    return {
      entry,
      existing: matched,
      conflictStatus: matched ? "conflict" : "new",
      action: matched ? "skip" : "create",
    };
  });
}

/** Builds PATCH payload for `merge` (preserves disabled_tools) vs `overwrite`. */
export function computeMergedMcpUpdate(
  existing: McpServerSummary,
  incoming: ParsedMcpImportEntry,
  action: "merge" | "overwrite",
): UpdateMcpServerRequest {
  if (action === "merge") {
    return {
      endpoint_url: incoming.endpoint_url ?? existing.endpoint_url ?? null,
      command: incoming.command ?? existing.command ?? null,
      args: incoming.args.length > 0 ? incoming.args : existing.args,
      ...(incoming.headers_json ? { headers_json: incoming.headers_json } : {}),
      disabled_tools: existing.disabled_tools,
    };
  }
  return {
    name: incoming.name,
    endpoint_url: incoming.endpoint_url ?? null,
    command: incoming.command ?? null,
    args: incoming.args,
    headers_json: incoming.headers_json ?? null,
    allow_private: incoming.allow_private ?? false,
    disabled_tools: [],
  };
}

/** Computes next `disabled_tools` array when toggling a single discovered tool. */
export function toggleDisabledTool(
  currentDisabled: readonly string[],
  toolName: string,
  enabled: boolean,
): string[] {
  const set = new Set(currentDisabled);
  if (enabled) set.delete(toolName);
  else set.add(toolName);
  return Array.from(set).sort();
}

/** Returns tool names to disable when keeping only `read_only` tools enabled. */
export function keepReadOnlyToolsDisabledList(tools: readonly McpDiscoveredTool[]): string[] {
  return tools.filter((tool) => !tool.read_only).map((tool) => tool.name).sort();
}

function isCircuitOpen(server: McpServerSummary): boolean {
  if (!server.circuit_open_until) return false;
  const ts = Date.parse(server.circuit_open_until);
  return Number.isFinite(ts) ? ts > Date.now() : true;
}

function healthBadgeForServer(server: McpServerSummary): { label: string; tone: ToneBadgeTone } {
  if (!server.enabled) return { label: t("widget.badge.disabled"), tone: "neutral" };
  if (isCircuitOpen(server)) return { label: t("settings.mcp.circuitOpen"), tone: "danger" };
  if (server.last_error && server.consecutive_failures > 0) {
    return { label: t("widget.badge.error"), tone: "warning" };
  }
  if (server.last_healthy_at) return { label: t("widget.badge.ok"), tone: "success" };
  return { label: t("widget.badge.idle"), tone: "neutral" };
}

export function McpSettingsPane(props?: { readOnly?: boolean }): JSX.Element {
  const servers = signal<McpServerSummary[]>([]);
  const loading = signal(false);
  const syncingId = signal<string | null>(null);
  const expandedIds = signal<string[]>([]);
  const deleteTarget = signal<McpServerSummary | null>(null);

  // Add / Edit server form state
  const formOpen = signal(false);
  const editingServer = signal<McpServerSummary | null>(null);
  const srvName = signal("");
  const srvTransport = signal<McpTransport>("http");
  const srvScope = signal<"org" | "space">("space");
  const srvEndpoint = signal("");
  const srvCommand = signal("");
  const srvArgs = signal("");
  const srvHeaders = signal("");
  const srvAllowPrivate = signal(false);
  const srvEnabled = signal(true);
  const formError = signal<string | null>(null);
  const saving = signal(false);

  // JSON Import Dry-Run dialog state
  const importOpen = signal(false);
  const importJsonText = signal("");
  const importError = signal<string | null>(null);
  const previewRows = signal<McpImportPreviewRow[]>([]);
  const applyingImport = signal(false);

  const isReadOnly = computed(() => Boolean(props?.readOnly));

  const resetForm = () => {
    formOpen.set(false);
    editingServer.set(null);
    srvName.set("");
    srvTransport.set("http");
    srvScope.set("space");
    srvEndpoint.set("");
    srvCommand.set("");
    srvArgs.set("");
    srvHeaders.set("");
    srvAllowPrivate.set(false);
    srvEnabled.set(true);
    formError.set(null);
  };

  const loadServers = async () => {
    loading.set(true);
    try {
      const list = await apiClient.listMcpServers(activeSpaceId()).catch(() => [] as McpServerSummary[]);
      servers.set(Array.isArray(list) ? list : []);
    } finally {
      loading.set(false);
    }
  };

  // Reload & discard unsaved drafts when active server or space changes (ZC-30)
  effect(() => {
    void activeServerId();
    void activeSpaceId();
    resetForm();
    importOpen.set(false);
    void loadServers();
  });

  const openForm = (srv?: McpServerSummary) => {
    if (isReadOnly()) return;
    resetForm();
    if (srv) {
      editingServer.set(srv);
      srvName.set(srv.name);
      srvTransport.set(srv.transport);
      srvScope.set(srv.space_id ? "space" : "org");
      srvEndpoint.set(srv.endpoint_url ?? "");
      srvCommand.set(srv.command ?? "");
      srvArgs.set((srv.args ?? []).join(" "));
      srvAllowPrivate.set(Boolean(srv.allow_private));
      srvEnabled.set(Boolean(srv.enabled));
    }
    animateAgentLayout(160);
    formOpen.set(true);
  };

  const handleSaveServer = async () => {
    if (isReadOnly()) return;
    const name = srvName().trim();
    const transport = srvTransport();
    if (!name) return formError.set(t("settings.mcp.nameLabel"));
    if (transport === "http" && !srvEndpoint().trim()) return formError.set(t("settings.mcp.endpointLabel"));
    if (transport === "stdio" && !srvCommand().trim()) return formError.set(t("settings.mcp.commandLabel"));

    let parsedHeaders: Record<string, unknown> | undefined;
    if (srvHeaders().trim()) {
      try {
        const obj = JSON.parse(srvHeaders().trim());
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          return formError.set(t("settings.providers.invalidJson"));
        }
        parsedHeaders = obj as Record<string, unknown>;
      } catch {
        return formError.set(t("settings.providers.invalidJson"));
      }
    }

    formError.set(null);
    saving.set(true);
    try {
      const argsList = srvArgs().split(/\s+/).map((a) => a.trim()).filter(Boolean);
      const editing = editingServer();
      if (editing) {
        const updated = await apiClient.updateMcpServer(editing.id, {
          name,
          endpoint_url: transport === "http" ? srvEndpoint().trim() : null,
          command: transport === "stdio" ? srvCommand().trim() : null,
          args: transport === "stdio" ? argsList : [],
          ...(parsedHeaders ? { headers_json: parsedHeaders } : {}),
          allow_private: srvAllowPrivate(),
          enabled: srvEnabled(),
        });
        servers.update((list) => list.map((s) => (s.id === updated.id ? updated : s)));
      } else {
        const req: CreateMcpServerRequest = {
          space_id: srvScope() === "space" ? activeSpaceId() : null,
          name,
          transport,
          endpoint_url: transport === "http" ? srvEndpoint().trim() : null,
          command: transport === "stdio" ? srvCommand().trim() : null,
          args: transport === "stdio" ? argsList : [],
          ...(parsedHeaders ? { headers_json: parsedHeaders } : {}),
          allow_private: srvAllowPrivate(),
          enabled: srvEnabled(),
        };
        const created = await apiClient.createMcpServer(req);
        servers.update((list) => [...list, created]);
      }
      animateAgentLayout(160);
      resetForm();
      pushToast({ title: t("settings.mcp.savedToast", { name }), severity: "success" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      formError.set(msg);
      pushToast({ title: t("common.saveFailed"), description: msg, severity: "danger" });
    } finally {
      saving.set(false);
    }
  };

  const patchServer = async (srv: McpServerSummary, patch: UpdateMcpServerRequest) => {
    if (isReadOnly()) return;
    try {
      const updated = await apiClient.updateMcpServer(srv.id, patch);
      servers.update((list) => list.map((s) => (s.id === updated.id ? updated : s)));
    } catch (e) {
      pushToast({
        title: t("common.updateFailed"),
        description: e instanceof Error ? e.message : String(e),
        severity: "danger",
      });
    }
  };

  const handleSyncServer = async (srv: McpServerSummary) => {
    syncingId.set(srv.id);
    try {
      const res = await apiClient.syncMcpServer(srv.id);
      if (res.server) servers.update((list) => list.map((s) => (s.id === res.server.id ? res.server : s)));
      pushToast(
        res.ok
          ? { title: t("settings.mcp.syncSuccess", { count: res.tools_synced }), severity: "success" }
          : { title: t("settings.mcp.syncFailed", { msg: res.error ?? "error" }), severity: "warning" },
      );
    } catch (e) {
      pushToast({
        title: t("settings.mcp.syncFailed", { msg: e instanceof Error ? e.message : String(e) }),
        severity: "danger",
      });
    } finally {
      syncingId.set(null);
    }
  };

  const handleDeleteConfirmed = async () => {
    const target = deleteTarget();
    deleteTarget.set(null);
    if (!target || isReadOnly()) return;
    try {
      await apiClient.deleteMcpServer(target.id);
      animateAgentLayout(160);
      servers.update((list) => list.filter((s) => s.id !== target.id));
      pushToast({ title: t("settings.mcp.deletedToast", { name: target.name }), severity: "success" });
    } catch (e) {
      pushToast({
        title: t("common.updateFailed"),
        description: e instanceof Error ? e.message : String(e),
        severity: "danger",
      });
    }
  };

  const toggleExpanded = (id: string) =>
    expandedIds.update((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));

  const handlePreviewJsonImport = () => {
    const { entries, error } = parseMcpJsonImport(importJsonText());
    if (error) {
      importError.set(error);
      previewRows.set([]);
      return;
    }
    importError.set(null);
    previewRows.set(buildMcpImportDryRun(entries, servers()));
  };

  const setPreviewAction = (name: string, action: ImportMergeAction) =>
    previewRows.update((rows) => rows.map((row) => (row.entry.name === name ? { ...row, action } : row)));

  const handleApplyJsonImport = async () => {
    if (isReadOnly()) return;
    const rows = previewRows().filter((r) => r.action !== "skip");
    if (rows.length === 0) return importOpen.set(false);
    applyingImport.set(true);
    let appliedCount = 0;
    try {
      for (const row of rows) {
        if (row.action === "create" || !row.existing) {
          await apiClient.createMcpServer({
            space_id: activeSpaceId(),
            name: row.entry.name,
            transport: row.entry.transport,
            endpoint_url: row.entry.endpoint_url ?? null,
            command: row.entry.command ?? null,
            args: row.entry.args,
            headers_json: row.entry.headers_json ?? null,
            allow_private: row.entry.allow_private ?? false,
            enabled: true,
          });
          appliedCount += 1;
        } else if (row.action === "merge" || row.action === "overwrite") {
          await apiClient.updateMcpServer(
            row.existing.id,
            computeMergedMcpUpdate(row.existing, row.entry, row.action),
          );
          appliedCount += 1;
        }
      }
      await loadServers();
      importOpen.set(false);
      importJsonText.set("");
      previewRows.set([]);
      pushToast({ title: t("settings.import.importDone", { count: appliedCount }), severity: "success" });
    } catch (e) {
      importError.set(e instanceof Error ? e.message : String(e));
    } finally {
      applyingImport.set(false);
    }
  };

  const transportItems = (): readonly ToneSegmentedItem<McpTransport>[] => [
    { value: "http", label: t("settings.mcp.transport.http") },
    { value: "stdio", label: t("settings.mcp.transport.stdio") },
  ];
  const scopeItems = (): readonly ToneSegmentedItem<"org" | "space">[] => [
    { value: "space", label: t("settings.mcp.scopeSpace") },
    { value: "org", label: t("settings.mcp.scopeOrg") },
  ];
  const conflictActionItems = (): readonly ToneSegmentedItem<"skip" | "merge" | "overwrite">[] => [
    { value: "skip", label: t("settings.import.actionSkip") },
    { value: "merge", label: t("settings.import.actionMerge") },
    { value: "overwrite", label: t("settings.import.actionOverwrite") },
  ];
  const actionableImportCount = computed(() => previewRows().filter((r) => r.action !== "skip").length);

  return (
    <View testID="mcp-settings-pane" class="gap-5">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2">
          <Text class="text-2xl font-semibold text-foreground">{t("settings.mcp.title")}</Text>
          <If when={Boolean(activeServer()?.name)}>
            <ToneBadge label={t("settings.scope.currentServerBadge", { name: activeServer()!.name })} tone="neutral" />
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <ToneButton variant="ghost" size="sm" label={t("common.refresh")} busy={loading()} onPress={() => void loadServers()} />
          <If when={!isReadOnly()}>
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.mcp.importJson")}
              testID="mcp-import-json-btn"
              onPress={() => {
                importError.set(null);
                previewRows.set([]);
                importOpen.set(true);
              }}
            />
            <ToneButton variant="primary" size="sm" label={t("settings.mcp.addServer")} testID="mcp-add-btn" onPress={() => openForm()} />
          </If>
        </View>
      </View>

      {/* Non-OrgAdmin Read-Only Banner */}
      <If when={isReadOnly()}>
        <View testID="mcp-readonly-banner" style={G2} class="rounded-lg bg-tint-field px-4 py-2.5 flex-row items-center gap-2">
          <ToneIcon name="lock" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-ink-secondary">{t("settings.scope.instanceReadOnly")}</Text>
        </View>
      </If>

      {/* Add / Edit Form */}
      <If when={formOpen() && !isReadOnly()}>
        <View testID="mcp-server-form" style={G2} class="rounded-xl bg-surface p-4 gap-3">
          <Text class="text-sm font-semibold text-foreground">
            {editingServer() ? t("settings.mcp.editServer") : t("settings.mcp.addServer")}
          </Text>
          <ToneInput label={t("settings.mcp.nameLabel")} value={srvName()} placeholder="github-mcp" testID="mcp-name-input" onChange={(v) => srvName.set(v)} />
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <ToneSegmented
              items={transportItems()}
              value={srvTransport}
              accessibilityLabel={t("settings.mcp.transportLabel")}
              testID="mcp-transport-segmented"
              onChange={(val) => srvTransport.set(val)}
            />
            <If when={!editingServer()}>
              <ToneSegmented items={scopeItems()} value={srvScope} size="sm" class="w-[200px]" onChange={(val) => srvScope.set(val)} />
            </If>
          </View>
          <If
            when={srvTransport() === "http"}
            else={
              <View class="flex-row gap-2">
                <ToneInput label={t("settings.mcp.commandLabel")} value={srvCommand()} placeholder="npx" testID="mcp-command-input" class="flex-1" onChange={(v) => srvCommand.set(v)} />
                <ToneInput label={t("settings.mcp.argsLabel")} value={srvArgs()} placeholder="-y @modelcontextprotocol/server-filesystem" testID="mcp-args-input" class="flex-1" onChange={(v) => srvArgs.set(v)} />
              </View>
            }
          >
            <ToneInput label={t("settings.mcp.endpointLabel")} value={srvEndpoint()} placeholder="https://mcp.example.com/sse" testID="mcp-endpoint-input" onChange={(v) => srvEndpoint.set(v)} />
          </If>
          <ToneInput
            label={t("settings.mcp.headersLabel")}
            value={srvHeaders()}
            multiline={true}
            placeholder={editingServer()?.has_headers_secret ? t("settings.mcp.headersSaved") : '{"Authorization": "Bearer ..."}'}
            testID="mcp-headers-input"
            onChange={(v) => srvHeaders.set(v)}
          />
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-row items-center gap-2">
              <ToneSwitch checked={srvAllowPrivate()} size="sm" accessibilityLabel={t("settings.mcp.allowPrivate")} onChange={(c) => srvAllowPrivate.set(c)} />
              <Text class="text-xs text-ink-secondary">{t("settings.mcp.allowPrivate")}</Text>
            </View>
            <View class="flex-row items-center gap-2">
              <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={resetForm} />
              <ToneButton variant="primary" size="sm" label={t("common.save")} busy={saving()} testID="mcp-save-btn" onPress={() => void handleSaveServer()} />
            </View>
          </View>
          <If when={Boolean(formError())}>
            <Text class="text-xs text-destructive">{formError()}</Text>
          </If>
        </View>
      </If>

      {/* Server List */}
      <If when={servers().length > 0} else={<ToneEmpty title={t("settings.mcp.empty")} />}>
        <View class="gap-3">
          <Each of={servers()} key={(s) => s.id}>
            {(srv) => {
              const health = () => healthBadgeForServer(srv());
              const expanded = () => expandedIds().includes(srv().id);
              const tools = () => srv().discovered_tools ?? [];
              const disabledSet = () => new Set(srv().disabled_tools ?? []);
              const enabledToolCount = () => tools().filter((tool) => !disabledSet().has(tool.name)).length;

              return (
                <View testID={`mcp-server-card-${srv().id}`} style={G2} class="rounded-xl bg-surface overflow-hidden">
                  <View class="px-4 py-3.5 gap-2">
                    <View class="flex-row items-start justify-between gap-3">
                      <View class="flex-1 min-w-0 gap-1">
                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <Text class="text-sm font-semibold text-foreground">{srv().name}</Text>
                          <ToneBadge label={srv().transport.toUpperCase()} tone="neutral" />
                          <ToneBadge label={health().label} tone={health().tone} />
                          <ToneBadge label={srv().space_id ? t("settings.mcp.scopeSpace") : t("settings.mcp.scopeOrg")} tone="neutral" />
                        </View>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {srv().transport === "http"
                            ? (srv().endpoint_url ?? "")
                            : `${srv().command ?? ""} ${(srv().args ?? []).join(" ")}`.trim()}
                        </Text>
                        <If when={Boolean(srv().last_error)}>
                          <Text class="text-xs text-destructive">{srv().last_error}</Text>
                        </If>
                      </View>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <If when={isCircuitOpen(srv()) && !isReadOnly()}>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            label={t("settings.mcp.resetCircuit")}
                            testID={`mcp-reset-circuit-${srv().id}`}
                            onPress={() => void patchServer(srv(), { reset_circuit: true })}
                          />
                        </If>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          label={t("settings.mcp.testAndSync")}
                          busy={syncingId() === srv().id}
                          testID={`mcp-sync-${srv().id}`}
                          onPress={() => void handleSyncServer(srv())}
                        />
                        <If when={!isReadOnly()}>
                          <ToneButton variant="ghost" size="sm" label={t("common.edit")} testID={`mcp-edit-${srv().id}`} onPress={() => openForm(srv())} />
                          <ToneButton variant="ghost" size="sm" label={t("common.delete")} testID={`mcp-delete-${srv().id}`} onPress={() => deleteTarget.set(srv())} />
                          <ToneSwitch
                            checked={srv().enabled}
                            size="sm"
                            accessibilityLabel={srv().name}
                            testID={`mcp-enable-switch-${srv().id}`}
                            onChange={(checked) => void patchServer(srv(), { enabled: checked })}
                          />
                        </If>
                      </View>
                    </View>
                    <View class="flex-row items-center justify-between pt-1">
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        testID={`mcp-tools-toggle-${srv().id}`}
                        label={t("settings.mcp.toolsTitle", { enabled: enabledToolCount(), total: tools().length })}
                        onPress={() => toggleExpanded(srv().id)}
                      />
                      <If when={expanded() && tools().length > 0 && !isReadOnly()}>
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={t("settings.mcp.toolReadOnly")}
                          testID={`mcp-keep-readonly-${srv().id}`}
                          onPress={() =>
                            void patchServer(srv(), { disabled_tools: keepReadOnlyToolsDisabledList(tools()) })
                          }
                        />
                      </If>
                    </View>
                  </View>

                  <If when={expanded()}>
                    <View class="border-t border-border bg-tint-group/60 px-4 py-3 gap-2">
                      <If when={tools().length > 0} else={<Text class="text-xs text-ink-tertiary">{t("settings.mcp.toolsEmpty")}</Text>}>
                        <Each of={tools()} key={(tool) => tool.name}>
                          {(tool, idx) => {
                            const toolEnabled = () => !disabledSet().has(tool().name);
                            const stats = () => srv().tool_stats?.[tool().name];
                            const hasCalls = () => Boolean(stats() && stats()!.call_count > 0);
                            return (
                              <View
                                testID={`mcp-tool-row-${srv().id}-${tool().name}`}
                                class={`flex-row items-start justify-between gap-3 py-2 ${idx() < tools().length - 1 ? "border-b border-border" : ""}`}
                              >
                                <View class="flex-1 min-w-0 gap-0.5">
                                  <View class="flex-row items-center gap-1.5 flex-wrap">
                                    <Text class="text-xs font-mono font-medium text-foreground">{tool().name}</Text>
                                    <If when={tool().read_only}>
                                      <ToneBadge label={t("settings.mcp.toolReadOnly")} tone="neutral" />
                                    </If>
                                    <ToneBadge
                                      label={toolEnabled() ? t("settings.mcp.toolEnabled") : t("settings.mcp.toolDisabled")}
                                      tone={toolEnabled() ? "success" : "neutral"}
                                    />
                                  </View>
                                  <If when={Boolean(tool().description)}>
                                    <Text class="text-xs text-ink-secondary">{tool().description}</Text>
                                  </If>
                                  <If when={hasCalls()}>
                                    <View class="flex-row items-center gap-3 pt-0.5 flex-wrap">
                                      <Text class="text-xs text-ink-tertiary tabular-nums">
                                        {t("settings.mcp.toolStatsCalls", { count: stats()!.call_count })}
                                      </Text>
                                      <Text class="text-xs text-ink-tertiary tabular-nums">
                                        {t("settings.mcp.toolStatsLatency", { ms: Math.round(stats()!.avg_latency_ms) })}
                                      </Text>
                                      <If when={stats()!.error_count > 0}>
                                        <Text class="text-xs text-destructive tabular-nums">
                                          {t("settings.mcp.toolStatsErrors", { count: stats()!.error_count })}
                                        </Text>
                                      </If>
                                    </View>
                                  </If>
                                </View>
                                <ToneSwitch
                                  checked={toolEnabled()}
                                  disabled={isReadOnly()}
                                  size="sm"
                                  accessibilityLabel={tool().name}
                                  testID={`mcp-tool-switch-${srv().id}-${tool().name}`}
                                  onChange={(checked) =>
                                    void patchServer(srv(), {
                                      disabled_tools: toggleDisabledTool(srv().disabled_tools ?? [], tool().name, checked),
                                    })
                                  }
                                />
                              </View>
                            );
                          }}
                        </Each>
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* JSON Import with Dry-Run Conflict Preview & 3-Way Merge Dialog */}
      <ToneDialog
        open={importOpen()}
        title={t("settings.mcp.importDryRunTitle")}
        widthClass="w-[560px]"
        testID="mcp-import-dialog"
        onClose={() => importOpen.set(false)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => importOpen.set(false)} />
            <ToneButton variant="secondary" label={t("settings.import.scanLocal")} testID="mcp-import-preview-btn" onPress={handlePreviewJsonImport} />
            <If when={previewRows().length > 0}>
              <ToneButton
                variant="primary"
                label={t("settings.import.applyImport", { count: actionableImportCount() })}
                busy={applyingImport()}
                disabled={actionableImportCount() === 0}
                testID="mcp-import-apply-btn"
                onPress={() => void handleApplyJsonImport()}
              />
            </If>
          </>
        }
      >
        <ToneInput
          value={importJsonText()}
          multiline={true}
          placeholder='{"mcpServers": {"github": {"url": "https://api.githubcopilot.com/mcp"}}}'
          error={importError()}
          testID="mcp-import-json-input"
          onChange={(v) => {
            importJsonText.set(v);
            if (importError()) importError.set(null);
          }}
        />
        <If when={previewRows().length > 0}>
          <View class="gap-2">
            <Each of={previewRows()} key={(r) => r.entry.name}>
              {(row) => (
                <View testID={`mcp-import-row-${row().entry.name}`} class="rounded-md bg-surface px-3 py-2.5 gap-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <Text class="text-sm font-medium text-foreground truncate">{row().entry.name}</Text>
                      <ToneBadge label={row().entry.transport.toUpperCase()} tone="neutral" />
                    </View>
                    <ToneBadge
                      label={row().conflictStatus === "conflict" ? t("settings.import.statusConflict") : t("settings.import.statusNew")}
                      tone={row().conflictStatus === "conflict" ? "warning" : "success"}
                    />
                  </View>
                  <If when={row().conflictStatus === "conflict"}>
                    <ToneSegmented
                      items={conflictActionItems()}
                      value={() => (row().action === "merge" || row().action === "overwrite" ? row().action : "skip")}
                      size="sm"
                      testID={`mcp-import-action-${row().entry.name}`}
                      onChange={(act) => setPreviewAction(row().entry.name, act)}
                    />
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
      </ToneDialog>

      {/* Delete MCP Server Confirmation */}
      <ToneDialog
        open={Boolean(deleteTarget())}
        role="alertdialog"
        title={t("settings.mcp.deleteTitle")}
        description={t("settings.mcp.deleteDesc", { name: deleteTarget()?.name ?? "" })}
        onClose={() => deleteTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => deleteTarget.set(null)} />
            <ToneButton variant="danger" label={t("settings.mcp.confirmDelete")} onPress={() => void handleDeleteConfirmed()} />
          </>
        }
      />
    </View>
  );
}
