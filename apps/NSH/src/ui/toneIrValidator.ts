export interface NshToneIRAction {
  action_uri?: string;
  target?: string;
  emit_event?: string;
  requires_approval?: boolean;
  approval_id?: string;
  params?: Record<string, unknown>;
  submit_label?: string;
  format?: string;
  paper_size?: string;
}

export interface NshToneIRBlock {
  id?: string;
  type: string;
  title?: string;
  description?: string;
  riskLevel?: string;
  scope?: string[];
  binding?: { metrics?: Array<{ field_key: string; aggregate: string; label: string }> };
  chart?: { chart_type: string; data?: Array<{ label: string; value: number }> };
  action?: NshToneIRAction;
  items?: Array<Record<string, unknown>>;
  columns?: Array<{ field_key: string; label: string }>;
  rows?: unknown[][];
  props?: Record<string, unknown>;
  children?: NshToneIRBlock[];
}

export interface NshToneIRDocument {
  schema_version: string;
  title?: string;
  description?: string;
  root?: NshToneIRBlock;
  blocks?: NshToneIRBlock[];
}

export interface NshToneIRValidationResult { valid: boolean; errorCode?: string; }

const ALLOWED_SCHEMAS = new Set(["tone.blocks/v1", "tone.blocks/v2"]);
const ALLOWED_BLOCKS = new Set([
  "AppPage", "SplitMasterDetail", "TabsContainer", "PropertyDrawer", "MetricStrip", "ChartBlock",
  "DataGridBlock", "KanbanBlock", "FilterBarBlock", "FormBlock", "DiffReviewBlock",
  "ApprovalActionCard", "ExportDocButton", "RunAgentButton",
  "ThinkingStreamBlock", "QuestionCardBlock", "VisualContextBlock", "BranchNavigatorBlock",
]);
const ALLOWED_MODES = new Set(["single_select", "multi_select", "scale", "rank", "short_text"]);
const ALLOWED_PAPERS = new Set(["A4", "Letter"]);
const ACTION_URI_RE = /^action:\/\/[a-z][a-z0-9_]{0,63}\/[a-z][a-z0-9_]{0,63}$/;
const EMIT_EVENT_RE = /^[a-z][a-z0-9._-]{1,95}$/;
const XSS_RE = /<\s*\/?\s*(script|svg|iframe|object|embed|style|math|link|meta)\b|(javascript|vbscript)\s*:|data\s*:\s*(text\/html|image\/svg\+xml)|\bsrcdoc\s*=|(^|[\s"'`<>/;])on[a-z]{2,20}\s*=/i;

function scanRaw(val: unknown, depth: number): string | null {
  if (depth > 24) return "max_depth_exceeded";
  if (typeof val === "string") return XSS_RE.test(val) ? "xss_payload" : null;
  if (Array.isArray(val)) {
    for (const item of val) { const err = scanRaw(item, depth + 1); if (err) return err; }
    return null;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (XSS_RE.test(k)) return "xss_key";
      if (typeof v === "string") {
        if (k === "action_uri" && (v.includes("..") || !ACTION_URI_RE.test(v))) return "invalid_action_uri";
        if (k === "emit_event" && !EMIT_EVENT_RE.test(v)) return "invalid_emit_event";
        if (k === "paper_size" && !ALLOWED_PAPERS.has(v)) return "invalid_paper_size";
      }
      const err = scanRaw(v, depth + 1);
      if (err) return err;
    }
  }
  return null;
}

export function validateNshToneIRDocument(raw: unknown): NshToneIRValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { valid: false, errorCode: "invalid_root" };
  const scanErr = scanRaw(raw, 1);
  if (scanErr) return { valid: false, errorCode: scanErr };
  const doc = raw as Partial<NshToneIRDocument>;
  if (!doc.schema_version || !ALLOWED_SCHEMAS.has(doc.schema_version)) return { valid: false, errorCode: "invalid_schema_version" };
  const tops: NshToneIRBlock[] = [...(doc.root ? [doc.root] : []), ...(Array.isArray(doc.blocks) ? doc.blocks : [])];
  if (tops.length === 0) return { valid: false, errorCode: "empty_document" };

  let count = 0;
  const walk = (b: NshToneIRBlock, depth: number): string | null => {
    count += 1;
    if (depth > 16) return "max_depth_exceeded";
    if (count > 200) return "max_block_count_exceeded";
    if (!b.type || !ALLOWED_BLOCKS.has(b.type)) return "disallowed_block_type";
    if (b.type === "QuestionCardBlock" && typeof b.props?.input_mode === "string" && !ALLOWED_MODES.has(b.props.input_mode)) return "invalid_input_mode";
    if (Array.isArray(b.children)) {
      for (const c of b.children) { const err = walk(c, depth + 1); if (err) return err; }
    }
    return null;
  };
  for (const top of tops) { const err = walk(top, 1); if (err) return { valid: false, errorCode: err }; }
  return { valid: true };
}
