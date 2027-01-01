/**
 * ProviderBrandIcon — Official brand logo renderer for AI providers and model families.
 *
 * Assets derived from `lobe-icons` (MIT) and `dsh-provider-studio` curated SVG set.
 * - Full-color brand marks render in their official brand colors across Light & Dark modes.
 * - Monochrome ink marks render with `tint-foreground` so they stay crisp in both themes.
 * - Unknown custom providers fall back to a restrained monogram badge (first character)
 *   rather than a generic CPU icon.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { Image, type ImageAsset, type JSX, Text, View, type ViewStyle } from "nsh";
import icon302ai from "../../assets/icons/providers/302ai.svg";
import iconAihubmix from "../../assets/icons/providers/aihubmix.svg";
import iconAimlapi from "../../assets/icons/providers/aimlapi.svg";
import iconAlibaba from "../../assets/icons/providers/alibaba.svg";
import iconAnthropic from "../../assets/icons/providers/anthropic.svg";
import iconBigmodel from "../../assets/icons/providers/bigmodel.svg";
import iconCerebras from "../../assets/icons/providers/cerebras.svg";
import iconCloudflare from "../../assets/icons/providers/cloudflare.svg";
import iconCohere from "../../assets/icons/providers/cohere.svg";
import iconCommandcode from "../../assets/icons/providers/commandcode.svg";
import iconCopilot from "../../assets/icons/providers/copilot.svg";
import iconDeepinfra from "../../assets/icons/providers/deepinfra.svg";
import iconDeepseek from "../../assets/icons/providers/deepseek.svg";
import iconFireworks from "../../assets/icons/providers/fireworks.svg";
import iconGemini from "../../assets/icons/providers/gemini.svg";
import iconGroq from "../../assets/icons/providers/groq.svg";
import iconHuggingface from "../../assets/icons/providers/huggingface.svg";
import iconKilo from "../../assets/icons/providers/kilo.svg";
import iconLlmgateway from "../../assets/icons/providers/llmgateway.svg";
import iconLmstudio from "../../assets/icons/providers/lmstudio.svg";
import iconMeta from "../../assets/icons/providers/meta.svg";
import iconMinimax from "../../assets/icons/providers/minimax.svg";
import iconMistral from "../../assets/icons/providers/mistral.svg";
import iconModelscope from "../../assets/icons/providers/modelscope.svg";
import iconMoonshot from "../../assets/icons/providers/moonshot.svg";
import iconNebius from "../../assets/icons/providers/nebius.svg";
import iconNovita from "../../assets/icons/providers/novita.svg";
import iconNvidia from "../../assets/icons/providers/nvidia.svg";
import iconOllama from "../../assets/icons/providers/ollama.svg";
import iconOpenai from "../../assets/icons/providers/openai.svg";
import iconOpencode from "../../assets/icons/providers/opencode.svg";
import iconOpenrouter from "../../assets/icons/providers/openrouter.svg";
import iconPerplexity from "../../assets/icons/providers/perplexity.svg";
import iconPoe from "../../assets/icons/providers/poe.svg";
import iconQiniu from "../../assets/icons/providers/qiniu.svg";
import iconSambanova from "../../assets/icons/providers/sambanova.svg";
import iconSensenova from "../../assets/icons/providers/sensenova.svg";
import iconSiliconflow from "../../assets/icons/providers/siliconflow.svg";
import iconStepfun from "../../assets/icons/providers/stepfun.svg";
import iconTencent from "../../assets/icons/providers/tencent.svg";
import iconTogether from "../../assets/icons/providers/together.svg";
import iconUpstage from "../../assets/icons/providers/upstage.svg";
import iconVolcengine from "../../assets/icons/providers/volcengine.svg";
import iconXai from "../../assets/icons/providers/xai.svg";
import iconXiaomi from "../../assets/icons/providers/xiaomi.svg";
import iconZai from "../../assets/icons/providers/zai.svg";
import iconZenmux from "../../assets/icons/providers/zenmux.svg";
import { G2 } from "./motion";
import { ToneIcon } from "./ToneIcon";

interface BrandSpec {
  src: ImageAsset;
  mono: boolean;
}

export const PROVIDER_BRAND_ASSETS = {
  "302ai": { src: icon302ai, mono: false },
  aihubmix: { src: iconAihubmix, mono: false },
  aimlapi: { src: iconAimlapi, mono: true },
  alibaba: { src: iconAlibaba, mono: false },
  anthropic: { src: iconAnthropic, mono: false },
  bigmodel: { src: iconBigmodel, mono: false },
  cerebras: { src: iconCerebras, mono: true },
  cloudflare: { src: iconCloudflare, mono: false },
  cohere: { src: iconCohere, mono: false },
  commandcode: { src: iconCommandcode, mono: true },
  copilot: { src: iconCopilot, mono: false },
  deepinfra: { src: iconDeepinfra, mono: false },
  deepseek: { src: iconDeepseek, mono: false },
  fireworks: { src: iconFireworks, mono: false },
  gemini: { src: iconGemini, mono: false },
  groq: { src: iconGroq, mono: true },
  huggingface: { src: iconHuggingface, mono: false },
  kilo: { src: iconKilo, mono: true },
  llmgateway: { src: iconLlmgateway, mono: true },
  lmstudio: { src: iconLmstudio, mono: true },
  meta: { src: iconMeta, mono: false },
  minimax: { src: iconMinimax, mono: false },
  mistral: { src: iconMistral, mono: false },
  modelscope: { src: iconModelscope, mono: false },
  moonshot: { src: iconMoonshot, mono: true },
  nebius: { src: iconNebius, mono: true },
  novita: { src: iconNovita, mono: false },
  nvidia: { src: iconNvidia, mono: false },
  ollama: { src: iconOllama, mono: true },
  openai: { src: iconOpenai, mono: true },
  opencode: { src: iconOpencode, mono: true },
  openrouter: { src: iconOpenrouter, mono: false },
  perplexity: { src: iconPerplexity, mono: false },
  poe: { src: iconPoe, mono: true },
  qiniu: { src: iconQiniu, mono: false },
  sambanova: { src: iconSambanova, mono: false },
  sensenova: { src: iconSensenova, mono: false },
  siliconflow: { src: iconSiliconflow, mono: false },
  stepfun: { src: iconStepfun, mono: false },
  tencent: { src: iconTencent, mono: false },
  together: { src: iconTogether, mono: false },
  upstage: { src: iconUpstage, mono: false },
  volcengine: { src: iconVolcengine, mono: false },
  xai: { src: iconXai, mono: true },
  xiaomi: { src: iconXiaomi, mono: false },
  zai: { src: iconZai, mono: true },
  zenmux: { src: iconZenmux, mono: true },
} satisfies Record<string, BrandSpec>;

export type ProviderBrandIconKey = keyof typeof PROVIDER_BRAND_ASSETS;

const PROVIDER_MATCH_RULES: readonly [ProviderBrandIconKey, readonly string[]][] = [
  ["deepseek", ["deepseek"]],
  ["bigmodel", ["bigmodel", "zhipu", "智谱", "chatglm"]],
  ["zai", ["api.z.ai", "z.ai", "zai-"]],
  ["moonshot", ["moonshot", "kimi"]],
  ["minimax", ["minimax", "minimaxi"]],
  ["alibaba", ["dashscope", "bailian", "alibaba", "百炼", "通义", "aliyun", "qwen"]],
  ["siliconflow", ["siliconflow", "硅基"]],
  ["volcengine", ["volcengine", "volces", "ark.cn", "火山", "豆包", "doubao"]],
  ["stepfun", ["stepfun", "阶跃"]],
  ["sensenova", ["sensenova", "商汤"]],
  ["tencent", ["tencent", "tokenhub", "hunyuan", "腾讯"]],
  ["qiniu", ["qnaigc", "qiniu", "七牛"]],
  ["modelscope", ["modelscope", "魔搭"]],
  ["xiaomi", ["xiaomi", "mimo", "小米"]],
  ["openrouter", ["openrouter"]],
  ["anthropic", ["anthropic", "claude"]],
  ["gemini", ["generativelanguage.googleapis", "gemini", "google ai", "vertex"]],
  ["xai", ["api.x.ai", "x.ai", "xai", "grok"]],
  ["mistral", ["mistral", "codestral", "pixtral"]],
  ["groq", ["api.groq.com", "groq"]],
  ["cohere", ["cohere"]],
  ["together", ["together.xyz", "togetherai", "together ai"]],
  ["deepinfra", ["deepinfra"]],
  ["fireworks", ["fireworks"]],
  ["perplexity", ["perplexity"]],
  ["cerebras", ["cerebras"]],
  ["sambanova", ["sambanova"]],
  ["novita", ["novita"]],
  ["nebius", ["nebius"]],
  ["huggingface", ["huggingface", "hf.co"]],
  ["nvidia", ["nvidia", "nim."]],
  ["copilot", ["githubcopilot", "copilot"]],
  ["cloudflare", ["cloudflare", "workers.ai"]],
  ["upstage", ["upstage"]],
  ["302ai", ["302.ai", "302ai"]],
  ["aihubmix", ["aihubmix"]],
  ["zenmux", ["zenmux"]],
  ["kilo", ["kilo.ai", "kilo code", "kilocode"]],
  ["aimlapi", ["aimlapi"]],
  ["poe", ["api.poe.com", "poe.com"]],
  ["llmgateway", ["llmgateway"]],
  ["commandcode", ["commandcode", "command code"]],
  ["opencode", ["opencode"]],
  ["lmstudio", ["lmstudio", "lm studio", ":1234"]],
  ["ollama", ["ollama", ":11434"]],
  ["meta", ["meta-llama", "llama"]],
  ["openai", ["api.openai.com", "openai"]],
];

const MODEL_MATCH_RULES: readonly [ProviderBrandIconKey, readonly string[]][] = [
  ["deepseek", ["deepseek"]],
  ["anthropic", ["claude"]],
  ["gemini", ["gemini", "gemma"]],
  ["openai", ["gpt-", "gpt4", "gpt5", "chatgpt", "o1-", "o3-", "o4-", "o1", "o3", "o4", "openai/"]],
  ["alibaba", ["qwen", "qwq", "qvq"]],
  ["bigmodel", ["glm-", "glm4", "chatglm", "codegeex"]],
  ["moonshot", ["kimi", "moonshot"]],
  ["minimax", ["minimax", "abab"]],
  ["xai", ["grok"]],
  ["meta", ["llama"]],
  ["mistral", ["mistral", "mixtral", "codestral", "pixtral", "ministral", "magistral"]],
  ["volcengine", ["doubao", "ep-20"]],
  ["tencent", ["hunyuan"]],
  ["stepfun", ["step-1", "step-2", "stepfun"]],
  ["sensenova", ["sensenova", "sensechat"]],
  ["xiaomi", ["mimo"]],
  ["perplexity", ["sonar", "pplx"]],
  ["cohere", ["command-r", "command-a", "c4ai"]],
  ["nvidia", ["nemotron"]],
  ["upstage", ["solar-"]],
];

function isValidBrandKey(key: string | null | undefined): key is ProviderBrandIconKey {
  return Boolean(key && Object.prototype.hasOwnProperty.call(PROVIDER_BRAND_ASSETS, key));
}

function matchModelNeedle(norm: string, needle: string): boolean {
  if (needle === "o1" || needle === "o3" || needle === "o4") {
    return (
      norm === needle ||
      norm.endsWith(`/${needle}`) ||
      norm.includes(`/${needle}-`) ||
      norm.startsWith(`${needle}-`)
    );
  }
  return norm.includes(needle);
}

/** Resolves a model ID (e.g. `deepseek-v4.1-flash`, `anthropic/claude-sonnet-4`) to a brand logo key. */
export function resolveModelIconKey(
  modelId: string | null | undefined,
  fallbackKey?: ProviderBrandIconKey | null,
): ProviderBrandIconKey | null {
  const norm = (modelId ?? "").trim().toLowerCase();
  if (norm) {
    for (const [key, needles] of MODEL_MATCH_RULES) {
      if (needles.some((needle) => matchModelNeedle(norm, needle))) {
        return key;
      }
    }
  }
  return fallbackKey ?? null;
}

