import CryptoKit
import FDBCore
import Foundation
import os

/// Cross-platform deterministic redactor implementing the 8 golden rules in
/// `contracts/diagnostics-redaction-golden.json` (ADR-0009) and unified mobile secret
/// redaction through ``FDBSensitiveRedactor``, with bounded SHA-256 memoization for
/// large repeatedly scanned crash payloads.
public struct DiagnosticsRedactor: Sendable {
    private struct RedactedDigestCache: Sendable {
        var set: Set<String> = []
        var fifo: [String] = []
    }

    private static let maxCachedDigests = 64
    private static let digestCache = OSAllocatedUnfairLock<RedactedDigestCache>(
        initialState: RedactedDigestCache()
    )

    public init() {}

    /// Redacts all sensitive patterns deterministically via ``FDBSensitiveRedactor``.
    public func redact(_ input: String) -> String {
        Self.redact(input)
    }

    public static func redact(_ input: String) -> String {
        guard !input.isEmpty else { return input }

        let useDigestMemo = input.utf8.count >= 128
        var inputDigest: String?
        if useDigestMemo {
            let digest = sha256Hex(of: input)
            let alreadyClean = digestCache.withLock { $0.set.contains(digest) }
            if alreadyClean {
                return input
            }
            inputDigest = digest
        }

        let output = FDBSensitiveRedactor.redact(input)

        if output.utf8.count >= 128 {
            let outDigest = (output == input && inputDigest != nil)
                ? (inputDigest ?? sha256Hex(of: output))
                : sha256Hex(of: output)
            digestCache.withLock { cache in
                guard !cache.set.contains(outDigest) else { return }
                while cache.fifo.count >= maxCachedDigests, let evicted = cache.fifo.first {
                    cache.fifo.removeFirst()
                    cache.set.remove(evicted)
                }
                cache.set.insert(outDigest)
                cache.fifo.append(outDigest)
            }
        }

        return output
    }

    private static func sha256Hex(of text: String) -> String {
        let digest = SHA256.hash(data: Data(text.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
}
