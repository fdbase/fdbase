/**
 * Curated provider template gallery inspired by ZCode / `dsh-provider-studio`
 * (directory metadata derived from MIT `models.dev`, adapted for FDBase's 5 native protocols:
 * `openai_compatible`, `openai_responses`, `anthropic`, `gemini`, `ollama`).
 */
import { resolvedLocale } from "../../lib/i18n";
import type { ProviderKind } from "../../lib/types";
import type { ProviderBrandIconKey } from "../../ui";

const STUDIO_COPY = {
  backToList: ["返回供应商列表", "Back to Providers"],
  backToTemplates: ["选择供应商类型", "Choose Provider Type"],
  browseTemplates: ["选择供应商类型", "Choose Provider Type"],
  searchTemplates: ["搜索供应商名称或地址", "Search providers by name or host"],
  noTemplateMatch: ["没有匹配的供应商模板", "No matching provider templates"],
  customProvider: ["自定义供应商", "Custom Provider"],
  customProviderHint: ["手动填写 Base URL 与协议", "Enter Base URL and protocol manually"],
  "group.common": ["常用", "Common"],
  "group.cn": ["国内厂商", "China Providers"],
  "group.global": ["海外厂商", "Global Providers"],
  "group.gateway": ["网关 / 聚合", "Gateways & Routers"],
  "group.local": ["本地模型", "Local Models"],
  modelCount: ["{count} 个模型", "{count} models"],
  keyConfigured: ["密钥已配置", "Key configured"],
  keyMissing: ["未配置密钥", "No key set"],
  addModel: ["添加模型", "Add Model"],
  addModelPlaceholder: ["输入模型 ID，例如 deepseek-v4.1-flash", "Enter model ID, e.g. deepseek-v4.1-flash"],
  firstModel: ["首个模型 ID", "First Model ID"],
  readModels: ["读取模型", "Read Models"],
  createSubmit: ["创建", "Create"],
  unsaved: ["有未保存的更改", "Unsaved changes"],
  moreTools: ["更多工具", "More tools"],
  selectAll: ["全选", "Select all"],
  clearAll: ["清空", "Clear"],
  duplicateModel: ["该模型 ID 已存在", "Model ID already exists"],
  modelEmpty: ["还没有模型条目，点击「拉取模型」或「添加模型」", "No models yet. Click Fetch Models or Add Model."],
  testModel: ["测试模型连通性", "Test model"],
  setDefaultModel: ["设为默认模型", "Set as default model"],
  removeModel: ["移除模型", "Remove model"],
} as const;

export type ProviderStudioCopyKey = keyof typeof STUDIO_COPY;

