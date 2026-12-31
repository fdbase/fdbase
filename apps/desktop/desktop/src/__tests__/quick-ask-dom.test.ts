import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { createQuickCapturePreloadBridge, QUICK_CAPTURE_IPC_CHANNELS } from "../preload-quick-capture.js";

class FakeClassList {
  private readonly tokens = new Set<string>();
  private readonly onChange: () => void;
  constructor(onChange: () => void) { this.onChange = onChange; }
  syncFrom(className: string): void {
    this.tokens.clear();
    for (const part of className.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toString(): string { return [...this.tokens].join(" "); }
  add(...names: string[]): void { for (const n of names) if (n) this.tokens.add(n); this.onChange(); }
  remove(...names: string[]): void { for (const n of names) this.tokens.delete(n); this.onChange(); }
  contains(name: string): boolean { return this.tokens.has(name); }
  toggle(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.tokens.has(name) : Boolean(force);
    if (next) this.tokens.add(name); else this.tokens.delete(name);
    this.onChange();
    return next;
  }
}

class FakeNode {
  readonly nodeType: number;
  parentNode: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];
  protected rawText = "";
  constructor(nodeType: number, text = "") { this.nodeType = nodeType; this.rawText = text; }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get textContent(): string {
    return this.nodeType === 3 ? this.rawText : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3) { this.rawText = String(v ?? ""); return; }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes.length = 0;
    const s = String(v ?? "");
    if (s) this.appendChild(new FakeNode(3, s));
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null; }
    return child;
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(e: any) => void>>();
  readonly classList: FakeClassList;
  private _id = "";
  private _className = "";
  value = "";
  checked = false;
  placeholder = "";
  disabled = false;
  type = "";
  scrollTop = 0;
  scrollHeight = 100;
  offsetWidth = 80;
  private readonly doc: FakeDocument;

