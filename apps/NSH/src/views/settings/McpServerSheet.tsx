/**
 * McpServerSheet — Right-edge Tone UI drawer for connecting or editing an MCP Server.
 * Supports curated one-click ecosystem presets (HTTP/SSE & Stdio), encrypted headers JSON,
 * localhost/private network opt-in, and automatic tool discovery sync on creation.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  MCP_SERVER_PRESETS,
  type McpServerPreset,
  pickPresetText,
} from "../../lib/pluginPresets";
import { pushToast } from "../../lib/store";
import type {
  CreateMcpServerRequest,
  McpServerSummary,
  McpTransport,
  UpdateMcpServerRequest,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSheet,
  ToneSwitch,
} from "../../ui";

export interface McpServerSheetProps {
  open: boolean;
  spaceId: string;
  editing?: McpServerSummary | null;
  onClose: () => void;
  onSaved: (server: McpServerSummary, syncedCount?: number) => void;
}

function parseHeadersJson(raw: string): {
  ok: true;
  value: Record<string, unknown> | undefined;
} | {
  ok: false;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown> };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function parseArgsText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter(Boolean);
}

export function McpServerSheet(props: McpServerSheetProps): JSX.Element {
  const name = signal("");
  const transport = signal<McpTransport>("http");
  const endpointUrl = signal("");
  const command = signal("");
  const argsText = signal("");
  const headersText = signal("");
  const allowPrivate = signal(false);
  const presetHint = signal("");
  const activePresetId = signal<string | null>(null);
  const errorMsg = signal("");
  const saving = signal(false);

  let lastHydratedKey = "";

  effect(() => {
    const isOpen = props.open;
    const editing = props.editing ?? null;
    if (!isOpen) {
      lastHydratedKey = "";
      return;
    }
    const key = editing ? `edit:${editing.id}:${editing.updated_at}` : "create";
    if (key === lastHydratedKey) return;
    lastHydratedKey = key;

    queueMicrotask(() => {
      if (editing) {
        name.set(editing.name ?? "");
        transport.set(editing.transport ?? "http");
        endpointUrl.set(editing.endpoint_url ?? "");
        command.set(editing.command ?? "");
        argsText.set((editing.args ?? []).join(" "));
        headersText.set("");
        allowPrivate.set(Boolean(editing.allow_private));
      } else {
        name.set("");
        transport.set("http");
        endpointUrl.set("");
        command.set("");
        argsText.set("");
        headersText.set("");
        allowPrivate.set(false);
      }
      presetHint.set("");
      activePresetId.set(null);
      errorMsg.set("");
      saving.set(false);
    });
  });

  const applyPreset = (preset: McpServerPreset) => {
    activePresetId.set(preset.id);
    name.set(preset.name);
    transport.set(preset.transport);
    endpointUrl.set(preset.endpointUrl ?? "");
    command.set(preset.command ?? "");
    argsText.set((preset.args ?? []).join(" "));
    headersText.set(preset.headersTemplate ?? "");
    allowPrivate.set(Boolean(preset.allowPrivate));
    presetHint.set(pickPresetText(preset.setupHint, resolvedLocale()));
    errorMsg.set("");
  };

  const handleSubmit = async () => {
    if (saving()) return;

    const trimmedName = name().trim();
    if (!trimmedName) {
      errorMsg.set(t("settings.plugins.mcp.nameRequired"));
      return;
    }

    const currentTransport = transport();
    const trimmedEndpoint = endpointUrl().trim();
    const trimmedCommand = command().trim();

    if (currentTransport === "http" && !trimmedEndpoint) {
      errorMsg.set(t("settings.plugins.mcp.endpointRequired"));
      return;
    }
    if (currentTransport === "stdio" && !trimmedCommand) {
      errorMsg.set(t("settings.plugins.mcp.commandRequired"));
      return;
    }

    const parsedHeaders = parseHeadersJson(headersText());
    if (!parsedHeaders.ok) {
      errorMsg.set(t("settings.plugins.mcp.invalidHeaders"));
      return;
    }

    const parsedArgs = parseArgsText(argsText());
    saving.set(true);
    errorMsg.set("");

    try {
      const editing = props.editing ?? null;
      if (editing) {
        const updatePayload: UpdateMcpServerRequest = {
          name: trimmedName,
          allow_private: allowPrivate(),
          ...(currentTransport === "http"
            ? { endpoint_url: trimmedEndpoint }
            : { command: trimmedCommand, args: parsedArgs }),
          ...(parsedHeaders.value !== undefined ? { headers_json: parsedHeaders.value } : {}),
        };
        const updated = await apiClient.updateMcpServer(editing.id, updatePayload);
        pushToast({
          title: t("settings.plugins.mcp.toastUpdated", { name: updated.name }),
          severity: "success",
        });
        props.onSaved(updated);
      } else {
        const createPayload: CreateMcpServerRequest = {
          space_id: props.spaceId,
          name: trimmedName,
          transport: currentTransport,
          allow_private: allowPrivate(),
          ...(currentTransport === "http"
            ? { endpoint_url: trimmedEndpoint }
            : { command: trimmedCommand, args: parsedArgs }),
          ...(parsedHeaders.value !== undefined ? { headers_json: parsedHeaders.value } : {}),
        };
        const created = await apiClient.createMcpServer(createPayload);
        let finalSrv = created;
        let syncedCount = created.discovered_tools?.length ?? 0;
        try {
          const syncRes = await apiClient.syncMcpServer(created.id);
          finalSrv = syncRes.server ?? created;
          syncedCount = syncRes.tools_synced ?? finalSrv.discovered_tools?.length ?? 0;
        } catch {
          // Do not block server creation if initial tool sync fails.
        }
        pushToast({
          title: t("settings.plugins.mcp.toastCreated", {
            name: finalSrv.name,
            count: syncedCount,
          }),
          severity: "success",
        });
        props.onSaved(finalSrv, syncedCount);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      errorMsg.set(reason);
    } finally {
      saving.set(false);
    }
  };

  return (
    <ToneSheet
      open={props.open}
      widthClass="w-[520px]"
      title={
        props.editing
          ? t("settings.plugins.mcp.editTitle")
          : t("settings.plugins.mcp.createTitle")
      }
      subtitle={t("settings.plugins.mcp.subtitle")}
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <ToneButton
            variant="ghost"
            label={t("common.cancel")}
            disabled={saving()}
            onPress={props.onClose}
          />
          <ToneButton
            variant="primary"
            testID="mcp-submit-btn"
            busy={saving()}
            label={
              saving()
                ? t("settings.plugins.mcp.saving")
                : props.editing
                  ? t("settings.plugins.mcp.saveChanges")
                  : t("settings.plugins.mcp.saveAndSync")
            }
            onPress={() => void handleSubmit()}
          />
        </View>
      }
    >
      {/* Curated Ecosystem Presets (Create Mode Only) */}
      <If when={!props.editing}>
        <View class="gap-2">
          <Text class="text-xs font-medium text-ink-secondary">
            {t("settings.plugins.mcp.presetsLabel")}
          </Text>
          <View class="flex-row flex-wrap gap-2">
            <Each of={MCP_SERVER_PRESETS} key={(p) => p.id}>
              {(preset) => (
                <Button
                  testID={`mcp-preset-${preset().id}`}
                  accessibilityLabel={`${preset().name} — ${pickPresetText(preset().tagline, resolvedLocale())}`}
                  style={{ ...G2, ...MOTION.press }}
                  onPress={() => applyPreset(preset())}
                  class={`flex-row items-center gap-1.5 px-2.5 h-7 rounded-full border ${
                    activePresetId() === preset().id
                      ? "bg-tint-strong border-outline"
                      : "bg-surface border-border hover:bg-tint-field"
                  }`}
                >
                  <ToneIcon
                    name={preset().transport === "stdio" ? "terminal" : "blocks"}
                    size={12}
                    class="tint-ink-secondary"
                  />
                  <Text class="text-xs font-medium text-foreground">{preset().name}</Text>
                </Button>
              )}
            </Each>
          </View>
          <If when={Boolean(presetHint())}>
            <View
              style={G2}
              class="rounded-[10px] bg-surface border border-border px-3 py-2 gap-1"
            >
              <Text class="text-xs text-ink-secondary leading-relaxed">{presetHint()}</Text>
            </View>
          </If>
        </View>
      </If>

      {/* Server Name */}
      <ToneInput
        testID="mcp-input-name"
        label={t("settings.plugins.mcp.fieldName")}
        placeholder={t("settings.plugins.mcp.fieldNamePlaceholder")}
        value={name()}
        onChange={(v) => {
          name.set(v);
          if (errorMsg()) errorMsg.set("");
        }}
      />

      {/* Transport Protocol Selector */}
      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-secondary">
          {t("settings.plugins.mcp.fieldTransport")}
        </Text>
        <View class="flex-row items-center gap-2">
          <Button
            testID="mcp-transport-http"
            disabled={Boolean(props.editing)}
            selected={transport() === "http"}
            accessibilityLabel="HTTP"
            style={{ ...G2, ...MOTION.press }}
            onPress={() => {
              transport.set("http");
              errorMsg.set("");
            }}
            class={`flex-row items-center gap-1.5 px-3 h-8 rounded-full border ${
              transport() === "http"
                ? "bg-primary border-primary"
                : "bg-surface border-border hover:bg-tint-field"
            } ${props.editing ? "opacity-60" : ""}`}
          >
            <ToneIcon
              name="blocks"
              size={13}
              class={transport() === "http" ? "tint-primary-foreground" : "tint-ink-secondary"}
            />
            <Text
              class={`text-xs font-medium ${
                transport() === "http" ? "text-primary-foreground" : "text-foreground"
              }`}
            >
              HTTP
            </Text>
          </Button>
          <Button
            testID="mcp-transport-stdio"
            disabled={Boolean(props.editing)}
            selected={transport() === "stdio"}
            accessibilityLabel="Stdio"
            style={{ ...G2, ...MOTION.press }}
            onPress={() => {
              transport.set("stdio");
              errorMsg.set("");
            }}
            class={`flex-row items-center gap-1.5 px-3 h-8 rounded-full border ${
              transport() === "stdio"
                ? "bg-primary border-primary"
                : "bg-surface border-border hover:bg-tint-field"
            } ${props.editing ? "opacity-60" : ""}`}
          >
            <ToneIcon
              name="terminal"
              size={13}
              class={transport() === "stdio" ? "tint-primary-foreground" : "tint-ink-secondary"}
            />
            <Text
              class={`text-xs font-medium ${
                transport() === "stdio" ? "text-primary-foreground" : "text-foreground"
              }`}
            >
              Stdio
            </Text>
          </Button>
        </View>
      </View>

      {/* HTTP Endpoint URL */}
      <If when={transport() === "http"}>
        <ToneInput
          testID="mcp-input-endpoint"
          label={t("settings.plugins.mcp.fieldEndpoint")}
          placeholder={t("settings.plugins.mcp.fieldEndpointPlaceholder")}
          value={endpointUrl()}
          inputClass="font-mono text-xs"
          onChange={(v) => {
            endpointUrl.set(v);
            if (errorMsg()) errorMsg.set("");
          }}
        />
      </If>

      {/* Stdio Command & Arguments */}
      <If when={transport() === "stdio"}>
        <View class="gap-3">
          <ToneInput
            testID="mcp-input-command"
            label={t("settings.plugins.mcp.fieldCommand")}
            placeholder={t("settings.plugins.mcp.fieldCommandPlaceholder")}
            value={command()}
            inputClass="font-mono text-xs"
            onChange={(v) => {
              command.set(v);
              if (errorMsg()) errorMsg.set("");
            }}
          />
          <ToneInput
            testID="mcp-input-args"
            label={t("settings.plugins.mcp.fieldArgs")}
            placeholder="-y @modelcontextprotocol/server-github"
            value={argsText()}
            inputClass="font-mono text-xs"
            onChange={(v) => argsText.set(v)}
          />
        </View>
      </If>

      {/* Encrypted Headers JSON (Optional) */}
      <View class="gap-1.5">
        <ToneInput
          testID="mcp-input-headers"
          multiline={true}
          label={t("settings.plugins.mcp.fieldHeaders")}
          placeholder={t("settings.plugins.mcp.fieldHeadersPlaceholder")}
          value={headersText()}
          inputClass="font-mono text-xs min-h-[72px]"
          onChange={(v) => {
            headersText.set(v);
            if (errorMsg()) errorMsg.set("");
          }}
        />
        <If when={Boolean(props.editing?.has_headers_secret)}>
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="lock" size={12} class="tint-ink-tertiary" />
            <Text class="text-xs text-ink-tertiary">
              {t("settings.plugins.mcp.headersManaged")}
            </Text>
          </View>
        </If>
      </View>

      {/* Allow Private / Localhost Switch */}
      <View
        style={G2}
        class="rounded-[12px] bg-surface border border-border px-3.5 py-2.5 flex-row items-center justify-between gap-3"
      >
        <Text class="flex-1 text-xs font-medium text-foreground">
          {t("settings.plugins.mcp.fieldAllowPrivate")}
        </Text>
        <ToneSwitch
          testID="mcp-switch-allow-private"
          size="sm"
          checked={allowPrivate()}
          accessibilityLabel={t("settings.plugins.mcp.fieldAllowPrivate")}
          onChange={(checked) => allowPrivate.set(checked)}
        />
      </View>

      {/* Validation / API Error */}
      <If when={Boolean(errorMsg())}>
        <View
          style={G2}
          class="rounded-[10px] bg-destructive/10 border border-destructive/30 px-3 py-2 flex-row items-start gap-2"
        >
          <View class="pt-0.5">
            <ToneIcon name="alert-circle" size={14} class="tint-destructive" />
          </View>
          <Text class="flex-1 text-xs text-destructive leading-relaxed">{errorMsg()}</Text>
        </View>
      </If>
    </ToneSheet>
  );
}
