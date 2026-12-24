#!/usr/bin/env node
/**
 * Reproducible provider catalog & static brand icon sync pipeline for FDBase.
 *
 * Generates:
 *   1. server/internal/platform/llmproviders/catalogdata/catalog.json   (embedded via //go:embed)
 *   2. web/public/provider-icons/<icon>.<svg|webp>             (static icons, zero JS bundle bloat)
 *
 * Provenance & Licenses:
 *   - Provider directory base: models.dev (https://github.com/anomalyco/models.dev, MIT)
 *     via dsh-provider-studio (MIT) curated + long-tail snapshot
 *   - Brand icons: lobe-icons (https://github.com/lobehub/lobe-icons, MIT) & vendor favicons
 *     packaged in dsh-provider-studio (MIT); rasters are 48x48 WebP.
 *   - FDBase built-in 11 presets & local inference runtimes (Apache-2.0) pinned at the top.
 *
 * Usage:
 *   node scripts/sync-provider-catalog.mjs
 *   node scripts/sync-provider-catalog.mjs --source /path/to/dsh-provider-studio
 *   node scripts/sync-provider-catalog.mjs --refresh-models-dev
 *   node scripts/sync-provider-catalog.mjs --no-icons
 *   node scripts/sync-provider-catalog.mjs --check
 */

import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_SOURCE = process.env.DSH_PROVIDER_STUDIO_DIR || resolve(REPO_ROOT, '../../dsh-provider-studio')
const CATALOG_PATH = join(REPO_ROOT, 'server/internal/platform/llmproviders/catalogdata/catalog.json')
const ICONS_OUT_DIR = join(REPO_ROOT, 'web/public/provider-icons')

const VALID_REGIONS = new Set(['cn', 'global', 'local'])
const VALID_GROUPS = new Set(['domestic', 'global', 'gateway', 'local'])
const VALID_TIERS = new Set(['curated', 'more'])
const VALID_PROTOCOLS = new Set(['openai', 'openai_responses', 'anthropic', 'gemini'])
const VALID_CURRENCIES = new Set(['USD', 'CNY'])
const VALID_ICON_TONES = new Set(['mono', 'color'])
const VALID_ICON_FRAMES = new Set(['none', 'light', 'dark'])

const NEUTRAL_SVG_NEEDLES = ['fill="#5b6070"', 'fill="currentColor"', 'fill="#5B6070"']

/**
 * FDBase canonical 11 presets (100% backward-compatible with server/internal/core/gateway/presets.go)
 * pinned at the very top of curated catalog.
 */
