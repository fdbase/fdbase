import FDBCore
import Foundation
import os
import Security

/// Low-level Keychain persistence backend injected into ``KeychainStore`` so
/// production uses Apple Keychain Services while unit tests run deterministically
/// in-memory without macOS Keychain entitlement prompts.
public protocol KeychainBackendProtocol: Sendable {
    func read(service: String, account: String) throws -> Data?
    func write(_ data: Data, service: String, account: String) throws
    func delete(service: String, account: String) throws
}

public enum KeychainError: Error, Sendable, Equatable, Hashable {
    case invalidServerID
    case osStatus(Int32)
    case unexpectedPayloadType
}

/// Production Apple Security framework backend backed by Keychain Services.
/// Always pins items to `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`
/// and explicitly disables iCloud synchronization (`kSecAttrSynchronizable = false`).
public struct SystemKeychainBackend: KeychainBackendProtocol, Sendable {
    private let accessGroup: String?

    public init(accessGroup: String? = nil) {
        self.accessGroup = accessGroup
    }

    public func read(service: String, account: String) throws -> Data? {
        var query = baseQuery(service: service, account: account)
        query[kSecReturnData as String] = kCFBooleanTrue
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainError.osStatus(status)
        }
        guard let data = result as? Data else {
            throw KeychainError.unexpectedPayloadType
        }
        return data
    }

    public func write(_ data: Data, service: String, account: String) throws {
        var addQuery = baseQuery(service: service, account: account)
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess {
            return
        }
        if addStatus == errSecDuplicateItem {
            let matchQuery = baseQuery(service: service, account: account)
            let attributesToUpdate: [String: Any] = [
                kSecValueData as String: data,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            let updateStatus = SecItemUpdate(
                matchQuery as CFDictionary,
                attributesToUpdate as CFDictionary
            )
            if updateStatus == errSecSuccess {
                return
            }
            // Fallback delete + re-add if accessibility attribute transition rejected SecItemUpdate
            _ = SecItemDelete(matchQuery as CFDictionary)
            let retryStatus = SecItemAdd(addQuery as CFDictionary, nil)
            guard retryStatus == errSecSuccess else {
                throw KeychainError.osStatus(retryStatus)
            }
            return
        }
        throw KeychainError.osStatus(addStatus)
    }

    public func delete(service: String, account: String) throws {
        let query = baseQuery(service: service, account: account)
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError.osStatus(status)
        }
    }

    private func baseQuery(service: String, account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
        ]
        if let accessGroup, !accessGroup.isEmpty {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }
}

/// Deterministic, thread-safe in-memory backend for unit and CI Swift Testing.
public final class InMemoryKeychainBackend: KeychainBackendProtocol, Sendable {
    private let storage = OSAllocatedUnfairLock<[String: Data]>(initialState: [:])

    public init() {}

    public func read(service: String, account: String) throws -> Data? {
        storage.withLock { $0[Self.compositeKey(service: service, account: account)] }
    }

    public func write(_ data: Data, service: String, account: String) throws {
        storage.withLock { $0[Self.compositeKey(service: service, account: account)] = data }
    }

    public func delete(service: String, account: String) throws {
        _ = storage.withLock { $0.removeValue(forKey: Self.compositeKey(service: service, account: account)) }
    }

    public func rawCount() -> Int {
        storage.withLock { $0.count }
    }

    public func hasAccount(service: String = KeychainStore.defaultService, account: String) -> Bool {
        storage.withLock { $0[Self.compositeKey(service: service, account: account)] != nil }
    }

    private static func compositeKey(service: String, account: String) -> String {
        "\(service)::\(account)"
    }
}

