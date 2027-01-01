import CryptoKit
import Foundation

/// Canonical event types permitted in zero-content-leak FDBase APNs payloads.
public enum APNsEventType: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case approvalCreated = "approval.created"
    case chatMessage = "chat.message"
    case botMessage = "bot.message"
    case botTaskUpdate = "bot.task.update"
    case spaceUpdated = "space.updated"
    case syncRequested = "sync.requested"
    case botDuty = "bot.duty"

    public static func fromWire(_ raw: String) -> APNsEventType? {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch normalized {
        case "approval.created", "approval_created", "approval.pending", "approval.updated", "approval":
            return .approvalCreated
        case "chat.message", "chat_message", "conversation.message", "conversation_message", "chat":
            return .chatMessage
        case "bot.message", "bot_message", "bot.mention", "bot":
            return .botMessage
        case "bot.task.update", "bot_task_update", "bot.task":
            return .botTaskUpdate
        case "space.updated", "space_updated", "space":
            return .spaceUpdated
        case "sync.requested", "sync_requested", "badge.refresh", "badge_refresh", "sync":
            return .syncRequested
        case "bot.duty", "bot_duty", "bot.alert", "bot_alert", "bots":
            return .botDuty
        default:
            return nil
        }
    }

    public var requiresResourceID: Bool {
        switch self {
        case .approvalCreated, .chatMessage, .botMessage, .botTaskUpdate, .spaceUpdated:
            return true
        case .syncRequested, .botDuty:
            return false
        }
    }
}

/// 4-tier notification classification for Bots & Group Chats (C15).
/// Only `.needsYou` contributes to the app icon badge count.
public enum BotNotificationTier: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case needsYou = "needs_you"
    case completed = "completed"
    case passive = "passive"
    case muted = "muted"

    public var displayTitle: String {
        switch self {
        case .needsYou: return "需要你"
        case .completed: return "完成时"
        case .passive: return "静默"
        case .muted: return "免打扰"
        }
    }

    public var interruptionLevelWireValue: String {
        switch self {
        case .needsYou: return "time-sensitive"
        case .completed: return "active"
        case .passive: return "passive"
        case .muted: return "passive"
        }
    }

    public var countsTowardBadge: Bool {
        self == .needsYou
    }
}

/// Policy governing how ``APNsZeroLeakParser`` handles forbidden content/PII/secret keys.
public enum APNsPayloadPolicy: Sendable, Equatable, Hashable {
    /// Fail-closed default: reject any payload that contains content, title/body, PII, or secret keys.
    case strictRejectOnLeak
    /// Strip forbidden keys and extract strictly `{ server_id, event_type, resource_id, sealed? }`,
    /// recording the redacted key names in ``APNsPayloadAudit/strippedLeakKeys``.
    case sanitizeAndStripLeaks
}

/// Errors emitted by ``APNsZeroLeakParser``.
public enum APNsPayloadParseError: Error, Sendable, Equatable, Hashable {
    case malformedPayload
    case contentLeakDetected(keys: [String])
    case missingRequiredField(String)
    case invalidFieldValue(field: String)
    case unknownEventType(String)
}

/// Errors emitted by ``APNsSealedCipher`` and ``APNsSealedKeyProvider`` during offline `sealed` decryption.
public enum APNsSealedDecryptError: Error, Sendable, Equatable, Hashable {
    case missingDecryptionKey
    case invalidSealedCiphertext
    case decryptionFailed
}

