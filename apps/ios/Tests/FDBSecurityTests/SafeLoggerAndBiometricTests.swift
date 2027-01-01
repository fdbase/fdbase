import FDBCore
import FDBSecurity
import Foundation
import LocalAuthentication
import os
import Testing

private struct RedactionGoldenFile: Decodable {
    let schemaVersion: String
    let cases: [RedactionGoldenCase]

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case cases
    }
}

private struct RedactionGoldenCase: Decodable {
    let id: String
    let input: String
    let expected: String
    let mustNotContain: [String]

    enum CodingKeys: String, CodingKey {
        case id
        case input
        case expected
        case mustNotContain = "must_not_contain"
    }
}

private struct StubLAContextEvaluator: LAContextEvaluating {
    let biometricCanEvaluate: Bool
    let biometryType: LABiometryType
    let biometricError: NSError?
    let ownerCanEvaluate: Bool
    let ownerPrecheckError: NSError?
    let evaluateResult: Result<Bool, NSError>

    func canEvaluateBiometrics() -> (canEvaluate: Bool, biometryType: LABiometryType, error: NSError?) {
        (biometricCanEvaluate, biometryType, biometricError)
    }

    func canEvaluateDeviceOwnerAuth() -> (canEvaluate: Bool, error: NSError?) {
        (ownerCanEvaluate, ownerPrecheckError)
    }

    func evaluateDeviceOwnerAuth(localizedReason: String) async throws -> Bool {
        try evaluateResult.get()
    }
}

@Suite("SafeLogger & BiometricAuthHelper")
struct SafeLoggerAndBiometricTests {
    private static func locateRepoRoot() -> URL {
        var current = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        for _ in 0..<8 {
            let candidate = current.appendingPathComponent("contracts/diagnostics-redaction-golden.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                return current
            }
            current = current.deletingLastPathComponent()
        }
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    }

    @Test("SafeLogger passes all ADR-0009 golden vectors and redacts Basic auth, space-containing passwords, pair codes & iOS paths without clobbering error codes")
    func redactsAllADR0009AndMobilePatternsSafely() throws {
        // 1. Verify 100% parity with all ADR-0009 golden test vectors (including fdb_pc_/fdb_wt_)
        let goldenURL = Self.locateRepoRoot().appendingPathComponent("contracts/diagnostics-redaction-golden.json")
        let golden = try JSONDecoder().decode(RedactionGoldenFile.self, from: try Data(contentsOf: goldenURL))
        #expect(golden.cases.count >= 9)
        #expect(golden.cases.contains { $0.id == "single_use_pair_code_and_web_ticket" })
        for testCase in golden.cases {
            let actual = SafeLogger.redact(testCase.input)
            #expect(actual == testCase.expected, "SafeLogger ADR-0009 vector '\(testCase.id)' mismatch")
            for secret in testCase.mustNotContain {
                #expect(!actual.contains(secret))
            }
        }

        // 2. Verify HTTP Basic, Cookie, fdb://pair code, multi-word quoted secrets, iOS sandbox path, unclosed PEM & non-secret business error code preservation
        let captured = OSAllocatedUnfairLock<[String]>(initialState: [])
        let logger = SafeLogger { _, _, msg in
            captured.withLock { $0.append(msg) }
        }

        let pemBegin = "-----BEGIN " + "PRIVATE KEY-----"
        let sensitive = """
        Authorization: Bearer super_secret_token_xyz
        Authorization: Basic dXNlcjpzdXBlcl9zZWNyZXRfcGFzcw==
        url=https://admin:myTopSecret99@lan.fdbase.local/api
        pair=fdb://pair?origin=https%3A%2F%2Flan.local&code=ONE_TIME_PAIR_SECRET&spki=sha256
        token=fdb_short9
        Set-Cookie: fdbase_session=sess_secret_999; HttpOnly
        jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c
        password="correct horse battery staple" code_verifier=verif_secret_456
        path=/var/mobile/Containers/Data/Application/12345678-ABCD-EF01-2345-6789ABCDEF01/Documents/db.sqlite
        code=validation_failed safe_request_id=req_001
        \(pemBegin)
        MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC_UNCLOSED
        """

        logger.log(.info, category: "SecurityTest", message: sensitive)
        let logged = captured.withLock { $0.first ?? "" }

        #expect(!logged.contains("super_secret_token_xyz"))
        #expect(!logged.contains("dXNlcjpzdXBlcl9zZWNyZXRfcGFzcw"))
        #expect(!logged.contains("myTopSecret99"))
        #expect(!logged.contains("ONE_TIME_PAIR_SECRET"))
        #expect(!logged.contains("fdb_short9"))
        #expect(!logged.contains("sess_secret_999"))
        #expect(!logged.contains("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"))
        #expect(!logged.contains("correct horse battery staple"))
        #expect(!logged.contains("horse"))
        #expect(!logged.contains("verif_secret_456"))
        #expect(!logged.contains("12345678-ABCD-EF01-2345-6789ABCDEF01"))
        #expect(!logged.contains("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC"))
        // Business error code MUST NOT be clobbered!
        #expect(logged.contains("code=validation_failed"))
        #expect(logged.contains("safe_request_id=req_001"))
        #expect(logged.contains("[REDACTED]"))
        #expect(logged.contains("[REDACTED_PRIVATE_KEY]"))
    }

    @Test("BiometricAuthHelper defaults to fail-closed when passcode/biometry is missing and checks canEvaluatePolicy in capability()")
    func biometricFailClosedAndCapabilityEnrollmentCheck() async throws {
        #expect(BiometricAuthHelper.mapBiometryType(.faceID) == .faceID)
        #expect(BiometricAuthHelper.mapBiometryType(.touchID) == .touchID)
        #expect(BiometricAuthHelper.mapBiometryType(.opticID) == .opticID)
        #expect(BiometricAuthHelper.mapBiometryType(.none) == .none)

        // 1. Hardware has Face ID sensor (.faceID) but user has NOT enrolled Face ID (canEvaluate == false) -> MUST report .none
        let unenrolledErr = NSError(domain: LAError.errorDomain, code: LAError.biometryNotEnrolled.rawValue)
        let unenrolledHelper = BiometricAuthHelper {
            StubLAContextEvaluator(
                biometricCanEvaluate: false,
                biometryType: .faceID,
                biometricError: unenrolledErr,
                ownerCanEvaluate: false,
                ownerPrecheckError: NSError(domain: LAError.errorDomain, code: LAError.passcodeNotSet.rawValue),
                evaluateResult: .failure(unenrolledErr)
            )
        }
        #expect(await unenrolledHelper.capability() == .none)
        // Default allowFallbackWhenPasscodeNotSet == false MUST fail closed (return false)
        #expect(try await unenrolledHelper.authenticate(reason: "确认高风险审批") == false)

        // 2. Enrolled & evaluated Face ID returns .faceID and authenticates true
        let enrolledHelper = BiometricAuthHelper {
            StubLAContextEvaluator(
                biometricCanEvaluate: true,
                biometryType: .faceID,
                biometricError: nil,
                ownerCanEvaluate: true,
                ownerPrecheckError: nil,
                evaluateResult: .success(true)
            )
        }
        #expect(await enrolledHelper.capability() == .faceID)
        #expect(try await enrolledHelper.authenticate(reason: "确认高风险审批") == true)
    }
}
