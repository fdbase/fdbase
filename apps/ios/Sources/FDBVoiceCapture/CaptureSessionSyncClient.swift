import FDBCore
import Foundation

/// Layer 6 pure-native `URLSession` client syncing capture sessions, merged `.wav` audio uploads,
/// structured transcript segments, finalization, and explicit personal-to-team meeting promotion
/// against native `core.meetings` V2 endpoints (`/api/v1/meetings*`).
public final class CaptureSessionSyncClient: CaptureSessionSyncClientProtocol, Sendable {
    public static let defaultUserAgent = FDBClientUserAgent.defaultIOS
    public static let sessionCookieName = "fdbase_session"
    /// Authoritative server-side multipart audio upload limit (250 MiB).
    public static let maxAudioUploadBytes: Int = 250 * 1024 * 1024

    private static let allowedSegmentChannels: Set<String> = ["mic", "system", "dual_lr", "mixed"]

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
    /// Sends `status: "in_progress"` and requires a valid UUID `space_id` (resolving via `GET /api/v1/spaces`
    /// only when `spaceID` is omitted and a slug or default space can be matched).
    public func createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        let resolvedSpaceID = try await resolveSpaceUUID(
            endpoint: endpoint,
            explicitSpaceID: request.spaceID,
            fallbackSlug: request.spaceSlug,
            allowDefaultSpaceFallback: true,
            fieldLocation: "body.space_id"
        )
        let meetingTitle = Self.nonBlank(request.title) ?? "语音会议纪要"
        let wireReq = NativeCreateMeetingBody(
            spaceID: resolvedSpaceID,
            title: meetingTitle,
            status: "in_progress",
            startedAt: Self.nonBlank(request.startedAt)
        )
        let bodyData = try Self.makeEncoder().encode(wireReq)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments,
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        return try Self.decodeCaptureSession(
            from: rawData,
            fallbackSpaceID: resolvedSpaceID,
            fallbackSpaceSlug: request.spaceSlug,
            fallbackStatus: "in_progress"
        )
    }

    /// `POST /api/v1/meetings/{id}/audio` (multipart/form-data upload with `file` part; max 250 MiB, single-file replace).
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

        guard wavData.count <= Self.maxAudioUploadBytes else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "payload_too_large",
                    status: 413,
                    title: "Audio exceeds 250 MiB limit",
                    detail: "Audio payload (\(wavData.count) bytes) exceeds the \(Self.maxAudioUploadBytes)-byte server limit",
                    errors: [FieldValidationError(location: "body.file", message: "exceeds 250 MiB limit")]
                )
            )
        }

        let boundary = "fdbase-audio-\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        var body = Data()
        body.reserveCapacity(wavData.count + 256)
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

    /// `PUT /api/v1/meetings/{id}/segments` (`replace: false`)
    /// Appends structured segment timing and transcript metadata without replacing prior segments.
    public func uploadSegment(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: UploadCaptureSegmentRequest
    ) async throws -> CaptureAudioSegmentDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let channel = Self.resolveSegmentChannel(from: request.metadata)
        let confidence = Self.resolveSegmentConfidence(from: request.metadata)
        let wireItem = NativeUpsertTranscriptSegmentItem(
            seq: request.seqNo,
            startMs: request.startMs,
            endMs: request.endMs,
            channel: channel,
            speakerLabel: Self.nonBlank(request.speaker) ?? "",
            text: Self.nonBlank(request.transcriptText) ?? "",
            confidence: confidence
        )
        let wireBody = NativeUpsertMeetingSegmentsBody(
            segments: [wireItem],
            replace: false
        )
        let bodyData = try Self.makeEncoder().encode(wireBody)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID, "segments"],
            method: "PUT",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        return Self.decodeUploadedSegment(
            from: rawData,
            meetingID: safeMeetingID,
            request: request
        )
    }

    /// `PATCH /api/v1/meetings/{id}` (marks meeting finalized/completed with duration and summary/transcript metadata).
    public func finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: FinalizeCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        let durationMs = request.totalDurationMs.flatMap { $0 > 0 ? $0 : nil }
        let patchBody = NativePatchMeetingBody(
            title: Self.nonBlank(request.title),
            status: "completed",
            endedAt: Self.nonBlank(request.endedAt),
            summaryMD: Self.nonBlank(request.summary),
            transcriptMD: Self.nonBlank(request.transcriptRaw),
            audioDurationMs: durationMs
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
        return try Self.decodeCaptureSession(from: rawData, fallbackID: safeMeetingID, fallbackStatus: "in_progress")
    }

    /// `POST /api/v1/meetings/{id}/promote`
    /// Strictly explicit user-triggered promotion gate creating an independent redacted copy in the target team space.
    public func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO {
        let safeMeetingID = try Self.validateSinglePathSegment(meetingID, fieldName: "meeting_id")
        let targetID = Self.nonBlank(request.targetSpaceID)
        let targetSlug = Self.nonBlank(request.targetSpaceSlug)
        guard targetID != nil || targetSlug != nil else {
            throw Self.validationError(
                title: "Target space required",
                detail: "Explicit target_space_id or target_space_slug is required for promotion",
                location: "body.target_space_id",
                message: "required"
            )
        }

        let resolvedTargetSpaceID = try await resolveSpaceUUID(
            endpoint: endpoint,
            explicitSpaceID: targetID,
            fallbackSlug: targetSlug,
            allowDefaultSpaceFallback: false,
            fieldLocation: "body.target_space_id"
        )

        let promoteBody = NativePromoteMeetingBody(
            targetSpaceID: resolvedTargetSpaceID,
            stripRawAudio: request.stripRawAudio,
            redactSpeakers: request.redactSpeakers,
            note: Self.nonBlank(request.note)
        )
        let bodyData = try Self.makeEncoder().encode(promoteBody)
        let rawData = try await executeRaw(
            endpoint: endpoint,
            pathSegments: FDBMeetingsRoutes.meetingsSegments + [safeMeetingID, "promote"],
            method: "POST",
            bodyData: bodyData,
            contentType: "application/json; charset=utf-8"
        )
        return try Self.decodePromotedMeeting(
            from: rawData,
            sourceMeetingID: safeMeetingID,
            fallbackSpaceID: resolvedTargetSpaceID,
            fallbackSpaceSlug: targetSlug,
            stripRawAudio: request.stripRawAudio
        )
    }

    // MARK: - Path & UUID Validation

    /// Validates that `raw` is a canonical RFC 4122 UUID string and returns the trimmed value.
    public static func validUUID(_ raw: String?) -> String? {
        guard let trimmed = nonBlank(raw), UUID(uuidString: trimmed) != nil else {
            return nil
        }
        return trimmed
    }

    private static func validationError(
        title: String,
        detail: String,
        location: String,
        message: String
    ) -> FDBAppError {
        .problem(
            ProblemDetail(
                code: "validation_failed",
                status: 422,
                title: title,
                detail: detail,
                errors: [FieldValidationError(location: location, message: message)]
            )
        )
    }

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

    private func resolveSpaceUUID(
        endpoint: ServerEndpoint,
        explicitSpaceID: String?,
        fallbackSlug: String?,
        allowDefaultSpaceFallback: Bool,
        fieldLocation: String
    ) async throws -> String {
        if let rawExplicit = Self.nonBlank(explicitSpaceID) {
            if let uuid = Self.validUUID(rawExplicit) { return uuid }
            throw Self.validationError(
                title: "Valid space ID required",
                detail: "\(fieldLocation) must be a valid UUID (got non-UUID value)",
                location: fieldLocation,
                message: "must be a valid UUID"
            )
        }
        if let uuidFromSlug = Self.validUUID(fallbackSlug) { return uuidFromSlug }

        let targetSlug = Self.nonBlank(fallbackSlug)
        if targetSlug != nil || allowDefaultSpaceFallback,
           let spacesData = try? await executeRaw(
               endpoint: endpoint,
               pathSegments: ["api", "v1", "spaces"],
               method: "GET",
               bodyData: nil,
               contentType: nil
           ),
           let spaces = try? Self.makeDecoder().decode([SpaceSummary].self, from: spacesData) {
            if let targetSlug,
               let matched = spaces.first(where: { $0.slug.caseInsensitiveCompare(targetSlug) == .orderedSame }),
               let uuid = Self.validUUID(matched.id) {
                return uuid
            }
            if allowDefaultSpaceFallback {
                if let personal = spaces.first(where: { $0.slug.lowercased().hasPrefix("personal") }),
                   let uuid = Self.validUUID(personal.id) {
                    return uuid
                }
                if let firstValid = spaces.compactMap({ Self.validUUID($0.id) }).first {
                    return firstValid
                }
            }
        }

        throw Self.validationError(
            title: "Valid space ID required",
            detail: "Unable to resolve a valid space UUID for \(fieldLocation)",
            location: fieldLocation,
            message: "must be a valid UUID"
        )
    }

    // MARK: - Core Request Execution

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

    // MARK: - Response Decoding

    private static func decodeCaptureSession(
        from data: Data,
        fallbackID: String? = nil,
        fallbackSpaceID: String? = nil,
        fallbackSpaceSlug: String? = nil,
        fallbackStatus: String = "in_progress"
    ) throws -> CaptureSessionDTO {
        if let direct = try? makeDecoder().decode(CaptureSessionDTO.self, from: data),
           !direct.id.isEmpty {
            return direct
        }
        if let wrapped = try? makeDecoder().decode(NativeMeetingEnvelope.self, from: data),
           let id = nonBlank(wrapped.resolvedID) ?? nonBlank(fallbackID) {
            return CaptureSessionDTO(
                id: id,
                spaceID: nonBlank(wrapped.resolvedSpaceID) ?? fallbackSpaceID,
                spaceSlug: fallbackSpaceSlug,
                sourceType: CaptureSourceType.mobileIOS.rawValue,
                channelLayout: CaptureChannelLayout.mono.rawValue,
                status: nonBlank(wrapped.resolvedStatus) ?? fallbackStatus,
                meetingID: id
            )
        }
        throw FDBAppError.decodingFailed(detail: "Unable to decode native meeting capture session response")
    }

    private static func decodeUploadedSegment(
        from data: Data,
        meetingID: String,
        request: UploadCaptureSegmentRequest
    ) -> CaptureAudioSegmentDTO {
        let decoder = makeDecoder()
        if let direct = try? decoder.decode(CaptureAudioSegmentDTO.self, from: data),
           !direct.id.isEmpty {
            return direct
        }

        let wireSegments: [NativeTranscriptSegmentWire]?
        if let detail = try? decoder.decode(NativeMeetingEnvelope.self, from: data),
           let nested = detail.segments, !nested.isEmpty {
            wireSegments = nested
        } else if let bareArray = try? decoder.decode([NativeTranscriptSegmentWire].self, from: data),
                  !bareArray.isEmpty {
            wireSegments = bareArray
        } else {
            wireSegments = nil
        }

        if let wireSegments,
           let matched = wireSegments.first(where: { $0.seq == request.seqNo }) ?? wireSegments.last {
            let resolvedID = nonBlank(matched.id) ?? "\(meetingID)_seg_\(request.seqNo)"
            let startMs = matched.startMs ?? request.startMs
            let endMs = matched.endMs ?? request.endMs
            return CaptureAudioSegmentDTO(
                id: resolvedID,
                sessionID: nonBlank(matched.meetingID) ?? meetingID,
                seqNo: matched.seq ?? request.seqNo,
                startMs: startMs,
                endMs: endMs,
                sha256: request.sha256,
                audioFingerprint: request.audioFingerprint,
                vfsFileID: request.vfsFileID,
                durationMs: request.durationMs ?? max(0, endMs - startMs),
                sizeBytes: request.sizeBytes,
                createdAt: matched.createdAt
            )
        }

        return CaptureAudioSegmentDTO(
            id: "\(meetingID)_seg_\(request.seqNo)",
            sessionID: meetingID,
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

    private static func decodePromotedMeeting(
        from data: Data,
        sourceMeetingID: String,
        fallbackSpaceID: String,
        fallbackSpaceSlug: String?,
        stripRawAudio: Bool
    ) throws -> PromotedMeetingDTO {
        let decoder = makeDecoder()
        if let wrapped = try? decoder.decode(NativeMeetingEnvelope.self, from: data),
           let meeting = wrapped.meeting,
           let promotedID = nonBlank(meeting.id) {
            let audioID: String?
            if stripRawAudio || meeting.hasAudioBlob == false {
                audioID = nil
            } else {
                audioID = nonBlank(meeting.audioFilename) ?? promotedID
            }
            return PromotedMeetingDTO(
                id: promotedID,
                spaceID: nonBlank(meeting.spaceID) ?? fallbackSpaceID,
                spaceSlug: fallbackSpaceSlug,
                title: nonBlank(meeting.title),
                status: nonBlank(meeting.status) ?? "completed",
                promotedFromMeetingID: sourceMeetingID,
                audioFileID: audioID
            )
        }

        if let direct = try? decoder.decode(PromotedMeetingDTO.self, from: data),
           !direct.id.isEmpty {
            return direct
        }

        if let wrapped = try? decoder.decode(NativeMeetingEnvelope.self, from: data),
           let promotedID = nonBlank(wrapped.resolvedID) {
            return PromotedMeetingDTO(
                id: promotedID,
                spaceID: nonBlank(wrapped.resolvedSpaceID) ?? fallbackSpaceID,
                spaceSlug: fallbackSpaceSlug,
                title: nonBlank(wrapped.resolvedTitle),
                status: nonBlank(wrapped.resolvedStatus) ?? "completed",
                promotedFromMeetingID: sourceMeetingID
            )
        }

        throw FDBAppError.decodingFailed(detail: "Unable to decode promoted meeting response")
    }

    private static func resolveSegmentChannel(from metadata: [String: AnyJSONValue]?) -> String {
        if case let .string(raw)? = metadata?["channel"] {
            let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if allowedSegmentChannels.contains(normalized) {
                return normalized
            }
        }
        return "mic"
    }

    private static func resolveSegmentConfidence(from metadata: [String: AnyJSONValue]?) -> Double? {
        switch metadata?["confidence"] {
        case let .double(value)?:
            return value
        case let .int(value)?:
            return Double(value)
        default:
            return nil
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

private struct NativeCreateMeetingBody: Encodable {
    let spaceID: String
    let title: String
    let status: String
    let startedAt: String?

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case title
        case status
        case startedAt = "started_at"
    }
}

private struct NativeUpsertTranscriptSegmentItem: Encodable {
    let seq: Int
    let startMs: Int64
    let endMs: Int64
    let channel: String
    let speakerLabel: String
    let text: String
    let confidence: Double?

    enum CodingKeys: String, CodingKey {
        case seq
        case startMs = "start_ms"
        case endMs = "end_ms"
        case channel
        case speakerLabel = "speaker_label"
        case text
        case confidence
    }
}

private struct NativeUpsertMeetingSegmentsBody: Encodable {
    let segments: [NativeUpsertTranscriptSegmentItem]
    let replace: Bool
}

private struct NativePatchMeetingBody: Encodable {
    let title: String?
    let status: String?
    let endedAt: String?
    let summaryMD: String?
    let transcriptMD: String?
    let audioDurationMs: Int64?

    enum CodingKeys: String, CodingKey {
        case title, status
        case endedAt = "ended_at"
        case summaryMD = "summary_md"
        case transcriptMD = "transcript_md"
        case audioDurationMs = "audio_duration_ms"
    }
}

private struct NativePromoteMeetingBody: Encodable {
    let targetSpaceID: String
    let stripRawAudio: Bool
    let redactSpeakers: Bool
    let note: String?

    enum CodingKeys: String, CodingKey {
        case targetSpaceID = "target_space_id"
        case stripRawAudio = "strip_raw_audio"
        case redactSpeakers = "redact_speakers"
        case note
    }
}

private struct NativeMeetingSummaryWire: Decodable {
    let id: String?
    let spaceID: String?
    let title: String?
    let status: String?
    let hasAudioBlob: Bool?
    let audioFilename: String?

    enum CodingKeys: String, CodingKey {
        case id, title, status
        case spaceID = "space_id"
        case hasAudioBlob = "has_audio_blob"
        case audioFilename = "audio_filename"
    }
}

private struct NativeTranscriptSegmentWire: Decodable {
    let id: String?
    let meetingID: String?
    let seq: Int?
    let startMs: Int64?
    let endMs: Int64?
    let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case id, seq
        case meetingID = "meeting_id"
        case startMs = "start_ms"
        case endMs = "end_ms"
        case createdAt = "created_at"
    }
}

private struct NativeMeetingEnvelope: Decodable {
    let id: String?
    let spaceID: String?
    let title: String?
    let status: String?
    let meeting: NativeMeetingSummaryWire?
    let segments: [NativeTranscriptSegmentWire]?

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
        case segments
    }
}