/// Strictly minimal, zero-content-leak APNs notification payload containing ONLY
/// `{ server_id, event_type, resource_id }` plus optional end-to-end encrypted `sealed` ciphertext.
public struct APNsMinimalPayload: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let serverID: String
    public let eventType: APNsEventType
    public let resourceID: String?
    public let sealedCiphertext: String?

    public init(
        serverID: String,
        eventType: APNsEventType,
        resourceID: String? = nil,
        sealedCiphertext: String? = nil
    ) {
        self.serverID = serverID
        self.eventType = eventType
        self.resourceID = resourceID
        self.sealedCiphertext = sealedCiphertext
    }

    enum CodingKeys: String, CodingKey {
        case serverID = "server_id"
        case eventType = "event_type"
        case resourceID = "resource_id"
        case sealedCiphertext = "sealed"
    }

    public var description: String {
        let resourceSummary = resourceID == nil ? "nil" : "[PRESENT]"
        let sealedSummary = sealedCiphertext == nil ? "nil" : "[SEALED]"
        return "APNsMinimalPayload(serverID=\(serverID), eventType=\(eventType.rawValue), resourceID=\(resourceSummary), sealed=\(sealedSummary))"
    }

    /// Maps this minimal push payload into the canonical `fdb://` deep-link contract.
    public func toDeepLink() -> FDBDeepLink {
        switch eventType {
        case .approvalCreated:
            if let resourceID, !resourceID.isEmpty {
                return .approvalDetail(approvalID: resourceID)
            }
            return .approvals
        case .chatMessage, .botMessage, .botTaskUpdate:
            return .chat(conversationID: resourceID)
        case .spaceUpdated:
            if let resourceID, !resourceID.isEmpty {
                return .spaceDetail(slug: resourceID)
            }
            return .spaces
        case .syncRequested:
            return .hub
        case .botDuty:
            return .bots(spaceID: nil, threadID: resourceID, botID: nil)
        }
    }

    /// Canonical `fdb://` URI representation validated through ``FDBDeepLinkParser``.
    public func canonicalDeepLinkURI() -> String {
        switch eventType {
        case .approvalCreated:
            if let resourceID, !resourceID.isEmpty {
                return "fdb://approvals/\(resourceID)"
            }
            return "fdb://approvals"
        case .chatMessage, .botMessage, .botTaskUpdate:
            if let resourceID, !resourceID.isEmpty {
                return "fdb://chat/\(resourceID)"
            }
            return "fdb://chat"
        case .spaceUpdated:
            if let resourceID, !resourceID.isEmpty {
                return "fdb://spaces/\(resourceID)"
            }
            return "fdb://spaces"
        case .syncRequested:
            return "fdb://hub"
        case .botDuty:
            if let resourceID, !resourceID.isEmpty {
                return "fdb://bots/\(resourceID)"
            }
            return "fdb://bots"
        }
    }

    /// Generic, zero-content-leak local notification title safe to display on locked screens.
    public func localizedGenericTitle(locale: ErrorLocale = .zh) -> String {
        switch (eventType, locale) {
        case (.approvalCreated, .zh): return "待处理审批"
        case (.approvalCreated, .en): return "Pending Approval"
        case (.chatMessage, .zh): return "新消息提醒"
        case (.chatMessage, .en): return "New Message"
        case (.botMessage, .zh): return "机器人动态"
        case (.botMessage, .en): return "Bot Update"
        case (.botTaskUpdate, .zh): return "任务进度更新"
        case (.botTaskUpdate, .en): return "Task Progress"
        case (.spaceUpdated, .zh): return "空间动态"
        case (.spaceUpdated, .en): return "Workspace Update"
        case (.syncRequested, .zh): return "工作区同步"
        case (.syncRequested, .en): return "Workspace Sync"
        case (.botDuty, .zh): return "智能体值班汇报"
        case (.botDuty, .en): return "Bot Duty Update"
        }
    }

    /// Generic, zero-content-leak local notification body safe to display on locked screens.
    public func localizedGenericBody(locale: ErrorLocale = .zh) -> String {
        switch (eventType, locale) {
        case (.approvalCreated, .zh): return "您有一条新的审批请求，请打开应用查看详情。"
        case (.approvalCreated, .en): return "You have a new approval request. Open the app to review."
        case (.chatMessage, .zh): return "工作区收到新消息，请打开应用查看。"
        case (.chatMessage, .en): return "You received a new message in your workspace."
        case (.botMessage, .zh): return "机器人发来新进展，请打开应用查看。"
        case (.botMessage, .en): return "A bot posted a new update. Open the app to review."
        case (.botTaskUpdate, .zh): return "后台任务状态已更新。"
        case (.botTaskUpdate, .en): return "Background task status updated."
        case (.spaceUpdated, .zh): return "空间内容已更新，请打开应用查看。"
        case (.spaceUpdated, .en): return "Your workspace has been updated."
        case (.syncRequested, .zh): return "工作区状态已更新。"
        case (.syncRequested, .en): return "Workspace status has been updated."
        case (.botDuty, .zh): return "值班智能体发布了新的频道动态，请打开应用查看。"
        case (.botDuty, .en): return "A duty bot posted a new channel update. Open the app to view."
        }
    }
}

