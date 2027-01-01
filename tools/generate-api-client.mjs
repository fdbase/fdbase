#!/usr/bin/env node
/**
 * Zero-dependency deterministic OpenAPI 3.1 -> TypeScript DTO & path contract generator.
 *
 * Reads `docs/openapi.json` and writes:
 *   - packages/api-client/src/generated/schemas.ts  (all components.schemas.* types)
 *   - packages/api-client/src/generated/paths.ts    (typed OpenApiPaths route map)
 *   - packages/api-client/src/generated/index.ts    (barrel re-export)
 *
 * Pure Node 20+ ESM, zero external dependencies.
 *
 * Usage:
 *   node tools/generate-api-client.mjs
 *   node tools/generate-api-client.mjs --check
 *   node tools/generate-api-client.mjs --input docs/openapi.json --out-dir packages/api-client/src/generated
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_INPUT = path.resolve(MODULE_DIR, '..', 'docs', 'openapi.json');
export const DEFAULT_OUT_DIR = path.resolve(
  MODULE_DIR,
  '..',
  'packages',
  'api-client',
  'src',
  'generated',
);

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

function escapeSingleQuoted(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function formatPropertyKey(name) {
  return IDENT_RE.test(name) ? name : `'${escapeSingleQuoted(name)}'`;
}

function formatLiteral(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return `'${escapeSingleQuoted(value)}'`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function formatJsDocInline(description) {
  if (!description || typeof description !== 'string') return '';
  const compact = description.replace(/\*\//g, '*\\/').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return `/** ${compact} */ `;
}

function parseSchemaRef(ref) {
  const prefix = '#/components/schemas/';
  if (typeof ref === 'string' && ref.startsWith(prefix)) {
    return ref.slice(prefix.length);
  }
  return null;
}

function dedupeUnion(members) {
  const seen = new Set();
  const ordered = [];
  let hasNull = false;
  for (const raw of members) {
    const item = raw.trim();
    if (!item) continue;
    if (item === 'null') {
      hasNull = true;
      continue;
    }
    if (!seen.has(item)) {
      seen.add(item);
      ordered.push(item);
    }
  }
  if (hasNull) ordered.push('null');
  return ordered.length > 0 ? ordered : ['unknown'];
}

function needsParensInArray(tsType) {
  return tsType.includes(' | ') || tsType.includes(' & ');
}

function needsParensInIntersection(tsType) {
  return tsType.includes(' | ');
}

/**
 * Renders any OpenAPI 3.0 / 3.1 Schema Object into a deterministic TypeScript type expression.
 * Optionally records every referenced `#/components/schemas/<Name>` in `refs`.
 */
export function renderSchemaType(schema, { refs = null } = {}) {
  if (schema === null || schema === undefined) return 'unknown';
  if (typeof schema === 'boolean') return schema ? 'unknown' : 'never';
  if (typeof schema !== 'object') return 'unknown';

  if (typeof schema.$ref === 'string') {
    const name = parseSchemaRef(schema.$ref);
    if (name) {
      if (refs) refs.add(name);
      return schema.nullable ? `${name} | null` : name;
    }
    return 'unknown';
  }

  // Enum values
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const members = schema.enum.map(formatLiteral);
    if (schema.nullable || (Array.isArray(schema.type) && schema.type.includes('null'))) {
      members.push('null');
    }
    return dedupeUnion(members).join(' | ');
  }

  // Constant value (OpenAPI 3.1)
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    const lit = formatLiteral(schema.const);
    return schema.nullable ? `${lit} | null` : lit;
  }

  // Composition: allOf
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const parts = schema.allOf.map((sub) => {
      const rendered = renderSchemaType(sub, { refs });
      return needsParensInIntersection(rendered) ? `(${rendered})` : rendered;
    });
    const combined = parts.join(' & ');
    return schema.nullable ? `(${combined}) | null` : combined;
  }

  // Composition: oneOf / anyOf
  const unionList = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (unionList && unionList.length > 0) {
    const members = unionList.map((sub) => renderSchemaType(sub, { refs }));
    if (schema.nullable) members.push('null');
    return dedupeUnion(members).join(' | ');
  }

  // OpenAPI 3.1 type array, e.g. ["string", "null"] or ["integer", "string"]
  if (Array.isArray(schema.type)) {
    const nullable = schema.type.includes('null') || Boolean(schema.nullable);
    const nonNullTypes = schema.type.filter((t) => t !== 'null');
    if (nonNullTypes.length === 0) return 'null';
    const members = nonNullTypes.map((singleType) =>
      renderSchemaType({ ...schema, type: singleType, nullable: false }, { refs }),
    );
    if (nullable) members.push('null');
    return dedupeUnion(members).join(' | ');
  }

  const withNullable = (expr) => (schema.nullable ? `${expr} | null` : expr);

  // Primitive types
  if (schema.type === 'null') return 'null';
  if (schema.type === 'string') {
    return withNullable(schema.format === 'binary' ? 'Uint8Array' : 'string');
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    return withNullable('number');
  }
  if (schema.type === 'boolean') {
    return withNullable('boolean');
  }

  // Array type
  if (schema.type === 'array' || schema.items) {
    const itemType = schema.items ? renderSchemaType(schema.items, { refs }) : 'unknown';
    const arrExpr = needsParensInArray(itemType) ? `(${itemType})[]` : `${itemType}[]`;
    return withNullable(arrExpr);
  }

  // Object type (properties and/or additionalProperties)
  if (
    schema.type === 'object' ||
    schema.properties !== undefined ||
    schema.additionalProperties !== undefined
  ) {
    return withNullable(renderObjectType(schema, { refs }));
  }

  // Empty schema `{}` (e.g. arbitrary JSON payload)
  return withNullable('unknown');
}

