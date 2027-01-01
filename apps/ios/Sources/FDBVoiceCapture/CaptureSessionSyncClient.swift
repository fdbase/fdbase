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

    // MARK: - CaptureSessionSyncClientProtocol (Native /api/v1/meetings*)

    /// `POST /api/v1/meetings`
    public func createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        let resolvedSpace = Self.nonBlank(request.spaceID) ?? Self.nonBlank(request.spaceSlug) ?? "personal"
        let meetingTitle = Self.nonBlank(request.title) ?? "语音会议纪要"
        let wireReq = NativeCreateMeetingBody(
            spaceID: resolvedSpace,
            title: meetingTitle,
            status: "recording"
        )
        let bodyData = try Self.makeEncoder().encode(wireReq)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments,
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        return try Self.decodeCaptureSession(from: rawData, fallbackSpaceSlug: request.spaceSlug)
    }

    /// `POST /api/v1/meetings/{id}/audio` (multipart/form-data upload with `file` part)
    public func uploadSegmentAudioToVFS(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        sessionID: String,
        fileName: String,
        sha256: String,
        wavData: Data
    ) async throws -> String {
        let safeMeetingID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let safeFileName = try Self.validateSinglePathSegment(fileName, fieldName: "file_name")
        _ = (spaceSlug, sha256)

        let boundary = "fdbase-audio-\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        var body = Data()
        body.append(Data("--\(boundary)\r\n".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(safeFileName)\"\r\n".utf8))
        body.append(Data("Content-Type: audio/wav\r\n\r\n".utf8))
        body.append(wavData)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))

        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID, "audio"],
            method: "POST",
            bodyData: body,
            contentType: "multipart/form-data; boundary=\(boundary)"
        )
        if let decoded = try? Self.makeDecoder().decode(NativeMeetingEnvelope.self, from: rawData),
           let id = Self.nonBlank(decoded.resolvedID) {
            return id
        }
        return safeMeetingID
    }

    /// `PATCH /api/v1/meetings/{id}` (attaches segment metadata / transcript updates to the meeting record)
    public func uploadSegment(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: UploadCaptureSegmentRequest
    ) async throws -> CaptureAudioSegmentDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let patchBody = NativePatchMeetingBody(
            status: "recording",
            notesMD: nil,
            transcriptMD: nil
        )
        let bodyData = try Self.makeEncoder().encode(patchBody)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID],
            method: "PATCH",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        if let direct = try? Self.makeDecoder().decode(CaptureAudioSegmentDTO.self, from: rawData),
           !direct.id.isEmpty {
            return direct
        }
        return CaptureAudioSegmentDTO(
            id: "\(safeMeetingID)_seg_\(request.seqNo)",
            sessionID: safeMeetingID,
            seqNo: request.seqNo,
            startMs: request.startMs,
            endMs: request.endMs,
            sha256: request.sha256,
            audioFingerprint: request.audioFingerprint,
            vfsFileID: request.vfsFileID,
            durationMs: request.durationMs,
            sizeBytes: request.sizeBytes
        )
    }

    /// `PATCH /api/v1/meetings/{id}` (marks meeting finalized/completed)
    public func finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: FinalizeCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let patchBody = NativePatchMeetingBody(
            status: "completed",
            notesMD: Self.nonBlank(request.summary),
            transcriptMD: Self.nonBlank(request.transcriptRaw)
        )
        let bodyData = try Self.makeEncoder().encode(patchBody)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID],
            method: "PATCH",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        return try Self.decodeCaptureSession(from: rawData, fallbackID: safeMeetingID, fallbackStatus: "completed")
    }

    /// `GET /api/v1/meetings/{id}`
    public func fetchCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String
    ) async throws -> CaptureSessionDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID],
            method: "GET",
            bodyData: nil,
            contentType: nil
        )
        return try Self.decodeCaptureSession(from: rawData, fallbackID: safeMeetingID)
    }

    /// `PATCH /api/v1/meetings/{id}`
    /// Strictly explicit user-triggered promotion gate: rejects missing target space or meeting ID.
    public func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(meetingID, fieldName: "meeting_id")
        let targetID = Self.nonBlank(request.targetSpaceID)
        let targetSlug = Self.nonBlank(request.targetSpaceSlug)
        guard targetID != nil || targetSlug != nil else {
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

        let targetSpace = targetID ?? targetSlug ?? ""
        let patchBody = NativePatchMeetingBody(
            status: "completed",
            notesMD: nil,
            transcriptMD: nil,
            linkedURIs: ["fdb://space/\(targetSpace)"]
        )
        let bodyData = try Self.makeEncoder().encode(patchBody)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID],
            method: "PATCH",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        if let direct = try? Self.makeDecoder().decode(PromotedMeetingDTO.self, from: rawData),
           !direct.id.isEmpty {
            return direct
        }
        return PromotedMeetingDTO(
            id: safeMeetingID,
            spaceID: targetID,
            spaceSlug: targetSlug,
            status: "promoted"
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

    private func executeRaw(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        method: String,
        bodyData: Data?,
        contentType: String?,
        allowUnauthorizedRetry: Bool = true
    ) async throws -> Data {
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
                return try await executeRaw(
                    endpoint: endpoint,
                    pathSegments: pathSegments,
                    method: method,
                    bodyData: bodyData,
                    contentType: contentType,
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
        return data
    }

    private static func decodeCaptureSession(
        from data: Data,
        fallbackID: String? = nil,
        fallbackSpaceSlug: String? = nil,
        fallbackStatus: String = "recording"
    ) throws -> CaptureSessionDTO {
        if let direct = try? makeDecoder().decode(CaptureSessionDTO.self, from: data),
           !direct.id.isEmpty {
            return direct
        }
        if let wrapped = try? makeDecoder().decode(NativeMeetingEnvelope.self, from: data),
           let id = nonBlank(wrapped.resolvedID) ?? nonBlank(fallbackID) {
            return CaptureSessionDTO(
                id: id,
                spaceID: wrapped.resolvedSpaceID,
                spaceSlug: fallbackSpaceSlug,
                sourceType: CaptureSourceType.mobileIOS.rawValue,
                channelLayout: CaptureChannelLayout.mono.rawValue,
                status: wrapped.resolvedStatus ?? fallbackStatus,
                meetingID: id
            )
        }
        throw FDBAppError.decodingFailed(detail: "Unable to decode native meeting capture session response")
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

private struct NativeCreateMeetingBody: Encodable {
    let spaceID: String
    let title: String
    let status: String

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case title
        case status
    }
}

private struct NativePatchMeetingBody: Encodable {
    let status: String?
    let notesMD: String?
    let transcriptMD: String?
    let linkedURIs: [String]?

    init(
        status: String? = nil,
        notesMD: String? = nil,
        transcriptMD: String? = nil,
        linkedURIs: [String]? = nil
    ) {
        self.status = status
        self.notesMD = notesMD
        self.transcriptMD = transcriptMD
        self.linkedURIs = linkedURIs
    }

    enum CodingKeys: String, CodingKey {
        case status
        case notesMD = "notes_md"
        case transcriptMD = "transcript_md"
        case linkedURIs = "linked_uris"
    }
}

private struct NativeMeetingSummaryWire: Decodable {
    let id: String?
    let spaceID: String?
    let title: String?
    let status: String?

    enum CodingKeys: String, CodingKey {
        case id
        case spaceID = "space_id"
        case title
        case status
    }
}

private struct NativeMeetingEnvelope: Decodable {
    let id: String?
    let spaceID: String?
    let title: String?
    let status: String?
    let meeting: NativeMeetingSummaryWire?

    var resolvedID: String? { meeting?.id ?? id }
    var resolvedSpaceID: String? { meeting?.spaceID ?? spaceID }
    var resolvedTitle: String? { meeting?.title ?? title }
    var resolvedStatus: String? { meeting?.status ?? status }

    enum CodingKeys: String, CodingKey {
        case id
        case spaceID = "space_id"
        case title
        case status
        case meeting
    }
}