/// Decrypted structured notification payload recovered strictly on-device from `sealed` ciphertext.
public struct APNsSealedNotificationContent: Sendable, Codable, Equatable, Hashable {
    public let title: String
    public let body: String
    public let senderID: String
    public let senderName: String
    public let groupName: String?
    public let threadID: String?
    public let avatarPNGDataBase64: String?
    public let tier: BotNotificationTier
    public let needsYouBadgeCount: Int

    public init(
        title: String,
        body: String,
        senderID: String,
        senderName: String,
        groupName: String? = nil,
        threadID: String? = nil,
        avatarPNGDataBase64: String? = nil,
        tier: BotNotificationTier = .passive,
        needsYouBadgeCount: Int = 0
    ) {
        self.title = title
        self.body = body
        self.senderID = senderID
        self.senderName = senderName
        self.groupName = groupName
        self.threadID = threadID
        self.avatarPNGDataBase64 = avatarPNGDataBase64
        self.tier = tier
        self.needsYouBadgeCount = max(0, needsYouBadgeCount)
    }

    /// Effective app-icon badge strictly counting `Needs you` items only.
    public var effectiveBadgeCount: Int {
        tier.countsTowardBadge ? max(1, needsYouBadgeCount) : needsYouBadgeCount
    }
}

/// Provider abstraction for reading per-server 32-byte symmetric keys from Shared Keychain offline.
public protocol APNsSealedKeyProvider: Sendable {
    func notificationKeyData(for serverID: String) throws -> Data?
}

/// Result produced by ``APNsNotificationDecryptor`` for ``FDBaseNotificationService``.
public struct APNsResolvedNotification: Sendable, Equatable, Hashable {
    public let audit: APNsPayloadAudit
    public let title: String
    public let body: String
    public let senderID: String?
    public let senderName: String?
    public let groupName: String?
    public let threadID: String?
    public let avatarPNGData: Data?
    public let tier: BotNotificationTier
    public let badgeCount: Int
    public let decryptedLocally: Bool

    public init(
        audit: APNsPayloadAudit,
        title: String,
        body: String,
        senderID: String? = nil,
        senderName: String? = nil,
        groupName: String? = nil,
        threadID: String? = nil,
        avatarPNGData: Data? = nil,
        tier: BotNotificationTier,
        badgeCount: Int,
        decryptedLocally: Bool
    ) {
        self.audit = audit
        self.title = title
        self.body = body
        self.senderID = senderID
        self.senderName = senderName
        self.groupName = groupName
        self.threadID = threadID
        self.avatarPNGData = avatarPNGData
        self.tier = tier
        self.badgeCount = max(0, badgeCount)
        self.decryptedLocally = decryptedLocally
    }
}

/// AES-256-GCM local cipher for `sealed` APNs payloads (zero network).
public enum APNsSealedCipher: Sendable {
    public static let requiredKeyByteCount = 32

