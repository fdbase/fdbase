import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Calendar view backed by `core.calendar` (`/api/v1/calendar/*`):
/// expanded recurring occurrences, conflict alerts, Free-Busy & recommended free slots,
/// event detail with edit/delete, and cold-start default calendar recovery.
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
                                message: "当前工作区尚未启用日程能力，请联系管理员在空间插件中开启后使用。"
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
                conflicts: viewModel.conflicts(for: event),
                formatConflictOverlap: { viewModel.formatConflictOverlap($0) },
                isLoadingEdit: viewModel.isLoadingEventForEdit,
                onEdit: {
                    Task { await viewModel.beginEditing(event: event) }
                },
                onRequestDelete: {
                    viewModel.selectedEvent = nil
                    viewModel.requestDelete(event)
                },
                onOpenExternalURL: { viewModel.openExternalURL($0) },
                onOpenDeepLink: { viewModel.openDeepLink($0) },
                onClose: { viewModel.selectedEvent = nil }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(item: $viewModel.pendingDeleteEvent) { event in
            ToneConfirmationSheet(
                title: "删除日程",
                message: "确认删除「\(event.title.isEmpty ? "未命名日程" : event.title)」？此操作无法撤销。",
                warningTitle: event.isRecurring ? "该日程为周期重复系列" : nil,
                warningMessage: event.isRecurring ? "删除后将移除整个重复系列中的所有日程实例。" : nil,
                confirmTitle: "确认删除",
                isDestructive: true,
                isLoading: viewModel.isDeletingEvent,
                onConfirm: {
                    Task { await viewModel.confirmDeleteEvent() }
                },
                onCancel: {
                    viewModel.cancelDelete()
                }
            )
            .presentationDetents([.medium])
        }
        .sheet(isPresented: $viewModel.isCreateSheetPresented) {
            CalendarEventFormSheet(viewModel: viewModel)
                .presentationDetents([.large])
        }
    }

    private var controlsHeader: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            if viewModel.spaces.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ForEach(viewModel.spaces) { space in
                            ToneChip(space.name, isSelected: viewModel.activeSpaceID == space.id) {
                                Task { await viewModel.selectSpace(space.id) }
                            }
                        }
                    }
                }
            }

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

    private var emptyCalendarRecoveryCard: some View {
        ToneCard {
            VStack(spacing: ToneTokens.Spacing.space3) {
                ToneEmptyState(
                    systemImage: "calendar.badge.plus",
                    title: "当前空间还没有日历",
                    message: "创建一个默认日历后即可开始安排日程与查看忙闲状态。"
                )
                ToneButton(
                    "创建默认日历",
                    systemImage: "plus",
                    variant: .primary,
                    isLoading: viewModel.isEnsuringDefaultCalendar,
                    fullWidth: true,
                    accessibilityIdentifier: "calendar_ensure_default_btn"
                ) {
                    Task { await viewModel.ensureDefaultCalendar() }
                }
            }
        }
    }

    @ViewBuilder
    private var eventsSection: some View {
        if viewModel.isLoading && viewModel.events.isEmpty && viewModel.calendars.isEmpty {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在同步日程…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if !viewModel.isLoading && viewModel.calendars.isEmpty {
            emptyCalendarRecoveryCard
        } else if viewModel.events.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "calendar",
                    title: "暂无日程安排",
                    message: "当前时间窗口内没有已安排的会议或活动。"
                )
            }
        } else {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                if !viewModel.conflicts.isEmpty {
                    ToneInlineBanner(
                        title: "检测到 \(viewModel.conflicts.count) 处日程冲突",
                        message: viewModel.conflictBannerMessage(),
                        tone: .warning
                    )
                    .accessibilityIdentifier("calendar_conflicts_banner")
                }

                if viewModel.freeBusy?.truncated == true {
                    ToneInlineBanner(
                        title: "仅展示部分日程",
                        message: "当前时间窗口内日程较多，可缩小筛选范围查看完整安排。",
                        tone: .neutral
                    )
                }

                LazyVStack(spacing: ToneTokens.Spacing.space3) {
                    ForEach(viewModel.events) { event in
                        let hasConflict = viewModel.isConflicting(event)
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
                                        HStack(spacing: ToneTokens.Spacing.space1) {
                                            if hasConflict {
                                                ToneBadge("冲突", tone: .danger)
                                                    .accessibilityIdentifier("calendar_conflict_badge_\(event.id)")
                                            }
                                            if event.isRecurring {
                                                ToneBadge("重复", tone: .info)
                                            }
                                            if event.isTransparent {
                                                ToneBadge("空闲", tone: .neutral)
                                            }
                                            ToneBadge(
                                                CalendarViewModel.statusLabel(event.status),
                                                tone: event.status.lowercased() == "tentative" ? .warning : .neutral
                                            )
                                        }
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
    }

    @ViewBuilder
    private var freeBusySection: some View {
        if !viewModel.isLoading && viewModel.calendars.isEmpty {
            emptyCalendarRecoveryCard
        } else if viewModel.isLoadingFreeBusy {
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
                if !viewModel.conflicts.isEmpty {
                    ToneInlineBanner(
                        title: "检测到 \(viewModel.conflicts.count) 处日程冲突",
                        message: viewModel.conflictBannerMessage(),
                        tone: .warning
                    )
                }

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
    let conflicts: [CalendarConflictItem]
    let formatConflictOverlap: (CalendarConflictItem) -> String
    let isLoadingEdit: Bool
    let onEdit: () -> Void
    let onRequestDelete: () -> Void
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
                        ToneBadge(
                            CalendarEventTransparency.fromWire(event.transparency).displayTitle,
                            tone: event.isTransparent ? .neutral : .warning
                        )
                        if !conflicts.isEmpty {
                            ToneBadge("存在冲突", tone: .danger)
                        }
                    }

                    if !conflicts.isEmpty {
                        let summary = conflicts.map { conflict -> String in
                            let other = conflict.eventA.occurrenceKey == event.occurrenceKey
                                ? conflict.eventB
                                : conflict.eventA
                            let otherTitle = other.title.isEmpty ? "未命名日程" : other.title
                            return "与「\(otherTitle)」重叠（\(formatConflictOverlap(conflict))）"
                        }.joined(separator: "\n")
                        ToneInlineBanner(
                            title: "时间冲突提醒",
                            message: summary,
                            tone: .warning
                        )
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

                    ToneDivider(subtle: true)

                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneButton(
                            "编辑日程",
                            systemImage: "pencil",
                            variant: .secondary,
                            isLoading: isLoadingEdit,
                            fullWidth: true,
                            accessibilityIdentifier: "calendar_detail_edit_btn",
                            action: onEdit
                        )

                        ToneButton(
                            "删除日程",
                            systemImage: "trash",
                            variant: .dangerOutline,
                            isDisabled: isLoadingEdit,
                            fullWidth: true,
                            accessibilityIdentifier: "calendar_detail_delete_btn",
                            action: onRequestDelete
                        )
                    }
                }
            }
        }
    }
}

