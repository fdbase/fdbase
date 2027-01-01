import Foundation

/// Logical grouping for `core.workspace` node-type creation options.
public enum WorkspaceCreateNodeGroup: String, Sendable, Codable, Equatable, Hashable {
    case core
    case `extension`
    case unknown

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Wire-level creation behavior for a workspace node option returned by `create-options`.
public enum WorkspaceCreateNodeMode: String, Sendable, Codable, Equatable, Hashable {
    case instantPage = "instant_page"
    case instantTable = "instant_table"
    case uploadFile = "upload_file"
    case pluginResource = "plugin_resource"
    case unknown

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Single selectable workspace node type from `GET /api/v1/spaces/{space_id}/workspace/create-options`.
public struct WorkspaceCreateNodeOption: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(providerPlugin)::\(nodeKind)" }
    public let providerPlugin: String
    public let nodeKind: String
    public let group: WorkspaceCreateNodeGroup
    public let createMode: WorkspaceCreateNodeMode
    public let titleZh: String
    public let titleEn: String
    public let descriptionZh: String
    public let descriptionEn: String
    public let icon: String
    public let supportsChildren: Bool

    public init(
        providerPlugin: String, nodeKind: String, group: WorkspaceCreateNodeGroup = .core,
        createMode: WorkspaceCreateNodeMode = .instantPage, titleZh: String, titleEn: String,
        descriptionZh: String = "", descriptionEn: String = "", icon: String = "file-text",
        supportsChildren: Bool = true
    ) {
        self.providerPlugin = providerPlugin; self.nodeKind = nodeKind; self.group = group
        self.createMode = createMode; self.titleZh = titleZh; self.titleEn = titleEn
        self.descriptionZh = descriptionZh; self.descriptionEn = descriptionEn
        self.icon = icon; self.supportsChildren = supportsChildren
    }

    public var displayTitle: String { ResilientDecode.nonBlank(titleZh) ?? ResilientDecode.nonBlank(titleEn) ?? nodeKind }
    public var displayDescription: String { ResilientDecode.nonBlank(descriptionZh) ?? ResilientDecode.nonBlank(descriptionEn) ?? "" }
    public var sfSymbolName: String { WorkspaceCreateIconMapper.sfSymbol(for: icon, fallbackMode: createMode) }

    enum CodingKeys: String, CodingKey {
        case providerPlugin = "provider_plugin", nodeKind = "node_kind", group
        case createMode = "create_mode", titleZh = "title_zh", titleEn = "title_en"
        case descriptionZh = "description_zh", descriptionEn = "description_en"
        case icon, supportsChildren = "supports_children"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        providerPlugin = try c.decodeIfPresent(String.self, forKey: .providerPlugin) ?? "core.workspace"
        nodeKind = try c.decodeIfPresent(String.self, forKey: .nodeKind) ?? "page"
        group = try c.decodeIfPresent(WorkspaceCreateNodeGroup.self, forKey: .group) ?? .core
        createMode = try c.decodeIfPresent(WorkspaceCreateNodeMode.self, forKey: .createMode) ?? .unknown
        titleZh = try c.decodeIfPresent(String.self, forKey: .titleZh) ?? ""
        titleEn = try c.decodeIfPresent(String.self, forKey: .titleEn) ?? ""
        descriptionZh = try c.decodeIfPresent(String.self, forKey: .descriptionZh) ?? ""
        descriptionEn = try c.decodeIfPresent(String.self, forKey: .descriptionEn) ?? ""
        icon = try c.decodeIfPresent(String.self, forKey: .icon) ?? "file-text"
        supportsChildren = try c.decodeIfPresent(Bool.self, forKey: .supportsChildren) ?? true
    }
}

/// Starter page template returned by `GET /api/v1/spaces/{space_id}/workspace/create-options`.
public struct WorkspacePageTemplate: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let icon: String
    public let titleZh: String
    public let titleEn: String
    public let descriptionZh: String
    public let descriptionEn: String
    public let suggestedTitleZh: String
    public let suggestedTitleEn: String
    public let contentMarkdown: String

