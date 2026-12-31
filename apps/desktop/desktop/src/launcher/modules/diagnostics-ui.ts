// FDBase Desktop Launcher — Crash Recovery Banner & Help/Feedback Modal (ADR-0009, Tone UI TONE-MOT-010)
import { createToneSelect, createToneSwitch, el, type ShowToastFn } from "./disclosure.js";

type ShellBridge = FDBaseShellBridge | undefined;

function removeNode(node: Node | null | undefined): void {
  if (node && node.parentNode) node.parentNode.removeChild(node);
}

export async function mountPendingCrashBanner(
  shellApi: ShellBridge,
  isZh: boolean,
  showToast: ShowToastFn,
): Promise<void> {
  if (!shellApi || typeof shellApi.listPendingCrashes !== "function") return;
  const crashes = await shellApi.listPendingCrashes().catch(() => []);
  if (!Array.isArray(crashes) || !crashes[0]) return;
  removeNode(document.getElementById("fdb-crash-recovery-banner"));
  const crash = crashes[0];
  const note = el("input", {
    className: "fdb-diag-input",
    type: "text",
    placeholder: isZh ? "补充一句刚才的操作（选填）" : "What were you doing? (optional)",
    attrs: { "aria-label": isZh ? "崩溃补充说明" : "Crash note" },
  }) as HTMLInputElement;
  const sendBtn = el("button", {
    type: "button",
    className: "primary compact",
    text: isZh ? "发送脱敏崩溃报告" : "Send crash report",
    onClick: async () => {
      sendBtn.disabled = true;
      try {
        const res = await shellApi.submitPendingCrash(crash.crashId, { userNote: note.value.trim() || undefined });
        if (res && res.ok) {
          showToast(isZh ? "崩溃报告已发送，感谢帮助改进" : "Crash report sent. Thank you!", { kind: "ok" });
          removeNode(banner);
        } else {
          showToast(isZh ? "离线模式或发送失败，可稍后导出离线包" : "Offline or failed; export offline bundle instead", { kind: "warn" });
          sendBtn.disabled = false;
        }
      } catch {
        showToast(isZh ? "发送失败，请稍后重试" : "Failed to send crash report", { kind: "err" });
        sendBtn.disabled = false;
      }
    },
  }) as HTMLButtonElement;
  const dismissBtn = el("button", {
    type: "button",
    className: "compact",
    text: isZh ? "忽略" : "Dismiss",
    onClick: async () => { await shellApi.dismissPendingCrash(crash.crashId).catch(() => {}); removeNode(banner); },
  });
  const details = el("details", { className: "fdb-diag-details" },
    el("summary", { text: isZh ? "预览将发送的脱敏崩溃详情" : "Preview redacted crash payload" }),
    el("pre", { className: "fdb-diag-pre", text: JSON.stringify(crash, null, 2) }));
  const banner = el("section", { className: "fdb-crash-banner", attrs: { id: "fdb-crash-recovery-banner", role: "status" } },
    el("div", { className: "fdb-diag-title", text: isZh ? `FDBase 上次意外退出（共 ${crashes.length} 条脱敏崩溃报告待处理）` : `FDBase exited unexpectedly (${crashes.length} redacted crash report ready)` }),
    el("div", { className: "fdb-diag-row" }, note, sendBtn, dismissBtn), details);
  document.body.appendChild(banner);
}

