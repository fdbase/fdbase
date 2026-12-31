import Foundation

/// Single source of truth for the FDBase iOS client semantic version, synchronized with
/// root `VERSION` and `FDBase.xcodeproj` `MARKETING_VERSION` (enforced by `check-ios-repo.py`).
public enum FDBVersion: Sendable {
    public static let current = "0.1.0"

    public static func userAgent(version: String = current) -> String {
        "FDBase-iOS/\(version) (iOS; Apple)"
    }
}
