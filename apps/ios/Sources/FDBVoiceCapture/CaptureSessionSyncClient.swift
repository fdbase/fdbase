import FDBCore
import Foundation

/// Layer 6 pure-native `URLSession` client syncing capture sessions, VFS binary `.wav` streams,
/// rolling audio segments, finalization, and explicit personal-to-team meeting promotion against
/// `/api/v1/ext/routes/workspace-meetings/*` and `PUT /api/v1/ext/vfs-stream/{ticket}`.
public final class CaptureSessionSyncClient: CaptureSessionSyncClientProtocol, Sendable {
    public static let defaultUserAgent = FDBClientUserAgent.defaultIOS
    public static let sessionCookieName = "fdbase_session"

    private let session: URLSession
    private let credentialVault: (any CredentialVaultProtocol)?
    private let urlSessionDelegateRef: (any URLSessionDelegate & Sendable)?
    private let tlsErrorResolver: TLSErrorResolver?
    private let unauthorizedCoordinator: UnauthorizedCoordinator?
    private let userAgent: String

    public init(
        session: URLSession? = nil,
        credentialVault: (any CredentialVaultProtocol)? = nil,
        urlSessionDelegate: (any URLSessionDelegate & Sendable)? = nil,
        tlsErrorResolver: TLSErrorResolver? = nil,
        unauthorizedCoordinator: UnauthorizedCoordinator? = nil,
        userAgent: String = CaptureSessionSyncClient.defaultUserAgent
    ) {
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.timeoutIntervalForRequest = 30
            config.timeoutIntervalForResource = 120
            self.session = URLSession(
                configuration: config,
                delegate: urlSessionDelegate,
                delegateQueue: nil
            )
        }
        self.credentialVault = credentialVault
        self.urlSessionDelegateRef = urlSessionDelegate
        self.tlsErrorResolver = tlsErrorResolver
        self.unauthorizedCoordinator = unauthorizedCoordinator
        self.userAgent = userAgent
    }

    /// Exposes the configured `URLSessionDelegate` (e.g., `SPKIPinningDelegate`) for audit and testing.
    public var pinnedURLSessionDelegate: (any URLSessionDelegate & Sendable)? {
        urlSessionDelegateRef
    }

    /// Releases the underlying `URLSession` and breaks any strong delegate retention cycle.
    public func invalidate() {
        session.invalidateAndCancel()
    }

    // MARK: - CaptureSessionSyncClientProtocol

    /// `POST /api/v1/ext/routes/workspace-meetings/capture-sessions`
    public func createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        let bodyData = try Self.makeEncoder().encode(request)
        return try await execute(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.captureSessionsSegments,
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8",
            responseType: CaptureSessionDTO.self
        )
    }

    /// `POST /api/v1/spaces/{slug}/files/scoped-ticket` -> `PUT /api/v1/ext/vfs-stream/{ticket}`
    public func uploadSegmentAudioToVFS(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        sessionID: String,
        fileName: String,
        sha256: String,
        wavData: Data
    ) async throws -> String {
        let safeSessionID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let safeFileName = try Self.validateSinglePathSegment(fileName, fieldName: "file_name")
        let resolvedSpaceSlug = try Self.validateSinglePathSegment(
            Self.nonBlank(spaceSlug) ?? "personal",
            fieldName: "space_slug"
        )
        let relPath = ".meetings/captures/\(safeSessionID)/\(safeFileName)"

        let ticketReqBody = try Self.makeEncoder().encode(
            VFSScopedTicketRequest(
                relPath: relPath,
                pluginID: FDBExtensionSlugs.workspaceMeetings,
                mode: "write",
                ttlSeconds: 300
            )
        )
        let ticketResp = try await execute(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", resolvedSpaceSlug, "files", "scoped-ticket"],
            method: "POST",
            bodyData: ticketReqBody,
            contentType: "application/json; charset=utf-8",
            responseType: VFSScopedTicketResponse.self
        )
        let safeTicket = try Self.validateSinglePathSegment(ticketResp.ticket, fieldName: "ticket")

        let writeResp = try await execute(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.vfsStreamSegments + [safeTicket],
            method: "PUT",
            bodyData: wavData,
            contentType: "audio/wav",
            responseType: VFSStreamWriteResponse.self
        )

        if let remoteSHA = Self.nonBlank(writeResp.sha256),
           let expectedSHA = Self.nonBlank(sha256),
           remoteSHA.lowercased() != expectedSHA.lowercased() {
            throw FDBAppError.unexpected(
                typeName: "VFSChecksumMismatch",
                detail: "Uploaded WAV SHA-256 mismatch"
            )
        }

        return Self.nonBlank(writeResp.vfsFileID)
            ?? Self.nonBlank(writeResp.id)
            ?? Self.nonBlank(writeResp.relPath)
            ?? relPath
    }

    /// `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/segments`
    public func uploadSegment(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: UploadCaptureSegmentRequest
    ) async throws -> CaptureAudioSegmentDTO {
        let safeSessionID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let bodyData = try Self.makeEncoder().encode(request)
        return try await execute(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.captureSessionsSegments + [safeSessionID, "segments"],
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8",
            responseType: CaptureAudioSegmentDTO.self
        )
    }

    /// `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/finalize`
    public func finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: FinalizeCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        let safeSessionID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let bodyData = try Self.makeEncoder().encode(request)
        return try await execute(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.captureSessionsSegments + [safeSessionID, "finalize"],
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8",
            responseType: CaptureSessionDTO.self
        )
    }

    /// `GET /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}`
    public func fetchCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String
    ) async throws -> CaptureSessionDTO {
        let safeSessionID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        return try await execute(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.captureSessionsSegments + [safeSessionID],
            method: "GET",
            bodyData: nil,
            contentType: nil,
            responseType: CaptureSessionDTO.self
        )
    }

    /// `POST /api/v1/ext/routes/workspace-meetings/meetings/{id}/promote`
    /// Strictly explicit user-triggered promotion gate: rejects missing target space or meeting ID.
    public func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(meetingID, fieldName: "meeting_id")
        let hasTargetID = !(request.targetSpaceID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasTargetSlug = !(request.targetSpaceSlug?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        guard hasTargetID || hasTargetSlug else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Target space required",
                    detail: "Explicit target_space_id or target_space_slug is required for promotion",
                    errors: [FieldValidationError(location: "body.space_slug", message: "required")]
                )
            )
        }

        let bodyData = try Self.makeEncoder().encode(request)
        return try await execute(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.extensionRouteSegments + ["meetings", safeMeetingID, "promote"],
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8",
            responseType: PromotedMeetingDTO.self
        )
    }

    // MARK: - Path Validation & Core Request Execution

    public static func validateSinglePathSegment(_ raw: String, fieldName: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains(".."),
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("%"),
              !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid path identifier",
                    detail: "Rejected unsafe or empty \(fieldName)",
                    errors: [FieldValidationError(location: "path.\(fieldName)", message: "invalid format")]
                )
            )
        }
        return trimmed
    }

    private func execute<Response: Decodable & Sendable>(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        method: String,
        bodyData: Data?,
        contentType: String?,
        responseType: Response.Type,
        allowUnauthorizedRetry: Bool = true
    ) async throws -> Response {
        let url = try buildURL(baseURL: endpoint.baseURL, pathSegments: pathSegments)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json, application/problem+json", forHTTPHeaderField: "Accept")

        if let origin = Self.extractOrigin(from: url) {
            request.setValue(origin, forHTTPHeaderField: "Origin")
        }

        let seenAuthGeneration: UInt64?
        if let unauthorizedCoordinator {
            seenAuthGeneration = await unauthorizedCoordinator.currentGeneration(for: endpoint.serverID)
        } else {
            seenAuthGeneration = nil
        }

        if let credentialVault,
           let creds = try? await credentialVault.readCredentials(for: endpoint.serverID) {
            if let bearer = Self.nonBlank(creds.bearerToken) {
                request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
            } else if let cookie = Self.nonBlank(creds.sessionCookie) {
                let header = cookie.contains("=") ? cookie : "\(Self.sessionCookieName)=\(cookie)"
                request.setValue(header, forHTTPHeaderField: "Cookie")
            }
        }

        if let bodyData {
            request.httpBody = bodyData
            request.setValue(contentType ?? "application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }

        let data: Data
        let httpResponse: HTTPURLResponse
        do {
            let (rawData, rawResponse) = try await session.data(for: request)
            guard let cast = rawResponse as? HTTPURLResponse else {
                throw FDBAppError.networkUnavailable(detail: "non_http_response")
            }
            data = rawData
            httpResponse = cast
        } catch let appErr as FDBAppError {
            throw appErr
        } catch let urlErr as URLError {
            if Self.isTLSOrChallengeCancelledURLError(urlErr),
               !(urlErr.code == .cancelled && Task.isCancelled),
               let rawHost = url.host,
               let resolvedTLS = tlsErrorResolver?(FDBDeepLinkParser.canonicalizeHost(rawHost)) {
                throw resolvedTLS
            }
            throw Self.mapURLError(urlErr)
        } catch is CancellationError {
            throw FDBAppError.cancelled
        } catch {
            throw FDBAppError.networkUnavailable(detail: String(describing: type(of: error)))
        }

        let status = httpResponse.statusCode
        if status == 401,
           allowUnauthorizedRetry,
           let unauthorizedCoordinator,
           let seenAuthGeneration {
            let recovered = await unauthorizedCoordinator.handleUnauthorized(
                serverID: endpoint.serverID,
                seenGeneration: seenAuthGeneration
            )
            if recovered {
                return try await execute(
                    endpoint: endpoint,
                    pathSegments: pathSegments,
                    method: method,
                    bodyData: bodyData,
                    contentType: contentType,
                    responseType: responseType,
                    allowUnauthorizedRetry: false
                )
            }
        }
        guard (200...299).contains(status) else {
            throw Self.mapHTTPFailure(
                status: status,
                contentType: httpResponse.value(forHTTPHeaderField: "Content-Type"),
                bodyData: data
            )
        }

        do {
            return try Self.makeDecoder().decode(responseType, from: data)
        } catch {
            throw FDBAppError.decodingFailed(detail: String(describing: error))
        }
    }

    static func isTLSOrChallengeCancelledURLError(_ error: URLError) -> Bool {
        switch error.code {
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

    private func buildURL(baseURL: String, pathSegments: [String]) throws -> URL {
        let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, var components = URLComponents(string: trimmed) else {
            throw FDBAppError.unexpected(typeName: "InvalidBaseURL", detail: "Malformed base URL")
        }
        var basePath = components.path
        while basePath.hasSuffix("/") {
            basePath.removeLast()
        }
        let encoded = pathSegments.map { seg in
            seg.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? seg
        }
        components.percentEncodedPath = basePath + "/" + encoded.joined(separator: "/")
        guard let url = components.url else {
            throw FDBAppError.unexpected(typeName: "InvalidRequestURL", detail: "Unable to construct URL")
        }
        return url
    }

    private static func mapURLError(_ error: URLError) -> FDBAppError {
        switch error.code {
        case .cancelled:
            return .cancelled
        case .timedOut:
            return .timeout(detail: "URLError(\(error.code.rawValue))")
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
             .serverCertificateHasUnknownRoot, .secureConnectionFailed, .clientCertificateRejected:
            return .tlsError(detail: "URLError(\(error.code.rawValue))")
        default:
            return .networkUnavailable(detail: "URLError(\(error.code.rawValue))")
        }
    }

    private static func mapHTTPFailure(status: Int, contentType: String?, bodyData: Data) -> FDBAppError {
        if status == 401 {
            return .unauthorized(detail: "status_401")
        }
        let lowerCT = contentType?.lowercased() ?? ""
        if !bodyData.isEmpty,
           (lowerCT.contains("problem+json") || lowerCT.contains("json")),
           let problem = try? makeDecoder().decode(ProblemDetail.self, from: bodyData) {
            return .problem(
                ProblemDetail(
                    type: problem.type,
                    code: problem.code,
                    status: problem.status == 500 && status != 500 ? status : problem.status,
                    title: problem.title,
                    detail: problem.detail,
                    instance: problem.instance,
                    requestID: problem.requestID,
                    errors: problem.errors
                )
            )
        }
        let raw = String(data: bodyData, encoding: .utf8)
        return .httpStatus(status, rawBody: raw)
    }

    private static func extractOrigin(from url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              let rawHost = url.host,
              !rawHost.isEmpty else {
            return nil
        }
        let bareHost = FDBDeepLinkParser.canonicalizeHost(rawHost)
        guard !bareHost.isEmpty else { return nil }
        let formattedHost = bareHost.contains(":") ? "[\(bareHost)]" : bareHost
        if let port = url.port {
            let isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            return isDefault ? "\(scheme)://\(formattedHost)" : "\(scheme)://\(formattedHost):\(port)"
        }
        return "\(scheme)://\(formattedHost)"
    }

    private static func nonBlank(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }

    private static func makeDecoder() -> JSONDecoder {
        JSONDecoder()
    }
}
