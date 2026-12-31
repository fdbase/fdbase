import FDBCore
import FDBSecurity
import Foundation

/// Entry point placeholder for the L2 HTTP API client, ETag caching, 401 single-flight refresh,
/// and zero-dependency `URLSession.bytes` SSE streaming engine (`FDBNetworking`).
public enum FDBNetworkingModule: Sendable {
    public static let moduleName = "FDBNetworking"
}
