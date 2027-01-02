import type { ToneIRBlock, ToneIRDocument, ToneIRValidationIssue, ToneIRValidationResult } from './types';

export const TONE_IR_MAX_BLOCK_DEPTH = 16;
export const TONE_IR_MAX_BLOCK_COUNT = 200;
export const TONE_IR_MAX_RAW_BYTES = 524_288;

const ALLOWED_SCHEMAS = new Set(['tone.blocks/v1', 'tone.blocks/v2']);
const ALLOWED_BLOCKS = new Set([
  'AppPage', 'SplitMasterDetail', 'TabsContainer', 'PropertyDrawer', 'MetricStrip', 'ChartBlock',
  'DataGridBlock', 'KanbanBlock', 'FilterBarBlock', 'FormBlock', 'DiffReviewBlock',
  'ApprovalActionCard', 'ExportDocButton', 'RunAgentButton',
  'ThinkingStreamBlock', 'QuestionCardBlock', 'VisualContextBlock', 'BranchNavigatorBlock',
]);
const ALLOWED_CHARTS = new Set([
  'LineArea', 'Bar', 'Combo', 'Donut', 'Funnel', 'Heatmap', 'MatrixHeatmap', 'RadialGauge', 'BreakdownBar',
]);
const ALLOWED_INPUT_MODES = new Set(['single_select', 'multi_select', 'scale', 'rank', 'short_text']);
const ALLOWED_CONTEXT_KINDS = new Set(['table', 'code', 'quote', 'diff']);
const ALLOWED_THINKING_STATUSES = new Set(['streaming', 'done']);
const ALLOWED_PAPER_SIZES = new Set(['A4', 'Letter']);