const PINNED_FDBASE_PRESETS = [
  {
    slug: 'openai',
    upstreamId: 'openai',
    name: 'OpenAI',
    name_zh: 'OpenAI',
    region: 'global',
    group: 'global',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://api.openai.com/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: 'openai',
    sample_models: ['gpt-5.4', 'gpt-5.4-mini', 'gpt-4.1', 'text-embedding-3-large'],
    key_prefix_hints: ['sk-proj-', 'sk-svcacct-'],
    note: 'Supports both Chat Completions and Responses API',
    note_zh: '支持 Chat Completions 与 Responses 接口',
    aliases: ['openai', 'chatgpt', 'gpt', 'api.openai.com'],
  },
  {
    slug: 'anthropic',
    upstreamId: 'anthropic',
    name: 'Anthropic',
    name_zh: 'Anthropic',
    region: 'global',
    group: 'global',
    tier: 'curated',
    protocol: 'anthropic',
    base_url: 'https://api.anthropic.com',
    pricing_currency: 'USD',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: 'anthropic',
    sample_models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
    key_prefix_hints: ['sk-ant-api03-', 'sk-ant-'],
    note: 'Use root URL only; /v1/messages is appended automatically',
    note_zh: '填根地址即可，客户端自动补全 /v1/messages',
    aliases: ['anthropic', 'claude', 'api.anthropic.com'],
  },
  {
    slug: 'gemini',
    upstreamId: null,
    name: 'Google Gemini',
    name_zh: 'Google Gemini',
    region: 'global',
    group: 'global',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    pricing_currency: 'USD',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: '',
    sample_models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    key_prefix_hints: ['AIzaSy'],
    note: 'OpenAI-compatible endpoint for Google AI Studio keys',
    note_zh: 'Google AI Studio OpenAI 兼容端点',
    aliases: ['gemini', 'google', 'google-gemini', 'aistudio', 'generativelanguage.googleapis.com'],
  },
  {
    slug: 'openrouter',
    upstreamId: 'openrouter',
    name: 'OpenRouter',
    name_zh: 'OpenRouter',
    region: 'global',
    group: 'gateway',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://openrouter.ai/api/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: 'openrouter',
    sample_models: [
      'openai/gpt-5.4',
      'anthropic/claude-sonnet-4-6',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-r1',
    ],
    key_prefix_hints: ['sk-or-v1-', 'sk-or-'],
    note: 'Unified aggregator across 300+ models',
    note_zh: '统一聚合 300+ 海内外模型',
    aliases: ['openrouter', 'openrouter.ai'],
  },
  {
    slug: 'ollama',
    upstreamId: null,
    name: 'Ollama',
    name_zh: 'Ollama',
    region: 'local',
    group: 'local',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'http://127.0.0.1:11434/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'ollama',
    is_local: true,
    icon: 'ollama',
    sample_models: ['qwen3:32b', 'deepseek-r1:32b', 'llama3.3:70b', 'bge-m3'],
    key_prefix_hints: [],
    note: 'Local Ollama daemon on port 11434 (no API key required)',
    note_zh: '本机 11434 端口 Ollama 推理服务（免 API Key）',
    aliases: ['ollama', 'local', 'local-ollama', '127.0.0.1:11434', 'localhost:11434', '本地', '本地模型'],
  },
  {
    slug: 'deepseek',
    upstreamId: 'deepseek',
    name: 'DeepSeek',
    name_zh: 'DeepSeek',
    region: 'cn',
    group: 'domestic',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://api.deepseek.com/v1',
    pricing_currency: 'CNY',
    gateway_rewrite_profile: 'deepseek',
    is_local: false,
    icon: 'deepseek',
    sample_models: ['deepseek-chat', 'deepseek-reasoner'],
    key_prefix_hints: [],
    note: '',
    note_zh: '',
    aliases: ['deepseek', '深度求索', 'api.deepseek.com'],
  },
  {
    slug: 'bailian',
    upstreamId: 'alibaba-cn',
    name: 'Alibaba Cloud Bailian',
    name_zh: '阿里云百炼',
    region: 'cn',
    group: 'domestic',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    pricing_currency: 'CNY',
    gateway_rewrite_profile: 'qwen',
    is_local: false,
    icon: 'alibaba',
    sample_models: ['qwen3-max', 'qwen3-plus', 'qwen3-coder-plus', 'text-embedding-v4'],
    key_prefix_hints: [],
    note: 'Use dashscope-intl.aliyuncs.com for Global site',
    note_zh: '国际站请使用阿里云百炼国际版（dashscope-intl.aliyuncs.com）',
    aliases: [
      'bailian',
      'alibaba-cn',
      'aliyun',
      'dashscope',
      'qwen',
      '通义',
      '通义千问',
      '阿里云',
      '百炼',
      'dashscope.aliyuncs.com',
    ],
  },
  {
    slug: 'zhipu',
    upstreamId: 'zhipuai',
    name: 'Zhipu GLM',
    name_zh: '智谱 GLM',
    region: 'cn',
    group: 'domestic',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    pricing_currency: 'CNY',
    gateway_rewrite_profile: 'zai',
    is_local: false,
    icon: 'bigmodel',
    sample_models: ['glm-5', 'glm-4.7', 'glm-4.7-flash'],
    key_prefix_hints: [],
    note: 'Use api.z.ai/api/paas/v4 for Global Z.ai site',
    note_zh: '海外站请使用 Z.ai（api.z.ai）',
    aliases: ['zhipu', 'zhipuai', 'bigmodel', 'glm', '智谱', '智谱清言', 'open.bigmodel.cn'],
  },
  {
    slug: 'kimi',
    upstreamId: 'moonshotai-cn',
    name: 'Kimi',
    name_zh: 'Kimi',
    region: 'cn',
    group: 'domestic',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://api.moonshot.cn/v1',
    pricing_currency: 'CNY',
    gateway_rewrite_profile: 'kimi',
    is_local: false,
    icon: 'moonshot',
    sample_models: ['kimi-k2.5', 'kimi-k2-thinking', 'moonshot-v1-auto'],
    key_prefix_hints: [],
    note: 'Use api.moonshot.ai/v1 for the Global site',
    note_zh: '国际站用 api.moonshot.ai/v1',
    aliases: ['kimi', 'moonshot', 'moonshotai-cn', '月之暗面', 'api.moonshot.cn'],
  },
  {
    slug: 'doubao',
    upstreamId: 'volcengine',
    name: 'Volcengine Ark',
    name_zh: '火山方舟',
    region: 'cn',
    group: 'domestic',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    pricing_currency: 'CNY',
    gateway_rewrite_profile: 'qwen',
    is_local: false,
    icon: 'volcengine',
    sample_models: ['doubao-seed-1-6', 'doubao-seed-1-6-thinking', 'doubao-seed-1-6-flash'],
    key_prefix_hints: [],
    note: 'Volcengine Ark Beijing region endpoint',
    note_zh: '火山引擎方舟北京区端点',
    aliases: [
      'doubao',
      'volcengine',
      'volces',
      'ark',
      '豆包',
      '火山引擎',
      '火山方舟',
      '字节跳动',
      'ark.cn-beijing.volces.com',
    ],
  },
  {
    slug: 'minimax',
    upstreamId: 'minimax',
    name: 'MiniMax',
    name_zh: 'MiniMax',
    region: 'cn',
    group: 'domestic',
    tier: 'curated',
    protocol: 'anthropic',
    base_url: 'https://api.minimaxi.com/anthropic',
    pricing_currency: 'CNY',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: 'minimax',
    sample_models: ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3'],
    key_prefix_hints: [],
    note: 'Use api.minimax.io/anthropic for the Global site',
    note_zh: '国际站用 api.minimax.io/anthropic',
    aliases: ['minimax', 'minimaxi', '稀宇科技', '稀宇', '海螺', 'api.minimaxi.com'],
  },
]

/**
 * Additional curated local inference presets beyond dsh-provider-studio.
 */
