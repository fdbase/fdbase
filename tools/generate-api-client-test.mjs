import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_INPUT,
  DEFAULT_OUT_DIR,
  checkApiClientSync,
  generateApiClientFiles,
  renderSchemaType,
  syncApiClient,
} from './generate-api-client.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(MODULE_DIR, 'generate-api-client.mjs');

function makeTempDir(prefix = 'fdbase-api-client-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('renderSchemaType handles primitives, OpenAPI 3.1/3.0 nullables, enums, const, arrays, and records', () => {
  assert.equal(renderSchemaType({ type: 'string' }), 'string');
  assert.equal(renderSchemaType({ type: 'string', format: 'binary' }), 'Uint8Array');
  assert.equal(renderSchemaType({ type: 'integer', format: 'int64' }), 'number');
  assert.equal(renderSchemaType({ type: ['string', 'null'] }), 'string | null');
  assert.equal(renderSchemaType({ type: 'boolean', nullable: true }), 'boolean | null');
  assert.equal(renderSchemaType({ type: 'string', enum: ['owner', 'admin', 'member'] }), "'owner' | 'admin' | 'member'");
  assert.equal(renderSchemaType({ const: 'message_started' }), "'message_started'");
  assert.equal(renderSchemaType({}), 'unknown');

  assert.equal(
    renderSchemaType({
      type: 'array',
      items: { type: ['string', 'null'] },
    }),
    '(string | null)[]',
  );
  assert.equal(
    renderSchemaType({
      type: 'object',
      additionalProperties: { type: 'string' },
    }),
    'Record<string, string>',
  );
  assert.equal(
    renderSchemaType({
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' }, 'x-custom': { type: 'integer' } },
      additionalProperties: { type: 'boolean' },
    }),
    "{ id: string; 'x-custom'?: number } & Record<string, boolean>",
  );
});

test('renderSchemaType handles allOf, oneOf, anyOf, and tracks $ref names', () => {
  const refs = new Set();
  const allOfType = renderSchemaType(
    {
      allOf: [
        { $ref: '#/components/schemas/SendMessageRequest' },
        {
          type: 'object',
          required: ['rev'],
          properties: { rev: { type: 'integer' } },
        },
      ],
    },
    { refs },
  );
  assert.equal(allOfType, 'SendMessageRequest & { rev: number }');
  assert.deepEqual([...refs], ['SendMessageRequest']);

  const nullableRef = renderSchemaType({
    oneOf: [{ type: 'null' }, { $ref: '#/components/schemas/SpaceId' }],
  });
  assert.equal(nullableRef, 'SpaceId | null');

  const anyOfUnion = renderSchemaType({
    anyOf: [
      { type: 'string' },
      { type: 'number' },
      { type: 'null' },
    ],
  });
  assert.equal(anyOfUnion, 'string | number | null');
});

