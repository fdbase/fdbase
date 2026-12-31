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

test.describe('Stage 5 E2E: CollabDrawer & SourcePreviewSheet Provenance', () => {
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

  test('KB anchored collab threads, mentions, replies, persistence, refinery BBox chunks & ChatCanvas citation preview', async () => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;

    await withIsolatedPage(async (page) => {
      const monitor = attachZeroErrorMonitors(page);
      const adminEmail = 'admin@fdbase.test';
      const adminPass = 'AdminPass123!';
      const spaceName = '默认空间';
      const docTitle = '核心架构手册';
      const docMarkdown = [
        '# 架构总览',
        '',
        '系统采用四层微内核。',
        '',
        '## 存储引擎',
        '',
        '基于 PostgreSQL 17。',
        '',
        '--- page 2 ---',
        '',
        '## 灾备恢复',
        '',
        '支持单命令原子备份与恢复。',
      ].join('\n');

      const anchorQuote = '基于 PostgreSQL 17';
      const threadComment = '请 @admin 确认这里的 PG17 索引策略';
      const replyText = '已确认并补齐 GIN 索引';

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

      // -----------------------------------------------------------------------
      // 1. Setup & Create Multi-Section KB Document
      // -----------------------------------------------------------------------
      await page.goto(activeServer.baseUrl, { waitUntil: 'networkidle' });
      await expect(
        page.getByRole('heading', { name: '配置你的工作台' }),
      ).toBeVisible();

      await page.locator('#setup-site-name').fill('FDBase CollabRefinery E2E');
      await page.locator('#setup-space-name').fill(spaceName);
      await page.locator('#setup-email').fill(adminEmail);
      await page.locator('#setup-display-name').fill('Collab Admin');
      await page.locator('#setup-password').fill(adminPass);

      await page.getByRole('button', { name: /配置首个模型服务/ }).click();
      await page.locator('#setup-provider-protocol').selectOption('ollama');
      await page
        .locator('#setup-provider-base-url')
        .fill(activeServer.fakeLlmBaseUrl);
      await page.locator('#setup-provider-model').fill('qwen2.5:7b');

      await page.getByRole('button', { name: '完成初始化并测试连通性' }).click();

      const navRail = page.locator('nav[aria-label="主导航"]');
      await expect(navRail).toBeVisible({ timeout: 20_000 });

      // Navigate to 知识库 and create 核心架构手册
      await navRail.locator('button[aria-label="知识库"]').click();
      await expect(page.locator('.kb-shell')).toBeVisible();

      await page.getByRole('button', { name: '新建文档', exact: true }).click();
      await page.locator('#kb-new-doc-title').fill(docTitle);
      await page.getByRole('button', { name: '创建并编辑', exact: true }).click();

      const kbEditor = page.locator('.kb-editor-textarea');
      await expect(kbEditor).toBeVisible({ timeout: 10_000 });
      await kbEditor.fill(docMarkdown);

      const saveDocBtn = page.getByRole('button', { name: '保存', exact: true });
      await expect(saveDocBtn).toBeEnabled();
      await saveDocBtn.click();
      await expect(saveDocBtn).toBeDisabled({ timeout: 10_000 });
      await assertNoHorizontalOverflow('KbView saved multi-section document');

      // -----------------------------------------------------------------------
      // 2. KbView CollabDrawer: Anchored Thread, @ Mention, Reply, Resolve & PG17 Persistence
      // -----------------------------------------------------------------------
      await page
        .locator('.kb-doc-topbar-right')
        .getByRole('button', { name: '协同批注' })
        .click();

      const sheet = page.locator('.tone-sheet-popup');
      await expect(sheet).toBeVisible({ timeout: 10_000 });
      await expect(sheet.locator('.tone-sheet-title')).toContainText('协同批注');

      // Active presence bar renders
      const presenceBar = sheet.locator('.collab-presence-bar');
      await expect(presenceBar).toBeVisible();
      await expect(presenceBar).toContainText('在线查看');

      // Create anchored thread with @admin mention
      await sheet.locator('input[aria-label="锚定引用片段"]').fill(anchorQuote);
      await sheet.locator('textarea[aria-label="新批注内容"]').fill(threadComment);
      await sheet.locator('button.collab-submit-btn').click();

      const threadCard = sheet.locator('article.collab-thread-card').first();
      await expect(threadCard).toBeVisible({ timeout: 10_000 });
      await expect(threadCard.locator('.collab-anchor-quote')).toContainText(
        anchorQuote,
      );
      await expect(threadCard.locator('.collab-mention-token')).toHaveText(
        '@admin',
      );
      await expect(threadCard.locator('.collab-comment-body').first()).toContainText(
        '确认这里的 PG17 索引策略',
      );

      // Post a reply inside the thread
      await threadCard.locator('input[aria-label="回复批注"]').fill(replyText);
      await threadCard.locator('button[aria-label="发送回复"]').click();
      await expect(
        threadCard.locator('.collab-comment-item.is-reply'),
      ).toContainText(replyText, { timeout: 10_000 });

      // Resolve thread & verify status filter tabs
      await threadCard
        .locator('.collab-thread-actions')
        .getByRole('button', { name: '解决' })
        .click();
      await expect(
        threadCard.locator('.collab-status-dot.is-resolved'),
      ).toBeVisible({ timeout: 10_000 });
      await expect(
        threadCard
          .locator('.collab-thread-actions')
          .getByRole('button', { name: '重新打开' }),
      ).toBeVisible();

      const filterTabs = sheet.locator('[role="tablist"][aria-label="按批注状态筛选"]');
      await filterTabs.getByRole('tab', { name: '已解决' }).click();
      await expect(sheet.locator('article.collab-thread-card')).toHaveCount(1);

      await filterTabs.getByRole('tab', { name: '未解决' }).click();
      await expect(sheet.locator('article.collab-thread-card')).toHaveCount(0);
      await expect(sheet.locator('.collab-empty-state')).toBeVisible();

      await filterTabs.getByRole('tab', { name: '全部' }).click();
      await expect(sheet.locator('article.collab-thread-card')).toHaveCount(1);

      // Close drawer, reload page, reopen document and CollabDrawer -> verify PG17 persistence
      await sheet.locator('button[aria-label="关闭"]').click();
      await expect(sheet).toHaveCount(0);

      await page.reload({ waitUntil: 'networkidle' });
      await expect(navRail).toBeVisible({ timeout: 20_000 });
      await navRail.locator('button[aria-label="知识库"]').click();
      await expect(page.locator('.kb-roster')).toBeVisible();

      const docRowBtn = page.locator('.kb-tree-row', { hasText: docTitle }).first();
      await expect(docRowBtn).toBeVisible({ timeout: 10_000 });
      await docRowBtn.click();
      await expect(page.locator('.kb-doc-topbar')).toBeVisible({ timeout: 10_000 });

      await page
        .locator('.kb-doc-topbar-right')
        .getByRole('button', { name: '协同批注' })
        .click();
      await expect(sheet).toBeVisible({ timeout: 10_000 });

      const persistedThread = sheet.locator('article.collab-thread-card').first();
      await expect(persistedThread).toBeVisible({ timeout: 10_000 });
      await expect(persistedThread.locator('.collab-anchor-quote')).toContainText(
        anchorQuote,
      );
      await expect(persistedThread.locator('.collab-mention-token')).toHaveText(
        '@admin',
      );
      await expect(
        persistedThread.locator('.collab-comment-item.is-reply'),
      ).toContainText(replyText);
      await expect(
        persistedThread.locator('.collab-status-dot.is-resolved'),
      ).toBeVisible();

      await sheet.locator('button[aria-label="关闭"]').click();
      await expect(sheet).toHaveCount(0);

      // -----------------------------------------------------------------------
      // 3. KbView SourcePreviewSheet: Document Refinery & Layout BBox Provenance
      // -----------------------------------------------------------------------
      await page
        .locator('.kb-doc-topbar-right')
        .getByRole('button', { name: '溯源切片' })
        .click();
      await expect(sheet).toBeVisible({ timeout: 10_000 });
      await expect(sheet.locator('.tone-sheet-title')).toContainText(
        '溯源切片预览',
      );

      // Trigger refinement (either 立即提炼切片 or 重新提炼)
      const refineNowBtn = sheet.getByRole('button', { name: '立即提炼切片' });
      const reprocessBtn = sheet.getByRole('button', { name: '重新提炼' });
      await expect(refineNowBtn.or(reprocessBtn)).toBeVisible({
        timeout: 10_000,
      });
      if (await refineNowBtn.isVisible()) {
        await refineNowBtn.click();
      } else {
        await reprocessBtn.click();
      }

      await expect(sheet.locator('.source-status-pill')).toContainText('已就绪', {
        timeout: 20_000,
      });

      const chunkList = sheet.locator('.source-chunk-list');
      await expect(chunkList).toBeVisible();
      const chunkRows = sheet.locator('.source-chunk-row');
      await expect
        .poll(() => chunkRows.count(), { timeout: 10_000 })
        .toBeGreaterThanOrEqual(2);

      // Verify heading hierarchy breadcrumbs & page indicators across chunks
      await expect(chunkList).toContainText('架构总览');
      await expect(chunkList).toContainText('存储引擎');
      await expect(chunkList).toContainText('灾备恢复');
      await expect(chunkList).toContainText('第 1 页');
      await expect(chunkList).toContainText('第 2 页');

      // Verify Layout BBox highlight renders with zero horizontal overflow
      await expect(sheet.locator('.source-bbox-page')).toBeVisible();
      await expect(sheet.locator('.source-bbox-highlight')).toBeVisible();
      await assertNoHorizontalOverflow('SourcePreviewSheet in KbView');

      // Switch to the page-2 灾备恢复 chunk and verify active chunk detail updates
      const drChunkRow = sheet
        .locator('.source-chunk-row', { hasText: '灾备恢复' })
        .first();
      await expect(drChunkRow).toBeVisible();
      await drChunkRow.click();
      await expect(drChunkRow).toHaveAttribute('aria-pressed', 'true');
      await expect(sheet.locator('.source-chunk-heading-path')).toContainText(
        '灾备恢复',
      );
      await expect(sheet.locator('.source-chunk-badge')).toContainText('第 2 页');
      await expect(sheet.locator('.source-chunk-text')).toContainText(
        '支持单命令原子备份与恢复',
      );
      await expect(sheet.locator('.source-bbox-highlight')).toBeVisible();

      await sheet.locator('button[aria-label="关闭"]').click();
      await expect(sheet).toHaveCount(0);

      // -----------------------------------------------------------------------
      // 4. ChatCanvas Citation Click Opens SourcePreviewSheet Provenance Preview
      // -----------------------------------------------------------------------
      await navRail.locator('button[aria-label="对话工作台"]').click();
      await page.locator('button[aria-label="新建对话"]').click();
      await page.locator('#new-conv-space').selectOption({ label: spaceName });
      await page.locator('#new-conv-title').fill('溯源切片验证会话');
      await page.getByRole('button', { name: '创建并进入' }).click();

      const composer = page.locator('.composer-textarea');
      await expect(composer).toBeVisible({ timeout: 10_000 });

      // Reference 核心架构手册 via @ mention picker
      await page.locator('button[aria-label="引用知识库文档"]').click();
      const mentionList = page.locator(
        '[role="listbox"][aria-label="选择要引用的知识库文档"]',
      );
      await expect(mentionList).toBeVisible();
      await mentionList
        .getByRole('option', { name: new RegExp(docTitle) })
        .click();
      await expect(page.locator('.composer-citation-chip')).toContainText(
        docTitle,
      );

      // Send message and wait for Fake LLM reply + .chat-citation-pill
      await composer.fill('请结合核心架构手册说明存储引擎和灾备恢复方案');
      await page.locator('.composer-send-btn').click();

      await expect(
        page.locator('.chat-row.is-agent .md-paragraph').first(),
      ).toBeVisible({ timeout: 20_000 });

      const citationPill = page
        .locator('.chat-citation-pill', { hasText: docTitle })
        .first();
      await expect(citationPill).toBeVisible({ timeout: 10_000 });

      // Click citation pill -> opens SourcePreviewSheet with refined provenance chunks
      await citationPill.click();
      await expect(sheet).toBeVisible({ timeout: 10_000 });
      await expect(sheet.locator('.tone-sheet-title')).toContainText(
        '溯源切片预览',
      );
      await expect(sheet.locator('.tone-sheet-desc')).toContainText(docTitle);
      await expect(sheet.locator('.source-status-pill')).toContainText('已就绪', {
        timeout: 15_000,
      });
      await expect(sheet.locator('.source-chunk-heading-path')).toBeVisible();
      await expect(sheet.locator('.source-bbox-highlight')).toBeVisible();
      await assertNoHorizontalOverflow('SourcePreviewSheet opened from ChatCanvas');

      // Click 打开原文 if present (navigates back to KB doc), otherwise close sheet
      const openSourceBtn = sheet.getByRole('button', { name: '打开原文' });
      if (await openSourceBtn.isVisible()) {
        await openSourceBtn.click();
        await expect(sheet).toHaveCount(0);
        await expect(page.locator('.kb-doc-topbar')).toBeVisible({
          timeout: 10_000,
        });
      } else {
        await sheet.locator('button[aria-label="关闭"]').click();
        await expect(sheet).toHaveCount(0);
      }

      // Verify zero horizontal overflow across Dark and Light themes
      await checkBothThemesNoOverflow('Post-citation preview navigation');

      // -----------------------------------------------------------------------
      // 5. Assert Zero Errors (0 console.error, 0 pageerror, 0 HTTP 5xx)
      // -----------------------------------------------------------------------
      monitor.assertZeroErrors();
    });
  });
});
