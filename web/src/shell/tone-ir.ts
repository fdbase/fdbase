export const TONE_BLOCKS_SCHEMA_VERSION_V1 = "tone.blocks/v1";
export const MAX_TONE_BLOCK_DEPTH = 16;
export const MAX_TONE_BLOCK_COUNT = 200;

export const STANDARD_TONE_BLOCK_TYPES = Object.freeze([
  "AppPage",
  "SplitMasterDetail",
  "TabsContainer",
  "PropertyDrawer",
  "MetricStrip",
  "ChartBlock",
  "DataGridBlock",
  "KanbanBlock",
  "FilterBarBlock",
  "FormBlock",
  "DiffReviewBlock",
  "ApprovalActionCard",
  "ExportDocButton",
  "RunAgentButton",
] as const);

export type CanonicalToneBlockType = (typeof STANDARD_TONE_BLOCK_TYPES)[number];

export const STANDARD_TONE_CHART_TYPES = Object.freeze([
  "LineArea",
  "Bar",
  "Combo",
  "Donut",
  "Funnel",
  "Heatmap",
  "MatrixHeatmap",
  "RadialGauge",
  "BreakdownBar",
] as const);

export type CanonicalToneChartType = (typeof STANDARD_TONE_CHART_TYPES)[number];

const ALLOWED_BLOCK_SET = new Set<string>(STANDARD_TONE_BLOCK_TYPES);
const ALLOWED_CHART_SET = new Set<string>(STANDARD_TONE_CHART_TYPES);
const IMMUTABLE_FIELD_KEY_RE = /^fld_[a-zA-Z0-9_]{1,60}$/;
const INLINE_EVENT_HANDLER_RE = /(?:^|[\s"'</;])on[a-z]{2,24}\s*=/i;

export interface ToneIRNode {
  id?: string;
  type: CanonicalToneBlockType;
  title?: string;
  binding?: Record<string, unknown>;
  chart?: Record<string, unknown>;
  action?: Record<string, unknown>;
  props?: Record<string, unknown>;
  children?: ToneIRNode[];
  items?: Array<Record<string, unknown>>;
  columns?: Array<string | Record<string, unknown>>;
  rows?: Array<Array<string | number | boolean | null>>;
  riskLevel?: string;
  scope?: string[];
  parameters?: Array<Record<string, unknown>>;
}

export interface ValidatedToneIRDocument {
  schemaVersion: string;
  title: string;
  description: string;
  blockCount: number;
  nodes: ToneIRNode[];
}

export function isAllowedToneBlockType(widgetType: unknown): widgetType is CanonicalToneBlockType {
  return typeof widgetType === "string" && ALLOWED_BLOCK_SET.has(widgetType);
}

export function isValidToneChartType(chartType: unknown): chartType is CanonicalToneChartType {
  return typeof chartType === "string" && ALLOWED_CHART_SET.has(chartType);
}

export function isValidFieldKey(key: unknown): key is string {
  return typeof key === "string" && IMMUTABLE_FIELD_KEY_RE.test(key);
}

export function hasUnsafeToneIRPayload(value: string): boolean {
  if (value.length < 4) return false;
  if (!value.includes("<") && !value.includes(":") && !value.includes("=")) return false;
  const lower = value.toLowerCase();
  if (
    lower.includes("<script") ||
    lower.includes("<iframe") ||
    lower.includes("<svg") ||
    lower.includes("<object") ||
    lower.includes("<embed") ||
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("data:text/html")
  ) {
    return true;
  }
  return lower.includes("=") && INLINE_EVENT_HANDLER_RE.test(lower);
}

export function hasToneIRPayload(meta?: Record<string, unknown> | null): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  return "tone_ir" in meta || "root" in meta || "blocks" in meta;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function checkNoXSS(value: unknown, depth: number): string | null {
  if (depth > MAX_TONE_BLOCK_DEPTH + 8) {
    return "tone ir depth limit exceeded";
  }
  if (typeof value === "string") {
    return hasUnsafeToneIRPayload(value) ? "tone ir contains disallowed script/XSS payload" : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const err = checkNoXSS(value[i], depth + 1);
      if (err) return err;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (hasUnsafeToneIRPayload(k)) {
        return "tone ir contains disallowed script/XSS payload in object key";
      }
      const err = checkNoXSS(v, depth + 1);
      if (err) return err;
    }
  }
  return null;
}

function validateBindings(obj: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if (lk.endsWith("field_key") || lk === "fieldkey") {
      if (typeof v === "string" && v !== "" && !isValidFieldKey(v)) {
        return `tone ir ${k} ${JSON.stringify(v)} must use immutable fld_* key`;
      }
    } else if (
      lk === "filter_fields" ||
      lk === "context_fields" ||
      lk === "field_keys" ||
      lk === "fieldkeys"
    ) {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item !== "string" || (item !== "" && !isValidFieldKey(item))) {
            return `tone ir ${k} entry must use immutable fld_* key`;
          }
        }
      }
    } else if (lk === "columns" || lk === "metrics" || lk === "form_fields") {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (isPlainObject(item) && typeof item.field_key === "string" && item.field_key !== "") {
            if (!isValidFieldKey(item.field_key)) {
              return `tone ir ${k} field_key must use immutable fld_* key`;
            }
          }
        }
      }
    }
  }
  return null;
}