const FIELD_KEY_RE = /^fld_[a-zA-Z0-9_]{1,60}$/;
const ONTOLOGY_URI_RE = /^ontology:\/\/(?:[a-z0-9][a-z0-9_-]{0,63}\/)?[a-z][a-z0-9_-]{0,63}\/[a-z][a-z0-9_-]{0,63}$/;
const ACTION_URI_RE = /^action:\/\/[a-z][a-z0-9_]{0,63}\/[a-z][a-z0-9_]{0,63}$/;
const EMIT_EVENT_RE = /^[a-z][a-z0-9._-]{1,95}$/;
const XSS_RE = /<\s*\/?\s*(script|svg|iframe|object|embed|style|math|link|meta)\b|(javascript|vbscript)\s*:|data\s*:\s*(text\/html|image\/svg\+xml|application\/xhtml\+xml)|(^|[\s"'`<>/;])on[a-z]{2,20}\s*=|\bsrcdoc\s*=|\bexpression\s*\(/i;

function walkRaw(val: unknown, path: string, depth: number, issues: ToneIRValidationIssue[]): void {
  if (depth > TONE_IR_MAX_BLOCK_DEPTH + 8) {
    issues.push({ path, code: 'max_depth_exceeded', message: 'JSON nesting depth exceeded' });
    return;
  }
  if (typeof val === 'string') {
    if (XSS_RE.test(val)) issues.push({ path, code: 'xss_payload', message: 'XSS payload detected' });
    return;
  }
  if (Array.isArray(val)) {
    val.forEach((item, idx) => walkRaw(item, `${path}[${idx}]`, depth + 1, issues));
    return;
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const p = `${path}.${k}`;
      if (XSS_RE.test(k)) issues.push({ path: p, code: 'xss_key', message: 'XSS in object key' });
      if (typeof v === 'string') {
        if (k === 'field_key' && !FIELD_KEY_RE.test(v)) issues.push({ path: p, code: 'invalid_field_key', message: v });
        else if (k === 'ontology_uri' && (v.includes('..') || !ONTOLOGY_URI_RE.test(v))) issues.push({ path: p, code: 'invalid_ontology_uri', message: v });
        else if (k === 'action_uri' && (v.includes('..') || !ACTION_URI_RE.test(v))) issues.push({ path: p, code: 'invalid_action_uri', message: v });
        else if (k === 'emit_event' && !EMIT_EVENT_RE.test(v)) issues.push({ path: p, code: 'invalid_emit_event', message: v });
        else if (k === 'paper_size' && !ALLOWED_PAPER_SIZES.has(v)) issues.push({ path: p, code: 'invalid_paper_size', message: v });
      }
      walkRaw(v, p, depth + 1, issues);
    }
  }
}

export function validateToneIRDocument(input: unknown): ToneIRValidationResult {
  const issues: ToneIRValidationIssue[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, issues: [{ path: '$', code: 'invalid_root', message: 'Expected object' }], blockCount: 0, maxDepth: 0 };
  }
  if (new TextEncoder().encode(JSON.stringify(input)).length > TONE_IR_MAX_RAW_BYTES) {
    return { valid: false, issues: [{ path: '$', code: 'max_raw_bytes_exceeded', message: 'Exceeds 512 KiB' }], blockCount: 0, maxDepth: 0 };
  }
  walkRaw(input, '$', 1, issues);
  const doc = input as Partial<ToneIRDocument>;
  if (!doc.schema_version || !ALLOWED_SCHEMAS.has(doc.schema_version)) {
    issues.push({ path: 'schema_version', code: 'invalid_schema_version', message: String(doc.schema_version) });
  }
  const tops: ToneIRBlock[] = [...(doc.root ? [doc.root] : []), ...(Array.isArray(doc.blocks) ? doc.blocks : [])];
  if (tops.length === 0) issues.push({ path: 'root', code: 'empty_document', message: 'No blocks' });

  let blockCount = 0;
  let maxDepth = 0;
  const walkBlock = (b: ToneIRBlock, path: string, depth: number): void => {
    blockCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    if (depth > TONE_IR_MAX_BLOCK_DEPTH) { issues.push({ path, code: 'max_depth_exceeded', message: 'Depth exceeded' }); return; }
    if (blockCount > TONE_IR_MAX_BLOCK_COUNT) { issues.push({ path, code: 'max_block_count_exceeded', message: 'Count exceeded' }); return; }
    if (!b.type || !ALLOWED_BLOCKS.has(b.type)) issues.push({ path: `${path}.type`, code: 'disallowed_block_type', message: String(b.type) });
    if (b.type === 'ChartBlock' && !ALLOWED_CHARTS.has(b.chart?.chart_type ?? '')) {
      issues.push({ path: `${path}.chart.chart_type`, code: 'unsupported_chart_type', message: String(b.chart?.chart_type) });
    }
    const p = b.props ?? {};
    if (b.type === 'QuestionCardBlock' && typeof p.input_mode === 'string' && !ALLOWED_INPUT_MODES.has(p.input_mode)) {
      issues.push({ path: `${path}.props.input_mode`, code: 'invalid_input_mode', message: p.input_mode });
    }
    if (b.type === 'VisualContextBlock' && typeof p.context_kind === 'string' && !ALLOWED_CONTEXT_KINDS.has(p.context_kind)) {
      issues.push({ path: `${path}.props.context_kind`, code: 'invalid_context_kind', message: p.context_kind });
    }
    if (b.type === 'ThinkingStreamBlock' && typeof p.status === 'string' && !ALLOWED_THINKING_STATUSES.has(p.status)) {
      issues.push({ path: `${path}.props.status`, code: 'invalid_thinking_status', message: p.status });
    }
    if (Array.isArray(b.children)) b.children.forEach((c, idx) => walkBlock(c, `${path}.children[${idx}]`, depth + 1));
  };
  tops.forEach((b, idx) => walkBlock(b, doc.root && idx === 0 ? 'root' : `blocks[${idx}]`, 1));
  return { valid: issues.length === 0, issues, blockCount, maxDepth };
}
