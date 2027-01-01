import FDBCore
import Foundation
import os
#if canImport(AppIntents)
import AppIntents
#endif

/// Resolved system-integration destination emitted by Siri, iPhone Action Button, Shortcuts,
/// or Spotlight `fdb://` actions (`fdb://voice/start` plus canonical ``FDBDeepLink`` routes).
public enum FDBSystemRoute: Sendable, Equatable, Hashable {
    case startVoiceCapture
    case deepLink(FDBDeepLink, quickAskPrompt: String? = nil)

    public var canonicalURI: String {
        switch self {
        case .startVoiceCapture:
            return FDBSystemDeepLinkBridge.voiceStartURI
        case let .deepLink(link, _):
            switch link {
            case .hub:
                return FDBSystemDeepLinkBridge.hubURI
            case .approvals:
                return FDBSystemDeepLinkBridge.approvalsURI
            case let .approvalDetail(id):
                return "fdb://approvals/\(id)"
            case .spaces:
                return FDBSystemDeepLinkBridge.spacesURI
            case let .spaceDetail(slug):
                return FDBSystemDeepLinkBridge.spaceURI(slug: slug) ?? FDBSystemDeepLinkBridge.spacesURI
            case let .chat(conversationID):
                if let conversationID, !conversationID.isEmpty {
                    return "fdb://chat/\(conversationID)"
                }
                return "fdb://chat"
            case .settings:
                return "fdb://settings"
            case let .spaceFile(slug, path):
                return "fdb://spaces/\(slug)/vfs/file/\(path)"
            case let .spaceKB(slug, path):
                if let path, !path.isEmpty {
                    return "fdb://\(slug)/kb/\(path)"
                }
                return "fdb://\(slug)/kb"
            case let .spaceTable(slug, tableID):
                if let tableID, !tableID.isEmpty {
                    return "fdb://\(slug)/tables/\(tableID)"
                }
                return "fdb://\(slug)/tables"
            case let .spaceOntology(slug, subpath):
                if let subpath, !subpath.isEmpty {
                    return "fdb://\(slug)/ontology/\(subpath)"
                }
                return "fdb://\(slug)/ontology"
            case let .spaceMemory(slug, entryID):
                if let entryID, !entryID.isEmpty {
                    return "fdb://\(slug)/memory/\(entryID)"
                }
                return "fdb://\(slug)/memory"
            case let .kb(spaceSlug, path):
                if let spaceSlug, !spaceSlug.isEmpty {
                    if let path, !path.isEmpty {
                        return "fdb://kb/\(spaceSlug)/\(path)"
                    }
                    return "fdb://kb/\(spaceSlug)"
                }
                return "fdb://kb"
            case let .tables(spaceSlug, tableID):
                var base = "fdb://tables"
                if let tableID, !tableID.isEmpty {
                    base += "/\(tableID)"
                }
                if let spaceSlug, !spaceSlug.isEmpty {
                    base += "?space=\(spaceSlug)"
                }
                return base
            case let .calendar(eventID):
                if let eventID, !eventID.isEmpty {
                    return "fdb://calendar/\(eventID)"
                }
                return "fdb://calendar"
            case let .ontology(spaceSlug, namespace, objectType, objectID):
                if let spaceSlug, !spaceSlug.isEmpty,
                   let namespace, !namespace.isEmpty,
                   let objectType, !objectType.isEmpty,
                   let objectID, !objectID.isEmpty {
                    return "fdb://\(spaceSlug)/ontology/\(objectType)/\(namespace):\(objectID)"
                }
                if let spaceSlug, !spaceSlug.isEmpty {
                    return "fdb://ontology/\(spaceSlug)"
                }
                return "fdb://ontology"
            case let .bots(spaceID, threadID, botID):
                var base = "fdb://bots"
                if let threadID, !threadID.isEmpty {
                    base += "/\(threadID)"
                }
                var queryParts: [String] = []
                if let spaceID, !spaceID.isEmpty {
                    queryParts.append("space=\(spaceID)")
                }
                if let botID, !botID.isEmpty {
                    queryParts.append("bot=\(botID)")
                }
                if !queryParts.isEmpty {
                    base += "?\(queryParts.joined(separator: "&"))"
                }
                return base
            case let .memory(spaceSlug, entryID):
                if let spaceSlug, !spaceSlug.isEmpty {
                    if let entryID, !entryID.isEmpty {
                        return "fdb://memory/\(spaceSlug)/\(entryID)"
                    }
                    return "fdb://memory/\(spaceSlug)"
                }
                return "fdb://memory"
            case .pair, .authCallback:
                return FDBSystemDeepLinkBridge.hubURI
            }
        }
    }
}