test('generateApiClientFiles is deterministic regardless of input key ordering and emits valid path contracts', () => {
  const specA = {
    openapi: '3.1.0',
    info: { version: '1.2.3' },
    components: {
      schemas: {
        Zebra: {
          description: 'Zebra model\nwith multiline doc.',
          type: 'object',
          required: ['id'],
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
            id: { $ref: '#/components/schemas/AlphaId' },
          },
        },
        AlphaId: { type: 'string', format: 'uuid' },
        UnusedType: { type: 'string', enum: ['a', 'b'] },
        EventUnion: {
          oneOf: [
            {
              type: 'object',
              required: ['type'],
              properties: { type: { type: 'string', enum: ['ping'] } },
            },
            {
              type: 'object',
              required: ['type', 'zebra'],
              properties: {
                type: { type: 'string', enum: ['data'] },
                zebra: { $ref: '#/components/schemas/Zebra' },
              },
            },
          ],
        },
      },
    },
    paths: {
      '/api/v1/zebras/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { $ref: '#/components/schemas/AlphaId' } }],
        delete: {
          responses: { '204': { description: 'Deleted' } },
        },
        get: {
          parameters: [{ name: 'expand', in: 'query', required: false, schema: { type: 'boolean' } }],
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Zebra' } } },
            },
          },
        },
      },
      '/api/v1/upload': {
        post: {
          requestBody: {
            required: true,
            content: { 'multipart/form-data': { schema: { type: 'object' } } },
          },
          responses: {
            '200': {
              description: 'Binary',
              content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
            },
          },
        },
      },
    },
  };

  // Reversed key order must produce byte-for-byte identical output
  const specB = {
    openapi: '3.1.0',
    info: { version: '1.2.3' },
    components: {
      schemas: {
        EventUnion: specA.components.schemas.EventUnion,
        UnusedType: specA.components.schemas.UnusedType,
        AlphaId: specA.components.schemas.AlphaId,
        Zebra: {
          description: 'Zebra model\nwith multiline doc.',
          type: 'object',
          required: ['id'],
          properties: {
            id: { $ref: '#/components/schemas/AlphaId' },
            tags: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    paths: {
      '/api/v1/upload': specA.paths['/api/v1/upload'],
      '/api/v1/zebras/{id}': specA.paths['/api/v1/zebras/{id}'],
    },
  };

  const outA = generateApiClientFiles(specA);
  const outB = generateApiClientFiles(specB);
  assert.deepEqual(outA, outB);

  assert.match(outA.files['schemas.ts'], /\/\*\* Zebra model with multiline doc\. \*\/ export interface Zebra \{ id: AlphaId; tags\?: string\[\] \}/);
  assert.match(outA.files['schemas.ts'], /export type AlphaId = string;/);
  assert.match(outA.files['schemas.ts'], /export type EventUnion = \{ type: 'ping' \} \| \{ type: 'data'; zebra: Zebra \};/);

  // Only referenced schemas are imported in paths.ts (UnusedType is NOT imported)
  assert.match(outA.files['paths.ts'], /import type \{ AlphaId, Zebra \} from '\.\/schemas';/);
  assert.doesNotMatch(outA.files['paths.ts'], /UnusedType/);
  assert.match(outA.files['paths.ts'], /'\/api\/v1\/zebras\/\{id\}': \{ get: \{ pathParams: \{ id: AlphaId \}; query\?: \{ expand\?: boolean \}; response: Zebra \}; delete: \{ pathParams: \{ id: AlphaId \}; response: void \} \};/);
  assert.match(outA.files['paths.ts'], /'\/api\/v1\/upload': \{ post: \{ body: Record<string, unknown> \| Uint8Array; response: Uint8Array \} \};/);
});

test('syncApiClient and CLI --check detect missing and drifted generated files', () => {
  const dir = makeTempDir();
  try {
    const specPath = path.join(dir, 'openapi.json');
    const outDir = path.join(dir, 'generated');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        openapi: '3.1.0',
        info: { version: '0.1.0' },
        components: { schemas: { Ping: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } } },
        paths: {
          '/api/v1/ping': {
            get: {
              responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Ping' } } } } },
            },
          },
        },
      }),
      'utf8',
    );

    // Missing output fails --check
    const missing = syncApiClient({ inputPath: specPath, outDir, check: true });
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.drifted, ['schemas.ts', 'paths.ts', 'index.ts']);

    // Generate writes all 3 files
    const generated = syncApiClient({ inputPath: specPath, outDir, check: false });
    assert.equal(generated.ok, true);
    assert.deepEqual(generated.written, ['schemas.ts', 'paths.ts', 'index.ts']);

    // CLI --check passes with exit 0
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const passCli = spawnSync(process.execPath, [CLI_PATH, '--check', '--input', specPath, '--out-dir', outDir], {
      encoding: 'utf8',
      env,
    });
    assert.equal(passCli.status, 0, passCli.stderr);
    assert.match(passCli.stdout, /generate-api-client: ok/);

    // Mutate generated file -> CLI --check fails with exit 1
    fs.appendFileSync(path.join(outDir, 'schemas.ts'), '// manual drift\n', 'utf8');
    const failCli = spawnSync(process.execPath, [CLI_PATH, '--check', '--input', specPath, '--out-dir', outDir], {
      encoding: 'utf8',
      env,
    });
    assert.equal(failCli.status, 1);
    assert.match(failCli.stderr, /drift detected/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real repository packages/api-client generated files are in sync with docs/openapi.json', () => {
  const res = syncApiClient({ inputPath: DEFAULT_INPUT, outDir: DEFAULT_OUT_DIR, check: true });
  assert.equal(
    res.ok,
    true,
    `Generated files out of sync with docs/openapi.json: ${res.drifted.join(', ')}`,
  );
  assert.ok(res.stats.schemaCount >= 440, `expected >= 440 schemas, got ${res.stats.schemaCount}`);
  assert.ok(res.stats.pathCount >= 195, `expected >= 195 paths, got ${res.stats.pathCount}`);

  // Repo-lint helper checkApiClientSync reports 0 findings on synced repo and catches drift in temp dir
  assert.deepEqual(checkApiClientSync(path.resolve(MODULE_DIR, '..')), []);
  const dir = makeTempDir('fdbase-api-client-lint-');
  try {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'packages', 'api-client', 'src', 'generated'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs', 'openapi.json'),
      JSON.stringify({ openapi: '3.1.0', info: { version: '0.1.0' }, components: { schemas: {} }, paths: {} }),
      'utf8',
    );
    const findings = checkApiClientSync(dir);
    assert.ok(findings.length > 0);
    assert.equal(findings[0].rule, 'api-client-sync');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
