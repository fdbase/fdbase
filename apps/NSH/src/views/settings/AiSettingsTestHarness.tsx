/**
 * Headless test harness mounting SettingsView with stateful mock API + native bridge
 * for end-to-end verification of the AI & Models settings hub.
 */
import { type JSX, mount, signal, Text, View } from "nsh";
import { defaultReasoningEffort } from "../../lib/aiSettingsPrefs";
import { setNativeBridgeMock } from "../../lib/native";
import { activeSpaceId, currentUser } from "../../lib/store";
import type {
  FallbackProfile,
  GatewayModelItem,
  HarnessAgentInfo,
  LocalIntelligenceDiscoveryResult,
  ProviderSummary,
  UsageLimitSnapshot,
} from "../../lib/types";
import { ToneToastHost } from "../../ui";
import { SettingsView } from "../SettingsView";
import { getProviderPreset } from "./ai/aiPresets";

const nowIso = "2026-12-31T12:00:00Z";
const openaiBaseUrl = getProviderPreset("openai")!.baseUrl;
const ollamaBaseUrl = getProviderPreset("ollama")!.baseUrl;

let providersState: ProviderSummary[] = [
  {
    id: "prov-openai",
    org_id: "org-local",
    name: "OpenAI Primary",
    kind: "openai_compatible",
    base_url: openaiBaseUrl,
    default_model: "gpt-4.1",
    models: ["gpt-4.1", "o4-mini"],
    has_api_key: true,
    is_default: true,
    enabled: true,
    created_at: nowIso,
    updated_at: nowIso,
  },
];

let nextProviderSeq = 2;

let harnessesState: HarnessAgentInfo[] = [
  {
    id: "claude",
    name: "Claude Code",
    tier: "L1",
    command: "claude",
    available: true,
    version: "1.0.24",
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    tier: "L1",
    command: "codex",
    available: false,
    version: null,
  },
];

let fallbackState: FallbackProfile[] = [
  {
    id: "fb-claude",
    name: "Claude Code",
    engine: "claude",
    model: "claude-sonnet-4",
    priority: 1,
    enabled: true,
    healthState: "healthy",
  },
  {
    id: "fb-codex",
    name: "Codex CLI",
    engine: "codex",
    model: "o4-mini",
    priority: 2,
    enabled: true,
    healthState: "quota_cooldown",
    cooldownRemainingSecs: 45,
  },
];

const discoveryState: LocalIntelligenceDiscoveryResult = {
  discovered_at: nowIso,
  installed_agents: [],
  cli_agents: [
    {
      id: "claude",
      display_name: "Claude Code",
      binary: "claude",
      resolved_path: "/opt/homebrew/bin/claude",
      available: true,
      version: "1.0.24",
      protocol: "acp",
      auth_ready: true,
      capabilities: ["code", "tools"],
    },
  ],
  local_models: [
    {
      engine: "ollama",
      base_url: ollamaBaseUrl,
      probe_url: `${ollamaBaseUrl}/api/tags`,
      protocol: "ollama",
      status: "online",
      latency_ms: 12,
      models: ["qwen2.5:14b", "deepseek-r1:14b"],
      model_details: [
        {
          name: "qwen2.5:14b",
          parameter_size: "14B",
          quantization: "Q4_K_M",
          size_bytes: 9_000_000_000,
        },
      ],
    },
  ],
  local_asr: null,
};

const usageLimitsState: UsageLimitSnapshot[] = [
  {
    provider: "claude",
    windowLabel: "5h window",
    usedTokens: 42_000,
    limitTokens: 100_000,
    utilizationPct: 42,
  },
];

const fallbackOrderSignal = signal("fb-claude,fb-codex");
const deletedIdsSignal = signal("");
const lastUsageDaysSignal = signal("");

