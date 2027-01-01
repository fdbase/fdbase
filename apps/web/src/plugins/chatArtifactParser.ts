import type {
  DeclarativeCardAction,
  DeclarativeCardBadge,
  DeclarativeCardMetric,
  DeclarativeCardRow,
  DeclarativeCardSpec,
  DeclarativeTone,
  UiSlot,
} from './types';

export type ChatArtifactSegment =
  | { type: 'markdown'; content: string }
  | { type: 'card'; spec: DeclarativeCardSpec };

const VALID_TONES: ReadonlySet<DeclarativeTone> = new Set([
  'neutral',
  'attention',
  'danger',
  'ok',
]);

const VALID_INTENTS: ReadonlySet<DeclarativeCardAction['intent']> = new Set([
  'primary',
  'secondary',
  'hitl_write',
]);

const VALID_SLOTS: ReadonlySet<UiSlot> = new Set([
  'context_action',
  'file_renderer',
  'table_view',
  'chat_artifact',
  'inspector',
  'standalone_page',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function parseBadges(raw: unknown): DeclarativeCardBadge[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: DeclarativeCardBadge[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const label = asNonEmptyString(item.label);
    if (!label) continue;
    const rawTone = typeof item.tone === 'string' ? item.tone : undefined;
    const tone =
      rawTone && VALID_TONES.has(rawTone as DeclarativeTone)
        ? (rawTone as DeclarativeTone)
        : undefined;
    result.push({
      label,
      tone,
      mono: typeof item.mono === 'boolean' ? item.mono : undefined,
    });
  }
  return result.length > 0 ? result : undefined;
}

function parseMetrics(raw: unknown): DeclarativeCardMetric[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: DeclarativeCardMetric[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const label = asNonEmptyString(item.label);
    const value =
      typeof item.value === 'string' || typeof item.value === 'number'
        ? String(item.value)
        : undefined;
    if (!label || value === undefined) continue;
    result.push({
      label,
      value,
      hint: asNonEmptyString(item.hint),
    });
  }
  return result.length > 0 ? result : undefined;
}

function parseRows(raw: unknown): DeclarativeCardRow[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: DeclarativeCardRow[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const label = asNonEmptyString(item.label);
    const value =
      typeof item.value === 'string' || typeof item.value === 'number'
        ? String(item.value)
        : undefined;
    if (!label || value === undefined) continue;
    result.push({
      label,
      value,
      mono: typeof item.mono === 'boolean' ? item.mono : undefined,
    });
  }
  return result.length > 0 ? result : undefined;
}

function parseActions(raw: unknown): DeclarativeCardAction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: DeclarativeCardAction[] = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx];
    if (!isRecord(item)) continue;
    const label = asNonEmptyString(item.label);
    if (!label) continue;
    const id = asNonEmptyString(item.id) ?? `action-${idx}`;
    const rawIntent = typeof item.intent === 'string' ? item.intent : undefined;
    const intent: DeclarativeCardAction['intent'] =
      rawIntent &&
      VALID_INTENTS.has(rawIntent as DeclarativeCardAction['intent'])
        ? (rawIntent as DeclarativeCardAction['intent'])
        : 'secondary';
    result.push({
      id,
      label,
      intent,
      payload: isRecord(item.payload) ? item.payload : undefined,
    });
  }
  return result.length > 0 ? result : undefined;
}

function tryParseCardSpec(
  code: string,
  language: string,
  fallbackIndex: number,
): DeclarativeCardSpec | null {
  const normalizedLang = language.trim().toLowerCase();
  const isExplicitCardFence = normalizedLang === 'fdbase-card';
  const isJsonFence = normalizedLang === 'json' || normalizedLang === '';
  if (!isExplicitCardFence && !isJsonFence) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(code);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;

  const schema = asNonEmptyString(parsed.schema);
  if (!isExplicitCardFence && schema !== 'fdbase.ui.card/v1') {
    return null;
  }
  if (schema && schema !== 'fdbase.ui.card/v1') {
    return null;
  }

  const title = asNonEmptyString(parsed.title);
  if (!title) return null;

  const rawSlot = typeof parsed.slot === 'string' ? parsed.slot : undefined;
  const slot: UiSlot =
    rawSlot && VALID_SLOTS.has(rawSlot as UiSlot)
      ? (rawSlot as UiSlot)
      : 'chat_artifact';

  const pluginId =
    asNonEmptyString(parsed.pluginId) ??
    asNonEmptyString(parsed.plugin_id) ??
    'ext.chat-artifact';

  const sourceUri =
    asNonEmptyString(parsed.sourceUri) ?? asNonEmptyString(parsed.source_uri);

  return {
    id: asNonEmptyString(parsed.id) ?? `chat-card-${fallbackIndex}`,
    pluginId,
    slot,
    title,
    subtitle: asNonEmptyString(parsed.subtitle),
    sourceUri,
    badges: parseBadges(parsed.badges),
    metrics: parseMetrics(parsed.metrics),
    rows: parseRows(parsed.rows),
    actions: parseActions(parsed.actions),
  };
}

interface ParsedFenceOpen {
  readonly char: '`' | '~';
  readonly len: number;
  readonly info: string;
}

function matchArtifactOpenFence(line: string): ParsedFenceOpen | null {
  const match = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const char = match[1][0] as '`' | '~';
  const info = match[2] ?? '';
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null;
  return { char, len: match[1].length, info: info.trim() };
}

function isArtifactClosingFence(
  line: string,
  char: '`' | '~',
  minLen: number,
): boolean {
  const match = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  return match[1][0] === char && match[1].length >= minLen;
}

/**
 * Splits a Markdown string into alternating regular Markdown segments and
 * typed `fdbase.ui.card/v1` declarative artifact card segments.
 *
 * Tracks CommonMark 3+/4+ backtick and `~~~` tilde fences atomically so
 * nested teaching examples (e.g. ````markdown containing ```fdbase-card)
 * are preserved verbatim as Markdown code instead of being rendered as cards.
 */
export function parseChatArtifacts(raw: string): ChatArtifactSegment[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const segments: ChatArtifactSegment[] = [];
  const markdownBuffer: string[] = [];
  let cardCount = 0;

  const flushMarkdown = () => {
    const text = markdownBuffer.join('\n');
    markdownBuffer.length = 0;
    if (text.trim().length > 0) {
      segments.push({ type: 'markdown', content: text });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const openFence = matchArtifactOpenFence(line);
    if (!openFence) {
      markdownBuffer.push(line);
      i += 1;
      continue;
    }

    const blockStart = i;
    const codeLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (isArtifactClosingFence(lines[i], openFence.char, openFence.len)) {
        closed = true;
        i += 1;
        break;
      }
      codeLines.push(lines[i]);
      i += 1;
    }

    const isTopLevelCardFence =
      closed &&
      openFence.char === '`' &&
      openFence.len === 3 &&
      /^[A-Za-z0-9_.+-]*$/.test(openFence.info);

    if (isTopLevelCardFence) {
      const spec = tryParseCardSpec(
        codeLines.join('\n'),
        openFence.info,
        cardCount,
      );
      if (spec) {
        flushMarkdown();
        segments.push({ type: 'card', spec });
        cardCount += 1;
        continue;
      }
    }

    // Not a valid closed card block (or an outer 4+ backtick / ~~~ wrapper): preserve verbatim in Markdown.
    for (let j = blockStart; j < i; j += 1) {
      markdownBuffer.push(lines[j]);
    }
  }

  flushMarkdown();
  return segments;
}
