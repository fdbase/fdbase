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

test.describe('Stage 6 E2E: Workflows DAG HITL Resume & Edit', () => {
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

  test('DAG workflow creation, editing, custom input trigger, HITL suspend/resume & dual-theme zero overflow', async () => {
    if (!server) {
      throw new Error('Isolated server was not initialized');
    }
    const activeServer = server;

    await withIsolatedPage(async (page) => {
      const monitor = attachZeroErrorMonitors(page);
      const adminEmail = 'admin@fdbase.test';
      const adminPass = 'AdminPass123!';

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
      // 1. Setup & Navigate to 工作流 (WorkflowsView) from NavRail
      // -----------------------------------------------------------------------
      await page.goto(activeServer.baseUrl, { waitUntil: 'networkidle' });
      await expect(
        page.getByRole('heading', { name: '配置你的工作台' }),
      ).toBeVisible();

      await page.locator('#setup-site-name').fill('FDBase Workflows E2E');
      await page.locator('#setup-space-name').fill('默认空间');
      await page.locator('#setup-email').fill(adminEmail);
      await page.locator('#setup-display-name').fill('Workflows Admin');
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

      const workflowsNavBtn = navRail.locator('button[aria-label="工作流引擎"]');
      await expect(workflowsNavBtn).toBeVisible();
      await workflowsNavBtn.click();

      await expect(page.locator('.wf-page')).toBeVisible();
      await assertNoHorizontalOverflow('WorkflowsView initial state');

      // -----------------------------------------------------------------------
      // 2. Create 3-Step DAG Workflow: Compute -> WriteAction (HITL) -> Compute
      // -----------------------------------------------------------------------
      await page.locator('.wf-rail-add-btn').click();
      const createWfDialog = page.getByRole('dialog');
      await expect(
        createWfDialog.getByRole('heading', { name: '新建工作流' }),
      ).toBeVisible();

      await createWfDialog
        .locator('input[placeholder="例如：客户审批入库流水线"]')
        .fill('三步审批入库流');
      await createWfDialog
        .locator('input[placeholder="说明该工作流的业务目标与输入输出约定"]')
        .fill('Compute -> WriteAction (HITL) -> Compute 持久化检查点验证');

      await createWfDialog.getByRole('button', { name: '添加节点' }).click();
      const draftCards = createWfDialog.locator('.wf-step-draft-card');
      await expect(draftCards).toHaveCount(3);

      const step3Card = draftCards.nth(2);
      await step3Card
        .locator('label.wf-field', { hasText: '节点名称' })
        .locator('input')
        .fill('结果汇总与归档');
      await step3Card.getByRole('button', { name: '原始 JSON' }).click();
      await step3Card
        .locator('textarea')
        .fill('{"operation":"template","template":"归档完成：{{input.source}}"}');

      await createWfDialog.getByRole('button', { name: '创建工作流' }).click();
      await expect(createWfDialog).toHaveCount(0);

      // Verify workflow appears in rail & DAG canvas renders all 3 steps
      await expect(
        page.locator('.wf-rail-item', { hasText: '三步审批入库流' }),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.wf-canvas-title')).toHaveText('三步审批入库流');

      const dagStepCards = page.locator('.wf-step-card');
      await expect(dagStepCards).toHaveCount(3);
      await expect(dagStepCards.nth(0)).toContainText('step_1');
      await expect(dagStepCards.nth(0)).toContainText('计算');
      await expect(dagStepCards.nth(1)).toContainText('step_2');
      await expect(dagStepCards.nth(1)).toContainText('写入动作');
      await expect(dagStepCards.nth(1)).toContainText('人工审批');
      await expect(dagStepCards.nth(2)).toContainText('step_3');
      await expect(dagStepCards.nth(2)).toContainText('结果汇总与归档');

      // Edit existing workflow & verify version bump
      await page.locator('[data-testid="workflow-edit-btn"]').click();
      const editDialog = page.getByRole('dialog');
      await expect(
        editDialog.getByRole('heading', { name: '编辑工作流' }),
      ).toBeVisible();
      await editDialog.getByRole('button', { name: '保存更改' }).click();
      await expect(editDialog).toHaveCount(0);
      await expect(page.locator('.wf-canvas-header .wf-version-tag')).toHaveText('v2');

      // -----------------------------------------------------------------------
      // 3. Trigger Workflow via Custom Input Modal & Verify WaitingApproval
      // -----------------------------------------------------------------------
      const triggerBtn = page.locator('[data-testid="workflow-trigger-btn"]');
      const ledgerBtn = page.locator('[data-testid="workflow-ledger-btn"]');
      await expect(triggerBtn).toBeVisible();
      await triggerBtn.click();

      const triggerDialog = page.getByRole('dialog');
      await expect(
        triggerDialog.locator('[data-testid="workflow-trigger-input"]'),
      ).toBeVisible();
      await triggerDialog
        .locator('[data-testid="workflow-trigger-input"]')
        .fill('{"source":"e2e_console","amount":4200}');
      await triggerDialog
        .locator('[data-testid="workflow-trigger-confirm-btn"]')
        .click();

      const ledgerSheet = page.locator('.wf-ledger-sheet');
      await expect(ledgerSheet).toBeVisible({ timeout: 10_000 });

      await ledgerSheet.locator('button[aria-label="关闭"]').click();
      await expect(ledgerSheet).toHaveCount(0);

      await ledgerBtn.click();
      await expect(ledgerSheet).toBeVisible({ timeout: 10_000 });

      await expect(
        ledgerSheet.locator('.wf-run-row .wf-status-pill.is-waiting_approval'),
      ).toHaveText('等待审批', { timeout: 10_000 });
      await expect(
        ledgerSheet.locator(
          '.wf-checkpoints-header .wf-status-pill.is-waiting_approval',
        ),
      ).toHaveText('等待审批');

      const step1Checkpoint = ledgerSheet.locator('.wf-checkpoint-card', {
        hasText: 'step_1',
      });
      const step2Checkpoint = ledgerSheet.locator('.wf-checkpoint-card', {
        hasText: 'step_2',
      });
      const step3Checkpoint = ledgerSheet.locator('.wf-checkpoint-card', {
        hasText: 'step_3',
      });

      await expect(step1Checkpoint).toBeVisible();
      await expect(
        step1Checkpoint.locator('.wf-status-pill.is-succeeded'),
      ).toHaveText('已完成');
      await expect(step1Checkpoint).toContainText('尝试次数: 1');

      await expect(step2Checkpoint).toBeVisible();
      await expect(
        step2Checkpoint.locator('.wf-status-pill.is-waiting_approval'),
      ).toHaveText('等待审批');
      await expect(step2Checkpoint).toContainText('approval_id:');

      const approveResumeBtn = step2Checkpoint.getByRole('button', {
        name: '批准并断点续跑',
      });
      await expect(approveResumeBtn).toBeVisible();

      // -----------------------------------------------------------------------
      // 4. Approve Suspended HITL Step & Verify Succeeded Without Re-Running Step 1
      // -----------------------------------------------------------------------
      await approveResumeBtn.click();

      await expect(
        ledgerSheet.locator(
          '.wf-checkpoints-header .wf-status-pill.is-succeeded',
        ),
      ).toHaveText('已完成', { timeout: 15_000 });
      await expect(
        ledgerSheet.locator('.wf-run-row .wf-status-pill.is-succeeded'),
      ).toHaveText('已完成');

      await expect(ledgerSheet.locator('.wf-checkpoint-card')).toHaveCount(3);
      await expect(
        step1Checkpoint.locator('.wf-status-pill.is-succeeded'),
      ).toHaveText('已完成');
      await expect(step1Checkpoint).toContainText('尝试次数: 1');
      await expect(
        step2Checkpoint.locator('.wf-status-pill.is-succeeded'),
      ).toHaveText('已完成');
      await expect(step3Checkpoint).toBeVisible();
      await expect(
        step3Checkpoint.locator('.wf-status-pill.is-succeeded'),
      ).toHaveText('已完成');

      await ledgerSheet.locator('button[aria-label="关闭"]').click();
      await expect(ledgerSheet).toHaveCount(0);

      await checkBothThemesNoOverflow('WorkflowsView');
      monitor.assertZeroErrors();
    });
  });
});
