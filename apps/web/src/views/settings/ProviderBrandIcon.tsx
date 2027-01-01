/**
 * ProviderBrandIcon (Web) — Official brand SVG renderer for AI providers & model families.
 * Assets in `public/icons/providers/*.svg` derived from `lobe-icons` (MIT) & `dsh-provider-studio`.
 * Monochrome marks use CSS mask-image tinted to `var(--text)` so they stay crisp across themes.
 */
import type { CSSProperties } from 'react';

const MONO_KEYS = new Set([
  'aimlapi',
  'cerebras',
  'commandcode',
  'groq',
  'kilo',
  'llmgateway',
  'lmstudio',
  'moonshot',
  'nebius',
  'ollama',
  'openai',
  'opencode',
  'poe',
  'xai',
  'zai',
  'zenmux',
]);

const PROVIDER_RULES: readonly [string, readonly string[]][] = [
  ['deepseek', ['deepseek']],
  ['bigmodel', ['bigmodel', 'zhipu', '智谱', 'chatglm']],
  ['zai', ['api.z.ai', 'z.ai', 'zai-']],
  ['moonshot', ['moonshot', 'kimi']],
  ['minimax', ['minimax', 'minimaxi']],
  ['alibaba', ['dashscope', 'bailian', 'alibaba', '百炼', '通义', 'aliyun', 'qwen']],
  ['siliconflow', ['siliconflow', '硅基']],
  ['volcengine', ['volcengine', 'volces', 'ark.cn', '火山', '豆包', 'doubao']],
  ['stepfun', ['stepfun', '阶跃']],
  ['sensenova', ['sensenova', '商汤']],
  ['tencent', ['tencent', 'tokenhub', 'hunyuan', '腾讯']],
  ['qiniu', ['qnaigc', 'qiniu', '七牛']],
  ['modelscope', ['modelscope', '魔搭']],
  ['xiaomi', ['xiaomi', 'mimo', '小米']],
  ['openrouter', ['openrouter']],
  ['anthropic', ['anthropic', 'claude']],
  ['gemini', ['generativelanguage.googleapis', 'gemini', 'google ai', 'vertex']],
  ['xai', ['api.x.ai', 'x.ai', 'xai', 'grok']],
  ['mistral', ['mistral', 'codestral', 'pixtral']],
  ['groq', ['api.groq.com', 'groq']],
  ['cohere', ['cohere']],
  ['together', ['together.xyz', 'togetherai', 'together ai']],
  ['deepinfra', ['deepinfra']],
  ['fireworks', ['fireworks']],
  ['perplexity', ['perplexity']],
  ['cerebras', ['cerebras']],
  ['sambanova', ['sambanova']],
  ['novita', ['novita']],
  ['nebius', ['nebius']],
  ['huggingface', ['huggingface', 'hf.co']],
  ['nvidia', ['nvidia', 'nim.']],
  ['copilot', ['githubcopilot', 'copilot']],
  ['cloudflare', ['cloudflare', 'workers.ai']],
  ['upstage', ['upstage']],
  ['302ai', ['302.ai', '302ai']],
  ['aihubmix', ['aihubmix']],
  ['zenmux', ['zenmux']],
  ['kilo', ['kilo.ai', 'kilo code', 'kilocode']],
  ['aimlapi', ['aimlapi']],
  ['poe', ['api.poe.com', 'poe.com']],
  ['llmgateway', ['llmgateway']],
  ['commandcode', ['commandcode', 'command code']],
  ['opencode', ['opencode']],
  ['lmstudio', ['lmstudio', 'lm studio', ':1234']],
  ['ollama', ['ollama', ':11434']],
  ['meta', ['meta-llama', 'llama']],
  ['openai', ['api.openai.com', 'openai']],
];

const MODEL_RULES: readonly [string, readonly string[]][] = [
  ['deepseek', ['deepseek']],
  ['anthropic', ['claude']],
  ['gemini', ['gemini', 'gemma']],
  ['openai', ['gpt-', 'gpt4', 'gpt5', 'chatgpt', 'o1-', 'o3-', 'o4-', 'openai/']],
  ['alibaba', ['qwen', 'qwq', 'qvq']],
  ['bigmodel', ['glm-', 'glm4', 'chatglm']],
  ['moonshot', ['kimi', 'moonshot']],
  ['minimax', ['minimax', 'abab']],
  ['xai', ['grok']],
  ['meta', ['llama']],
  ['mistral', ['mistral', 'mixtral', 'codestral']],
  ['volcengine', ['doubao']],
  ['tencent', ['hunyuan']],
  ['stepfun', ['step-1', 'step-2', 'stepfun']],
  ['xiaomi', ['mimo']],
  ['perplexity', ['sonar']],
  ['cohere', ['command-r', 'command-a']],
];

function resolveWebProviderIconKey(input: {
  name?: string | null;
  baseUrl?: string | null;
  kind?: string | null;
  modelId?: string | null;
  preferModel?: boolean;
}): string | null {
  const matchModel = () => {
    const m = (input.modelId ?? '').trim().toLowerCase();
    if (!m) return null;
    for (const [key, needles] of MODEL_RULES) {
      if (needles.some((n) => m.includes(n))) return key;
    }
    return null;
  };
  if (input.preferModel) {
    const hit = matchModel();
    if (hit) return hit;
  }
  const haystack = `${input.name ?? ''} ${input.baseUrl ?? ''}`.toLowerCase().trim();
  if (haystack) {
    for (const [key, needles] of PROVIDER_RULES) {
      if (needles.some((n) => haystack.includes(n))) return key;
    }
  }
  const fromModel = matchModel();
  if (fromModel) return fromModel;
  const kind = (input.kind ?? '').trim().toLowerCase();
  if (kind === 'anthropic' || kind === 'gemini' || kind === 'ollama') return kind;
  return null;
}

function firstChar(label: string | null | undefined): string {
  const match = (label ?? '').trim().match(/[\p{L}\p{N}]/u);
  return match ? match[0].toUpperCase() : '?';
}

export function ProviderBrandIcon({
  name,
  baseUrl,
  kind,
  modelId,
  preferModel = false,
  size = 'md',
}: {
  name?: string | null;
  baseUrl?: string | null;
  kind?: string | null;
  modelId?: string | null;
  preferModel?: boolean;
  size?: 'sm' | 'md';
}) {
  const key = resolveWebProviderIconKey({ name, baseUrl, kind, modelId, preferModel });
  const sizeClass = size === 'sm' ? 'is-sm' : 'is-md';
  if (!key) {
    return (
      <span className={`provider-brand-mark is-fallback ${sizeClass}`} aria-hidden="true">
        {firstChar(name || modelId)}
      </span>
    );
  }
  const src = `/icons/providers/${key}.svg`;
  if (MONO_KEYS.has(key)) {
    const maskStyle = {
      maskImage: `url("${src}")`,
      WebkitMaskImage: `url("${src}")`,
    } as CSSProperties;
    return (
      <span className={`provider-brand-mark ${sizeClass}`} aria-hidden="true">
        <span className="provider-brand-mask" style={maskStyle} />
      </span>
    );
  }
  return (
    <span className={`provider-brand-mark ${sizeClass}`} aria-hidden="true">
      <img className="provider-brand-img" src={src} alt="" />
    </span>
  );
}
