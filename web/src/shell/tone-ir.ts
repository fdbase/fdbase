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

const MAX_XSS_DEPTH = MAX_TONE_BLOCK_DEPTH + 8;

function checkNoXSS(value: unknown, depth: number): string | null {
  if (depth > MAX_XSS_DEPTH) {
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

function validateBindingsSinglePass(
  obj: Record<string, unknown>,
  treeDepth: number,
  checkPaperSize: boolean,
): string | null {
  if (treeDepth > MAX_XSS_DEPTH) {
    return "tone ir depth limit exceeded";
  }
  for (const k in obj) {
    if (!hasOwn.call(obj, k)) continue;
    if (hasUnsafeToneIRPayload(k)) {
      return "tone ir contains disallowed script/XSS payload in object key";
    }
    const v = obj[k];
    const lk = k.toLowerCase();
    if (checkPaperSize && k === "paper_size") {
      if (typeof v === "string") {
        if (hasUnsafeToneIRPayload(v)) {
          return "tone ir contains disallowed script/XSS payload";
        }
        if (v !== "" && !ALLOWED_PAPER_SIZES.has(v)) {
          return `tone ir action.paper_size ${JSON.stringify(v)} must be A4 or Letter`;
        }
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return err;
      }
      continue;
    }
    if (lk.endsWith("field_key") || lk === "fieldkey") {
      if (typeof v === "string") {
        if (hasUnsafeToneIRPayload(v)) {
          return "tone ir contains disallowed script/XSS payload";
        }
        if (v !== "" && !isValidFieldKey(v)) {
          return `tone ir ${k} ${JSON.stringify(v)} must use immutable fld_* key`;
        }
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return err;
      }
    } else if (BINDING_ARRAY_KEYS.has(lk)) {
      if (Array.isArray(v)) {
        if (treeDepth + 1 > MAX_XSS_DEPTH) {
          return "tone ir depth limit exceeded";
        }
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          if (typeof item !== "string") {
            return `tone ir ${k} entry must use immutable fld_* key`;
          }
          if (hasUnsafeToneIRPayload(item)) {
            return "tone ir contains disallowed script/XSS payload";
          }
          if (item !== "" && !isValidFieldKey(item)) {
            return `tone ir ${k} entry must use immutable fld_* key`;
          }
        }
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return err;
      }
    } else if (lk === "ontology_uri" || lk === "ontologyuri") {
      if (typeof v !== "string") {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical ontology://<ns>/<object_type> URI`;
      }
      if (hasUnsafeToneIRPayload(v)) {
        return "tone ir contains disallowed script/XSS payload";
      }
      if (v !== "" && !isValidOntologyUri(v)) {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical ontology://<ns>/<object_type> URI`;
      }
    } else if (lk === "action_uri" || lk === "actionuri") {
      if (typeof v !== "string") {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical action://<ns>/<action_type> URI`;
      }
      if (hasUnsafeToneIRPayload(v)) {
        return "tone ir contains disallowed script/XSS payload";
      }
      if (v !== "" && !isValidActionUri(v)) {
        return `tone ir ${k} ${JSON.stringify(v)} must use canonical action://<ns>/<action_type> URI`;
      }
    } else if (lk === "source" || lk === "data_source" || lk === "datasource") {
      if (typeof v === "string") {
        if (hasUnsafeToneIRPayload(v)) {
          return "tone ir contains disallowed script/XSS payload";
        }
        if (v.toLowerCase().startsWith("ontology://") && !isValidOntologyUri(v)) {
          return `tone ir ${k} ${JSON.stringify(v)} must use canonical ontology://<ns>/<object_type> URI`;
        }
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return err;
      }
    } else if (lk === "target" || lk === "action_target" || lk === "actiontarget") {
      if (typeof v === "string") {
        if (hasUnsafeToneIRPayload(v)) {
          return "tone ir contains disallowed script/XSS payload";
        }
        if (v.toLowerCase().startsWith("action://") && !isValidActionUri(v)) {
          return `tone ir ${k} ${JSON.stringify(v)} must use canonical action://<ns>/<action_type> URI`;
        }
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return err;
      }
    } else if (BINDING_OBJECT_LIST_KEYS.has(lk)) {
      if (Array.isArray(v)) {
        if (treeDepth + 1 > MAX_XSS_DEPTH) {
          return "tone ir depth limit exceeded";
        }
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          if (isPlainObject(item)) {
            if (treeDepth + 2 > MAX_XSS_DEPTH) {
              return "tone ir depth limit exceeded";
            }
            for (const ik in item) {
              if (!hasOwn.call(item, ik)) continue;
              if (hasUnsafeToneIRPayload(ik)) {
                return "tone ir contains disallowed script/XSS payload in object key";
              }
              const iv = item[ik];
              if (ik === "field_key" && typeof iv === "string") {
                if (hasUnsafeToneIRPayload(iv)) {
                  return "tone ir contains disallowed script/XSS payload";
                }
                if (iv !== "" && !isValidFieldKey(iv)) {
                  return `tone ir ${k} field_key must use immutable fld_* key`;
                }
              } else {
                const err = checkNoXSS(iv, treeDepth + 3);
                if (err) return err;
              }
            }
          } else {
            const err = checkNoXSS(item, treeDepth + 2);
            if (err) return err;
          }
        }
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return err;
      }
    } else {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    }
  }
  return null;
}

