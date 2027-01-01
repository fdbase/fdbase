import FDBCore
import Foundation
import Intents
import Security
import UserNotifications

/// Shared Keychain key reader for offline `sealed` APNs decryption (zero network I/O).
struct SharedKeychainAPNsKeyProvider: APNsSealedKeyProvider, Sendable {
    private let service: String
    private let accessGroup: String?

    init(
        service: String = ShareExtensionSession.apnsKeyService,
        accessGroup: String? = ShareExtensionSession.appGroupIdentifier
    ) {
        self.service = service
        self.accessGroup = accessGroup
    }

    func notificationKeyData(for serverID: String) throws -> Data? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "apns-key:\(serverID)",
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
            kSecReturnData as String: kCFBooleanTrue as Any,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw APNsSealedDecryptError.missingDecryptionKey
        }
        return result as? Data
    }
}

/// Zero-network Notification Service Extension (`FDBaseNotificationService`):
/// - Decrypts `sealed` AES-256-GCM APNs payloads locally using Shared Keychain keys.
/// - Enforces fail-closed rejection of unencrypted plaintext payloads.
/// - Attaches Bot / Group avatar via `INSendMessageIntent`.
/// - Preserves `.passive` interruption level and counts ONLY `Needs you` items in `badge`.
final class NotificationService: UNNotificationServiceExtension {
    private let keyProvider: any APNsSealedKeyProvider = SharedKeychainAPNsKeyProvider()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        bestAttemptContent = mutable

        do {
            let resolved = try APNsNotificationDecryptor.resolve(
                userInfo: mutable.userInfo,
                keyProvider: keyProvider
            )
            mutable.title = resolved.title
            mutable.body = resolved.body
            if let threadID = resolved.threadID {
                mutable.threadIdentifier = threadID
            }
            mutable.badge = NSNumber(value: resolved.badgeCount)
            mutable.interruptionLevel = interruptionLevel(for: resolved.tier)

            if let senderID = resolved.senderID, let senderName = resolved.senderName {
                let updated = applyCommunicationIntent(
                    to: mutable,
                    senderID: senderID,
                    senderName: senderName,
                    groupName: resolved.groupName,
                    conversationID: resolved.threadID ?? senderID,
                    avatarData: resolved.avatarPNGData
                )
                contentHandler(updated)
                return
            }
            contentHandler(mutable)
        } catch {
            // Fail-closed: drop/suppress plaintext-leaking or malformed payloads without echoing content.
            mutable.title = "FDBase"
            mutable.body = "收到新动态，请打开应用查看。"
            mutable.badge = NSNumber(value: 0)
            mutable.interruptionLevel = .passive
            contentHandler(mutable)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttemptContent {
            bestAttemptContent.interruptionLevel = .passive
            contentHandler(bestAttemptContent)
        }
    }

    private func interruptionLevel(for tier: BotNotificationTier) -> UNNotificationInterruptionLevel {
        switch tier {
        case .needsYou:
            return .timeSensitive
        case .completed:
            return .active
        case .passive, .muted:
            return .passive
        }
    }

    private func applyCommunicationIntent(
        to content: UNMutableNotificationContent,
        senderID: String,
        senderName: String,
        groupName: String?,
        conversationID: String,
        avatarData: Data?
    ) -> UNNotificationContent {
        let handle = INPersonHandle(value: senderID, type: .unknown)
        let image = avatarData.map { INImage(imageData: $0) }
        let sender = INPerson(
            personHandle: handle,
            nameComponents: nil,
            displayName: senderName,
            image: image,
            contactIdentifier: nil,
            customIdentifier: senderID
        )
        let speakableGroup = groupName.map { INSpeakableString(spokenPhrase: $0) }
        let intent = INSendMessageIntent(
            recipients: nil,
            outgoingMessageType: .outgoingMessageText,
            content: content.body,
            speakableGroupName: speakableGroup,
            conversationIdentifier: conversationID,
            serviceName: "FDBase",
            sender: sender,
            attachments: nil
        )
        if let image {
            intent.setImage(image, forParameterNamed: \.sender)
        }
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        interaction.donate(completion: nil)
        return (try? content.updating(from: intent)) ?? content
    }
}
