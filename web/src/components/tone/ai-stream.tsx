"use client";

/* @tone-ui-primitive */

import {
  ToneInlineReview,
  type ToneInlineReviewProps,
  type ToneInlineReviewSource,
  type ToneInlineReviewStatus,
} from "@/components/tone/inline-review";
import {
  healIncompleteStreamMarkdown,
  ToneStreamMarkdown,
  type ToneStreamCitation,
  type ToneStreamMarkdownArtifactPayload,
  type ToneStreamMarkdownProps,
} from "@/components/tone/stream-markdown";
import * as React from "react";

export {
  healIncompleteStreamMarkdown,
  ToneInlineReview,
  ToneStreamMarkdown,
  type ToneInlineReviewProps,
  type ToneInlineReviewSource,
  type ToneInlineReviewStatus,
  type ToneStreamCitation,
  type ToneStreamMarkdownArtifactPayload,
  type ToneStreamMarkdownProps,
};

/* ==========================================================================
 * Tone UI v1.3 — Zero-Flicker AI Streaming Hooks & AI SDK Message Bridge
 *   Zero external runtime dependencies (tree-shakeable, <= 2KB gzip)
 * ========================================================================== */

export interface ToneAiSdkMessagePart {
  type: string;
  text?: string;
  url?: string;
  mediaType?: string;
  filename?: string;
  sourceId?: string;
  title?: string;
  toolCallId?: string;
  toolName?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  [key: string]: unknown;
}

/** Structural equivalent to Vercel AI SDK `UIMessage` without bundling `ai`. */
export interface ToneAiSdkUIMessage {
  id: string;
  role: "user" | "assistant" | "system" | (string & {});
  parts?: ReadonlyArray<ToneAiSdkMessagePart>;
  content?: string;
}

export interface ToneNormalizedAiToolPart {
  type: string;
  toolCallId?: string;
  toolName?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

export interface ToneNormalizedAiFilePart {
  url?: string;
  mediaType?: string;
  filename?: string;
}

export interface ToneNormalizedAiSourcePart {
  kind: "url" | "document";
  sourceId?: string;
  title?: string;
  url?: string;
  mediaType?: string;
  filename?: string;
}

export interface ToneNormalizedAiMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  reasoning?: string;
  toolParts?: ToneNormalizedAiToolPart[];
  files?: ToneNormalizedAiFilePart[];
  sources?: ToneNormalizedAiSourcePart[];
}

/**
 * Extracts concatenated text, reasoning, tool invocations, files, and source citations
 * from a Vercel AI SDK-compatible `UIMessage`.
 */
