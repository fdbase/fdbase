import FDBCore

/// Compatibility re-export of ``FDBCore/UnauthorizedCoordinator`` so consumers importing
/// `FDBNetworking` remain 100% source-compatible while Layer 1 modules (such as `FDBVoiceCapture`)
/// share the exact same single-flight 401 coordinator through `FDBCore`.
public typealias UnauthorizedCoordinator = FDBCore.UnauthorizedCoordinator
