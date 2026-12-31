import CryptoKit
import FDBCore
import Foundation
#if canImport(LocalAuthentication)
import LocalAuthentication
#endif
import os
import Security

/// Origin of the P-256 signing key backing an ``ApprovalAttestationProof``.
public enum ApprovalAttestationKeyOrigin: String, Sendable, Codable, Equatable, Hashable {
    case secureEnclave = "secure_enclave"
    case softwareFallback = "software_fallback"
}

/// Policy controlling Secure Enclave key provisioning vs software P-256 fallback on Simulator/macOS CI.
public enum SecureEnclaveKeyPolicy: Sendable, Equatable, Hashable {
    /// Uses `SecureEnclave.P256.Signing.PrivateKey` with `.biometryCurrentSet` when hardware & code-signing
    /// entitlements are available, falling back explicitly to `.softwareFallback` on Simulator/unsigned CI.
    case hardwarePreferredWithSoftwareFallback
    /// Fails closed with ``ApprovalAttestationError/secureEnclaveUnavailable`` when hardware Secure Enclave cannot be provisioned.
    case hardwareRequired
    /// Explicitly provisions software P-256 keys (`.softwareFallback`) for deterministic unit test harnesses.
    case softwareOnly
}

public enum ApprovalAttestationError: Error, Sendable, Equatable, Hashable {
    case invalidServerID
    case invalidPayloadField(String)
    case secureEnclaveUnavailable(String)
    case corruptedKeyEnvelope
    case signingFailed(String)
}

/// Canonical HITL approval decision parameters bound into a cryptographic attestation signature.
public struct ApprovalAttestationInput: Sendable, Codable, Equatable, Hashable {
    public static let canonicalDelimiter: Character = "|"

    public let serverID: String
    public let approvalID: String
    public let decision: String
    public let idempotencyKey: String

    public init(
        serverID: String,
        approvalID: String,
        decision: ApprovalDecisionAction,
        idempotencyKey: String
    ) {
        self.serverID = serverID
        self.approvalID = approvalID
        self.decision = decision.rawValue
        self.idempotencyKey = idempotencyKey
    }

    public init(
        serverID: String,
        approvalID: String,
        decision: String,
        idempotencyKey: String
    ) {
        self.serverID = serverID
        self.approvalID = approvalID
        self.decision = decision
        self.idempotencyKey = idempotencyKey
    }

    /// Produces the deterministic, delimiter-injection-proof UTF-8 signing string:
    /// `serverID | approvalID | decision | idempotencyKey | timestampISO8601 | nonce`
    public func canonicalSigningString(signedAtISO8601: String, nonce: String) throws -> String {
        let cleanServer = try Self.validateSegment(serverID, field: "server_id")
        let cleanApproval = try Self.validateSegment(approvalID, field: "approval_id")
        let cleanDecision = try Self.validateSegment(decision, field: "decision")
        let cleanIdempotency = try Self.validateSegment(idempotencyKey, field: "idempotency_key")
        let cleanTimestamp = try Self.validateSegment(signedAtISO8601, field: "timestamp_iso8601")
        let cleanNonce = try Self.validateSegment(nonce, field: "nonce")
        return "\(cleanServer)|\(cleanApproval)|\(cleanDecision)|\(cleanIdempotency)|\(cleanTimestamp)|\(cleanNonce)"
    }

    fileprivate static func validateSegment(_ raw: String, field: String) throws -> String {
        for scalar in raw.unicodeScalars {
            if scalar == "|" || scalar.value < 0x20 || scalar.value == 0x7F {
                throw ApprovalAttestationError.invalidPayloadField(field)
            }
        }
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else {
            if field == "server_id" {
                throw ApprovalAttestationError.invalidServerID
            }
            throw ApprovalAttestationError.invalidPayloadField(field)
        }
        return trimmed
    }
}

/// Cryptographic proof binding a high-risk HITL approval decision to a per-server P-256 keypair.
public struct ApprovalAttestationProof: Sendable, Codable, Equatable, Hashable {
    public static let algorithmES256 = "ES256"

    public let algorithm: String
    public let keyOrigin: ApprovalAttestationKeyOrigin
    public let publicKeySPKIBase64: String
    public let signatureBase64: String
    public let nonce: String
    public let signedAtISO8601: String

    public init(
        algorithm: String = ApprovalAttestationProof.algorithmES256,
        keyOrigin: ApprovalAttestationKeyOrigin,
        publicKeySPKIBase64: String,
        signatureBase64: String,
        nonce: String,
        signedAtISO8601: String
    ) {
        self.algorithm = algorithm
        self.keyOrigin = keyOrigin
        self.publicKeySPKIBase64 = publicKeySPKIBase64
        self.signatureBase64 = signatureBase64
        self.nonce = nonce
        self.signedAtISO8601 = signedAtISO8601
    }
}