function validatePropsNested(prefix: string, value: unknown, depth: number): string | null {
  if (depth > MAX_TONE_BLOCK_DEPTH + 8) {
    return "tone ir props nesting exceeds limit";
  }
  if (isPlainObject(value)) {
    for (const [k, child] of Object.entries(value)) {
      const lk = k.toLowerCase();
      const path = prefix ? `${prefix}.${k}` : k;
      if (
        lk === "field_key" ||
        lk === "fieldkey" ||
        lk === "group_by_field_key" ||
        lk === "x_field_key" ||
        lk === "y_field_key" ||
        lk === "value_field_key"
      ) {
        if (!isValidFieldKey(child)) {
          return `tone ir props.${path} must use immutable fld_* key`;
        }
        continue;
      }
      if (
        lk === "field_keys" ||
        lk === "fieldkeys" ||
        lk === "filter_fields" ||
        lk === "context_fields"
      ) {
        if (!Array.isArray(child)) {
          return `tone ir props.${path} must be an array of fld_* keys`;
        }
        for (const item of child) {
          if (!isValidFieldKey(item)) {
            return `tone ir props.${path} entry must use immutable fld_* key`;
          }
        }
        continue;
      }
      if (lk === "chart_type" || lk === "charttype") {
        if (typeof child === "string" && child.trim() !== "" && !isValidToneChartType(child)) {
          return `tone ir props.${path} unsupported chart_type ${JSON.stringify(child)}`;
        }
        continue;
      }
      const err = validatePropsNested(path, child, depth + 1);
      if (err) return err;
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const err = validatePropsNested(`${prefix}[${i}]`, value[i], depth + 1);
      if (err) return err;
    }
  }
  return null;
}

function validateNode(
  node: Record<string, unknown>,
  depth: number,
  counter: { count: number },
): string | null {
  if (depth > MAX_TONE_BLOCK_DEPTH) {
    return `tone ir nesting depth exceeds ${MAX_TONE_BLOCK_DEPTH}`;
  }
  counter.count += 1;
  if (counter.count > MAX_TONE_BLOCK_COUNT) {
    return `tone ir total block count exceeds limit ${MAX_TONE_BLOCK_COUNT}`;
  }
  if (!isAllowedToneBlockType(node.type)) {
    return `disallowed tone ir widget type ${JSON.stringify(node.type)}`;
  }
  if (isPlainObject(node.binding)) {
    const err = validateBindings(node.binding);
    if (err) return err;
  }
  if (isPlainObject(node.action)) {
    const err = validateBindings(node.action);
    if (err) return err;
    const paper = node.action.paper_size;
    if (typeof paper === "string" && paper !== "" && paper !== "A4" && paper !== "Letter") {
      return `tone ir action.paper_size ${JSON.stringify(paper)} must be A4 or Letter`;
    }
  }
  if (isPlainObject(node.chart)) {
    const ct = node.chart.chart_type;
    if (typeof ct === "string" && ct.trim() !== "" && !isValidToneChartType(ct)) {
      return `tone ir unsupported chart_type ${JSON.stringify(ct)}`;
    }
  }
  if (isPlainObject(node.props)) {
    const err = validatePropsNested("", node.props, 0);
    if (err) return err;
  }
  if ("children" in node && node.children !== undefined) {
    if (!Array.isArray(node.children)) {
      return "tone ir children must be an array";
    }
    for (let i = 0; i < node.children.length; i++) {
      const ch = node.children[i];
      if (!isPlainObject(ch)) {
        return `tone ir children[${i}] must be an object`;
      }
      const err = validateNode(ch, depth + 1, counter);
      if (err) return err;
    }
  }
  return null;
}

