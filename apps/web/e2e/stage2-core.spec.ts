import { expect, test } from '@playwright/test';
import {
  attachZeroErrorMonitors,
  startIsolatedServer,
  type IsolatedServerHandle,
} from './helpers';

test.describe('Stage 2 Core E2E against real fdbased + web/dist', () => {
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

  test('Setup, Login, Space/KB/@ citation, ThinkingRow + XSS stripping, HITL table write, and Core Plugin toggle', async ({
    page,
  }) => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }

    const monitor = attachZeroErrorMonitors(page);
    const adminEmail = 'admin@fdbase.test';
    const adminPass = 'AdminPass123!';
    const spaceName = 'E2E 研发空间';
    const kbDocTitle = 'FDBase 架构手册';
    const tableName = '客户跟进表';

    // -----------------------------------------------------------------------
    // 1. Setup initialization + Ollama provider pointing to Fake LLM + Login
    // -----------------------------------------------------------------------
    await page.goto(server.baseUrl, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: '配置你的工作台' })).toBeVisible();

    await page.locator('#setup-site-name').fill('FDBase E2E');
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

    // Sign out and log back in via LoginView
    await navRail.locator('button.nav-user-avatar').click();
    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByRole('heading', { name: /登录 FDBase E2E/ })).toBeVisible();

    await page.locator('#login-email').fill(adminEmail);
    await page.locator('#login-password').fill(adminPass);
    await page.getByRole('button', { name: '登录' }).click();
    await expect(navRail).toBeVisible({ timeout: 15_000 });

    // -----------------------------------------------------------------------
    // 2. Create Space + KB Markdown doc + @ citation + ThinkingRow + XSS check
    // -----------------------------------------------------------------------
    await navRail.getByRole('button', { name: '系统设置' }).click();
    await expect(page.getByRole('heading', { name: '空间管理' })).toBeVisible();

    await page.getByRole('button', { name: '新建空间' }).click();
    await page.locator('#space-name-input').fill(spaceName);
    await page.locator('#space-desc-input').fill('Playwright E2E 隔离空间');
    await page.getByRole('button', { name: '创建空间' }).click();
    await expect(page.getByText(`已创建空间「${spaceName}」`)).toBeVisible();

    // Navigate to Knowledge Workspace, switch to the new space, and create a Markdown document
    await navRail.getByRole('button', { name: '知识工作区' }).click();
    const kbSpaceSelect = page.locator('select[aria-label="选择所属空间"]');
    await expect(kbSpaceSelect).toBeVisible();
    await kbSpaceSelect.selectOption({ label: spaceName });

    await page.getByRole('button', { name: '新建文档', exact: true }).click();
    await page.locator('#kb-new-doc-title').fill(kbDocTitle);
    await page.getByRole('button', { name: '创建并编辑', exact: true }).click();

    const kbEditor = page.locator('.kb-editor-textarea');
    await expect(kbEditor).toBeVisible();
    await kbEditor.fill(
      `# ${kbDocTitle}\n\nFDBase 是一个单实例安全底座，支持知识库检索与人工审批。`,
    );
    const saveDocBtn = page.getByRole('button', { name: '保存', exact: true });
    await expect(saveDocBtn).toBeEnabled();
    await saveDocBtn.click();
    await expect(saveDocBtn).toBeDisabled({ timeout: 10_000 });

    // Return to ChatCanvas, create a conversation in the new space
    await navRail.getByRole('button', { name: '对话工作台' }).click();
    await page.locator('button[aria-label="新建对话"]').click();
    await page.locator('#new-conv-space').selectOption({ label: spaceName });
    await page.locator('#new-conv-title').fill('E2E 主线验证');
    await page.getByRole('button', { name: '创建并进入' }).click();

    const composer = page.locator('.composer-textarea');
    await expect(composer).toBeVisible();

    // Attach @ KB citation via the mention button
    await page.locator('button[aria-label="引用知识库文档"]').click();
    const mentionList = page.locator('[role="listbox"][aria-label="选择要引用的知识库文档"]');
    await expect(mentionList).toBeVisible();
    await mentionList.getByRole('option', { name: new RegExp(kbDocTitle) }).click();
    await expect(page.locator('.composer-citation-chip')).toContainText(kbDocTitle);

    // Send prompt triggering read-only kb_search tool + Markdown XSS/safe links
    await composer.fill('TRIGGER_KB_SEARCH 请检索知识库并输出参考链接');
    await page.locator('.composer-send-btn').click();

    // Wait for assistant response and ThinkingRow
    await expect(
      page.locator('.md-paragraph', { hasText: '已完成知识库检索' }).first(),
    ).toBeVisible({ timeout: 20_000 });
    const thinkingTrigger = page.locator('.thinking-row-trigger').first();
    await expect(thinkingTrigger).toBeVisible();
    await thinkingTrigger.click();
    await expect(page.locator('.thinking-row-details').first()).toContainText('kb_search');

    // Verify isWebLink XSS stripping & safe external link attributes
    await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
    await expect(page.locator('.md-unsafe-link', { hasText: 'xss' })).toBeVisible();
    const safeLink = page.locator('a.md-link[href="https://example.com"]');
    await expect(safeLink).toBeVisible();
    await expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer');

    // -----------------------------------------------------------------------
    // 3. Create Table + Trigger HITL table_create_record + Approve -> 1 row
    // -----------------------------------------------------------------------
    await navRail.getByRole('button', { name: '多维表格' }).click();
    const tablesSpaceSelect = page.locator('select[aria-label="选择所属空间"]');
    await expect(tablesSpaceSelect).toBeVisible();
    await tablesSpaceSelect.selectOption({ label: spaceName });

    await page.locator('button[aria-label="新建数据表"]').click();
    await page.getByRole('button', { name: /客户跟进 CRM/ }).click();
    await expect(page.locator('#tbl-create-name')).toHaveValue(tableName);

    const createTableRespPromise = page.waitForResponse(
      (resp) =>
        resp.url().includes('/api/v1/tables') &&
        resp.request().method() === 'POST' &&
        resp.status() < 400,
    );
    await page.getByRole('button', { name: '创建数据表' }).click();
    const createTableResp = await createTableRespPromise;
    const createTablePayload = (await createTableResp.json()) as {
      table?: { id?: string };
    };
    const tableId = createTablePayload.table?.id;
    expect(tableId, 'Expected created table UUID from POST /api/v1/tables').toBeTruthy();

    await expect(page.locator('.tables-footer')).toContainText('共 0 条记录');

    // Switch back to ChatCanvas and trigger HITL table_create_record
    await navRail.getByRole('button', { name: '对话工作台' }).click();
    await expect(composer).toBeVisible();
    await composer.fill(`TRIGGER_TABLE_CREATE:${tableId} 请帮我新增客户记录 Acme Corp`);
    await page.locator('.composer-send-btn').click();

    // Verify pending inline approval card + amber notification dot on NavRail Approvals button
    const inlineApproval = page.locator('.chat-inline-approval.is-pending').first();
    await expect(inlineApproval).toBeVisible({ timeout: 20_000 });
    await expect(
      navRail.locator('button[aria-label="审批中心"] .notification-dot.needs-you'),
    ).toBeVisible();

    // Approve the pending HITL request
    await inlineApproval.locator('.chat-approval-btn-approve').click();
    await expect(page.locator('.chat-inline-approval.is-approved').first()).toBeVisible({
      timeout: 15_000,
    });

    // Return to TablesView and confirm record count is now 1 with Acme Corp persisted
    await navRail.getByRole('button', { name: '多维表格' }).click();
    await expect(page.locator('.tables-footer')).toContainText('共 1 条记录', {
      timeout: 15_000,
    });
    await expect(page.locator('.tables-grid')).toContainText('Acme Corp');

    // -----------------------------------------------------------------------
    // 4. Core Plugin toggle (core.workspace) hides & restores NavRail entry + data
    // -----------------------------------------------------------------------
    await navRail.getByRole('button', { name: '系统设置' }).click();
    await page.getByRole('button', { name: '核心插件' }).click();
    await expect(page.getByRole('heading', { name: '核心插件' })).toBeVisible();

    // Ensure space selector is set to our active E2E space
    const pluginSpaceSelect = page.locator('select[aria-label="选择配置空间"]');
    if (await pluginSpaceSelect.isVisible()) {
      await pluginSpaceSelect.selectOption({ label: spaceName });
    }

    const kbPluginRow = page.locator('.settings-row', { hasText: 'core.workspace' });
    await expect(kbPluginRow).toBeVisible();
    const kbSwitch = kbPluginRow.locator('button[role="switch"]');
    await expect(kbSwitch).toHaveAttribute('aria-checked', 'true');

    // Disable core.workspace -> NavRail workspace button disappears
    await kbSwitch.click();
    await expect(kbSwitch).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
    await expect(navRail.locator('button[aria-label="知识工作区"]')).toHaveCount(0);

    // Re-enable core.workspace -> NavRail workspace button reappears and original doc is intact
    await kbSwitch.click();
    await expect(kbSwitch).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
    await expect(navRail.locator('button[aria-label="知识工作区"]')).toHaveCount(1);

    await navRail.locator('button[aria-label="知识工作区"]').click();
    await page.locator('select[aria-label="选择所属空间"]').selectOption({ label: spaceName });
    await expect(page.locator('.kb-roster')).toContainText(kbDocTitle);

    // -----------------------------------------------------------------------
    // 5. Strict zero-error assertions
    // -----------------------------------------------------------------------
    monitor.assertZeroErrors();
  });
});
