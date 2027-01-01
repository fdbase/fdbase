import { chromium, expect, test, type Page } from '@playwright/test';
import {
  attachZeroErrorMonitors,
  startIsolatedServer,
  type IsolatedServerHandle,
} from './helpers';

const ADMIN_EMAIL = 'admin@fdbase.test';
const ADMIN_PASS = 'AdminPass123!';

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

async function ensureAuthenticatedAdmin(
  page: Page,
  server: IsolatedServerHandle,
): Promise<void> {
  await page.goto(server.baseUrl, { waitUntil: 'networkidle' });

  const navRail = page.locator('nav[aria-label="主导航"]');
  if (await navRail.isVisible()) {
    return;
  }

  const setupHeading = page.getByRole('heading', { name: '配置你的工作台' });
  const loginHeading = page.getByRole('heading', { name: /登录 / });

  await expect(setupHeading.or(loginHeading)).toBeVisible({ timeout: 15_000 });

  if (await setupHeading.isVisible()) {
    await page.locator('#setup-site-name').fill('FDBase Stage3 E2E');
    await page.locator('#setup-space-name').fill('默认空间');
    await page.locator('#setup-email').fill(ADMIN_EMAIL);
    await page.locator('#setup-display-name').fill('Stage3 Admin');
    await page.locator('#setup-password').fill(ADMIN_PASS);

    await page.getByRole('button', { name: /配置首个模型服务/ }).click();
    await page.locator('#setup-provider-protocol').selectOption('ollama');
    await page.locator('#setup-provider-base-url').fill(server.fakeLlmBaseUrl);
    await page.locator('#setup-provider-model').fill('qwen2.5:7b');

    await page.getByRole('button', { name: '完成初始化并测试连通性' }).click();
  } else {
    await page.locator('#login-email').fill(ADMIN_EMAIL);
    await page.locator('#login-password').fill(ADMIN_PASS);
    await page.getByRole('button', { name: '登录' }).click();
  }

  await expect(navRail).toBeVisible({ timeout: 20_000 });
}