/// Thread-safe in-process bridge decoupling iOS 18 `AppIntent` execution from SwiftUI scene lifecycle.
/// Supports both cold-launch queued delivery and live active-scene streaming without leaking prompts or secrets into URLs.
public final class FDBSystemDeepLinkBridge: Sendable {
    public static let shared = FDBSystemDeepLinkBridge()

    public static let voiceStartURI = "fdb://voice/start"
    public static let approvalsURI = "fdb://approvals"
    public static let hubURI = "fdb://hub"
    public static let spacesURI = "fdb://spaces"
    public static let maxQueuedRoutes = 16

    private struct State: Sendable {
        var pendingQueue: [FDBSystemRoute] = []
        var observers: [UUID: AsyncStream<FDBSystemRoute>.Continuation] = [:]
    }

    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    public init() {}

    /// Builds a validated `fdb://spaces/<slug>` URI, rejecting empty, traversal (`..`), slash,
    /// backslash, or control-character payloads.
    public static func spaceURI(slug: String) -> String? {
        let trimmed = slug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeSinglePathSegment(trimmed) else {
            return nil
        }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/\\?#")
        guard let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: allowed),
              !encoded.isEmpty else {
            return nil
        }
        return "fdb://spaces/\(encoded)"
    }

    /// Parses system-level `fdb://` URIs including `fdb://voice/start` and all ``FDBDeepLinkParser`` routes.
    public static func parseSystemURI(_ rawURI: String, quickAskPrompt: String? = nil) -> FDBSystemRoute? {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 4096 else { return nil }
        guard !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            return nil
        }

        let lower = trimmed.lowercased()
        if lower == "fdb://voice/start" || lower == "fdb://voice/start/" {
            return .startVoiceCapture
        }

        guard let parsed = FDBDeepLinkParser.parse(trimmed) else {
            return nil
        }
        let cleanedPrompt = sanitizePrompt(quickAskPrompt)
        return .deepLink(parsed, quickAskPrompt: cleanedPrompt)
    }

    /// Enqueues or immediately broadcasts a validated `fdb://` URI to active scene observers.
    @discardableResult
    public func dispatch(uri: String, quickAskPrompt: String? = nil) -> Bool {
        guard let route = Self.parseSystemURI(uri, quickAskPrompt: quickAskPrompt) else {
            return false
        }
        dispatch(route: route)
        return true
    }

    public func dispatch(route: FDBSystemRoute) {
        let continuations: [AsyncStream<FDBSystemRoute>.Continuation] = state.withLock { s in
            if s.observers.isEmpty {
                if s.pendingQueue.count >= Self.maxQueuedRoutes {
                    s.pendingQueue.removeFirst()
                }
                s.pendingQueue.append(route)
                return []
            }
            return Array(s.observers.values)
        }
        for continuation in continuations {
            continuation.yield(route)
        }
    }

    /// Atomically drains any routes queued prior to scene mount (e.g. cold launch from Siri or Action Button).
    public func drainPendingRoutes() -> [FDBSystemRoute] {
        state.withLock { s in
            let drained = s.pendingQueue
            s.pendingQueue.removeAll()
            return drained
        }
    }

    /// Subscribes to live `FDBSystemRoute` events, immediately yielding any queued cold-launch routes first.
    public func routesStream() -> AsyncStream<FDBSystemRoute> {
        let id = UUID()
        return AsyncStream { continuation in
            let queued: [FDBSystemRoute] = state.withLock { s in
                let initial = s.pendingQueue
                s.pendingQueue.removeAll()
                s.observers[id] = continuation
                return initial
            }
            for item in queued {
                continuation.yield(item)
            }
            continuation.onTermination = { [state] _ in
                _ = state.withLock { $0.observers.removeValue(forKey: id) }
            }
        }
    }

    public func reset() {
        let continuations: [AsyncStream<FDBSystemRoute>.Continuation] = state.withLock { s in
            s.pendingQueue.removeAll()
            let existing = Array(s.observers.values)
            s.observers.removeAll()
            return existing
        }
        for continuation in continuations {
            continuation.finish()
        }
    }

    private static func isSafeSinglePathSegment(_ segment: String) -> Bool {
        guard !segment.isEmpty,
              segment.count <= 128,
              segment != ".",
              segment != "..",
              !segment.contains("/"),
              !segment.contains("\\"),
              !segment.contains(".."),
              !segment.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            return false
        }
        return true
    }

    private static func sanitizePrompt(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        let clamped = String(trimmed.prefix(1_000))
        return clamped
    }
}