/// Hardware-backed per-server credential vault physically splitting:
/// - `fdbase.session.<serverID>`: short-lived auth secrets (`bearerToken`, `sessionCookie`, `refreshHint`, `sessionID`, `tokenExpiresAt`)
/// - `fdbase.trust.<serverID>`: long-lived server SPKI TLS trust pins (`spkiPins`), preserved across
///   session logout (`clearServer`) so logging out never downgrades a pinned server back to TOFU.
///
/// Features a dedicated serial `DispatchSerialQueue` executor (never blocking Swift's cooperative pool
/// on `securityd` IPC) and an actor-isolated per-`serverID` read-through cache invalidated atomically
/// on every mutation, cutting per-request auth reads from 3× `securityd` IPC calls to `<1µs`.
public actor KeychainStore: CredentialVaultProtocol {
    public static let defaultService = "com.fdbase.mobile.credentials"

    private struct StoredSessionPayload: Codable, Sendable, Equatable {
        let bearerToken: String?
        let sessionCookie: String?
        let refreshHint: String?
        let sessionID: String?
        let tokenExpiresAt: String?

        var isEmpty: Bool {
            Self.isBlank(bearerToken)
                && Self.isBlank(sessionCookie)
                && Self.isBlank(refreshHint)
                && Self.isBlank(sessionID)
                && Self.isBlank(tokenExpiresAt)
        }

        private static func isBlank(_ value: String?) -> Bool {
            guard let value else { return true }
            return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    private struct StoredTrustPayload: Codable, Sendable, Equatable {
        let spkiPins: Set<String>
    }

    nonisolated let backend: any KeychainBackendProtocol
    nonisolated let service: String
    private let executorQueue: DispatchSerialQueue
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    /// Per-server read-through caches guarded strictly by actor isolation.
    /// `sessionCache` and `trustCache` are tracked independently so partial writes (e.g. `saveSPKIPins`)
    /// never fabricate a stale negative cache entry for the orthogonal slot.
    private var legacyCheckedServers: Set<String> = []
    private var sessionCache: [String: StoredSessionPayload?] = [:]
    private var trustCache: [String: Set<String>] = [:]

    public nonisolated var unownedExecutor: UnownedSerialExecutor {
        executorQueue.asUnownedSerialExecutor()
    }

    public init(
        backend: any KeychainBackendProtocol = SystemKeychainBackend(),
        service: String = KeychainStore.defaultService
    ) {
        self.backend = backend
        self.service = service
        self.executorQueue = DispatchSerialQueue(
            label: "com.fdbase.security.keychain",
            qos: .userInitiated
        )
        let jsonEncoder = JSONEncoder()
        jsonEncoder.outputFormatting = [.sortedKeys]
        self.encoder = jsonEncoder
        self.decoder = JSONDecoder()
    }

    /// Legacy v0 combined Keychain account identifier (kept for migration and diagnostics).
    public static func accountName(for serverID: String) throws -> String {
        let trimmed = try cleanServerID(serverID)
        return "fdbase.server.\(trimmed)"
    }

    /// Short-lived session token/cookie Keychain account identifier.
    public static func sessionAccountName(for serverID: String) throws -> String {
        let trimmed = try cleanServerID(serverID)
        return "fdbase.session.\(trimmed)"
    }

    /// Long-lived TLS SPKI trust anchor Keychain account identifier (preserved across logout).
    public static func trustAccountName(for serverID: String) throws -> String {
        let trimmed = try cleanServerID(serverID)
        return "fdbase.trust.\(trimmed)"
    }

    /// Hardware/Keychain-backed P-256 approval attestation signing key account identifier.
    public static func attestationAccountName(for serverID: String) throws -> String {
        let trimmed = try cleanServerID(serverID)
        return "fdbase.attestation.\(trimmed)"
    }

    /// Explicitly drops cached in-memory entries for `serverID` (or all servers when `nil`).
    public func invalidateCache(for serverID: String? = nil) {
        if let serverID, let cleanID = try? Self.cleanServerID(serverID) {
            legacyCheckedServers.remove(cleanID)
            sessionCache.removeValue(forKey: cleanID)
            trustCache.removeValue(forKey: cleanID)
        } else {
            legacyCheckedServers.removeAll()
            sessionCache.removeAll()
            trustCache.removeAll()
        }
    }

    public func saveCredentials(_ credentials: ServerCredentials, for serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)

        let sessionPayload = StoredSessionPayload(
            bearerToken: Self.nonBlank(credentials.bearerToken),
            sessionCookie: Self.nonBlank(credentials.sessionCookie),
            refreshHint: Self.nonBlank(credentials.refreshHint),
            sessionID: Self.nonBlank(credentials.sessionID),
            tokenExpiresAt: Self.nonBlank(credentials.tokenExpiresAt)
        )
        try writeSessionPayload(sessionPayload, for: cleanID)

        let normalizedPins = Self.normalizePins(credentials.spkiPins)
        if !normalizedPins.isEmpty {
            try writeTrustPins(normalizedPins, for: cleanID)
        }
    }

    public func readCredentials(for serverID: String) async throws -> ServerCredentials? {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)

        let sessionPayload = try readSessionPayload(for: cleanID)
        let trustPins = try readTrustPinsInternal(for: cleanID)

        if sessionPayload == nil && trustPins.isEmpty {
            return nil
        }

        return ServerCredentials(
            bearerToken: sessionPayload?.bearerToken,
            sessionCookie: sessionPayload?.sessionCookie,
            refreshHint: sessionPayload?.refreshHint,
            sessionID: sessionPayload?.sessionID,
            tokenExpiresAt: sessionPayload?.tokenExpiresAt,
            spkiPins: trustPins
        )
    }

    public func saveBearerToken(_ token: String, for serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        let existing = try readSessionPayload(for: cleanID)
        let updated = StoredSessionPayload(
            bearerToken: Self.nonBlank(token),
            sessionCookie: existing?.sessionCookie,
            refreshHint: existing?.refreshHint,
            sessionID: existing?.sessionID,
            tokenExpiresAt: existing?.tokenExpiresAt
        )
        try writeSessionPayload(updated, for: cleanID)
    }

    public func readBearerToken(for serverID: String) async throws -> String? {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        return try readSessionPayload(for: cleanID)?.bearerToken
    }

    public func saveSessionCookie(_ cookie: String, for serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        let existing = try readSessionPayload(for: cleanID)
        let updated = StoredSessionPayload(
            bearerToken: existing?.bearerToken,
            sessionCookie: Self.nonBlank(cookie),
            refreshHint: existing?.refreshHint,
            sessionID: existing?.sessionID,
            tokenExpiresAt: existing?.tokenExpiresAt
        )
        try writeSessionPayload(updated, for: cleanID)
    }

    public func readSessionCookie(for serverID: String) async throws -> String? {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        return try readSessionPayload(for: cleanID)?.sessionCookie
    }

    public func saveSPKIPins(_ pins: Set<String>, for serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        try writeTrustPins(Self.normalizePins(pins), for: cleanID)
    }

    public func readSPKIPins(for serverID: String) async throws -> Set<String> {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        return try readTrustPinsInternal(for: cleanID)
    }

    /// Clears short-lived session secrets (`fdbase.session.<serverID>`) while preserving
    /// long-lived SPKI TLS pins (`fdbase.trust.<serverID>`) so logout never downgrades TOFU protection.
    public func clearServer(_ serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        let sessionAccount = try Self.sessionAccountName(for: cleanID)
        sessionCache.removeValue(forKey: cleanID)
        try backend.delete(service: service, account: sessionAccount)
        sessionCache[cleanID] = nil
    }

    /// Explicitly deletes pinned SPKI TLS trust anchors (`fdbase.trust.<serverID>`).
    public func clearTrustPins(for serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try migrateLegacyRecordIfNeeded(for: cleanID)
        let trustAccount = try Self.trustAccountName(for: cleanID)
        trustCache.removeValue(forKey: cleanID)
        try backend.delete(service: service, account: trustAccount)
        trustCache[cleanID] = []
    }

    /// Permanently removes session credentials, TLS trust anchors, and approval attestation keys
    /// when a server workspace profile is completely deleted from the device.
    public func deleteServerCompletely(_ serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        legacyCheckedServers.remove(cleanID)
        sessionCache.removeValue(forKey: cleanID)
        trustCache.removeValue(forKey: cleanID)

        let legacyAccount = try Self.accountName(for: cleanID)
        let sessionAccount = try Self.sessionAccountName(for: cleanID)
        let trustAccount = try Self.trustAccountName(for: cleanID)
        let attestationAccount = try Self.attestationAccountName(for: cleanID)
        try backend.delete(service: service, account: legacyAccount)
        try backend.delete(service: service, account: sessionAccount)
        try backend.delete(service: service, account: trustAccount)
        try backend.delete(service: service, account: attestationAccount)
    }

    // MARK: - Private Split Storage & Legacy Migration

    private func migrateLegacyRecordIfNeeded(for cleanServerID: String) throws {
        if legacyCheckedServers.contains(cleanServerID) {
            return
        }
        let legacyAccount = try Self.accountName(for: cleanServerID)
        guard let legacyData = try backend.read(service: service, account: legacyAccount) else {
            legacyCheckedServers.insert(cleanServerID)
            return
        }
        defer {
            try? backend.delete(service: service, account: legacyAccount)
            legacyCheckedServers.insert(cleanServerID)
        }

        guard let legacy = try? decoder.decode(ServerCredentials.self, from: legacyData) else {
            // Corrupted legacy payload: defer block deletes it safely.
            return
        }

        let sessionAccount = try Self.sessionAccountName(for: cleanServerID)
        if try backend.read(service: service, account: sessionAccount) == nil {
            let migratedSession = StoredSessionPayload(
                bearerToken: Self.nonBlank(legacy.bearerToken),
                sessionCookie: Self.nonBlank(legacy.sessionCookie),
                refreshHint: Self.nonBlank(legacy.refreshHint),
                sessionID: Self.nonBlank(legacy.sessionID),
                tokenExpiresAt: Self.nonBlank(legacy.tokenExpiresAt)
            )
            if !migratedSession.isEmpty {
                let encoded = try encoder.encode(migratedSession)
                try backend.write(encoded, service: service, account: sessionAccount)
                sessionCache[cleanServerID] = migratedSession
            }
        } else {
            sessionCache.removeValue(forKey: cleanServerID)
        }

        let normalizedPins = Self.normalizePins(legacy.spkiPins)
        let trustAccount = try Self.trustAccountName(for: cleanServerID)
        if !normalizedPins.isEmpty, try backend.read(service: service, account: trustAccount) == nil {
            let encoded = try encoder.encode(StoredTrustPayload(spkiPins: normalizedPins))
            try backend.write(encoded, service: service, account: trustAccount)
            trustCache[cleanServerID] = normalizedPins
        } else {
            trustCache.removeValue(forKey: cleanServerID)
        }
    }

    private func readSessionPayload(for cleanServerID: String) throws -> StoredSessionPayload? {
        if let cachedEntry = sessionCache[cleanServerID] {
            return cachedEntry
        }
        let account = try Self.sessionAccountName(for: cleanServerID)
        guard let data = try backend.read(service: service, account: account) else {
            sessionCache[cleanServerID] = nil
            return nil
        }
        do {
            let decoded = try decoder.decode(StoredSessionPayload.self, from: data)
            let resolved = decoded.isEmpty ? nil : decoded
            sessionCache[cleanServerID] = resolved
            return resolved
        } catch {
            // Wipe only the corrupted session record; trust pins in fdbase.trust.<id> stay intact!
            try? backend.delete(service: service, account: account)
            sessionCache[cleanServerID] = nil
            return nil
        }
    }

    private func writeSessionPayload(_ payload: StoredSessionPayload, for cleanServerID: String) throws {
        let account = try Self.sessionAccountName(for: cleanServerID)
        sessionCache.removeValue(forKey: cleanServerID)
        if payload.isEmpty {
            try backend.delete(service: service, account: account)
            sessionCache[cleanServerID] = nil
            return
        }
        let data = try encoder.encode(payload)
        try backend.write(data, service: service, account: account)
        sessionCache[cleanServerID] = payload
    }

    private func readTrustPinsInternal(for cleanServerID: String) throws -> Set<String> {
        if let cached = trustCache[cleanServerID] {
            return cached
        }
        let account = try Self.trustAccountName(for: cleanServerID)
        guard let data = try backend.read(service: service, account: account) else {
            trustCache[cleanServerID] = []
            return []
        }
        do {
            let decoded = try decoder.decode(StoredTrustPayload.self, from: data)
            let normalized = Self.normalizePins(decoded.spkiPins)
            trustCache[cleanServerID] = normalized
            return normalized
        } catch {
            try? backend.delete(service: service, account: account)
            trustCache[cleanServerID] = []
            return []
        }
    }

    private func writeTrustPins(_ pins: Set<String>, for cleanServerID: String) throws {
        let account = try Self.trustAccountName(for: cleanServerID)
        trustCache.removeValue(forKey: cleanServerID)
        if pins.isEmpty {
            try backend.delete(service: service, account: account)
            trustCache[cleanServerID] = []
            return
        }
        let data = try encoder.encode(StoredTrustPayload(spkiPins: pins))
        try backend.write(data, service: service, account: account)
        trustCache[cleanServerID] = pins
    }

    private static func cleanServerID(_ serverID: String) throws -> String {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw KeychainError.invalidServerID
        }
        return trimmed
    }

    private static func nonBlank(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func normalizePins(_ pins: Set<String>) -> Set<String> {
        Set(
            pins.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
    }
}

/// Shared App Group Keychain bridge used by the main FDBase app to publish and revoke
/// active session credentials (plus SPKI pins) for `FDBaseShare` and offline AES-256-GCM
/// decryption keys for `FDBaseNotificationService`.
/// Strictly writes with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and `kSecAttrSynchronizable = false`.
public struct SharedExtensionKeychainStore: Sendable {
    private let backend: any KeychainBackendProtocol
    private let shareService: String
    private let shareAccount: String
    private let apnsService: String

    public init(
        backend: any KeychainBackendProtocol = SystemKeychainBackend(
            accessGroup: ShareExtensionSession.appGroupIdentifier
        ),
        shareService: String = ShareExtensionSession.keychainService,
        shareAccount: String = ShareExtensionSession.keychainAccount,
        apnsService: String = ShareExtensionSession.apnsKeyService
    ) {
        self.backend = backend
        self.shareService = shareService
        self.shareAccount = shareAccount
        self.apnsService = apnsService
    }

    public static func apnsKeyAccount(for serverID: String) -> String {
        "apns-key:\(serverID.trimmingCharacters(in: .whitespacesAndNewlines))"
    }

    public func saveShareSession(_ session: ShareExtensionSession) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(session)
        try backend.write(data, service: shareService, account: shareAccount)
    }

    public func loadShareSession() throws -> ShareExtensionSession? {
        guard let data = try backend.read(service: shareService, account: shareAccount) else {
            return nil
        }
        return try JSONDecoder().decode(ShareExtensionSession.self, from: data)
    }

    public func clearShareSession() throws {
        try backend.delete(service: shareService, account: shareAccount)
    }

    public func saveAPNsSealedKey(_ keyData: Data, for serverID: String) throws {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, keyData.count == 32 else {
            throw KeychainError.invalidServerID
        }
        try backend.write(keyData, service: apnsService, account: Self.apnsKeyAccount(for: trimmed))
    }

    public func loadAPNsSealedKey(for serverID: String) throws -> Data? {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw KeychainError.invalidServerID
        }
        return try backend.read(service: apnsService, account: Self.apnsKeyAccount(for: trimmed))
    }

    public func deleteAPNsSealedKey(for serverID: String) throws {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw KeychainError.invalidServerID
        }
        try backend.delete(service: apnsService, account: Self.apnsKeyAccount(for: trimmed))
    }

    /// Generates and persists a 256-bit random key if one is not yet provisioned for `serverID`.
    @discardableResult
    public func ensureAPNsSealedKey(for serverID: String) throws -> Data {
        if let existing = try loadAPNsSealedKey(for: serverID), existing.count == 32 {
            return existing
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else {
            throw KeychainError.osStatus(status)
        }
        let data = Data(bytes)
        try saveAPNsSealedKey(data, for: serverID)
        return data
    }
}

/// `APNsSealedKeyProvider` adapter backed by ``SharedExtensionKeychainStore``.
public struct SharedExtensionAPNsKeyProvider: APNsSealedKeyProvider, Sendable {
    private let store: SharedExtensionKeychainStore

    public init(store: SharedExtensionKeychainStore = SharedExtensionKeychainStore()) {
        self.store = store
    }

    public func notificationKeyData(for serverID: String) throws -> Data? {
        do {
            return try store.loadAPNsSealedKey(for: serverID)
        } catch {
            throw APNsSealedDecryptError.missingDecryptionKey
        }
    }
}