    public static func seal(
        _ content: APNsSealedNotificationContent,
        keyData: Data
    ) throws -> String {
        guard keyData.count == requiredKeyByteCount else {
            throw APNsSealedDecryptError.missingDecryptionKey
        }
        let plaintext = try JSONEncoder().encode(content)
        let key = SymmetricKey(data: keyData)
        let box = try AES.GCM.seal(plaintext, using: key)
        guard let combined = box.combined else {
            throw APNsSealedDecryptError.invalidSealedCiphertext
        }
        return combined.base64EncodedString()
    }

    public static func open(
        sealedBase64: String,
        keyData: Data
    ) throws -> APNsSealedNotificationContent {
        guard keyData.count == requiredKeyByteCount else {
            throw APNsSealedDecryptError.missingDecryptionKey
        }
        guard let combined = Data(base64Encoded: sealedBase64), combined.count > 28 else {
            throw APNsSealedDecryptError.invalidSealedCiphertext
        }
        let key = SymmetricKey(data: keyData)
        do {
            let box = try AES.GCM.SealedBox(combined: combined)
            let plaintext = try AES.GCM.open(box, using: key)
            return try JSONDecoder().decode(APNsSealedNotificationContent.self, from: plaintext)
        } catch {
            throw APNsSealedDecryptError.decryptionFailed
        }
    }
}

/// Offline, fail-closed APNs notification decryptor shared between `FDBaseNotificationService` and tests.
public enum APNsNotificationDecryptor: Sendable {
    /// Parses `userInfo` under strict fail-closed zero-leak policy, then locally decrypts `sealed`
    /// content using `keyProvider` without any network calls. Unencrypted plaintext payloads are
    /// always rejected with ``APNsPayloadParseError/contentLeakDetected(keys:)``.
    public static func resolve(
        userInfo: [AnyHashable: Any],
        keyProvider: any APNsSealedKeyProvider,
        locale: ErrorLocale = .zh
    ) throws -> APNsResolvedNotification {
        let audit = try APNsZeroLeakParser.parse(userInfo: userInfo, policy: .strictRejectOnLeak)

        if let sealed = audit.payload.sealedCiphertext {
            guard let keyData = try keyProvider.notificationKeyData(for: audit.payload.serverID) else {
                return fallbackResolved(audit: audit, locale: locale)
            }
            let decrypted = try APNsSealedCipher.open(sealedBase64: sealed, keyData: keyData)
            let avatarData = decrypted.avatarPNGDataBase64.flatMap { Data(base64Encoded: $0) }
            // Preserve .passive tier from aps.interruption-level when explicitly set to passive.
            let effectiveTier: BotNotificationTier = audit.interruptionLevel == "passive"
                ? .passive
                : decrypted.tier
            let effectiveBadge = effectiveTier == .passive
                ? decrypted.needsYouBadgeCount
                : decrypted.effectiveBadgeCount
            return APNsResolvedNotification(
                audit: audit,
                title: decrypted.title,
                body: decrypted.body,
                senderID: decrypted.senderID,
                senderName: decrypted.senderName,
                groupName: decrypted.groupName,
                threadID: decrypted.threadID ?? audit.payload.resourceID,
                avatarPNGData: avatarData,
                tier: effectiveTier,
                badgeCount: effectiveBadge,
                decryptedLocally: true
            )
        }

        return fallbackResolved(audit: audit, locale: locale)
    }

    private static func fallbackResolved(
        audit: APNsPayloadAudit,
        locale: ErrorLocale
    ) -> APNsResolvedNotification {
        let tier: BotNotificationTier
        if audit.interruptionLevel == "passive" {
            tier = .passive
        } else if audit.payload.eventType == .approvalCreated {
            tier = .needsYou
        } else {
            tier = .passive
        }
        let badge = tier.countsTowardBadge ? (audit.badgeCount ?? 1) : 0
        return APNsResolvedNotification(
            audit: audit,
            title: audit.payload.localizedGenericTitle(locale: locale),
            body: audit.payload.localizedGenericBody(locale: locale),
            threadID: audit.payload.resourceID,
            tier: tier,
            badgeCount: badge,
            decryptedLocally: false
        )
    }
}