const EXTRA_CURATED_PRESETS = [
  {
    slug: 'lmstudio',
    upstreamId: 'lmstudio',
    name: 'LM Studio',
    name_zh: 'LM Studio',
    region: 'local',
    group: 'local',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'http://127.0.0.1:1234/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'ollama',
    is_local: true,
    icon: 'lmstudio',
    sample_models: ['qwen3-14b', 'deepseek-r1-distill-qwen-14b'],
    key_prefix_hints: [],
    note: 'Local LM Studio server on port 1234',
    note_zh: '本机 1234 端口 LM Studio 服务',
    aliases: ['lmstudio', 'lm-studio', '127.0.0.1:1234', 'localhost:1234', '本地', '本地推理'],
  },
  {
    slug: 'vllm',
    upstreamId: null,
    name: 'vLLM',
    name_zh: 'vLLM',
    region: 'local',
    group: 'local',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'http://127.0.0.1:8000/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'ollama',
    is_local: true,
    icon: '',
    sample_models: ['Qwen/Qwen3-32B', 'deepseek-ai/DeepSeek-R1-Distill-Qwen-32B'],
    key_prefix_hints: [],
    note: 'High-throughput OpenAI-compatible vLLM server on port 8000',
    note_zh: '高性能私有部署 vLLM OpenAI 兼容端点（默认 8000 端口）',
    aliases: ['vllm', '127.0.0.1:8000', 'localhost:8000', '本地', '私有集群', '私有推理'],
  },
  {
    slug: 'mlx',
    upstreamId: null,
    name: 'MLX LM',
    name_zh: 'MLX LM',
    region: 'local',
    group: 'local',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'http://127.0.0.1:8080/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'ollama',
    is_local: true,
    icon: '',
    sample_models: ['mlx-community/Qwen3-14B-4bit', 'mlx-community/Llama-3.3-70B-Instruct-4bit'],
    key_prefix_hints: [],
    note: 'Apple Silicon mlx_lm.server on port 8080',
    note_zh: 'Apple Silicon 本机 mlx_lm.server 推理服务（默认 8080 端口）',
    aliases: [
      'mlx',
      'mlx-lm',
      'mlx_lm',
      'Apple Silicon',
      'apple-silicon',
      '127.0.0.1:8080',
      '本地',
      'mac本地',
    ],
  },
  {
    slug: 'sglang',
    upstreamId: null,
    name: 'SGLang',
    name_zh: 'SGLang',
    region: 'local',
    group: 'local',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'http://127.0.0.1:30000/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'ollama',
    is_local: true,
    icon: '',
    sample_models: ['Qwen/Qwen3-32B', 'deepseek-ai/DeepSeek-V3'],
    key_prefix_hints: [],
    note: 'SGLang OpenAI-compatible runtime on port 30000',
    note_zh: 'SGLang 高性能推理服务（默认 30000 端口）',
    aliases: ['sglang', '127.0.0.1:30000', 'localhost:30000', '本地', '私有集群'],
  },
  {
    slug: 'llamacpp',
    upstreamId: null,
    name: 'llama.cpp',
    name_zh: 'llama.cpp',
    region: 'local',
    group: 'local',
    tier: 'curated',
    protocol: 'openai',
    base_url: 'http://127.0.0.1:8080/v1',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'ollama',
    is_local: true,
    icon: '',
    sample_models: ['local-gguf'],
    key_prefix_hints: [],
    note: 'Local llama-server GGUF inference on port 8080',
    note_zh: '本机 llama-server GGUF 轻量推理服务',
    aliases: ['llamacpp', 'llama.cpp', 'llama.cpp server', 'llama-server', 'gguf', '127.0.0.1:8080', '本地'],
  },
]

const EXTRA_MORE_PRESETS = [
  {
    slug: 'gemini-native',
    upstreamId: null,
    name: 'Google Gemini Native',
    name_zh: 'Google Gemini 原生协议',
    region: 'global',
    group: 'global',
    tier: 'more',
    protocol: 'gemini',
    base_url: 'https://generativelanguage.googleapis.com/v1beta',
    pricing_currency: 'USD',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: '',
    sample_models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    key_prefix_hints: ['AIzaSy'],
    note: 'Native Gemini v1beta protocol with caching and thoughts token metering',
    note_zh: 'Gemini 原生 v1beta 协议，支持缓存与思考 Token 精细计费',
    aliases: ['gemini-native', 'google-native', 'gemini', '原生协议', 'generativelanguage.googleapis.com'],
  },
  {
    slug: 'minimax-global',
    upstreamId: null,
    name: 'MiniMax Global',
    name_zh: 'MiniMax 国际',
    region: 'global',
    group: 'domestic',
    tier: 'more',
    protocol: 'anthropic',
    base_url: 'https://api.minimax.io/anthropic',
    pricing_currency: 'USD',
    gateway_rewrite_profile: '',
    is_local: false,
    icon: 'minimax',
    sample_models: ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed'],
    key_prefix_hints: [],
    note: 'Use api.minimaxi.com/anthropic for the China site',
    note_zh: '中国站用 api.minimaxi.com/anthropic',
    aliases: ['minimax-global', 'minimax 国际站', 'minimax.io', 'api.minimax.io'],
  },
]

/** Key prefix hints for unambiguous vendor API key formats. */
const KEY_PREFIX_HINTS = {
  xai: ['xai-'],
  groq: ['gsk_'],
  nvidia: ['nvapi-'],
  cerebras: ['csk-'],
  'fireworks-ai': ['fw_'],
  huggingface: ['hf_'],
  perplexity: ['pplx-'],
  'perplexity-agent': ['pplx-'],
  togetherai: ['tgp_v1_'],
  'github-copilot': ['ghu_', 'gho_', 'github_pat_'],
  cohere: ['co-'],
}

/** Priority order for non-pinned curated templates so flagship global vendors lead curated lists. */
const CURATED_ORDER_PRIORITY = [
  'xai',
  'groq',
  'mistral',
  'cohere',
  'perplexity',
  'togetherai',
  'deepinfra',
  'fireworks-ai',
  'cerebras',
  'sambanova',
  'nvidia',
  'huggingface',
  'github-copilot',
  'novita-ai',
  'nebius',
]