export interface ProviderIconLookup {
  iconKey?: string | null;
  name?: string | null;
  baseUrl?: string | null;
  kind?: string | null;
  defaultModel?: string | null;
}

/** Resolves a configured provider to its official brand logo key by key, name, URL, model, or protocol. */
export function resolveProviderIconKey(
  input: ProviderIconLookup | null | undefined,
): ProviderBrandIconKey | null {
  if (!input) return null;
  if (isValidBrandKey(input.iconKey)) return input.iconKey;

  const haystack = `${input.name ?? ""} ${input.baseUrl ?? ""}`.toLowerCase().trim();
  if (haystack) {
    for (const [key, needles] of PROVIDER_MATCH_RULES) {
      if (needles.some((needle) => haystack.includes(needle))) {
        return key;
      }
    }
  }

  // Fallback to default model family (e.g. custom relay hosting DeepSeek or Claude)
  const fromModel = resolveModelIconKey(input.defaultModel);
  if (fromModel) return fromModel;

  // Protocol-level fallback only for strongly branded native protocols
  const kind = (input.kind ?? "").trim().toLowerCase();
  if (kind === "anthropic") return "anthropic";
  if (kind === "gemini") return "gemini";
  if (kind === "ollama") return "ollama";
  return null;
}

function monogramChar(label: string | null | undefined): string {
  const trimmed = (label ?? "").trim();
  const match = trimmed.match(/[\p{L}\p{N}]/u);
  return match ? match[0].toUpperCase() : "";
}

