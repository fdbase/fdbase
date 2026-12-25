import { act, fireEvent, render, screen } from "@testing-library/react";
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from "lexical";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { convertToMarkdownSpy, extractHeadingsSpy } = vi.hoisted(() => ({
  convertToMarkdownSpy: vi.fn(),
  extractHeadingsSpy: vi.fn(),
}));

vi.mock("@lexical/markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lexical/markdown")>();
  return {
    ...actual,
    $convertToMarkdownString: (
      ...args: Parameters<typeof actual.$convertToMarkdownString>
    ): string => {
      convertToMarkdownSpy();
      return actual.$convertToMarkdownString(...args);
    },
  };
});

vi.mock("@/components/spaces/wiki-nodes-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/spaces/wiki-nodes-core")>();
  return {
    ...actual,
    extractMarkdownHeadings: (
      ...args: Parameters<typeof actual.extractMarkdownHeadings>
    ): ReturnType<typeof actual.extractMarkdownHeadings> => {
      extractHeadingsSpy(...args);
      return actual.extractMarkdownHeadings(...args);
    },
  };
});

import {
  WIKI_MARKDOWN_SYNC_DEBOUNCE_MS,
  WIKI_TOC_DEBOUNCE_MS,
  WikiEditorShell,
} from "@/components/spaces/WikiEditorShell";
import { I18nProvider } from "@/lib/i18n";

