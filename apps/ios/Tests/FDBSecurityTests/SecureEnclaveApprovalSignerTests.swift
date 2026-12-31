import CryptoKit
import FDBCore
import FDBSecurity
import Foundation
import Testing

@Suite("SecureEnclaveApprovalSigner & Hardware-Backed Approval Attestation")
struct SecureEnclaveApprovalSignerTests {
    @Test("Signs deterministic canonical payload, verifies ECDSA-P256-SHA256 SPKI proof, and rejects any field tampering")
    func signsVerifiesAndRejectsTampering() async throws {
        let backend = InMemoryKeychainBackend()
        let fixedDate = ISO8601DateFormatter().date(from: "2026-12-26T12:00:00Z") ?? Date(timeIntervalSince1970: 1_798_286_400)
        let signer = SecureEnclaveApprovalSigner(
            backend: backend,
            keyPolicy: .softwareOnly,
            clockDate: { fixedDate }
        )

        let idemKey = UUID().uuidString.lowercased()
        let input = ApprovalAttestationInput(
            serverID: "prod-srv",
            approvalID: "apr_9001",
            decision: .approve,
            idempotencyKey: idemKey
        )

        let proof = try await signer.sign(input)
        #expect(proof.algorithm == "ES256")
        #expect(proof.keyOrigin == .softwareFallback)
        #expect(proof.signedAtISO8601 == "2026-12-26T12:00:00Z")
        #expect(!proof.nonce.isEmpty)
        #expect(!proof.publicKeySPKIBase64.isEmpty)
        #expect(!proof.signatureBase64.isEmpty)

        // Both stateful Keychain-bound verify and pure static cryptographic verify succeed
        #expect(try await signer.verify(proof, for: input) == true)
        #expect(SecureEnclaveApprovalSigner.verifyCryptographicSignature(proof, for: input) == true)

        // Verify persisted Keychain account slot is strictly `fdbase.attestation.prod-srv`
        #expect(backend.hasAccount(account: "fdbase.attestation.prod-srv") == true)

        // Tampering with ANY canonical payload component MUST fail verification
        let wrongServer = ApprovalAttestationInput(
            serverID: "other-srv",
            approvalID: "apr_9001",
            decision: .approve,
            idempotencyKey: idemKey
        )
        let wrongApproval = ApprovalAttestationInput(
            serverID: "prod-srv",
            approvalID: "apr_9002",
            decision: .approve,
            idempotencyKey: idemKey
        )
        let wrongDecision = ApprovalAttestationInput(
            serverID: "prod-srv",
            approvalID: "apr_9001",
            decision: .reject,
            idempotencyKey: idemKey
        )
        let wrongIdem = ApprovalAttestationInput(
            serverID: "prod-srv",
            approvalID: "apr_9001",
            decision: .approve,
            idempotencyKey: UUID().uuidString.lowercased()
        )
        #expect(SecureEnclaveApprovalSigner.verifyCryptographicSignature(proof, for: wrongServer) == false)
        #expect(SecureEnclaveApprovalSigner.verifyCryptographicSignature(proof, for: wrongApproval) == false)
        #expect(SecureEnclaveApprovalSigner.verifyCryptographicSignature(proof, for: wrongDecision) == false)
        #expect(SecureEnclaveApprovalSigner.verifyCryptographicSignature(proof, for: wrongIdem) == false)

        // Tampering with nonce, timestamp, algorithm, or signature MUST fail verification
        let tamperedNonceProof = ApprovalAttestationProof(
            algorithm: proof.algorithm,
            keyOrigin: proof.keyOrigin,
            publicKeySPKIBase64: proof.publicKeySPKIBase64,
            signatureBase64: proof.signatureBase64,
            nonce: proof.nonce + "x",
            signedAtISO8601: proof.signedAtISO8601
        )
        let tamperedTimeProof = ApprovalAttestationProof(
            algorithm: proof.algorithm,
            keyOrigin: proof.keyOrigin,
            publicKeySPKIBase64: proof.publicKeySPKIBase64,
            signatureBase64: proof.signatureBase64,
            nonce: proof.nonce,
            signedAtISO8601: "2026-12-26T12:00:01Z"
        )
        let tamperedAlgProof = ApprovalAttestationProof(
            algorithm: "none",
            keyOrigin: proof.keyOrigin,
            publicKeySPKIBase64: proof.publicKeySPKIBase64,
            signatureBase64: proof.signatureBase64,
            nonce: proof.nonce,
            signedAtISO8601: proof.signedAtISO8601
        )
        #expect(try await signer.verify(tamperedNonceProof, for: input) == false)
        #expect(try await signer.verify(tamperedTimeProof, for: input) == false)
        #expect(try await signer.verify(tamperedAlgProof, for: input) == false)
    }