#if canImport(AppIntents)
/// Siri / Action Button / Shortcuts intent starting an anti-interruption offline-capable meeting recording (`fdb://voice/start`).
public struct StartMeetingCaptureIntent: AppIntent {
    public static let title: LocalizedStringResource = "开始随手录音"
    public static let description = IntentDescription("立即打开 FDBase 并启动防打断随手录音，离线也可安全保存本地分片。")
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        _ = FDBSystemDeepLinkBridge.shared.dispatch(uri: FDBSystemDeepLinkBridge.voiceStartURI)
        return .result()
    }
}

/// Siri / Action Button / Shortcuts intent jumping straight to pending HITL approvals (`fdb://approvals`).
public struct OpenPendingApprovalsIntent: AppIntent {
    public static let title: LocalizedStringResource = "查看待办审批"
    public static let description = IntentDescription("打开 FDBase 待办审批列表以核验并确认工作区请求。")
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        _ = FDBSystemDeepLinkBridge.shared.dispatch(uri: FDBSystemDeepLinkBridge.approvalsURI)
        return .result()
    }
}

/// Siri / Action Button / Shortcuts intent opening FDBase Hub for quick workspace inquiry (`fdb://hub`).
public struct QuickAskFDBaseIntent: AppIntent {
    public static let title: LocalizedStringResource = "快速提问与指挥中心"
    public static let description = IntentDescription("打开 FDBase 指挥中心发起工作区对话。")
    public static let openAppWhenRun: Bool = true

    @Parameter(title: "提问内容")
    public var prompt: String?

    public init() {}

    public init(prompt: String?) {
        self.prompt = prompt
    }

    public func perform() async throws -> some IntentResult {
        _ = FDBSystemDeepLinkBridge.shared.dispatch(
            uri: FDBSystemDeepLinkBridge.hubURI,
            quickAskPrompt: prompt
        )
        return .result()
    }
}

/// Siri / Shortcuts intent opening a specific workspace Space (`fdb://spaces/<slug>`).
public struct OpenWorkspaceSpaceIntent: AppIntent {
    public static let title: LocalizedStringResource = "打开工作区空间"
    public static let description = IntentDescription("在 FDBase 中直达指定工作区空间浏览文件与知识库。")
    public static let openAppWhenRun: Bool = true

    @Parameter(title: "空间标识", default: "general")
    public var spaceSlug: String

    public init() {
        self.spaceSlug = "general"
    }

    public init(spaceSlug: String) {
        self.spaceSlug = spaceSlug
    }

    public func perform() async throws -> some IntentResult {
        let targetURI = FDBSystemDeepLinkBridge.spaceURI(slug: spaceSlug) ?? FDBSystemDeepLinkBridge.spacesURI
        _ = FDBSystemDeepLinkBridge.shared.dispatch(uri: targetURI)
        return .result()
    }
}

/// Built-in iOS 18 Siri & Action Button shortcuts provider with bilingual phrases.
public struct FDBaseAppShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: StartMeetingCaptureIntent(),
            phrases: [
                "用 \(.applicationName) 开始随手录音",
                "在 \(.applicationName) 记录会议",
                "Start meeting capture in \(.applicationName)",
            ],
            shortTitle: "随手录音",
            systemImageName: "mic.fill"
        )
        AppShortcut(
            intent: OpenPendingApprovalsIntent(),
            phrases: [
                "在 \(.applicationName) 查看待办审批",
                "打开 \(.applicationName) 审批列表",
                "Open pending approvals in \(.applicationName)",
            ],
            shortTitle: "待办审批",
            systemImageName: "checkmark.square"
        )
        AppShortcut(
            intent: QuickAskFDBaseIntent(),
            phrases: [
                "打开 \(.applicationName) 指挥中心",
                "向 \(.applicationName) 快速提问",
                "Ask \(.applicationName) in Hub",
            ],
            shortTitle: "快速提问",
            systemImageName: "bubble.left.and.bubble.right"
        )
        AppShortcut(
            intent: OpenWorkspaceSpaceIntent(),
            phrases: [
                "打开 \(.applicationName) 工作区空间",
                "在 \(.applicationName) 浏览空间文档",
                "Open workspace spaces in \(.applicationName)",
            ],
            shortTitle: "浏览空间",
            systemImageName: "folder"
        )
    }
}
#endif