function getMountedLexicalEditor(): LexicalEditor {
  const editable = document.querySelector<HTMLElement>('[contenteditable="true"]');
  if (!editable) {
    throw new Error("Expected Lexical ContentEditable element to be mounted");
  }
  const editor = (editable as unknown as { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) {
    throw new Error("Expected __lexicalEditor instance on ContentEditable element");
  }
  return editor;
}

function appendVisualParagraph(editor: LexicalEditor, text: string): void {
  act(() => {
    editor.update(
      () => {
        const root = $getRoot();
        const p = $createParagraphNode();
        p.append($createTextNode(text));
        root.append(p);
      },
      { discrete: true },
    );
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("WikiEditorShell debounced serialization, TOC scanning, and lossless flush", () => {
  it("debounces rapid Visual-mode edits so full markdown serialization and TOC scanning do not run per keystroke", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.useFakeTimers();

    const onChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState("# Initial Title\n\nBody");
      return (
        <I18nProvider>
          <WikiEditorShell
            spaceSlug="eng"
            relPath="guides/perf.md"
            value={val}
            onChange={(next) => {
              onChange(next);
              setVal(next);
            }}
            onSave={async () => {}}
            isDirty={val !== "# Initial Title\n\nBody"}
            saving={false}
          />
        </I18nProvider>
      );
    }

    render(<Harness />);
    const editor = getMountedLexicalEditor();

    // Baseline after initial mount: TOC extracted once, zero serialization yet.
    expect(convertToMarkdownSpy).toHaveBeenCalledTimes(0);
    const initialTocCalls = extractHeadingsSpy.mock.calls.length;
    expect(initialTocCalls).toBe(1);

    // Simulate 8 rapid keystrokes/edits within the debounce window.
    for (let i = 1; i <= 8; i += 1) {
      appendVisualParagraph(editor, `Line ${i}`);
      act(() => {
        vi.advanceTimersByTime(30);
      });
    }

    // Must NOT serialize or re-scan TOC on every keystroke.
    expect(convertToMarkdownSpy).toHaveBeenCalledTimes(0);
    expect(onChange).toHaveBeenCalledTimes(0);
    expect(extractHeadingsSpy).toHaveBeenCalledTimes(initialTocCalls);

    // After the debounce window elapses, exactly 1 serialization + 1 TOC scan run with all 8 lines.
    act(() => {
      vi.advanceTimersByTime(WIKI_MARKDOWN_SYNC_DEBOUNCE_MS);
    });

    expect(convertToMarkdownSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    const emitted = onChange.mock.calls[0]?.[0] as string;
    expect(emitted).toContain("Line 1");
    expect(emitted).toContain("Line 8");
    expect(extractHeadingsSpy).toHaveBeenCalledTimes(initialTocCalls + 1);
  });

  it("synchronously flushes pending Visual edits when switching to Source mode without losing characters", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.useFakeTimers();

    const onChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState("# Spec\n\nStart");
      return (
        <I18nProvider>
          <WikiEditorShell
            spaceSlug="eng"
            relPath="guides/mode-switch.md"
            value={val}
            onChange={(next) => {
              onChange(next);
              setVal(next);
            }}
            onSave={async () => {}}
            isDirty={val !== "# Spec\n\nStart"}
            saving={false}
          />
        </I18nProvider>
      );
    }

    render(<Harness />);
    const editor = getMountedLexicalEditor();

    appendVisualParagraph(editor, "Unsynced before mode switch");
    expect(onChange).toHaveBeenCalledTimes(0);

    // Switch Visual -> Source immediately (0ms elapsed).
    const sourceBtn = screen.getByRole("radio", { name: "Source" });
    fireEvent.click(sourceBtn);

    expect(onChange).toHaveBeenCalledTimes(1);
    const textarea = screen.getByRole("textbox");
    expect((textarea as HTMLTextAreaElement).value).toContain("Unsynced before mode switch");

    // Advancing timers afterwards must NOT emit duplicate stale updates.
    act(() => {
      vi.advanceTimersByTime(WIKI_MARKDOWN_SYNC_DEBOUNCE_MS * 2);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("flushes pending Visual edits synchronously before Cmd/Ctrl+S save and respects IME composition", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.useFakeTimers();

    const savedPayloads: string[] = [];
    const onChange = vi.fn();

    function Harness() {
      const initial = "# Draft";
      const [val, setVal] = useState(initial);
      const latestRef = useRef(initial);
      return (
        <I18nProvider>
          <WikiEditorShell
            spaceSlug="eng"
            relPath="guides/save.md"
            value={val}
            onChange={(next) => {
              latestRef.current = next;
              onChange(next);
              setVal(next);
            }}
            onSave={async () => {
              savedPayloads.push(latestRef.current);
            }}
            isDirty={val !== initial}
            saving={false}
          />
        </I18nProvider>
      );
    }

    render(<Harness />);
    const editor = getMountedLexicalEditor();

    appendVisualParagraph(editor, "Saved via Cmd+S immediately");
    expect(onChange).toHaveBeenCalledTimes(0);

    // IME-composing Cmd+S must be ignored.
    const editable = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
    fireEvent.keyDown(editable, { key: "s", metaKey: true, isComposing: true });
    expect(savedPayloads).toHaveLength(0);

    // Real Cmd+S flushes synchronously and triggers onSave with the latest content even though isDirty was false.
    fireEvent.keyDown(editable, { key: "s", metaKey: true });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(savedPayloads).toHaveLength(1);
    expect(savedPayloads[0]).toContain("Saved via Cmd+S immediately");
  });

  it("flushes pending Visual edits synchronously on blur and on unmount without leaking timers", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.useFakeTimers();

    const onChange = vi.fn();
    const { unmount } = render(
      <I18nProvider>
        <div>
          <button type="button">Outside Focus Target</button>
          <WikiEditorShell
            spaceSlug="eng"
            relPath="guides/blur-unmount.md"
            value="# Blur Test"
            onChange={onChange}
            onSave={async () => {}}
            isDirty={false}
            saving={false}
          />
        </div>
      </I18nProvider>,
    );

    const editor = getMountedLexicalEditor();
    const editable = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
    const outsideBtn = screen.getByRole("button", { name: "Outside Focus Target" });

    // 1. Blur flush
    appendVisualParagraph(editor, "Flushed on blur");
    expect(onChange).toHaveBeenCalledTimes(0);
    fireEvent.blur(editable, { relatedTarget: outsideBtn });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toContain("Flushed on blur");

    // 2. Unmount flush
    appendVisualParagraph(editor, "Flushed on unmount");
    expect(onChange).toHaveBeenCalledTimes(1);
    unmount();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]?.[0]).toContain("Flushed on unmount");

    // Advancing timers after unmount must not trigger extra callbacks.
    act(() => {
      vi.advanceTimersByTime(WIKI_MARKDOWN_SYNC_DEBOUNCE_MS * 2);
    });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("defers Visual serialization while IME composition is active and flushes after compositionend", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.useFakeTimers();

    const onChange = vi.fn();
    render(
      <I18nProvider>
        <WikiEditorShell
          spaceSlug="eng"
          relPath="guides/ime.md"
          value="# IME"
          onChange={onChange}
          onSave={async () => {}}
          isDirty={false}
          saving={false}
        />
      </I18nProvider>,
    );

    const editor = getMountedLexicalEditor();
    const editable = document.querySelector<HTMLElement>('[contenteditable="true"]')!;

    fireEvent.compositionStart(editable);
    appendVisualParagraph(editor, "中文输入中");

    act(() => {
      vi.advanceTimersByTime(WIKI_MARKDOWN_SYNC_DEBOUNCE_MS * 2);
    });
    expect(onChange).toHaveBeenCalledTimes(0);

    fireEvent.compositionEnd(editable);
    act(() => {
      vi.advanceTimersByTime(WIKI_MARKDOWN_SYNC_DEBOUNCE_MS);
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toContain("中文输入中");
  });

  it("debounces TOC heading extraction during rapid Source-mode typing", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.useFakeTimers();

    function Harness() {
      const [val, setVal] = useState("# Root");
      return (
        <I18nProvider>
          <WikiEditorShell
            spaceSlug="eng"
            relPath="guides/source-toc.md"
            value={val}
            onChange={setVal}
            onSave={async () => {}}
            isDirty={val !== "# Root"}
            saving={false}
          />
        </I18nProvider>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("radio", { name: "Source" }));
    const textarea = screen.getByRole("textbox");

    const beforeTypingCalls = extractHeadingsSpy.mock.calls.length;

    for (let i = 1; i <= 5; i += 1) {
      fireEvent.change(textarea, { target: { value: `# Root\n\n## Heading ${i}` } });
      act(() => {
        vi.advanceTimersByTime(40);
      });
    }

    // Must not re-scan headings on each keystroke.
    expect(extractHeadingsSpy).toHaveBeenCalledTimes(beforeTypingCalls);

    act(() => {
      vi.advanceTimersByTime(WIKI_TOC_DEBOUNCE_MS);
    });

    expect(extractHeadingsSpy).toHaveBeenCalledTimes(beforeTypingCalls + 1);
    expect(screen.getByRole("button", { name: "Heading 5" })).toBeTruthy();
  });
});
