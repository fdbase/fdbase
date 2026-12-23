import { Globe, Play, Plug, RefreshCw, Search, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ToneTokenMeter } from "@/components/tone/token-meter";
import { ToneToolCallCard } from "@/components/tone/tool-call-card";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneListCell } from "@/components/ui/list-cell";
import { TonePromptComposer } from "@/components/ui/prompt-composer";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import {
  apiWorkflowsStudio,
  type MCPCatalogResponse,
  type MCPCatalogTool,
} from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { ExtensionConfigSchema, MCPServerItem } from "@/types";

import { CodeSnippetPanel } from "./CodeSnippetPanel";
import {
  buildInitialSchemaValues,
  ConfigSchemaForm,
  type SchemaFormValues,
} from "./ConfigSchemaForm";

export interface ApiMcpPlaygroundTabProps {
  mcpServers: MCPServerItem[];
  initialServerId?: string;
}

interface OpenAPIEndpoint {
  key: string;
  method: string;
  path: string;
  summary: string;
  tag: string;
}

function parseOpenAPIEndpoints(spec: Record<string, unknown>): OpenAPIEndpoint[] {
  const paths = spec.paths as Record<string, Record<string, Record<string, unknown>>> | undefined;
  if (!paths || typeof paths !== "object") return [];
  const items: OpenAPIEndpoint[] = [];
  for (const [pathStr, ops] of Object.entries(paths)) {
    if (!ops || typeof ops !== "object") continue;
    for (const [method, op] of Object.entries(ops)) {
      const m = method.toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m)) continue;
      const tags = Array.isArray(op?.tags) ? (op.tags as string[]) : [];
      items.push({
        key: `${m} ${pathStr}`,
        method: m,
        path: pathStr,
        summary: String(op?.summary || op?.operationId || pathStr),
        tag: tags[0] || "General",
      });
    }
  }
  return items.sort((a, b) => a.tag.localeCompare(b.tag) || a.path.localeCompare(b.path));
}