  constructor(tagName: string, doc: FakeDocument) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.doc = doc;
    this.classList = new FakeClassList(() => { this._className = this.classList.toString(); });
  }
  get id(): string { return this._id; }
  set id(v: string) {
    if (this._id) this.doc.unregisterId(this._id, this);
    this._id = String(v);
    if (this._id) this.doc.registerId(this._id, this);
  }
  get className(): string { return this._className; }
  set className(v: string) { this._className = String(v ?? ""); this.classList.syncFrom(this._className); }
  get innerHTML(): string { throw new assert.AssertionError({ message: "DOM XSS trap: innerHTML read" }); }
  set innerHTML(_v: string) { throw new assert.AssertionError({ message: "DOM XSS trap: innerHTML write" }); }
  get outerHTML(): string { throw new assert.AssertionError({ message: "DOM XSS trap: outerHTML read" }); }
  set outerHTML(_v: string) { throw new assert.AssertionError({ message: "DOM XSS trap: outerHTML write" }); }
  insertAdjacentHTML(): never { throw new assert.AssertionError({ message: "DOM XSS trap: insertAdjacentHTML" }); }
  setAttribute(k: string, v: string): void {
    const val = String(v);
    if (k === "id") { this.id = val; return; }
    if (k === "class") { this.className = val; return; }
    this.attributes.set(k, val);
  }
  getAttribute(k: string): string | null {
    if (k === "id") return this._id || null;
    if (k === "class") return this._className || null;
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string): void { this.attributes.delete(k); }
  addEventListener(type: string, fn: (e: any) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(fn);
  }
  dispatchEvent(ev: Record<string, unknown>): void {
    const type = String(ev["type"] ?? "");
    const e = { preventDefault() {}, stopPropagation() {}, ...ev };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  click(): void { if (!this.disabled) this.dispatchEvent({ type: "click" }); }
  focus(): void { this.doc.activeElement = this; }
  matchesSelector(sel: string): boolean {
    if (sel.startsWith("#")) return this._id === sel.slice(1);
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (c.matchesSelector(sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): FakeElement | null { return this.querySelectorAll(sel)[0] ?? null; }
}

class FakeDocument {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement;
  private readonly idMap = new Map<string, FakeElement>();
  private readonly listeners = new Map<string, Array<(e: any) => void>>();
  constructor() {
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  registerId(id: string, el: FakeElement): void { this.idMap.set(id, el); }
  unregisterId(id: string, el: FakeElement): void { if (this.idMap.get(id) === el) this.idMap.delete(id); }
  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
  getElementById(id: string): FakeElement | null { return this.idMap.get(id) ?? null; }
  querySelectorAll(sel: string): FakeElement[] { return this.documentElement.querySelectorAll(sel); }
  querySelector(sel: string): FakeElement | null { return this.documentElement.querySelector(sel); }
  addEventListener(type: string, fn: (e: any) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(fn);
  }
  dispatchEvent(ev: Record<string, unknown>): void {
    const type = String(ev["type"] ?? "");
    const e = { preventDefault() {}, stopPropagation() {}, ...ev };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function buildQuickAskDom(): FakeDocument {
  const doc = new FakeDocument();
  const card = doc.createElement("main");
  card.className = "qc-card";
  doc.body.appendChild(card);
  const modes = doc.createElement("div");
  modes.className = "qc-modes";
  for (const m of ["note", "agent", "task"]) {
    const b = doc.createElement("button");
    b.id = `qc-mode-${m}`;
    b.className = "qc-mode-pill";
    b.setAttribute("data-mode", m);
    modes.appendChild(b);
  }
  card.appendChild(modes);
  for (const [tag, id, cls] of [
    ["section", "qc-panel-body", ""], ["span", "qc-server-label", ""], ["kbd", "qc-esc-hint", ""],
    ["textarea", "qc-input", ""], ["div", "qc-ask-optin-row", "hidden"],
    ["input", "qc-ask-context-toggle", ""], ["span", "qc-ask-optin-label", ""],
    ["span", "qc-ask-redact-badge", "hidden"], ["div", "qc-ask-context-capsule", "hidden"],
    ["span", "qc-ask-context-meta", ""], ["button", "qc-ask-context-clear", ""],
    ["textarea", "qc-ask-context-edit", ""], ["div", "qc-ask-stream-panel", "hidden"],
    ["span", "qc-ask-status", ""], ["button", "qc-ask-expand-btn", ""], ["button", "qc-ask-clear-btn", ""],
    ["div", "qc-ask-output", ""], ["div", "qc-ask-clarify", "hidden"],
    ["div", "qc-ask-clarify-question", ""], ["div", "qc-ask-clarify-options", ""],
    ["div", "qc-ask-clarify-freeform", "hidden"], ["input", "qc-ask-clarify-input", ""],
    ["button", "qc-ask-clarify-send", ""], ["div", "qc-attachment", "hidden"],
    ["img", "qc-attachment-thumb", ""], ["span", "qc-attachment-label", ""],
    ["button", "qc-attachment-clear", ""], ["button", "qc-paste-btn", ""], ["span", "qc-paste-label", ""],
    ["span", "qc-clipboard-dot", "hidden"], ["span", "qc-toast", ""], ["span", "qc-shortcut-hint", ""],
    ["button", "qc-submit-btn", ""],
  ] as const) {
    const el = doc.createElement(tag);
    el.id = id;
    if (cls) el.className = cls;
    card.appendChild(el);
  }
  return doc;
}

test("preload-quick-capture exposes Quick Ask IPC methods & subscribes to quick-ask frames", async () => {
  const invoked: Array<{ ch: string; args: unknown[] }> = [];
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const bridge = createQuickCapturePreloadBridge({
    invoke: async (ch, ...args) => { invoked.push({ ch, args }); return { ok: true }; },
    on: (ch, fn) => { listeners.set(ch, [...(listeners.get(ch) ?? []), fn]); },
    removeListener: (ch, fn) => { listeners.set(ch, (listeners.get(ch) ?? []).filter((x) => x !== fn)); },
  });

  await bridge.captureAskContext({ explicitOptIn: true });
  await bridge.askStream({ prompt: "hello" });
  await bridge.getAskSnapshot();
  await bridge.clarifyAsk({ runId: "r1", questionId: "q1", answer: "yes" });
  await bridge.clearAsk();
  await bridge.expandAsk("/workspace/hub-chat");

  assert.deepEqual(invoked.map((x) => x.ch), [
    QUICK_CAPTURE_IPC_CHANNELS.ASK_CONTEXT,
    QUICK_CAPTURE_IPC_CHANNELS.ASK_STREAM,
    QUICK_CAPTURE_IPC_CHANNELS.ASK_SNAPSHOT,
    QUICK_CAPTURE_IPC_CHANNELS.ASK_CLARIFY,
    QUICK_CAPTURE_IPC_CHANNELS.ASK_CLEAR,
    QUICK_CAPTURE_IPC_CHANNELS.ASK_EXPAND,
  ]);

  const received: unknown[] = [];
  const unsub = bridge.onAskFrame((ev) => received.push(ev));
  for (const fn of listeners.get(QUICK_CAPTURE_IPC_CHANNELS.EVENT_ASK_FRAME) ?? []) {
    fn({}, { serverId: "s1", status: "running", frame: { seq: 1, kind: "delta", text: "hi", timestamp: "now" } });
  }
  assert.equal(received.length, 1);
  unsub();
  assert.equal((listeners.get(QUICK_CAPTURE_IPC_CHANNELS.EVENT_ASK_FRAME) ?? []).length, 0);
});

test("Quick Ask DOM E2E: default-unchecked opt-in, redacted preview edit/clear, SSE streaming, steer, clarify, IME guard & snapshot restore", async () => {
  const prevWin = (globalThis as Record<string, unknown>)["window"];
  const prevNav = (globalThis as Record<string, unknown>)["navigator"];
  const prevDoc = (globalThis as Record<string, unknown>)["document"];

  const doc = buildQuickAskDom();
  let captureCalls = 0;
  const streamCalls: any[] = [];
  const clarifyCalls: any[] = [];
  const expandCalls: string[] = [];
  let clearCalls = 0;
  let onAskFrameCb: ((ev: any) => void) | null = null;
  let onOpenCb: ((ctx: any) => void) | null = null;
  let snapshotResp: any = {
    serverId: "s1",
    runId: "run-restored",
    conversationId: "conv-1",
    status: "completed",
    nextSeq: 2,
    frames: [{ seq: 1, kind: "delta", text: "Restored reply", timestamp: "2026-12-27T00:00:00Z" }],
    totalBytes: 32,
    updatedAt: "2026-12-27T00:00:00Z",
  };

  (globalThis as Record<string, unknown>)["document"] = doc;
  Object.defineProperty(globalThis, "navigator", { value: { language: "zh-CN", platform: "MacIntel" }, configurable: true });
  (globalThis as Record<string, unknown>)["window"] = {
    setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref(); return t; },
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    addEventListener: () => {},
    fdbaseQuickCapture: {
      getContext: async () => ({
        serverName: "Prod", serverOrigin: "https://fdb.example", themeSource: "light",
        shouldUseDarkColors: false, locale: "zh-CN", hasClipboardText: false, hasClipboardImage: false,
      }),
      readClipboard: async () => ({}),
      submit: async () => ({ ok: true, code: "SAVED" }),
      hide: async () => true,
      onOpen: (cb: any) => { onOpenCb = cb; return () => {}; },
      onAskFrame: (cb: any) => { onAskFrameCb = cb; return () => {}; },
      captureAskContext: async () => {
        captureCalls += 1;
        return {
          explicitOptIn: true, permissionDegraded: false, appName: "Cursor",
          windowTitle: "Token [REDACTED_TOKEN] in main.rs", redactionCount: 2,
          redactionCategories: ["bearer_or_token", "api_key"], capturedAt: "2026-12-27T00:00:00Z",
        };
      },
      askStream: async (input: any) => {
        streamCalls.push(input);
        if (input.steer) {
          return { ok: true, runId: input.runId, conversationId: "conv-2", status: "running", steered: true, fallback: false, redactionCount: 0 };
        }
        return { ok: true, runId: "run-live", conversationId: "conv-2", status: "running", steered: false, fallback: false, redactionCount: 2 };
      },
      getAskSnapshot: async () => snapshotResp,
      clarifyAsk: async (input: any) => { clarifyCalls.push(input); return { ok: true }; },
      clearAsk: async () => { clearCalls += 1; return { ok: true }; },
      expandAsk: async (route: string) => { expandCalls.push(route); return true; },
    },
  };

  try {
    await import(new URL(`../launcher/quick-capture.js?ask=${Date.now()}`, import.meta.url).href);
    await waitUntil(() => doc.getElementById("qc-server-label")!.textContent === "Prod");

    // 1. Switch to agent mode: opt-in toggle MUST be unchecked by default with ZERO capture calls
    doc.dispatchEvent({ type: "keydown", key: "2", metaKey: true });
    const toggle = doc.getElementById("qc-ask-context-toggle")!;
    assert.equal(toggle.checked, false, "Context opt-in toggle MUST default to unchecked");
    assert.equal(captureCalls, 0, "Opening Quick Ask MUST NOT auto-capture context");
    assert.equal(doc.getElementById("qc-ask-output")!.textContent, "Restored reply", "Reopen must restore cached ring buffer snapshot");

    // 2. Explicit opt-in fetches redacted preview, shows redaction badge, allows editing before send
    toggle.checked = true;
    toggle.dispatchEvent({ type: "change" });
    await waitUntil(() => captureCalls === 1 && !doc.getElementById("qc-ask-context-capsule")!.classList.contains("hidden"));
    assert.ok(doc.getElementById("qc-ask-redact-badge")!.textContent.includes("2"));
    const editBox = doc.getElementById("qc-ask-context-edit")!;
    editBox.value = "User-edited safe excerpt";

    // 3. Submit Quick Ask -> calls askStream with edited context -> receives live SSE delta & XSS-safe text
    const input = doc.getElementById("qc-input")!;
    input.value = "帮我总结这段代码";
    input.dispatchEvent({ type: "input" });
    doc.getElementById("qc-submit-btn")!.click();
    await waitUntil(() => streamCalls.length === 1);
    assert.equal(streamCalls[0].context.selectedText, "User-edited safe excerpt");
    assert.equal(doc.getElementById("qc-submit-btn")!.textContent, "追加引导");

    (onAskFrameCb as any)?.({
      serverId: "s1", runId: "run-live", conversationId: "conv-2", status: "running",
      frame: { seq: 10, kind: "delta", text: "<script>alert(1)</script>流式回复", timestamp: "now" },
    });
    assert.ok(doc.getElementById("qc-ask-output")!.textContent.includes("<script>alert(1)</script>流式回复"));
    assert.equal(doc.getElementById("qc-ask-output")!.querySelector("script"), null);

    // 4. Steer while running
    input.value = "顺便列出风险点";
    input.dispatchEvent({ type: "input" });
    input.dispatchEvent({ type: "keydown", key: "Enter", metaKey: true });
    await waitUntil(() => streamCalls.length === 2);
    assert.equal(streamCalls[1].steer, true);
    assert.equal(streamCalls[1].runId, "run-live");

    // 5. Inline clarify prompt: IME Enter blocked, option button submits clarifyAsk
    (onAskFrameCb as any)?.({
      serverId: "s1", runId: "run-live", conversationId: "conv-2", status: "waiting_clarify",
      frame: {
        seq: 11, kind: "clarify",
        payload: { questionId: "q-42", question: "是否发布到测试环境？", options: [{ id: "opt-1", label: "确认发布" }], allowFreeform: true },
        timestamp: "now",
      },
    });
    assert.equal(doc.getElementById("qc-ask-clarify")!.classList.contains("hidden"), false);
    const clarifyInput = doc.getElementById("qc-ask-clarify-input")!;
    clarifyInput.value = "IME未完成";
    clarifyInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true });
    clarifyInput.dispatchEvent({ type: "keydown", key: "Enter", keyCode: 229 });
    assert.equal(clarifyCalls.length, 0, "Clarify input must guard CJK IME Enter");

    const optBtn = doc.getElementById("qc-ask-clarify-options")!.querySelector("button")!;
    optBtn.click();
    await waitUntil(() => clarifyCalls.length === 1);
    assert.deepEqual(clarifyCalls[0], { runId: "run-live", questionId: "q-42", answer: "确认发布", optionId: "opt-1" });

    // 6. Expand in main window, clear context & clear stream
    doc.getElementById("qc-ask-expand-btn")!.click();
    await waitUntil(() => expandCalls.length === 1);
    assert.equal(expandCalls[0], "/workspace/hub-chat?conversationId=conv-2");

    doc.getElementById("qc-ask-context-clear")!.click();
    assert.equal(toggle.checked, false);
    assert.equal(doc.getElementById("qc-ask-context-capsule")!.classList.contains("hidden"), true);

    doc.getElementById("qc-ask-clear-btn")!.click();
    await waitUntil(() => clearCalls === 1);
    assert.equal(doc.getElementById("qc-ask-output")!.textContent, "");

    // 7. Re-opening resets opt-in toggle to unchecked and restores latest snapshot
    snapshotResp = {
      serverId: "s1", runId: "run-next", conversationId: "conv-3", status: "completed", nextSeq: 2,
      frames: [{ seq: 1, kind: "delta", text: "Fresh snapshot", timestamp: "now" }], totalBytes: 14, updatedAt: "now",
    };
    (onOpenCb as any)?.({
      serverName: "Prod", serverOrigin: "https://fdb.example", themeSource: "light",
      shouldUseDarkColors: false, locale: "zh-CN", hasClipboardText: false, hasClipboardImage: false,
    });
    await waitUntil(() => doc.getElementById("qc-ask-output")!.textContent === "Fresh snapshot");
    assert.equal(toggle.checked, false);
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>)["window"];
    else (globalThis as Record<string, unknown>)["window"] = prevWin;
    if (prevNav !== undefined) Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
    else (globalThis as Record<string, unknown>)["document"] = prevDoc;
  }
});

test("Compiled dist/launcher/quick-capture.js parses cleanly as classic <script> with zero export {}", () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const distFile = path.resolve(__dirname, "../launcher/quick-capture.js");
  const code = fs.readFileSync(distFile, "utf8");
  assert.equal(/\bexport\s*\{\s*\}\s*;?/.test(code), false, "quick-capture.js must not emit export {};");
  assert.doesNotThrow(() => new vm.Script(code, { filename: distFile }));
});
