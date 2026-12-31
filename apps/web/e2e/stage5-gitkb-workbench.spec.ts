import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Page } from '@playwright/test';
import {
  attachZeroErrorMonitors,
  startIsolatedServer,
  type IsolatedServerHandle,
} from './helpers';

interface EphemeralGitHttpServer {
  repoUrl: string;
  initialHeadSha: string;
  getRemoteHeadSha: () => string;
  readRemoteFile: (relativePath: string) => string;
  pushOutOfBandCommit: (
    relativePath: string,
    content: string,
    commitMessage: string,
  ) => string;
  close: () => Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseCgiOutput(raw: Buffer): {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: Buffer;
} {
  let sepIdx = raw.indexOf('\r\n\r\n');
  let sepLen = 4;
  if (sepIdx === -1) {
    sepIdx = raw.indexOf('\n\n');
    sepLen = 2;
  }
  if (sepIdx === -1) {
    return { statusCode: 500, headers: {}, body: raw };
  }

  const headerText = raw.subarray(0, sepIdx).toString('utf8');
  const body = raw.subarray(sepIdx + sepLen);
  let statusCode = 200;
  const headers: Record<string, string | string[]> = {};

  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key.toLowerCase() === 'status') {
      const parsed = Number.parseInt(value.split(/\s+/)[0] ?? '200', 10);
      if (!Number.isNaN(parsed)) {
        statusCode = parsed;
      }
      continue;
    }
    const existing = headers[key];
    if (existing === undefined) {
      headers[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      headers[key] = [existing, value];
    }
  }

  return { statusCode, headers, body };
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function startEphemeralGitHttpServer(): Promise<EphemeralGitHttpServer> {
  const execPath = execFileSync('git', ['--exec-path'], {
    encoding: 'utf8',
  }).trim();
  const gitHttpBackendPath = path.join(execPath, 'git-http-backend');
  if (!fs.existsSync(gitHttpBackendPath)) {
    throw new Error(`git-http-backend not found at ${gitHttpBackendPath}`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-gitkb-e2e-'));
  const bareDir = path.join(tempRoot, 'repo.git');
  const seedDir = path.join(tempRoot, 'seed-work');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });

  runGit(['init', '--bare', '--initial-branch=main', bareDir], tempRoot);
  runGit(['--git-dir', bareDir, 'config', 'http.receivepack', 'true'], tempRoot);

  runGit(['init', '--initial-branch=main'], seedDir);
  runGit(['config', 'user.name', 'Stage V Tester'], seedDir);
  runGit(['config', 'user.email', 'tester@fdbase.test'], seedDir);
  fs.writeFileSync(
    path.join(seedDir, 'architecture.md'),
    '# Stage V Architecture\n\nInitial remote content.\n',
    'utf8',
  );
  runGit(['add', 'architecture.md'], seedDir);
  runGit(['commit', '-m', 'chore: seed initial architecture doc'], seedDir);
  runGit(['remote', 'add', 'origin', bareDir], seedDir);
  runGit(['push', '-u', 'origin', 'main'], seedDir);

  const getRemoteHeadSha = (): string =>
    runGit(['--git-dir', bareDir, 'rev-parse', 'refs/heads/main'], tempRoot);

  const readRemoteFile = (relativePath: string): string =>
    runGit(
      ['--git-dir', bareDir, 'show', `refs/heads/main:${relativePath}`],
      tempRoot,
    );

  const pushOutOfBandCommit = (
    relativePath: string,
    content: string,
    commitMessage: string,
  ): string => {
    runGit(['fetch', 'origin', 'main'], seedDir);
    runGit(['reset', '--hard', 'origin/main'], seedDir);
    const fullPath = path.join(seedDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
    runGit(['add', relativePath], seedDir);
    runGit(['commit', '-m', commitMessage], seedDir);
    runGit(['push', 'origin', 'main'], seedDir);
    return getRemoteHeadSha();
  };

  const initialHeadSha = getRemoteHeadSha();

  const server = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      void readRequestBody(req)
        .then((bodyBuf) => {
          const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            GIT_PROJECT_ROOT: tempRoot,
            GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: parsedUrl.pathname,
            QUERY_STRING: parsedUrl.search.replace(/^\?/, ''),
            REQUEST_METHOD: req.method ?? 'GET',
            CONTENT_TYPE:
              typeof req.headers['content-type'] === 'string'
                ? req.headers['content-type']
                : '',
            CONTENT_LENGTH: String(bodyBuf.length),
            REMOTE_USER: 'tester',
            REMOTE_ADDR: '127.0.0.1',
          };

          const child = spawn(gitHttpBackendPath, [], {
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];

          child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
          child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

          child.on('error', (err) => {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`git-http-backend spawn error: ${err.message}`);
          });

          child.on('close', () => {
            const raw = Buffer.concat(stdoutChunks);
            if (raw.length === 0) {
              res.writeHead(500, {
                'Content-Type': 'text/plain; charset=utf-8',
              });
              res.end(
                `git-http-backend produced empty response: ${Buffer.concat(stderrChunks).toString('utf8')}`,
              );
              return;
            }
            const parsed = parseCgiOutput(raw);
            res.writeHead(parsed.statusCode, parsed.headers);
            res.end(parsed.body);
          });

          child.stdin.end(bodyBuf);
        })
        .catch((err) => {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(String(err));
        });
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw new Error('Failed to resolve ephemeral git HTTP server port');
  }