export function openFeedbackDialog(
  shellApi: ShellBridge,
  isZh: boolean,
  showToast: ShowToastFn,
): void {
  if (!shellApi || typeof shellApi.submitFeedback !== "function") return;
  removeNode(document.getElementById("fdb-feedback-dialog-backdrop"));

  const prevFocus = document.activeElement as { focus?: () => void } | null;
  let closed = false;
  let imeComposing = false;
  let includeDiagnostics = true;

  const cat = createToneSelect({
    id: "fdb-fb-category",
    className: "fdb-diag-select",
    ariaLabel: isZh ? "反馈类型" : "Feedback category",
    value: "bug",
    options: [
      { value: "bug", label: isZh ? "遇到问题 / Bug" : "Report a bug" },
      { value: "help", label: isZh ? "使用求助" : "Get help" },
      { value: "feature", label: isZh ? "功能建议" : "Feature suggestion" },
    ],
  });
  const desc = el("textarea", {
    className: "fdb-diag-textarea",
    placeholder: isZh ? "请简述现象或复现步骤（密钥与本机路径会自动脱敏）" : "Describe what happened (secrets & home paths auto-redacted)",
    attrs: { id: "fdb-fb-desc", rows: "4" },
  }) as HTMLTextAreaElement;
  const contact = el("input", {
    className: "fdb-diag-input",
    type: "text",
    placeholder: isZh ? "邮箱 / 微信 / 飞书（选填）" : "Email or handle (optional)",
    attrs: { id: "fdb-fb-contact" },
  }) as HTMLInputElement;
  const diagLabelText = isZh ? "附带脱敏运行诊断信息（不含业务数据与密钥）" : "Include redacted diagnostics (zero secrets or user data)";
  const diagSwitch = createToneSwitch(true, diagLabelText, (next: boolean) => { includeDiagnostics = next; });
  const status = el("div", { className: "fdb-diag-status", attrs: { role: "status", "aria-live": "polite" } });

  const close = () => {
    if (closed) return;
    closed = true;
    if (typeof document.removeEventListener === "function") {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("compositionstart", onCompStart, true);
      document.removeEventListener("compositionend", onCompEnd, true);
    }
    removeNode(backdrop);
    if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
  };

  const cancelBtn = el("button", { type: "button", className: "compact", text: isZh ? "取消" : "Cancel", onClick: close }) as HTMLButtonElement;
  const submit = el("button", {
    type: "button",
    className: "primary compact",
    text: isZh ? "提交反馈" : "Send feedback",
    onClick: async () => {
      const msg = desc.value.trim();
      if (!msg) { status.classList.add("is-err"); status.textContent = isZh ? "请填写反馈内容。" : "Please enter a description."; desc.focus(); return; }
      submit.disabled = true;
      status.classList.remove("is-err");
      status.textContent = isZh ? "正在脱敏并提交…" : "Redacting & sending…";
      try {
        const res = await shellApi.submitFeedback({ category: cat.getValue(), message: msg, contact: contact.value.trim() || undefined, includeDiagnostics });
        if (res && res.ok) {
          showToast(res.offlineExported ? (isZh ? `已导出离线包：${res.exportedPath || ""}` : `Offline exported: ${res.exportedPath || ""}`) : (isZh ? `反馈已送达（编号 ${res.ticketCode || "OK"}）` : `Feedback submitted (${res.ticketCode || "OK"})`), { kind: "ok" });
          close();
          return;
        }
        if (res && res.canceled) {
          status.textContent = "";
          return;
        }
        status.classList.add("is-err");
        status.textContent = isZh ? "发送未成功，请检查网络或切换离线导出。" : "Submission failed; check network or try offline export.";
      } catch {
        status.classList.add("is-err");
        status.textContent = isZh ? "发送失败，请稍后重试。" : "Failed to submit feedback.";
      } finally {
        submit.disabled = false;
      }
    },
  }) as HTMLButtonElement;

  const focusables: Array<{ disabled?: boolean; focus(): void }> = [cat.trigger, desc, contact, diagSwitch, cancelBtn, submit];
  const onCompStart = () => { imeComposing = true; };
  const onCompEnd = () => { imeComposing = false; };
  const onKeyDown = (e: KeyboardEvent) => {
    if (closed || imeComposing || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === "Tab") {
      const enabled = focusables.filter((item) => !item.disabled);
      if (!enabled.length) return;
      const idx = enabled.indexOf(document.activeElement as unknown as (typeof enabled)[number]);
      if (e.shiftKey && idx <= 0) { e.preventDefault(); enabled[enabled.length - 1]?.focus(); }
      else if (!e.shiftKey && (idx === -1 || idx === enabled.length - 1)) { e.preventDefault(); enabled[0]?.focus(); }
    }
  };

  document.addEventListener("compositionstart", onCompStart, true);
  document.addEventListener("compositionend", onCompEnd, true);
  document.addEventListener("keydown", onKeyDown, true);

  const modal = el("div", { className: "fdb-feedback-modal", attrs: { role: "dialog", "aria-modal": "true", "aria-labelledby": "fdb-fb-dialog-title" } },
    el("h2", { className: "fdb-diag-title", text: isZh ? "帮助与问题反馈" : "Help & Feedback", attrs: { id: "fdb-fb-dialog-title" } }),
    el("div", { className: "fdb-diag-field" }, el("label", { className: "fdb-diag-label", text: isZh ? "反馈类型" : "Category", attrs: { for: "fdb-fb-category" } }), cat.root),
    el("div", { className: "fdb-diag-field" }, el("label", { className: "fdb-diag-label", text: isZh ? "问题描述" : "Description", attrs: { for: "fdb-fb-desc" } }), desc),
    el("div", { className: "fdb-diag-field" }, el("label", { className: "fdb-diag-label", text: isZh ? "联系方式（选填）" : "Contact (optional)", attrs: { for: "fdb-fb-contact" } }), contact),
    el("div", { className: "fdb-diag-switch-row" }, el("span", { className: "fdb-diag-switch-copy", text: diagLabelText }), diagSwitch),
    status, el("div", { className: "fdb-diag-actions" }, cancelBtn, submit));
  const backdrop = el("div", { className: "fdb-feedback-backdrop", attrs: { id: "fdb-feedback-dialog-backdrop" }, onClick: (ev) => { if (ev.target === backdrop) close(); } }, modal);
  document.body.appendChild(backdrop);
  desc.focus();
}