export function extractAiSdkMessageText(message: ToneAiSdkUIMessage): {
  content: string;
  reasoning?: string;
  toolParts?: ToneNormalizedAiToolPart[];
  files?: ToneNormalizedAiFilePart[];
  sources?: ToneNormalizedAiSourcePart[];
} {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolParts: ToneNormalizedAiToolPart[] = [];
  const files: ToneNormalizedAiFilePart[] = [];
  const sources: ToneNormalizedAiSourcePart[] = [];

  for (const part of message.parts ?? []) {
    const raw = part as Record<string, unknown>;
    const type = typeof raw.type === "string" ? raw.type : "";
    if (type === "text" && typeof raw.text === "string") {
      textParts.push(raw.text);
    } else if (type === "reasoning" && typeof raw.text === "string") {
      reasoningParts.push(raw.text);
    } else if (type === "file") {
      files.push({
        url: typeof raw.url === "string" ? raw.url : undefined,
        mediaType: typeof raw.mediaType === "string" ? raw.mediaType : undefined,
        filename: typeof raw.filename === "string" ? raw.filename : undefined,
      });
    } else if (type === "source-url") {
      sources.push({
        kind: "url",
        sourceId: typeof raw.sourceId === "string" ? raw.sourceId : undefined,
        title: typeof raw.title === "string" ? raw.title : undefined,
        url: typeof raw.url === "string" ? raw.url : undefined,
      });
    } else if (type === "source-document") {
      sources.push({
        kind: "document",
        sourceId: typeof raw.sourceId === "string" ? raw.sourceId : undefined,
        title: typeof raw.title === "string" ? raw.title : undefined,
        mediaType: typeof raw.mediaType === "string" ? raw.mediaType : undefined,
        filename: typeof raw.filename === "string" ? raw.filename : undefined,
      });
    } else if (type.startsWith("tool-") || type === "dynamic-tool") {
      toolParts.push({
        type,
        toolCallId: typeof raw.toolCallId === "string" ? raw.toolCallId : undefined,
        toolName:
          typeof raw.toolName === "string"
            ? raw.toolName
            : type.startsWith("tool-")
              ? type.slice(5)
              : undefined,
        state: typeof raw.state === "string" ? raw.state : undefined,
        input: raw.input,
        output: raw.output,
        errorText: typeof raw.errorText === "string" ? raw.errorText : undefined,
      });
    }
  }

  const content =
    textParts.length > 0
      ? textParts.join("")
      : typeof message.content === "string"
        ? message.content
        : "";

  return {
    content,
    reasoning: reasoningParts.length > 0 ? reasoningParts.join("\n") : undefined,
    toolParts: toolParts.length > 0 ? toolParts : undefined,
    files: files.length > 0 ? files : undefined,
    sources: sources.length > 0 ? sources : undefined,
  };
}

/**
 * Converts an array of Vercel AI SDK-compatible `UIMessage` objects into Tone UI-ready message
 * records suitable for `ToneChatMessage`, `ToneStreamMarkdown`, `ToneToolTrace`, and `ToneSourcesBar`.
 */
export function fromAiSdkMessages(
  messages: ReadonlyArray<ToneAiSdkUIMessage>,
): ToneNormalizedAiMessage[] {
  return messages.map((msg) => {
    const { content, reasoning, toolParts, files, sources } = extractAiSdkMessageText(msg);
    const role: ToneNormalizedAiMessage["role"] =
      msg.role === "user" ? "user" : msg.role === "system" ? "system" : "assistant";
    return {
      id: msg.id,
      role,
      content,
      ...(reasoning ? { reasoning } : {}),
      ...(toolParts ? { toolParts } : {}),
      ...(files ? { files } : {}),
      ...(sources ? { sources } : {}),
    };
  });
}

/* --- Zero-Flicker Streaming State Machine (`useAiStream`) --- */

export type ToneAiStreamStatus = "idle" | "streaming" | "done" | "error";

export interface ToneAiStreamState {
  status: ToneAiStreamStatus;
  content: string;
  reasoning: string;
  error: string | null;
  elapsedMs: number;
  tokensPerSec: number;
  isStreaming: boolean;
}

export interface UseAiStreamOptions {
  /** Initial content string (default `""`) */
  initialContent?: string;
  /** Minimum flush interval in ms; defaults to RAF (~16ms) for zero-flicker updates */
  flushIntervalMs?: number;
  onChunk?: (chunk: string, fullContent: string) => void;
  onComplete?: (fullContent: string) => void;
  onError?: (error: Error) => void;
}

export interface UseAiStreamReturn extends ToneAiStreamState {
  start: (initialContent?: string) => AbortSignal;
  push: (delta: string) => void;
  pushReasoning: (delta: string) => void;
  complete: () => void;
  fail: (err: unknown) => void;
  abort: () => void;
  reset: () => void;
  consume: (source: AsyncIterable<string>) => Promise<string>;
}

/**
 * Zero-flicker streaming state machine hook with RAF-coalesced delta flushing,
 * abort lifecycle, reasoning channel, and real-time throughput estimation.
 */
