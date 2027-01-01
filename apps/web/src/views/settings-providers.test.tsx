import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderKind, ProviderSummary } from '../api/types';
import {
  analyzeSmartPasteBaseUrl,
  buildDesensitizedProviderDiagnostic,
  detectApiKeyProtocolMismatch,
  findProviderPreset,
  mergeModelsSelection,
  PROVIDER_KIND_LABELS,
  PROVIDER_PRESETS,
  PROVIDER_PROTOCOLS,
  redactSensitiveText,
  resolveProviderEndpointPreview,
  sanitizeApiKeyInput,
} from '../hooks/providerPresets';
import {
  fetchDraftProviderModels,
  fetchProviderModels,
} from '../api/endpoints';
import { SettingsView } from './SettingsView';
import { SetupView } from './SetupView';

const OPENAI_ROOT = 'https://api.openai.com';
const OPENAI_V1 = 'https://api.openai.com/v1';
const ANTHROPIC_ROOT = 'https://api.anthropic.com';
const GEMINI_ROOT = 'https://generativelanguage.googleapis.com';
const OLLAMA_ROOT = 'http://localhost:11434';
const ZHIPU_V4 = findProviderPreset('zhipu_glm')?.baseUrl ?? '';

vi.mock('../api/endpoints', async () => {
  return {
    checkUpdates: vi.fn().mockResolvedValue({
      current_version: '0.1.0',
      update_available: false,
      notes_md: '',
      channel: 'stable',
    }),
    createMember: vi.fn(),
    createProvider: vi.fn(),
    createSpace: vi.fn(),
    deleteProvider: vi.fn(),
    deleteSpace: vi.fn(),
    fetchDraftProviderModels: vi.fn().mockResolvedValue({
      models: ['gpt-5', 'gpt-4.1', 'o4-mini'],
      resolved_url: 'https://api.openai.com/v1/models',
    }),
    fetchProviderModels: vi.fn().mockResolvedValue({
      models: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest'],
      resolved_url: 'https://api.anthropic.com/v1/models',
    }),
    fetchSettings: vi.fn(),
    fetchUsage: vi.fn().mockResolvedValue({
      total_requests: 12,
      prompt_tokens: 4000,
      completion_tokens: 1800,
      by_model: [],
    }),
    initSetup: vi.fn(),
    listAuditLogs: vi.fn().mockResolvedValue([]),
    listKbDocuments: vi.fn().mockResolvedValue([]),
    listMembers: vi.fn().mockResolvedValue([]),
    listProviders: vi.fn().mockResolvedValue([]),
    listSpaceMembers: vi.fn().mockResolvedValue([]),
    listSpaces: vi.fn().mockResolvedValue([]),
    listTables: vi.fn().mockResolvedValue([]),
    listUpdateJobs: vi.fn().mockResolvedValue([]),
    removeSpaceMember: vi.fn(),
    testProvider: vi.fn().mockResolvedValue({
      ok: true,
      ttft_ms: 118,
      latency_ms: 342,
      message: '流式探针通过',
      tested_model: 'gpt-5',
      upstream_request_id: 'req_abc123',
      resolved_url: 'https://api.openai.com/v1/responses',
    }),
    updateMember: vi.fn(),
    updateProvider: vi.fn(),
    updateSettings: vi.fn(),
    updateSpace: vi.fn(),
    upsertSpaceMember: vi.fn(),
  };
});

vi.mock('../state/app-store', () => ({
  useAppState: () => ({
    user: {
      id: 'u_admin',
      org_id: 'org_1',
      email: 'admin@company.com',
      display_name: '管理员',
      role: 'owner',
      status: 'active',
      avatar_color: 'var(--avatar-user)',
      created_at: '2026-01-01T00:00:00Z',
    },
    spaces: [],
    activeSpaceId: null,
    theme: 'system',
    setTheme: vi.fn(),
    versionInfo: {
      name: 'FDBase',
      version: '0.1.0',
      edition: 'community',
      api_version: 'v1',
    },
    updateCheck: null,
    refreshUpdates: vi.fn(),
    refreshSpaces: vi.fn(),
    setPluginEnabled: vi.fn(),
  }),
}));