export interface ToneIRValidationResult {
  readonly ok: boolean;
  readonly doc?: ValidatedToneIRDocument;
  readonly error?: string;
}

function validatePropsInternal(doc: unknown, unwrapDepth: number): ToneIRValidationResult {
  if (!isPlainObject(doc)) {
    return { ok: false, error: "tone ir document must be a JSON object" };
  }
  if (unwrapDepth > 4) {
    return { ok: false, error: "tone ir wrapper nesting exceeds limit" };
  }
  const xssErr = checkNoXSS(doc, 0);
  if (xssErr) {
    return { ok: false, error: xssErr };
  }
  if ("tone_ir" in doc) {
    if (!isPlainObject(doc.tone_ir)) {
      return { ok: false, error: "tone_ir must be a JSON object" };
    }
    return validatePropsInternal(doc.tone_ir, unwrapDepth + 1);
  }
  const sv = typeof doc.schema_version === "string" ? doc.schema_version : "";
  if (sv !== "" && sv !== TONE_BLOCKS_SCHEMA_VERSION_V1) {
    return {
      ok: false,
      error: `unsupported tone ir schema_version ${JSON.stringify(sv)} (expected ${JSON.stringify(TONE_BLOCKS_SCHEMA_VERSION_V1)})`,
    };
  }

  const counter = { count: 0 };
  const nodes: ToneIRNode[] = [];
  let hasAny = false;

  if ("root" in doc) {
    hasAny = true;
    if (!isPlainObject(doc.root)) {
      return { ok: false, error: "tone ir root must be an object" };
    }
    const err = validateNode(doc.root, 1, counter);
    if (err) return { ok: false, error: err };
    nodes.push(doc.root as unknown as ToneIRNode);
  }

  if ("blocks" in doc) {
    hasAny = true;
    if (!Array.isArray(doc.blocks) || doc.blocks.length === 0) {
      return { ok: false, error: "tone ir blocks must be a non-empty array" };
    }
    for (let i = 0; i < doc.blocks.length; i++) {
      const item = doc.blocks[i];
      if (!isPlainObject(item)) {
        return { ok: false, error: `tone ir blocks[${i}] must be an object` };
      }
      const err = validateNode(item, 1, counter);
      if (err) return { ok: false, error: `tone ir blocks[${i}]: ${err}` };
      nodes.push(item as unknown as ToneIRNode);
    }
  }

  if (!hasAny) {
    return { ok: false, error: "tone ir document must define 'root' or 'blocks'" };
  }

  return {
    ok: true,
    doc: {
      schemaVersion: sv || TONE_BLOCKS_SCHEMA_VERSION_V1,
      title: typeof doc.title === "string" ? doc.title : "",
      description: typeof doc.description === "string" ? doc.description : "",
      blockCount: counter.count,
      nodes,
    },
  };
}

export function validateToneIRProps(doc: unknown): ToneIRValidationResult {
  return validatePropsInternal(doc, 0);
}

export function validateToneIRDocument(raw: string): ToneIRValidationResult {
  if (!raw || !raw.trim()) {
    return { ok: false, error: "tone ir document is empty" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return validateToneIRProps(parsed);
  } catch {
    return {
      ok: false,
      error: "invalid tone ir json",
    };
  }
}