test.describe('Stage 3 Auth, Sessions, Scoped API Tokens, OIDC Settings & Public Share E2E', () => {
  let server: IsolatedServerHandle | null = null;

  test.beforeAll(async () => {
    server = await startIsolatedServer();
  });

  test.afterAll(async () => {
    if (server) {
      await server.teardown();
      server = null;
    }
  });

  test('Bootstrap, Active Sessions, Scoped API Tokens (create/rotate/revoke), and OIDC Settings UI', async () => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;

    await withIsolatedPage(async (page) => {
      const monitor = attachZeroErrorMonitors(page);
      await ensureAuthenticatedAdmin(page, activeServer);
      const navRail = page.locator('nav[aria-label="主导航"]');

      // Open Settings -> 安全与令牌
      await navRail.getByRole('button', { name: '系统设置' }).click();
      await page
        .locator('nav[aria-label="设置分组"]')
        .getByRole('button', { name: '安全与令牌' })
        .click();
      await expect(
        page.getByRole('heading', { name: '安全与令牌' }),
      ).toBeVisible();

      // Verify current active session is displayed
      await expect(
        page.locator('.settings-row', { hasText: '当前会话' }).first(),
      ).toBeVisible({ timeout: 10_000 });

      // Create a read-only Scoped API Token (CI Reader, read, 30 days)
      await page.getByRole('button', { name: '新建令牌' }).click();
      await page.locator('#api-token-name').fill('CI Reader');
      await page.locator('#api-token-scope').selectOption('read');
      await page.locator('#api-token-days').fill('30');
      await page.getByRole('button', { name: '创建令牌' }).click();

      const revealBanner = page.locator('.settings-secret-reveal');
      await expect(revealBanner).toBeVisible({ timeout: 10_000 });
      const createdToken = (
        await revealBanner.locator('.settings-secret-code').innerText()
      ).trim();
      expect(createdToken).toMatch(/^fdb_pat_/);

      // Verify token entry appears in the token list with its prefix
      const tokenRow = page
        .locator('.settings-row', { hasText: 'CI Reader' })
        .first();
      await expect(tokenRow).toBeVisible();
      const displayedPrefix = (
        await tokenRow.locator('.settings-mono-badge').innerText()
      )
        .replace(/…$/, '')
        .trim();
      expect(displayedPrefix.length).toBeGreaterThanOrEqual(8);
      expect(createdToken.startsWith(displayedPrefix)).toBe(true);
      await expect(tokenRow).toContainText('read');

      // Rotate the token -> verify new plaintext fdb_pat_... is displayed
      await tokenRow.getByRole('button', { name: '轮换' }).click();
      await page.getByRole('button', { name: '确认轮换' }).click();

      await expect(revealBanner).toContainText('已轮换令牌「CI Reader」', {
        timeout: 10_000,
      });
      const rotatedToken = (
        await revealBanner.locator('.settings-secret-code').innerText()
      ).trim();
      expect(rotatedToken).toMatch(/^fdb_pat_/);
      expect(rotatedToken).not.toBe(createdToken);

      // Revoke the token -> verify revoked state updates cleanly in UI
      await tokenRow.getByRole('button', { name: '吊销' }).click();
      await page.getByRole('button', { name: '确认吊销' }).click();

      await expect(
        tokenRow.locator('.settings-pill.is-danger', { hasText: '已吊销' }),
      ).toBeVisible({ timeout: 10_000 });
      await expect(tokenRow.getByRole('button', { name: '轮换' })).toHaveCount(
        0,
      );
      await expect(tokenRow.getByRole('button', { name: '吊销' })).toHaveCount(
        0,
      );

      // Verify Enterprise OIDC SSO create & delete UI controls
      await page.getByRole('button', { name: '添加 OIDC' }).click();
      await page.locator('#oidc-slug-input').fill('okta-e2e');
      await page.locator('#oidc-name-input').fill('Okta 企业账号');
      await page.locator('#oidc-issuer-input').fill('https://idp.example.com');
      await page.locator('#oidc-client-id').fill('fdbase-e2e-client');
      await page.getByRole('button', { name: '保存配置' }).click();

      const oidcRow = page
        .locator('.settings-row', { hasText: 'Okta 企业账号' })
        .first();
      await expect(oidcRow).toBeVisible({ timeout: 10_000 });
      await expect(oidcRow).toContainText('okta-e2e');

      await oidcRow.getByRole('button', { name: '删除' }).click();
      await page.getByRole('button', { name: '确认删除' }).click();
      await expect(
        page.locator('.settings-row', { hasText: 'Okta 企业账号' }),
      ).toHaveCount(0, { timeout: 10_000 });

      monitor.assertZeroErrors();
    });
  });

  test('Passcode-Protected Share Link, Anonymous PublicShareView, and Admin UI Revoke', async () => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;

    await withIsolatedPage(async (page) => {
      const monitor = attachZeroErrorMonitors(page);
      await ensureAuthenticatedAdmin(page, activeServer);
      const navRail = page.locator('nav[aria-label="主导航"]');

      const kbDocTitle = '对外公开设计稿';
      const kbDocBody = 'FDBASE_PUBLIC_SHARE_BODY_OK';

      // Create a Knowledge Workspace document via real KbView UI
      await navRail.getByRole('button', { name: '知识工作区' }).click();
      await page.getByRole('button', { name: '新建文档', exact: true }).click();
      await page.locator('#kb-new-doc-title').fill(kbDocTitle);

      const createDocRespPromise = page.waitForResponse(
        (resp) =>
          resp.url().includes('/api/v1/kb/documents') &&
          resp.request().method() === 'POST' &&
          resp.status() < 400,
      );
      await page
        .getByRole('button', { name: '创建并编辑', exact: true })
        .click();
      const createDocResp = await createDocRespPromise;
      const createdDoc = (await createDocResp.json()) as {
        id?: string;
        space_id?: string;
      };
      expect(createdDoc.id, 'Expected created KB document id').toBeTruthy();
      expect(
        createdDoc.space_id,
        'Expected created KB space_id',
      ).toBeTruthy();

      const kbEditor = page.locator('.kb-editor-textarea');
      await expect(kbEditor).toBeVisible();
      await kbEditor.fill(`# ${kbDocTitle}\n\n${kbDocBody}`);
      const saveDocBtn = page.getByRole('button', { name: '保存', exact: true });
      await expect(saveDocBtn).toBeEnabled();
      await saveDocBtn.click();
      await expect(saveDocBtn).toBeDisabled({ timeout: 10_000 });

      // Create passcode-protected share link via authenticated POST /api/v1/shares
      // (Missing UI creation control is asserted separately in the next test.)
      const authToken = await page.evaluate(() =>
        window.localStorage.getItem('fdbase_token'),
      );
      expect(
        authToken,
        'Expected authenticated fdbase_token in localStorage',
      ).toBeTruthy();

      const shareCreateResp = await page.request.post(
        `${activeServer.baseUrl}/api/v1/shares`,
        {
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          data: {
            space_id: createdDoc.space_id,
            resource_kind: 'kb_document',
            resource_id: createdDoc.id,
            title: kbDocTitle,
            passcode: '4321',
            expires_in_hours: 24,
          },
        },
      );
      expect(shareCreateResp.status()).toBeLessThan(300);
      const sharePayload = (await shareCreateResp.json()) as {
        share_token?: string;
        share_path?: string;
      };
      expect(sharePayload.share_path).toMatch(/^\/share\/.+/);
      const sharePath = sharePayload.share_path as string;

      // Verify share link appears in SettingsView -> 安全与令牌 -> 外部只读分享链
      await navRail.getByRole('button', { name: '系统设置' }).click();
      await page
        .locator('nav[aria-label="设置分组"]')
        .getByRole('button', { name: '安全与令牌' })
        .click();
      const shareRow = page
        .locator('.settings-row', { hasText: kbDocTitle })
        .first();
      await expect(shareRow).toBeVisible({ timeout: 10_000 });
      await expect(shareRow).toContainText('提取码保护');

      // Open fresh unauthenticated BrowserContext (zero localStorage, zero cookies)
      await withIsolatedPage(async (anonPage) => {
        const anonPageErrors: string[] = [];
        const anonServerErrors: string[] = [];

        anonPage.on('pageerror', (err) => {
          anonPageErrors.push(err.stack ?? err.message);
        });
        anonPage.on('response', (resp) => {
          if (resp.status() >= 500) {
            anonServerErrors.push(
              `${resp.status()} ${resp.request().method()} ${resp.url()}`,
            );
          }
        });

        await anonPage.goto(`${activeServer.baseUrl}${sharePath}`, {
          waitUntil: 'networkidle',
        });

        // Verify passcode unlock form renders
        await expect(
          anonPage.getByRole('heading', { name: '输入提取码查看内容' }),
        ).toBeVisible({ timeout: 10_000 });
        await expect(anonPage.getByText(kbDocBody)).toHaveCount(0);

        // Submit wrong passcode (0000) -> user-friendly Chinese error & body hidden
        await anonPage.locator('#public-share-passcode').fill('0000');
        await anonPage.getByRole('button', { name: '解锁查看' }).click();
        await expect(
          anonPage.locator('.public-share-banner-error'),
        ).toContainText('提取码不正确', { timeout: 10_000 });
        await expect(anonPage.getByText(kbDocBody)).toHaveCount(0);

        // Submit correct passcode (4321) -> read-only doc title & body render cleanly
        await anonPage.locator('#public-share-passcode').fill('4321');
        await anonPage.getByRole('button', { name: '解锁查看' }).click();

        await expect(
          anonPage.locator('.public-share-title', { hasText: kbDocTitle }),
        ).toBeVisible({ timeout: 10_000 });
        await expect(
          anonPage.locator('.public-share-body', { hasText: kbDocBody }),
        ).toBeVisible({ timeout: 5_000 });
        await expect(
          anonPage.locator('nav[aria-label="主导航"]'),
        ).toHaveCount(0);
        await expect(anonPage.locator('.kb-editor-textarea')).toHaveCount(0);
        await expect(
          anonPage.getByRole('button', { name: '保存' }),
        ).toHaveCount(0);

        // Back in authenticated admin page: revoke the share link in the UI
        await shareRow.getByRole('button', { name: '吊销链接' }).click();
        await page.getByRole('button', { name: '确认吊销' }).click();
        await expect(
          shareRow.locator('.settings-pill.is-danger', { hasText: '已吊销' }),
        ).toBeVisible({ timeout: 10_000 });

        // Reload anonymous page -> immediately shows expired/revoked state & hides body
        await anonPage.reload({ waitUntil: 'networkidle' });
        await expect(
          anonPage.getByRole('heading', { name: '此分享链接已过期或被吊销' }),
        ).toBeVisible({ timeout: 10_000 });
        await expect(anonPage.getByText(kbDocBody)).toHaveCount(0);

        expect(
          anonPageErrors,
          `Unexpected anonymous pageerror:\n${anonPageErrors.join('\n')}`,
        ).toEqual([]);
        expect(
          anonServerErrors,
          `Unexpected anonymous HTTP 5xx:\n${anonServerErrors.join('\n')}`,
        ).toEqual([]);
      });

      monitor.assertZeroErrors();
    });
  });

  test('SettingsView exposes a UI control to create a share link', async () => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;

    await withIsolatedPage(async (page) => {
      await ensureAuthenticatedAdmin(page, activeServer);
      const navRail = page.locator('nav[aria-label="主导航"]');

      await navRail.getByRole('button', { name: '系统设置' }).click();
      await page
        .locator('nav[aria-label="设置分组"]')
        .getByRole('button', { name: '安全与令牌' })
        .click();
      await expect(
        page.getByRole('heading', { name: '外部只读分享链' }),
      ).toBeVisible();

      // Strict assertion: SettingsView should provide a UI button to create a share link
      await expect(
        page.getByRole('button', { name: /新建分享|创建分享|添加分享/ }),
      ).toBeVisible({ timeout: 3_000 });
    });
  });
});