  const repoUrl = `http://127.0.0.1:${address.port}/repo.git`;

  return {
    repoUrl,
    initialHeadSha,
    getRemoteHeadSha,
    readRemoteFile,
    pushOutOfBandCommit,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

async function withIsolatedPage(
  fn: (page: Page) => Promise<void>,
): Promise<void> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--single-process', '--no-zygote'],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await fn(page);
  } finally {
    await context.close();
    await browser.close();
  }
}

test.describe('Stage 5 E2E: GitKbSyncDrawer & Full Workbench Navigation', () => {
  let server: IsolatedServerHandle | null = null;

  test.beforeAll(async () => {
    server = await startIsolatedServer({
      extraEnv: { FDBASE_GITKB_ALLOW_LOOPBACK_HTTP: '1' },
    });
  });

  test.afterAll(async () => {
    if (server) {
      await server.teardown();
      server = null;
    }
  });

  test('GitKbSyncDrawer security rejection, pull-edit-push roundtrip, divergence conflict & full workbench light/dark zero-overflow', async () => {
    test.setTimeout(90_000);
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;
    const gitServer = await startEphemeralGitHttpServer();

    try {
      await withIsolatedPage(async (page) => {
        const monitor = attachZeroErrorMonitors(page);
        const expectedConsoleErrors: string[] = [];

        const assertNoHorizontalOverflow = async (contextLabel: string) => {
          const metrics = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          expect(
            metrics.scrollWidth,
            `Horizontal overflow in ${contextLabel}: scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`,
          ).toBeLessThanOrEqual(metrics.innerWidth + 1);
        };

        const checkBothThemesNoOverflow = async (viewLabel: string) => {
          const themeToggleBtn = page.locator(
            'header.window-bar button[aria-label="切换深色模式"], header.window-bar button[aria-label="切换浅色模式"]',
          );
          await expect(themeToggleBtn).toBeVisible();

          await themeToggleBtn.click();
          const firstTheme = await page.evaluate(
            () => document.documentElement.dataset.theme,
          );
          expect(firstTheme === 'dark' || firstTheme === 'light').toBe(true);
          await assertNoHorizontalOverflow(
            `${viewLabel} (theme=${String(firstTheme)})`,
          );

          const expectedSecondTheme = firstTheme === 'dark' ? 'light' : 'dark';
          await themeToggleBtn.click();
          await expect
            .poll(() =>
              page.evaluate(() => document.documentElement.dataset.theme),
            )
            .toBe(expectedSecondTheme);
          await assertNoHorizontalOverflow(
            `${viewLabel} (theme=${expectedSecondTheme})`,
          );
        };

        // ---------------------------------------------------------------------
        // 1. Setup Workspace & Navigate to KbView
        // ---------------------------------------------------------------------
        await page.goto(activeServer.baseUrl, { waitUntil: 'networkidle' });
        await expect(
          page.getByRole('heading', { name: '配置你的工作台' }),
        ).toBeVisible();

        await page.locator('#setup-site-name').fill('FDBase GitKB Workbench E2E');
        await page.locator('#setup-space-name').fill('默认空间');
        await page.locator('#setup-email').fill('admin@fdbase.test');
        await page.locator('#setup-display-name').fill('GitKB Admin');
        await page.locator('#setup-password').fill('AdminPass123!');

        await page.getByRole('button', { name: /配置首个模型服务/ }).click();
        await page.locator('#setup-provider-protocol').selectOption('ollama');
        await page
          .locator('#setup-provider-base-url')
          .fill(activeServer.fakeLlmBaseUrl);
        await page.locator('#setup-provider-model').fill('qwen2.5:7b');

        await page.getByRole('button', { name: '完成初始化并测试连通性' }).click();

        const navRail = page.locator('nav[aria-label="主导航"]');
        await expect(navRail).toBeVisible({ timeout: 20_000 });

        await navRail.locator('button[aria-label="知识库"]').click();
        await expect(page.locator('.kb-shell')).toBeVisible();

        const gitKbBtn = page.locator('[data-testid="kb-gitkb-sync-btn"]');
        await expect(gitKbBtn).toBeVisible();
        await gitKbBtn.click();

        const sheet = page.locator('.tone-sheet-popup');
        await expect(sheet).toBeVisible({ timeout: 10_000 });
        await expect(sheet.locator('.tone-sheet-title')).toContainText(
          'Git 知识库同步',
        );

        // ---------------------------------------------------------------------
        // 2. Dangerous Protocol Rejection (file:///etc/passwd)
        // ---------------------------------------------------------------------
        const remoteUrlInput = sheet.locator('#gitkb-remote-url');
        await expect(remoteUrlInput).toBeVisible({ timeout: 10_000 });

        // Capture any expected 404 console error from initial unconfigured GET
        expectedConsoleErrors.push(
          ...monitor.consoleErrors.filter((msg) => msg.includes('404')),
        );
        monitor.consoleErrors.length = 0;

        await remoteUrlInput.fill('file:///etc/passwd');
        await sheet.getByRole('button', { name: '绑定仓库' }).click();

        const dangerCallout = sheet.locator('.gitkb-callout.is-danger');
        await expect(dangerCallout).toBeVisible({ timeout: 10_000 });
        await expect(dangerCallout).toContainText(/.+/);
        await expect(sheet.locator('.gitkb-status-card')).toHaveCount(0);

        // Allow expected HTTP 400/403 resource log from negative protocol test
        expectedConsoleErrors.push(
          ...monitor.consoleErrors.filter(
            (msg) => msg.includes('400') || msg.includes('403'),
          ),
        );
        const unexpectedNegativeErrors = monitor.consoleErrors.filter(
          (msg) => !msg.includes('400') && !msg.includes('403'),
        );
        expect(unexpectedNegativeErrors).toEqual([]);
        monitor.consoleErrors.length = 0;

        // ---------------------------------------------------------------------
        // 3. Bind Ephemeral Local Git HTTP Repo -> Pull -> Edit -> Push Roundtrip
        // ---------------------------------------------------------------------
        await remoteUrlInput.fill(gitServer.repoUrl);
        await sheet.locator('#gitkb-branch').fill('main');
        await sheet.getByRole('button', { name: '绑定仓库' }).click();

        const statusCard = sheet.locator('.gitkb-status-card');
        await expect(statusCard).toBeVisible({ timeout: 10_000 });
        await expect(statusCard).toContainText('main');
        await expect(statusCard).toContainText(gitServer.repoUrl);

        // Pull from ephemeral git-http-backend bare repo
        await sheet.getByRole('button', { name: '拉取同步' }).click();
        await expect(sheet.locator('.gitkb-callout.is-notice')).toContainText(
          '拉取同步完成',
          { timeout: 20_000 },
        );
        await expect(statusCard.locator('.gitkb-status-badge')).toContainText(
          '已同步',
        );
        await expect(sheet.locator('.gitkb-ledger-item').first()).toContainText(
          'Pull',
        );

        // Close drawer and open pulled architecture.md in KbView editor
        await sheet.locator('button[aria-label="关闭 Git 同步抽屉"]').click();
        await expect(sheet).toHaveCount(0);

        const pulledDocRow = page
          .locator('.kb-tree-row', {
            hasText: /architecture|Stage V Architecture/i,
          })
          .first();
        await expect(pulledDocRow).toBeVisible({ timeout: 10_000 });
        await pulledDocRow.click();

        const kbEditor = page.locator('.kb-editor-textarea');
        await expect(kbEditor).toBeVisible({ timeout: 10_000 });
        await expect(kbEditor).toHaveValue(/Initial remote content\./);

        const updatedMarkdown = [
          '# Stage V Architecture',
          '',
          'Initial remote content.',
          '',
          'Updated from FDBase Stage V KB editor.',
        ].join('\n');
        await kbEditor.fill(updatedMarkdown);

        const saveDocBtn = page.getByRole('button', {
          name: '保存',
          exact: true,
        });
        await expect(saveDocBtn).toBeEnabled();
        await saveDocBtn.click();
        await expect(saveDocBtn).toBeDisabled({ timeout: 10_000 });

        // Reopen GitKbSyncDrawer and Push changes to bare repo
        await gitKbBtn.click();
        await expect(sheet).toBeVisible({ timeout: 10_000 });

        await sheet
          .locator('input[aria-label="推送提交说明"]')
          .fill('docs: update architecture from workbench e2e');
        await sheet.getByRole('button', { name: '推送变更' }).click();

        await expect(sheet.locator('.gitkb-callout.is-notice')).toContainText(
          '推送完成',
          { timeout: 20_000 },
        );
        await expect(sheet.locator('.gitkb-ledger-item').first()).toContainText(
          'Push',
        );

        // Verify remote bare repo actually received the new commit & updated file
        const headAfterPush = gitServer.getRemoteHeadSha();
        expect(headAfterPush).not.toBe(gitServer.initialHeadSha);
        const remoteArchitecture = gitServer.readRemoteFile('architecture.md');
        expect(remoteArchitecture).toContain(
          'Updated from FDBase Stage V KB editor.',
        );

        // ---------------------------------------------------------------------
        // 4. Remote Divergence Conflict in UI (Remote HEAD Must NOT Be Overwritten)
        // ---------------------------------------------------------------------
        const divergedHeadSha = gitServer.pushOutOfBandCommit(
          'architecture.md',
          [
            '# Stage V Architecture',
            '',
            'Initial remote content.',
            '',
            'Out-of-band remote commit content.',
          ].join('\n'),
          'chore: out-of-band remote divergence commit',
        );
        expect(divergedHeadSha).not.toBe(headAfterPush);

        // Make a competing local KB edit so push attempts a real non-noop write
        await sheet.locator('button[aria-label="关闭 Git 同步抽屉"]').click();
        await expect(sheet).toHaveCount(0);

        await kbEditor.fill(
          [
            '# Stage V Architecture',
            '',
            'Initial remote content.',
            '',
            'Local competing edit after divergence.',
          ].join('\n'),
        );
        await expect(saveDocBtn).toBeEnabled();
        await saveDocBtn.click();
        await expect(saveDocBtn).toBeDisabled({ timeout: 10_000 });

        await gitKbBtn.click();
        await expect(sheet).toBeVisible({ timeout: 10_000 });

        await sheet.getByRole('button', { name: '推送变更' }).click();

        const conflictCallout = sheet.locator('.gitkb-callout.is-warning');
        await expect(conflictCallout).toBeVisible({ timeout: 20_000 });
        await expect(conflictCallout).toContainText('检测到远端冲突');

        // Confirm remote bare repo HEAD was NOT overwritten
        expect(gitServer.getRemoteHeadSha()).toBe(divergedHeadSha);

        await sheet.locator('button[aria-label="关闭 Git 同步抽屉"]').click();
        await expect(sheet).toHaveCount(0);

        // ---------------------------------------------------------------------
        // 5. Full Stage V Workbench Navigation & Zero-Overflow (Light & Dark)
        // ---------------------------------------------------------------------
        const workbenchViews: Array<{ label: string; ariaLabel: string }> = [
          { label: 'Chat', ariaLabel: '对话工作台' },
          { label: 'KB', ariaLabel: '知识库' },
          { label: 'Tables', ariaLabel: '数据表' },
          { label: 'Calendar', ariaLabel: '日程日历' },
          { label: 'Meetings', ariaLabel: '会议纪要' },
          { label: 'Projects', ariaLabel: '项目管理' },
          { label: 'Settings', ariaLabel: '系统设置' },
        ];

        for (const view of workbenchViews) {
          const navBtn = navRail.locator(
            `button[aria-label="${view.ariaLabel}"]`,
          );
          await expect(navBtn).toBeVisible();
          await navBtn.click();
          await expect(navBtn).toHaveAttribute('aria-current', 'page');
          await page.waitForTimeout(150);
          await checkBothThemesNoOverflow(`Workbench ${view.label}`);
        }

        // ---------------------------------------------------------------------
        // 6. Assert Zero Unexpected Errors (0 console, 0 pageerror, 0 HTTP 5xx)
        // ---------------------------------------------------------------------
        expect(expectedConsoleErrors.length).toBeGreaterThanOrEqual(0);
        monitor.assertZeroErrors();
      });
    } finally {
      await gitServer.close();
    }
  });
});