/// Audit envelope returned by ``APNsZeroLeakParser`` with leak-stripping metadata.
public struct APNsPayloadAudit: Sendable, Equatable, Hashable {
    public let payload: APNsMinimalPayload
    public let isSilentBackgroundPush: Bool
    public let badgeCount: Int?
    public let interruptionLevel: String?
    public let strippedLeakKeys: [String]

    public init(
        payload: APNsMinimalPayload,
        isSilentBackgroundPush: Bool,
        badgeCount: Int? = nil,
        interruptionLevel: String? = nil,
        strippedLeakKeys: [String] = []
    ) {
        self.payload = payload
        self.isSilentBackgroundPush = isSilentBackgroundPush
        self.badgeCount = badgeCount
        self.interruptionLevel = interruptionLevel
        self.strippedLeakKeys = strippedLeakKeys
    }
}

/// Fail-closed zero-content-leak APNs payload parser.
///
/// Strictly accepts ONLY `{ server_id, event_type, resource_id, sealed? }` (at root or inside an `fdb`
/// envelope) plus minimal silent/generic `aps` routing metadata. Plaintext alert bodies/titles/PII
/// are always rejected under `.strictRejectOnLeak`.
public enum APNsZeroLeakParser: Sendable {
    public static let maxIdentifierLength = 128
    public static let maxSealedLength = 4096

    private static let allowedRootKeys: Set<String> = [
        "aps",
        "fdb",
        "server_id",
        "event_type",
        "resource_id",
        "sealed",
    ]

    private static let allowedEnvelopeKeys: Set<String> = [
        "server_id",
        "event_type",
        "resource_id",
        "sealed",
    ]

    private static let allowedAPSKeys: Set<String> = [
        "alert",
        "badge",
        "category",
        "content-available",
        "interruption-level",
        "mutable-content",
        "relevance-score",
        "sound",
        "thread-id",
    ]

    private static let allowedAPSAlertKeys: Set<String> = [
        "loc-key",
        "title-loc-key",
        "subtitle-loc-key",
    ]

    private static let allowedInterruptionLevels: Set<String> = [
        "passive",
        "active",
        "time-sensitive",
    ]

    public static func parse(
        jsonData: Data,
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) throws -> APNsPayloadAudit {
        guard !jsonData.isEmpty, jsonData.count <= 8192 else {
            throw APNsPayloadParseError.malformedPayload
        }
        let decoded: AnyJSONValue
        do {
            decoded = try JSONDecoder().decode(AnyJSONValue.self, from: jsonData)
        } catch {
            throw APNsPayloadParseError.malformedPayload
        }
        guard case let .object(dict) = decoded else {
            throw APNsPayloadParseError.malformedPayload
        }
        return try parse(jsonObject: dict, policy: policy)
    }

    public static func parse(
        userInfo: [AnyHashable: Any],
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) throws -> APNsPayloadAudit {
        var jsonObject: [String: AnyJSONValue] = [:]
        for (rawKey, rawValue) in userInfo {
            guard let key = rawKey as? String else {
                throw APNsPayloadParseError.malformedPayload
            }
            guard let converted = convertAnyToJSONValue(rawValue) else {
                throw APNsPayloadParseError.malformedPayload
            }
            jsonObject[key] = converted
        }
        return try parse(jsonObject: jsonObject, policy: policy)
    }