/** Curated Chinese names, notes, sample models, and rewrite profiles for dsh-provider-studio curated templates. */
const CURATED_METADATA = {
  moonshotai: {
    name: 'Kimi Global',
    name_zh: 'Kimi 国际',
    region: 'global',
    group: 'domestic',
    tier: 'more',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'kimi',
    sample_models: ['kimi-k2.5', 'kimi-k2-thinking'],
    note: 'Use api.moonshot.cn/v1 for the China site',
    note_zh: '中国站请使用 kimi（api.moonshot.cn/v1）',
    aliases: ['moonshotai', 'moonshot', 'moonshot-global', 'kimi-global', 'kimi 国际站', '月之暗面', 'api.moonshot.ai'],
  },
  xai: {
    name_zh: 'xAI',
    sample_models: ['grok-4', 'grok-3-mini'],
    aliases: ['xai', 'grok', 'api.x.ai'],
  },
  commandcode: {
    name_zh: 'Command Code',
    sample_models: [],
    aliases: ['commandcode', 'command-code'],
  },
  opencode: {
    name_zh: 'OpenCode',
    sample_models: [],
    aliases: ['opencode', 'opencode.ai'],
  },
  'siliconflow-cn': {
    name_zh: '硅基流动',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-32B'],
    note: 'Use api.siliconflow.com/v1 for Global site',
    note_zh: '国际站请使用硅基流动国际版（api.siliconflow.com）',
    aliases: ['siliconflow-cn', 'siliconflow', '硅基流动', '硅基流动中国站', 'api.siliconflow.cn'],
  },
  zai: {
    name_zh: 'Z.ai',
    region: 'global',
    group: 'domestic',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'zai',
    sample_models: ['glm-5', 'glm-4.7'],
    note: 'Global site of Zhipu GLM',
    note_zh: '智谱 GLM 国际站',
    aliases: ['zai', 'z.ai', 'zhipu-global', '智谱国际', '智谱', 'api.z.ai'],
  },
  alibaba: {
    name_zh: '阿里云百炼国际',
    region: 'global',
    group: 'domestic',
    pricing_currency: 'USD',
    gateway_rewrite_profile: 'qwen',
    sample_models: ['qwen3-max', 'qwen-plus'],
    note: 'Global Alibaba Cloud Model Studio (Singapore)',
    note_zh: '阿里云百炼国际站（新加坡）',
    aliases: ['alibaba', 'bailian-global', 'dashscope-intl', '阿里云国际', '阿里云百炼国际站', '通义千问国际'],
  },
  siliconflow: {
    name_zh: '硅基流动国际',
    region: 'global',
    group: 'domestic',
    pricing_currency: 'USD',
    sample_models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-32B'],
    aliases: ['siliconflow', 'siliconflow-global', '硅基流动国际', '硅基流动国际站', 'api.siliconflow.com'],
  },
  stepfun: {
    name_zh: '阶跃星辰',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['step-2-16k', 'step-1-flash'],
    aliases: ['stepfun', '阶跃星辰', 'api.stepfun.com'],
  },
  sensenova: {
    name_zh: '商汤日日新',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['SenseNova-V6-Pro'],
    aliases: ['sensenova', '商汤', '日日新', 'token.sensenova.cn'],
  },
  'qiniu-ai': {
    name_zh: '七牛云 AI',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['deepseek-v3', 'qwen3-32b'],
    aliases: ['qiniu', 'qiniu-ai', '七牛云', 'api.qnaigc.com'],
  },
  modelscope: {
    name_zh: '魔搭社区',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['Qwen/Qwen3-32B', 'deepseek-ai/DeepSeek-R1'],
    aliases: ['modelscope', '魔搭', '魔搭社区', 'api-inference.modelscope.cn'],
  },
  tencent: {
    name_zh: '腾讯 TokenHub',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['hunyuan-turbos-latest'],
    aliases: ['tencent', 'hunyuan', '腾讯', '混元', 'tokenhub', '腾讯中国站', 'tokenhub.tencentmaas.com'],
  },
  'tencent-intl': {
    name_zh: '腾讯 TokenHub 国际',
    region: 'global',
    group: 'domestic',
    pricing_currency: 'USD',
    sample_models: ['hunyuan-turbos-latest'],
    aliases: ['tencent-intl', '腾讯国际', '腾讯新加坡', '新加坡', 'tokenhub-intl.tencentmaas.com'],
  },
  'xiaomi-mimo': {
    name_zh: '小米 MiMo',
    region: 'cn',
    group: 'domestic',
    pricing_currency: 'CNY',
    sample_models: ['mimo-v2-flash'],
    aliases: ['xiaomi', 'xiaomi-mimo', 'mimo', '小米', 'api.xiaomimimo.com'],
  },
  mistral: {
    name_zh: 'Mistral AI',
    sample_models: ['mistral-large-latest', 'codestral-latest'],
    aliases: ['mistral', 'codestral', 'api.mistral.ai'],
  },
  groq: {
    name_zh: 'Groq',
    sample_models: ['llama-3.3-70b-versatile', 'qwen-qwq-32b'],
    aliases: ['groq', 'api.groq.com'],
  },
  cohere: {
    name_zh: 'Cohere',
    sample_models: ['command-a-03-2025', 'command-r-plus'],
    aliases: ['cohere', 'command-r', 'api.cohere.ai'],
  },
  togetherai: {
    name_zh: 'Together AI',
    sample_models: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'deepseek-ai/DeepSeek-R1'],
    aliases: ['together', 'togetherai', 'api.together.xyz'],
  },
  deepinfra: {
    name_zh: 'DeepInfra',
    sample_models: ['meta-llama/Llama-3.3-70B-Instruct', 'Qwen/Qwen3-235B-A22B'],
    aliases: ['deepinfra', 'api.deepinfra.com'],
  },
  'fireworks-ai': {
    name_zh: 'Fireworks AI',
    sample_models: ['accounts/fireworks/models/deepseek-v3', 'accounts/fireworks/models/llama-v3p3-70b-instruct'],
    aliases: ['fireworks', 'fireworks-ai', 'api.fireworks.ai'],
  },
  perplexity: {
    name_zh: 'Perplexity',
    sample_models: ['sonar-pro', 'sonar-reasoning-pro'],
    aliases: ['perplexity', 'sonar', 'api.perplexity.ai'],
  },
  cerebras: {
    name_zh: 'Cerebras',
    sample_models: ['llama-3.3-70b', 'qwen-3-32b'],
    aliases: ['cerebras', 'api.cerebras.ai'],
  },
  sambanova: {
    name_zh: 'SambaNova',
    sample_models: ['Meta-Llama-3.3-70B-Instruct', 'DeepSeek-R1'],
    aliases: ['sambanova', 'api.sambanova.ai'],
  },
  'novita-ai': {
    name_zh: 'Novita AI',
    sample_models: ['deepseek/deepseek-v3-0324', 'qwen/qwen3-235b-a22b'],
    aliases: ['novita', 'novita-ai', 'api.novita.ai'],
  },
  nebius: {
    name_zh: 'Nebius AI',
    sample_models: ['meta-llama/Llama-3.3-70B-Instruct', 'deepseek-ai/DeepSeek-R1'],
    aliases: ['nebius', 'tokenfactory.nebius.com'],
  },
  huggingface: {
    name_zh: 'Hugging Face',
    sample_models: ['Qwen/Qwen2.5-72B-Instruct', 'meta-llama/Llama-3.3-70B-Instruct'],
    aliases: ['huggingface', 'hf', 'router.huggingface.co'],
  },
  nvidia: {
    name_zh: 'NVIDIA NIM',
    sample_models: ['meta/llama-3.3-70b-instruct', 'deepseek-ai/deepseek-r1'],
    aliases: ['nvidia', 'nim', 'integrate.api.nvidia.com'],
  },
  'github-copilot': {
    name_zh: 'GitHub Copilot',
    sample_models: ['gpt-4.1', 'claude-sonnet-4'],
    aliases: ['github-copilot', 'copilot', 'github', 'api.githubcopilot.com'],
  },
  '302ai': {
    name_zh: '302.AI',
    group: 'gateway',
    sample_models: ['gpt-4.1', 'claude-sonnet-4-6'],
    aliases: ['302ai', '302.ai', 'api.302.ai'],
  },
  aihubmix: {
    name_zh: 'AIHubMix',
    group: 'gateway',
    sample_models: ['gpt-4.1', 'claude-sonnet-4-6'],
    aliases: ['aihubmix', '推理时代', 'aihubmix.com'],
  },
  zenmux: {
    name_zh: 'ZenMux',
    group: 'gateway',
    sample_models: [],
    aliases: ['zenmux', 'zenmux.ai'],
  },
  kilo: {
    name_zh: 'Kilo Code',
    group: 'gateway',
    sample_models: [],
    aliases: ['kilo', 'kilo-code', 'api.kilo.ai'],
  },
  aimlapi: {
    name_zh: 'AI/ML API',
    group: 'gateway',
    sample_models: [],
    aliases: ['aimlapi', 'api.aimlapi.com'],
  },
  poe: {
    name_zh: 'Poe',
    group: 'gateway',
    sample_models: [],
    aliases: ['poe', 'api.poe.com'],
  },
  llmgateway: {
    name_zh: 'LLM Gateway',
    group: 'gateway',
    sample_models: [],
    aliases: ['llmgateway', 'api.llmgateway.io'],
  },
  'opencode-go': {
    name_zh: 'OpenCode Go',
    group: 'gateway',
    sample_models: [],
    aliases: ['opencode-go', 'opencode.ai'],
  },
}

