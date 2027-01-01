import CryptoKit
import FDBCore
import Foundation

/// Recent Share target entry persisted in App Group state (strictly capped at 3).
public struct ShareTargetRef: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let displayName: String
    public let isGroup: Bool
    public let lastUsedAt: Date
    public let spaceID: String?
    public let threadID: String?

    public init(
        id: String,
        displayName: String,
        isGroup: Bool = false,
        lastUsedAt: Date = Date(),
        spaceID: String? = nil,
        threadID: String? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.isGroup = isGroup
        self.lastUsedAt = lastUsedAt
        self.spaceID = spaceID
        self.threadID = threadID
    }
}

/// Outbound payload assembled inside `FDBaseShare` for direct in-extension upload
/// (strictly zero private `openURL` calls).
public struct ShareDirectPayload: Sendable, Codable, Equatable, Hashable {
    public let serverID: String
    public let targetBotID: String
    public let text: String
    public let clientNonce: String
    public let isPasted: Bool
    public let attachmentName: String?
    public let attachmentByteCount: Int
    public let attachmentSHA256: String?
    public let spaceID: String?
    public let threadID: String?

    public init(
        serverID: String,
        targetBotID: String,
        text: String,
        clientNonce: String = UUID().uuidString,
        isPasted: Bool = true,
        attachmentName: String? = nil,
        attachmentByteCount: Int = 0,
        attachmentSHA256: String? = nil,
        spaceID: String? = nil,
        threadID: String? = nil
    ) {
        self.serverID = serverID
        self.targetBotID = targetBotID
        self.text = text
        self.clientNonce = clientNonce
        self.isPasted = isPasted
        self.attachmentName = attachmentName
        self.attachmentByteCount = attachmentByteCount
        self.attachmentSHA256 = attachmentSHA256
        self.spaceID = spaceID
        self.threadID = threadID
    }
}

/// Streaming digest & bounded memory summary produced using `.mappedIfSafe`.
public struct MappedAttachmentDigest: Sendable, Equatable, Hashable {
    public let fileName: String
    public let byteCount: Int
    public let sha256Hex: String
    public let peakChunkBytes: Int

    public init(fileName: String, byteCount: Int, sha256Hex: String, peakChunkBytes: Int) {
        self.fileName = fileName
        self.byteCount = byteCount
        self.sha256Hex = sha256Hex
        self.peakChunkBytes = peakChunkBytes
    }
}

/// Errors emitted by ``BotShareEngine``.
public enum BotShareEngineError: Error, Sendable, Equatable, Hashable {
    case emptyPayload
    case duplicateClientNonce(String)
    case fileTooLarge(bytes: Int, limit: Int)
    case unreadableFile
}

/// Transport abstraction allowing `FDBaseShare` to send directly inside the extension
/// without invoking private `openURL`.
public protocol ShareDirectTransport: Sendable {
    func sendDirect(_ payload: ShareDirectPayload) async throws
}

