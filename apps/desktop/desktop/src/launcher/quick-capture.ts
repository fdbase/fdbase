(() => {
  type CaptureMode = Parameters<FDBaseQuickCaptureBridge["submit"]>[0]["mode"];
  type CaptureErrorKey =
    | "noWorkspace"
    | "invalidInput"
    | "authRequired"
    | "pluginMissing"
    | "edgeStarting"
    | "unreachable"
    | "uploadFailed"
    | "submitError";

  type QuickCaptureContext = Awaited<ReturnType<FDBaseQuickCaptureBridge["getContext"]>>;
  type AskContextPreview = Awaited<ReturnType<FDBaseQuickCaptureBridge["captureAskContext"]>>;
  type AskSnapshot = NonNullable<Awaited<ReturnType<FDBaseQuickCaptureBridge["getAskSnapshot"]>>>;
  type AskFrame = AskSnapshot["frames"][number];
  type AskFrameEvent = Parameters<Parameters<FDBaseQuickCaptureBridge["onAskFrame"]>[0]>[0];
  interface AskClarifyOption { id: string; label: string; }
  interface AskClarifyPrompt {
    questionId: string; question: string; options: AskClarifyOption[]; allowFreeform: boolean;
  }

  const api = window.fdbaseQuickCapture;
  const dialogEl = document.querySelector<HTMLElement>(".qc-card");
  const modesContainer = document.querySelector(".qc-modes");
  const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".qc-mode-pill"));
  const panelBodyEl = document.getElementById("qc-panel-body");
  const serverLabelEl = document.getElementById("qc-server-label");
  const escHintEl = document.getElementById("qc-esc-hint");
  const inputEl = document.getElementById("qc-input") as HTMLTextAreaElement | null;
  const attachmentEl = document.getElementById("qc-attachment");
  const attachmentThumbEl = document.getElementById("qc-attachment-thumb") as HTMLImageElement | null;
  const attachmentLabelEl = document.getElementById("qc-attachment-label");
  const attachmentClearBtn = document.getElementById("qc-attachment-clear") as HTMLButtonElement | null;
  const pasteBtn = document.getElementById("qc-paste-btn") as HTMLButtonElement | null;
  const pasteLabelEl = document.getElementById("qc-paste-label");
  const clipboardDotEl = document.getElementById("qc-clipboard-dot");
  const toastEl = document.getElementById("qc-toast");
  const shortcutHintEl = document.getElementById("qc-shortcut-hint");
  const submitBtn = document.getElementById("qc-submit-btn") as HTMLButtonElement | null;

  // Quick Ask elements (ADR-0017 PR-11)
  const askOptInRowEl = document.getElementById("qc-ask-optin-row");
  const askOptInToggleEl = document.getElementById("qc-ask-context-toggle") as HTMLInputElement | null;
  const askOptInLabelEl = document.getElementById("qc-ask-optin-label");
  const askRedactBadgeEl = document.getElementById("qc-ask-redact-badge");
  const askContextCapsuleEl = document.getElementById("qc-ask-context-capsule");
  const askContextMetaEl = document.getElementById("qc-ask-context-meta");
  const askContextEditEl = document.getElementById("qc-ask-context-edit") as HTMLTextAreaElement | null;
  const askContextClearBtn = document.getElementById("qc-ask-context-clear") as HTMLButtonElement | null;
  const askStreamPanelEl = document.getElementById("qc-ask-stream-panel");
  const askStatusEl = document.getElementById("qc-ask-status");
  const askExpandBtn = document.getElementById("qc-ask-expand-btn") as HTMLButtonElement | null;
  const askClearBtn = document.getElementById("qc-ask-clear-btn") as HTMLButtonElement | null;
  const askOutputEl = document.getElementById("qc-ask-output");
  const askClarifyEl = document.getElementById("qc-ask-clarify");
  const askClarifyQuestionEl = document.getElementById("qc-ask-clarify-question");
  const askClarifyOptionsEl = document.getElementById("qc-ask-clarify-options");
  const askClarifyFreeformEl = document.getElementById("qc-ask-clarify-freeform");
  const askClarifyInputEl = document.getElementById("qc-ask-clarify-input") as HTMLInputElement | null;
  const askClarifySendBtn = document.getElementById("qc-ask-clarify-send") as HTMLButtonElement | null;

  const COPY = {
    zh: {
      dialogLabel: "快速速记",
      modesLabel: "捕获模式",
      modes: { note: "速记进资料库", agent: "问 AI 员工", task: "记入待办" } as Record<CaptureMode, string>,
      placeholders: {
        note: "记录灵感、摘录或会议片段…",
        agent: "直接向 AI 员工提问或派发任务…",
        task: "写下待办事项或跟进动作…",
      } as Record<CaptureMode, string>,
      submitLabel: { note: "保存记录", agent: "发送提问", task: "保存待办" } as Record<CaptureMode, string>,
      steerLabel: "追加引导",
      submitting: "处理中…",
      paste: "粘贴剪贴板",
      attachmentLabel: "已附加剪贴板截图",
      removeAttachment: "移除截图",
      escTitle: "按 Esc 隐藏",
      clipboardEmpty: "剪贴板为空",
      clipboardPasted: "已粘贴剪贴板内容",
      clipboardImageAttached: "已附加剪贴板截图",
      clipboardError: "读取剪贴板失败",
      savedOk: "已保存",
      sentOk: "已发送",
      steeredOk: "已发送追加引导",
      clarifySentOk: "已提交确认回复",
      openedOk: "已在主窗口打开",
      noWorkspace: "请先连接工作台后再保存",
      authRequired: "请先登录当前工作台后再保存（草稿已保留）",
      pluginMissing: "当前工作台尚未启用此速记能力（草稿已保留）",
      edgeStarting: "本机助手正在启动，请稍后重试（草稿已保留）",
      unreachable: "暂时连不上工作台，草稿与截图已保留",
      uploadFailed: "截图上传失败，草稿与截图已保留，请重试",
      invalidInput: "请先输入内容或粘贴截图",
      submitError: "保存失败，草稿已保留，请稍后重试",
      inputAria: "快速速记内容",
      localDefaultName: "本机工作台",
      optInContext: "附带当前窗口上下文",
      contextClearAria: "清除上下文",
      contextEditAria: "脱敏后的上下文预览",
      contextDegraded: "仅检测到有限窗口信息，可在下方补充或修改",
      contextCapturedPrefix: "窗口上下文",
      redactBadge: (n: number) => `已自动脱敏 ${n} 处`,
      askStatusRunning: "AI 员工回复中…",
      askStatusClarify: "等待你的确认",
      askStatusCompleted: "回复完成",
      askStatusError: "回复中断",
      askExpand: "在主窗口展开",
      askClear: "清空",
      clarifySubmit: "提交",
      clarifyPlaceholder: "输入补充说明…",
    },
    en: {
      dialogLabel: "Quick Capture",
      modesLabel: "Capture mode",
      modes: { note: "Quick Note", agent: "Ask AI", task: "Quick Task" } as Record<CaptureMode, string>,
      placeholders: {
        note: "Capture a note, snippet, or meeting excerpt…",
        agent: "Ask your AI teammate or delegate a task…",
        task: "Write a task or follow-up action…",
      } as Record<CaptureMode, string>,
      submitLabel: { note: "Save Capture", agent: "Send Prompt", task: "Save Task" } as Record<CaptureMode, string>,
      steerLabel: "Steer",
      submitting: "Sending…",
      paste: "Paste Clipboard",
      attachmentLabel: "Screenshot attached",
      removeAttachment: "Remove screenshot",
      escTitle: "Press Esc to hide",
      clipboardEmpty: "Clipboard is empty",
      clipboardPasted: "Pasted from clipboard",
      clipboardImageAttached: "Screenshot attached",
      clipboardError: "Failed to read clipboard",
      savedOk: "Saved",
      sentOk: "Sent",
      steeredOk: "Steer sent",
      clarifySentOk: "Response submitted",
      openedOk: "Opened in workspace",
      noWorkspace: "Connect a workspace before saving",
      authRequired: "Sign in to the workspace before saving (draft preserved)",
      pluginMissing: "Required feature is not enabled on this workspace (draft preserved)",
      edgeStarting: "Local assistant is starting — try again shortly (draft preserved)",
      unreachable: "Workspace unreachable — draft & screenshot preserved",
      uploadFailed: "Screenshot upload failed — draft & screenshot preserved",
      invalidInput: "Enter text or paste a screenshot first",
      submitError: "Could not save — draft preserved. Please try again.",
      inputAria: "Quick capture text",
      localDefaultName: "Local Workspace",
      optInContext: "Attach active window context",
      contextClearAria: "Clear context",
      contextEditAria: "Redacted context preview",
      contextDegraded: "Limited window metadata available — edit below if needed",
      contextCapturedPrefix: "Window context",
      redactBadge: (n: number) => `Redacted ${n} item${n === 1 ? "" : "s"}`,
      askStatusRunning: "AI teammate is replying…",
      askStatusClarify: "Waiting for your confirmation",
      askStatusCompleted: "Completed",
      askStatusError: "Interrupted",
      askExpand: "Open in Main Window",
      askClear: "Clear",
      clarifySubmit: "Submit",
      clarifyPlaceholder: "Type your answer…",
    },
  };

  let activeMode: CaptureMode = "note";
  let isZh = (navigator.language || "").toLowerCase().startsWith("zh");
  let imeComposing = false;
  let submitting = false;
  let attachedImageDataUrl = "";
  let toastTimer: number | null = null;
  let autoHideTimer: number | null = null;

  // Quick Ask state
  let askContextPreview: AskContextPreview | null = null;
  let askRunId = "";
  let askConversationId = "";
  let askStatus = "idle";
  let askFallbackRoute = "";
  let askFrames: AskFrame[] = [];
  let askPendingClarify: AskClarifyPrompt | null = null;

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

  function t() {
    return isZh ? COPY.zh : COPY.en;
  }

  function applyTheme(themeSource?: string, shouldUseDark?: boolean): void {
    if (themeSource === "light" || themeSource === "dark") {
      document.documentElement.setAttribute("data-theme", themeSource);
      document.documentElement.classList.toggle("dark", themeSource === "dark");
    } else if (typeof shouldUseDark === "boolean") {
      document.documentElement.setAttribute("data-theme", shouldUseDark ? "dark" : "light");
      document.documentElement.classList.toggle("dark", shouldUseDark);
    } else {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.classList.remove("dark");
    }
  }

  function resolveServerDisplayName(rawName: unknown): string {
    const trimmed = typeof rawName === "string" ? rawName.trim() : "";
    if (!trimmed) return "FDBase";
    if (/^(local fdbase|127\.0\.0\.1|localhost)/i.test(trimmed)) return t().localDefaultName;
    return trimmed;
  }

  const CAPTURE_ERROR_CODE_MAP: Readonly<Record<string, CaptureErrorKey>> = Object.freeze({
    NO_ACTIVE_SERVER: "noWorkspace",
    INVALID_INPUT: "invalidInput",
    AUTH_REQUIRED: "authRequired",
    PERMISSION_DENIED: "authRequired",
    NODE_UNBOUND: "authRequired",
    HTTP_401: "authRequired",
    HTTP_403: "authRequired",
    PLUGIN_NOT_INSTALLED: "pluginMissing",
    EDGE_UNAVAILABLE: "edgeStarting",
    SERVER_UNREACHABLE: "unreachable",
    ECONNREFUSED: "unreachable",
    ENOTFOUND: "unreachable",
    TIMEOUT: "unreachable",
    UPLOAD_FAILED: "uploadFailed",
    IMAGE_UPLOAD_FAILED: "uploadFailed",
    NOTE_SAVE_FAILED: "submitError",
  });

  function extractCaptureErrorCode(raw: unknown): string {
    if (!raw) return "";
    if (typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if (typeof obj.errorCode === "string" && obj.errorCode.trim()) return obj.errorCode.trim().toUpperCase();
      if (typeof obj.code === "string" && obj.code.trim()) return obj.code.trim().toUpperCase();
    }
    const msg = typeof raw === "string" ? raw.trim() : raw instanceof Error ? raw.message.trim() : "";
    const match = msg.match(/\[([A-Z][A-Z0-9_]{2,40})\]/);
    return match && match[1] ? match[1] : "";
  }

  function humanizeCaptureError(raw: unknown): string {
    const copy = t();
    const key = CAPTURE_ERROR_CODE_MAP[extractCaptureErrorCode(raw)];
    if (key) return copy[key];
    if (raw && typeof raw === "object") {
      const msg = (raw as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
    return copy.submitError;
  }

  function humanizeCaptureSuccess(res: unknown): string {
    const copy = t();
    const obj = res && typeof res === "object" ? (res as Record<string, unknown>) : null;
    const code = obj && typeof obj.code === "string" ? obj.code.toUpperCase() : "";
    if (code === "SAVED") return copy.savedOk;
    if (code === "OPENED") return activeMode === "agent" ? copy.sentOk : copy.openedOk;
    return activeMode === "agent" ? copy.sentOk : copy.savedOk;
  }

  function clearToast(): void {
    if (toastTimer !== null) { window.clearTimeout(toastTimer); toastTimer = null; }
    if (toastEl) { toastEl.textContent = ""; toastEl.classList.remove("ok", "err"); }
  }

  function showToast(message: string, kind: "" | "ok" | "err"): void {
    clearToast();
    if (!toastEl) return;
    toastEl.textContent = message;
    if (kind === "ok" || kind === "err") toastEl.classList.add(kind);
    toastTimer = window.setTimeout(() => {
      toastTimer = null;
      toastEl.textContent = "";
      toastEl.classList.remove("ok", "err");
    }, kind === "err" ? 4200 : 2800);
  }

  function cancelAutoHide(): void {
    if (autoHideTimer !== null) { window.clearTimeout(autoHideTimer); autoHideTimer = null; }
  }

  function isAskRunning(): boolean {
    return activeMode === "agent" && askStatus === "running" && Boolean(askRunId);
  }

  function updateSubmitState(): void {
    if (!inputEl || !submitBtn) return;
    const hasContent = inputEl.value.trim().length > 0 || Boolean(attachedImageDataUrl);
    submitBtn.disabled = submitting || !hasContent;
    const copy = t();
    submitBtn.textContent = submitting
      ? copy.submitting
      : isAskRunning() ? copy.steerLabel : copy.submitLabel[activeMode];
  }

  function renderAttachment(): void {
    if (attachmentEl && attachmentThumbEl) {
      if (attachedImageDataUrl && attachedImageDataUrl.startsWith("data:image/")) {
        attachmentThumbEl.setAttribute("src", attachedImageDataUrl);
        attachmentEl.classList.remove("hidden");
      } else {
        attachedImageDataUrl = "";
        attachmentThumbEl.removeAttribute("src");
        attachmentEl.classList.add("hidden");
      }
    }
    updateSubmitState();
  }

  function resetAskContextUi(): void {
    askContextPreview = null;
    if (askOptInToggleEl) askOptInToggleEl.checked = false;
    if (askContextEditEl) askContextEditEl.value = "";
    if (askContextMetaEl) askContextMetaEl.textContent = "";
    if (askContextCapsuleEl) askContextCapsuleEl.classList.add("hidden");
    if (askRedactBadgeEl) {
      askRedactBadgeEl.textContent = "";
      askRedactBadgeEl.classList.add("hidden");
    }
  }

  function renderAskContextPreview(): void {
    const copy = t();
    const showAsk = activeMode === "agent" && Boolean(api && typeof api.askStream === "function");
    if (askOptInRowEl) askOptInRowEl.classList.toggle("hidden", !showAsk);
    if (!showAsk || !askContextPreview) {
      if (askContextCapsuleEl) askContextCapsuleEl.classList.add("hidden");
      if (askRedactBadgeEl) askRedactBadgeEl.classList.add("hidden");
      return;
    }
    const metaParts: string[] = [];
    if (askContextPreview.appName) metaParts.push(askContextPreview.appName);
    if (askContextPreview.windowTitle) metaParts.push(askContextPreview.windowTitle);
    if (askContextMetaEl) {
      askContextMetaEl.textContent = metaParts.length > 0
        ? `${copy.contextCapturedPrefix}: ${metaParts.join(" — ")}`
        : copy.contextDegraded;
    }
    if (askRedactBadgeEl) {
      if (askContextPreview.redactionCount > 0) {
        askRedactBadgeEl.textContent = copy.redactBadge(askContextPreview.redactionCount);
        askRedactBadgeEl.classList.remove("hidden");
      } else {
        askRedactBadgeEl.textContent = "";
        askRedactBadgeEl.classList.add("hidden");
      }
    }
    if (askContextCapsuleEl) askContextCapsuleEl.classList.remove("hidden");
  }

  function buildAskOutputText(): string {
    const chunks: string[] = [];
    for (const f of askFrames) {
      if (typeof f.text === "string" && f.text) {
        if (f.kind === "delta" || f.kind === "text" || f.kind === "message") chunks.push(f.text);
        else if (f.kind === "steer") chunks.push(`\n> ${f.text}\n`);
        else if (f.kind === "error") chunks.push(`\n[${f.text}]\n`);
      }
    }
    return chunks.join("");
  }

  function renderAskClarify(): void {
    if (!askClarifyEl || !askClarifyQuestionEl || !askClarifyOptionsEl || !askClarifyFreeformEl) return;
    if (!askPendingClarify) {
      askClarifyEl.classList.add("hidden");
      return;
    }
    const prompt = askPendingClarify;
    askClarifyQuestionEl.textContent = prompt.question;
    while (askClarifyOptionsEl.firstChild) askClarifyOptionsEl.removeChild(askClarifyOptionsEl.firstChild);
    for (const opt of prompt.options || []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "qc-clarify-opt";
      btn.textContent = opt.label;
      btn.addEventListener("click", () => { void handleClarifySubmit(opt.label, opt.id); });
      askClarifyOptionsEl.appendChild(btn);
    }
    askClarifyFreeformEl.classList.toggle("hidden", !prompt.allowFreeform);
    askClarifyEl.classList.remove("hidden");
  }

  function renderAskStream(): void {
    const copy = t();
    const hasStream = activeMode === "agent" && (
      askFrames.length > 0 || askStatus === "running" || askStatus === "waiting_clarify" || Boolean(askPendingClarify)
    );
    if (askStreamPanelEl) askStreamPanelEl.classList.toggle("hidden", !hasStream);
    if (!hasStream) {
      if (askOutputEl) askOutputEl.textContent = "";
      if (askClarifyEl) askClarifyEl.classList.add("hidden");
      updateSubmitState();
      return;
    }
    if (askStatusEl) {
      if (askStatus === "running") askStatusEl.textContent = copy.askStatusRunning;
      else if (askStatus === "waiting_clarify" || askPendingClarify) askStatusEl.textContent = copy.askStatusClarify;
      else if (askStatus === "error") askStatusEl.textContent = copy.askStatusError;
      else askStatusEl.textContent = copy.askStatusCompleted;
    }
    if (askOutputEl) {
      askOutputEl.textContent = buildAskOutputText();
      askOutputEl.scrollTop = askOutputEl.scrollHeight;
    }
    renderAskClarify();
    updateSubmitState();
  }

  function parseClarifyFromPayload(payload: unknown): AskClarifyPrompt | null {
    if (!payload || typeof payload !== "object") return null;
    const obj = payload as Record<string, unknown>;
    const qid = typeof obj.questionId === "string" ? obj.questionId
      : typeof obj.question_id === "string" ? obj.question_id : "";
    const question = typeof obj.question === "string" ? obj.question
      : typeof obj.prompt === "string" ? obj.prompt : "";
    if (!qid || !question) return null;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options: AskClarifyOption[] = [];
    for (const item of rawOpts) {
      if (typeof item === "string" && item.trim()) options.push({ id: item.trim(), label: item.trim() });
      else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        const label = typeof o.label === "string" ? o.label : typeof o.text === "string" ? o.text : "";
        const id = typeof o.id === "string" ? o.id : label;
        if (label) options.push({ id, label });
      }
    }
    const allowFreeform = typeof obj.allowFreeform === "boolean"
      ? obj.allowFreeform : typeof obj.allow_freeform === "boolean" ? obj.allow_freeform : true;
    return { questionId: qid, question, options, allowFreeform };
  }

  function applyAskSnapshot(snap: AskSnapshot | null | undefined): void {
    if (!snap || typeof snap !== "object") return;
    askRunId = typeof snap.runId === "string" ? snap.runId : "";
    askConversationId = typeof snap.conversationId === "string" ? snap.conversationId : "";
    askStatus = typeof snap.status === "string" ? snap.status : "idle";
    askFrames = Array.isArray(snap.frames) ? snap.frames.slice() : [];
    askPendingClarify = parseClarifyFromPayload(snap.pendingClarify);
    renderAskStream();
  }

  function applyAskFrameEvent(ev: AskFrameEvent | null | undefined): void {
    if (!ev || typeof ev !== "object") return;
    if (ev.status === "cleared") {
      askRunId = "";
      askConversationId = "";
      askStatus = "idle";
      askFrames = [];
      askPendingClarify = null;
      renderAskStream();
      return;
    }
    if (typeof ev.runId === "string" && ev.runId) askRunId = ev.runId;
    if (typeof ev.conversationId === "string" && ev.conversationId) askConversationId = ev.conversationId;
    if (typeof ev.status === "string" && ev.status) askStatus = ev.status;
    if (ev.frame && typeof ev.frame === "object") {
      const f = ev.frame;
      if (!askFrames.some((x) => x.seq === f.seq)) askFrames.push(f);
      if (askFrames.length > 256) askFrames.splice(0, askFrames.length - 256);
      if (f.kind === "clarify") askPendingClarify = parseClarifyFromPayload(f.payload);
      else if (f.kind === "done" || f.kind === "error") askPendingClarify = null;
    }
    renderAskStream();
  }

  function applyLocale(): void {
    const copy = t();
    document.documentElement.lang = isZh ? "zh-CN" : "en";
    if (dialogEl) dialogEl.setAttribute("aria-label", copy.dialogLabel);
    if (modesContainer) modesContainer.setAttribute("aria-label", copy.modesLabel);
    for (const btn of modeButtons) {
      const mode = btn.getAttribute("data-mode");
      if (mode === "note" || mode === "agent" || mode === "task") btn.textContent = copy.modes[mode];
    }
    if (inputEl) {
      inputEl.placeholder = copy.placeholders[activeMode];
      inputEl.setAttribute("aria-label", copy.inputAria);
    }
    if (pasteLabelEl) pasteLabelEl.textContent = copy.paste;
    if (attachmentLabelEl) attachmentLabelEl.textContent = copy.attachmentLabel;
    if (attachmentClearBtn) attachmentClearBtn.setAttribute("aria-label", copy.removeAttachment);
    if (escHintEl) escHintEl.setAttribute("title", copy.escTitle);
    if (shortcutHintEl) shortcutHintEl.textContent = isMac ? "⌘↵" : "Ctrl↵";
    if (askOptInLabelEl) askOptInLabelEl.textContent = copy.optInContext;
    if (askContextClearBtn) askContextClearBtn.setAttribute("aria-label", copy.contextClearAria);
    if (askContextEditEl) askContextEditEl.setAttribute("aria-label", copy.contextEditAria);
    if (askExpandBtn) askExpandBtn.textContent = copy.askExpand;
    if (askClearBtn) askClearBtn.textContent = copy.askClear;
    if (askClarifySendBtn) askClarifySendBtn.textContent = copy.clarifySubmit;
    if (askClarifyInputEl) askClarifyInputEl.placeholder = copy.clarifyPlaceholder;
    renderAskContextPreview();
    renderAskStream();
    updateSubmitState();
  }

  function setMode(nextMode: string): void {
    if (nextMode !== "note" && nextMode !== "agent" && nextMode !== "task") return;
    activeMode = nextMode;
    for (const btn of modeButtons) {
      const selected = btn.getAttribute("data-mode") === activeMode;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.setAttribute("tabindex", selected ? "0" : "-1");
    }
    if (panelBodyEl) panelBodyEl.setAttribute("aria-labelledby", `qc-mode-${activeMode}`);
    if (inputEl) inputEl.placeholder = t().placeholders[activeMode];
    renderAskContextPreview();
    renderAskStream();
    updateSubmitState();
    inputEl?.focus();
  }

  function applyContext(ctx: QuickCaptureContext | null | undefined): void {
    if (!ctx || typeof ctx !== "object") return;
    cancelAutoHide();
    applyTheme(ctx.themeSource, ctx.shouldUseDarkColors);
    if (typeof ctx.locale === "string" && ctx.locale) isZh = ctx.locale.toLowerCase().startsWith("zh");
    if (serverLabelEl) {
      serverLabelEl.textContent = resolveServerDisplayName(ctx.serverName);
      serverLabelEl.removeAttribute("title");
    }
    if (clipboardDotEl) clipboardDotEl.classList.toggle("hidden", !Boolean(ctx.hasClipboardText || ctx.hasClipboardImage));
    // Default-unchecked opt-in on every fresh open (Zero Implicit Capture)
    resetAskContextUi();
    applyLocale();
  }

  function replayCardEntrance(): void {
    if (!dialogEl) return;
    dialogEl.classList.remove("qc-enter");
    void dialogEl.offsetWidth;
    dialogEl.classList.add("qc-enter");
  }

  function focusInput(): void {
    if (!inputEl) return;
    window.requestAnimationFrame(() => { inputEl.focus(); });
    inputEl.focus();
  }

  function hideWindow(): void {
    cancelAutoHide();
    if (api && typeof api.hide === "function") void api.hide();
  }

  async function handleOptInContextToggle(): Promise<void> {
    if (!askOptInToggleEl) return;
    if (!askOptInToggleEl.checked) {
      resetAskContextUi();
      return;
    }
    if (!api || typeof api.captureAskContext !== "function") {
      resetAskContextUi();
      return;
    }
    try {
      const preview = (await api.captureAskContext({ explicitOptIn: true, includeClipboard: false })) as AskContextPreview;
      if (!askOptInToggleEl.checked) return;
      askContextPreview = preview;
      if (askContextEditEl) {
        const lines: string[] = [];
        if (preview.windowTitle) lines.push(preview.windowTitle);
        if (preview.selectedText) lines.push(preview.selectedText);
        if (preview.clipboardText) lines.push(preview.clipboardText);
        askContextEditEl.value = lines.join("\n");
      }
      renderAskContextPreview();
    } catch {
      resetAskContextUi();
    }
  }

  async function handleClarifySubmit(answer: string, optionId?: string): Promise<void> {
    if (!api || typeof api.clarifyAsk !== "function" || !askRunId || !askPendingClarify) return;
    const trimmed = answer.trim();
    if (!trimmed) return;
    try {
      const res = await api.clarifyAsk({
        runId: askRunId,
        questionId: askPendingClarify.questionId,
        answer: trimmed,
        ...(optionId ? { optionId } : {}),
      });
      if (res && res.ok) {
        askPendingClarify = null;
        askStatus = "running";
        if (askClarifyInputEl) askClarifyInputEl.value = "";
        showToast(t().clarifySentOk, "ok");
        renderAskStream();
      } else {
        showToast(humanizeCaptureError(res), "err");
      }
    } catch (err) {
      showToast(humanizeCaptureError(err), "err");
    }
  }

  async function handleAskClear(): Promise<void> {
    askRunId = "";
    askConversationId = "";
    askStatus = "idle";
    askFallbackRoute = "";
    askFrames = [];
    askPendingClarify = null;
    renderAskStream();
    inputEl?.focus();
    if (api && typeof api.clearAsk === "function") {
      await api.clearAsk().catch(() => {});
    }
  }

  async function handleAskExpand(): Promise<void> {
    if (!api || typeof api.expandAsk !== "function") return;
    const route = askFallbackRoute
      || (askConversationId ? `/workspace/hub-chat?conversationId=${encodeURIComponent(askConversationId)}` : "/workspace/hub-chat");
    await api.expandAsk(route).catch(() => {});
  }

  async function handlePasteClipboard(): Promise<void> {
    if (!api || typeof api.readClipboard !== "function" || submitting || !inputEl) return;
    const copy = t();
    try {
      const clip = await api.readClipboard();
      let pastedText = false;
      let pastedImage = false;
      if (clip && typeof clip.imageDataUrl === "string" && clip.imageDataUrl.startsWith("data:image/")) {
        attachedImageDataUrl = clip.imageDataUrl;
        renderAttachment();
        pastedImage = true;
      }
      if (clip && typeof clip.text === "string" && clip.text.trim()) {
        const current = inputEl.value;
        inputEl.value = !current ? clip.text : `${current}${current.endsWith("\n") ? "" : "\n"}${clip.text}`;
        inputEl.selectionStart = inputEl.value.length;
        inputEl.selectionEnd = inputEl.value.length;
        pastedText = true;
      }
      updateSubmitState();
      if (pastedImage && !pastedText) showToast(copy.clipboardImageAttached, "ok");
      else if (pastedText || pastedImage) showToast(copy.clipboardPasted, "ok");
      else showToast(copy.clipboardEmpty, "");
      inputEl.focus();
    } catch {
      showToast(copy.clipboardError, "err");
    }
  }

  async function handleQuickAskSubmit(text: string): Promise<void> {
    if (!api || typeof api.askStream !== "function" || !inputEl) return;
    const steering = isAskRunning();
    let ctxPayload: AskContextPreview | undefined;
    if (askOptInToggleEl?.checked && askContextPreview) {
      const editedText = askContextEditEl ? askContextEditEl.value.trim() : "";
      ctxPayload = {
        ...askContextPreview,
        explicitOptIn: true,
        ...(editedText ? { selectedText: editedText } : {}),
      };
    }
    submitting = true;
    clearToast();
    updateSubmitState();
    try {
      const res = await api.askStream({
        prompt: text,
        ...(steering ? { runId: askRunId, steer: true } : {}),
        ...(askConversationId ? { conversationId: askConversationId } : {}),
        ...(ctxPayload ? { context: ctxPayload } : {}),
      });
      if (res && res.ok) {
        inputEl.value = "";
        if (res.fallback) {
          askFallbackRoute = typeof res.fallbackRoute === "string" ? res.fallbackRoute : "/workspace/hub-chat";
          showToast(t().openedOk, "ok");
          await handleAskExpand();
          return;
        }
        if (typeof res.runId === "string" && res.runId) askRunId = res.runId;
        if (typeof res.conversationId === "string" && res.conversationId) askConversationId = res.conversationId;
        askStatus = typeof res.status === "string" ? res.status : "running";
        showToast(res.steered ? t().steeredOk : t().sentOk, "ok");
        renderAskStream();
      } else {
        showToast(humanizeCaptureError(res), "err");
      }
    } catch (err) {
      showToast(humanizeCaptureError(err), "err");
    } finally {
      submitting = false;
      updateSubmitState();
    }
  }

  async function handleSubmit(): Promise<void> {
    if (!api || submitting || !inputEl) return;
    const text = inputEl.value;
    const imageSnapshot = attachedImageDataUrl && attachedImageDataUrl.startsWith("data:image/") ? attachedImageDataUrl : "";
    const includeImage = Boolean(imageSnapshot);
    if (activeMode === "agent" && !includeImage && typeof api.askStream === "function") {
      if (!text.trim()) return;
      await handleQuickAskSubmit(text);
      return;
    }
    if (typeof api.submit !== "function") return;
    if (!text.trim() && !includeImage) return;

    submitting = true;
    clearToast();
    updateSubmitState();

    try {
      const res = await api.submit({
        mode: activeMode,
        text,
        ...(includeImage ? { includeImage: true, imageDataUrl: imageSnapshot } : {}),
      });
      if (res && res.ok) {
        inputEl.value = "";
        attachedImageDataUrl = "";
        renderAttachment();
        showToast(humanizeCaptureSuccess(res), "ok");
        cancelAutoHide();
        if (activeMode === "agent") {
          hideWindow();
        } else {
          autoHideTimer = window.setTimeout(() => { autoHideTimer = null; hideWindow(); }, 420);
        }
      } else {
        showToast(humanizeCaptureError(res), "err");
      }
    } catch (err) {
      showToast(humanizeCaptureError(err), "err");
    } finally {
      submitting = false;
      updateSubmitState();
    }
  }

  modeButtons.forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-mode");
      if (mode) setMode(mode);
    });
    btn.addEventListener("keydown", (e) => {
      if (imeComposing || e.isComposing || e.keyCode === 229) return;
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % modeButtons.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + modeButtons.length) % modeButtons.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = modeButtons.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const targetBtn = modeButtons[nextIdx];
        const nextMode = targetBtn?.getAttribute("data-mode");
        if (nextMode) setMode(nextMode);
        if (targetBtn && typeof targetBtn.focus === "function") targetBtn.focus();
      }
    });
  });

  if (inputEl) {
    inputEl.addEventListener("compositionstart", () => { imeComposing = true; });
    inputEl.addEventListener("compositionend", () => { imeComposing = false; updateSubmitState(); });
    inputEl.addEventListener("input", () => { updateSubmitState(); });
    inputEl.addEventListener("paste", (e) => {
      const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
      if (items.some((it) => typeof it.type === "string" && it.type.startsWith("image/")) && api && typeof api.readClipboard === "function") {
        void api.readClipboard().then((clip: any) => {
          if (clip && typeof clip.imageDataUrl === "string" && clip.imageDataUrl.startsWith("data:image/")) {
            attachedImageDataUrl = clip.imageDataUrl;
            renderAttachment();
            showToast(t().clipboardImageAttached, "ok");
          }
        }).catch(() => {});
      }
    });
    inputEl.addEventListener("keydown", (e) => {
      if (imeComposing || e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void handleSubmit(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hideWindow(); }
    });
  }

  if (askClarifyInputEl) {
    askClarifyInputEl.addEventListener("compositionstart", () => { imeComposing = true; });
    askClarifyInputEl.addEventListener("compositionend", () => { imeComposing = false; });
    askClarifyInputEl.addEventListener("keydown", (e) => {
      if (imeComposing || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") { e.preventDefault(); void handleClarifySubmit(askClarifyInputEl.value); }
    });
  }

  document.addEventListener("keydown", (e) => {
    if (imeComposing || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); hideWindow(); return; }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      if (e.key === "1") { e.preventDefault(); setMode("note"); }
      else if (e.key === "2") { e.preventDefault(); setMode("agent"); }
      else if (e.key === "3") { e.preventDefault(); setMode("task"); }
    }
  });

  askOptInToggleEl?.addEventListener("change", () => { void handleOptInContextToggle(); });
  askContextClearBtn?.addEventListener("click", () => { resetAskContextUi(); inputEl?.focus(); });
  askClearBtn?.addEventListener("click", () => { void handleAskClear(); });
  askExpandBtn?.addEventListener("click", () => { void handleAskExpand(); });
  askClarifySendBtn?.addEventListener("click", () => {
    if (askClarifyInputEl) void handleClarifySubmit(askClarifyInputEl.value);
  });
  pasteBtn?.addEventListener("click", () => { void handlePasteClipboard(); });
  attachmentClearBtn?.addEventListener("click", () => { attachedImageDataUrl = ""; renderAttachment(); inputEl?.focus(); });
  submitBtn?.addEventListener("click", () => { void handleSubmit(); });
  window.addEventListener("focus", () => { focusInput(); });

  function restoreAskSnapshot(): void {
    if (api && typeof api.getAskSnapshot === "function") {
      void api.getAskSnapshot().then((snap) => { applyAskSnapshot(snap); }).catch(() => {});
    }
  }

  const initDone = () => { replayCardEntrance(); focusInput(); restoreAskSnapshot(); };
  if (api) {
    if (typeof api.onAskFrame === "function") api.onAskFrame((ev) => { applyAskFrameEvent(ev); });
    if (typeof api.onOpen === "function") api.onOpen((ctx) => { clearToast(); applyContext(ctx); initDone(); });
    if (typeof api.getContext === "function") {
      void api.getContext().then((ctx) => { applyContext(ctx); initDone(); }).catch(() => { applyLocale(); initDone(); });
    } else { applyLocale(); initDone(); }
  } else { applyLocale(); initDone(); }
})();