function buildGatewayModels(): GatewayModelItem[] {
  const models: GatewayModelItem[] = [];
  for (const p of providersState) {
    if (!p.enabled) continue;
    for (const modelId of p.models) {
      models.push({
        id: modelId,
        display_name: modelId,
        provider_id: p.id,
        provider_name: p.name,
        provider_kind: p.kind,
        capabilities: {
          thinking: modelId.includes("o4") || modelId.includes("reasoner") || modelId.includes("r1"),
          vision: modelId.includes("4.1"),
          tool_use: true,
        },
        context_window: 128_000,
        supported_effort_levels: ["off", "low", "medium", "high", "auto"],
        default_effort: "medium",
        is_default: p.is_default && modelId === p.default_model,
      });
    }
  }
  return models;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function parsePathAndQuery(rawUrl: string): { path: string; query: URLSearchParams } {
  const [withoutQuery, queryPart = ""] = rawUrl.split("?");
  const apiIdx = withoutQuery.indexOf("/api/");
  const path = apiIdx >= 0 ? withoutQuery.slice(apiIdx) : withoutQuery;
  return { path, query: new URLSearchParams(queryPart) };
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method ?? "GET").toUpperCase();
  const { path, query } = parsePathAndQuery(urlStr);

  if (path === "/api/v1/providers" && method === "GET") {
    return makeJsonResponse(providersState);
  }

  if (path === "/api/v1/providers" && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Partial<ProviderSummary> & {
      api_key?: string;
    };
    const created: ProviderSummary = {
      id: `prov-${nextProviderSeq++}`,
      org_id: "org-local",
      name: body.name ?? "Unnamed",
      kind: body.kind ?? "openai_compatible",
      base_url: body.base_url ?? openaiBaseUrl,
      default_model: body.default_model ?? "model-1",
      models: body.models && body.models.length > 0 ? body.models : [body.default_model ?? "model-1"],
      has_api_key: Boolean(body.api_key),
      is_default: Boolean(body.is_default),
      enabled: body.enabled !== false,
      created_at: nowIso,
      updated_at: nowIso,
    };
    if (created.is_default) {
      providersState = providersState.map((p) => ({ ...p, is_default: false }));
    }
    providersState = [...providersState, created];
    return makeJsonResponse(created, 201);
  }

  const testMatch = path.match(/^\/api\/v1\/providers\/([^/]+)\/test$/);
  if (testMatch && method === "POST") {
    return makeJsonResponse({
      ok: true,
      latency_ms: 142,
      message: "ok",
    });
  }

  const itemMatch = path.match(/^\/api\/v1\/providers\/([^/]+)$/);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]);
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Partial<ProviderSummary> & {
        api_key?: string;
      };
      if (body.is_default) {
        providersState = providersState.map((p) => ({ ...p, is_default: false }));
      }
      providersState = providersState.map((p) =>
        p.id === id
          ? {
              ...p,
              ...body,
              has_api_key: body.api_key ? true : p.has_api_key,
              updated_at: nowIso,
            }
          : p,
      );
      const updated = providersState.find((p) => p.id === id);
      return makeJsonResponse(updated ?? {}, updated ? 200 : 404);
    }
    if (method === "DELETE") {
      providersState = providersState.filter((p) => p.id !== id);
      deletedIdsSignal.update((prev) => (prev ? `${prev},${id}` : id));
      return new Response(null, { status: 204 });
    }
  }

  if (path === "/api/v1/settings" && method === "GET") {
    return makeJsonResponse({ model_roles: {} });
  }

  if (path === "/api/v1/models" && method === "GET") {
    return makeJsonResponse({ models: buildGatewayModels() });
  }

  if (path === "/api/v1/usage" && method === "GET") {
    const daysParam = query.get("days") ?? "30";
    lastUsageDaysSignal.set(daysParam);
    if (daysParam === "7") {
      return makeJsonResponse({
        total_requests: 120,
        prompt_tokens: 45_000,
        completion_tokens: 15_000,
        by_provider: [],
        by_day: [],
        by_model: [
          {
            model: "gpt-4.1",
            requests: 120,
            prompt_tokens: 45_000,
            completion_tokens: 15_000,
          },
        ],
      });
    }
    return makeJsonResponse({
      total_requests: 480,
      prompt_tokens: 180_000,
      completion_tokens: 60_000,
      by_provider: [],
      by_day: [],
      by_model: [
        {
          model: "gpt-4.1",
          requests: 320,
          prompt_tokens: 120_000,
          completion_tokens: 40_000,
        },
        {
          model: "deepseek-chat",
          requests: 160,
          prompt_tokens: 60_000,
          completion_tokens: 20_000,
        },
      ],
    });
  }

  return originalFetch(input, init);
}) as typeof globalThis.fetch;

setNativeBridgeMock({
  harnessRegistry: async () => harnessesState,
  harnessUpsertAgent: async (req) => {
    const entry: HarnessAgentInfo = {
      id: req.id,
      name: req.name,
      tier: req.tier ?? "L2",
      command: req.command,
      available: true,
      version: "0.1.0",
    };
    harnessesState = [...harnessesState.filter((h) => h.id !== req.id), entry];
    return entry;
  },
  harnessRemoveAgent: async (id) => {
    harnessesState = harnessesState.filter((h) => h.id !== id);
    return true;
  },
  fallbackStatus: async () => fallbackState,
  fallbackSetProfiles: async (profiles) => {
    fallbackState = profiles;
    fallbackOrderSignal.set(profiles.map((p) => p.id).join(","));
    return { profiles };
  },
  usageLimits: async () => usageLimitsState,
  nodeDiscover: async () => discoveryState,
  appStateGet: async () => ({}),
  appStatePatch: async (patch) => patch,
});

function AiSettingsTestHarness(): JSX.Element {
  activeSpaceId.set("default");
  currentUser.set({
    id: "u-owner",
    email: "owner@local.fdbase",
    name: "Local Owner",
    role: "owner",
  });

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row gap-3 px-2 py-0.5">
        <Text testID="harness-fallback-order" class="text-xs text-ink-tertiary">
          {`fb:${fallbackOrderSignal()}`}
        </Text>
        <Text testID="harness-deleted-ids" class="text-xs text-ink-tertiary">
          {`del:${deletedIdsSignal()}`}
        </Text>
        <Text testID="harness-usage-days" class="text-xs text-ink-tertiary">
          {`days:${lastUsageDaysSignal()}`}
        </Text>
        <Text testID="harness-effort" class="text-xs text-ink-tertiary">
          {`effort:${defaultReasoningEffort()}`}
        </Text>
      </View>
      <SettingsView />
      <ToneToastHost />
    </View>
  );
}

mount(AiSettingsTestHarness);