/** Explicit Chinese / domestic overrides for long-tail providers. */
const MORE_CN_SLUGS = new Set([
  'alibaba-coding-plan-cn',
  'alibaba-token-plan-cn',
  'bailing',
  'drun',
  'kimi-code-plan-cn',
  'kuae-cloud-coding-plan',
  'longcat',
  'minimax-cn',
  'moark',
  'qihang-ai',
  'scnet-token-plan',
  'stepfun-step-plan',
  'tencent-coding-plan',
  'tencent-token-plan',
  'volcengine-coding-plan',
  'xiaomi',
  'xiaomi-token-plan-cn',
  'zhipuai-coding-plan',
])

const MORE_GATEWAY_SLUGS = new Set([
  'abacus',
  'agentrouter',
  'ai-router',
  'aiand',
  'aixy',
  'aki-io',
  'anyapi',
  'bothub',
  'cline-pass',
  'crossmodel',
  'daoxe',
  'edenai',
  'fastrouter',
  'helicone',
  'jiekou',
  'lowrouter',
  'mixlayer',
  'nano-gpt',
  'ofox',
  'orcarouter',
  'requesty',
  'routing-run',
  'tempr',
  'tokengo',
  'tokenrouter',
  'trustedrouter',
  'unorouter',
])

const MORE_ZH_NAMES = {
  'alibaba-coding-plan': '阿里云百炼 Coding Plan 国际',
  'alibaba-coding-plan-cn': '阿里云百炼 Coding Plan',
  'alibaba-token-plan': '阿里云百炼 Token Plan 国际',
  'alibaba-token-plan-cn': '阿里云百炼 Token Plan',
  bailing: '蚂蚁百灵',
  drun: 'D.Run',
  'kimi-code-plan-cn': 'Kimi Coding Plan',
  'kimi-code-plan-global': 'Kimi Coding Plan 国际',
  'kuae-cloud-coding-plan': '夸娥云 Coding Plan',
  longcat: '美团 LongCat',
  'minimax-cn': 'MiniMax 中国站',
  moark: '模力方舟',
  'ollama-cloud': 'Ollama Cloud',
  'qihang-ai': '启航 AI',
  'scnet-token-plan': '国家超算互联网 SCNet',
  'stepfun-ai': '阶跃星辰国际',
  'stepfun-step-plan': '阶跃星辰 Step Plan',
  'stepfun-ai-step-plan': '阶跃星辰 Step Plan 国际',
  'tencent-coding-plan': '腾讯云 Coding Plan',
  'tencent-token-plan': '腾讯云 Token Plan',
  'volcengine-coding-plan': '火山方舟 Coding Plan',
  xiaomi: '小米 MiMo OpenAI',
  'xiaomi-token-plan-cn': '小米 Token Plan',
  'xiaomi-token-plan-ams': '小米 Token Plan 欧洲',
  'xiaomi-token-plan-sgp': '小米 Token Plan 新加坡',
  'zai-coding-plan': 'Z.ai Coding Plan',
  'zhipuai-coding-plan': '智谱 AI Coding Plan',
}

