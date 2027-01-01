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

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toLocalDateTimeInput(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function toIcsUtcStamp(d: Date): string {
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

test.describe('Stage 5 E2E: CalendarView, MeetingsView & Core Plugin Lossless Toggle', () => {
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

  test('CalendarView, MeetingsView persistence, ICS import, conflict detection & core.calendar lossless toggle', async () => {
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
        await assertNoHorizontalOverflow(`${viewLabel} (theme=${String(firstTheme)})`);

        const expectedSecondTheme = firstTheme === 'dark' ? 'light' : 'dark';
        await themeToggleBtn.click();
        await expect
          .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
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

      await page.locator('#setup-site-name').fill('FDBase Stage5 E2E');
      await page.locator('#setup-space-name').fill('默认空间');
      await page.locator('#setup-email').fill(adminEmail);
      await page.locator('#setup-display-name').fill('Stage5 Admin');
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

      const calendarNavBtn = navRail.locator('button[aria-label="日程日历"]');
      const meetingsNavBtn = navRail.locator('button[aria-label="会议录音与纪要"]');
      await expect(calendarNavBtn).toBeVisible();
      await expect(meetingsNavBtn).toBeVisible();

      // -----------------------------------------------------------------------
      // 2. CalendarView Real Browser Verification
      // -----------------------------------------------------------------------
      await calendarNavBtn.click();
      await expect(page.locator('.cal-page')).toBeVisible();
      await expect(page.locator('.cal-month-grid')).toBeVisible();
      await assertNoHorizontalOverflow('CalendarView initial month view');

      // Switch between Month and Week views + Prev / Next / Today navigation
      const viewTabs = page.locator('[role="tablist"][aria-label="日历视图"]');
      const weekTab = viewTabs.getByRole('tab', { name: '周视图' });
      const monthTab = viewTabs.getByRole('tab', { name: '月视图' });

      await weekTab.click();
      await expect(weekTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('.cal-week-grid')).toBeVisible();
      await assertNoHorizontalOverflow('CalendarView week view');

      const rangeLabel = page.locator('.cal-range-label');
      const initialWeekLabel = await rangeLabel.textContent();
      await page.locator('button[aria-label="下一个周期"]').click();
      await expect(rangeLabel).not.toHaveText(initialWeekLabel ?? '');
      await page.locator('button[aria-label="上一个周期"]').click();
      await expect(rangeLabel).toHaveText(initialWeekLabel ?? '');
      await page.getByRole('button', { name: '今天', exact: true }).click();

      await monthTab.click();
      await expect(monthTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('.cal-month-grid')).toBeVisible();

      // Create a dedicated team calendar via Manage Calendars dialog
      await page.locator('button[aria-label="管理日历"]').click();
      const manageDialog = page.getByRole('dialog');
      await expect(
        manageDialog.getByRole('heading', { name: '管理日历' }),
      ).toBeVisible();
      await manageDialog
        .locator('input[placeholder="例如：版本发布日历"]')
        .fill('研发团队日历');
      await manageDialog.getByRole('button', { name: '创建日历' }).click();
      await expect(manageDialog.locator('.cal-manage-list')).toContainText(
        '研发团队日历',
        { timeout: 10_000 },
      );
      await manageDialog.locator('button[aria-label="关闭"]').click();
      await expect(page.locator('.cal-filter-bar')).toContainText('研发团队日历');

      // Compute deterministic local-time slots for today so occurrences render in current view
      const now = new Date();
      const event1Start = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        10,
        0,
        0,
      );
      const event1End = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        11,
        0,
        0,
      );
      const event2Start = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        10,
        30,
        0,
      );
      const event2End = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        11,
        30,
        0,
      );

      // Create recurring CJK event: 架构周会 (FREQ=WEEKLY)
      await page.getByRole('button', { name: '新建日程' }).click();
      const eventDialog = page.getByRole('dialog');
      await expect(
        eventDialog.getByRole('heading', { name: '新建日程' }),
      ).toBeVisible();

      await eventDialog
        .locator('input[placeholder="例如：产品周会"]')
        .fill('架构周会');
      const dtInputs = eventDialog.locator('input[type="datetime-local"]');
      await dtInputs.nth(0).fill(toLocalDateTimeInput(event1Start));
      await dtInputs.nth(1).fill(toLocalDateTimeInput(event1End));
      await eventDialog
        .locator('select[aria-label="重复规则"]')
        .selectOption('FREQ=WEEKLY');
      await eventDialog
        .locator('input[placeholder="会议室或线上链接"]')
        .fill('3F 架构室');
      await eventDialog.getByRole('button', { name: '保存日程' }).click();

      await expect(
        page.locator('.cal-event-pill', { hasText: '架构周会' }).first(),
      ).toBeVisible({ timeout: 10_000 });

      // Create second overlapping event in the same time slot -> assert conflict indicator
      await page.getByRole('button', { name: '新建日程' }).click();
      const overlapDialog = page.getByRole('dialog');
      await expect(
        overlapDialog.getByRole('heading', { name: '新建日程' }),
      ).toBeVisible();

      await overlapDialog
        .locator('input[placeholder="例如：产品周会"]')
        .fill('临时故障复盘');
      const overlapDtInputs = overlapDialog.locator(
        'input[type="datetime-local"]',
      );
      await overlapDtInputs.nth(0).fill(toLocalDateTimeInput(event2Start));
      await overlapDtInputs.nth(1).fill(toLocalDateTimeInput(event2End));
      await overlapDialog.getByRole('button', { name: '保存日程' }).click();

      await expect(
        page.locator('.cal-event-pill', { hasText: '临时故障复盘' }).first(),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.cal-conflict-badge')).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.locator('.cal-conflict-badge')).toContainText('处冲突');
      expect(await page.locator('.cal-event-pill.is-conflict').count()).toBeGreaterThanOrEqual(
        2,
      );

      // Reload page & verify persistence from PostgreSQL 17
      await page.reload({ waitUntil: 'networkidle' });
      await expect(navRail).toBeVisible({ timeout: 20_000 });
      await calendarNavBtn.click();
      await expect(page.locator('.cal-month-grid')).toBeVisible();
      await expect(
        page.locator('.cal-event-pill', { hasText: '架构周会' }).first(),
      ).toBeVisible({ timeout: 10_000 });
      await expect(
        page.locator('.cal-event-pill', { hasText: '临时故障复盘' }).first(),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.cal-conflict-badge')).toBeVisible();

      // Open Import ICS dialog, paste valid RFC 5545 VCALENDAR, submit & verify
      const icsStart = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        14,
        0,
        0,
      );
      const icsEnd = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        15,
        0,
        0,
      );
      const icsPayload = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//FDBase E2E//Stage5//CN',
        'BEGIN:VEVENT',
        'UID:stage5-e2e-ics-001@fdbase.test',
        `DTSTAMP:${toIcsUtcStamp(now)}`,
        `DTSTART:${toIcsUtcStamp(icsStart)}`,
        `DTEND:${toIcsUtcStamp(icsEnd)}`,
        'SUMMARY:ICS 导入演练日程',
        'DESCRIPTION:通过 Playwright E2E 导入验证',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

      await page.locator('button[aria-label="导入 ICS"]').click();
      const icsDialog = page.getByRole('dialog');
      await expect(
        icsDialog.getByRole('heading', { name: '导入 ICS 日历文件' }),
      ).toBeVisible();
      await icsDialog.locator('textarea.cal-textarea-mono').fill(icsPayload);
      await icsDialog.getByRole('button', { name: '开始导入' }).click();
      await expect(icsDialog.locator('.cal-import-result')).toContainText(
        '新增 1 条',
        { timeout: 10_000 },
      );
      await icsDialog
        .locator('button.cal-btn-secondary', { hasText: '关闭' })
        .click();

      await expect(
        page.locator('.cal-event-pill', { hasText: 'ICS 导入演练日程' }).first(),
      ).toBeVisible({ timeout: 10_000 });

      // Check zero horizontal overflow in both Dark and Light themes
      await checkBothThemesNoOverflow('CalendarView');

      // -----------------------------------------------------------------------
      // 3. MeetingsView Real Browser Verification
      // -----------------------------------------------------------------------
      await meetingsNavBtn.click();
      await expect(page.locator('.meet-page')).toBeVisible();
      await assertNoHorizontalOverflow('MeetingsView initial');

      // Create a new CJK meeting
      await page.getByRole('button', { name: '新建会议' }).click();
      const createMeetingDialog = page.getByRole('dialog');
      await expect(
        createMeetingDialog.getByRole('heading', { name: '新建会议' }),
      ).toBeVisible();

      await createMeetingDialog
        .locator('input[placeholder="例如：Q4 架构评审会"]')
        .fill('架构评审纪要');
      await createMeetingDialog
        .locator('input[placeholder="张三, 李四"]')
        .fill('张三, 李四, 王五');
      await createMeetingDialog
        .locator('textarea[placeholder="简要记录会议议题…"]')
        .fill('评审 Stage 5 日历与会议模块架构及压测方案。');
      await createMeetingDialog
        .getByRole('button', { name: '创建会议' })
        .click();

      const meetingCard = page.locator('.meet-card', {
        hasText: '架构评审纪要',
      });
      await expect(meetingCard).toBeVisible({ timeout: 10_000 });
      await expect(meetingCard).toContainText('3 位参会人');

      // Creating a meeting auto-opens its detail drawer; close it first, then
      // click the meeting row explicitly to verify row-click opens the Sheet.
      const detailSheet = page.locator('.meet-sheet');
      await expect(detailSheet).toBeVisible({ timeout: 10_000 });
      await detailSheet.locator('button[aria-label="关闭"]').click();
      await expect(detailSheet).toHaveCount(0);

      await meetingCard.click();
      await expect(detailSheet).toBeVisible({ timeout: 10_000 });

      const detailTabs = detailSheet.locator('.meet-detail-tabs');
      const notesTab = detailTabs.getByRole('tab', { name: '摘要与纪要' });
      const transcriptTab = detailTabs.getByRole('tab', { name: '转写原文' });
      const actionsTab = detailTabs.getByRole('tab', { name: /行动项/ });

      // Switch across 摘要与纪要, 转写原文, 行动项 tabs cleanly
      await expect(notesTab).toHaveAttribute('aria-selected', 'true');
      await expect(
        detailSheet.locator('textarea[placeholder="Markdown 会议记录…"]'),
      ).toBeVisible();

      await transcriptTab.click();
      await expect(transcriptTab).toHaveAttribute('aria-selected', 'true');
      await expect(
        detailSheet.locator('textarea[placeholder="粘贴或编辑逐字转写文本…"]'),
      ).toBeVisible();

      await actionsTab.click();
      await expect(actionsTab).toHaveAttribute('aria-selected', 'true');

      // Add a new high-priority action item & toggle status to done (已完成)
      await detailSheet
        .locator('input[placeholder="输入待办标题并按 Enter 添加…"]')
        .fill('整理压测复盘报告');
      await detailSheet
        .locator('select[aria-label="优先级"]')
        .selectOption('high');
      await detailSheet.getByRole('button', { name: '添加行动项' }).click();

      const actionRow = detailSheet.locator('.meet-action-row', {
        hasText: '整理压测复盘报告',
      });
      await expect(actionRow).toBeVisible({ timeout: 10_000 });
      await expect(actionRow.locator('.meet-priority-pill.is-high')).toHaveText(
        '高',
      );

      const actionStatusSelect = actionRow.locator(
        'select[aria-label="流转 整理压测复盘报告 状态"]',
      );
      await actionStatusSelect.selectOption('done');
      await expect(actionStatusSelect).toHaveValue('done');
      await expect(actionRow.locator('.meet-action-title.is-done')).toBeVisible({
        timeout: 10_000,
      });

      // Reload page, reopen MeetingsView & meeting detail drawer -> verify PG17 persistence
      await page.reload({ waitUntil: 'networkidle' });
      await expect(navRail).toBeVisible({ timeout: 20_000 });
      await meetingsNavBtn.click();
      await expect(page.locator('.meet-page')).toBeVisible();

      const persistedCard = page.locator('.meet-card', {
        hasText: '架构评审纪要',
      });
      await expect(persistedCard).toBeVisible({ timeout: 10_000 });
      await persistedCard.click();

      const persistedSheet = page.locator('.meet-sheet');
      await expect(persistedSheet).toBeVisible({ timeout: 10_000 });
      await persistedSheet
        .locator('.meet-detail-tabs')
        .getByRole('tab', { name: /行动项/ })
        .click();

      const persistedActionRow = persistedSheet.locator('.meet-action-row', {
        hasText: '整理压测复盘报告',
      });
      await expect(persistedActionRow).toBeVisible({ timeout: 10_000 });
      await expect(
        persistedActionRow.locator(
          'select[aria-label="流转 整理压测复盘报告 状态"]',
        ),
      ).toHaveValue('done');
      await expect(
        persistedActionRow.locator('.meet-action-title.is-done'),
      ).toBeVisible();

      // Close detail drawer
      await persistedSheet.locator('button[aria-label="关闭"]').click();
      await expect(persistedSheet).toHaveCount(0);

      // Test status filter tabs (全部 / 计划中 / 进行中 / 已完成)
      const statusTabs = page.locator(
        '[role="tablist"][aria-label="会议状态筛选"]',
      );
      for (const tabName of ['全部', '计划中', '进行中', '已完成'] as const) {
        const tab = statusTabs.getByRole('tab', { name: tabName, exact: true });
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await assertNoHorizontalOverflow(`MeetingsView filter=${tabName}`);
      }
      await statusTabs.getByRole('tab', { name: '全部', exact: true }).click();

      // Check zero horizontal overflow in both Light and Dark themes
      await checkBothThemesNoOverflow('MeetingsView');

      // -----------------------------------------------------------------------
      // 4. Core Plugin Toggle Lossless UI Verification (core.calendar OFF -> ON)
      // -----------------------------------------------------------------------
      await navRail.locator('button[aria-label="系统设置"]').click();
      const settingsNav = page.locator('nav[aria-label="设置分组"]');
      await expect(settingsNav).toBeVisible();
      await settingsNav.getByRole('button', { name: '核心插件' }).click();
      await expect(
        page.getByRole('heading', { name: '核心插件' }),
      ).toBeVisible();

      const calendarPluginRow = page.locator('.settings-row', {
        hasText: 'core.calendar',
      });
      await expect(calendarPluginRow).toBeVisible({ timeout: 10_000 });
      const calendarSwitch = calendarPluginRow.locator('button[role="switch"]');
      await expect(calendarSwitch).toHaveAttribute('aria-checked', 'true');

      // Toggle core.calendar OFF -> NavRail immediately hides 日程日历
      await calendarSwitch.click();
      await expect(calendarSwitch).toHaveAttribute('aria-checked', 'false', {
        timeout: 10_000,
      });
      await expect(calendarNavBtn).toHaveCount(0);

      // Toggle core.calendar back ON -> NavRail restores 日程日历 & data is intact
      await calendarSwitch.click();
      await expect(calendarSwitch).toHaveAttribute('aria-checked', 'true', {
        timeout: 10_000,
      });
      await expect(calendarNavBtn).toBeVisible({ timeout: 10_000 });

      await calendarNavBtn.click();
      await expect(page.locator('.cal-month-grid')).toBeVisible();
      await expect(
        page.locator('.cal-event-pill', { hasText: '架构周会' }).first(),
      ).toBeVisible({ timeout: 10_000 });

      // -----------------------------------------------------------------------
      // 5. Assert Zero Errors (0 console.error, 0 pageerror, 0 HTTP 5xx)
      // -----------------------------------------------------------------------
      monitor.assertZeroErrors();
    });
  });
});
