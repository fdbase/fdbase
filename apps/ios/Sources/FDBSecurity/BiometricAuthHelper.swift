import FDBCore
import Foundation
import LocalAuthentication

/// Testable seam over `LAContext` enabling deterministic unit verification of biometric
/// enrollment, lockout, and no-passcode fail-closed semantics without hardware prompts.
public protocol LAContextEvaluating: Sendable {
    func canEvaluateBiometrics() -> (canEvaluate: Bool, biometryType: LABiometryType, error: NSError?)
    func canEvaluateDeviceOwnerAuth() -> (canEvaluate: Bool, error: NSError?)
    func evaluateDeviceOwnerAuth(localizedReason: String) async throws -> Bool
}

public struct SystemLAContextEvaluator: LAContextEvaluating, Sendable {
    public init() {}

    public func canEvaluateBiometrics() -> (canEvaluate: Bool, biometryType: LABiometryType, error: NSError?) {
        let context = LAContext()
        var error: NSError?
        let ok = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        return (ok, context.biometryType, error)
    }

    public func canEvaluateDeviceOwnerAuth() -> (canEvaluate: Bool, error: NSError?) {
        let context = LAContext()
        var error: NSError?
        let ok = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
        return (ok, error)
    }

    public func evaluateDeviceOwnerAuth(localizedReason: String) async throws -> Bool {
        let context = LAContext()
        return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: localizedReason)
    }
}

/// Face ID / Touch ID / Optic ID local authentication helper using `LAContext`
/// (`LAPolicy.deviceOwnerAuthentication`).
///
/// Defaults `allowFallbackWhenPasscodeNotSet` to `false` (fail-closed) so high-risk
/// L3 HITL approvals NEVER silently auto-approve on devices lacking a passcode or enrolled biometry.
public struct BiometricAuthHelper: BiometricAuthProtocol, Sendable {
    private let allowFallbackWhenPasscodeNotSet: Bool
    private let evaluatorProvider: @Sendable () -> any LAContextEvaluating

    public init(
        allowFallbackWhenPasscodeNotSet: Bool = false,
        evaluatorProvider: @escaping @Sendable () -> any LAContextEvaluating = { SystemLAContextEvaluator() }
    ) {
        self.allowFallbackWhenPasscodeNotSet = allowFallbackWhenPasscodeNotSet
        self.evaluatorProvider = evaluatorProvider
    }

    public func capability() async -> BiometricCapability {
        let evaluator = evaluatorProvider()
        let result = evaluator.canEvaluateBiometrics()
        guard result.canEvaluate else {
            return .none
        }
        return Self.mapBiometryType(result.biometryType)
    }

    public func authenticate(reason: String) async throws -> Bool {
        let evaluator = evaluatorProvider()
        let precheck = evaluator.canEvaluateDeviceOwnerAuth()
        guard precheck.canEvaluate else {
            if let nsError = precheck.error, Self.isPasscodeNotSetError(nsError) {
                return allowFallbackWhenPasscodeNotSet
            }
            return false
        }

        do {
            return try await evaluator.evaluateDeviceOwnerAuth(localizedReason: reason)
        } catch let laError as LAError {
            switch laError.code {
            case .userCancel, .systemCancel, .appCancel:
                return false
            case .passcodeNotSet:
                return allowFallbackWhenPasscodeNotSet
            default:
                return false
            }
        } catch let nsError as NSError {
            if Self.isPasscodeNotSetError(nsError) {
                return allowFallbackWhenPasscodeNotSet
            }
            return false
        }
    }

    public static func mapBiometryType(_ type: LABiometryType) -> BiometricCapability {
        switch type {
        case .faceID:
            return .faceID
        case .touchID:
            return .touchID
        case .opticID:
            return .opticID
        case .none:
            return .none
        @unknown default:
            return .none
        }
    }

    private static func isPasscodeNotSetError(_ error: NSError) -> Bool {
        guard error.domain == LAError.errorDomain,
              let code = LAError.Code(rawValue: error.code) else {
            return false
        }
        return code == .passcodeNotSet
    }
}