    @Test("Rejects canonical delimiter '|' injection, control characters, and empty fields fail-closed")
    func rejectsDelimiterInjectionAndEmptyFields() async {
        let signer = SecureEnclaveApprovalSigner(
            backend: InMemoryKeychainBackend(),
            keyPolicy: .softwareOnly
        )

        let badInputs = [
            ApprovalAttestationInput(serverID: "", approvalID: "a1", decision: .approve, idempotencyKey: "k1"),
            ApprovalAttestationInput(serverID: "srv|injected", approvalID: "a1", decision: .approve, idempotencyKey: "k1"),
            ApprovalAttestationInput(serverID: "srv", approvalID: "a1|reject", decision: .approve, idempotencyKey: "k1"),
            ApprovalAttestationInput(serverID: "srv", approvalID: "a1", decision: "approve\n", idempotencyKey: "k1"),
            ApprovalAttestationInput(serverID: "srv", approvalID: "a1", decision: .approve, idempotencyKey: "k1|nonce"),
        ]

        for bad in badInputs {
            await #expect(throws: ApprovalAttestationError.self) {
                _ = try await signer.sign(bad)
            }
        }
    }

    @Test("CSPRNG nonces are unique across 128 consecutive signatures and hardware SecAccessControl builds cleanly")
    func nonceUniquenessAndAccessControlCreation() async throws {
        let accessControl = try SecureEnclaveApprovalSigner.makeSecureEnclaveAccessControl()
        _ = accessControl

        let signer = SecureEnclaveApprovalSigner(
            backend: InMemoryKeychainBackend(),
            keyPolicy: .hardwarePreferredWithSoftwareFallback
        )
        let input = ApprovalAttestationInput(
            serverID: "srv-nonce",
            approvalID: "apr_1",
            decision: .approve,
            idempotencyKey: UUID().uuidString.lowercased()
        )

        var seenNonces: Set<String> = []
        var seenSignatures: Set<String> = []
        for _ in 0..<128 {
            let proof = try await signer.sign(input)
            #expect(proof.keyOrigin == .softwareFallback)
            seenNonces.insert(proof.nonce)
            seenSignatures.insert(proof.signatureBase64)
        }
        #expect(seenNonces.count == 128)
        #expect(seenSignatures.count == 128)

        // Strict `.hardwareRequired` fails closed cleanly on Simulator / headless test backends
        let strictHardwareSigner = SecureEnclaveApprovalSigner(
            backend: InMemoryKeychainBackend(),
            keyPolicy: .hardwareRequired
        )
        await #expect(throws: ApprovalAttestationError.self) {
            _ = try await strictHardwareSigner.sign(input)
        }
    }

    @Test("Enforces per-server key isolation, key rotation, and atomic key wipe via KeychainStore.deleteServerCompletely")
    func perServerKeyIsolationRotationAndDeleteServerWipe() async throws {
        let backend = InMemoryKeychainBackend()
        let keychainStore = KeychainStore(backend: backend)
        let signer = SecureEnclaveApprovalSigner(
            keychainStore: keychainStore,
            keyPolicy: .softwareOnly
        )

        let inputA = ApprovalAttestationInput(
            serverID: "workspace-a",
            approvalID: "apr_1",
            decision: .approve,
            idempotencyKey: UUID().uuidString.lowercased()
        )
        let inputB = ApprovalAttestationInput(
            serverID: "workspace-b",
            approvalID: "apr_1",
            decision: .approve,
            idempotencyKey: UUID().uuidString.lowercased()
        )

        let proofA1 = try await signer.sign(inputA)
        let proofB1 = try await signer.sign(inputB)
        #expect(proofA1.publicKeySPKIBase64 != proofB1.publicKeySPKIBase64)

        // Session logout (clearServer) MUST preserve attestation key & SPKI trust pins
        try await keychainStore.saveCredentials(
            ServerCredentials(bearerToken: "fdb_tok_live_1", spkiPins: ["sha256/pinA"]),
            for: "workspace-a"
        )
        try await keychainStore.clearServer("workspace-a")
        #expect(try await signer.publicKeySPKIBase64(for: "workspace-a") == proofA1.publicKeySPKIBase64)
        #expect(try await signer.verify(proofA1, for: inputA) == true)

        // Explicit key rotation generates a new SPKI public key and revokes old proofs for active verification
        let rotatedPubKeyA = try await signer.rotateKey(for: "workspace-a")
        #expect(rotatedPubKeyA != proofA1.publicKeySPKIBase64)
        #expect(try await signer.verify(proofA1, for: inputA) == false)

        let proofA2 = try await signer.sign(inputA)
        #expect(proofA2.publicKeySPKIBase64 == rotatedPubKeyA)
        #expect(try await signer.verify(proofA2, for: inputA) == true)

        // deleteServerCompletely MUST wipe fdbase.attestation.workspace-a while leaving workspace-b untouched!
        try await keychainStore.deleteServerCompletely("workspace-a")
        #expect(backend.hasAccount(account: "fdbase.attestation.workspace-a") == false)
        #expect(try await signer.publicKeySPKIBase64(for: "workspace-a") == nil)
        #expect(try await signer.verify(proofA2, for: inputA) == false)

        // workspace-b remains 100% intact
        #expect(try await signer.verify(proofB1, for: inputB) == true)
    }
}
