import { chromium, expect, test, type Page } from '@playwright/test';
import {
  attachZeroErrorMonitors,
  startIsolatedServer,
  type IsolatedServerHandle,
} from './helpers';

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

test.describe('Stage 4 UI Interactions: IME Guard, Cmd+K Palette, All-View Smoke & Theme', () => {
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

  test('Chinese Pinyin IME guard, Cmd/Ctrl+K Command Palette, All-View smoke & Dark/Light theme overflow check', async () => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;

    await withIsolatedPage(async (page) => {
    const server = activeServer;
    const monitor = attachZeroErrorMonitors(page);
    const adminEmail = 'admin@fdbase.test';
    const adminPass = 'AdminPass123!';
    const folderName = 'E2E 知识目录';
    const docTitle = 'UI 交互验证文档';
    const docContent = `# ${docTitle}\n\n验证 T23 Hook 重构后的知识库持久化能力。`;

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

    // -----------------------------------------------------------------------
    // 0. Setup initialization with Fake LLM provider + create a conversation
    // -----------------------------------------------------------------------
    await page.goto(server.baseUrl, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: '配置你的工作台' })).toBeVisible();

    await page.locator('#setup-site-name').fill('FDBase UI E2E');
    await page.locator('#setup-space-name').fill('默认空间');
    await page.locator('#setup-email').fill(adminEmail);
    await page.locator('#setup-display-name').fill('E2E Admin');
    await page.locator('#setup-password').fill(adminPass);

    await page.getByRole('button', { name: /配置首个模型服务/ }).click();
    await page.locator('#setup-provider-protocol').selectOption('ollama');
    await page.locator('#setup-provider-base-url').fill(server.fakeLlmBaseUrl);
    await page.locator('#setup-provider-model').fill('qwen2.5:7b');

    await page.getByRole('button', { name: '完成初始化并测试连通性' }).click();

    const navRail = page.locator('nav[aria-label="主导航"]');
    await expect(navRail).toBeVisible({ timeout: 20_000 });

    // Create a new conversation in ChatCanvas
    await page.locator('button[aria-label="新建对话"]').click();
    await page.locator('#new-conv-title').fill('IME 与交互验证会话');
    await page.getByRole('button', { name: '创建并进入' }).click();

    const composer = page.locator('.composer-textarea');
    await expect(composer).toBeVisible();

    // -----------------------------------------------------------------------
    // 1. Chinese Pinyin IME Composition Guard (isComposing / keyCode 229)
    // -----------------------------------------------------------------------
    const streamRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/messages/stream')) {
        streamRequests.push(req.url());
      }
    });

    await composer.focus();
    await composer.fill('nihao');

    // Dispatch compositionstart followed by Enter both via compositionstart state
    // and via KeyboardEvent(isComposing: true, keyCode: 229)
    await composer.evaluate((el) => {
      el.dispatchEvent(
        new CompositionEvent('compositionstart', {
          bubbles: true,
          cancelable: true,
          data: 'nihao',
        }),
      );

      const enterDuringComposition = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(enterDuringComposition);

      const enterKeyCode229 = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(enterKeyCode229, 'keyCode', { value: 229 });
      Object.defineProperty(enterKeyCode229, 'which', { value: 229 });
      el.dispatchEvent(enterKeyCode229);
    });

    await page.waitForTimeout(400);
    expect(
      streamRequests,
      'Enter during IME composition must NOT trigger /messages/stream',
    ).toHaveLength(0);
    await expect(composer).toHaveValue('nihao');

    // End composition and also verify standalone keyCode 229 guard
    await composer.evaluate((el) => {
      el.dispatchEvent(
        new CompositionEvent('compositionend', {
          bubbles: true,
          cancelable: true,
          data: 'nihao',
        }),
      );

      const standaloneKeyCode229 = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(standaloneKeyCode229, 'keyCode', { value: 229 });
      Object.defineProperty(standaloneKeyCode229, 'which', { value: 229 });
      el.dispatchEvent(standaloneKeyCode229);
    });

    await page.waitForTimeout(200);
    expect(
      streamRequests,
      'Standalone keyCode 229 Enter must NOT trigger /messages/stream',
    ).toHaveLength(0);
    await expect(composer).toHaveValue('nihao');

    // Commit Chinese text and press normal Enter -> must submit once and stream reply
    await composer.fill('你好世界，请确认收到');
    await composer.focus();
    await page.keyboard.press('Enter');

    await expect
      .poll(() => streamRequests.length, {
        message: 'Expected /messages/stream to be called once on normal Enter',
        timeout: 15_000,
      })
      .toBe(1);
    await expect(composer).toHaveValue('');
    await expect(
      page.locator('.md-paragraph', { hasText: '收到你的消息' }).first(),
    ).toBeVisible({ timeout: 20_000 });

    // -----------------------------------------------------------------------
    // 2. Cmd+K / Ctrl+K Command Palette & Esc Keyboard Navigation
    // -----------------------------------------------------------------------
    const paletteDialog = page.locator('.cmd-palette-popup');
    const paletteInput = page.locator('.cmd-palette-input');

    // Open with Control+k
    await page.keyboard.press('Control+k');
    await expect(paletteDialog).toBeVisible();
    await expect(paletteInput).toBeFocused();

    // Close with Escape
    await page.keyboard.press('Escape');
    await expect(paletteDialog).toHaveCount(0);

    // Re-open with Meta+k, search for 知识工作区, and activate via Enter
    await page.keyboard.press('Meta+k');
    await expect(paletteDialog).toBeVisible();
    await expect(paletteInput).toBeFocused();
    await paletteInput.fill('知识工作区');

    const kbOption = page
      .locator('[role="listbox"][aria-label="搜索结果"]')
      .getByRole('option', { name: /打开知识工作区/ });
    await expect(kbOption).toBeVisible();
    await expect(kbOption).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');

    await expect(paletteDialog).toHaveCount(0);
    await expect(page.locator('.kb-roster')).toBeVisible();
    await expect(navRail.locator('button[aria-label="知识工作区"]')).toHaveAttribute(
      'aria-current',
      'page',
    );

    // -----------------------------------------------------------------------
    // 3. All-View Post-Refactor Smoke (6 sections) & Dark/Light Theme Toggle
    // -----------------------------------------------------------------------
    // 3.1 Knowledge Base (KbView + useKb): create folder, create doc, edit & save
    await page.locator('button[aria-label="新建文件夹"]').click();
    await page.locator('#kb-new-folder-name').fill(folderName);
    await page.getByRole('button', { name: '创建', exact: true }).click();
    await expect(page.locator('.kb-roster')).toContainText(folderName);

    await page.getByRole('button', { name: '新建文档', exact: true }).click();
    await page.locator('#kb-new-doc-title').fill(docTitle);
    await page.getByRole('button', { name: '创建并编辑', exact: true }).click();

    const kbEditor = page.locator('.kb-editor-textarea');
    await expect(kbEditor).toBeVisible();
    await kbEditor.fill(docContent);

    const saveDocBtn = page.getByRole('button', { name: '保存', exact: true });
    await expect(saveDocBtn).toBeEnabled();
    await saveDocBtn.click();
    await expect(saveDocBtn).toBeDisabled({ timeout: 10_000 });

    // 3.2 Tables (TablesView + useTables): create table & verify grid + record count
    await navRail.getByRole('button', { name: '多维表格' }).click();
    await page.locator('button[aria-label="新建数据表"]').click();
    await page.getByRole('button', { name: /客户跟进 CRM/ }).click();
    await expect(page.locator('#tbl-create-name')).toHaveValue('客户跟进表');
    await page.getByRole('button', { name: '创建数据表' }).click();

    await expect(page.locator('.tables-grid')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.tables-footer')).toContainText('共 0 条记录');

    // Re-enter Knowledge Workspace to verify folder + doc persistence from backend
    await navRail.getByRole('button', { name: '知识工作区' }).click();
    await expect(page.locator('.kb-roster')).toContainText(folderName);
    await expect(page.locator('.kb-roster')).toContainText(docTitle);
    await expect(page.locator('.kb-editor-textarea')).toHaveValue(docContent);

    // 3.3 Approvals (ApprovalsView + useApprovals): visit Approvals queue
    await navRail.getByRole('button', { name: '审批中心' }).click();
    await expect(page.locator('.approvals-center')).toBeVisible();
    const approvalsTabs = page.locator('[role="tablist"][aria-label="审批状态筛选"]');
    await expect(approvalsTabs).toBeVisible();
    await approvalsTabs.getByRole('tab', { name: /全部/ }).click();
    await expect(approvalsTabs.getByRole('tab', { name: /全部/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // 3.4 Extensions (ExtensionsView): visit all Extensions Center tabs
    await navRail.getByRole('button', { name: '扩展中心' }).click();
    const extNav = page.locator('nav[aria-label="扩展中心分组"]');
    await expect(extNav).toBeVisible();
    await expect(page.getByRole('heading', { name: 'MCP 连接器' })).toBeVisible();

    await extNav.getByRole('button', { name: '空间技能' }).click();
    await expect(
      page.getByRole('heading', { name: '空间技能 (SKILL.md)' }),
    ).toBeVisible();

    await extNav.getByRole('button', { name: 'Wire 插件与反向 MCP' }).click();
    await expect(
      page.getByRole('heading', { name: 'Wire 插件与反向 MCP' }),
    ).toBeVisible();

    // 3.5 Settings (SettingsView + useSettings): switch sub-tabs
    await navRail.getByRole('button', { name: '系统设置' }).click();
    const settingsNav = page.locator('nav[aria-label="设置分组"]');
    await expect(settingsNav).toBeVisible();
    await expect(page.getByRole('heading', { name: '空间管理' })).toBeVisible();

    await settingsNav.getByRole('button', { name: '核心插件' }).click();
    await expect(page.getByRole('heading', { name: '核心插件' })).toBeVisible();

    await settingsNav.getByRole('button', { name: '安全与令牌' }).click();
    await expect(page.getByRole('heading', { name: '安全与令牌' })).toBeVisible();

    // 3.6 Chat (ChatCanvas + useChatCanvas): return to conversation cleanly
    await navRail.getByRole('button', { name: '对话工作台' }).click();
    await expect(composer).toBeVisible();
    await expect(
      page.locator('.md-paragraph', { hasText: '收到你的消息' }).first(),
    ).toBeVisible();

    // 3.7 Theme Toggle (Light <-> Dark) & Zero Horizontal Layout Overflow
    const themeToggleBtn = page.locator(
      'header.window-bar button[aria-label="切换深色模式"], header.window-bar button[aria-label="切换浅色模式"]',
    );
    await expect(themeToggleBtn).toBeVisible();

    // First toggle sets explicit 'dark' (or 'light') on documentElement.dataset.theme
    await themeToggleBtn.click();
    const firstTheme = await page.evaluate(
      () => document.documentElement.dataset.theme,
    );
    expect(firstTheme === 'dark' || firstTheme === 'light').toBe(true);
    await assertNoHorizontalOverflow(`theme=${String(firstTheme)}`);

    // Second toggle switches to the opposite explicit theme
    const expectedSecondTheme = firstTheme === 'dark' ? 'light' : 'dark';
    await themeToggleBtn.click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe(expectedSecondTheme);
    await assertNoHorizontalOverflow(`theme=${expectedSecondTheme}`);

    // -----------------------------------------------------------------------
    // 4. Zero Errors (0 console.error, 0 pageerror, 0 HTTP 5xx)
    // -----------------------------------------------------------------------
    monitor.assertZeroErrors();
    });
  });
});