function validateChartSinglePass(obj: Record<string, unknown>, treeDepth: number): string | null {
  if (treeDepth > MAX_XSS_DEPTH) {
    return "tone ir depth limit exceeded";
  }
  for (const k in obj) {
    if (!hasOwn.call(obj, k)) continue;
    if (hasUnsafeToneIRPayload(k)) {
      return "tone ir contains disallowed script/XSS payload in object key";
    }
    const v = obj[k];
    if (k === "chart_type" && typeof v === "string") {
      if (hasUnsafeToneIRPayload(v)) {
        return "tone ir contains disallowed script/XSS payload";
      }
      if (v.trim() !== "" && !isValidToneChartType(v)) {
        return `tone ir unsupported chart_type ${JSON.stringify(v)}`;
      }
    } else {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    }
  }
  return null;
}

function validatePropsSinglePass(
  prefix: string,
  value: unknown,
  propsDepth: number,
  treeDepth: number,
): string | null {
  if (treeDepth > MAX_XSS_DEPTH) {
    return "tone ir depth limit exceeded";
  }
  if (propsDepth > MAX_XSS_DEPTH) {
    return "tone ir props nesting exceeds limit";
  }
  if (typeof value === "string") {
    return hasUnsafeToneIRPayload(value) ? "tone ir contains disallowed script/XSS payload" : null;
  }
  if (isPlainObject(value)) {
    for (const k in value) {
      if (!hasOwn.call(value, k)) continue;
      if (hasUnsafeToneIRPayload(k)) {
        return "tone ir contains disallowed script/XSS payload in object key";
      }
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
        if (treeDepth + 1 > MAX_XSS_DEPTH) {
          return "tone ir depth limit exceeded";
        }
        for (let i = 0; i < child.length; i++) {
          if (!isValidFieldKey(child[i])) {
            return `tone ir props.${path} entry must use immutable fld_* key`;
          }
        }
        continue;
      }
      if (lk === "chart_type" || lk === "charttype") {
        if (typeof child === "string") {
          if (hasUnsafeToneIRPayload(child)) {
            return "tone ir contains disallowed script/XSS payload";
          }
          if (child.trim() !== "" && !isValidToneChartType(child)) {
            return `tone ir props.${path} unsupported chart_type ${JSON.stringify(child)}`;
          }
        } else {
          const err = checkNoXSS(child, treeDepth + 1);
          if (err) return err;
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
      const err = validatePropsSinglePass(path, child, propsDepth + 1, treeDepth + 1);
      if (err) return err;
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const err = validatePropsSinglePass(
        `${prefix}[${i}]`,
        value[i],
        propsDepth + 1,
        treeDepth + 1,
      );
      if (err) return err;
    }
  }
  return null;
}

function validateNodeSinglePass(
  node: Record<string, unknown>,
  depth: number,
  treeDepth: number,
  counter: { count: number },
): string | null {
  if (depth > MAX_TONE_BLOCK_DEPTH) {
    return `tone ir nesting depth exceeds ${MAX_TONE_BLOCK_DEPTH}`;
  }
  if (treeDepth > MAX_XSS_DEPTH) {
    return "tone ir depth limit exceeded";
  }
  counter.count += 1;
  if (counter.count > MAX_TONE_BLOCK_COUNT) {
    return `tone ir total block count exceeds limit ${MAX_TONE_BLOCK_COUNT}`;
  }

  let hasType = false;
  for (const k in node) {
    if (!hasOwn.call(node, k)) continue;
    if (hasUnsafeToneIRPayload(k)) {
      return "tone ir contains disallowed script/XSS payload in object key";
    }
    const v = node[k];
    if (k === "type") {
      hasType = true;
      if (typeof v === "string" && hasUnsafeToneIRPayload(v)) {
        return "tone ir contains disallowed script/XSS payload";
      }
      if (!isAllowedToneBlockType(v)) {
        return `disallowed tone ir widget type ${JSON.stringify(v)}`;
      }
    } else if (k === "binding") {
      const err = isPlainObject(v)
        ? validateBindingsSinglePass(v, treeDepth + 1, false)
        : checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    } else if (k === "action") {
      const err = isPlainObject(v)
        ? validateBindingsSinglePass(v, treeDepth + 1, true)
        : checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    } else if (k === "chart") {
      const err = isPlainObject(v)
        ? validateChartSinglePass(v, treeDepth + 1)
        : checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    } else if (k === "props") {
      const err = isPlainObject(v)
        ? validatePropsSinglePass("", v, 0, treeDepth + 1)
        : checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    } else if (k === "children") {
      if (v === undefined) continue;
      if (!Array.isArray(v)) {
        return "tone ir children must be an array";
      }
      if (treeDepth + 1 > MAX_XSS_DEPTH) {
        return "tone ir depth limit exceeded";
      }
      for (let i = 0; i < v.length; i++) {
        const ch = v[i];
        if (!isPlainObject(ch)) {
          return `tone ir children[${i}] must be an object`;
        }
        const err = validateNodeSinglePass(ch, depth + 1, treeDepth + 2, counter);
        if (err) return err;
      }
    } else {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return err;
    }
  }

  if (!hasType) {
    return "disallowed tone ir widget type undefined";
  }
  return null;
}

export interface ToneIRValidationResult {
  readonly ok: boolean;
  readonly doc?: ValidatedToneIRDocument;
  readonly error?: string;
}

function validatePropsInternal(
  doc: unknown,
  unwrapDepth: number,
  treeDepth: number,
): ToneIRValidationResult {
  if (!isPlainObject(doc)) {
    return { ok: false, error: "tone ir document must be a JSON object" };
  }
  if (unwrapDepth > MAX_TONE_WRAPPER_DEPTH) {
    return { ok: false, error: "tone ir wrapper nesting exceeds limit" };
  }
  if (treeDepth > MAX_XSS_DEPTH) {
    return { ok: false, error: "tone ir depth limit exceeded" };
  }
  if ("tone_ir" in doc) {
    let wrapped: unknown;
    for (const k in doc) {
      if (!hasOwn.call(doc, k)) continue;
      if (hasUnsafeToneIRPayload(k)) {
        return { ok: false, error: "tone ir contains disallowed script/XSS payload in object key" };
      }
      const v = doc[k];
      if (k === "tone_ir") {
        wrapped = v;
      } else {
        const err = checkNoXSS(v, treeDepth + 1);
        if (err) return { ok: false, error: err };
      }
    }
    if (!isPlainObject(wrapped)) {
      return { ok: false, error: "tone_ir must be a JSON object" };
    }
    return validatePropsInternal(wrapped, unwrapDepth + 1, treeDepth + 1);
  }

  const counter = { count: 0 };
  let sv = "";
  let docTitle = "";
  let docDescription = "";
  let rootNode: ToneIRNode | null = null;
  const blockNodes: ToneIRNode[] = [];
  let hasAny = false;

  for (const k in doc) {
    if (!hasOwn.call(doc, k)) continue;
    if (hasUnsafeToneIRPayload(k)) {
      return { ok: false, error: "tone ir contains disallowed script/XSS payload in object key" };
    }
    const v = doc[k];
    if (k === "schema_version") {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return { ok: false, error: err };
      sv = typeof v === "string" ? v : "";
      if (sv !== "" && sv !== TONE_BLOCKS_SCHEMA_VERSION_V1) {
        return {
          ok: false,
          error: `unsupported tone ir schema_version ${JSON.stringify(sv)} (expected ${JSON.stringify(TONE_BLOCKS_SCHEMA_VERSION_V1)})`,
        };
      }
    } else if (k === "title") {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return { ok: false, error: err };
      if (typeof v === "string") docTitle = v;
    } else if (k === "description") {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return { ok: false, error: err };
      if (typeof v === "string") docDescription = v;
    } else if (k === "root") {
      hasAny = true;
      if (!isPlainObject(v)) {
        return { ok: false, error: "tone ir root must be an object" };
      }
      const err = validateNodeSinglePass(v, 1, treeDepth + 1, counter);
      if (err) return { ok: false, error: err };
      rootNode = v as unknown as ToneIRNode;
    } else if (k === "blocks") {
      hasAny = true;
      if (!Array.isArray(v) || v.length === 0) {
        return { ok: false, error: "tone ir blocks must be a non-empty array" };
      }
      if (treeDepth + 1 > MAX_XSS_DEPTH) {
        return { ok: false, error: "tone ir depth limit exceeded" };
      }
      for (let i = 0; i < v.length; i++) {
        const item = v[i];
        if (!isPlainObject(item)) {
          return { ok: false, error: `tone ir blocks[${i}] must be an object` };
        }
        const err = validateNodeSinglePass(item, 1, treeDepth + 2, counter);
        if (err) return { ok: false, error: `tone ir blocks[${i}]: ${err}` };
        blockNodes.push(item as unknown as ToneIRNode);
      }
    } else {
      const err = checkNoXSS(v, treeDepth + 1);
      if (err) return { ok: false, error: err };
    }
  }

  if (!hasAny) {
    return { ok: false, error: "tone ir document must define 'root' or 'blocks'" };
  }

  const nodes = rootNode ? [rootNode, ...blockNodes] : blockNodes;
  return {
    ok: true,
    doc: {
      schemaVersion: sv || TONE_BLOCKS_SCHEMA_VERSION_V1,
      title: docTitle,
      description: docDescription,
      blockCount: counter.count,
      nodes,
    },
  };
}

export function validateToneIRProps(doc: unknown): ToneIRValidationResult {
  return validatePropsInternal(doc, 0, 0);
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
