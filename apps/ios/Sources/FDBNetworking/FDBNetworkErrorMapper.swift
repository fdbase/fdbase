import FDBCore
import FDBSecurity
import Foundation

/// Maps HTTP responses (RFC 9457 `application/problem+json` + Huma 422), `URLError`,
/// `DecodingError`, and `SPKIPinningDelegate` rejections into typed ``FDBAppError`` values.
public enum FDBNetworkErrorMapper: Sendable {
    public static func mapHTTPFailure(
        status: Int,
        contentType: String?,
        bodyData: Data,
        decoder: JSONDecoder = JSONDecoder()
    ) -> FDBAppError {
        let lowerContentType = contentType?.lowercased() ?? ""
        let trimmedText = String(data: bodyData, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        let looksLikeJSON = lowerContentType.contains("problem+json")
            || lowerContentType.contains("json")
            || trimmedText.hasPrefix("{")

        if looksLikeJSON, !bodyData.isEmpty,
           let parsed = try? decoder.decode(ProblemDetail.self, from: bodyData) {
            let hasProblemPayload = parsed.code != nil
                || parsed.title != nil
                || parsed.detail != nil
                || !parsed.errors.isEmpty
            if hasProblemPayload {
                let normalized = ProblemDetail(
                    type: parsed.type,
                    code: parsed.code,
                    status: parsed.status == 500 && status != 500 ? status : parsed.status,
                    title: parsed.title,
                    detail: parsed.detail,
                    instance: parsed.instance,
                    requestID: parsed.requestID,
                    errors: parsed.errors
                )
                return .problem(normalized)
            }
        }

        if status == 401 {
            return .unauthorized(detail: trimmedText.isEmpty ? "HTTP 401" : String(trimmedText.prefix(240)))
        }
        return .httpStatus(status, rawBody: trimmedText.isEmpty ? nil : String(trimmedText.prefix(400)))
    }

    /// Returns `true` strictly for `URLError` codes that can originate from a TLS handshake or
    /// `URLSessionDelegate` SPKI authentication challenge cancellation, preventing non-TLS errors
    /// (such as `.timedOut` or `.notConnectedToInternet`) from stealing another concurrent request's
    /// queued TLS rejection.
    public static func isTLSOrChallengeCancelledURLError(_ urlError: URLError) -> Bool {
        switch urlError.code {
        case .cancelled,
             .serverCertificateUntrusted,
             .serverCertificateHasBadDate,
             .serverCertificateNotYetValid,
             .serverCertificateHasUnknownRoot,
             .secureConnectionFailed,
             .clientCertificateRejected,
             .clientCertificateRequired,
             .appTransportSecurityRequiresSecureConnection:
            return true
        default:
            return false
        }
    }

    public static func mapTransportError(
        _ error: any Error,
        host: String?,
        pinningDelegate: SPKIPinningDelegate?
    ) -> FDBAppError {
        if let appError = error as? FDBAppError {
            return appError
        }
        if error is CancellationError {
            return .cancelled
        }

        // Only consume a queued SPKI TLS rejection when the transport error is actually a
        // TLS/certificate/challenge-cancelled URLError (never on .timedOut / .notConnectedToInternet).
        if let urlError = error as? URLError,
           Self.isTLSOrChallengeCancelledURLError(urlError),
           !(urlError.code == .cancelled && Task.isCancelled),
           let host {
            let canonical = PairCodeURIValidator.canonicalHost(host)
            if !canonical.isEmpty,
               let tlsRejection = pinningDelegate?.consumeLastTLSError(forHost: canonical) {
                return mapSPKIError(tlsRejection)
            }
        }

        if let spkiError = error as? SPKIPinningError {
            return mapSPKIError(spkiError)
        }

        if let urlError = error as? URLError {
            switch urlError.code {
            case .cancelled:
                return .cancelled
            case .timedOut:
                return .timeout(detail: "URLError(\(urlError.code.rawValue))")
            case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost,
                 .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff:
                return .networkUnavailable(detail: "URLError(\(urlError.code.rawValue))")
            case .serverCertificateUntrusted, .serverCertificateHasBadDate,
                 .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot,
                 .secureConnectionFailed, .clientCertificateRejected, .clientCertificateRequired:
                return .tlsError(detail: "URLError(\(urlError.code.rawValue))")
            default:
                return .networkUnavailable(detail: "URLError(\(urlError.code.rawValue))")
            }
        }

        if let decodingError = error as? DecodingError {
            return .decodingFailed(detail: String(describing: decodingError))
        }

        return .unexpected(
            typeName: String(describing: type(of: error)),
            detail: SafeLogger.redact(String(describing: error))
        )
    }

    public static func mapSPKIError(_ error: SPKIPinningError) -> FDBAppError {
        switch error {
        case let .pinMismatch(info):
            let expected = info.expectedPins.sorted().joined(separator: ",")
            return .spkiPinMismatch(expected: expected, actual: info.actualSPKISHA256)
        case let .untrustedCertificate(info):
            return .tlsError(
                detail: "untrusted_certificate host=\(info.host) subject=\(info.subject) spki=\(info.spkiSHA256)"
            )
        case let .expiredOrNotYetValid(host, spki):
            return .tlsError(detail: "certificate_validity_window host=\(host) spki=\(spki)")
        case let .emptyCertificateChain(host):
            return .tlsError(detail: "empty_certificate_chain host=\(host)")
        case .invalidCertificateDER:
            return .tlsError(detail: "invalid_certificate_der")
        }
    }

    /// Parses an HTTP `Retry-After` response header (delta-seconds or RFC 7231 HTTP-date),
    /// clamping to `[0, maxSeconds]` so untrusted servers cannot stall clients indefinitely.
    public static func parseRetryAfterNanoseconds(
        _ rawHeader: String?,
        now: Date = Date(),
        maxSeconds: TimeInterval = 30.0
    ) -> UInt64? {
        guard let trimmed = rawHeader?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        if let seconds = Double(trimmed), seconds.isFinite {
            let clamped = min(max(seconds, 0.0), maxSeconds)
            return UInt64(clamped * 1_000_000_000.0)
        }
        if let parsedDate = parseHTTPDate(trimmed) {
            let delta = parsedDate.timeIntervalSince(now)
            let clamped = min(max(delta, 0.0), maxSeconds)
            return UInt64(clamped * 1_000_000_000.0)
        }
        return nil
    }

    private static func parseHTTPDate(_ value: String) -> Date? {
        let formats = [
            "EEE, dd MMM yyyy HH:mm:ss zzz",
            "EEEE, dd-MMM-yy HH:mm:ss zzz",
            "EEE MMM d HH:mm:ss yyyy",
        ]
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        for format in formats {
            formatter.dateFormat = format
            if let date = formatter.date(from: value) {
                return date
            }
        }
        return nil
    }
}
