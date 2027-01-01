import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  Loader2,
  Moon,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Sun,
} from 'lucide-react';
import { humanizeApiError, setStoredToken } from '../api/client';
import {
  bootstrapSetupTemplates,
  createProvider,
  importLocalProviders,
  initSetup,
  listSetupTemplates,
  testProvider,
} from '../api/endpoints';
import type {
  DetectedLocalProviderInput,
  ImportLocalProvidersResponse,
  PresetBotTemplate,
  ProviderKind,
  ProviderTestResponse,
  SetupInitResponse,
} from '../api/types';
import { ActionTooltip, Select } from '../primitives';
import {
  PROVIDER_KIND_LABELS,
  PROVIDER_KIND_OPTIONS,
  PROVIDER_MODEL_PLACEHOLDERS,
  PROVIDER_PRESETS,
  PROVIDER_URL_PLACEHOLDERS,
  analyzeApiKeyInput,
  analyzePastedBaseUrl,
  formatProviderTestErrorCode,
  resolveProviderEndpointPreview,
  resolveProviderTestRemediation,
  type PastedBaseUrlAssist,
} from './settings/providerUrlAssist';
import './settings/provider-align.css';
import './auth-views.css';

export interface SetupViewProps {
  versionLabel?: string;
  resolvedTheme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  onComplete: (res: SetupInitResponse) => void;
}

type SetupProviderProtocol = ProviderKind;
type WizardStep = 1 | 2 | 3;
type ProviderConfigMode = 'import' | 'manual';
type DeviceExitPolicy = 'daily_logout' | 'full_revoke';
type SasPreviewState =
  | { kind: 'idle' }
  | { kind: 'committed'; pubkey: string; commitment: string }
  | { kind: 'revealed'; pubkey: string; code: string }
  | { kind: 'approved'; pubkey: string; code: string };

type SetupBusyPhase =
  | 'idle'
  | 'initializing'
  | 'importing_providers'
  | 'testing_manual_provider'
  | 'loading_templates'
  | 'bootstrapping_bots';

interface SetupFieldErrors {
  site_name?: string;
  admin_email?: string;
  admin_display_name?: string;
  admin_password?: string;
  default_space_name?: string;
  provider_name?: string;
  provider_base_url?: string;
  provider_default_model?: string;
}

interface LocalImportCandidate extends DetectedLocalProviderInput {
  id: string;
  selected: boolean;
  hint: string;
  urlPlaceholder: string;
}

interface ManualProviderResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  ttftMs?: number | null;
  providerId?: string;
  errorBadge?: string | null;
  remediation?: string | null;
  testResult?: ProviderTestResponse;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PROVIDER_DEFAULTS: Record<
  SetupProviderProtocol,
  { name: string; model: string; apiKind: ProviderKind }
> = {
  openai_compatible: {
    name: 'OpenAI 兼容服务',
    model: 'gpt-4.1',
    apiKind: 'openai_compatible',
  },
  openai_responses: {
    name: 'OpenAI Responses',
    model: 'gpt-5',
    apiKind: 'openai_responses',
  },
  anthropic: {
    name: 'Anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKind: 'anthropic',
  },
  gemini: {
    name: 'Gemini',
    model: 'gemini-2.5-pro',
    apiKind: 'gemini',
  },
  ollama: {
    name: 'Ollama 本地模型',
    model: 'qwen2.5:14b',
    apiKind: 'ollama',
  },
};

const QUICK_SETUP_PRESETS = PROVIDER_PRESETS.slice(0, 8);

const INITIAL_LOCAL_IMPORT_CANDIDATES: LocalImportCandidate[] = [
  {
    id: 'ollama',
    selected: true,
    source_tool: 'ollama',
    name: 'Ollama 本机模型',
    kind: 'ollama',
    base_url: '',
    default_model: 'qwen2.5:7b',
    api_key: '',
    is_default: true,
    hint: '本机免密钥推理，适合离线值班与隐私文档处理',
    urlPlaceholder: '输入本机 Ollama 接口地址（端口 11434）',
  },
  {
    id: 'claude-code',
    selected: false,
    source_tool: 'claude_code',
    name: 'Anthropic (Claude Code)',
    kind: 'anthropic',
    base_url: '',
    default_model: 'claude-sonnet-4-20250514',
    api_key: '',
    is_default: false,
    hint: '导入后密钥经 Vault 加密，界面仅保留脱敏指纹',
    urlPlaceholder: '输入 Anthropic API Base URL',
  },
  {
    id: 'codex',
    selected: false,
    source_tool: 'codex',
    name: 'OpenAI (Codex)',
    kind: 'openai_compatible',
    base_url: '',
    default_model: 'gpt-4.1-mini',
    api_key: '',
    is_default: false,
    hint: '兼容 OpenAI / Codex CLI 接口配置',
    urlPlaceholder: '输入 OpenAI 兼容接口 Base URL',
  },
  {
    id: 'lm-studio',
    selected: false,
    source_tool: 'lm_studio',
    name: 'LM Studio 本机服务',
    kind: 'openai_compatible',
    base_url: '',
    default_model: 'local-model',
    api_key: '',
    is_default: false,
    hint: '本机 OpenAI 兼容端点，无需外网密钥',
    urlPlaceholder: '输入本机 LM Studio 接口地址（端口 1234）',
  },
];

const FALLBACK_PRESET_TEMPLATES: PresetBotTemplate[] = [
  {
    template_id: 'daily_inbox_briefing',
    slug: 'daily-briefing',
    name: '晨间信息与任务巡检官',
    description:
      '每日自动汇总空间未完成任务、知识库更新与待审批事项，生成简洁晨报。',
    avatar_emoji: '📋',
    system_prompt: '你是空间值班巡检官，每日汇总重点进展与阻塞项。',
    harness_engine: 'builtin',
    permission_matrix: [
      {
        plugin_id: 'core.kb',
        plugin_driver: 'builtin',
        allowed_capabilities: ['read'],
        required_role: 'member',
        hitl_required: false,
      },
      {
        plugin_id: 'core.tasks',
        plugin_driver: 'builtin',
        allowed_capabilities: ['read', 'write'],
        required_role: 'member',
        hitl_required: true,
      },
    ],
    default_trigger: {
      name: '工作日早 9 点晨报',
      kind: 'cron',
      cron_expr: '0 9 * * 1-5',
      prompt_template: '请汇总过去 24 小时的空间变更与今日高优事项。',
      enabled: true,
      require_hitl: false,
    },
  },
  {
    template_id: 'knowledge_curator',
    slug: 'knowledge-curator',
    name: '知识库整理与审批守门员',
    description:
      '定期扫描新增对话沉淀与待审变更，按空间规范归档并触发人工确认。',
    avatar_emoji: '🛡️',
    system_prompt:
      '你是知识库与审批值班助手，负责沉淀结构化结论并守好写入审批。',
    harness_engine: 'builtin',
    permission_matrix: [
      {
        plugin_id: 'core.kb',
        plugin_driver: 'builtin',
        allowed_capabilities: ['read', 'write'],
        required_role: 'member',
        hitl_required: true,
      },
    ],
    default_trigger: {
      name: '每周五知识库盘点',
      kind: 'cron',
      cron_expr: '0 17 * * 5',
      prompt_template: '梳理本周关键结论，列出建议归档的文档草稿。',
      enabled: true,
      require_hitl: true,
    },
  },
];