/// Contract for signing, verifying, rotating, and revoking per-server approval attestation keys.
public protocol ApprovalAttestationSigning: Sendable {
    func sign(_ input: ApprovalAttestationInput) async throws -> ApprovalAttestationProof
    func verify(_ proof: ApprovalAttestationProof, for input: ApprovalAttestationInput) async throws -> Bool
    @discardableResult
    func rotateKey(for serverID: String) async throws -> String
    func publicKeySPKIBase64(for serverID: String) async throws -> String?
    func deleteKey(for serverID: String) async throws
}

public extension ApprovalAttestationSigning {
    func sign(
        serverID: String,
        approvalID: String,
        decision: ApprovalDecisionAction,
        idempotencyKey: String
    ) async throws -> ApprovalAttestationProof {
        try await sign(
            ApprovalAttestationInput(
                serverID: serverID,
                approvalID: approvalID,
                decision: decision,
                idempotencyKey: idempotencyKey
            )
        )
    }
}

/// Hardware-backed P-256 approval decision attestation signer storing per-server key representations
/// in `fdbase.attestation.<serverID>` (automatically purged by ``KeychainStore/deleteServerCompletely(_:)``).
///
/// On physical iOS devices with Secure Enclave entitlements, keys are generated inside the Apple Secure Enclave
/// with `SecAccessControlCreateWithFlags(..., kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], ...)`.
/// On Simulator or unsigned macOS CI where `SecureEnclave.isAvailable == false` (or Secure Enclave entitlements
/// are absent under `.hardwarePreferredWithSoftwareFallback`), keys explicitly record `.softwareFallback`.
public actor SecureEnclaveApprovalSigner: ApprovalAttestationSigning {
    // safety-audit: ISO8601DateFormatter is exclusively mutated/read under isoLock.
    private struct LockedISOFormatter: @unchecked Sendable {
        let formatter: ISO8601DateFormatter
    }

    private struct StoredKeyEnvelope: Codable, Sendable {
        let keyOrigin: ApprovalAttestationKeyOrigin
        let keyRepresentation: Data
        let publicKeySPKIDER: Data
        let createdAtISO8601: String
    }

    private static let isoFormatter = OSAllocatedUnfairLock<LockedISOFormatter>(
        initialState: {
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime]
            f.timeZone = TimeZone(secondsFromGMT: 0)
            return LockedISOFormatter(formatter: f)
        }()
    )

    private let backend: any KeychainBackendProtocol
    private let service: String
    private let keyPolicy: SecureEnclaveKeyPolicy
    private let clockDate: @Sendable () -> Date
    private let nonceGenerator: @Sendable () -> String
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(
        backend: any KeychainBackendProtocol = SystemKeychainBackend(),
        service: String = KeychainStore.defaultService,
        keyPolicy: SecureEnclaveKeyPolicy = .hardwarePreferredWithSoftwareFallback,
        clockDate: @escaping @Sendable () -> Date = { Date() },
        nonceGenerator: @escaping @Sendable () -> String = { SecureEnclaveApprovalSigner.generateCSPRNGNonce() }
    ) {
        self.backend = backend
        self.service = service
        self.keyPolicy = keyPolicy
        self.clockDate = clockDate
        self.nonceGenerator = nonceGenerator
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        self.encoder = enc
        self.decoder = JSONDecoder()
    }

    /// Convenience initializer sharing the exact underlying Keychain backend & service with ``KeychainStore``
    /// so ``KeychainStore/deleteServerCompletely(_:)`` atomically wipes `fdbase.attestation.<serverID>`.
    public init(
        keychainStore: KeychainStore,
        keyPolicy: SecureEnclaveKeyPolicy = .hardwarePreferredWithSoftwareFallback,
        clockDate: @escaping @Sendable () -> Date = { Date() },
        nonceGenerator: @escaping @Sendable () -> String = { SecureEnclaveApprovalSigner.generateCSPRNGNonce() }
    ) {
        self.init(
            backend: keychainStore.backend,
            service: keychainStore.service,
            keyPolicy: keyPolicy,
            clockDate: clockDate,
            nonceGenerator: nonceGenerator
        )
    }

    public func sign(_ input: ApprovalAttestationInput) async throws -> ApprovalAttestationProof {
        let cleanServer = try ApprovalAttestationInput.validateSegment(input.serverID, field: "server_id")
        let signedAt = Self.formatISO8601(clockDate())
        let nonce = try ApprovalAttestationInput.validateSegment(nonceGenerator(), field: "nonce")
        let canonical = try input.canonicalSigningString(signedAtISO8601: signedAt, nonce: nonce)
        let messageData = Data(canonical.utf8)

        let envelope = try loadOrProvisionKeyEnvelope(for: cleanServer)
        let signatureDER = try signMessage(messageData, using: envelope, cleanServerID: cleanServer)

        return ApprovalAttestationProof(
            algorithm: ApprovalAttestationProof.algorithmES256,
            keyOrigin: envelope.keyOrigin,
            publicKeySPKIBase64: envelope.publicKeySPKIDER.base64EncodedString(),
            signatureBase64: signatureDER.base64EncodedString(),
            nonce: nonce,
            signedAtISO8601: signedAt
        )
    }

    /// Verifies both the ECDSA-P256-SHA256 cryptographic signature over the canonical payload AND
    /// that `proof.publicKeySPKIBase64` matches the currently active key stored in `fdbase.attestation.<serverID>`.
    public func verify(
        _ proof: ApprovalAttestationProof,
        for input: ApprovalAttestationInput
    ) async throws -> Bool {
        let cleanServer = try ApprovalAttestationInput.validateSegment(input.serverID, field: "server_id")
        guard Self.verifyCryptographicSignature(proof, for: input) else {
            return false
        }
        guard let installed = try readStoredEnvelope(for: cleanServer) else {
            return false
        }
        return installed.keyOrigin == proof.keyOrigin
            && installed.publicKeySPKIDER.base64EncodedString() == proof.publicKeySPKIBase64
    }

    /// Pure cryptographic signature verification helper usable without Keychain access (e.g. audit replay).
    public static func verifyCryptographicSignature(
        _ proof: ApprovalAttestationProof,
        for input: ApprovalAttestationInput
    ) -> Bool {
        guard proof.algorithm == ApprovalAttestationProof.algorithmES256 else {
            return false
        }
        guard let canonical = try? input.canonicalSigningString(
            signedAtISO8601: proof.signedAtISO8601,
            nonce: proof.nonce
        ) else {
            return false
        }
        guard let spkiDER = Data(base64Encoded: proof.publicKeySPKIBase64),
              let sigDER = Data(base64Encoded: proof.signatureBase64),
              let publicKey = try? P256.Signing.PublicKey(derRepresentation: spkiDER),
              let signature = try? P256.Signing.ECDSASignature(derRepresentation: sigDER) else {
            return false
        }
        return publicKey.isValidSignature(signature, for: Data(canonical.utf8))
    }

    @discardableResult
    public func rotateKey(for serverID: String) async throws -> String {
        let cleanServer = try ApprovalAttestationInput.validateSegment(serverID, field: "server_id")
        let account = try KeychainStore.attestationAccountName(for: cleanServer)
        try backend.delete(service: service, account: account)
        let fresh = try provisionNewKeyEnvelope(for: cleanServer)
        return fresh.publicKeySPKIDER.base64EncodedString()
    }

    public func publicKeySPKIBase64(for serverID: String) async throws -> String? {
        let cleanServer = try ApprovalAttestationInput.validateSegment(serverID, field: "server_id")
        return try readStoredEnvelope(for: cleanServer)?.publicKeySPKIDER.base64EncodedString()
    }

    public func deleteKey(for serverID: String) async throws {
        let cleanServer = try ApprovalAttestationInput.validateSegment(serverID, field: "server_id")
        let account = try KeychainStore.attestationAccountName(for: cleanServer)
        try backend.delete(service: service, account: account)
    }

    /// Creates the canonical hardware `SecAccessControl` binding Secure Enclave private key usage
    /// to current biometric enrollment (`[.privateKeyUsage, .biometryCurrentSet]`).
    public static func makeSecureEnclaveAccessControl() throws -> SecAccessControl {
        var cfError: Unmanaged<CFError>?
        guard let accessControl = SecAccessControlCreateWithFlags(
            nil,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            [.privateKeyUsage, .biometryCurrentSet],
            &cfError
        ) else {
            let detail = cfError?.takeRetainedValue().localizedDescription ?? "SecAccessControlCreateWithFlags failed"
            throw ApprovalAttestationError.secureEnclaveUnavailable(detail)
        }
        return accessControl
    }

    public static func generateCSPRNGNonce(byteCount: Int = 16) -> String {
        let clamped = max(16, min(byteCount, 64))
        var rng = SystemRandomNumberGenerator()
        var bytes = [UInt8](repeating: 0, count: clamped)
        for idx in 0..<clamped {
            bytes[idx] = UInt8.random(in: 0...255, using: &rng)
        }
        return Data(bytes)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    // MARK: - Private Keychain Provisioning & Signing

    private func readStoredEnvelope(for cleanServerID: String) throws -> StoredKeyEnvelope? {
        let account = try KeychainStore.attestationAccountName(for: cleanServerID)
        guard let raw = try backend.read(service: service, account: account) else {
            return nil
        }
        do {
            return try decoder.decode(StoredKeyEnvelope.self, from: raw)
        } catch {
            try? backend.delete(service: service, account: account)
            throw ApprovalAttestationError.corruptedKeyEnvelope
        }
    }

    private func loadOrProvisionKeyEnvelope(for cleanServerID: String) throws -> StoredKeyEnvelope {
        if let existing = try? readStoredEnvelope(for: cleanServerID) {
            return existing
        }
        return try provisionNewKeyEnvelope(for: cleanServerID)
    }

    private func provisionNewKeyEnvelope(for cleanServerID: String) throws -> StoredKeyEnvelope {
        let account = try KeychainStore.attestationAccountName(for: cleanServerID)
        let createdAt = Self.formatISO8601(clockDate())

        let envelope: StoredKeyEnvelope
        switch keyPolicy {
        case .softwareOnly:
            envelope = makeSoftwareKeyEnvelope(createdAtISO8601: createdAt)

        case .hardwareRequired:
            guard isHardwareEnclaveRuntimeEligible else {
                throw ApprovalAttestationError.secureEnclaveUnavailable("Hardware Secure Enclave unavailable in current runtime")
            }
            envelope = try makeHardwareKeyEnvelope(createdAtISO8601: createdAt)

        case .hardwarePreferredWithSoftwareFallback:
            if isHardwareEnclaveRuntimeEligible,
               let hwEnvelope = try? makeHardwareKeyEnvelope(createdAtISO8601: createdAt) {
                envelope = hwEnvelope
            } else {
                envelope = makeSoftwareKeyEnvelope(createdAtISO8601: createdAt)
            }
        }

        let encoded = try encoder.encode(envelope)
        try backend.write(encoded, service: service, account: account)
        return envelope
    }

    /// True ONLY on signed physical iOS hardware backed by real `SystemKeychainBackend` (never on
    /// iOS Simulator, headless macOS `swift test` CLI runners, or `InMemoryKeychainBackend`, where
    /// `.biometryCurrentSet` Secure Enclave signing would block headless CI on an interactive Touch ID modal).
    private var isHardwareEnclaveRuntimeEligible: Bool {
        guard SecureEnclave.isAvailable else { return false }
        if backend is InMemoryKeychainBackend {
            return false
        }
        #if os(iOS) && !targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    private func makeHardwareKeyEnvelope(createdAtISO8601: String) throws -> StoredKeyEnvelope {
        let accessControl = try Self.makeSecureEnclaveAccessControl()
        do {
            let seKey = try SecureEnclave.P256.Signing.PrivateKey(accessControl: accessControl)
            return StoredKeyEnvelope(
                keyOrigin: .secureEnclave,
                keyRepresentation: seKey.dataRepresentation,
                publicKeySPKIDER: seKey.publicKey.derRepresentation,
                createdAtISO8601: createdAtISO8601
            )
        } catch {
            throw ApprovalAttestationError.secureEnclaveUnavailable("SecureEnclave key generation failed")
        }
    }

    private func makeSoftwareKeyEnvelope(createdAtISO8601: String) -> StoredKeyEnvelope {
        let swKey = P256.Signing.PrivateKey()
        return StoredKeyEnvelope(
            keyOrigin: .softwareFallback,
            keyRepresentation: swKey.rawRepresentation,
            publicKeySPKIDER: swKey.publicKey.derRepresentation,
            createdAtISO8601: createdAtISO8601
        )
    }

    private func signMessage(
        _ messageData: Data,
        using envelope: StoredKeyEnvelope,
        cleanServerID: String
    ) throws -> Data {
        switch envelope.keyOrigin {
        case .secureEnclave:
            do {
                let seKey = try SecureEnclave.P256.Signing.PrivateKey(
                    dataRepresentation: envelope.keyRepresentation
                )
                let signature = try seKey.signature(for: messageData)
                return signature.derRepresentation
            } catch {
                // If biometric enrollment changed (.biometryCurrentSet invalidated the SE token), fail explicitly
                throw ApprovalAttestationError.signingFailed("secure_enclave_signature_failed server=\(cleanServerID)")
            }

        case .softwareFallback:
            do {
                let swKey = try P256.Signing.PrivateKey(rawRepresentation: envelope.keyRepresentation)
                let signature = try swKey.signature(for: messageData)
                return signature.derRepresentation
            } catch {
                throw ApprovalAttestationError.corruptedKeyEnvelope
            }
        }
    }

    private static func formatISO8601(_ date: Date) -> String {
        isoFormatter.withLock { $0.formatter.string(from: date) }
    }
}