export interface ProviderBrandIconProps {
  /** Explicit icon key (e.g. `"deepseek"`, `"openai"`). */
  iconKey?: ProviderBrandIconKey | string | null;
  /** Provider name for automatic brand matching & monogram fallback. */
  name?: string | null;
  /** Provider Base URL for host-based brand matching. */
  baseUrl?: string | null;
  /** Provider protocol kind (`anthropic`, `gemini`, `ollama`, etc.). */
  kind?: string | null;
  /** Model ID for model-family brand resolution (takes priority when `preferModel` is true). */
  modelId?: string | null;
  /** When true, resolves by `modelId` first before falling back to provider attributes. */
  preferModel?: boolean;
  /** Pixel size of the rendered icon/badge (default `24`). */
  size?: number;
  /** Whether to wrap the icon in a rounded tonal container (default `true` for sizes >= 22). */
  framed?: boolean;
  class?: string;
  style?: ViewStyle;
}

export function ProviderBrandIcon(props: ProviderBrandIconProps): JSX.Element {
  const size = () => props.size ?? 24;
  const framed = () => (props.framed !== undefined ? props.framed : size() >= 22);

  const resolvedKey = (): ProviderBrandIconKey | null => {
    if (isValidBrandKey(props.iconKey)) return props.iconKey;
    if (props.preferModel && props.modelId) {
      const fromModel = resolveModelIconKey(props.modelId);
      if (fromModel) return fromModel;
    }
    return resolveProviderIconKey({
      iconKey: props.iconKey,
      name: props.name,
      baseUrl: props.baseUrl,
      kind: props.kind,
      defaultModel: props.modelId,
    });
  };

  const spec = () => {
    const key = resolvedKey();
    return key ? PROVIDER_BRAND_ASSETS[key] : null;
  };

  const glyphSize = () => (framed() ? Math.max(12, Math.round(size() * 0.64)) : size());
  const monogram = () => monogramChar(props.name || props.modelId || "");

  return (
    <If
      when={framed()}
      else={
        <If
          when={spec() !== null}
          else={
            <View
              style={{ ...G2, ...(props.style ?? {}), width: size(), height: size() }}
              class={`rounded-[6px] bg-tint-field items-center justify-center shrink-0 ${props.class ?? ""}`}
            >
              <If
                when={monogram().length > 0}
                else={
                  <ToneIcon
                    name="cpu"
                    size={Math.max(10, Math.round(size() * 0.68))}
                    class="tint-ink-secondary"
                  />
                }
              >
                <Text
                  style={{ fontSize: Math.max(9, Math.round(size() * 0.56)) }}
                  class="font-semibold text-ink-secondary"
                >
                  {monogram()}
                </Text>
              </If>
            </View>
          }
        >
          <Image
            src={spec()!.src}
            style={{ ...(props.style ?? {}), width: size(), height: size() }}
            class={`object-contain shrink-0 ${spec()!.mono ? "tint-foreground" : ""} ${props.class ?? ""}`}
          />
        </If>
      }
    >
      <View
        style={{ ...G2, ...(props.style ?? {}), width: size(), height: size() }}
        class={`rounded-[8px] bg-tint-field items-center justify-center shrink-0 overflow-hidden ${props.class ?? ""}`}
      >
        <If
          when={spec() !== null}
          else={
            <If
              when={monogram().length > 0}
              else={
                <ToneIcon
                  name="cpu"
                  size={Math.max(12, Math.round(size() * 0.52))}
                  class="tint-ink-secondary"
                />
              }
            >
              <Text
                style={{ fontSize: Math.max(10, Math.round(size() * 0.44)) }}
                class="font-semibold text-ink-secondary"
              >
                {monogram()}
              </Text>
            </If>
          }
        >
          <Image
            src={spec()!.src}
            style={{ width: glyphSize(), height: glyphSize() }}
            class={`object-contain ${spec()!.mono ? "tint-foreground" : ""}`}
          />
        </If>
      </View>
    </If>
  );
}