function deriveSasPreviewCode(pubkey: string, nonce: string): string {
  const input = `fdbase:sas:code:v1:${pubkey.trim()}:${nonce.trim()}`;
  let acc = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    acc ^= input.charCodeAt(i);
    acc = Math.imul(acc, 16777619) >>> 0;
  }
  return String(acc % 1_000_000).padStart(6, '0');
}

function maskKeyPreview(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '未填写';
  return trimmed.length <= 10
    ? '••••'
    : `${trimmed.slice(0, 4)}••••${trimmed.slice(-2)}`;
}

function buildDesensitizedDiagnostic(
  meta: {
    name: string;
    kind: ProviderKind;
    base_url: string;
    default_model: string;
  },
  result: ProviderTestResponse,
): string {
  const badge = formatProviderTestErrorCode(result);
  const remediation = resolveProviderTestRemediation(result, meta.kind);
  const lines = [
    `Provider: ${meta.name} (${PROVIDER_KIND_LABELS[meta.kind]})`,
    `Base URL: ${meta.base_url || '(empty)'}`,
    `Model: ${meta.default_model || '(empty)'}`,
    `Status: ${result.ok ? 'OK' : 'FAILED'}${badge ? ` [${badge}]` : ''}`,
    `Latency: ${result.latency_ms}ms${typeof result.ttft_ms === 'number' ? ` (TTFT ${result.ttft_ms}ms)` : ''}`,
    `Message: ${result.message || '(none)'}`,
  ];
  if (remediation) {
    lines.push(`Remediation: ${remediation}`);
  }
  return lines.join('\n');
}