    public init(
        id: String, icon: String = "file-text", titleZh: String, titleEn: String,
        descriptionZh: String = "", descriptionEn: String = "",
        suggestedTitleZh: String, suggestedTitleEn: String, contentMarkdown: String
    ) {
        self.id = id; self.icon = icon; self.titleZh = titleZh; self.titleEn = titleEn
        self.descriptionZh = descriptionZh; self.descriptionEn = descriptionEn
        self.suggestedTitleZh = suggestedTitleZh; self.suggestedTitleEn = suggestedTitleEn
        self.contentMarkdown = contentMarkdown
    }

    public var displayTitle: String { ResilientDecode.nonBlank(titleZh) ?? ResilientDecode.nonBlank(titleEn) ?? id }
    public var displayDescription: String { ResilientDecode.nonBlank(descriptionZh) ?? ResilientDecode.nonBlank(descriptionEn) ?? "" }
    public var displaySuggestedTitle: String {
        ResilientDecode.nonBlank(suggestedTitleZh) ?? ResilientDecode.nonBlank(suggestedTitleEn) ?? displayTitle
    }
    public var sfSymbolName: String { WorkspaceCreateIconMapper.sfSymbol(for: icon, fallbackMode: .instantPage) }

    enum CodingKeys: String, CodingKey {
        case id, icon, titleZh = "title_zh", titleEn = "title_en"
        case descriptionZh = "description_zh", descriptionEn = "description_en"
        case suggestedTitleZh = "suggested_title_zh", suggestedTitleEn = "suggested_title_en"
        case contentMarkdown = "content_markdown"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        icon = try c.decodeIfPresent(String.self, forKey: .icon) ?? "file-text"
        titleZh = try c.decodeIfPresent(String.self, forKey: .titleZh) ?? ""
        titleEn = try c.decodeIfPresent(String.self, forKey: .titleEn) ?? ""
        descriptionZh = try c.decodeIfPresent(String.self, forKey: .descriptionZh) ?? ""
        descriptionEn = try c.decodeIfPresent(String.self, forKey: .descriptionEn) ?? ""
        suggestedTitleZh = try c.decodeIfPresent(String.self, forKey: .suggestedTitleZh) ?? ""
        suggestedTitleEn = try c.decodeIfPresent(String.self, forKey: .suggestedTitleEn) ?? ""
        contentMarkdown = try c.decodeIfPresent(String.self, forKey: .contentMarkdown) ?? ""
    }
}

/// Response payload for `GET /api/v1/spaces/{space_id}/workspace/create-options`.
public struct WorkspaceCreateOptionsResponse: Sendable, Codable, Equatable, Hashable {
    public let nodeTypes: [WorkspaceCreateNodeOption]
    public let pageTemplates: [WorkspacePageTemplate]

    public init(nodeTypes: [WorkspaceCreateNodeOption] = [], pageTemplates: [WorkspacePageTemplate] = []) {
        self.nodeTypes = nodeTypes
        self.pageTemplates = pageTemplates
    }

    public var pageOption: WorkspaceCreateNodeOption? {
        nodeTypes.first { $0.createMode == .instantPage || $0.nodeKind == "page" }
    }
    public var tableOption: WorkspaceCreateNodeOption? {
        nodeTypes.first { $0.providerPlugin == "core.tables" || $0.createMode == .instantTable }
    }
    public var hasPageOption: Bool { pageOption != nil }
    public var hasTablesOption: Bool { tableOption != nil }
    public var extensionOptions: [WorkspaceCreateNodeOption] { nodeTypes.filter { $0.group == .extension } }

    enum CodingKeys: String, CodingKey {
        case nodeTypes = "node_types", pageTemplates = "page_templates"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodeTypes = try c.decodeIfPresent([WorkspaceCreateNodeOption].self, forKey: .nodeTypes) ?? []
        pageTemplates = try c.decodeIfPresent([WorkspacePageTemplate].self, forKey: .pageTemplates) ?? []
    }