    public static func parse(
        jsonObject: [String: AnyJSONValue],
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) throws -> APNsPayloadAudit {
        var leakedKeys: [String] = []
        var isSilentBackgroundPush = false
        var badgeCount: Int?
        var interruptionLevel: String?

        for key in jsonObject.keys.sorted() {
            if !allowedRootKeys.contains(key) {
                leakedKeys.append(key)
            }
        }

        if let apsValue = jsonObject["aps"] {
            guard case let .object(apsDict) = apsValue else {
                throw APNsPayloadParseError.malformedPayload
            }
            for apsKey in apsDict.keys.sorted() {
                if !allowedAPSKeys.contains(apsKey) {
                    leakedKeys.append("aps.\(apsKey)")
                }
            }
            if let contentAvailable = apsDict["content-available"] {
                if let intVal = contentAvailable.intValue {
                    isSilentBackgroundPush = (intVal == 1)
                } else if let boolVal = contentAvailable.boolValue {
                    isSilentBackgroundPush = boolVal
                } else {
                    throw APNsPayloadParseError.invalidFieldValue(field: "aps.content-available")
                }
            }
            if let badgeVal = apsDict["badge"] {
                if let intVal = badgeVal.intValue, intVal >= 0, let exact = Int(exactly: intVal) {
                    badgeCount = exact
                } else {
                    throw APNsPayloadParseError.invalidFieldValue(field: "aps.badge")
                }
            }
            if let levelVal = apsDict["interruption-level"] {
                if let levelStr = levelVal.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                   allowedInterruptionLevels.contains(levelStr) {
                    interruptionLevel = levelStr
                } else {
                    throw APNsPayloadParseError.invalidFieldValue(field: "aps.interruption-level")
                }
            }
            if let alertVal = apsDict["alert"] {
                switch alertVal {
                case .null:
                    break
                case .string:
                    leakedKeys.append("aps.alert")
                case let .object(alertDict):
                    for alertKey in alertDict.keys.sorted() {
                        if !allowedAPSAlertKeys.contains(alertKey) {
                            leakedKeys.append("aps.alert.\(alertKey)")
                        } else if let val = alertDict[alertKey]?.stringValue,
                                  !isSafeLocalizationKey(val) {
                            leakedKeys.append("aps.alert.\(alertKey)")
                        }
                    }
                default:
                    leakedKeys.append("aps.alert")
                }
            }
        }

        let fieldSource: [String: AnyJSONValue]
        if let nestedFDB = jsonObject["fdb"] {
            guard case let .object(fdbDict) = nestedFDB else {
                throw APNsPayloadParseError.malformedPayload
            }
            for fdbKey in fdbDict.keys.sorted() {
                if !allowedEnvelopeKeys.contains(fdbKey) {
                    leakedKeys.append("fdb.\(fdbKey)")
                }
            }
            fieldSource = fdbDict
        } else {
            fieldSource = jsonObject
        }

        let deduplicatedLeaks = Array(Set(leakedKeys)).sorted()
        if !deduplicatedLeaks.isEmpty, policy == .strictRejectOnLeak {
            throw APNsPayloadParseError.contentLeakDetected(keys: deduplicatedLeaks)
        }

        guard let rawServerID = extractNonBlankString(from: fieldSource["server_id"]) else {
            throw APNsPayloadParseError.missingRequiredField("server_id")
        }
        guard isSafeIdentifier(rawServerID) else {
            throw APNsPayloadParseError.invalidFieldValue(field: "server_id")
        }

        guard let rawEventType = extractNonBlankString(from: fieldSource["event_type"]) else {
            throw APNsPayloadParseError.missingRequiredField("event_type")
        }
        guard let eventType = APNsEventType.fromWire(rawEventType) else {
            throw APNsPayloadParseError.unknownEventType(rawEventType)
        }

        let resolvedResourceID: String?
        if let rawResourceVal = fieldSource["resource_id"], rawResourceVal != .null {
            guard let resourceString = extractNonBlankString(from: rawResourceVal),
                  isSafeIdentifier(resourceString) else {
                throw APNsPayloadParseError.invalidFieldValue(field: "resource_id")
            }
            resolvedResourceID = resourceString
        } else {
            resolvedResourceID = nil
        }

        if eventType.requiresResourceID, resolvedResourceID == nil {
            throw APNsPayloadParseError.missingRequiredField("resource_id")
        }

        let resolvedSealed: String?
        let rawSealedVal = fieldSource["sealed"] ?? jsonObject["sealed"]
        if let rawSealedVal, rawSealedVal != .null {
            guard let sealedString = extractNonBlankString(from: rawSealedVal),
                  isValidSealedBase64(sealedString) else {
                throw APNsPayloadParseError.invalidFieldValue(field: "sealed")
            }
            resolvedSealed = sealedString
        } else {
            resolvedSealed = nil
        }

        let payload = APNsMinimalPayload(
            serverID: rawServerID,
            eventType: eventType,
            resourceID: resolvedResourceID,
            sealedCiphertext: resolvedSealed
        )

        guard FDBDeepLinkParser.parse(payload.canonicalDeepLinkURI()) != nil else {
            throw APNsPayloadParseError.invalidFieldValue(field: "resource_id")
        }

        return APNsPayloadAudit(
            payload: payload,
            isSilentBackgroundPush: isSilentBackgroundPush,
            badgeCount: badgeCount,
            interruptionLevel: interruptionLevel,
            strippedLeakKeys: deduplicatedLeaks
        )
    }