async function copyDiagnosticText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function SetupView({
  versionLabel,
  resolvedTheme = 'light',
  onToggleTheme,
  onComplete,
}: SetupViewProps) {
  const [step, setStep] = useState<WizardStep>(1);
  const [setupRes, setSetupRes] = useState<SetupInitResponse | null>(null);

  // Step 1: Admin + First Space
  const [siteName, setSiteName] = useState('FDBase');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminDisplayName, setAdminDisplayName] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [defaultSpaceName, setDefaultSpaceName] = useState('默认空间');
  const [passwordVisibility, setPasswordVisibility] = useState<
    'hidden' | 'visible'
  >('hidden');
  const [fieldErrors, setFieldErrors] = useState<SetupFieldErrors>({});
  const [busyPhase, setBusyPhase] = useState<SetupBusyPhase>('idle');

  // Step 2: Model Provider (Batch Local Import OR Manual Single Provider)
  const [providerMode, setProviderMode] =
    useState<ProviderConfigMode>('import');
  const [importCandidates, setImportCandidates] = useState<
    LocalImportCandidate[]
  >(INITIAL_LOCAL_IMPORT_CANDIDATES);
  const [importResult, setImportResult] =
    useState<ImportLocalProvidersResponse | null>(null);

  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [providerName, setProviderName] = useState(
    PROVIDER_DEFAULTS.openai_compatible.name,
  );
  const [providerProtocol, setProviderProtocol] =
    useState<SetupProviderProtocol>('openai_compatible');
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerDefaultModel, setProviderDefaultModel] = useState(
    PROVIDER_DEFAULTS.openai_compatible.model,
  );
  const [providerApiKey, setProviderApiKey] = useState('');
  const [urlPasteAssist, setUrlPasteAssist] =
    useState<PastedBaseUrlAssist | null>(null);
  const [keyKindHint, setKeyKindHint] = useState<ProviderKind | null>(null);
  const [keySanitizeNotice, setKeySanitizeNotice] = useState<string | null>(
    null,
  );
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);
  const [manualResult, setManualResult] = useState<ManualProviderResult | null>(
    null,
  );

  // Step 3: Preset Duty Bot Templates + Optional Remote 6-Digit SAS Device Auth (C17)
  const [templates, setTemplates] = useState<PresetBotTemplate[]>([]);
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<string[]>([]);
  const [sasPanelExpanded, setSasPanelExpanded] = useState(false);
  const [sasDevicePubkey, setSasDevicePubkey] = useState('');
  const [sasDeviceNonce, setSasDeviceNonce] = useState('');
  const [sasState, setSasState] = useState<SasPreviewState>({ kind: 'idle' });
  const [exitPolicy, setExitPolicy] =
    useState<DeviceExitPolicy>('daily_logout');

  const step1Busy = busyPhase === 'initializing';
  const importBusy = busyPhase === 'importing_providers';
  const manualBusy = busyPhase === 'testing_manual_provider';
  const templatesLoading = busyPhase === 'loading_templates';
  const bootstrapBusy = busyPhase === 'bootstrapping_bots';

  const [serverError, setServerError] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  const isComposingRef = useRef(false);

  const loadTemplates = useCallback(async () => {
    setBusyPhase('loading_templates');
    try {
      const res = await listSetupTemplates();
      const items =
        res.templates.length > 0 ? res.templates : FALLBACK_PRESET_TEMPLATES;
      setTemplates(items);
      setSelectedTemplateIds(items.slice(0, 2).map((t) => t.template_id));
    } catch {
      setTemplates(FALLBACK_PRESET_TEMPLATES);
      setSelectedTemplateIds(
        FALLBACK_PRESET_TEMPLATES.map((t) => t.template_id),
      );
    } finally {
      setBusyPhase('idle');
    }
  }, []);

  useEffect(() => {
    if (step === 3 && templates.length === 0 && !templatesLoading) {
      void loadTemplates();
    }
  }, [step, templates.length, templatesLoading, loadTemplates]);

  const endpointPreview = useMemo(
    () =>
      resolveProviderEndpointPreview(
        providerProtocol,
        providerBaseUrl,
        providerDefaultModel,
      ),
    [providerProtocol, providerBaseUrl, providerDefaultModel],
  );

  const clearFieldError = (field: keyof SetupFieldErrors) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
    }
    if (serverError) {
      setServerError(null);
    }
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      (event.key === 'Enter' || event.key === 'Escape') &&
      (isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229)
    ) {
      event.preventDefault();
    }
  };

  const validateStep1 = (): SetupFieldErrors => {
    const errors: SetupFieldErrors = {};
    if (!siteName.trim()) {
      errors.site_name = '请输入站点名称。';
    }
    const email = adminEmail.trim();
    if (!email) {
      errors.admin_email = '请输入管理员邮箱。';
    } else if (!EMAIL_PATTERN.test(email)) {
      errors.admin_email = '请输入有效的邮箱地址。';
    }
    if (!adminDisplayName.trim()) {
      errors.admin_display_name = '请输入管理员显示名。';
    }
    if (adminPassword.length < 8) {
      errors.admin_password = '密码至少需要 8 位字符。';
    }
    if (!defaultSpaceName.trim()) {
      errors.default_space_name = '请输入默认空间名称。';
    }
    return errors;
  };

  const handleStep1Submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isComposingRef.current || step1Busy) return;

    const errors = validateStep1();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setFieldErrors({});
    setServerError(null);
    setNoticeMessage(null);
    setBusyPhase('initializing');
    try {
      const response = await initSetup({
        site_name: siteName.trim(),
        admin_email: adminEmail.trim(),
        admin_display_name: adminDisplayName.trim(),
        admin_password: adminPassword,
        default_space_name: defaultSpaceName.trim(),
      });
      setStoredToken(response.token);
      setSetupRes(response);
      setNoticeMessage(
        `已创建管理员与默认空间「${response.default_space.name}」，接下来配置模型服务。`,
      );
      setStep(2);
      void loadTemplates();
    } catch (err) {
      setServerError(humanizeApiError(err));
      setBusyPhase('idle');
    }
  };

  const updateCandidate = (
    id: string,
    patch: Partial<LocalImportCandidate>,
  ) => {
    setImportCandidates((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  };

  const handleBatchImport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isComposingRef.current || importBusy) return;
    const chosen = importCandidates.filter((item) => item.selected);
    if (chosen.length === 0) {
      setServerError('请至少勾选一个本机模型服务，或点击「跳过此步」。');
      return;
    }
    const missingUrl = chosen.find((item) => !item.base_url.trim());
    if (missingUrl) {
      setServerError(`请填写「${missingUrl.name}」的接口 Base URL。`);
      return;
    }

    setServerError(null);
    setNoticeMessage(null);
    setBusyPhase('importing_providers');
    try {
      const res = await importLocalProviders({
        providers: chosen.map((item) => ({
          source_tool: item.source_tool,
          name: item.name.trim(),
          kind: item.kind,
          base_url: item.base_url.trim(),
          default_model: item.default_model.trim(),
          models: [item.default_model.trim()],
          api_key: item.api_key?.trim() ? item.api_key.trim() : null,
          is_default: item.is_default ?? false,
        })),
        skip_duplicates: true,
      });
      setImportResult(res);
      setNoticeMessage(
        `批量安全导入完成：成功 ${res.imported_count} 项，跳过 ${res.skipped_count} 项，失败 ${res.failed_count} 项。`,
      );
    } catch (err) {
      setServerError(humanizeApiError(err));
    } finally {
      setBusyPhase('idle');
    }
  };

  const handleApplyPreset = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setSelectedPresetId(preset.id);
    setProviderName(preset.name);
    setProviderProtocol(preset.kind);
    setProviderBaseUrl(preset.baseUrl);
    setProviderDefaultModel(preset.defaultModel);
    setUrlPasteAssist(null);
    setKeyKindHint(null);
    setManualResult(null);
    clearFieldError('provider_name');
    clearFieldError('provider_base_url');
    clearFieldError('provider_default_model');
  };

  const handleProtocolChange = (nextProtocol: SetupProviderProtocol) => {
    const prevDefaults = PROVIDER_DEFAULTS[providerProtocol];
    const nextDefaults = PROVIDER_DEFAULTS[nextProtocol];
    setProviderProtocol(nextProtocol);
    setKeyKindHint(null);
    if (!providerName.trim() || providerName === prevDefaults.name) {
      setProviderName(nextDefaults.name);
    }
    if (
      !providerDefaultModel.trim() ||
      providerDefaultModel === prevDefaults.model
    ) {
      setProviderDefaultModel(nextDefaults.model);
    }
  };

  const handleBaseUrlPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzePastedBaseUrl(pasted, providerProtocol);
    if (!assist.strippedSuffix && !assist.suggestedKind) return;
    event.preventDefault();
    setProviderBaseUrl(assist.normalizedUrl);
    if (assist.extractedModel && !providerDefaultModel.trim()) {
      setProviderDefaultModel(assist.extractedModel);
    }
    clearFieldError('provider_base_url');
    setUrlPasteAssist(assist);
  };

  const handleApiKeyPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzeApiKeyInput(pasted, providerProtocol);
    if (assist.wasCleaned) {
      event.preventDefault();
      setProviderApiKey(assist.cleanedKey);
      setKeySanitizeNotice('已本地去除多余前缀或空白（零外发）。');
    } else {
      setKeySanitizeNotice(null);
    }
    setKeyKindHint(assist.suggestedKind);
  };

  const handleCopyFailedDiagnostic = async () => {
    if (!manualResult || manualResult.ok) return;
    const result: ProviderTestResponse = manualResult.testResult ?? {
      ok: false,
      latency_ms: manualResult.latencyMs,
      message: manualResult.message,
    };
    const text = buildDesensitizedDiagnostic(
      {
        name: providerName.trim() || PROVIDER_DEFAULTS[providerProtocol].name,
        kind: providerProtocol,
        base_url: providerBaseUrl.trim(),
        default_model: providerDefaultModel.trim(),
      },
      result,
    );
    const ok = await copyDiagnosticText(text);
    if (ok) {
      setDiagnosticCopied(true);
      window.setTimeout(() => setDiagnosticCopied(false), 1800);
    }
  };

  const handleCommitSas = () => {
    const pubkey = sasDevicePubkey.trim();
    if (!pubkey) {
      setServerError('请先粘贴待授权设备的公钥指纹再锁定承诺。');
      return;
    }
    setServerError(null);
    const nonce = sasDeviceNonce.trim() || 'local-preview-nonce';
    setSasState({
      kind: 'committed',
      pubkey,
      commitment: deriveSasPreviewCode(pubkey, `commit:${nonce}`),
    });
  };

  const handleRevealSas = () => {
    if (sasState.kind !== 'committed') return;
    if (sasDevicePubkey.trim() !== sasState.pubkey) {
      setServerError('检测到设备公钥被篡改（409 Conflict），SAS 授权已中止。');
      setSasState({ kind: 'idle' });
      return;
    }
    setServerError(null);
    setSasState({
      kind: 'revealed',
      pubkey: sasState.pubkey,
      code: deriveSasPreviewCode(
        sasState.pubkey,
        sasDeviceNonce.trim() || 'local-preview-nonce',
      ),
    });
  };

  const handleApproveSas = () => {
    if (sasState.kind !== 'revealed') {
      setServerError('未完成 Reveal 揭露步骤前禁止批准授权（409 Conflict）。');
      return;
    }
    if (sasDevicePubkey.trim() !== sasState.pubkey) {
      setServerError('设备公钥已变化，拒绝批准（409 Conflict）。');
      setSasState({ kind: 'idle' });
      return;
    }
    setServerError(null);
    setSasState({
      kind: 'approved',
      pubkey: sasState.pubkey,
      code: sasState.code,
    });
  };

  const runManualProviderTest = async () => {
    if (manualBusy) return;

    const errors: SetupFieldErrors = {};
    if (!providerName.trim()) {
      errors.provider_name = '请输入模型服务名称。';
    }
    if (!providerBaseUrl.trim()) {
      errors.provider_base_url = '请输入模型服务 Base URL。';
    }
    if (!providerDefaultModel.trim()) {
      errors.provider_default_model = '请输入默认模型标识。';
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    const cleanedKey = analyzeApiKeyInput(
      providerApiKey,
      providerProtocol,
    ).cleanedKey;

    setFieldErrors({});
    setServerError(null);
    setNoticeMessage(null);
    setBusyPhase('testing_manual_provider');
    let providerId = manualResult?.providerId;
    try {
      if (!providerId) {
        const created = await createProvider({
          name: providerName.trim(),
          kind: PROVIDER_DEFAULTS[providerProtocol].apiKind,
          base_url: providerBaseUrl.trim(),
          default_model: providerDefaultModel.trim(),
          models: [providerDefaultModel.trim()],
          api_key: cleanedKey || null,
          is_default: true,
          enabled: true,
        });
        providerId = created.id;
      }

      const testRes = await testProvider(providerId);
      setManualResult({
        ok: testRes.ok,
        message: testRes.message,
        latencyMs: testRes.latency_ms,
        ttftMs: testRes.ttft_ms ?? null,
        providerId,
        errorBadge: formatProviderTestErrorCode(testRes),
        remediation: resolveProviderTestRemediation(testRes, providerProtocol),
        testResult: testRes,
      });
      if (testRes.ok) {
        const ttftPart =
          typeof testRes.ttft_ms === 'number'
            ? `TTFT ${testRes.ttft_ms}ms · `
            : '';
        setNoticeMessage(
          `模型服务连通测试通过（${ttftPart}${testRes.latency_ms} ms），可进入下一步启用值班机器人。`,
        );
      } else {
        setServerError(testRes.message || '模型服务连通性验证未通过。');
      }
    } catch (err) {
      const reason = humanizeApiError(err);
      setManualResult({
        ok: false,
        message: reason,
        latencyMs: 0,
        providerId,
      });
      setServerError(reason);
    } finally {
      setBusyPhase('idle');
    }
  };

  const handleManualProviderSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (isComposingRef.current || manualBusy) return;
    await runManualProviderTest();
  };

  const toggleTemplateSelection = (templateId: string) => {
    setSelectedTemplateIds((prev) =>
      prev.includes(templateId)
        ? prev.filter((id) => id !== templateId)
        : [...prev, templateId],
    );
  };

  const handleBootstrapAndFinish = async () => {
    if (!setupRes || bootstrapBusy) return;
    if (selectedTemplateIds.length === 0) {
      onComplete(setupRes);
      return;
    }

    setServerError(null);
    setNoticeMessage(null);
    setBusyPhase('bootstrapping_bots');
    try {
      const res = await bootstrapSetupTemplates({
        space_id: setupRes.default_space.id,
        template_ids: selectedTemplateIds,
      });
      setNoticeMessage(
        `已为空间启用 ${res.created.length} 个预置值班机器人，正在进入工作台…`,
      );
      onComplete(setupRes);
    } catch (err) {
      setServerError(humanizeApiError(err));
    } finally {
      setBusyPhase('idle');
    }
  };

  const selectedImportCount = importCandidates.filter((c) => c.selected).length;

  return (
    <div className="auth-viewport">
      <div className="auth-topbar">
        <div className="auth-brand-pill">
          <span className="auth-brand-dot" aria-hidden="true" />
          <span>FDBase</span>
        </div>

        {onToggleTheme ? (
          <ActionTooltip
            label={resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'}
            side="bottom"
          >
            <button
              type="button"
              className="auth-theme-btn"
              onClick={onToggleTheme}
              aria-label={
                resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'
              }
            >
              {resolvedTheme === 'dark' ? (
                <Sun size={15} strokeWidth={1.75} />
              ) : (
                <Moon size={15} strokeWidth={1.75} />
              )}
            </button>
          </ActionTooltip>
        ) : null}
      </div>

      <main className="auth-card auth-card-setup" aria-labelledby="setup-title">
        <header className="auth-header">
          <span className="auth-badge tabular-nums">
            <ShieldCheck size={13} strokeWidth={1.75} />
            <span>60 秒极速上手 · 步骤 {step} / 3</span>
          </span>
          <h1 id="setup-title" className="auth-title">
            {step === 1
              ? '创建管理员与首个空间'
              : step === 2
                ? '接入或导入模型服务'
                : '一键启用预置值班机器人'}
          </h1>
          <p className="auth-subtitle">
            {step === 1
              ? '先建立隔离空间与管理员凭证，随后可批量导入本机模型并启用值班机器人。'
              : step === 2
                ? '支持一键安全导入本机已配置的模型服务（自动脱敏加密），或手动添加单一接口。'
                : '勾选即用的实用值班机器人，自动绑定定时巡检触发器与最小权限矩阵。'}
          </p>
        </header>

        {/* 3-Step Progress Indicator */}
        <ol className="setup-stepper" aria-label="初始化步骤">
          {[
            { num: 1 as const, label: '空间与账号' },
            { num: 2 as const, label: '模型服务' },
            { num: 3 as const, label: '值班机器人' },
          ].map((item) => {
            const isDone = step > item.num;
            const isActive = step === item.num;
            return (
              <li
                key={item.num}
                className={`setup-step-item${
                  isActive ? ' is-active' : isDone ? ' is-done' : ''
                }`}
              >
                <span className="setup-step-num tabular-nums">
                  {isDone ? <Check size={12} strokeWidth={2.2} /> : item.num}
                </span>
                <span className="setup-step-label">{item.label}</span>
              </li>
            );
          })}
        </ol>

        {serverError &&
        !(
          step === 2 &&
          providerMode === 'manual' &&
          manualResult &&
          !manualResult.ok
        ) ? (
          <div
            className="auth-banner auth-banner-error"
            role="alert"
            aria-live="polite"
          >
            <AlertCircle
              size={15}
              strokeWidth={1.75}
              className="auth-banner-icon"
            />
            <span>{serverError}</span>
          </div>
        ) : null}

        {noticeMessage ? (
          <div
            className="auth-banner auth-banner-success"
            role="status"
            aria-live="polite"
          >
            <CheckCircle2
              size={15}
              strokeWidth={1.75}
              className="auth-banner-icon"
            />
            <span>{noticeMessage}</span>
          </div>
        ) : null}

        {/* STEP 1: Admin + First Space */}
        {step === 1 ? (
          <form
            className="auth-form"
            onSubmit={handleStep1Submit}
            onKeyDown={handleFormKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            noValidate
          >
            <div className="auth-field-row">
              <div className="auth-field">
                <label htmlFor="setup-site-name" className="auth-label">
                  站点名称
                </label>
                <input
                  id="setup-site-name"
                  type="text"
                  className="auth-input"
                  value={siteName}
                  onChange={(e) => {
                    setSiteName(e.target.value);
                    clearFieldError('site_name');
                  }}
                  placeholder="FDBase"
                  autoComplete="organization"
                  disabled={step1Busy}
                  aria-invalid={Boolean(fieldErrors.site_name)}
                />
                {fieldErrors.site_name ? (
                  <p className="auth-field-error">{fieldErrors.site_name}</p>
                ) : null}
              </div>

              <div className="auth-field">
                <label htmlFor="setup-space-name" className="auth-label">
                  首个空间名称
                </label>
                <input
                  id="setup-space-name"
                  type="text"
                  className="auth-input"
                  value={defaultSpaceName}
                  onChange={(e) => {
                    setDefaultSpaceName(e.target.value);
                    clearFieldError('default_space_name');
                  }}
                  placeholder="默认空间"
                  disabled={step1Busy}
                  aria-invalid={Boolean(fieldErrors.default_space_name)}
                />
                {fieldErrors.default_space_name ? (
                  <p className="auth-field-error">
                    {fieldErrors.default_space_name}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="auth-field">
              <label htmlFor="setup-email" className="auth-label">
                管理员邮箱
              </label>
              <input
                id="setup-email"
                type="email"
                className="auth-input"
                value={adminEmail}
                onChange={(e) => {
                  setAdminEmail(e.target.value);
                  clearFieldError('admin_email');
                }}
                placeholder="admin@company.com"
                autoComplete="email"
                autoFocus
                disabled={step1Busy}
                aria-invalid={Boolean(fieldErrors.admin_email)}
              />
              {fieldErrors.admin_email ? (
                <p className="auth-field-error">{fieldErrors.admin_email}</p>
              ) : null}
            </div>

            <div className="auth-field">
              <label htmlFor="setup-display-name" className="auth-label">
                管理员显示名
              </label>
              <input
                id="setup-display-name"
                type="text"
                className="auth-input"
                value={adminDisplayName}
                onChange={(e) => {
                  setAdminDisplayName(e.target.value);
                  clearFieldError('admin_display_name');
                }}
                placeholder="例如：陈明"
                autoComplete="name"
                disabled={step1Busy}
                aria-invalid={Boolean(fieldErrors.admin_display_name)}
              />
              {fieldErrors.admin_display_name ? (
                <p className="auth-field-error">
                  {fieldErrors.admin_display_name}
                </p>
              ) : null}
            </div>

            <div className="auth-field">
              <div className="auth-label-row">
                <label htmlFor="setup-password" className="auth-label">
                  管理员密码
                </label>
                <span className="auth-hint tabular-nums">至少 8 位字符</span>
              </div>
              <div className="auth-input-wrap">
                <input
                  id="setup-password"
                  type={passwordVisibility === 'visible' ? 'text' : 'password'}
                  className="auth-input auth-input-with-action"
                  value={adminPassword}
                  onChange={(e) => {
                    setAdminPassword(e.target.value);
                    clearFieldError('admin_password');
                  }}
                  placeholder="输入高强度密码"
                  autoComplete="new-password"
                  disabled={step1Busy}
                  aria-invalid={Boolean(fieldErrors.admin_password)}
                />
                <button
                  type="button"
                  className="auth-input-toggle"
                  onClick={() =>
                    setPasswordVisibility((prev) =>
                      prev === 'visible' ? 'hidden' : 'visible',
                    )
                  }
                  aria-label={
                    passwordVisibility === 'visible' ? '隐藏密码' : '显示密码'
                  }
                  disabled={step1Busy}
                >
                  {passwordVisibility === 'visible' ? (
                    <EyeOff size={15} strokeWidth={1.75} />
                  ) : (
                    <Eye size={15} strokeWidth={1.75} />
                  )}
                </button>
              </div>
              {fieldErrors.admin_password ? (
                <p className="auth-field-error">{fieldErrors.admin_password}</p>
              ) : null}
            </div>

            <button type="submit" className="auth-submit" disabled={step1Busy}>
              {step1Busy ? (
                <>
                  <Loader2
                    size={16}
                    strokeWidth={1.75}
                    className="auth-spinner"
                  />
                  <span>正在创建管理员与空间…</span>
                </>
              ) : (
                <>
                  <span>创建并继续配置模型</span>
                  <ArrowRight size={15} strokeWidth={1.75} />
                </>
              )}
            </button>
          </form>
        ) : null}

        {/* STEP 2: Quick Provider Setup / Batch Safe Local Import */}
        {step === 2 ? (
          <div className="setup-step-body">
            <div
              className="setup-mode-tabs"
              role="tablist"
              aria-label="模型配置方式"
            >
              <button
                type="button"
                role="tab"
                aria-selected={providerMode === 'import'}
                className={`setup-mode-tab${
                  providerMode === 'import' ? ' is-active' : ''
                }`}
                onClick={() => {
                  setProviderMode('import');
                  setServerError(null);
                }}
              >
                <Sparkles size={13} strokeWidth={1.75} />
                <span>本机模型批量安全导入</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={providerMode === 'manual'}
                className={`setup-mode-tab${
                  providerMode === 'manual' ? ' is-active' : ''
                }`}
                onClick={() => {
                  setProviderMode('manual');
                  setServerError(null);
                }}
              >
                <Cpu size={13} strokeWidth={1.75} />
                <span>手动配置单一服务</span>
              </button>
            </div>

            {providerMode === 'import' ? (
              <form
                className="auth-form"
                onSubmit={handleBatchImport}
                onKeyDown={handleFormKeyDown}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
              >
                <div className="setup-import-list">
                  {importCandidates.map((item) => (
                    <div
                      key={item.id}
                      className={`setup-import-card${
                        item.selected ? ' is-selected' : ''
                      }`}
                    >
                      <label className="setup-import-head">
                        <input
                          type="checkbox"
                          checked={item.selected}
                          disabled={importBusy}
                          onChange={(e) =>
                            updateCandidate(item.id, {
                              selected: e.target.checked,
                            })
                          }
                        />
                        <div className="setup-import-title-wrap">
                          <span className="setup-import-title">
                            {item.name}
                          </span>
                          <span className="setup-import-hint">{item.hint}</span>
                        </div>
                        <span className="setup-mono-chip">
                          {item.kind === 'ollama'
                            ? 'Ollama 本地'
                            : item.kind === 'anthropic'
                              ? 'Anthropic'
                              : 'OpenAI 兼容'}
                        </span>
                      </label>

                      {item.selected ? (
                        <div className="setup-import-fields">
                          <input
                            type="url"
                            className="auth-input"
                            value={item.base_url}
                            onChange={(e) =>
                              updateCandidate(item.id, {
                                base_url: e.target.value,
                              })
                            }
                            placeholder={item.urlPlaceholder}
                            aria-label={`${item.name} Base URL`}
                            disabled={importBusy}
                          />
                          <div className="auth-field-row">
                            <input
                              type="text"
                              className="auth-input"
                              value={item.default_model}
                              onChange={(e) =>
                                updateCandidate(item.id, {
                                  default_model: e.target.value,
                                })
                              }
                              placeholder="默认模型"
                              aria-label={`${item.name} 默认模型`}
                              disabled={importBusy}
                            />
                            <input
                              type="password"
                              className="auth-input"
                              value={item.api_key ?? ''}
                              onChange={(e) =>
                                updateCandidate(item.id, {
                                  api_key: e.target.value,
                                })
                              }
                              placeholder={
                                item.kind === 'ollama'
                                  ? '本机免密钥'
                                  : 'API Key（可选）'
                              }
                              aria-label={`${item.name} API Key`}
                              autoComplete="off"
                              disabled={importBusy}
                            />
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>

                {importResult ? (
                  <div className="setup-import-summary">
                    {importResult.results.map((row) => (
                      <div
                        key={`${row.source_tool}-${row.name}`}
                        className="setup-import-result-row"
                      >
                        <span className="setup-import-result-name">
                          {row.name}
                        </span>
                        <span className="setup-import-result-meta">
                          {row.api_key_hint ? (
                            <code className="setup-mono-chip">
                              {row.api_key_hint}
                            </code>
                          ) : null}
                          <span
                            className={`setup-status-chip${
                              row.status === 'imported'
                                ? ' is-ok'
                                : row.status === 'failed'
                                  ? ' is-fail'
                                  : ''
                            }`}
                          >
                            {row.status === 'imported'
                              ? '已安全导入'
                              : row.status === 'skipped'
                                ? '已存在跳过'
                                : row.reason || '失败'}
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="setup-wizard-actions">
                  <button
                    type="submit"
                    className="auth-submit"
                    disabled={importBusy || selectedImportCount === 0}
                  >
                    {importBusy ? (
                      <>
                        <Loader2
                          size={15}
                          strokeWidth={1.75}
                          className="auth-spinner"
                        />
                        <span>正在安全导入…</span>
                      </>
                    ) : (
                      <span>
                        批量安全导入所选模型（{selectedImportCount}）
                      </span>
                    )}
                  </button>

                  <div className="setup-wizard-secondary-row">
                    <button
                      type="button"
                      className="auth-continue-btn"
                      disabled={importBusy}
                      onClick={() => {
                        setServerError(null);
                        setStep(3);
                      }}
                    >
                      {importResult
                        ? '下一步：启用预置值班机器人 →'
                        : '跳过此步，直接选择值班机器人'}
                    </button>
                  </div>
                </div>
              </form>
            ) : (
              <form
                className="auth-form"
                onSubmit={handleManualProviderSubmit}
                onKeyDown={handleFormKeyDown}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                noValidate
              >
                {manualResult && !manualResult.ok ? (
                  <div
                    className="auth-provider-result"
                    role="alert"
                    aria-live="polite"
                  >
                    <div className="auth-provider-result-head">
                      <AlertCircle
                        size={15}
                        strokeWidth={1.75}
                        className="auth-banner-icon"
                      />
                      <span>
                        {manualResult.errorBadge
                          ? `[${manualResult.errorBadge}] `
                          : ''}
                        {manualResult.message}
                      </span>
                    </div>
                    {manualResult.remediation ? (
                      <p className="provider-setup-remediation">
                        修复建议：{manualResult.remediation}
                      </p>
                    ) : null}
                    <div className="auth-provider-result-actions">
                      <button
                        type="button"
                        className="auth-secondary-btn"
                        onClick={() => void handleCopyFailedDiagnostic()}
                      >
                        {diagnosticCopied ? (
                          <>
                            <Check size={13} strokeWidth={2} />
                            <span>已复制诊断</span>
                          </>
                        ) : (
                          <>
                            <Copy size={13} strokeWidth={1.75} />
                            <span>复制脱敏诊断</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        className="auth-secondary-btn"
                        disabled={manualBusy}
                        onClick={() => void runManualProviderTest()}
                      >
                        <RefreshCw size={13} strokeWidth={1.75} />
                        <span>重试测试</span>
                      </button>
                      <button
                        type="button"
                        className="auth-continue-btn"
                        disabled={manualBusy}
                        onClick={() => {
                          setServerError(null);
                          setStep(3);
                        }}
                      >
                        跳过，稍后在设置调整
                      </button>
                    </div>
                  </div>
                ) : null}

                <div
                  className="auth-preset-strip"
                  role="group"
                  aria-label="快速供应商预设"
                >
                  {QUICK_SETUP_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`auth-preset-chip${
                        selectedPresetId === preset.id ? ' is-active' : ''
                      }`}
                      disabled={manualBusy}
                      onClick={() => handleApplyPreset(preset.id)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="auth-field-row">
                  <div className="auth-field">
                    <label htmlFor="setup-provider-name" className="auth-label">
                      服务名称
                    </label>
                    <input
                      id="setup-provider-name"
                      type="text"
                      className="auth-input"
                      value={providerName}
                      onChange={(e) => {
                        setProviderName(e.target.value);
                        clearFieldError('provider_name');
                      }}
                      placeholder="例如：OpenAI"
                      disabled={manualBusy}
                      aria-invalid={Boolean(fieldErrors.provider_name)}
                    />
                    {fieldErrors.provider_name ? (
                      <p className="auth-field-error">
                        {fieldErrors.provider_name}
                      </p>
                    ) : null}
                  </div>

                  <div className="auth-field">
                    <label
                      htmlFor="setup-provider-protocol"
                      className="auth-label"
                    >
                      协议类型
                    </label>
                    <Select
                      id="setup-provider-protocol"
                      ariaLabel="协议类型"
                      className="auth-select"
                      value={providerProtocol}
                      onChange={(val) =>
                        handleProtocolChange(val as SetupProviderProtocol)
                      }
                      disabled={manualBusy}
                      options={[...PROVIDER_KIND_OPTIONS]}
                    />
                  </div>
                </div>

                <div className="auth-field">
                  <label
                    htmlFor="setup-provider-base-url"
                    className="auth-label"
                  >
                    Base URL
                  </label>
                  <input
                    id="setup-provider-base-url"
                    type="url"
                    className="auth-input"
                    value={providerBaseUrl}
                    onPaste={handleBaseUrlPaste}
                    onChange={(e) => {
                      setUrlPasteAssist(null);
                      setProviderBaseUrl(e.target.value);
                      clearFieldError('provider_base_url');
                    }}
                    placeholder={PROVIDER_URL_PLACEHOLDERS[providerProtocol]}
                    disabled={manualBusy}
                    aria-invalid={Boolean(fieldErrors.provider_base_url)}
                  />
                  {fieldErrors.provider_base_url ? (
                    <p className="auth-field-error">
                      {fieldErrors.provider_base_url}
                    </p>
                  ) : null}

                  {urlPasteAssist ? (
                    <div className="provider-assist-banner" role="status">
                      <span>
                        {urlPasteAssist.strippedSuffix
                          ? `已自动剥离尾路径 ${urlPasteAssist.strippedSuffix}`
                          : '已识别粘贴地址格式'}
                      </span>
                      <div className="provider-assist-actions">
                        {urlPasteAssist.suggestedKind ? (
                          <button
                            type="button"
                            className="provider-assist-btn"
                            onClick={() => {
                              if (urlPasteAssist.suggestedKind) {
                                handleProtocolChange(
                                  urlPasteAssist.suggestedKind,
                                );
                              }
                              setUrlPasteAssist((prev) =>
                                prev ? { ...prev, suggestedKind: null } : null,
                              );
                            }}
                          >
                            切换为{' '}
                            {PROVIDER_KIND_LABELS[urlPasteAssist.suggestedKind]}
                          </button>
                        ) : null}
                        {urlPasteAssist.strippedSuffix ? (
                          <button
                            type="button"
                            className="provider-assist-btn"
                            onClick={() => {
                              setProviderBaseUrl(urlPasteAssist.originalUrl);
                              setUrlPasteAssist(null);
                            }}
                          >
                            还原原址
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {endpointPreview ? (
                    <div className="provider-url-preview">
                      <div className="provider-url-preview-head">
                        <span className="provider-url-preview-label">
                          最终请求路径预览
                        </span>
                        <span className="provider-url-preview-tag">
                          {endpointPreview.mode === 'version_preserved'
                            ? '保留自定义版本前缀'
                            : endpointPreview.mode === 'exact'
                              ? '原址直连（#）'
                              : endpointPreview.mode === 'mock'
                                ? '本地模拟'
                                : endpointPreview.mode === 'already_complete'
                                  ? '完整端点（防双拼）'
                                  : '自动补齐默认版本段'}
                        </span>
                      </div>
                      <code className="provider-url-preview-code">
                        {endpointPreview.endpointUrl}
                      </code>
                    </div>
                  ) : null}
                </div>

                <div className="auth-field-row">
                  <div className="auth-field">
                    <label
                      htmlFor="setup-provider-model"
                      className="auth-label"
                    >
                      默认模型
                    </label>
                    <input
                      id="setup-provider-model"
                      type="text"
                      className="auth-input"
                      value={providerDefaultModel}
                      onChange={(e) => {
                        setProviderDefaultModel(e.target.value);
                        clearFieldError('provider_default_model');
                      }}
                      placeholder={
                        PROVIDER_MODEL_PLACEHOLDERS[providerProtocol]
                      }
                      disabled={manualBusy}
                      aria-invalid={Boolean(fieldErrors.provider_default_model)}
                    />
                    {fieldErrors.provider_default_model ? (
                      <p className="auth-field-error">
                        {fieldErrors.provider_default_model}
                      </p>
                    ) : null}
                  </div>

                  <div className="auth-field">
                    <div className="auth-label-row">
                      <label htmlFor="setup-provider-key" className="auth-label">
                        API Key（AES-256-GCM Vault）
                      </label>
                      <span className="auth-hint">
                        预览：{maskKeyPreview(providerApiKey)}
                      </span>
                    </div>
                    <input
                      id="setup-provider-key"
                      type="password"
                      className="auth-input"
                      value={providerApiKey}
                      onPaste={handleApiKeyPaste}
                      onChange={(e) => {
                        const value = e.target.value;
                        setProviderApiKey(value);
                        setKeySanitizeNotice(null);
                        setKeyKindHint(
                          analyzeApiKeyInput(value, providerProtocol)
                            .suggestedKind,
                        );
                      }}
                      placeholder={
                        providerProtocol === 'ollama' ? '本地可留空' : 'sk-...'
                      }
                      autoComplete="off"
                      disabled={manualBusy}
                    />
                    {keySanitizeNotice ? (
                      <span className="auth-hint" role="status">
                        {keySanitizeNotice}
                      </span>
                    ) : null}
                    {keyKindHint ? (
                      <div className="provider-assist-banner" role="status">
                        <span>
                          检测到密钥前缀更符合{' '}
                          {PROVIDER_KIND_LABELS[keyKindHint]} 协议
                        </span>
                        <button
                          type="button"
                          className="provider-assist-btn"
                          onClick={() => {
                            handleProtocolChange(keyKindHint);
                            setKeyKindHint(null);
                          }}
                        >
                          切换协议
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="setup-wizard-actions">
                  <button
                    type="submit"
                    className="auth-submit"
                    disabled={manualBusy}
                  >
                    {manualBusy ? (
                      <>
                        <Loader2
                          size={15}
                          strokeWidth={1.75}
                          className="auth-spinner"
                        />
                        <span>正在保存并测试连通性…</span>
                      </>
                    ) : manualResult?.providerId && !manualResult.ok ? (
                      <>
                        <RefreshCw size={14} strokeWidth={1.75} />
                        <span>重试连通测试</span>
                      </>
                    ) : (
                      <span>保存并测试连通性</span>
                    )}
                  </button>

                  <div className="setup-wizard-secondary-row">
                    <button
                      type="button"
                      className="auth-continue-btn"
                      disabled={manualBusy}
                      onClick={() => {
                        setServerError(null);
                        setStep(3);
                      }}
                    >
                      {manualResult?.ok
                        ? '下一步：启用预置值班机器人 →'
                        : '跳过此步，稍后在设置调整'}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        ) : null}

        {/* STEP 3: One-Click Bootstrap Preset Duty Bot Templates + Optional SAS Device Auth */}
        {step === 3 ? (
          <div className="setup-step-body">
            {templatesLoading && templates.length === 0 ? (
              <div className="setup-loading-box">
                <Loader2
                  size={16}
                  strokeWidth={1.75}
                  className="auth-spinner"
                />
                <span>正在加载预置值班机器人模板…</span>
              </div>
            ) : (
              <div className="setup-template-list">
                {templates.slice(0, 2).map((tpl) => {
                  const isChecked = selectedTemplateIds.includes(
                    tpl.template_id,
                  );
                  return (
                    <label
                      key={tpl.template_id}
                      className={`setup-template-card${
                        isChecked ? ' is-selected' : ''
                      }`}
                    >
                      <div className="setup-template-top">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          disabled={bootstrapBusy}
                          onChange={() =>
                            toggleTemplateSelection(tpl.template_id)
                          }
                        />
                        <div className="setup-template-info">
                          <div className="setup-template-title-row">
                            <Bot size={14} strokeWidth={1.75} />
                            <span className="setup-template-name">
                              {tpl.name}
                            </span>
                            <span className="setup-mono-chip">
                              /{tpl.slug}
                            </span>
                          </div>
                          <p className="setup-template-desc">
                            {tpl.description}
                          </p>
                        </div>
                      </div>
                      <div className="setup-template-meta">
                        <span className="setup-mono-chip tabular-nums">
                          定时：{tpl.default_trigger.cron_expr}
                        </span>
                        <span className="setup-status-chip">
                          {tpl.permission_matrix.length} 项权限绑定
                        </span>
                        {tpl.default_trigger.require_hitl ? (
                          <span className="setup-status-chip is-ok">
                            写入需人工审批
                          </span>
                        ) : null}
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="auth-optional-panel">
              <button
                type="button"
                className="auth-optional-toggle"
                aria-expanded={sasPanelExpanded}
                disabled={bootstrapBusy}
                onClick={() => setSasPanelExpanded((prev) => !prev)}
              >
                <span className="auth-optional-toggle-title">
                  {sasPanelExpanded ? (
                    <ChevronDown
                      size={14}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronRight
                      size={14}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  )}
                  <Smartphone size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>远程 6 位 SAS 设备授权（可选）</span>
                </span>
                <span className="auth-optional-toggle-meta">
                  {sasState.kind === 'approved' ? '已完成绑定' : '稍后配置'}
                </span>
              </button>

              {sasPanelExpanded ? (
                <div className="auth-optional-body">
                  <p className="auth-hint">
                    先锁定公钥承诺再揭露 6 位码；篡改公钥或未揭露批准将返回
                    409。
                  </p>
                  <div className="auth-field-row">
                    <input
                      id="setup-sas-pubkey"
                      type="text"
                      className="auth-input"
                      value={sasDevicePubkey}
                      onChange={(e) => setSasDevicePubkey(e.target.value)}
                      placeholder="待授权设备公钥 ed25519:..."
                      aria-label="待授权设备公钥"
                    />
                    <input
                      id="setup-sas-nonce"
                      type="text"
                      className="auth-input"
                      value={sasDeviceNonce}
                      onChange={(e) => setSasDeviceNonce(e.target.value)}
                      placeholder="设备揭露 Nonce"
                      aria-label="设备揭露 Nonce"
                    />
                  </div>
                  {sasState.kind === 'committed' ? (
                    <p className="auth-hint tabular-nums">
                      承诺已锁定（#{sasState.commitment}），请执行 Reveal 揭露。
                    </p>
                  ) : sasState.kind === 'revealed' ? (
                    <p className="auth-hint tabular-nums">
                      6 位 SAS 校验码：{sasState.code}（核对一致后再批准）
                    </p>
                  ) : sasState.kind === 'approved' ? (
                    <p className="auth-hint tabular-nums">
                      已通过 6 位 SAS（{sasState.code}）完成设备绑定。
                    </p>
                  ) : null}
                  <div className="auth-provider-result-actions">
                    <button
                      type="button"
                      className="auth-secondary-btn"
                      onClick={handleCommitSas}
                    >
                      1. 锁定承诺
                    </button>
                    <button
                      type="button"
                      className="auth-secondary-btn"
                      onClick={handleRevealSas}
                      disabled={sasState.kind !== 'committed'}
                    >
                      2. 揭露 6 位码
                    </button>
                    <button
                      type="button"
                      className="auth-secondary-btn"
                      onClick={handleApproveSas}
                      disabled={sasState.kind !== 'revealed'}
                    >
                      3. 核对并批准
                    </button>
                  </div>
                  <Select
                    id="setup-exit-policy"
                    ariaLabel="设备登出边界"
                    className="auth-select"
                    value={exitPolicy}
                    onChange={(val) => setExitPolicy(val as DeviceExitPolicy)}
                    options={[
                      {
                        value: 'daily_logout',
                        label: '日常登出：清除登录态，保留设备密钥免重配',
                      },
                      {
                        value: 'full_revoke',
                        label: '彻底注销：吊销设备密钥并立即断开 SSE',
                      },
                    ]}
                  />
                </div>
              ) : null}
            </div>

            <div className="setup-wizard-actions">
              <button
                type="button"
                className="auth-submit"
                disabled={bootstrapBusy || !setupRes}
                onClick={() => void handleBootstrapAndFinish()}
              >
                {bootstrapBusy ? (
                  <>
                    <Loader2
                      size={15}
                      strokeWidth={1.75}
                      className="auth-spinner"
                    />
                    <span>正在一键启用值班机器人…</span>
                  </>
                ) : selectedTemplateIds.length > 0 ? (
                  <span>
                    一键启用 {selectedTemplateIds.length}{' '}
                    个值班机器人并进入工作台
                  </span>
                ) : (
                  <span>立即进入工作台</span>
                )}
              </button>

              <div className="setup-wizard-secondary-row">
                <button
                  type="button"
                  className="auth-continue-btn"
                  disabled={bootstrapBusy || !setupRes}
                  onClick={() => {
                    if (setupRes) onComplete(setupRes);
                  }}
                >
                  暂不启用，直接进入工作台
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <footer className="auth-footer">
          <span>单实例安全底座 · Argon2id</span>
          {versionLabel ? (
            <span className="tabular-nums">{versionLabel}</span>
          ) : null}
        </footer>
      </main>
    </div>
  );
}