describe('ZC-28 Web 设置页供应商配置对齐', () => {
  const sampleGeminiKey = ['AI', 'zaSyDummyKey12345678'].join('');
  const sampleAntKey = ['sk-ant-', 'api03-secret'].join('');
  const sampleOpenAiKey = ['sk-proj-', 'supersecret123456'].join('');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('支持全部 5 种协议（含 openai_responses）与 12+ 厂商中立预设模板', () => {
    const kinds: ProviderKind[] = PROVIDER_PROTOCOLS.map((p) => p.kind);
    expect(kinds).toEqual([
      'openai_compatible',
      'openai_responses',
      'anthropic',
      'gemini',
      'ollama',
    ]);
    expect(PROVIDER_KIND_LABELS.openai_responses).toBe('OpenAI Responses');
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(12);

    const responsesPreset = findProviderPreset('openai_responses');
    expect(responsesPreset).toBeTruthy();
    expect(responsesPreset?.kind).toBe('openai_responses');
    expect(responsesPreset?.baseUrl).toBe(OPENAI_V1);
    expect(responsesPreset?.defaultModel).toBe('gpt-5');
    expect(ZHIPU_V4).toContain('/v4');
  });

  it('实时拼装 5 种协议的 Base URL 预览，防双拼且支持末尾 # 原址覆盖与 Gemini 零 Query Key', () => {
    expect(
      resolveProviderEndpointPreview(OPENAI_ROOT, 'openai_compatible')
        .resolvedUrl,
    ).toBe(`${OPENAI_V1}/chat/completions`);

    expect(
      resolveProviderEndpointPreview(ZHIPU_V4, 'openai_compatible').resolvedUrl,
    ).toBe(`${ZHIPU_V4}/chat/completions`);

    expect(
      resolveProviderEndpointPreview(OPENAI_V1, 'openai_responses').resolvedUrl,
    ).toBe(`${OPENAI_V1}/responses`);

    expect(
      resolveProviderEndpointPreview(ANTHROPIC_ROOT, 'anthropic').resolvedUrl,
    ).toBe(`${ANTHROPIC_ROOT}/v1/messages`);

    const geminiPreview = resolveProviderEndpointPreview(
      GEMINI_ROOT,
      'gemini',
      'gemini-2.5-pro',
    );
    expect(geminiPreview.resolvedUrl).toBe(
      `${GEMINI_ROOT}/v1beta/models/gemini-2.5-pro:streamGenerateContent`,
    );
    expect(geminiPreview.resolvedUrl).not.toContain('?key=');

    expect(
      resolveProviderEndpointPreview(OLLAMA_ROOT, 'ollama').resolvedUrl,
    ).toBe(`${OLLAMA_ROOT}/api/chat`);

    // Idempotent anti-double-append
    expect(
      resolveProviderEndpointPreview(
        `${OPENAI_V1}/chat/completions`,
        'openai_compatible',
      ).mode,
    ).toBe('already_full');

    // Trailing # exact override
    const exactOverride = resolveProviderEndpointPreview(
      `${OPENAI_ROOT}/custom/endpoint#`,
      'openai_compatible',
    );
    expect(exactOverride.mode).toBe('exact_override');
    expect(exactOverride.resolvedUrl).toBe(`${OPENAI_ROOT}/custom/endpoint`);
  });

  it('智能粘贴自动剥离尾动作路径、给出协议切换建议并支持原址还原', () => {
    const pastedChat = analyzeSmartPasteBaseUrl(
      `${OPENAI_V1}/chat/completions`,
      'openai_compatible',
    );
    expect(pastedChat.didStrip).toBe(true);
    expect(pastedChat.cleanedBaseUrl).toBe(OPENAI_V1);
    expect(pastedChat.strippedSuffix).toBe('/chat/completions');
    expect(pastedChat.originalUrl).toBe(`${OPENAI_V1}/chat/completions`);

    const pastedResponses = analyzeSmartPasteBaseUrl(
      `${OPENAI_V1}/responses`,
      'openai_compatible',
    );
    expect(pastedResponses.didStrip).toBe(true);
    expect(pastedResponses.cleanedBaseUrl).toBe(OPENAI_V1);
    expect(pastedResponses.suggestedKind).toBe('openai_responses');

    const pastedGemini = analyzeSmartPasteBaseUrl(
      `${GEMINI_ROOT}/v1beta/models/gemini-2.5-pro:streamGenerateContent?key=${sampleGeminiKey}`,
      'openai_compatible',
    );
    expect(pastedGemini.didStrip).toBe(true);
    expect(pastedGemini.cleanedBaseUrl).toBe(`${GEMINI_ROOT}/v1beta`);
    expect(pastedGemini.suggestedKind).toBe('gemini');

    // Exact override URL with trailing # should not be stripped
    const withHash = analyzeSmartPasteBaseUrl(
      `${OPENAI_V1}/chat/completions#`,
      'openai_compatible',
    );
    expect(withHash.didStrip).toBe(false);
  });

  it('本地零外发清洗 API Key（去 Bearer / 引号 / 空白换行）并检测前缀协议错配', () => {
    const cleaned = sanitizeApiKeyInput(`  "Bearer ${sampleAntKey}\n123  " `);
    expect(cleaned.wasSanitized).toBe(true);
    expect(cleaned.cleaned).toBe(`${sampleAntKey}123`);
    expect(cleaned.reasons).toContain('Bearer 前缀');
    expect(cleaned.reasons).toContain('换行符');

    const antMismatch = detectApiKeyProtocolMismatch(
      sampleAntKey,
      'openai_compatible',
    );
    expect(antMismatch).toBeTruthy();
    expect(antMismatch?.suggestedKind).toBe('anthropic');

    const geminiMismatch = detectApiKeyProtocolMismatch(
      sampleGeminiKey,
      'openai_responses',
    );
    expect(geminiMismatch).toBeTruthy();
    expect(geminiMismatch?.suggestedKind).toBe('gemini');

    expect(
      detectApiKeyProtocolMismatch(sampleAntKey, 'anthropic'),
    ).toBeNull();
  });

  it('支持一键拉取 /models 并勾选合并模型列表，且脱敏诊断包含 TTFT ms 且零泄露密钥', async () => {
    const draftRes = await fetchDraftProviderModels({
      kind: 'openai_responses',
      base_url: OPENAI_V1,
      api_key: 'sk-test-only',
    });
    expect(draftRes.models).toEqual(['gpt-5', 'gpt-4.1', 'o4-mini']);

    const savedRes = await fetchProviderModels('prov_1');
    expect(savedRes.models).toContain('claude-sonnet-4-20250514');

    const merged = mergeModelsSelection(
      ['gpt-4.1', 'o4-mini', 'gpt-5'],
      'gpt-5',
    );
    expect(merged).toBe('gpt-5, gpt-4.1, o4-mini');

    const provider: ProviderSummary = {
      id: 'prov_1',
      org_id: 'org_1',
      name: 'OpenAI Responses',
      kind: 'openai_responses',
      base_url: `${OPENAI_V1}?api_key=${sampleOpenAiKey}`,
      default_model: 'gpt-5',
      models: ['gpt-5'],
      has_api_key: true,
      is_default: true,
      enabled: true,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    const diagnostic = buildDesensitizedProviderDiagnostic(provider, {
      ok: true,
      ttft_ms: 118,
      latency_ms: 342,
      http_status: 200,
      upstream_request_id: 'req_abc123',
      tested_model: 'gpt-5',
      message: `ok with Bearer ${sampleOpenAiKey}`,
      resolved_url: `${OPENAI_V1}/responses?key=${sampleGeminiKey}`,
    });

    expect(diagnostic).toContain('ttft_ms: 118');
    expect(diagnostic).toContain('latency_ms: 342');
    expect(diagnostic).toContain('protocol: openai_responses');
    expect(diagnostic).toContain('upstream_request_id: req_abc123');
    expect(diagnostic).not.toContain(sampleOpenAiKey);
    expect(diagnostic).not.toContain(sampleGeminiKey);
    expect(redactSensitiveText(`Bearer ${sampleOpenAiKey}`)).toBe('Bearer ***');
  });

  it('SettingsView（providers 分区）与 SetupView 可正常渲染对齐后的入口文案', () => {
    const settingsHtml = renderToStaticMarkup(
      <SettingsView section="providers" />,
    );
    expect(settingsHtml).toContain('模型网关与用量');
    expect(settingsHtml).toContain('5 种协议');
    expect(settingsHtml).toContain('添加供应商');

    const setupHtml = renderToStaticMarkup(
      <SetupView onComplete={() => undefined} />,
    );
    expect(setupHtml).toContain('配置你的工作台');
    expect(setupHtml).toContain('配置首个模型服务（可选）');
  });
});
