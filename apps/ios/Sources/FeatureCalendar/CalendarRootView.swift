import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Calendar view backed by `workspace-calendar` (`/api/v1/ext/routes/workspace-calendar/*`):
/// agenda events list, Free-Busy & recommended free slots, event detail, and quick event creation.
public struct CalendarRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: CalendarViewModel?
    private let initialEventID: String?
    private let onNavigateBack: (() -> Void)?

    public init(
        viewModel: CalendarViewModel? = nil,
        initialEventID: String? = nil,
        onNavigateBack: (() -> Void)? = nil
    ) {
        self.viewModel = viewModel
        self.initialEventID = initialEventID
        self.onNavigateBack = onNavigateBack
    }

    public var body: some View {
        if let viewModel {
            CalendarContentView(
                viewModel: viewModel,
                initialEventID: initialEventID,
                onNavigateBack: onNavigateBack
            )
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "日程")
                Spacer()
                ToneEmptyState(
                    systemImage: "calendar",
                    title: "日程已就绪",
                    message: "连接工作区后可查看团队日程与忙闲状态。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct CalendarContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: CalendarViewModel
    let initialEventID: String?
    let onNavigateBack: (() -> Void)?

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: "日程",
                subtitle: viewModel.rangePreset.title,
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回"
                    ) {
                        onNavigateBack?()
                    }
                    .accessibilityIdentifier("calendar_back_btn")
                },
                trailing: {
                    HStack(spacing: ToneTokens.Spacing.space1) {
                        if !viewModel.isPluginUnavailable && !viewModel.writableCalendars.isEmpty {
                            ToneIconButton(
                                systemImage: "plus",
                                accessibilityLabel: "新建日程"
                            ) {
                                viewModel.presentCreateEventSheet()
                            }
                            .accessibilityIdentifier("calendar_create_btn")
                        }
                        ToneIconButton(
                            systemImage: "arrow.clockwise",
                            accessibilityLabel: "刷新日程",
                            isDisabled: viewModel.isLoading || viewModel.isLoadingFreeBusy
                        ) {
                            Task { await viewModel.load() }
                        }
                        .accessibilityIdentifier("calendar_refresh_btn")
                    }
                }
            )

            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            viewModel.clearError()
                            Task { await viewModel.load() }
                        }
                    }

                    if viewModel.isPluginUnavailable {
                        ToneCard {
                            ToneEmptyState(
                                systemImage: "calendar.badge.exclamationmark",
                                title: "日程模块尚未启用",
                                message: "当前工作区未安装或未启用日程扩展插件，请联系管理员在工作区中启用后使用。"
                            )
                        }
                    } else {
                        controlsHeader

                        switch viewModel.sectionMode {
                        case .events:
                            eventsSection
                        case .freeBusy:
                            freeBusySection
                        }
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .refreshable {
                await viewModel.load()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneInteractivePopEnabled()
        .task(id: initialEventID) {
            if viewModel.calendars.isEmpty && viewModel.events.isEmpty && !viewModel.isLoading {
                await viewModel.load(initialEventID: initialEventID)
            }
        }
        .sheet(item: $viewModel.selectedEvent) { event in
            CalendarEventDetailSheet(
                event: event,
                timeWindow: viewModel.formatEventWindow(event),
                onOpenExternalURL: { viewModel.openExternalURL($0) },
                onOpenDeepLink: { viewModel.openDeepLink($0) },
                onClose: { viewModel.selectedEvent = nil }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $viewModel.isCreateSheetPresented) {
            CalendarCreateEventSheet(viewModel: viewModel)
                .presentationDetents([.large])
        }
    }

    private var controlsHeader: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            ToneSegmentedControl(
                options: CalendarSectionMode.allCases,
                selection: Binding(
                    get: { viewModel.sectionMode },
                    set: { next in
                        Task { await viewModel.switchSection(next) }
                    }
                )
            ) { mode in
                mode.title
            }
            .accessibilityIdentifier("calendar_section_picker")

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(CalendarRangePreset.allCases, id: \.self) { preset in
                        ToneChip(preset.title, isSelected: viewModel.rangePreset == preset) {
                            Task { await viewModel.selectRange(preset) }
                        }
                    }
                }
            }

            if viewModel.calendars.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneChip("全部日历", isSelected: viewModel.selectedCalendarID == nil) {
                            Task { await viewModel.selectCalendar(id: nil) }
                        }
                        ForEach(viewModel.calendars) { cal in
                            ToneChip(cal.name, isSelected: viewModel.selectedCalendarID == cal.id) {
                                Task { await viewModel.selectCalendar(id: cal.id) }
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var eventsSection: some View {
        if viewModel.isLoading && viewModel.events.isEmpty {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在同步日程…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if viewModel.events.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "calendar",
                    title: "暂无日程安排",
                    message: "当前时间窗口内没有已安排的会议或活动。"
                )
            }
        } else {
            LazyVStack(spacing: ToneTokens.Spacing.space3) {
                ForEach(viewModel.events) { event in
                    Button {
                        viewModel.selectedEvent = event
                    } label: {
                        ToneCard {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                                HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
                                    Text(event.title.isEmpty ? "未命名日程" : event.title)
                                        .toneFont(.base, weight: .semibold)
                                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                        .lineLimit(2)
                                    Spacer(minLength: ToneTokens.Spacing.space2)
                                    ToneBadge(
                                        CalendarViewModel.statusLabel(event.status),
                                        tone: event.status.lowercased() == "tentative" ? .warning : .neutral
                                    )
                                }

                                Text(viewModel.formatEventWindow(event))
                                    .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                                let meta = HumanFormat.joinCalm([
                                    event.calendarName ?? "",
                                    event.location ?? "",
                                ])
                                if !meta.isEmpty {
                                    Text(meta)
                                        .toneFont(.xs, weight: .regular)
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                    .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                    .accessibilityIdentifier("calendar_event_\(event.id)")
                }
            }
        }
    }

    @ViewBuilder
    private var freeBusySection: some View {
        if viewModel.isLoadingFreeBusy {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在计算忙闲与可预约时段…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    HStack {
                        Text("忙碌时段")
                            .toneFont(.lg, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        Spacer()
                        Text("\(viewModel.freeBusy?.mergedBusy.count ?? 0) 段")
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }

                    if let busy = viewModel.freeBusy?.mergedBusy, !busy.isEmpty {
                        ToneCard(padding: 0) {
                            VStack(spacing: 0) {
                                ForEach(Array(busy.enumerated()), id: \.element.id) { index, span in
                                    if index > 0 {
                                        ToneDivider(subtle: true)
                                            .padding(.leading, ToneTokens.Spacing.space4)
                                    }
                                    HStack(spacing: ToneTokens.Spacing.space3) {
                                        ToneBadge("忙碌", tone: .warning)
                                        Text(viewModel.formatBusyWindow(span))
                                            .toneFont(.sm, weight: .regular, monospacedDigits: true)
                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                        Spacer()
                                    }
                                    .padding(.horizontal, ToneTokens.Spacing.space4)
                                    .padding(.vertical, ToneTokens.Spacing.space3)
                                }
                            }
                        }
                    } else {
                        ToneCard {
                            Text("该窗口内暂无已占用的忙碌时段。")
                                .toneFont(.sm, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                    }
                }

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    Text("推荐空闲时段")
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        ForEach([30, 60, 90], id: \.self) { minutes in
                            ToneChip("\(minutes) 分钟", isSelected: viewModel.slotDurationMinutes == minutes) {
                                Task { await viewModel.selectSlotDuration(minutes) }
                            }
                        }
                    }

                    if viewModel.availableSlots.isEmpty {
                        ToneCard {
                            Text("当前筛选条件下暂无推荐空闲时段。")
                                .toneFont(.sm, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                    } else {
                        ToneCard(padding: 0) {
                            VStack(spacing: 0) {
                                ForEach(Array(viewModel.availableSlots.enumerated()), id: \.element.id) { index, slot in
                                    if index > 0 {
                                        ToneDivider(subtle: true)
                                            .padding(.leading, ToneTokens.Spacing.space4)
                                    }
                                    Button {
                                        viewModel.presentCreateEventSheet(for: slot)
                                    } label: {
                                        HStack(spacing: ToneTokens.Spacing.space3) {
                                            ToneBadge("空闲", tone: .success)
                                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                                                Text(slot.startLocal)
                                                    .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                                if !slot.weekday.isEmpty {
                                                    Text(CalendarViewModel.weekdayLabel(slot.weekday))
                                                        .toneFont(.xs, weight: .regular)
                                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                                }
                                            }
                                            Spacer()
                                            if !viewModel.writableCalendars.isEmpty {
                                                ToneBadge("预约", tone: .info)
                                                Image(systemName: "chevron.right")
                                                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                                    .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                                            }
                                        }
                                        .padding(.horizontal, ToneTokens.Spacing.space4)
                                        .padding(.vertical, ToneTokens.Spacing.space3)
                                        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(viewModel.writableCalendars.isEmpty)
                                    .accessibilityLabel("预约空闲时段 \(slot.startLocal)")
                                    .accessibilityIdentifier("calendar_free_slot_\(index)")
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct CalendarEventDetailSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let event: CalendarEventItem
    let timeWindow: String
    let onOpenExternalURL: (String) -> Void
    let onOpenDeepLink: (String) -> Void
    let onClose: () -> Void

    var body: some View {
        ToneSheet(title: event.title.isEmpty ? "日程详情" : event.title, onClose: onClose) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneBadge(CalendarViewModel.statusLabel(event.status), tone: .neutral)
                        if event.isRecurring {
                            ToneBadge("周期重复", tone: .info)
                        }
                    }

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        Text("时间")
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        Text(timeWindow)
                            .toneFont(.base, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    }

                    if let location = ResilientDecode.nonBlank(event.location) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                            Text("地点")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            Text(location)
                                .toneFont(.base, weight: .regular)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        }
                    }

                    if let desc = ResilientDecode.nonBlank(event.description) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                            Text("说明")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            Text(desc)
                                .toneFont(.sm, weight: .regular)
                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        }
                    }

                    if !event.attendees.isEmpty {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                            Text("参与人（\(event.attendees.count)）")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            ForEach(event.attendees, id: \.email) { attendee in
                                HStack {
                                    Text(ResilientDecode.nonBlank(attendee.name) ?? attendee.email)
                                        .toneFont(.sm, weight: .regular)
                                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    Spacer()
                                    if let statusLabel = CalendarViewModel.attendeeStatusLabel(attendee.status) {
                                        ToneBadge(statusLabel, tone: .neutral)
                                    }
                                }
                            }
                        }
                    }

                    if let confURL = ResilientDecode.nonBlank(event.conferenceURL) {
                        ToneButton(
                            "加入线上会议",
                            systemImage: "video",
                            variant: .primary,
                            fullWidth: true,
                            accessibilityIdentifier: "calendar_join_conference_btn"
                        ) {
                            onOpenExternalURL(confURL)
                        }
                    }

                    if !event.linkedURIs.isEmpty {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            Text("关联内容")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            ForEach(event.linkedURIs, id: \.self) { uri in
                                ToneButton(
                                    CalendarViewModel.linkedURILabel(uri),
                                    systemImage: "link",
                                    variant: .secondary,
                                    fullWidth: true
                                ) {
                                    onClose()
                                    onOpenDeepLink(uri)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct CalendarCreateEventSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable var viewModel: CalendarViewModel

    var body: some View {
        let durationOptions: [Int] = {
            let defaults = [30, 60, 90]
            if defaults.contains(viewModel.draftDurationMinutes) {
                return defaults
            }
            return (defaults + [viewModel.draftDurationMinutes]).sorted()
        }()

        return ToneSheet(
            title: "新建日程",
            onClose: { viewModel.isCreateSheetPresented = false }
        ) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if let error = viewModel.createError {
                        ToneHumanErrorView(error: error)
                    }

                    ToneTextField(
                        label: "标题",
                        placeholder: "例如：周度方案评审",
                        text: $viewModel.draftTitle,
                        accessibilityIdentifier: "calendar_create_title"
                    )

                    ToneTextField(
                        label: "地点（可选）",
                        placeholder: "会议室或线上链接",
                        text: $viewModel.draftLocation
                    )

                    Toggle(isOn: $viewModel.draftIsAllDay) {
                        Text("全天日程")
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    }
                    .tint(theme.colors.primary.color(for: colorScheme))
                    .padding(.horizontal, ToneTokens.Spacing.space3)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .background(theme.colors.bgInput.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(
                        theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
                        radius: ToneTokens.Radii.md,
                        lineWidth: 1.0
                    )
                    .accessibilityIdentifier("calendar_create_all_day_toggle")

                    DatePicker(
                        viewModel.draftIsAllDay ? "日期" : "开始时间",
                        selection: $viewModel.draftStartDate,
                        displayedComponents: viewModel.draftIsAllDay ? [.date] : [.date, .hourAndMinute]
                    )
                    .tint(theme.colors.primary.color(for: colorScheme))
                    .toneFont(.sm, weight: .medium)

                    if !viewModel.draftIsAllDay {
                        ToneSegmentedControl(
                            options: durationOptions,
                            selection: $viewModel.draftDurationMinutes
                        ) { minutes in
                            "\(minutes) 分钟"
                        }
                    }

                    ToneTextField(
                        label: "说明（可选）",
                        placeholder: "议程或备注",
                        text: $viewModel.draftDescription,
                        isMultiline: true
                    )

                    ToneButton(
                        "创建日程",
                        variant: .primary,
                        isLoading: viewModel.isCreatingEvent,
                        fullWidth: true,
                        accessibilityIdentifier: "calendar_create_submit_btn"
                    ) {
                        Task { await viewModel.createEvent() }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}