export function studioText(key: ProviderStudioCopyKey, vars?: Record<string, string | number>): string {
  const pair = STUDIO_COPY[key];
  let out: string = resolvedLocale().startsWith("zh") ? pair[0] : pair[1];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

export type ProviderTemplateGroup = "common" | "cn" | "global" | "gateway" | "local";

export interface ProviderTemplate {
  id: string;
  icon: ProviderBrandIconKey;
  group: ProviderTemplateGroup;
  labelEn: string;
  labelZh?: string;
  displayNameEn: string;
  displayNameZh?: string;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: readonly string[];
  apiKeyOptional?: boolean;
  noteEn?: string;
  noteZh?: string;
}

export const TEMPLATE_GROUP_ORDER: readonly ProviderTemplateGroup[] = [
  "common",
  "cn",
  "global",
  "gateway",
  "local",
];

type TupleSpec = [
  id: string,
  icon: ProviderBrandIconKey,
  group: ProviderTemplateGroup,
  labelEn: string,
  kind: ProviderKind,
  baseUrl: string,
  defaultModel: string,
  suggestedModels: readonly string[],
  extra?: Partial<Pick<ProviderTemplate, "labelZh" | "displayNameEn" | "displayNameZh" | "apiKeyOptional" | "noteEn" | "noteZh">>,
];

const RAW_SPECS: readonly TupleSpec[] = [
  // Common
  ["deepseek", "deepseek", "common", "DeepSeek", "openai_compatible", "https://api.deepseek.com/v1", "deepseek-chat", ["deepseek-chat", "deepseek-reasoner"]],
  ["openai", "openai", "common", "OpenAI", "openai_responses", "https://api.openai.com/v1", "gpt-4.1", ["gpt-4.1", "gpt-4.1-mini", "o4-mini", "o3"]],
  ["anthropic", "anthropic", "common", "Anthropic", "anthropic", "https://api.anthropic.com", "claude-sonnet-4-20250514", ["claude-sonnet-4-20250514", "claude-opus-4-20250514", "claude-3-5-haiku-20241022"]],
  ["gemini", "gemini", "common", "Google Gemini", "gemini", "https://generativelanguage.googleapis.com", "gemini-2.5-pro", ["gemini-2.5-pro", "gemini-2.5-flash"]],
  ["zhipuai", "bigmodel", "common", "Zhipu BigModel", "openai_compatible", "https://open.bigmodel.cn/api/paas/v4", "glm-4.5", ["glm-4.5", "glm-4.5-air"], { labelZh: "智谱 BigModel", displayNameEn: "Zhipu GLM", displayNameZh: "智谱 GLM" }],
  ["moonshot", "moonshot", "common", "Kimi (Moonshot)", "openai_compatible", "https://api.moonshot.cn/v1", "kimi-k2-0711-preview", ["kimi-k2-0711-preview", "moonshot-v1-128k"], { labelZh: "Kimi（Moonshot）", displayNameEn: "Kimi", noteEn: "Use api.moonshot.ai/v1 for global site", noteZh: "国际站可使用 api.moonshot.ai/v1" }],
  ["minimax", "minimax", "common", "MiniMax", "anthropic", "https://api.minimaxi.com/anthropic", "MiniMax-M1", ["MiniMax-M1"], { noteEn: "Use api.minimax.io/anthropic for global site", noteZh: "国际站可使用 api.minimax.io/anthropic" }],
  ["alibaba-cn", "alibaba", "common", "Alibaba Bailian (CN)", "openai_compatible", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus", ["qwen-plus", "qwen-max", "qwq-plus"], { labelZh: "阿里云百炼（中国站）", displayNameEn: "Alibaba Bailian", displayNameZh: "阿里云百炼" }],
  ["xai", "xai", "common", "xAI (Grok)", "openai_responses", "https://api.x.ai/v1", "grok-3", ["grok-3", "grok-3-mini"], { displayNameEn: "xAI" }],
  ["openrouter", "openrouter", "common", "OpenRouter", "openai_compatible", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4", ["anthropic/claude-sonnet-4", "openai/gpt-4.1", "google/gemini-2.5-pro", "deepseek/deepseek-r1"]],
  ["siliconflow-cn", "siliconflow", "common", "SiliconFlow (CN)", "openai_compatible", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3", ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-72B-Instruct"], { labelZh: "硅基流动（中国站）", displayNameEn: "SiliconFlow", displayNameZh: "硅基流动" }],
  ["ollama", "ollama", "common", "Ollama", "ollama", "http://127.0.0.1:11434", "qwen2.5-coder:14b", ["qwen2.5-coder:14b", "deepseek-r1:14b", "llama3.3:latest"], { labelZh: "Ollama 本地", apiKeyOptional: true }],
  // China
  ["volcengine", "volcengine", "cn", "Volcengine Ark", "openai_compatible", "https://ark.cn-beijing.volces.com/api/v3", "doubao-1-5-pro-32k", ["doubao-1-5-pro-32k"], { labelZh: "火山方舟", displayNameZh: "火山方舟" }],
  ["zai", "zai", "cn", "Z.ai", "openai_compatible", "https://api.z.ai/api/paas/v4", "glm-4.5", ["glm-4.5"]],
  ["alibaba-intl", "alibaba", "cn", "Alibaba Bailian (Global)", "openai_compatible", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "qwen-plus", ["qwen-plus", "qwen-max"], { labelZh: "阿里云百炼（国际站）", displayNameEn: "Alibaba Bailian Global", displayNameZh: "阿里云百炼国际" }],
  ["siliconflow-intl", "siliconflow", "cn", "SiliconFlow (Global)", "openai_compatible", "https://api.siliconflow.com/v1", "deepseek-ai/DeepSeek-V3", ["deepseek-ai/DeepSeek-V3"], { labelZh: "硅基流动（国际站）", displayNameEn: "SiliconFlow Global", displayNameZh: "硅基流动国际" }],
  ["stepfun", "stepfun", "cn", "StepFun", "openai_compatible", "https://api.stepfun.com/v1", "step-2-16k", ["step-2-16k"], { labelZh: "阶跃星辰", displayNameZh: "阶跃星辰" }],
  ["sensenova", "sensenova", "cn", "SenseNova", "openai_compatible", "https://token.sensenova.cn/v1", "SenseNova-V6-Pro", ["SenseNova-V6-Pro"], { labelZh: "商汤日日新", displayNameZh: "商汤日日新" }],
  ["tencent", "tencent", "cn", "Tencent TokenHub", "openai_compatible", "https://tokenhub.tencentmaas.com/v1", "hunyuan-turbos-latest", ["hunyuan-turbos-latest"], { labelZh: "腾讯混元 TokenHub", displayNameZh: "腾讯 TokenHub" }],
  ["modelscope", "modelscope", "cn", "ModelScope", "openai_compatible", "https://api-inference.modelscope.cn/v1", "Qwen/Qwen2.5-72B-Instruct", ["Qwen/Qwen2.5-72B-Instruct"], { labelZh: "魔搭 ModelScope" }],
  ["qiniu", "qiniu", "cn", "Qiniu Cloud", "openai_compatible", "https://api.qnaigc.com/v1", "deepseek-v3", ["deepseek-v3"], { labelZh: "七牛云 AI", displayNameZh: "七牛云" }],
  ["xiaomi-mimo", "xiaomi", "cn", "Xiaomi MiMo", "anthropic", "https://api.xiaomimimo.com/anthropic", "mimo-v2-flash", ["mimo-v2-flash"], { labelZh: "小米 MiMo", displayNameEn: "MiMo" }],
  // Global
  ["mistral", "mistral", "global", "Mistral", "openai_compatible", "https://api.mistral.ai/v1", "mistral-large-latest", ["mistral-large-latest", "codestral-latest"]],
  ["groq", "groq", "global", "Groq", "openai_compatible", "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile", ["llama-3.3-70b-versatile"]],
  ["cohere", "cohere", "global", "Cohere", "openai_compatible", "https://api.cohere.ai/compatibility/v1", "command-a-03-2025", ["command-a-03-2025"]],
  ["together", "together", "global", "Together AI", "openai_compatible", "https://api.together.xyz/v1", "meta-llama/Llama-3.3-70B-Instruct-Turbo", ["meta-llama/Llama-3.3-70B-Instruct-Turbo"]],
  ["deepinfra", "deepinfra", "global", "DeepInfra", "openai_compatible", "https://api.deepinfra.com/v1/openai", "deepseek-ai/DeepSeek-V3", ["deepseek-ai/DeepSeek-V3"]],
  ["fireworks", "fireworks", "global", "Fireworks AI", "openai_compatible", "https://api.fireworks.ai/inference/v1", "accounts/fireworks/models/deepseek-v3", ["accounts/fireworks/models/deepseek-v3"]],
  ["perplexity", "perplexity", "global", "Perplexity", "openai_compatible", "https://api.perplexity.ai", "sonar-pro", ["sonar-pro", "sonar-reasoning-pro"]],
  ["cerebras", "cerebras", "global", "Cerebras", "openai_compatible", "https://api.cerebras.ai/v1", "llama-3.3-70b", ["llama-3.3-70b"]],
  ["sambanova", "sambanova", "global", "SambaNova", "openai_compatible", "https://api.sambanova.ai/v1", "DeepSeek-R1", ["DeepSeek-R1"]],
  ["novita", "novita", "global", "Novita AI", "openai_compatible", "https://api.novita.ai/openai", "deepseek/deepseek-v3", ["deepseek/deepseek-v3"]],
  ["nebius", "nebius", "global", "Nebius", "openai_compatible", "https://api.tokenfactory.nebius.com/v1", "deepseek-ai/DeepSeek-V3", ["deepseek-ai/DeepSeek-V3"]],
  ["huggingface", "huggingface", "global", "Hugging Face", "openai_compatible", "https://router.huggingface.co/v1", "Qwen/Qwen2.5-72B-Instruct", ["Qwen/Qwen2.5-72B-Instruct"]],
  ["nvidia", "nvidia", "global", "NVIDIA NIM", "openai_compatible", "https://integrate.api.nvidia.com/v1", "deepseek-ai/deepseek-r1", ["deepseek-ai/deepseek-r1"], { displayNameEn: "NVIDIA" }],
  ["copilot", "copilot", "global", "GitHub Copilot", "openai_compatible", "https://api.githubcopilot.com", "gpt-4.1", ["gpt-4.1"]],
  // Gateways
  ["302ai", "302ai", "gateway", "302.AI", "openai_compatible", "https://api.302.ai/v1", "gpt-4.1", ["gpt-4.1", "claude-sonnet-4-20250514"]],
  ["aihubmix", "aihubmix", "gateway", "AIHubMix", "openai_compatible", "https://aihubmix.com/v1", "gpt-4.1", ["gpt-4.1"]],
  ["zenmux", "zenmux", "gateway", "ZenMux", "openai_compatible", "https://zenmux.ai/api/v1", "openai/gpt-4.1", ["openai/gpt-4.1"]],
  ["kilo", "kilo", "gateway", "Kilo Code", "openai_compatible", "https://api.kilo.ai/api/gateway", "anthropic/claude-sonnet-4", ["anthropic/claude-sonnet-4"]],
  ["aimlapi", "aimlapi", "gateway", "AI/ML API", "openai_compatible", "https://api.aimlapi.com/v1", "gpt-4.1", ["gpt-4.1"]],
  ["poe", "poe", "gateway", "Poe", "openai_compatible", "https://api.poe.com/v1", "Claude-Sonnet-4", ["Claude-Sonnet-4"]],
  ["llmgateway", "llmgateway", "gateway", "LLM Gateway", "openai_compatible", "https://api.llmgateway.io/v1", "gpt-4.1", ["gpt-4.1"]],
  ["commandcode", "commandcode", "gateway", "Command Code", "openai_compatible", "https://api.commandcode.ai/provider/v1", "gpt-4.1", ["gpt-4.1"]],
  ["opencode", "opencode", "gateway", "OpenCode", "openai_compatible", "https://opencode.ai/inference/openai/v1", "gpt-4.1", ["gpt-4.1"]],
  // Local
  ["lmstudio", "lmstudio", "local", "LM Studio", "openai_compatible", "http://127.0.0.1:1234/v1", "local-model", ["local-model"], { apiKeyOptional: true }],
];

export const CURATED_PROVIDER_TEMPLATES: readonly ProviderTemplate[] = RAW_SPECS.map(
  ([id, icon, group, labelEn, kind, baseUrl, defaultModel, suggestedModels, extra]) => ({
    id,
    icon,
    group,
    labelEn,
    displayNameEn: extra?.displayNameEn ?? labelEn,
    kind,
    baseUrl,
    defaultModel,
    suggestedModels,
    ...extra,
  }),
);

export function templateDisplayLabel(tpl: ProviderTemplate, isZh: boolean): string {
  return isZh && tpl.labelZh ? tpl.labelZh : tpl.labelEn;
}

export function templateDefaultName(tpl: ProviderTemplate, isZh: boolean): string {
  return isZh && tpl.displayNameZh ? tpl.displayNameZh : tpl.displayNameEn;
}

export function templateNote(tpl: ProviderTemplate, isZh: boolean): string | undefined {
  return isZh ? tpl.noteZh ?? tpl.noteEn : tpl.noteEn;
}

/** Extracts a concise hostname (e.g. `api.deepseek.com`) for display on template cards. */
export function hostOfUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split("/")[0] ?? "";
  }
}

export function findCuratedTemplate(id: string): ProviderTemplate | undefined {
  return CURATED_PROVIDER_TEMPLATES.find((tpl) => tpl.id === id);
}