/// Pure-Foundation share ingestion engine enforcing:
/// - `.mappedIfSafe` bounded-chunk file hashing/streaming (`< 80MB` extension memory budget)
/// - `Recent` target list capped at 3 items
/// - `pasted` memory isolation flag
/// - `clientNonce` idempotency guard
public actor BotShareEngine {
    public static let maxRecentTargets = 3
    public static let maxShareAttachmentBytes = 100 * 1024 * 1024
    public static let defaultChunkBytes = 256 * 1024

    private var recentTargets: [ShareTargetRef]
    private var seenNonces: Set<String> = []
    private let transport: any ShareDirectTransport

    public init(
        initialRecentTargets: [ShareTargetRef] = [],
        transport: any ShareDirectTransport
    ) {
        self.recentTargets = Array(
            initialRecentTargets
                .sorted { $0.lastUsedAt > $1.lastUsedAt }
                .prefix(Self.maxRecentTargets)
        )
        self.transport = transport
    }

    public func currentRecentTargets() -> [ShareTargetRef] {
        recentTargets
    }

    /// Inspects a potentially large file (e.g. 80MB PDF) using `.mappedIfSafe` and bounded
    /// chunk slices so heap footprint stays strictly below the iOS Share Extension 80MB ceiling.
    public static func inspectFileMappedIfSafe(
        at url: URL,
        chunkBytes: Int = defaultChunkBytes
    ) throws -> MappedAttachmentDigest {
        let effectiveChunk = max(4096, min(chunkBytes, 1024 * 1024))
        let mappedData: Data
        do {
            mappedData = try Data(contentsOf: url, options: .mappedIfSafe)
        } catch {
            throw BotShareEngineError.unreadableFile
        }
        guard mappedData.count <= maxShareAttachmentBytes else {
            throw BotShareEngineError.fileTooLarge(
                bytes: mappedData.count,
                limit: maxShareAttachmentBytes
            )
        }

        var hasher = SHA256()
        var offset = 0
        var peakChunk = 0
        while offset < mappedData.count {
            let end = min(offset + effectiveChunk, mappedData.count)
            let slice = mappedData[offset..<end]
            peakChunk = max(peakChunk, slice.count)
            hasher.update(data: slice)
            offset = end
        }
        let digest = hasher.finalize()
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return MappedAttachmentDigest(
            fileName: url.lastPathComponent,
            byteCount: mappedData.count,
            sha256Hex: hex,
            peakChunkBytes: peakChunk
        )
    }

    /// Sends a share draft directly inside the extension, enforcing `clientNonce` idempotency,
    /// `pasted` isolation, and LRU update of the 3-item `Recent` list.
    @discardableResult
    public func submitDirect(
        serverID: String,
        target: ShareTargetRef,
        text: String,
        attachmentURL: URL? = nil,
        clientNonce: String = UUID().uuidString,
        isPasted: Bool = true
    ) async throws -> ShareDirectPayload {
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedText.isEmpty || attachmentURL != nil else {
            throw BotShareEngineError.emptyPayload
        }
        guard !seenNonces.contains(clientNonce) else {
            throw BotShareEngineError.duplicateClientNonce(clientNonce)
        }

        let digest: MappedAttachmentDigest?
        if let attachmentURL {
            digest = try Self.inspectFileMappedIfSafe(at: attachmentURL)
        } else {
            digest = nil
        }

        let payload = ShareDirectPayload(
            serverID: serverID,
            targetBotID: target.id,
            text: trimmedText,
            clientNonce: clientNonce,
            isPasted: isPasted,
            attachmentName: digest?.fileName,
            attachmentByteCount: digest?.byteCount ?? 0,
            attachmentSHA256: digest?.sha256Hex,
            spaceID: target.spaceID,
            threadID: target.threadID
        )

        try await transport.sendDirect(payload)
        seenNonces.insert(clientNonce)
        recordRecentTarget(target)
        return payload
    }

    private func recordRecentTarget(_ target: ShareTargetRef) {
        recentTargets.removeAll { $0.id == target.id }
        let updated = ShareTargetRef(
            id: target.id,
            displayName: target.displayName,
            isGroup: target.isGroup,
            lastUsedAt: Date(),
            spaceID: target.spaceID,
            threadID: target.threadID
        )
        recentTargets.insert(updated, at: 0)
        if recentTargets.count > Self.maxRecentTargets {
            recentTargets = Array(recentTargets.prefix(Self.maxRecentTargets))
        }
    }
}

/// Snapshot model shared with Home/Lock Screen Widgets and iOS 18 `UrgentBotControl`.
public struct BotWidgetSnapshot: Sendable, Codable, Equatable, Hashable {
    public let serverID: String
    public let needsYouCount: Int
    public let urgentBotName: String?
    public let updatedAt: Date

    public init(
        serverID: String,
        needsYouCount: Int,
        urgentBotName: String?,
        updatedAt: Date = Date()
    ) {
        self.serverID = serverID
        self.needsYouCount = max(0, needsYouCount)
        self.urgentBotName = urgentBotName
        self.updatedAt = updatedAt
    }
}

/// Coordinates App Group widget snapshot persistence and guarantees immediate (< 1s) snapshot
/// clearing whenever the active server switches to prevent cross-server data bleed.
public actor WidgetSnapshotCoordinator {
    private var activeServerID: String?
    private var currentSnapshot: BotWidgetSnapshot?
    private let onTimelineReload: @Sendable () -> Void

    public init(onTimelineReload: @escaping @Sendable () -> Void = {}) {
        self.onTimelineReload = onTimelineReload
    }

    public func publish(_ snapshot: BotWidgetSnapshot) {
        if let activeServerID, activeServerID != snapshot.serverID {
            currentSnapshot = nil
        }
        activeServerID = snapshot.serverID
        currentSnapshot = snapshot
        onTimelineReload()
    }

    public func snapshot() -> BotWidgetSnapshot? {
        currentSnapshot
    }

    /// Synchronously clears the previous server's widget snapshot and triggers a timeline reload
    /// well within the 1-second cross-server isolation SLA.
    public func handleServerSwitch(to newServerID: String) -> TimeInterval {
        let start = Date()
        if activeServerID != newServerID {
            currentSnapshot = nil
            activeServerID = newServerID
            onTimelineReload()
        }
        return Date().timeIntervalSince(start)
    }
}