    /// Graceful fallback catalog when older servers return 404 for `create-options`.
    public static func defaultFallback(includeTables: Bool = true) -> WorkspaceCreateOptionsResponse {
        var options: [WorkspaceCreateNodeOption] = [
            .init(
                providerPlugin: "core.workspace", nodeKind: "page", group: .core, createMode: .instantPage,
                titleZh: "空白文档", titleEn: "Blank Page",
                descriptionZh: "撰写块级文档、笔记与嵌入式内容", descriptionEn: "Block notes, specs, and live embeds",
                icon: "file-text", supportsChildren: true
            ),
        ]
        if includeTables {
            options.append(.init(
                providerPlugin: "core.tables", nodeKind: "table", group: .core, createMode: .instantTable,
                titleZh: "多维表格", titleEn: "New Table",
                descriptionZh: "网格、看板、画廊与日历多视图数据表", descriptionEn: "Structured multi-view database table",
                icon: "table-2", supportsChildren: true
            ))
        }
        options.append(.init(
            providerPlugin: "core.workspace", nodeKind: "file", group: .core, createMode: .uploadFile,
            titleZh: "上传文件", titleEn: "Upload File",
            descriptionZh: "导入 PDF、图片或资料并挂入知识树", descriptionEn: "Import PDFs, images, or docs into the tree",
            icon: "upload", supportsChildren: false
        ))
        return WorkspaceCreateOptionsResponse(nodeTypes: options, pageTemplates: defaultStarterTemplates)
    }

    /// Built-in 4 starter page templates matching server/Web/NSH contract parity.
    public static let defaultStarterTemplates: [WorkspacePageTemplate] = [
        .init(
            id: "meeting-notes", icon: "calendar", titleZh: "会议纪要", titleEn: "Meeting Notes",
            descriptionZh: "记录议程、核心结论与跟进待办", descriptionEn: "Capture agenda, decisions, and action items",
            suggestedTitleZh: "会议纪要", suggestedTitleEn: "Meeting Notes",
            contentMarkdown: "## 会议纪要\n\n- 时间：\n- 参会人：\n\n### 讨论议程\n1. \n\n### 核心结论\n> 在此记录本次会议达成的关键决策。\n\n### 跟进待办\n- [ ] 明确负责人与截止时间"
        ),
        .init(
            id: "project-spec", icon: "file-text", titleZh: "方案规格", titleEn: "Project Spec",
            descriptionZh: "梳理背景目标、方案范围与里程碑", descriptionEn: "Define goals, scope, milestones, and risks",
            suggestedTitleZh: "方案规格", suggestedTitleEn: "Project Spec",
            contentMarkdown: "## 背景与目标\n简述本次项目的核心问题、目标用户与衡量指标。\n\n## 范围与方案\n- 核心能力：\n- 非目标边界：\n\n## 里程碑\n| 阶段 | 目标 | 负责人 | 截止日期 |\n| --- | --- | --- | --- |\n| M1 | 方案评审 | | |\n| M2 | 开发联调 | | |\n\n## 风险与应对\n- "
        ),
        .init(
            id: "weekly-review", icon: "target", titleZh: "周报复盘", titleEn: "Weekly Review",
            descriptionZh: "总结本周进展、关键指标与下周计划", descriptionEn: "Summarize progress, metrics, blockers, and next steps",
            suggestedTitleZh: "周报复盘", suggestedTitleEn: "Weekly Review",
            contentMarkdown: "## 本周进展\n- \n\n## 关键指标与复盘\n- 做得好的地方：\n- 需要改进的地方：\n\n## 阻塞与待协调\n- \n\n## 下周计划\n- [ ] "
        ),
        .init(
            id: "decision-log", icon: "scale", titleZh: "决策记录", titleEn: "Decision Log",
            descriptionZh: "沉淀决策背景、备选方案与最终取舍", descriptionEn: "Document context, options considered, and final decision",
            suggestedTitleZh: "决策记录", suggestedTitleEn: "Decision Log",
            contentMarkdown: "## 决策背景\n描述需要拍板的核心问题与约束条件。\n\n## 备选方案\n1. 方案 A：\n2. 方案 B：\n\n## 最终结论\n- 选择方案：\n- 核心权衡与影响：\n\n## 后续动作\n- [ ] 同步相关团队并更新文档"
        ),
    ]
}