function renderObjectProperties(schema, { refs = null } = {}) {
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const propNames = Object.keys(props).sort();
  if (propNames.length === 0) return null;

  const fields = propNames.map((propName) => {
    const propSchema = props[propName];
    const opt = required.has(propName) ? '' : '?';
    const tsType = renderSchemaType(propSchema, { refs });
    return `${formatPropertyKey(propName)}${opt}: ${tsType}`;
  });
  return `{ ${fields.join('; ')} }`;
}

function renderAdditionalPropertiesType(additionalProperties, { refs = null } = {}) {
  if (additionalProperties === undefined || additionalProperties === false) return null;
  if (additionalProperties === true) return 'Record<string, unknown>';
  const valType = renderSchemaType(additionalProperties, { refs });
  return `Record<string, ${valType}>`;
}

function renderObjectType(schema, { refs = null } = {}) {
  const propsExpr = renderObjectProperties(schema, { refs });
  const addlExpr = renderAdditionalPropertiesType(schema.additionalProperties, { refs });
  if (propsExpr && addlExpr) return `${propsExpr} & ${addlExpr}`;
  if (propsExpr) return propsExpr;
  if (addlExpr) return addlExpr;
  return 'Record<string, unknown>';
}

function isPlainInterfaceSchema(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema.$ref || schema.allOf || schema.oneOf || schema.anyOf || schema.enum) return false;
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return false;
  if (schema.nullable) return false;
  if (Array.isArray(schema.type)) return false;
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    return false;
  }
  const hasProps =
    schema.properties &&
    typeof schema.properties === 'object' &&
    Object.keys(schema.properties).length > 0;
  return hasProps && (schema.type === undefined || schema.type === 'object');
}

function renderTopLevelSchema(name, schema) {
  const doc = formatJsDocInline(schema?.description);
  if (isPlainInterfaceSchema(schema)) {
    const body = renderObjectProperties(schema);
    return `${doc}export interface ${name} ${body}`;
  }
  const rhs = renderSchemaType(schema);
  return `${doc}export type ${name} = ${rhs};`;
}

function renderParameterGroup(params, { refs }) {
  if (!params || params.length === 0) return null;
  const sorted = [...params].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  let anyRequired = false;
  const fields = sorted.map((param) => {
    const isReq = Boolean(param.required) || param.in === 'path';
    if (isReq) anyRequired = true;
    const opt = isReq ? '' : '?';
    const tsType = renderSchemaType(param.schema, { refs });
    return `${formatPropertyKey(param.name)}${opt}: ${tsType}`;
  });
  return { expr: `{ ${fields.join('; ')} }`, required: anyRequired };
}

function renderRequestBody(requestBody, { refs }) {
  if (!requestBody || typeof requestBody !== 'object') return null;
  const content = requestBody.content;
  if (!content || typeof content !== 'object') return null;

  let tsType = 'unknown';
  if (content['application/json']?.schema) {
    tsType = renderSchemaType(content['application/json'].schema, { refs });
  } else if (content['multipart/form-data']) {
    tsType = 'Record<string, unknown> | Uint8Array';
  } else {
    const firstKey = Object.keys(content).sort()[0];
    if (firstKey && content[firstKey]?.schema) {
      tsType = renderSchemaType(content[firstKey].schema, { refs });
    }
  }
  const required = requestBody.required !== false;
  return { expr: tsType, required };
}