    // MARK: - Validation Helpers

    private static func extractNonBlankString(from value: AnyJSONValue?) -> String? {
        guard case let .string(raw) = value else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    public static func isSafeIdentifier(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= maxIdentifierLength else { return false }
        guard value != ".", value != "..", !value.contains("..") else { return false }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let isUpper = (0x41...0x5A).contains(v)
            let isLower = (0x61...0x7A).contains(v)
            let isDigit = (0x30...0x39).contains(v)
            let isPunct = (v == 0x2D || v == 0x2E || v == 0x3A || v == 0x5F)
            if !(isUpper || isLower || isDigit || isPunct) {
                return false
            }
        }
        return true
    }

    private static func isValidSealedBase64(_ value: String) -> Bool {
        guard value.count >= 40, value.count <= maxSealedLength else { return false }
        guard let decoded = Data(base64Encoded: value), decoded.count > 28 else { return false }
        return true
    }

    private static func isSafeLocalizationKey(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 64 else { return false }
        for scalar in trimmed.unicodeScalars {
            let v = scalar.value
            let isUpper = (0x41...0x5A).contains(v)
            let isLower = (0x61...0x7A).contains(v)
            let isDigit = (0x30...0x39).contains(v)
            let isDotOrUnderscore = (v == 0x2E || v == 0x5F || v == 0x2D)
            if !(isUpper || isLower || isDigit || isDotOrUnderscore) {
                return false
            }
        }
        return true
    }

    private static func convertAnyToJSONValue(_ raw: Any) -> AnyJSONValue? {
        if raw is NSNull { return .null }
        if let stringVal = raw as? String { return .string(stringVal) }
        if let numberVal = raw as? NSNumber {
            if CFGetTypeID(numberVal) == CFBooleanGetTypeID() {
                return .bool(numberVal.boolValue)
            }
            let doubleVal = numberVal.doubleValue
            if doubleVal.rounded() == doubleVal, let int64Val = Int64(exactly: doubleVal) {
                return .int(int64Val)
            }
            return .double(doubleVal)
        }
        if let boolVal = raw as? Bool { return .bool(boolVal) }
        if let intVal = raw as? Int { return .int(Int64(intVal)) }
        if let int64Val = raw as? Int64 { return .int(int64Val) }
        if let doubleVal = raw as? Double { return .double(doubleVal) }
        if let arrayVal = raw as? [Any] {
            var out: [AnyJSONValue] = []
            out.reserveCapacity(arrayVal.count)
            for item in arrayVal {
                guard let converted = convertAnyToJSONValue(item) else { return nil }
                out.append(converted)
            }
            return .array(out)
        }
        if let dictVal = raw as? [AnyHashable: Any] {
            var out: [String: AnyJSONValue] = [:]
            for (k, v) in dictVal {
                guard let keyStr = k as? String,
                      let converted = convertAnyToJSONValue(v) else {
                    return nil
                }
                out[keyStr] = converted
            }
            return .object(out)
        }
        return nil
    }
}