/// Request payload for `POST /api/v1/spaces/{space_id}/workspace/nodes`.
public struct CreateWorkspaceNodeRequest: Sendable, Codable, Equatable, Hashable {
    public let parentID: String?
    public let providerPlugin: String
    public let nodeKind: String
    public let targetURI: String
    public let titleCache: String?
    public let icon: String?

    public init(parentID: String? = nil, providerPlugin: String, nodeKind: String, targetURI: String, titleCache: String? = nil, icon: String? = nil) {
        self.parentID = parentID; self.providerPlugin = providerPlugin; self.nodeKind = nodeKind
        self.targetURI = targetURI; self.titleCache = titleCache; self.icon = icon
    }

    enum CodingKeys: String, CodingKey {
        case parentID = "parent_id", providerPlugin = "provider_plugin", nodeKind = "node_kind", targetURI = "target_uri", titleCache = "title_cache", icon
    }
}

/// Created workspace tree node returned by `POST /api/v1/spaces/{space_id}/workspace/nodes`.
public struct WorkspaceNodeRecord: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let spaceID: String
    public let parentID: String?
    public let position: Double
    public let providerPlugin: String
    public let nodeKind: String
    public let targetURI: String
    public let titleCache: String
    public let icon: String?
    public let isPinned: Bool
    public let updatedAt: String?

    public init(id: String, spaceID: String = "", parentID: String? = nil, position: Double = 0, providerPlugin: String = "core.workspace", nodeKind: String = "page", targetURI: String = "", titleCache: String = "", icon: String? = nil, isPinned: Bool = false, updatedAt: String? = nil) {
        self.id = id; self.spaceID = spaceID; self.parentID = parentID; self.position = position; self.providerPlugin = providerPlugin
        self.nodeKind = nodeKind; self.targetURI = targetURI; self.titleCache = titleCache; self.icon = icon; self.isPinned = isPinned; self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, spaceID = "space_id", parentID = "parent_id", position, providerPlugin = "provider_plugin", nodeKind = "node_kind", targetURI = "target_uri", titleCache = "title_cache", icon, isPinned = "is_pinned", updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: c, forKey: .id) ?? ""
        spaceID = try c.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        parentID = try c.decodeIfPresent(String.self, forKey: .parentID)
        position = try c.decodeIfPresent(Double.self, forKey: .position) ?? 0
        providerPlugin = try c.decodeIfPresent(String.self, forKey: .providerPlugin) ?? "core.workspace"
        nodeKind = try c.decodeIfPresent(String.self, forKey: .nodeKind) ?? "page"
        targetURI = try c.decodeIfPresent(String.self, forKey: .targetURI) ?? ""
        titleCache = try c.decodeIfPresent(String.self, forKey: .titleCache) ?? ""
        icon = try c.decodeIfPresent(String.self, forKey: .icon)
        isPinned = try c.decodeIfPresent(Bool.self, forKey: .isPinned) ?? false
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

/// Request payload for `POST /api/v1/tables`.
public struct CreateTableRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public let name: String
    public let description: String?
    public let icon: String?

    public init(spaceID: String, name: String, description: String? = nil, icon: String? = nil) {
        self.spaceID = spaceID; self.name = name; self.description = description; self.icon = icon
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id", name, description, icon
    }
}

private enum WorkspaceCreateIconMapper {
    static func sfSymbol(for rawIcon: String, fallbackMode: WorkspaceCreateNodeMode) -> String {
        switch rawIcon.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "file-text", "doc", "document", "page": return "doc.text"
        case "table-2", "table", "grid": return "tablecells"
        case "upload", "file", "paperclip": return "arrow.up.doc"
        case "calendar": return "calendar"
        case "target", "flag": return "target"
        case "scale", "check-circle", "git-branch", "decision": return "checkmark.seal"
        case "sparkles": return "sparkles"
        case "puzzle", "plug", "box", "blocks": return "puzzlepiece"
        default:
            switch fallbackMode {
            case .instantPage: return "doc.text"
            case .instantTable: return "tablecells"
            case .uploadFile: return "arrow.up.doc"
            case .pluginResource, .unknown: return "puzzlepiece"
            }
        }
    }
}
