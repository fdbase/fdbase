import FDBCore
import FDBPersistence
import SwiftUI
import ToneUI

/// Executable destination triggered by selecting a row in the global `⌘K` Command Palette.
public enum CommandPaletteActionKind: Sendable, Equatable, Hashable {
    case openConversation(conversationID: String)
    case openSpace(slug: String)
    case openApproval(approvalID: String)
    case openWorkspaceModule(FDBWorkspaceModuleDestination)
    case startVoiceCapture
    case createNewConversation
    case switchTab(FDBMainTab)
}

/// Pure display & routing model for an entry in the global `⌘K` Command Palette.
public struct CommandPaletteEntry: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let systemImage: String
    public let categoryLabel: String
    public let action: CommandPaletteActionKind
    public let keywords: [String]
    public let shortcutHint: String?

    public init(
        id: String,
        title: String,
        subtitle: String,
        systemImage: String,
        categoryLabel: String,
        action: CommandPaletteActionKind,
        keywords: [String] = [],
        shortcutHint: String? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.systemImage = systemImage
        self.categoryLabel = categoryLabel
        self.action = action
        self.keywords = keywords
        self.shortcutHint = shortcutHint
    }

    public func matches(query: String) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        if title.localizedCaseInsensitiveContains(trimmed)
            || subtitle.localizedCaseInsensitiveContains(trimmed)
            || categoryLabel.localizedCaseInsensitiveContains(trimmed) {
            return true
        }
        return keywords.contains { $0.localizedCaseInsensitiveContains(trimmed) }
    }

    public var toneCategory: ToneCommandPaletteCategory {
        switch action {
        case .openConversation:
            return .conversation
        case .openSpace:
            return .space
        case .openApproval:
            return .approval
        case let .openWorkspaceModule(dest):
            if case .kb = dest {
                return .document
            }
            return .quickAction
        case .startVoiceCapture, .createNewConversation, .switchTab:
            return .quickAction
        }
    }

    public func toTonePaletteItem() -> ToneCommandPaletteItem {
        ToneCommandPaletteItem(
            id: id,
            title: title,
            subtitle: subtitle,
            systemImage: systemImage,
            category: toneCategory,
            badgeText: categoryLabel,
            badgeTone: .neutral,
            shortcutHint: shortcutHint,
            keywords: keywords
        )
    }

    public static var defaultQuickActions: [CommandPaletteEntry] {
        [
            CommandPaletteEntry(
                id: "action:new_chat",
                title: "新建工作区对话",
                subtitle: "在指挥中心立即发起新会话",
                systemImage: "plus.bubble",
                categoryLabel: "快捷操作",
                action: .createNewConversation,
                keywords: ["chat", "new", "对话", "新建"],
                shortcutHint: "⌘N"
            ),
            CommandPaletteEntry(
                id: "action:voice_start",
                title: "开始随手录音",
                subtitle: "启动防打断本地分段会议录音",
                systemImage: "mic.fill",
                categoryLabel: "快捷操作",
                action: .startVoiceCapture,
                keywords: ["voice", "mic", "meeting", "录音", "会议"]
            ),
            CommandPaletteEntry(
                id: "action:kb",
                title: "打开资料库",
                subtitle: "浏览空间目录树、治理文档与全文检索",
                systemImage: "books.vertical",
                categoryLabel: "模块",
                action: .openWorkspaceModule(.kb()),
                keywords: ["kb", "docs", "资料库", "知识库", "文档"]
            ),
            CommandPaletteEntry(
                id: "action:tables",
                title: "打开多维表",
                subtitle: "切换卡片与紧凑表格并录入业务记录",
                systemImage: "tablecells",
                categoryLabel: "模块",
                action: .openWorkspaceModule(.tables()),
                keywords: ["tables", "table", "grid", "多维表", "表格"]
            ),
            CommandPaletteEntry(
                id: "action:calendar",
                title: "打开日程",
                subtitle: "查看团队日程安排、忙闲时段与预约会议",
                systemImage: "calendar",
                categoryLabel: "模块",
                action: .openWorkspaceModule(.calendar()),
                keywords: ["calendar", "schedule", "freebusy", "日程", "忙闲", "日历"]
            ),
            CommandPaletteEntry(
                id: "action:ontology",
                title: "打开关联内容",
                subtitle: "浏览业务实体关系并执行受控操作",
                systemImage: "point.3.connected.trianglepath.dotted",
                categoryLabel: "模块",
                action: .openWorkspaceModule(.ontology()),
                keywords: ["ontology", "graph", "object", "关联内容", "实体", "对象"]
            ),
            CommandPaletteEntry(
                id: "action:bots",
                title: "打开智能体频道",
                subtitle: "查看团队智能体值班状态与多智能体群聊频道",
                systemImage: "person.2.wave.2",
                categoryLabel: "模块",
                action: .openWorkspaceModule(.bots()),
                keywords: ["bots", "bot", "duty", "channel", "智能体", "值班", "频道", "群聊"]
            ),
            CommandPaletteEntry(
                id: "action:memory",
                title: "打开记忆核验",
                subtitle: "检索热层核心记忆与冷层主题笔记，支持左滑遗忘",
                systemImage: "brain.head.profile",
                categoryLabel: "模块",
                action: .openWorkspaceModule(.memory()),
                keywords: ["memory", "recall", "forget", "记忆", "核验", "遗忘", "笔记"]
            ),
            CommandPaletteEntry(
                id: "action:approvals",
                title: "查看待办审批",
                subtitle: "前往人工审批队列核验请求",
                systemImage: "checkmark.square",
                categoryLabel: "导航",
                action: .switchTab(.approvals),
                keywords: ["approvals", "hitl", "审批", "待办"]
            ),
            CommandPaletteEntry(
                id: "action:spaces",
                title: "浏览工作区空间",
                subtitle: "查阅团队空间文件与知识库",
                systemImage: "folder",
                categoryLabel: "导航",
                action: .switchTab(.spaces),
                keywords: ["spaces", "files", "空间", "文件"]
            ),
            CommandPaletteEntry(
                id: "action:settings",
                title: "打开工作区设置",
                subtitle: "管理外观模式、会话与多工作区切换",
                systemImage: "slider.horizontal.3",
                categoryLabel: "导航",
                action: .switchTab(.settings),
                keywords: ["settings", "theme", "设置", "主题"]
            ),
        ]
    }

    /// Maps a sub-millisecond SQLite FTS5 ``OfflineSearchHit`` into a navigable ``CommandPaletteEntry``.
    public static func fromOfflineSearchHit(_ hit: OfflineSearchHit) -> CommandPaletteEntry {
        switch hit.entityKind {
        case .conversation:
            return CommandPaletteEntry(
                id: "fts:conv:\(hit.entityID)",
                title: hit.title.isEmpty ? "工作区对话" : hit.title,
                subtitle: hit.snippet.isEmpty ? "历史对话记录" : String(hit.snippet.prefix(96)),
                systemImage: "bubble.left.and.bubble.right",
                categoryLabel: "对话",
                action: .openConversation(conversationID: hit.entityID)
            )
        case .message:
            let targetConvID = (hit.spaceSlug?.isEmpty == false ? hit.spaceSlug : nil) ?? hit.entityID
            return CommandPaletteEntry(
                id: "fts:msg:\(hit.entityID)",
                title: hit.snippet.isEmpty ? "对话消息匹配" : String(hit.snippet.prefix(64)),
                subtitle: "点击打开所属工作区对话",
                systemImage: "text.bubble",
                categoryLabel: "消息",
                action: .openConversation(conversationID: targetConvID)
            )
        case .space:
            let slug = (hit.spaceSlug?.isEmpty == false ? hit.spaceSlug : nil) ?? hit.entityID
            return CommandPaletteEntry(
                id: "fts:space:\(hit.entityID)",
                title: hit.title.isEmpty ? slug : hit.title,
                subtitle: hit.snippet.isEmpty ? "工作区空间" : String(hit.snippet.prefix(96)),
                systemImage: "folder",
                categoryLabel: "空间",
                action: .openSpace(slug: slug)
            )
        case .approval:
            return CommandPaletteEntry(
                id: "fts:approval:\(hit.entityID)",
                title: hit.title.isEmpty ? "待办审批事项" : hit.title,
                subtitle: hit.snippet.isEmpty ? "人工确认审批项" : String(hit.snippet.prefix(96)),
                systemImage: "checkmark.shield",
                categoryLabel: "审批",
                action: .openApproval(approvalID: hit.entityID)
            )
        }
    }
}

/// Pure Tone UI v1.3 global `⌘K` Command Palette sheet delegating directly to
/// ``ToneCommandPaletteView`` for auto-focus, grouped sections, `↑`/`↓` keyboard navigation,
/// clear button, monospaced result counts, and stable `fdb.command_palette*` identifiers.
struct ShellCommandPaletteSheet: View {
    @Binding var query: String
    let entries: [CommandPaletteEntry]
    let onSelect: (CommandPaletteEntry) -> Void
    let onClose: () -> Void

    var body: some View {
        let entriesByID = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
        let sections = ToneCommandPaletteSection.group(entries.map { $0.toTonePaletteItem() })

        ToneCommandPaletteView(
            query: $query,
            sections: sections,
            placeholder: "搜索对话、空间、审批、模块或快捷指令…",
            isPreFiltered: true,
            onSelect: { item in
                if let matched = entriesByID[item.id] {
                    onSelect(matched)
                }
            },
            onDismiss: onClose
        )
    }
}
