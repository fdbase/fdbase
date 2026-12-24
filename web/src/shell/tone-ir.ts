export const TONE_BLOCKS_SCHEMA_VERSION_V1 = "tone.blocks/v1";
export const MAX_TONE_BLOCK_DEPTH = 16;
export const MAX_TONE_BLOCK_COUNT = 200;
export const MAX_TONE_IR_RAW_BYTES = 512 * 1024;
const MAX_TONE_WRAPPER_DEPTH = 4;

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

const ALLOWED_BLOCK_SET: ReadonlySet<string> = new Set<string>(STANDARD_TONE_BLOCK_TYPES);
const ALLOWED_CHART_SET: ReadonlySet<string> = new Set<string>(STANDARD_TONE_CHART_TYPES);
const ALLOWED_PAPER_SIZES: ReadonlySet<string> = new Set<string>(["A4", "Letter"]);
const BINDING_ARRAY_KEYS: ReadonlySet<string> = new Set<string>([
  "filter_fields",
  "context_fields",
  "field_keys",
  "fieldkeys",
]);
const BINDING_OBJECT_LIST_KEYS: ReadonlySet<string> = new Set<string>([
  "columns",
  "metrics",
  "form_fields",
]);
const PROPS_SINGLE_FIELD_KEYS: ReadonlySet<string> = new Set<string>([
  "field_key",
  "fieldkey",
  "group_by_field_key",
  "x_field_key",
  "y_field_key",
  "value_field_key",
]);
const PROPS_ARRAY_FIELD_KEYS: ReadonlySet<string> = new Set<string>([
  "field_keys",
  "fieldkeys",
  "filter_fields",
  "context_fields",
]);
const IMMUTABLE_FIELD_KEY_RE = /^fld_[a-zA-Z0-9_]{1,60}$/;
const ONTOLOGY_URI_RE = /^ontology:\/\/[a-z][a-z0-9_]{0,63}\/[a-z][a-z0-9_]{0,63}$/;
const ACTION_URI_RE = /^action:\/\/[a-z][a-z0-9_]{0,63}\/[a-z][a-z0-9_]{0,63}$/;
const UNSAFE_PAYLOAD_RE = /<(?:script|iframe|svg|object|embed)|(?:java|vb)script:|data:text\/html/i;
const INLINE_EVENT_HANDLER_RE = /(?:^|[\s"'</;])on[a-z]{2,24}\s*=/i;
const hasOwn = Object.prototype.hasOwnProperty;

export interface ToneIRNode {
  id?: string;
  type: CanonicalToneBlockType;
  title?: string;
  label?: string;
  description?: string;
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

export function isValidOntologyUri(uri: unknown): uri is string {
  return typeof uri === "string" && ONTOLOGY_URI_RE.test(uri);
}

export function isValidActionUri(uri: unknown): uri is string {
  return typeof uri === "string" && ACTION_URI_RE.test(uri);
}

export function hasUnsafeToneIRPayload(value: string): boolean {
  if (value.length < 4) return false;
  const hasEq = value.includes("=");
  if (!hasEq && !value.includes("<") && !value.includes(":")) return false;
  if (UNSAFE_PAYLOAD_RE.test(value)) return true;
  return hasEq && INLINE_EVENT_HANDLER_RE.test(value);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function hasToneIRPayload(meta?: Record<string, unknown> | null): boolean {
  if (!isPlainObject(meta)) return false;
  return "tone_ir" in meta || "root" in meta || "blocks" in meta;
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
    for (const k in value) {
      if (!hasOwn.call(value, k)) continue;
      if (hasUnsafeToneIRPayload(k)) {
        return "tone ir contains disallowed script/XSS payload in object key";
      }
      const err = checkNoXSS(value[k], depth + 1);
      if (err) return err;
    }
  }
  return null;
}

function validateBindings(obj: Record<string, unknown>): string | null {
  for (const k in obj) {
    if (!hasOwn.call(obj, k)) continue;
    const v = obj[k];
    const lk = k.toLowerCase();
    if (lk.endsWith("field_key") || lk === "fieldkey") {
      if (typeof v === "string" && v !== "" && !isValidFieldKey(v)) {
        return `tone ir ${k} ${JSON.stringify(v)} must use immutable fld_* key`;
      }
    } else if (BINDING_ARRAY_KEYS.has(lk)) {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          if (typeof item !== "string" || (item !== "" && !isValidFieldKey(item))) {
            return `tone ir ${k} entry must use immutable fld_* key`;
          }
        }
      }
    } else if (lk === "ontology_uri" || lk === "ontologyuri") {
      if (typeof v !== "string" || (v !== "" && !isValidOntologyUri(v))) {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical ontology://<ns>/<object_type> URI`;
      }
    } else if (lk === "action_uri" || lk === "actionuri") {
      if (typeof v !== "string" || (v !== "" && !isValidActionUri(v))) {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical action://<ns>/<action_type> URI`;
      }
    } else if (lk === "source" || lk === "data_source" || lk === "datasource") {
      if (
        typeof v === "string" &&
        v.toLowerCase().startsWith("ontology://") &&
        !isValidOntologyUri(v)
      ) {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical ontology://<ns>/<object_type> URI`;
      }
    } else if (lk === "target" || lk === "action_target" || lk === "actiontarget") {
      if (
        typeof v === "string" &&
        v.toLowerCase().startsWith("action://") &&
        !isValidActionUri(v)
      ) {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical action://<ns>/<action_type> URI`;
      }
    } else if (BINDING_OBJECT_LIST_KEYS.has(lk)) {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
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
    for (const k in value) {
      if (!hasOwn.call(value, k)) continue;
      const child = value[k];
      const lk = k.toLowerCase();
      const path = prefix ? `${prefix}.${k}` : k;
      if (PROPS_SINGLE_FIELD_KEYS.has(lk)) {
        if (!isValidFieldKey(child)) {
          return `tone ir props.${path} must use immutable fld_* key`;
        }
        continue;
      }
      if (PROPS_ARRAY_FIELD_KEYS.has(lk)) {
        if (!Array.isArray(child)) {
          return `tone ir props.${path} must be an array of fld_* keys`;
        }
        for (let i = 0; i < child.length; i++) {
          if (!isValidFieldKey(child[i])) {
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
      if (lk === "ontology_uri" || lk === "ontologyuri") {
        if (!isValidOntologyUri(child)) {
          return `tone ir props.${path} must use canonical ontology://<ns>/<object_type> URI`;
        }
        continue;
      }
      if (lk === "action_uri" || lk === "actionuri") {
        if (!isValidActionUri(child)) {
          return `tone ir props.${path} must use canonical action://<ns>/<action_type> URI`;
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
    if (typeof paper === "string" && paper !== "" && !ALLOWED_PAPER_SIZES.has(paper)) {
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
  if (unwrapDepth > MAX_TONE_WRAPPER_DEPTH) {
    return { ok: false, error: "tone ir wrapper nesting exceeds limit" };
  }
  if (unwrapDepth === 0) {
    const xssErr = checkNoXSS(doc, 0);
    if (xssErr) {
      return { ok: false, error: xssErr };
    }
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
  if (raw.length > MAX_TONE_IR_RAW_BYTES) {
    return {
      ok: false,
      error: `tone ir document exceeds max size ${MAX_TONE_IR_RAW_BYTES} bytes`,
    };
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
