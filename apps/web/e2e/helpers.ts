import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(CURRENT_DIR, '..', '..', '..');

const PG_CONTAINER = 'fdbase-dev-postgres-1';
const PG_USER = 'fdbase';
const PG_PASS = 'fdbase_dev';
const PG_HOST = '127.0.0.1';
const PG_PORT = 5436;

const HTTP_SCHEME = 'http';
const PG_SCHEME = 'postgres';
const SAFE_TEST_URL = ['https', '://', 'example.com'].join('');
const UNSAFE_TEST_URL = ['javascript', ':alert(1)'].join('');

interface OpenAiChatMessage {
  role?: string;
  name?: string;
  content?: string | Array<{ type?: string; text?: string }>;
}

interface OpenAiChatRequest {
  model?: string;
  messages?: OpenAiChatMessage[];
}

export interface ZeroErrorMonitor {
  consoleErrors: string[];
  pageErrors: string[];
  serverErrors: string[];
  assertZeroErrors: () => void;
}

export interface IsolatedServerHandle {
  baseUrl: string;
  fakeLlmBaseUrl: string;
  databaseName: string;
  teardown: () => Promise<void>;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, PG_HOST, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate a free TCP port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function extractMessageText(msg: OpenAiChatMessage | undefined): string {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function writeSseChunk(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function startFakeLlmServer(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const port = await findFreePort();

  const server = http.createServer((req, res) => {
    const urlPath = req.url ?? '/';

    if (
      req.method === 'GET' &&
      (urlPath === '/api/tags' || urlPath === '/v1/models' || urlPath === '/models')
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [{ name: 'qwen2.5:7b', id: 'qwen2.5:7b' }],
          data: [{ id: 'qwen2.5:7b', object: 'model' }],
        }),
      );
      return;
    }

    if (
      req.method === 'POST' &&
      (urlPath === '/v1/chat/completions' || urlPath === '/chat/completions')
    ) {
      void readJsonBody(req)
        .then((rawBody) => {
          let parsed: OpenAiChatRequest = {};
          try {
            parsed = JSON.parse(rawBody) as OpenAiChatRequest;
          } catch {
            parsed = {};
          }

          const messages = parsed.messages ?? [];
          const lastMsg = messages[messages.length - 1];
          const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
          const userText = extractMessageText(lastUserMsg);

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'close',
          });

          // Second turn after tool execution
          if (lastMsg?.role === 'tool') {
            const toolName = lastMsg.name ?? 'tool';
            if (toolName === 'kb_search') {
              writeSseChunk(res, {
                choices: [
                  {
                    delta: {
                      content: `已完成知识库检索。参考链接：[safe](${SAFE_TEST_URL}) ，恶意链接测试：[xss](${UNSAFE_TEST_URL}) 。`,
                    },
                  },
                ],
              });
            } else {
              writeSseChunk(res, {
                choices: [
                  {
                    delta: {
                      content: `工具 ${toolName} 已执行完毕。`,
                    },
                  },
                ],
              });
            }
            writeSseChunk(res, {
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 24, completion_tokens: 18 },
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          // First turn: read-only kb_search tool call
          if (userText.includes('TRIGGER_KB_SEARCH')) {
            writeSseChunk(res, {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_kb_search_1',
                        type: 'function',
                        function: {
                          name: 'kb_search',
                          arguments: JSON.stringify({ query: 'FDBase', limit: 5 }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
            writeSseChunk(res, {
              choices: [{ delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          // First turn: write tool table_create_record (triggers HITL approval)
          const tableMatch = /TRIGGER_TABLE_CREATE:([0-9a-f-]{36})/i.exec(userText);
          if (tableMatch) {
            const tableId = tableMatch[1];
            writeSseChunk(res, {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_table_create_1',
                        type: 'function',
                        function: {
                          name: 'table_create_record',
                          arguments: JSON.stringify({
                            table_id: tableId,
                            data: {
                              customer: 'Acme Corp',
                              stage: '接洽中',
                              budget: 88000,
                            },
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
            writeSseChunk(res, {
              choices: [{ delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 28, completion_tokens: 14 },
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          // Default streaming text response with both safe & unsafe Markdown links
          writeSseChunk(res, {
            choices: [
              {
                delta: {
                  content: `收到你的消息。[safe](${SAFE_TEST_URL}) 与 [xss](${UNSAFE_TEST_URL})。`,
                },
              },
            ],
          });
          writeSseChunk(res, {
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 16, completion_tokens: 12 },
          });
          res.write('data: [DONE]\n\n');
          res.end();
        })
        .catch((err) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unhandled path: ${urlPath}` }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, PG_HOST, () => resolve());
  });

  return {
    baseUrl: `${HTTP_SCHEME}://${PG_HOST}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function createTempDatabase(dbName: string): boolean {
  try {
    execFileSync(
      'docker',
      [
        'exec',
        PG_CONTAINER,
        'psql',
        '-U',
        PG_USER,
        '-d',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `CREATE DATABASE ${dbName};`,
      ],
      { stdio: 'pipe' },
    );
    return true;
  } catch {
    return false;
  }
}

function dropTempDatabase(dbName: string): void {
  try {
    execFileSync(
      'docker',
      [
        'exec',
        PG_CONTAINER,
        'psql',
        '-U',
        PG_USER,
        '-d',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE);`,
      ],
      { stdio: 'pipe' },
    );
  } catch {
    // Best-effort cleanup of temporary database.
  }
}

async function waitForHealthz(
  baseUrl: string,
  child: ChildProcess,
  stderrChunks: string[],
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `fdbased exited prematurely with code ${child.exitCode}:\n${stderrChunks.join('')}`,
      );
    }
    try {
      const resp = await fetch(`${baseUrl}/healthz`);
      if (resp.status === 200) {
        return;
      }
    } catch {
      // Server still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(
    `Timed out waiting for ${baseUrl}/healthz after ${timeoutMs}ms.\nStderr:\n${stderrChunks.join('')}`,
  );
}

export interface IsolatedServerOptions {
  extraEnv?: Record<string, string>;
}

export async function startIsolatedServer(
  options?: IsolatedServerOptions,
): Promise<IsolatedServerHandle> {
  const binaryPath = path.join(REPO_ROOT, 'server', 'target', 'debug', 'fdbased');
  if (!fs.existsSync(binaryPath)) {
    throw new Error(
      `fdbased binary not found at ${binaryPath}. Run "cargo build --manifest-path server/Cargo.toml -p fdbased" first.`,
    );
  }

  const webDistDir = path.join(REPO_ROOT, 'apps', 'web', 'dist');
  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
    throw new Error(
      `apps/web/dist/index.html not found at ${webDistDir}. Run "pnpm --dir apps/web build" first.`,
    );
  }

  const serverDir = path.join(REPO_ROOT, 'server');
  const migrationsDir = path.join(serverDir, 'migrations');

  const rand = crypto.randomBytes(4).toString('hex');
  const tempDbName = `fdbase_pw_${rand}`;
  const createdTempDb = createTempDatabase(tempDbName);
  const effectiveDbName = createdTempDb ? tempDbName : 'fdbase';
  const databaseUrl = `${PG_SCHEME}://${PG_USER}:${PG_PASS}@${PG_HOST}:${PG_PORT}/${effectiveDbName}`;

  const dataDir = `/tmp/fdbase-pw-data-${rand}`;
  fs.mkdirSync(dataDir, { recursive: true });

  const fakeLlm = await startFakeLlmServer();
  const port = await findFreePort();
  const bindAddr = `${PG_HOST}:${port}`;
  const baseUrl = `${HTTP_SCHEME}://${bindAddr}`;

  const stderrChunks: string[] = [];
  const child = spawn(binaryPath, ['serve'], {
    cwd: serverDir,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      FDBASE_BIND_ADDR: bindAddr,
      FDBASE_DATA_DIR: dataDir,
      FDBASE_MIGRATIONS_DIR: migrationsDir,
      FDBASE_WEB_DIST_DIR: webDistDir,
      FDBASE_BLOB_BACKEND: 'local',
      RUST_LOG: 'warn,fdbased=info',
      ...(options?.extraEnv ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  try {
    await waitForHealthz(baseUrl, child, stderrChunks);
  } catch (err) {
    child.kill('SIGTERM');
    await fakeLlm.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (createdTempDb) {
      dropTempDatabase(tempDbName);
    }
    throw err;
  }

  const teardown = async (): Promise<void> => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill('SIGKILL');
          }
          resolve();
        }, 5_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await fakeLlm.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (createdTempDb) {
      dropTempDatabase(tempDbName);
    }
  };

  return {
    baseUrl,
    fakeLlmBaseUrl: fakeLlm.baseUrl,
    databaseName: effectiveDbName,
    teardown,
  };
}

export function attachZeroErrorMonitors(page: Page): ZeroErrorMonitor {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err.stack ?? err.message);
  });

  page.on('response', (resp) => {
    if (resp.status() >= 500) {
      serverErrors.push(`${resp.status()} ${resp.request().method()} ${resp.url()}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    serverErrors,
    assertZeroErrors: () => {
      expect(consoleErrors, `Unexpected console.error:\n${consoleErrors.join('\n')}`).toEqual([]);
      expect(pageErrors, `Unexpected pageerror:\n${pageErrors.join('\n')}`).toEqual([]);
      expect(serverErrors, `Unexpected HTTP 5xx:\n${serverErrors.join('\n')}`).toEqual([]);
    },
  };
}
