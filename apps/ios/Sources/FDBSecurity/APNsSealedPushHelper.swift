import CryptoKit
import FDBCore
import Foundation
import os

public enum APNsSealedPushError: Error, Sendable, Equatable, Hashable {
    case keychainUnavailableBeforeFirstUnlock, missingPushSubkey, invalidSubkeyLength, invalidPushID
    case replayedPushID(String)
    case payloadTooLarge(maxBytes: Int, actualBytes: Int)
    case invalidCiphertext, decryptionFailed
}

/// Reads ONLY the isolated APNs push decryption subkey from App Group Keychain.
public protocol APNsPushSubkeyProviding: Sendable {
    func pushDecryptionSubkey(forHostID hostID: String) throws -> Data?
}

public struct APNsSealedPushResolution: Sendable, Equatable, Hashable {
    public let pushID: String, title: String, body: String
    public let content: APNsSealedNotificationContent?
    public let decryptedLocally: Bool, usedBFUFallback: Bool
    public init(pushID: String, title: String, body: String, content: APNsSealedNotificationContent? = nil, decryptedLocally: Bool, usedBFUFallback: Bool) {
        self.pushID = pushID; self.title = title; self.body = body; self.content = content; self.decryptedLocally = decryptedLocally; self.usedBFUFallback = usedBFUFallback
    }
}

/// Fixed-capacity `push_id` replay ring buffer (default 256 entries per ADR-0009 §3.3).
public final class APNsPushReplayRingBuffer: Sendable {
    public static let defaultCapacity = 256
    private struct State: Sendable { var ring: [String] = []; var seen: Set<String> = []; var idx = 0 }
    public let capacity: Int
    private let state = OSAllocatedUnfairLock(initialState: State())
    public init(capacity: Int = APNsPushReplayRingBuffer.defaultCapacity) { self.capacity = max(1, capacity) }

    public func checkAndRecord(pushID: String) -> Bool {
        let cap = capacity
        return state.withLock { s in
            if s.seen.contains(pushID) { return true }
            if s.ring.count < cap { s.ring.append(pushID) } else {
                s.seen.remove(s.ring[s.idx]); s.ring[s.idx] = pushID; s.idx = (s.idx + 1) % cap
            }
            s.seen.insert(pushID); return false
        }
    }
    public var count: Int { state.withLock { $0.seen.count } }
    public func contains(_ pushID: String) -> Bool { state.withLock { $0.seen.contains(pushID) } }
}

/// Pure CryptoKit APNs `sealed` push decryption helper (dedicated subkey, `<= 2.5 KiB`, 256-entry replay ring, BFU fallback).
public enum APNsSealedPushHelper: Sendable {
    public static let subkeyByteCount = 32, maxSealedCiphertextBytes = 2560

    public static func derivePushDecryptionSubkey(masterSecret: Data, hostID: String, deviceID: String) throws -> Data {
        guard masterSecret.count >= 32 else { throw APNsSealedPushError.invalidSubkeyLength }
        let key = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: masterSecret), salt: Data("fdbase:apns-push-salt:v1".utf8),
            info: Data("fdbase:apns-push-subkey:v1|\(hostID)|\(deviceID)".utf8), outputByteCount: subkeyByteCount
        )
        return key.withUnsafeBytes { Data($0) }
    }

    public static func associatedData(hostID: String, pushID: String) -> Data { Data("fdbase:apns-sealed:v1|\(hostID)|\(pushID)".utf8) }

    public static func seal(content: APNsSealedNotificationContent, hostID: String, pushID: String, subkey: Data) throws -> String {
        guard subkey.count == subkeyByteCount else { throw APNsSealedPushError.invalidSubkeyLength }
        guard isValidPushID(pushID) else { throw APNsSealedPushError.invalidPushID }
        let box = try AES.GCM.seal(try JSONEncoder().encode(content), using: SymmetricKey(data: subkey), authenticating: associatedData(hostID: hostID, pushID: pushID))
        guard let combined = box.combined else { throw APNsSealedPushError.invalidCiphertext }
        guard combined.count <= maxSealedCiphertextBytes else { throw APNsSealedPushError.payloadTooLarge(maxBytes: maxSealedCiphertextBytes, actualBytes: combined.count) }
        return combined.base64EncodedString()
    }

    public static func decrypt(
        sealedBase64: String, hostID: String, pushID: String,
        keyProvider: any APNsPushSubkeyProviding, replayBuffer: APNsPushReplayRingBuffer, locale: ErrorLocale = .zh
    ) throws -> APNsSealedPushResolution {
        guard isValidPushID(pushID) else { throw APNsSealedPushError.invalidPushID }
        guard let combined = Data(base64Encoded: sealedBase64), combined.count > 28 else { throw APNsSealedPushError.invalidCiphertext }
        guard combined.count <= maxSealedCiphertextBytes else { throw APNsSealedPushError.payloadTooLarge(maxBytes: maxSealedCiphertextBytes, actualBytes: combined.count) }
        if replayBuffer.checkAndRecord(pushID: pushID) { throw APNsSealedPushError.replayedPushID(pushID) }
        let subkey: Data?
        do { subkey = try keyProvider.pushDecryptionSubkey(forHostID: hostID) }
        catch APNsSealedPushError.keychainUnavailableBeforeFirstUnlock { return bfuFallback(pushID: pushID, locale: locale) }
        guard let subkey else { return bfuFallback(pushID: pushID, locale: locale) }
        guard subkey.count == subkeyByteCount else { throw APNsSealedPushError.invalidSubkeyLength }
        do {
            let pt = try AES.GCM.open(try AES.GCM.SealedBox(combined: combined), using: SymmetricKey(data: subkey), authenticating: associatedData(hostID: hostID, pushID: pushID))
            let content = try JSONDecoder().decode(APNsSealedNotificationContent.self, from: pt)
            return APNsSealedPushResolution(pushID: pushID, title: content.title, body: content.body, content: content, decryptedLocally: true, usedBFUFallback: false)
        } catch { throw APNsSealedPushError.decryptionFailed }
    }

    public static func bfuFallbackTitle(locale: ErrorLocale = .zh) -> String { locale == .zh ? "FDBase 新消息" : "New FDBase Notification" }
    public static func bfuFallbackBody(locale: ErrorLocale = .zh) -> String {
        locale == .zh ? "您有一条新的加密通知，解锁设备后查看详情。" : "You have a new encrypted notification. Unlock your device to view."
    }
    private static func bfuFallback(pushID: String, locale: ErrorLocale) -> APNsSealedPushResolution {
        APNsSealedPushResolution(pushID: pushID, title: bfuFallbackTitle(locale: locale), body: bfuFallbackBody(locale: locale), decryptedLocally: false, usedBFUFallback: true)
    }
    private static func isValidPushID(_ id: String) -> Bool { !id.isEmpty && id == id.trimmingCharacters(in: .whitespacesAndNewlines) && id.count <= 128 && APNsZeroLeakParser.isSafeIdentifier(id) }
}