private struct CalendarEventFormSheet: View {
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
            title: viewModel.isEditingEvent ? "编辑日程" : "新建日程",
            onClose: { viewModel.isCreateSheetPresented = false }
        ) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if let error = viewModel.createError {
                        ToneHumanErrorView(error: error)
                    }

                    if viewModel.writableCalendars.count > 1 {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                            Text("日历")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: ToneTokens.Spacing.space2) {
                                    ForEach(viewModel.writableCalendars) { cal in
                                        ToneChip(cal.name, isSelected: viewModel.draftCalendarID == cal.id) {
                                            viewModel.draftCalendarID = cal.id
                                        }
                                    }
                                }
                            }
                        }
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

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                        Text("重复频率")
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ForEach(CalendarRecurrencePreset.allCases, id: \.self) { preset in
                                    ToneChip(preset.title, isSelected: viewModel.draftRecurrence == preset) {
                                        viewModel.draftRecurrence = preset
                                    }
                                    .accessibilityIdentifier("calendar_rrule_\(preset.rawValue)")
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                        Text("忙闲状态")
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        ToneSegmentedControl(
                            options: CalendarEventTransparency.allCases,
                            selection: $viewModel.draftTransparency
                        ) { option in
                            option.displayTitle
                        }
                        .accessibilityIdentifier("calendar_transparency_picker")
                    }

                    ToneTextField(
                        label: "说明（可选）",
                        placeholder: "议程或备注",
                        text: $viewModel.draftDescription,
                        isMultiline: true
                    )

                    ToneButton(
                        viewModel.isEditingEvent ? "保存修改" : "创建日程",
                        variant: .primary,
                        isLoading: viewModel.isCreatingEvent,
                        fullWidth: true,
                        accessibilityIdentifier: "calendar_create_submit_btn"
                    ) {
                        Task { await viewModel.saveEvent() }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}