function renderSuccessResponse(responses, { refs }) {
  if (!responses || typeof responses !== 'object') return 'unknown';
  const codes = Object.keys(responses).sort();
  const successCode =
    codes.find((c) => /^2\d\d$/.test(c)) ||
    codes.find((c) => c === '101') ||
    null;
  if (!successCode) return 'unknown';
  if (successCode === '204' || successCode === '101') return 'void';

  const resp = responses[successCode];
  const content = resp?.content;
  if (!content || typeof content !== 'object' || Object.keys(content).length === 0) {
    return 'void';
  }
  if (content['application/json']?.schema) {
    return renderSchemaType(content['application/json'].schema, { refs });
  }
  const mediaTypes = Object.keys(content).sort();
  const primary = mediaTypes[0];
  if (primary.startsWith('text/')) return 'string';
  if (primary === 'application/octet-stream') return 'Uint8Array';
  if (content[primary]?.schema) {
    return renderSchemaType(content[primary].schema, { refs });
  }
  return 'unknown';
}

function renderOperation(op, pathLevelParams, { refs }) {
  const mergedParamsMap = new Map();
  for (const p of [...(pathLevelParams || []), ...(op.parameters || [])]) {
    if (p && p.name && p.in) {
      mergedParamsMap.set(`${p.in}:${p.name}`, p);
    }
  }
  const allParams = [...mergedParamsMap.values()];
  const pathParams = renderParameterGroup(
    allParams.filter((p) => p.in === 'path'),
    { refs },
  );
  const queryParams = renderParameterGroup(
    allParams.filter((p) => p.in === 'query'),
    { refs },
  );
  const headerParams = renderParameterGroup(
    allParams.filter((p) => p.in === 'header'),
    { refs },
  );
  const body = renderRequestBody(op.requestBody, { refs });
  const response = renderSuccessResponse(op.responses, { refs });

  const fields = [];
  if (pathParams) fields.push(`pathParams: ${pathParams.expr}`);
  if (queryParams) {
    fields.push(`query${queryParams.required ? '' : '?'}: ${queryParams.expr}`);
  }
  if (headerParams) {
    fields.push(`headers${headerParams.required ? '' : '?'}: ${headerParams.expr}`);
  }
  if (body) {
    fields.push(`body${body.required ? '' : '?'}: ${body.expr}`);
  }
  fields.push(`response: ${response}`);
  return `{ ${fields.join('; ')} }`;
}

/**
 * Generates deterministic TypeScript source files from a parsed OpenAPI 3.x document.
 * Returns a map `{ 'schemas.ts': string, 'paths.ts': string, 'index.ts': string }`.
 */
export function generateApiClientFiles(spec) {
  const version = spec?.info?.version ?? '0.0.0';
  const openapiVer = spec?.openapi ?? '3.1.0';
  const header = [
    '// AUTO-GENERATED from docs/openapi.json — DO NOT EDIT MANUALLY.',
    `// OpenAPI ${openapiVer} (v${version}). Regenerate via: node tools/generate-api-client.mjs`,
    '',
  ].join('\n');

  // 1. schemas.ts
  const schemasObj = spec?.components?.schemas ?? {};
  const schemaNames = Object.keys(schemasObj).sort();
  const schemaLines = schemaNames.map((name) => renderTopLevelSchema(name, schemasObj[name]));
  const schemasTs = `${header}${schemaLines.join('\n')}\n`;

  // 2. paths.ts
  const pathsObj = spec?.paths ?? {};
  const pathKeys = Object.keys(pathsObj).sort();
  const usedSchemaRefs = new Set();
  const pathEntries = [];
  let operationCount = 0;

  for (const routePath of pathKeys) {
    const item = pathsObj[routePath];
    if (!item || typeof item !== 'object') continue;
    const pathLevelParams = Array.isArray(item.parameters) ? item.parameters : [];
    const methodParts = [];

    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op || typeof op !== 'object') continue;
      operationCount += 1;
      const renderedOp = renderOperation(op, pathLevelParams, { refs: usedSchemaRefs });
      methodParts.push(`${method}: ${renderedOp}`);
    }

    if (methodParts.length > 0) {
      pathEntries.push(`  '${escapeSingleQuoted(routePath)}': { ${methodParts.join('; ')} };`);
    }
  }

  const knownSchemas = new Set(schemaNames);
  const importedSchemas = [...usedSchemaRefs].filter((n) => knownSchemas.has(n)).sort();
  const importLine =
    importedSchemas.length > 0
      ? `import type { ${importedSchemas.join(', ')} } from './schemas';\n\n`
      : '';

  const pathsTs = [
    header + importLine + 'export interface OpenApiPaths {',
    ...pathEntries,
    '}',
    '',
    'export type OpenApiPath = keyof OpenApiPaths;',
    '',
  ].join('\n');

  // 3. index.ts
  const indexTs = [
    header + "export type * from './schemas';",
    "export type * from './paths';",
    '',
  ].join('\n');

  return {
    files: {
      'schemas.ts': schemasTs,
      'paths.ts': pathsTs,
      'index.ts': indexTs,
    },
    stats: {
      schemaCount: schemaNames.length,
      pathCount: pathEntries.length,
      operationCount,
    },
  };
}