export function ApiMcpPlaygroundTab({ mcpServers, initialServerId }: ApiMcpPlaygroundTabProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

  const [mode, setMode] = useState<"mcp" | "rest">("mcp");

  // --- MCP Playground State ---
  const [mcpCatalog, setMcpCatalog] = useState<MCPCatalogResponse | null>(null);
  const [catalogReloadTick, setCatalogReloadTick] = useState(0);
  const [catalogLoadedTick, setCatalogLoadedTick] = useState(-1);
  const catalogLoading = catalogLoadedTick !== catalogReloadTick;

  const [manualServerId, setManualServerId] = useState<string | null>(null);
  const selectedServerId = manualServerId ?? initialServerId ?? "__builtin__";
  const setSelectedServerId = (val: string) => setManualServerId(val);

  const [manualToolName, setManualToolName] = useState<string>("");
  const [mcpInputMode, setMcpInputMode] = useState<"form" | "json">("form");
  const [schemaFormMap, setSchemaFormMap] = useState<Record<string, SchemaFormValues>>({});
  const [mcpRawArgsMap, setMcpRawArgsMap] = useState<Record<string, string>>({});
  const [mcpRunning, setMcpRunning] = useState(false);
  const [mcpResponse, setMcpResponse] = useState<{
    latency_ms: number;
    isError?: boolean;
    body: unknown;
  } | null>(null);

  // --- REST Explorer State ---
  const [endpoints, setEndpoints] = useState<OpenAPIEndpoint[]>([]);
  const [openapiLoaded, setOpenapiLoaded] = useState(false);
  const openapiLoading = mode === "rest" && !openapiLoaded;
  const [endpointSearch, setEndpointSearch] = useState("");
  const [restMethod, setRestMethod] = useState("GET");
  const [restPath, setRestPath] = useState("/api/v1/spaces");
  const [restBody, setRestBody] = useState("");
  const [restRunning, setRestRunning] = useState(false);
  const [restResponse, setRestResponse] = useState<{
    status: number;
    statusText: string;
    latency_ms: number;
    bodyText: string;
  } | null>(null);

  const loadMCPCatalog = useCallback(() => {
    setCatalogReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const tick = catalogReloadTick;
    apiWorkflowsStudio
      .getMCPCatalog()
      .then((cat) => {
        if (!active) return;
        setMcpCatalog(cat);
      })
      .catch((err) => {
        if (active) toneToast.error(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setCatalogLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [catalogReloadTick, t]);

  useEffect(() => {
    if (mode !== "rest" || openapiLoaded) return;
    let active = true;
    apiWorkflowsStudio
      .getOpenAPISpec()
      .then((spec) => {
        if (!active) return;
        setEndpoints(parseOpenAPIEndpoints(spec));
      })
      .catch(() => {
        if (active) setEndpoints([]);
      })
      .finally(() => {
        if (active) setOpenapiLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [mode, openapiLoaded]);

  const activeServer = useMemo(
    () => mcpServers.find((s) => s.id === selectedServerId) || null,
    [mcpServers, selectedServerId],
  );

  const availableTools = useMemo<MCPCatalogTool[]>(() => {
    if (selectedServerId === "__builtin__") {
      return mcpCatalog?.tools || [];
    }
    if (!activeServer) return [];
    const discovered = (
      activeServer as MCPServerItem & {
        discovered_tools?: Array<{
          name: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
          input_schema?: Record<string, unknown>;
        }>;
      }
    ).discovered_tools;
    if (!Array.isArray(discovered)) return [];
    return discovered.map((t) => ({
      name: t.name,
      description: t.description || "",
      inputSchema: (t.inputSchema ||
        t.input_schema || { type: "object", properties: {} }) as Record<string, unknown>,
    }));
  }, [selectedServerId, mcpCatalog, activeServer]);

  const selectedToolName = useMemo(() => {
    if (availableTools.length === 0) return "";
    if (manualToolName && availableTools.some((t) => t.name === manualToolName)) {
      return manualToolName;
    }
    return availableTools[0].name;
  }, [availableTools, manualToolName]);

  const setSelectedToolName = (val: string) => setManualToolName(val);

  const activeTool = useMemo(
    () => availableTools.find((t) => t.name === selectedToolName) || null,
    [availableTools, selectedToolName],
  );

  const toolKey = `${selectedServerId}:${activeTool?.name || ""}`;

  const defaultToolFormValues = useMemo<SchemaFormValues>(() => {
    if (!activeTool) return {};
    return buildInitialSchemaValues(
      (activeTool.inputSchema || {}) as unknown as ExtensionConfigSchema,
    );
  }, [activeTool]);

  const schemaFormValues = schemaFormMap[toolKey] ?? defaultToolFormValues;
  const setSchemaFormValues = (
    updater: SchemaFormValues | ((prev: SchemaFormValues) => SchemaFormValues),
  ) => {
    setSchemaFormMap((prev) => {
      const current = prev[toolKey] ?? defaultToolFormValues;
      const next = typeof updater === "function" ? updater(current) : updater;
      return { ...prev, [toolKey]: next };
    });
  };

  const mcpRawArgs = mcpRawArgsMap[toolKey] ?? JSON.stringify(defaultToolFormValues, null, 2);
  const setMcpRawArgs = (val: string) => {
    setMcpRawArgsMap((prev) => ({ ...prev, [toolKey]: val }));
  };

  const parsedMcpArgs = useMemo(() => {
    if (mcpInputMode === "form") {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(schemaFormValues)) {
        if (v !== "" && v !== undefined) cleaned[k] = v;
      }
      return cleaned;
    }
    try {
      const parsed = JSON.parse(mcpRawArgs || "{}");
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }, [mcpInputMode, schemaFormValues, mcpRawArgs]);

  const handleRunMCPTool = async () => {
    if (!activeTool) return;
    let argsToSend: Record<string, unknown> = parsedMcpArgs;
    if (mcpInputMode === "json") {
      try {
        argsToSend = JSON.parse(mcpRawArgs || "{}") as Record<string, unknown>;
      } catch (err) {
        toneToast.error(formatHumanError(err, t, "humanError.validation.generic").message);
        return;
      }
    }
    setMcpRunning(true);
    setMcpResponse(null);
    try {
      if (selectedServerId === "__builtin__") {
        const res = await apiWorkflowsStudio.callBuiltinMCP("tools/call", {
          name: activeTool.name,
          arguments: argsToSend,
        });
        setMcpResponse({
          latency_ms: res.latency_ms,
          isError: Boolean((res.raw as { error?: unknown })?.error),
          body: res.raw,
        });
      } else {
        const res = await apiWorkflowsStudio.callExternalMCPTool(
          selectedServerId,
          activeTool.name,
          argsToSend,
        );
        setMcpResponse({
          latency_ms: res.latency_ms,
          isError: Boolean(res.is_error || res.error),
          body: res.result ?? res.raw ?? res,
        });
      }
    } catch (err) {
      setMcpResponse({
        latency_ms: 0,
        isError: true,
        body: { error: formatHumanError(err, t).message },
      });
    } finally {
      setMcpRunning(false);
    }
  };

  const handleRunResourceList = async () => {
    setMcpRunning(true);
    try {
      const res = await apiWorkflowsStudio.callBuiltinMCP("resources/list", {});
      setMcpResponse({ latency_ms: res.latency_ms, isError: false, body: res.raw });
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setMcpRunning(false);
    }
  };

  const filteredEndpoints = useMemo(() => {
    const q = endpointSearch.trim().toLowerCase();
    if (!q) return endpoints.slice(0, 80);
    return endpoints
      .filter(
        (ep) =>
          ep.path.toLowerCase().includes(q) ||
          ep.summary.toLowerCase().includes(q) ||
          ep.tag.toLowerCase().includes(q),
      )
      .slice(0, 80);
  }, [endpoints, endpointSearch]);

  const handleRunREST = async () => {
    if (!restPath.trim()) return;
    setRestRunning(true);
    setRestResponse(null);
    try {
      const res = await apiWorkflowsStudio.executeRawAPI(restMethod, restPath.trim(), restBody);
      setRestResponse(res);
    } catch (err) {
      setRestResponse({
        status: 0,
        statusText: "Network Error",
        latency_ms: 0,
        bodyText: formatHumanError(err, t).message,
      });
    } finally {
      setRestRunning(false);
    }
  };

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://fdbase.example.com";
  const clientMcpConfig = JSON.stringify(
    {
      mcpServers: {
        fdbase: {
          url: `${origin}/api/v1/mcp`,
          headers: {
            Authorization: "Bearer <YOUR_FDBASE_PAT>",
          },
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="min-w-0 max-w-full space-y-4">
      {/* Mode Switcher */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
          <ToneSegmentedControl
            size="sm"
            locale={toneLocale}
            aria-label={isZh ? "调试模式" : "Playground mode"}
            value={mode}
            onChange={setMode}
            className="max-w-full"
            options={[
              {
                value: "mcp",
                label: isZh ? "MCP 工具与资源调试台" : "MCP Tool & Resource Playground",
                icon: <Plug className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />,
              },
              {
                value: "rest",
                label: isZh ? "REST API 在线调试 (OpenAPI)" : "REST API Explorer (OpenAPI)",
                icon: <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />,
              },
            ]}
          />
        </div>
        {mode === "mcp" && (
          <ToneButton
            size="sm"
            variant="ghost"
            className="tone-touch-target shrink-0"
            onClick={loadMCPCatalog}
            disabled={catalogLoading}
          >
            <RefreshCw className={`mr-1 h-3.5 w-3.5 ${catalogLoading ? "animate-spin" : ""}`} />
            {isZh ? "刷新目录" : "Refresh Catalog"}
          </ToneButton>
        )}
      </div>

      <ToneTransitionPanel activeKey={mode} direction={mode === "rest" ? 1 : -1}>
        {/* MODE A: MCP PLAYGROUND */}
        {mode === "mcp" && (
          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Left Server & Tool Selector */}
            <ToneCard className="min-w-0 lg:col-span-5">
              <ToneCardHeader className="pb-2">
                <ToneCardTitle className="text-sm">
                  {isZh ? "选择 MCP 服务端与工具" : "MCP Server & Tools"}
                </ToneCardTitle>
              </ToneCardHeader>
              <ToneCardContent className="min-w-0 space-y-3">
                <div className="min-w-0 space-y-1">
                  <ToneLabel>{isZh ? "目标 MCP 服务" : "Target MCP Server"}</ToneLabel>
                  <ToneSelect
                    value={selectedServerId}
                    onValueChange={setSelectedServerId}
                    options={[
                      {
                        value: "__builtin__",
                        label: isZh
                          ? `FDBase 内置 MCP (${mcpCatalog?.tools?.length ?? 0} 工具)`
                          : `FDBase Built-in MCP (${mcpCatalog?.tools?.length ?? 0} tools)`,
                      },
                      ...mcpServers.map((s) => ({
                        value: s.id,
                        label: `${s.name} (${s.transport})`,
                      })),
                    ]}
                  />
                </div>

                {selectedServerId === "__builtin__" && (
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 text-xs">
                    <span className="break-all font-mono text-xs text-[var(--tone-ink-muted)]">
                      {mcpCatalog?.protocol_version || "2025-03-26"} · Streamable HTTP
                    </span>
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      className="shrink-0"
                      onClick={handleRunResourceList}
                    >
                      {isZh ? "探测 fdb:// 资源" : "List fdb:// Resources"}
                    </ToneButton>
                  </div>
                )}

                <div className="max-h-60 min-w-0 space-y-1 overflow-y-auto pr-1 lg:max-h-72">
                  {catalogLoading && availableTools.length === 0 ? (
                    <ToneSkeleton className="h-32 rounded-[var(--tone-radius-md)]" />
                  ) : availableTools.length === 0 ? (
                    <ToneAlert
                      tone="info"
                      title={isZh ? "未发现可用工具" : "No tools discovered"}
                      action={
                        <ToneButton size="xs" variant="secondary" onClick={loadMCPCatalog}>
                          {isZh ? "重新拉取" : "Retry"}
                        </ToneButton>
                      }
                    >
                      {isZh
                        ? "如果是外部 MCP 服务，请先在「技能与 MCP」标签页点击「探测 (Probe)」拉取工具清单。"
                        : "For external MCP servers, click Probe in the Skills & MCP tab first."}
                    </ToneAlert>
                  ) : (
                    availableTools.map((tool) => {
                      const active = tool.name === selectedToolName;
                      return (
                        <ToneListCell
                          key={tool.name}
                          title={
                            <span className="block truncate font-mono text-xs font-semibold">
                              {tool.name}
                            </span>
                          }
                          description={tool.description || undefined}
                          showChevron={false}
                          onClick={() => setSelectedToolName(tool.name)}
                          className={`min-h-[44px] min-w-0 rounded-[var(--tone-radius-md)] px-3 py-2 ${
                            active
                              ? "bg-[var(--tone-bg-selected)]"
                              : "bg-[var(--tone-bg-subtle)] hover:bg-[var(--tone-bg-hover)]"
                          }`}
                        />
                      );
                    })
                  )}
                </div>

                {/* MCP Client Config Copy */}
                <div className="min-w-0 max-w-full border-t border-[var(--tone-border-subtle)] pt-3">
                  <ToneCodeBlock
                    title={
                      isZh ? "外部 AI 客户端 mcp.json 配置" : "External Client mcp.json Config"
                    }
                    language="json"
                    code={clientMcpConfig}
                    showLineNumbers={false}
                    showWrapToggle={false}
                    maxHeight={140}
                    locale={toneLocale}
                    className="min-w-0 max-w-full"
                  />
                </div>
              </ToneCardContent>
            </ToneCard>

            {/* Right Live Execution Panel */}
            <div className="min-w-0 space-y-4 lg:col-span-7">
              <ToneCard className="min-w-0">
                <ToneCardHeader className="flex flex-col gap-2.5 pb-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                  <ToneCardTitle className="flex min-w-0 items-center gap-2 font-mono text-sm">
                    <Terminal
                      className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                      strokeWidth={TONE_ICON_STROKE}
                    />
                    <span className="min-w-0 break-all sm:truncate">
                      {activeTool ? activeTool.name : isZh ? "请选择工具" : "Select a Tool"}
                    </span>
                  </ToneCardTitle>
                  <div className="flex flex-wrap items-center gap-2">
                    <ToneSegmentedControl
                      size="sm"
                      locale={toneLocale}
                      aria-label={isZh ? "参数输入方式" : "Argument input mode"}
                      value={mcpInputMode}
                      onChange={(next) => {
                        if (next === "json") {
                          setMcpRawArgs(JSON.stringify(parsedMcpArgs, null, 2));
                        }
                        setMcpInputMode(next);
                      }}
                      options={[
                        { value: "form", label: isZh ? "表单参数" : "Form" },
                        { value: "json", label: "JSON" },
                      ]}
                    />
                    <ToneButton
                      size="sm"
                      variant="primary"
                      className="shrink-0"
                      onClick={handleRunMCPTool}
                      disabled={mcpRunning || !activeTool}
                    >
                      <Play className="mr-1 h-3.5 w-3.5" />
                      {mcpRunning
                        ? isZh
                          ? "调用中..."
                          : "Calling..."
                        : isZh
                          ? "立即调用"
                          : "Invoke Tool"}
                    </ToneButton>
                  </div>
                </ToneCardHeader>
                <ToneCardContent className="min-w-0 space-y-3">
                  {activeTool?.description && (
                    <p className="break-words text-sm text-[var(--tone-ink-muted)]">
                      {activeTool.description}
                    </p>
                  )}

                  {activeTool && mcpInputMode === "form" ? (
                    <ConfigSchemaForm
                      schema={(activeTool.inputSchema || {}) as unknown as ExtensionConfigSchema}
                      values={schemaFormValues}
                      onChange={(key, value) =>
                        setSchemaFormValues((prev) => ({ ...prev, [key]: value }))
                      }
                      collapseOptional={false}
                      idPrefix="mcp-pg"
                    />
                  ) : (
                    <TonePromptComposer
                      value={mcpRawArgs}
                      onChange={setMcpRawArgs}
                      onSubmit={() => void handleRunMCPTool()}
                      streaming={mcpRunning}
                      placeholder='{"query": "..."}'
                      showContext={false}
                      stickyKeyboard={false}
                      locale={toneLocale}
                    />
                  )}

                  {mcpRunning && (
                    <div role="status" aria-live="polite" className="pt-1">
                      <ToneThinkingShimmer
                        text={isZh ? "正在调用 MCP 工具…" : "Invoking MCP tool…"}
                      />
                    </div>
                  )}

                  {mcpResponse && (
                    <div className="min-w-0 max-w-full space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                          {isZh ? "工具执行结果" : "Tool Execution Result"}
                        </span>
                        <ToneTokenMeter
                          usedTokens={Math.max(
                            1,
                            Math.ceil(
                              (JSON.stringify(parsedMcpArgs).length +
                                JSON.stringify(mcpResponse.body ?? "").length) /
                                4,
                            ),
                          )}
                          maxTokens={32000}
                          model={activeTool?.name || "MCP"}
                          locale={toneLocale}
                        />
                      </div>
                      <ToneToolCallCard
                        toolName={activeTool?.name || "mcp.call"}
                        title={
                          selectedServerId === "__builtin__"
                            ? "FDBase Built-in MCP"
                            : activeServer?.name
                        }
                        status={mcpResponse.isError ? "error" : "success"}
                        durationMs={mcpResponse.latency_ms}
                        input={parsedMcpArgs}
                        output={mcpResponse.body}
                        error={
                          mcpResponse.isError
                            ? typeof (mcpResponse.body as { error?: unknown })?.error === "string"
                              ? String((mcpResponse.body as { error?: unknown }).error)
                              : isZh
                                ? "MCP 工具返回错误"
                                : "MCP tool returned an error"
                            : undefined
                        }
                        onRetry={() => void handleRunMCPTool()}
                        defaultExpanded
                        locale={toneLocale}
                      />
                    </div>
                  )}
                </ToneCardContent>
              </ToneCard>

              {selectedServerId === "__builtin__" && activeTool && (
                <CodeSnippetPanel
                  defaultLang="mcp"
                  mcpToolName={activeTool.name}
                  mcpToolArgs={parsedMcpArgs}
                  title={isZh ? "复制此 MCP 工具调用片段" : "Copy MCP Tool Call Snippet"}
                />
              )}
            </div>
          </div>
        )}

        {/* MODE B: REST API EXPLORER */}
        {mode === "rest" && (
          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-12">
            <ToneCard className="min-w-0 lg:col-span-5">
              <ToneCardHeader className="pb-2">
                <ToneCardTitle className="text-sm">
                  {isZh ? "OpenAPI 端点目录" : "OpenAPI Endpoints"}
                </ToneCardTitle>
              </ToneCardHeader>
              <ToneCardContent className="min-w-0 space-y-2.5">
                <ToneInput
                  size="sm"
                  clearable
                  value={endpointSearch}
                  onChange={(e) => setEndpointSearch(e.target.value)}
                  onClear={() => setEndpointSearch("")}
                  placeholder={isZh ? "搜索路径、标签或摘要..." : "Filter paths, tags..."}
                  aria-label={isZh ? "搜索端点" : "Filter endpoints"}
                  leadingIcon={
                    <Search
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                />

                <div className="max-h-[40vh] min-w-0 space-y-1 overflow-y-auto pr-1 lg:max-h-[52vh]">
                  {openapiLoading ? (
                    <ToneSkeleton className="h-40 rounded-[var(--tone-radius-md)]" />
                  ) : (
                    filteredEndpoints.map((ep) => (
                      <ToneListCell
                        key={ep.key}
                        showChevron={false}
                        onClick={() => {
                          setRestMethod(ep.method);
                          setRestPath(ep.path);
                        }}
                        title={
                          <div className="flex min-w-0 items-center gap-1.5">
                            <ToneBadge
                              tone={
                                ep.method === "GET"
                                  ? "info"
                                  : ep.method === "DELETE"
                                    ? "destructive"
                                    : "success"
                              }
                              className="shrink-0 font-mono text-xs"
                            >
                              {ep.method}
                            </ToneBadge>
                            <span className="min-w-0 truncate font-mono text-xs font-medium text-[var(--tone-ink)]">
                              {ep.path}
                            </span>
                          </div>
                        }
                        description={`[${ep.tag}] ${ep.summary}`}
                        className={`min-h-[44px] min-w-0 rounded-[var(--tone-radius-md)] px-2.5 py-2 ${
                          restMethod === ep.method && restPath === ep.path
                            ? "bg-[var(--tone-bg-selected)]"
                            : "bg-[var(--tone-bg-subtle)] hover:bg-[var(--tone-bg-hover)]"
                        }`}
                      />
                    ))
                  )}
                </div>
              </ToneCardContent>
            </ToneCard>

            <div className="min-w-0 space-y-4 lg:col-span-7">
              <ToneCard className="min-w-0">
                <ToneCardHeader className="pb-2">
                  <ToneCardTitle className="text-sm">
                    {isZh ? "在线发送请求（自动复用当前登录会话）" : "Live Request Runner"}
                  </ToneCardTitle>
                </ToneCardHeader>
                <ToneCardContent className="min-w-0 space-y-3">
                  <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
                    <div className="w-full shrink-0 sm:w-28">
                      <ToneSelect
                        value={restMethod}
                        onValueChange={setRestMethod}
                        options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({
                          value: m,
                          label: m,
                        }))}
                      />
                    </div>
                    <ToneInput
                      value={restPath}
                      onChange={(e) => setRestPath(e.target.value)}
                      placeholder="/api/v1/spaces"
                      className="min-w-0 flex-1 font-mono sm:text-xs"
                    />
                    <ToneButton
                      variant="primary"
                      className="w-full shrink-0 sm:w-auto"
                      onClick={handleRunREST}
                      disabled={restRunning || !restPath.trim()}
                    >
                      <Play className="mr-1.5 h-3.5 w-3.5" />
                      {restRunning ? (isZh ? "请求中..." : "Sending...") : isZh ? "发送" : "Send"}
                    </ToneButton>
                  </div>

                  {restMethod !== "GET" && restMethod !== "DELETE" && (
                    <div className="min-w-0 space-y-1">
                      <ToneLabel>{isZh ? "请求体 JSON" : "Request JSON Body"}</ToneLabel>
                      <ToneTextarea
                        rows={5}
                        value={restBody}
                        onChange={(e) => setRestBody(e.target.value)}
                        placeholder="{}"
                        className="min-w-0 max-w-full font-mono sm:text-xs"
                      />
                    </div>
                  )}

                  {restResponse && (
                    <div className="min-w-0 max-w-full space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <ToneBadge
                          tone={
                            restResponse.status >= 200 && restResponse.status < 300
                              ? "success"
                              : "destructive"
                          }
                        >
                          {restResponse.status} {restResponse.statusText}
                        </ToneBadge>
                        <span className="tone-tabular font-mono text-xs text-[var(--tone-ink-muted)]">
                          {restResponse.latency_ms} ms
                        </span>
                      </div>
                      <ToneCodeBlock
                        title="response.json"
                        language="json"
                        code={(() => {
                          try {
                            return JSON.stringify(JSON.parse(restResponse.bodyText), null, 2);
                          } catch {
                            return restResponse.bodyText || "(empty response)";
                          }
                        })()}
                        showLineNumbers={false}
                        maxHeight={280}
                        locale={toneLocale}
                        className="min-w-0 max-w-full"
                      />
                    </div>
                  )}
                </ToneCardContent>
              </ToneCard>

              <CodeSnippetPanel
                method={restMethod}
                path={restPath}
                body={restMethod !== "GET" && restBody.trim() ? restBody : undefined}
                title={isZh ? "同步生成的 SDK / cURL 片段" : "Generated SDK / cURL Snippet"}
              />
            </div>
          </div>
        )}
      </ToneTransitionPanel>
    </div>
  );
}
