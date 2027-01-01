import { expect, test } from "nsh/test";
import {
  applyDictationWords,
  applyManualEdit,
  beginDictation,
  commitDictation,
  composeDictatedText,
  createDictatedText,
  discardDictation,
} from "./ToneDictationBar";

test("DictatedText preserves concurrent manual typing without overwriting head or tail", () => {
  const initial = createDictatedText("会议纪要：", 0);
  let state = beginDictation(initial.head, initial.generation, 1);

  // First partial transcript arrives.
  state = applyDictationWords(state, "今天讨论", 1);
  expect(composeDictatedText(state)).toBe("会议纪要：今天讨论");

  // User types concurrently at the end while dictation is still live.
  state = applyManualEdit(state, "会议纪要：今天讨论（补充：明天评审）");
  expect(state.head).toBe("会议纪要：");
  expect(state.words).toBe("今天讨论");
  expect(state.tail).toBe("（补充：明天评审）");

  // Subsequent speech refinement updates ONLY `words`, leaving user's manual `tail` intact.
  state = applyDictationWords(state, "今天讨论发布计划", 1);
  expect(composeDictatedText(state)).toBe("会议纪要：今天讨论发布计划（补充：明天评审）");
});

test("DictatedText X discard/undo restores original draft and concurrent manual edits", () => {
  let state = beginDictation("原草稿 ", 2, 3);
  state = applyDictationWords(state, "这是一段误识别的语音", 3);
  state = applyManualEdit(state, "原草稿 这是一段误识别的语音 #todo");

  const { nextState, restoredText } = discardDictation(state);
  expect(restoredText).toBe("原草稿  #todo");
  expect(nextState.active).toBe(false);
  expect(nextState.words).toBe("");
  expect(nextState.generation).toBe(4);
});

test("DictatedText generation guard rejects stale async dictation callbacks", () => {
  let state = beginDictation("Alpha ", 0, 1);
  state = applyDictationWords(state, "first", 1);
  expect(composeDictatedText(state)).toBe("Alpha first");

  // Discard/commit increments generation to 2 and deactivates dictation.
  const { nextState: afterDiscard } = discardDictation(state);
  const ignoredAfterDiscard = applyDictationWords(afterDiscard, "late ghost words", 1);
  expect(composeDictatedText(ignoredAfterDiscard)).toBe("Alpha ");

  // Starting a fresh session (generation 3) also ignores stale generation 1 or 2 callbacks.
  let fresh = beginDictation("Beta ", afterDiscard.generation, 3);
  fresh = applyDictationWords(fresh, "stale from gen 1", 1);
  expect(composeDictatedText(fresh)).toBe("Beta ");

  fresh = applyDictationWords(fresh, "fresh gen 3", 3);
  expect(composeDictatedText(fresh)).toBe("Beta fresh gen 3");

  const { nextState: committed, finalText } = commitDictation(fresh);
  expect(finalText).toBe("Beta fresh gen 3");
  expect(committed.active).toBe(false);
  expect(committed.generation).toBe(4);
});