function parseArgs(argv) {
  const opts = {
    source: DEFAULT_SOURCE,
    refreshModelsDev: false,
    syncIcons: true,
    check: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--source' && argv[i + 1]) {
      opts.source = resolve(argv[++i])
    } else if (arg === '--refresh-models-dev') {
      opts.refreshModelsDev = true
    } else if (arg === '--no-icons') {
      opts.syncIcons = false
    } else if (arg === '--check') {
      opts.check = true
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/sync-provider-catalog.mjs [options]
  --source <dir>         Path to dsh-provider-studio checkout (default: ${DEFAULT_SOURCE})
  --refresh-models-dev   Optionally fetch https://models.dev/api.json to enrich sample models
  --no-icons             Do not copy icons into web/public/provider-icons/
  --check                Verify existing catalog.json & web/public/provider-icons/ without modifying files`)
      process.exit(0)
    }
  }
  return opts
}

function mapProtocol(api) {
  switch (api) {
    case 'openai-completions':
    case 'openai':
      return 'openai'
    case 'openai-responses':
    case 'openai_responses':
      return 'openai_responses'
    case 'anthropic-messages':
    case 'anthropic':
      return 'anthropic'
    case 'gemini':
      return 'gemini'
    default:
      return 'openai'
  }
}

function extractHost(rawUrl) {
  try {
    const u = new URL(rawUrl)
    return u.hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isLocalUrl(rawUrl) {
  const host = extractHost(rawUrl)
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

function inferRewriteProfile(slug, baseURL) {
  const s = `${slug} ${baseURL}`.toLowerCase()
  if (s.includes('deepseek')) return 'deepseek'
  if (s.includes('dashscope') || s.includes('alibaba') || s.includes('bailian') || s.includes('volces') || s.includes('volcengine')) {
    return 'qwen'
  }
  if (s.includes('bigmodel') || s.includes('zhipu') || s.includes('api.z.ai') || slug.startsWith('zai')) {
    return 'zai'
  }
  if (s.includes('moonshot') || s.includes('kimi')) return 'kimi'
  if (isLocalUrl(baseURL)) return 'ollama'
  return ''
}

function mapIconFrame(rawTone) {
  if (rawTone === 'onLight') return 'light'
  if (rawTone === 'onDark') return 'dark'
  return 'none'
}

function dedupeStrings(arr) {
  const seen = new Set()
  const out = []
  for (const raw of arr || []) {
    const v = String(raw || '').trim()
    if (!v) continue
    const key = v.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(v)
  }
  return out
}

async function exists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/**
 * Scan dsh-provider-studio/assets/icons/ (fallback icons/) to index icon files,
 * detect mono SVGs, and read tones.json.
 */
async function loadIconSourceIndex(sourceDir) {
  const assetsDir = join(sourceDir, 'assets/icons')
  const rawIconsDir = join(sourceDir, 'icons')
  const useAssets = await exists(assetsDir)
  const dir = useAssets ? assetsDir : rawIconsDir
  const files = (await readdir(dir)).sort()

  let tones = {}
  const tonesPath = join(rawIconsDir, 'tones.json')
  if (await exists(tonesPath)) {
    tones = JSON.parse(await readFile(tonesPath, 'utf8'))
  }

  const index = new Map()
  for (const file of files) {
    const ext = extname(file).toLowerCase()
    if (ext !== '.svg' && ext !== '.webp') continue
    let key = file.slice(0, -ext.length)
    // Strip content hash from assets/icons/<key>.<12-hex>.<ext>
    const hashMatch = key.match(/^(.+)\.[0-9a-f]{12}$/)
    if (hashMatch) {
      key = hashMatch[1]
    }
    const fullPath = join(dir, file)
    let isMono = false
    if (ext === '.svg') {
      const content = await readFile(fullPath, 'utf8')
      isMono = NEUTRAL_SVG_NEEDLES.some((needle) => content.includes(needle))
    }
    index.set(key, {
      key,
      ext,
      srcPath: fullPath,
      destFile: `${key}${ext}`,
      iconPath: `/provider-icons/${key}${ext}`,
      iconTone: isMono ? 'mono' : 'color',
      iconFrame: mapIconFrame(tones[key]),
    })
  }
  return index
}

async function fetchModelsDevOptional() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await fetch('https://models.dev/api.json', {
      signal: controller.signal,
      headers: { 'User-Agent': 'FDBase-FDBase-CatalogSync/1.0' },
    })
    if (!res.ok) {
      console.warn(`warning: models.dev fetch returned HTTP ${res.status}; proceeding offline`)
      return null
    }
    return await res.json()
  } catch (err) {
    console.warn(`warning: models.dev fetch failed (${err.message}); proceeding offline`)
    return null
  } finally {
    clearTimeout(timer)
  }
}

function pickSampleModelsFromModelsDev(providerObj, limit = 4) {
  if (!providerObj || !providerObj.models || typeof providerObj.models !== 'object') return []
  const items = Object.entries(providerObj.models)
    .filter(([, m]) => m && typeof m === 'object' && m.status !== 'deprecated')
    .sort((a, b) => {
      const da = String(a[1].release_date || '')
      const db = String(b[1].release_date || '')
      return db.localeCompare(da) || a[0].localeCompare(b[0])
    })
  return items.slice(0, limit).map(([id]) => id)
}

function buildEntry(raw, iconIndex) {
  const iconKey = (raw.icon || '').trim()
  const iconMeta = iconKey ? iconIndex.get(iconKey) : null

  const host = extractHost(raw.base_url)
  const aliases = dedupeStrings([
    raw.slug,
    raw.name,
    raw.name_zh,
    host,
    ...(raw.aliases || []),
  ])

  const entry = {
    slug: String(raw.slug).trim().toLowerCase(),
    name: String(raw.name).trim(),
    name_zh: String(raw.name_zh || raw.name).trim(),
    region: raw.region,
    group: raw.group,
    tier: raw.tier,
    protocol: raw.protocol,
    base_url: String(raw.base_url).trim(),
    pricing_currency: raw.pricing_currency,
    gateway_rewrite_profile: String(raw.gateway_rewrite_profile || ''),
    is_local: Boolean(raw.is_local),
    icon: iconMeta ? iconMeta.key : '',
    icon_path: iconMeta ? iconMeta.iconPath : '',
    icon_tone: iconMeta ? iconMeta.iconTone : 'color',
    icon_frame: iconMeta ? iconMeta.iconFrame : 'none',
    sample_models: dedupeStrings(raw.sample_models || []),
    key_prefix_hints: dedupeStrings(raw.key_prefix_hints || []),
    note: String(raw.note || '').trim(),
    note_zh: String(raw.note_zh || raw.note || '').trim(),
    aliases,
  }
  return entry
}

function validateEntries(entries) {
  const errors = []
  const seen = new Set()
  const required11 = [
    'openai',
    'anthropic',
    'gemini',
    'openrouter',
    'ollama',
    'deepseek',
    'bailian',
    'zhipu',
    'kimi',
    'doubao',
    'minimax',
  ]
  const requiredLocal = ['ollama', 'lmstudio', 'vllm', 'mlx']

  if (entries.length < 220) {
    errors.push(`expected >= 220 entries, got ${entries.length}`)
  }

  let curatedCount = 0
  let moreCount = 0
  const curatedGroups = new Set()

  for (const e of entries) {
    if (!e.slug) errors.push('entry with empty slug')
    if (seen.has(e.slug)) errors.push(`duplicate slug: ${e.slug}`)
    seen.add(e.slug)

    if (!e.name) errors.push(`${e.slug}: empty name`)
    if (!e.name_zh) errors.push(`${e.slug}: empty name_zh`)
    if (!VALID_REGIONS.has(e.region)) errors.push(`${e.slug}: invalid region ${e.region}`)
    if (!VALID_GROUPS.has(e.group)) errors.push(`${e.slug}: invalid group ${e.group}`)
    if (!VALID_TIERS.has(e.tier)) errors.push(`${e.slug}: invalid tier ${e.tier}`)
    if (!VALID_PROTOCOLS.has(e.protocol)) errors.push(`${e.slug}: invalid protocol ${e.protocol}`)
    if (!VALID_CURRENCIES.has(e.pricing_currency)) {
      errors.push(`${e.slug}: invalid pricing_currency ${e.pricing_currency}`)
    }
    if (!VALID_ICON_TONES.has(e.icon_tone)) errors.push(`${e.slug}: invalid icon_tone ${e.icon_tone}`)
    if (!VALID_ICON_FRAMES.has(e.icon_frame)) {
      errors.push(`${e.slug}: invalid icon_frame ${e.icon_frame}`)
    }
    if (!e.base_url || !/^https?:\/\//.test(e.base_url)) {
      errors.push(`${e.slug}: invalid base_url ${e.base_url}`)
    }
    if (e.icon && !e.icon_path.startsWith('/provider-icons/')) {
      errors.push(`${e.slug}: icon set (${e.icon}) without valid icon_path (${e.icon_path})`)
    }
    if (e.tier === 'curated') {
      curatedCount++
      curatedGroups.add(e.group)
    } else {
      moreCount++
    }
  }

  for (const slug of [...required11, ...requiredLocal]) {
    if (!seen.has(slug)) errors.push(`missing required slug: ${slug}`)
  }
  if (curatedCount < 45) errors.push(`expected >= 45 curated entries, got ${curatedCount}`)
  if (moreCount < 170) errors.push(`expected >= 170 more entries, got ${moreCount}`)
  for (const g of VALID_GROUPS) {
    if (!curatedGroups.has(g)) errors.push(`curated tier missing group: ${g}`)
  }

  return errors
}

function serializeCatalog(entries) {
  // One compact JSON object per line inside a top-level array:
  // minimal raw bytes, clean git diffs, and high gzip ratio.
  return `[\n${entries.map((e) => `  ${JSON.stringify(e)}`).join(',\n')}\n]\n`
}

async function runCheck() {
  const raw = await readFile(CATALOG_PATH, 'utf8')
  const entries = JSON.parse(raw)
  const errors = validateEntries(entries)
  for (const e of entries) {
    if (e.icon_path) {
      const diskPath = join(REPO_ROOT, 'web/public', e.icon_path.replace(/^\/+/, ''))
      if (!(await exists(diskPath))) {
        errors.push(`${e.slug}: icon file missing at ${diskPath}`)
      }
    }
  }
  const rawBytes = Buffer.byteLength(raw, 'utf8')
  const gz = gzipSync(Buffer.from(raw, 'utf8'))
  if (gz.length > 60 * 1024) {
    errors.push(`catalog.json gzip size ${gz.length} exceeds 60 KB limit`)
  }
  if (errors.length > 0) {
    console.error(`Catalog check failed (${errors.length} errors):\n- ${errors.join('\n- ')}`)
    process.exit(1)
  }
  console.log(
    `Catalog check passed: ${entries.length} entries, raw=${rawBytes} B, gzip=${gz.length} B (${(gz.length / 1024).toFixed(2)} KB)`
  )
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.check) {
    await runCheck()
    return
  }

  const curatedPath = join(opts.source, 'src/client/templates/curated.js')
  const morePath = join(opts.source, 'src/client/templates/more.js')
  const i18nPath = join(opts.source, 'src/client/i18n.js')

  if (!(await exists(curatedPath)) || !(await exists(morePath))) {
    console.error(`Source templates not found under ${opts.source}`)
    console.error('Pass --source /path/to/dsh-provider-studio or set DSH_PROVIDER_STUDIO_DIR.')
    process.exit(1)
  }

  const [{ CURATED_TEMPLATES }, { MORE_TEMPLATES }, { ZH }] = await Promise.all([
    import(pathToFileURL(curatedPath).href),
    import(pathToFileURL(morePath).href),
    import(pathToFileURL(i18nPath).href),
  ])

  const iconIndex = await loadIconSourceIndex(opts.source)
  const modelsDev = opts.refreshModelsDev ? await fetchModelsDevOptional() : null

  const consumedUpstreamIds = new Set()
  const entries = []

  // 1. Pinned 11 FDBase presets (100% compatible with presets.go)
  for (const preset of PINNED_FDBASE_PRESETS) {
    if (preset.upstreamId) consumedUpstreamIds.add(preset.upstreamId)
    entries.push(buildEntry(preset, iconIndex))
  }

  // 2. Extra curated local inference & native protocol presets
  for (const preset of EXTRA_CURATED_PRESETS) {
    if (preset.upstreamId) consumedUpstreamIds.add(preset.upstreamId)
    entries.push(buildEntry(preset, iconIndex))
  }

  // 3. Remaining curated templates from dsh-provider-studio (ordered with global flagships first)
  const moreEntries = []
  for (const preset of EXTRA_MORE_PRESETS) {
    moreEntries.push(buildEntry(preset, iconIndex))
  }

  const priorityRank = new Map(CURATED_ORDER_PRIORITY.map((id, idx) => [id, idx]))
  const orderedCuratedTemplates = [...CURATED_TEMPLATES].sort((a, b) => {
    const ra = priorityRank.has(a.id) ? priorityRank.get(a.id) : Number.MAX_SAFE_INTEGER
    const rb = priorityRank.has(b.id) ? priorityRank.get(b.id) : Number.MAX_SAFE_INTEGER
    return ra - rb
  })

  for (const tpl of orderedCuratedTemplates) {
    if (consumedUpstreamIds.has(tpl.id)) continue
    consumedUpstreamIds.add(tpl.id)

    const meta = CURATED_METADATA[tpl.id] || {}
    const i18nLabel = tpl.i18n?.label ? ZH[tpl.i18n.label] : ''
    const i18nDisplay = tpl.i18n?.displayName ? ZH[tpl.i18n.displayName] : ''
    const i18nNote = tpl.i18n?.note ? ZH[tpl.i18n.note] : ''

    let group = meta.group
    if (!group) {
      if (tpl.group === 'groupCn') group = 'domestic'
      else if (tpl.group === 'groupGateway') group = 'gateway'
      else if (tpl.group === 'groupGlobal') group = 'global'
      else group = 'global'
    }

    const tier = meta.tier || 'curated'
    const region = meta.region || (group === 'domestic' ? 'cn' : 'global')
    const pricingCurrency = meta.pricing_currency || (region === 'cn' ? 'CNY' : 'USD')
    const sampleModels =
      (meta.sample_models && meta.sample_models.length > 0
        ? meta.sample_models
        : modelsDev
          ? pickSampleModelsFromModelsDev(modelsDev[tpl.id])
          : []) || []

    const built = buildEntry(
      {
        slug: tpl.id,
        name: meta.name || tpl.displayName || tpl.label,
        name_zh: meta.name_zh || i18nLabel || i18nDisplay || tpl.displayName || tpl.label,
        region,
        group,
        tier,
        protocol: mapProtocol(tpl.api),
        base_url: tpl.baseURL,
        pricing_currency: pricingCurrency,
        gateway_rewrite_profile:
          meta.gateway_rewrite_profile ?? inferRewriteProfile(tpl.id, tpl.baseURL),
        is_local: isLocalUrl(tpl.baseURL),
        icon: tpl.icon || '',
        sample_models: sampleModels,
        key_prefix_hints: KEY_PREFIX_HINTS[tpl.id] || [],
        note: meta.note ?? tpl.note ?? '',
        note_zh: meta.note_zh ?? i18nNote ?? tpl.note ?? '',
        aliases: [
          tpl.id,
          tpl.label,
          tpl.displayName,
          i18nLabel,
          i18nDisplay,
          ...(meta.aliases || []),
        ],
      },
      iconIndex
    )

    if (tier === 'more') {
      moreEntries.push(built)
    } else {
      entries.push(built)
    }
  }

  // 4. Long-tail ("more") templates from dsh-provider-studio + extra counterparts

  for (const tpl of MORE_TEMPLATES) {
    if (consumedUpstreamIds.has(tpl.id)) continue
    consumedUpstreamIds.add(tpl.id)

    const local = isLocalUrl(tpl.baseURL)
    const isCN =
      !local &&
      (MORE_CN_SLUGS.has(tpl.id) ||
        extractHost(tpl.baseURL).endsWith('.cn') ||
        tpl.id.endsWith('-cn'))
    const isGateway = !local && !isCN && MORE_GATEWAY_SLUGS.has(tpl.id)

    const region = local ? 'local' : isCN ? 'cn' : 'global'
    const group = local ? 'local' : isCN ? 'domestic' : isGateway ? 'gateway' : 'global'
    const pricingCurrency = isCN ? 'CNY' : 'USD'
    const sampleModels = modelsDev ? pickSampleModelsFromModelsDev(modelsDev[tpl.id], 3) : []

    moreEntries.push(
      buildEntry(
        {
          slug: tpl.id,
          name: tpl.displayName || tpl.label,
          name_zh: MORE_ZH_NAMES[tpl.id] || tpl.displayName || tpl.label,
          region,
          group,
          tier: 'more',
          protocol: mapProtocol(tpl.api),
          base_url: tpl.baseURL,
          pricing_currency: pricingCurrency,
          gateway_rewrite_profile: inferRewriteProfile(tpl.id, tpl.baseURL),
          is_local: local,
          icon: tpl.icon || '',
          sample_models: sampleModels,
          key_prefix_hints: KEY_PREFIX_HINTS[tpl.id] || [],
          note: tpl.note || '',
          note_zh: tpl.note || '',
          aliases: [tpl.id, tpl.label, tpl.displayName, MORE_ZH_NAMES[tpl.id] || ''],
        },
        iconIndex
      )
    )
  }

  moreEntries.sort((a, b) => a.slug.localeCompare(b.slug))
  entries.push(...moreEntries)

  // Validate before writing
  const errors = validateEntries(entries)
  if (errors.length > 0) {
    console.error(`Validation failed (${errors.length} errors):\n- ${errors.join('\n- ')}`)
    process.exit(1)
  }

  // Sync static brand icons into web/public/provider-icons/ (only referenced icons)
  let copiedIcons = 0
  let totalIconBytes = 0
  if (opts.syncIcons) {
    const referencedIcons = new Set(entries.map((e) => e.icon).filter(Boolean))
    await rm(ICONS_OUT_DIR, { recursive: true, force: true })
    await mkdir(ICONS_OUT_DIR, { recursive: true })
    for (const key of [...referencedIcons].sort()) {
      const meta = iconIndex.get(key)
      if (!meta) continue
      const dest = join(ICONS_OUT_DIR, meta.destFile)
      await copyFile(meta.srcPath, dest)
      const info = await stat(dest)
      copiedIcons++
      totalIconBytes += info.size
    }
  }

  // Write catalog.json
  const jsonText = serializeCatalog(entries)
  await mkdir(dirname(CATALOG_PATH), { recursive: true })
  await writeFile(CATALOG_PATH, jsonText, 'utf8')

  const rawBytes = Buffer.byteLength(jsonText, 'utf8')
  const gz = gzipSync(Buffer.from(jsonText, 'utf8'))
  const curatedCount = entries.filter((e) => e.tier === 'curated').length
  const moreCount = entries.filter((e) => e.tier === 'more').length
  console.log(
    `Synced ${entries.length} providers (${curatedCount} curated + ${moreCount} more) -> ${CATALOG_PATH}`
  )
  console.log(
    `catalog.json size: ${rawBytes} B raw / ${gz.length} B gzip (${(gz.length / 1024).toFixed(2)} KB)`
  )
  if (opts.syncIcons) {
    console.log(
      `Synced ${copiedIcons} static icons (${(totalIconBytes / 1024).toFixed(1)} KB total) -> ${ICONS_OUT_DIR}`
    )
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
