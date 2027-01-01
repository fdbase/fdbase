/**
 * providerPresets — ZC-10 neutral catalog of 14 LLM provider presets across
 * CN, Global, and Local inference engines.
 */
import { AI_PROVIDER_PRESETS, type AiProviderPreset } from "./aiPresets";

const EXTRA_NEUTRAL_PRESETS: AiProviderPreset[] = [
  {
    id: "volcengine",
    name: "火山方舟",
    kind: "openai_compatible",
    region: "cn",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-1-5-pro-32k-250115",
    suggestedModels: ["doubao-1-5-pro-32k-250115", "deepseek-r1-250120"],
    requiresApiKey: true,
  },
  {
    id: "groq",
    name: "Groq",
    kind: "openai_compatible",
    region: "global",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    suggestedModels: ["llama-3.3-70b-versatile", "deepseek-r1-distill-llama-70b"],
    requiresApiKey: true,
  },
  {
    id: "together",
    name: "Together AI",
    kind: "openai_compatible",
    region: "global",
    baseUrl: "https://api.together.xyz/v1",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    suggestedModels: [
      "meta-llama/Llama-3.3-70B-Instruct-Turbo",
      "deepseek-ai/DeepSeek-V3",
    ],
    requiresApiKey: true,
  },
];

export const PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  ...AI_PROVIDER_PRESETS,
  ...EXTRA_NEUTRAL_PRESETS,
];

export function findProviderPreset(id: string): AiProviderPreset | undefined {
  const key = id.trim().toLowerCase();
  if (!key) return undefined;
  return PROVIDER_PRESETS.find((p) => p.id === key);
}