/**
 * Generates or verifies generated TypeScript files on disk.
 * When `check` is true, returns drift details without modifying any files.
 */
export function syncApiClient({
  inputPath = DEFAULT_INPUT,
  outDir = DEFAULT_OUT_DIR,
  check = false,
} = {}) {
  const spec = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const { files, stats } = generateApiClientFiles(spec);
  const drifted = [];
  const written = [];

  if (!check) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  for (const [fileName, expected] of Object.entries(files)) {
    const fullPath = path.join(outDir, fileName);
    const current = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : null;
    if (current !== expected) {
      drifted.push(fileName);
      if (!check) {
        fs.writeFileSync(fullPath, expected, 'utf8');
        written.push(fileName);
      }
    }
  }

  return {
    ok: !check || drifted.length === 0,
    drifted,
    written,
    stats,
  };
}

/**
 * Repo-lint integration helper: verifies `packages/api-client/src/generated`
 * matches `docs/openapi.json` whenever both exist under `rootDir`.
 */
export function checkApiClientSync(rootDir = process.cwd()) {
  const inputPath = path.join(rootDir, 'docs', 'openapi.json');
  const outDir = path.join(rootDir, 'packages', 'api-client', 'src', 'generated');
  if (!fs.existsSync(inputPath) || !fs.existsSync(outDir)) return [];

  const result = syncApiClient({ inputPath, outDir, check: true });
  if (result.ok) return [];

  return result.drifted.map((fileName) => ({
    rule: 'api-client-sync',
    file: toPosix(path.join('packages', 'api-client', 'src', 'generated', fileName)),
    line: 1,
    message: `Generated @fdbase/api-client file "${fileName}" is out of sync with docs/openapi.json. Fix: run "node tools/generate-api-client.mjs" (or "make api-client") and stage the updated files.`,
  }));
}

function parseCliArgs(argv) {
  let check = false;
  let inputPath = DEFAULT_INPUT;
  let outDir = DEFAULT_OUT_DIR;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--input' && argv[i + 1]) {
      inputPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--input=')) {
      inputPath = path.resolve(arg.slice('--input='.length));
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = path.resolve(arg.slice('--out-dir='.length));
    }
  }

  return { check, inputPath, outDir };
}

function main() {
  const { check, inputPath, outDir } = parseCliArgs(process.argv.slice(2));
  const started = performance.now();
  const result = syncApiClient({ inputPath, outDir, check });
  const elapsedMs = Math.round(performance.now() - started);

  if (check) {
    if (result.ok) {
      console.log(
        `generate-api-client: ok (${result.stats.schemaCount} schemas, ${result.stats.pathCount} paths, ${result.stats.operationCount} ops, ${elapsedMs}ms)`,
      );
      return;
    }
    console.error(
      `generate-api-client: drift detected in ${result.drifted.map((f) => toPosix(path.join(path.relative(process.cwd(), outDir), f))).join(', ')}. Fix: run "node tools/generate-api-client.mjs" to regenerate.`,
    );
    process.exit(1);
  }

  console.log(
    `generate-api-client: generated ${result.stats.schemaCount} schemas, ${result.stats.pathCount} paths, ${result.stats.operationCount} ops (${result.written.length} file(s) updated, ${elapsedMs}ms)`,
  );
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) {
  main();
}
