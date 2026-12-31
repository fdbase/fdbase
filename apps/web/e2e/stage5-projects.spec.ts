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

test.describe('Stage 5 E2E: ProjectsView & Core Plugin Lossless Toggle', () => {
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

  test('ProjectsView CRUD, list/board dual mode, state machine transitions, filters, persistence & core.projects lossless toggle', async () => {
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
      // 1. Setup & Navigation Verification
      // -----------------------------------------------------------------------
      await page.goto(activeServer.baseUrl, { waitUntil: 'networkidle' });
      await expect(
        page.getByRole('heading', { name: '配置你的工作台' }),
      ).toBeVisible();

      await page.locator('#setup-site-name').fill('FDBase Projects E2E');
      await page.locator('#setup-space-name').fill('默认空间');
      await page.locator('#setup-email').fill(adminEmail);
      await page.locator('#setup-display-name').fill('Projects Admin');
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

      const projectsNavBtn = navRail.locator('button[aria-label="项目管理"]');
      await expect(projectsNavBtn).toBeVisible();
      await projectsNavBtn.click();

      await expect(page.locator('.proj-page')).toBeVisible();
      await assertNoHorizontalOverflow('ProjectsView initial empty state');

      // -----------------------------------------------------------------------
      // 2. Create Project, Milestone & Tasks
      // -----------------------------------------------------------------------
      await page
        .locator('.proj-toolbar-right')
        .getByRole('button', { name: '新建项目' })
        .click();
      const createProjectDialog = page.getByRole('dialog');
      await expect(
        createProjectDialog.getByRole('heading', { name: '新建项目' }),
      ).toBeVisible();

      await createProjectDialog
        .locator('input[placeholder="例如：FDBase 2.0 交付"]')
        .fill('核心引擎重构');
      await createProjectDialog
        .locator('input[placeholder="例如：FDB"]')
        .fill('CORE');
      await createProjectDialog
        .getByRole('button', { name: '创建项目' })
        .click();

      const projectSelect = page.locator('select[aria-label="选择项目"]');
      await expect(projectSelect).toBeVisible({ timeout: 10_000 });
      await expect(projectSelect).toContainText('CORE · 核心引擎重构');
      await expect(page.locator('.proj-progress-summary')).toHaveText(
        '0/0 已完成',
      );

      // Create Milestone: v0.6.0 发布
      await page.locator('button.proj-milestone-add').click();
      const createMilestoneDialog = page.getByRole('dialog');
      await expect(
        createMilestoneDialog.getByRole('heading', { name: '新建里程碑' }),
      ).toBeVisible();

      await createMilestoneDialog
        .locator('input[placeholder="例如：M1 核心后端封版"]')
        .fill('v0.6.0 发布');
      await createMilestoneDialog
        .getByRole('button', { name: '创建里程碑' })
        .click();

      const milestoneChip = page.locator('.proj-milestone-chip', {
        hasText: 'v0.6.0 发布',
      });
      await expect(milestoneChip).toBeVisible({ timeout: 10_000 });
      await expect(milestoneChip.locator('.proj-milestone-count')).toHaveText(
        '0/0',
      );

      // Create Task 1: 实现显式状态机 (backlog, high, milestone v0.6.0 发布)
      await page.getByRole('button', { name: '新建任务' }).click();
      const task1Dialog = page.getByRole('dialog');
      await expect(
        task1Dialog.getByRole('heading', { name: '新建任务' }),
      ).toBeVisible();

      await task1Dialog
        .locator('input[placeholder="例如：实现项目看板视图"]')
        .fill('实现显式状态机');
      await task1Dialog
        .locator('select[aria-label="初始状态"]')
        .selectOption('backlog');
      await task1Dialog
        .locator('select[aria-label="任务优先级"]')
        .selectOption('high');
      await task1Dialog
        .locator('select[aria-label="所属里程碑"]')
        .selectOption({ label: 'v0.6.0 发布' });
      await task1Dialog.getByRole('button', { name: '创建任务' }).click();

      const task1Row = page.locator('.proj-list-row', {
        hasText: '实现显式状态机',
      });
      await expect(task1Row).toBeVisible({ timeout: 10_000 });

      // Create Task 2: 优化看板筛选性能 (backlog, low)
      await page.getByRole('button', { name: '新建任务' }).click();
      const task2Dialog = page.getByRole('dialog');
      await expect(
        task2Dialog.getByRole('heading', { name: '新建任务' }),
      ).toBeVisible();

      await task2Dialog
        .locator('input[placeholder="例如：实现项目看板视图"]')
        .fill('优化看板筛选性能');
      await task2Dialog
        .locator('select[aria-label="初始状态"]')
        .selectOption('backlog');
      await task2Dialog
        .locator('select[aria-label="任务优先级"]')
        .selectOption('low');
      await task2Dialog.getByRole('button', { name: '创建任务' }).click();

      const task2Row = page.locator('.proj-list-row', {
        hasText: '优化看板筛选性能',
      });
      await expect(task2Row).toBeVisible({ timeout: 10_000 });

      // Assert both tasks render in List View with CORE-1 / CORE-2 keys & milestone count 0/1
      await expect(task1Row.locator('.proj-task-key')).toHaveText('CORE-1');
      await expect(task1Row.locator('.proj-priority-badge.is-high')).toHaveText(
        '高',
      );
      await expect(task2Row.locator('.proj-task-key')).toHaveText('CORE-2');
      await expect(task2Row.locator('.proj-priority-badge.is-low')).toHaveText(
        '低',
      );
      await expect(milestoneChip.locator('.proj-milestone-count')).toHaveText(
        '0/1',
      );
      await assertNoHorizontalOverflow('ProjectsView list view with tasks');

      // -----------------------------------------------------------------------
      // 3. List / Kanban Dual-Mode Switch, State Transitions & Detail Drawer
      // -----------------------------------------------------------------------
      const viewTabs = page.locator('[role="tablist"][aria-label="任务视图"]');
      const listTab = viewTabs.getByRole('tab', { name: '列表' });
      const boardTab = viewTabs.getByRole('tab', { name: '看板' });

      await boardTab.click();
      await expect(boardTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('.proj-board')).toBeVisible();
      await assertNoHorizontalOverflow('ProjectsView board view');

      const backlogCol = page.locator('section.proj-board-col[aria-label="待规划"]');
      const todoCol = page.locator('section.proj-board-col[aria-label="待开始"]');
      const inProgressCol = page.locator(
        'section.proj-board-col[aria-label="进行中"]',
      );
      await expect(backlogCol).toBeVisible();
      await expect(todoCol).toBeVisible();
      await expect(inProgressCol).toBeVisible();

      const backlogTask1Card = backlogCol.locator('.proj-board-card', {
        hasText: '实现显式状态机',
      });
      const backlogTask2Card = backlogCol.locator('.proj-board-card', {
        hasText: '优化看板筛选性能',
      });
      await expect(backlogTask1Card).toBeVisible();
      await expect(backlogTask2Card).toBeVisible();

      // Transition Task 1: backlog -> todo via board quick advance button
      await backlogTask1Card.locator('.proj-card-advance-btn').click();
      const todoTask1Card = todoCol.locator('.proj-board-card', {
        hasText: '实现显式状态机',
      });
      await expect(todoTask1Card).toBeVisible({ timeout: 10_000 });

      // Open Task 1 Detail Sheet drawer and transition todo -> in_progress
      await todoTask1Card.locator('.proj-board-card-body').click();
      const detailSheet = page.locator('.tone-sheet-popup');
      await expect(detailSheet).toBeVisible({ timeout: 10_000 });

      await detailSheet
        .locator('.proj-transition-row')
        .getByRole('button', { name: '进行中' })
        .click();
      await expect(
        detailSheet.locator('.tone-sheet-title .proj-status-pill.is-in_progress'),
      ).toHaveText('进行中', { timeout: 10_000 });

      const inProgressTask1Card = inProgressCol.locator('.proj-board-card', {
        hasText: '实现显式状态机',
      });
      await expect(inProgressTask1Card).toBeVisible({ timeout: 10_000 });

      // Add soft link URI & description in Task 1 Detail Sheet and save
      const task1Description = '验证显式状态机与跨模块软链接持久化';
      const task1SoftLink = 'fdb://kb/doc/architecture';
      await detailSheet
        .locator('textarea[placeholder="补充背景、验收标准或执行细节…"]')
        .fill(task1Description);
      await detailSheet
        .locator('textarea.proj-textarea-mono')
        .fill(task1SoftLink);
      await detailSheet.getByRole('button', { name: '保存更改' }).click();
      await expect(
        detailSheet.getByRole('button', { name: '保存更改' }),
      ).toBeEnabled({ timeout: 10_000 });
      await expect(inProgressTask1Card).toContainText('1');

      await detailSheet.locator('button[aria-label="关闭"]').click();
      await expect(detailSheet).toHaveCount(0);

      // Reload page, reopen 项目管理 & verify PostgreSQL 17 persistence
      await page.reload({ waitUntil: 'networkidle' });
      await expect(navRail).toBeVisible({ timeout: 20_000 });
      await projectsNavBtn.click();
      await expect(page.locator('.proj-page')).toBeVisible();

      await expect(projectSelect).toContainText('CORE · 核心引擎重构', {
        timeout: 10_000,
      });
      await expect(milestoneChip).toBeVisible({ timeout: 10_000 });
      await expect(milestoneChip.locator('.proj-milestone-count')).toHaveText(
        '0/1',
      );

      const persistedTask1Row = page.locator('.proj-list-row', {
        hasText: '实现显式状态机',
      });
      const persistedTask2Row = page.locator('.proj-list-row', {
        hasText: '优化看板筛选性能',
      });
      await expect(persistedTask1Row).toBeVisible({ timeout: 10_000 });
      await expect(persistedTask2Row).toBeVisible({ timeout: 10_000 });
      await expect(
        persistedTask1Row.locator('.proj-status-pill.is-in_progress'),
      ).toHaveText('进行中');

      // Reopen Task 1 Detail Sheet to verify soft link & description persisted
      await persistedTask1Row.locator('.proj-list-main').click();
      await expect(detailSheet).toBeVisible({ timeout: 10_000 });
      await expect(
        detailSheet.locator('textarea.proj-textarea-mono'),
      ).toHaveValue(task1SoftLink);
      await expect(
        detailSheet.locator('textarea[placeholder="补充背景、验收标准或执行细节…"]'),
      ).toHaveValue(task1Description);
      await detailSheet.locator('button[aria-label="关闭"]').click();
      await expect(detailSheet).toHaveCount(0);

      // -----------------------------------------------------------------------
      // 4. Filtering & Search
      // -----------------------------------------------------------------------
      // Filter by milestone chip (v0.6.0 发布)
      await milestoneChip.click();
      await expect(milestoneChip).toHaveClass(/is-active/);
      await expect(persistedTask1Row).toBeVisible();
      await expect(persistedTask2Row).toHaveCount(0);

      // Clear milestone filter -> both tasks return
      await page
        .locator('.proj-milestone-chip', { hasText: '全部里程碑' })
        .click();
      await expect(persistedTask1Row).toBeVisible();
      await expect(persistedTask2Row).toBeVisible();

      // Filter by priority (high)
      const priorityFilterSelect = page.locator(
        'select[aria-label="按优先级筛选"]',
      );
      await priorityFilterSelect.selectOption('high');
      await expect(persistedTask1Row).toBeVisible();
      await expect(persistedTask2Row).toHaveCount(0);
      await priorityFilterSelect.selectOption('all');
      await expect(persistedTask2Row).toBeVisible();

      // Filter by search query (状态机)
      const searchInput = page.locator('input[aria-label="搜索任务"]');
      await searchInput.fill('状态机');
      await expect(persistedTask1Row).toBeVisible();
      await expect(persistedTask2Row).toHaveCount(0);
      await page.locator('button[aria-label="清除搜索"]').click();
      await expect(persistedTask2Row).toBeVisible();

      // -----------------------------------------------------------------------
      // 5. Dark/Light Theme Overflow & Core Plugin Lossless Toggle
      // -----------------------------------------------------------------------
      await expect(listTab).toHaveAttribute('aria-selected', 'true');
      await checkBothThemesNoOverflow('ProjectsView list mode');

      await boardTab.click();
      await expect(boardTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('.proj-board')).toBeVisible();
      await checkBothThemesNoOverflow('ProjectsView board mode');

      // Navigate to 系统设置 -> 核心插件 & toggle core.projects OFF -> ON
      await navRail.locator('button[aria-label="系统设置"]').click();
      const settingsNav = page.locator('nav[aria-label="设置分组"]');
      await expect(settingsNav).toBeVisible();
      await settingsNav.getByRole('button', { name: '核心插件' }).click();
      await expect(
        page.getByRole('heading', { name: '核心插件' }),
      ).toBeVisible();

      const projectsPluginRow = page.locator('.settings-row', {
        hasText: 'core.projects',
      });
      await expect(projectsPluginRow).toBeVisible({ timeout: 10_000 });
      const projectsSwitch = projectsPluginRow.locator('button[role="switch"]');
      await expect(projectsSwitch).toHaveAttribute('aria-checked', 'true');

      // Toggle core.projects OFF -> NavRail immediately hides 项目管理
      await projectsSwitch.click();
      await expect(projectsSwitch).toHaveAttribute('aria-checked', 'false', {
        timeout: 10_000,
      });
      await expect(projectsNavBtn).toHaveCount(0);

      // Toggle core.projects back ON -> NavRail restores 项目管理 & data is intact
      await projectsSwitch.click();
      await expect(projectsSwitch).toHaveAttribute('aria-checked', 'true', {
        timeout: 10_000,
      });
      await expect(projectsNavBtn).toBeVisible({ timeout: 10_000 });

      await projectsNavBtn.click();
      await expect(page.locator('.proj-page')).toBeVisible();
      await expect(projectSelect).toContainText('CORE · 核心引擎重构', {
        timeout: 10_000,
      });
      await expect(
        page.locator('.proj-list-row', { hasText: '实现显式状态机' }),
      ).toBeVisible({ timeout: 10_000 });

      // -----------------------------------------------------------------------
      // 6. Assert Zero Errors (0 console.error, 0 pageerror, 0 HTTP 5xx)
      // -----------------------------------------------------------------------
      monitor.assertZeroErrors();
    });
  });
});