export function useAiStream(options: UseAiStreamOptions = {}): UseAiStreamReturn {
  const { initialContent = "", flushIntervalMs, onChunk, onComplete, onError } = options;

  const [status, setStatus] = React.useState<ToneAiStreamStatus>("idle");
  const [content, setContent] = React.useState<string>(initialContent);
  const [reasoning, setReasoning] = React.useState<string>("");
  const [error, setError] = React.useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = React.useState<number>(0);
  const [tokensPerSec, setTokensPerSec] = React.useState<number>(0);

  const contentRef = React.useRef<string>(initialContent);
  const reasoningRef = React.useRef<string>("");
  const startedAtRef = React.useRef<number>(0);
  const frameRef = React.useRef<number | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);

  const callbacksRef = React.useRef({ onChunk, onComplete, onError });
  callbacksRef.current = { onChunk, onComplete, onError };

  const cancelScheduledFlush = React.useCallback(() => {
    if (frameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const flushNow = React.useCallback(() => {
    cancelScheduledFlush();
    const nextContent = contentRef.current;
    const nextReasoning = reasoningRef.current;
    setContent(nextContent);
    setReasoning(nextReasoning);
    if (startedAtRef.current > 0) {
      const elapsed = Math.max(1, Date.now() - startedAtRef.current);
      setElapsedMs(elapsed);
      const approxTokens = Math.max(1, Math.round((nextContent.length + nextReasoning.length) / 4));
      setTokensPerSec(Math.round((approxTokens / elapsed) * 1000));
    }
  }, [cancelScheduledFlush]);

  const scheduleFlush = React.useCallback(() => {
    if (flushIntervalMs !== undefined && flushIntervalMs > 0) {
      if (timerRef.current !== null) return;
      timerRef.current = setTimeout(flushNow, flushIntervalMs);
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      if (frameRef.current !== null) return;
      frameRef.current = requestAnimationFrame(flushNow);
      return;
    }
    flushNow();
  }, [flushIntervalMs, flushNow]);

  React.useEffect(() => {
    return () => {
      cancelScheduledFlush();
      abortRef.current?.abort();
    };
  }, [cancelScheduledFlush]);

  const start = React.useCallback(
    (seed = "") => {
      cancelScheduledFlush();
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      contentRef.current = seed;
      reasoningRef.current = "";
      startedAtRef.current = Date.now();
      setContent(seed);
      setReasoning("");
      setError(null);
      setElapsedMs(0);
      setTokensPerSec(0);
      setStatus("streaming");
      return ctrl.signal;
    },
    [cancelScheduledFlush],
  );

  const push = React.useCallback(
    (delta: string) => {
      if (!delta) return;
      contentRef.current += delta;
      callbacksRef.current.onChunk?.(delta, contentRef.current);
      scheduleFlush();
    },
    [scheduleFlush],
  );

  const pushReasoning = React.useCallback(
    (delta: string) => {
      if (!delta) return;
      reasoningRef.current += delta;
      scheduleFlush();
    },
    [scheduleFlush],
  );

  const complete = React.useCallback(() => {
    flushNow();
    setStatus("done");
    callbacksRef.current.onComplete?.(contentRef.current);
  }, [flushNow]);

  const fail = React.useCallback(
    (err: unknown) => {
      flushNow();
      const errorObj = err instanceof Error ? err : new Error(String(err));
      setError(errorObj.message);
      setStatus("error");
      callbacksRef.current.onError?.(errorObj);
    },
    [flushNow],
  );

  const abort = React.useCallback(() => {
    abortRef.current?.abort();
    flushNow();
    setStatus((prev) => (prev === "streaming" ? "done" : prev));
  }, [flushNow]);

  const reset = React.useCallback(() => {
    cancelScheduledFlush();
    abortRef.current?.abort();
    contentRef.current = "";
    reasoningRef.current = "";
    startedAtRef.current = 0;
    setContent("");
    setReasoning("");
    setError(null);
    setElapsedMs(0);
    setTokensPerSec(0);
    setStatus("idle");
  }, [cancelScheduledFlush]);

  const consume = React.useCallback(
    async (source: AsyncIterable<string>) => {
      const signal = start("");
      try {
        for await (const chunk of source) {
          if (signal.aborted) break;
          push(chunk);
        }
        if (!signal.aborted) complete();
        return contentRef.current;
      } catch (err) {
        if (!signal.aborted) fail(err);
        throw err;
      }
    },
    [start, push, complete, fail],
  );

  return {
    status,
    content,
    reasoning,
    error,
    elapsedMs,
    tokensPerSec,
    isStreaming: status === "streaming",
    start,
    push,
    pushReasoning,
    complete,
    fail,
    abort,
    reset,
    consume,
  };
}

/* --- Zero-Dep Tone AI Chat Hook (`useToneAiChat`) --- */

export type ToneAiChatStatus = "ready" | "submitted" | "streaming" | "error";

export interface UseToneAiChatOptions<UI_MESSAGE extends ToneAiSdkUIMessage = ToneAiSdkUIMessage> {
  initialMessages?: ReadonlyArray<UI_MESSAGE>;
  onSend?: (
    text: string,
    helpers: {
      signal: AbortSignal;
      appendDelta: (delta: string) => void;
      appendReasoning: (delta: string) => void;
    },
  ) => Promise<void> | void;
}

/**
 * Lightweight zero-dependency Tone UI chat hook that mirrors Tone UI's `useToneAiChat`
 * contract (`toneMessages`, `isStreaming`, `status`, `sendMessage`, `stop`).
 */
export function useToneAiChat<UI_MESSAGE extends ToneAiSdkUIMessage = ToneAiSdkUIMessage>(
  options: UseToneAiChatOptions<UI_MESSAGE> = {},
) {
  const [messages, setMessages] = React.useState<UI_MESSAGE[]>(() => [
    ...(options.initialMessages ?? []),
  ]);
  const [status, setStatus] = React.useState<ToneAiChatStatus>("ready");
  const [error, setError] = React.useState<Error | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const onSendRef = React.useRef(options.onSend);
  onSendRef.current = options.onSend;

  const toneMessages = React.useMemo(() => fromAiSdkMessages(messages), [messages]);

  const stop = React.useCallback(() => {
    abortRef.current?.abort();
    setStatus("ready");
  }, []);

  const reset = React.useCallback(() => {
    abortRef.current?.abort();
    setMessages([]);
    setError(null);
    setStatus("ready");
  }, []);

  const sendMessage = React.useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const userId = `u-${Date.now()}`;
    const assistantId = `a-${Date.now() + 1}`;

    const userMsg = {
      id: userId,
      role: "user",
      parts: [{ type: "text", text: trimmed }],
    } as unknown as UI_MESSAGE;

    const assistantMsg = {
      id: assistantId,
      role: "assistant",
      parts: [{ type: "text", text: "" }],
    } as unknown as UI_MESSAGE;

    setError(null);
    setStatus("submitted");
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    const appendPart = (partType: "text" | "reasoning", delta: string) => {
      if (!delta || ctrl.signal.aborted) return;
      setStatus("streaming");
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== assistantId) return m;
          const parts = [...(m.parts ?? [])];
          const existingIdx = parts.findIndex((p) => p.type === partType);
          if (existingIdx >= 0) {
            const cur = parts[existingIdx]!;
            parts[existingIdx] = { ...cur, text: `${cur.text ?? ""}${delta}` };
          } else {
            parts.push({ type: partType, text: delta });
          }
          return { ...m, parts };
        }),
      );
    };

    try {
      await onSendRef.current?.(trimmed, {
        signal: ctrl.signal,
        appendDelta: (delta) => appendPart("text", delta),
        appendReasoning: (delta) => appendPart("reasoning", delta),
      });
      if (!ctrl.signal.aborted) {
        setStatus("ready");
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setError(err instanceof Error ? err : new Error(String(err)));
        setStatus("error");
      }
    }
  }, []);

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  return {
    messages,
    toneMessages,
    status,
    error,
    isStreaming: status === "streaming" || status === "submitted",
    setMessages,
    sendMessage,
    stop,
    reset,
  };
}
