import FDBCore
import FDBPersistence
import FDBSecurity
import FDBSystemIntegrations
import Foundation
import os
import ToneIR
#if canImport(BackgroundTasks)
import BackgroundTasks
#endif
#if canImport(UserNotifications)
import UserNotifications
#endif

// MARK: - Atomic BGTask Completion Once-Guard

/// Lock-guarded single-shot completion wrapper guaranteeing `BGTask.setTaskCompleted(success:)`
/// can never be invoked twice when work finishes concurrently with Apple's `expirationHandler`.
public final class BGTaskCompletionOnceGuard: Sendable {
    private let completed = OSAllocatedUnfairLock<Bool>(initialState: false)

    public init() {}

    /// Executes `completion` at most once across all threads and returns `true` on the winning call.
    @discardableResult
    public func completeOnce(_ completion: () -> Void) -> Bool {
        let shouldRun = completed.withLock { alreadyCompleted -> Bool in
            guard !alreadyCompleted else { return false }
            alreadyCompleted = true
            return true
        }
        if shouldRun {
            completion()
        }
        return shouldRun
    }
}

// MARK: - App Icon Badge Updating

/// Abstraction over `UNUserNotificationCenter.setBadgeCount(_:)` so background refresh and
/// push handlers are 100% deterministically testable without system entitlements.
public protocol AppBadgeUpdating: Sendable {
    func setBadgeCount(_ count: Int) async
}

/// Live iOS/macOS badge updater backed by `UNUserNotificationCenter`.
public struct LiveAppBadgeUpdater: AppBadgeUpdating, Sendable {
    public init() {}

    public func setBadgeCount(_ count: Int) async {
        let clamped = max(0, count)
        #if canImport(UserNotifications)
        try? await UNUserNotificationCenter.current().setBadgeCount(clamped)
        #else
        _ = clamped
        #endif
    }
}

// MARK: - Safe Outbox Dispatch

/// Outcome of dispatching a single validated low-risk offline outbox mutation.
public enum OutboxDispatchOutcome: Sendable, Equatable, Hashable {
    case delivered
    /// Deterministic `HTTP 409 Conflict` — quarantine via `markOutboxConflict` instead of blind retries.
    case conflict(code: String)
    /// Permanent client/validation rejection (e.g., 400/404/422).
    case permanentFailure(code: String)
    /// Transient transport/server error — stop flushing further mutations in this wake.
    case transientFailure(code: String)
    /// Authentication expired (`401`/`403`) — stop flushing immediately.
    case unauthorized
    /// Mutation handled by another subsystem (e.g., `VoiceCaptureEngine`) and skipped safely.
    case skippedDeferred
}

/// Protocol for replaying validated low-risk ``OutboxMutation`` items against a server endpoint.
public protocol OutboxMutationDispatching: Sendable {
    func dispatch(
        _ mutation: OutboxMutation,
        endpoint: ServerEndpoint
    ) async -> OutboxDispatchOutcome
}

private struct ChatDraftOutboxPayload: Decodable {
    let conversationID: String
    let content: String
    let mentions: [String]
    let parentMessageID: Int64?
    let broadcastToChannel: Bool?
    let messageKind: String?

    enum CodingKeys: String, CodingKey {
        case conversationID = "conversation_id"
        case legacyConversationID = "conversationID"
        case contentMd = "content_md"
        case content
        case message
        case mentions
        case parentMessageID = "parent_message_id"
        case broadcastToChannel = "broadcast_to_channel"
        case messageKind = "message_kind"
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        conversationID = try container.decodeIfPresent(String.self, forKey: .conversationID)
            ?? container.decodeIfPresent(String.self, forKey: .legacyConversationID)
            ?? ""
        let resolvedContent = try container.decodeIfPresent(String.self, forKey: .contentMd)
            ?? container.decodeIfPresent(String.self, forKey: .content)
            ?? container.decodeIfPresent(String.self, forKey: .message)
            ?? ""
        content = resolvedContent
        mentions = try container.decodeIfPresent([String].self, forKey: .mentions) ?? []
        parentMessageID = try container.decodeIfPresent(Int64.self, forKey: .parentMessageID)
        broadcastToChannel = try container.decodeIfPresent(Bool.self, forKey: .broadcastToChannel)
        messageKind = try container.decodeIfPresent(String.self, forKey: .messageKind)
    }
}

private struct ExtensionRouteDraftOutboxPayload: Decodable {
    let extensionSlug: String
    let path: String
    let method: String?
    let body: [String: AnyJSONValue]?

    enum CodingKeys: String, CodingKey {
        case extensionSlug = "extension_slug"
        case path
        case method
        case body
    }
}

/// Default production outbox dispatcher wiring safe low-risk drafts onto ``FDBAPIClientProtocol``.
public struct DefaultOutboxMutationDispatcher: OutboxMutationDispatching, Sendable {
    private let apiClient: any FDBAPIClientProtocol

    public init(apiClient: any FDBAPIClientProtocol) {
        self.apiClient = apiClient
    }

    public func dispatch(
        _ mutation: OutboxMutation,
        endpoint: ServerEndpoint
    ) async -> OutboxDispatchOutcome {
        guard let payloadData = mutation.payloadJSON.data(using: .utf8) else {
            return .permanentFailure(code: "invalid_outbox_encoding")
        }

        switch mutation.mutationType {
        case .chatMessageDraft:
            guard let draft = try? JSONDecoder().decode(ChatDraftOutboxPayload.self, from: payloadData) else {
                return .permanentFailure(code: "invalid_chat_draft_payload")
            }
            let cleanConvID = draft.conversationID.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanContent = draft.content.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanConvID.isEmpty, !cleanContent.isEmpty else {
                return .permanentFailure(code: "empty_chat_draft_payload")
            }
            do {
                _ = try await apiClient.sendMessage(
                    endpoint: endpoint,
                    conversationID: cleanConvID,
                    request: SendMessageRequest(
                        content: cleanContent,
                        mentions: draft.mentions,
                        parentMessageID: draft.parentMessageID,
                        broadcastToChannel: draft.broadcastToChannel,
                        messageKind: draft.messageKind
                    )
                )
                return .delivered
            } catch {
                return Self.classifyError(error)
            }

        case .noteDraft, .commentDraft:
            guard let routeDraft = try? JSONDecoder().decode(ExtensionRouteDraftOutboxPayload.self, from: payloadData) else {
                return .permanentFailure(code: "invalid_draft_route_payload")
            }
            let slug = routeDraft.extensionSlug.trimmingCharacters(in: .whitespacesAndNewlines)
            let path = routeDraft.path.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !slug.isEmpty,
                  path.hasPrefix("/"),
                  SlotDegrader.validateUIEntryURL(path, allowedEntryOrigins: []).isValid else {
                return .permanentFailure(code: "invalid_draft_route_path")
            }
            let method = (routeDraft.method ?? "POST").uppercased()
            guard method == "POST" || method == "PUT" || method == "PATCH" else {
                return .permanentFailure(code: "disallowed_draft_http_method")
            }
            let bodyData: Data?
            if let body = routeDraft.body {
                bodyData = try? JSONEncoder().encode(body)
            } else {
                bodyData = nil
            }
            do {
                _ = try await apiClient.invokeExtensionRoute(
                    endpoint: endpoint,
                    slug: slug,
                    path: path,
                    method: method,
                    queryItems: [],
                    bodyData: bodyData,
                    idempotencyKey: mutation.idempotencyKey,
                    extraHeaders: [:]
                )
                return .delivered
            } catch {
                return Self.classifyError(error)
            }

        case .meetingAudioChunk:
            // Voice capture WAV segments are uploaded via `VoiceCaptureEngine`'s dedicated
            // `OfflineSegmentUploadQueue` with SHA-256 verification.
            return .skippedDeferred
        }
    }

    private static func classifyError(_ error: any Error) -> OutboxDispatchOutcome {
        if let appError = error as? FDBAppError {
            switch appError {
            case .unauthorized:
                return .unauthorized
            case let .problem(problem):
                let code = problem.code ?? "problem_error"
                if problem.status == 401 || problem.status == 403 {
                    return .unauthorized
                }
                if problem.status == 409 {
                    return .conflict(code: code)
                }
                if problem.status == 422 || problem.status == 400 || problem.status == 404 {
                    return .permanentFailure(code: code)
                }
                return .transientFailure(code: code)
            case let .httpStatus(status, _):
                if status == 401 || status == 403 {
                    return .unauthorized
                }
                if status == 409 {
                    return .conflict(code: "http_409_conflict")
                }
                if status == 422 || status == 400 || status == 404 {
                    return .permanentFailure(code: "server_rejected")
                }
                return .transientFailure(code: "server_unavailable")
            case .networkUnavailable:
                return .transientFailure(code: "offline")
            case .timeout:
                return .transientFailure(code: "timeout")
            case .cancelled:
                return .transientFailure(code: "cancelled")
            case .tlsError, .spkiPinMismatch:
                return .transientFailure(code: "transport_security")
            case .versionHardBlocked:
                return .permanentFailure(code: "version_hard_blocked")
            case .pluginUnavailable:
                return .transientFailure(code: "plugin_unavailable")
            case .decodingFailed, .unexpected:
                return .permanentFailure(code: "client_decode_error")
            }
        }
        return .transientFailure(code: "transport_error")
    }
}

// MARK: - Unified Outbox Flush Summary & Engine

/// Aggregated result of a single guarded outbox flush pass shared by foreground & background workers.
public struct OutboxFlushPassResult: Sendable, Equatable, Hashable {
    public let totalInspected: Int
    public let flushedCount: Int
    public let failedCount: Int
    public let skippedCount: Int
    public let rejectedByGuardCount: Int
    public let conflictCount: Int
    public let encounteredUnauthorized: Bool
    public let encounteredTransientStop: Bool
    public let wasCancelled: Bool

    public init(
        totalInspected: Int = 0,
        flushedCount: Int = 0,
        failedCount: Int = 0,
        skippedCount: Int = 0,
        rejectedByGuardCount: Int = 0,
        conflictCount: Int = 0,
        encounteredUnauthorized: Bool = false,
        encounteredTransientStop: Bool = false,
        wasCancelled: Bool = false
    ) {
        self.totalInspected = totalInspected
        self.flushedCount = flushedCount
        self.failedCount = failedCount
        self.skippedCount = skippedCount
        self.rejectedByGuardCount = rejectedByGuardCount
        self.conflictCount = conflictCount
        self.encounteredUnauthorized = encounteredUnauthorized
        self.encounteredTransientStop = encounteredTransientStop
        self.wasCancelled = wasCancelled
    }
}

/// Shared fail-closed outbox replay worker enforcing `OutboxGuard.validate`, exponential retry backoff
/// (`SQLiteOfflineCacheStore.listReadyOutboxMutations`), `maxOutboxAttempts`, and `HTTP 409 Conflict`
/// quarantine (`SQLiteOfflineCacheStore.markOutboxConflict`) uniformly across foreground & `BGAppRefreshTask`.
public enum UnifiedOutboxReplayer: Sendable {
    public static func flushReadyMutations(
        for server: ServerProfile,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        dispatcher: any OutboxMutationDispatching,
        maxBatchSize: Int = 10,
        maxAttempts: Int = 5,
        logger: any SafeLoggerProtocol = SafeLogger(),
        shouldContinue: @Sendable () async -> Bool = { true },
        onDeferredMeetingChunk: (@Sendable (OutboxMutation, ServerEndpoint) async throws -> Bool)? = nil
    ) async -> OutboxFlushPassResult {
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        let readyMutations: [OutboxMutation]
        if let sqlStore = offlineCacheStore as? SQLiteOfflineCacheStore {
            readyMutations = (try? await sqlStore.listReadyOutboxMutations(for: server.id)) ?? []
        } else {
            readyMutations = (try? await offlineCacheStore.listPendingOutboxMutations(for: server.id)) ?? []
        }

        let batch = Array(readyMutations.prefix(max(1, maxBatchSize)))
        var flushed = 0
        var failed = 0
        var skipped = 0
        var rejectedByGuard = 0
        var conflicts = 0

        for mutation in batch {
            guard !Task.isCancelled, await shouldContinue() else {
                return OutboxFlushPassResult(
                    totalInspected: readyMutations.count,
                    flushedCount: flushed,
                    failedCount: failed,
                    skippedCount: skipped,
                    rejectedByGuardCount: rejectedByGuard,
                    conflictCount: conflicts,
                    wasCancelled: true
                )
            }

            // Fail-closed OutboxGuard re-validation prior to network dispatch
            do {
                try OutboxGuard.validate(mutation)
            } catch {
                rejectedByGuard += 1
                try? await offlineCacheStore.removeOutboxMutation(idempotencyKey: mutation.idempotencyKey)
                logger.log(.warning, category: "OutboxReplay", message: "outbox_guard_rejected_mutation")
                continue
            }

            if mutation.attemptCount >= maxAttempts {
                skipped += 1
                continue
            }

            let dispatchOutcome = await dispatcher.dispatch(mutation, endpoint: endpoint)
            switch dispatchOutcome {
            case .delivered:
                try? await offlineCacheStore.removeOutboxMutation(idempotencyKey: mutation.idempotencyKey)
                flushed += 1

            case let .conflict(code):
                if let sqlStore = offlineCacheStore as? SQLiteOfflineCacheStore {
                    try? await sqlStore.markOutboxConflict(
                        idempotencyKey: mutation.idempotencyKey,
                        serverID: server.id,
                        detail: code
                    )
                } else {
                    try? await offlineCacheStore.recordOutboxFailure(
                        idempotencyKey: mutation.idempotencyKey,
                        lastError: code
                    )
                }
                conflicts += 1
                failed += 1

            case let .permanentFailure(code):
                try? await offlineCacheStore.recordOutboxFailure(
                    idempotencyKey: mutation.idempotencyKey,
                    lastError: code
                )
                failed += 1

            case let .transientFailure(code):
                try? await offlineCacheStore.recordOutboxFailure(
                    idempotencyKey: mutation.idempotencyKey,
                    lastError: code
                )
                failed += 1
                return OutboxFlushPassResult(
                    totalInspected: readyMutations.count,
                    flushedCount: flushed,
                    failedCount: failed,
                    skippedCount: skipped,
                    rejectedByGuardCount: rejectedByGuard,
                    conflictCount: conflicts,
                    encounteredTransientStop: true
                )

            case .unauthorized:
                failed += 1
                return OutboxFlushPassResult(
                    totalInspected: readyMutations.count,
                    flushedCount: flushed,
                    failedCount: failed,
                    skippedCount: skipped,
                    rejectedByGuardCount: rejectedByGuard,
                    conflictCount: conflicts,
                    encounteredUnauthorized: true
                )

            case .skippedDeferred:
                if mutation.mutationType == .meetingAudioChunk,
                   let onDeferredMeetingChunk {
                    do {
                        let delivered = try await onDeferredMeetingChunk(mutation, endpoint)
                        if delivered {
                            try? await offlineCacheStore.removeOutboxMutation(
                                idempotencyKey: mutation.idempotencyKey
                            )
                            flushed += 1
                        } else {
                            skipped += 1
                        }
                    } catch {
                        let presented = HumanError.present(anyError: error)
                        if presented.recoveryAction == .signInAgain {
                            failed += 1
                            return OutboxFlushPassResult(
                                totalInspected: readyMutations.count,
                                flushedCount: flushed,
                                failedCount: failed,
                                skippedCount: skipped,
                                rejectedByGuardCount: rejectedByGuard,
                                conflictCount: conflicts,
                                encounteredUnauthorized: true
                            )
                        }
                        try? await offlineCacheStore.recordOutboxFailure(
                            idempotencyKey: mutation.idempotencyKey,
                            lastError: presented.diagnostic
                        )
                        failed += 1
                    }
                } else {
                    skipped += 1
                }
            }
        }

        return OutboxFlushPassResult(
            totalInspected: readyMutations.count,
            flushedCount: flushed,
            failedCount: failed,
            skippedCount: skipped,
            rejectedByGuardCount: rejectedByGuard,
            conflictCount: conflicts
        )
    }
}

// MARK: - BGAppRefreshTask Configuration & Result

/// Execution budget and batch limits for ``BackgroundSyncCoordinator``.
/// Default `maxExecutionSeconds = 8.0` stays strictly under the `< 10s` constitution budget (§5.5).
public struct BackgroundSyncConfig: Sendable, Equatable, Hashable {
    public let maxExecutionSeconds: TimeInterval
    public let maxOutboxBatchSize: Int
    public let maxOutboxAttempts: Int
    public let minimumRefreshIntervalSeconds: TimeInterval

    public init(
        maxExecutionSeconds: TimeInterval = 8.0,
        maxOutboxBatchSize: Int = 10,
        maxOutboxAttempts: Int = 5,
        minimumRefreshIntervalSeconds: TimeInterval = 15 * 60
    ) {
        self.maxExecutionSeconds = max(0.05, min(maxExecutionSeconds, 9.5))
        self.maxOutboxBatchSize = max(1, maxOutboxBatchSize)
        self.maxOutboxAttempts = max(1, maxOutboxAttempts)
        self.minimumRefreshIntervalSeconds = max(60, minimumRefreshIntervalSeconds)
    }
}

public enum BackgroundRefreshOutcome: String, Sendable, Equatable, Hashable {
    case completed
    case skippedUnauthenticated
    case cancelled
    case timedOut
    case failed
}

public struct BackgroundRefreshResult: Sendable, Equatable, Hashable {
    public let outcome: BackgroundRefreshOutcome
    public let serverID: String?
    public let pendingApprovalsCount: Int?
    public let outboxFlushedCount: Int
    public let outboxFailedCount: Int
    public let outboxSkippedCount: Int
    public let outboxRejectedByGuardCount: Int

    public init(
        outcome: BackgroundRefreshOutcome,
        serverID: String? = nil,
        pendingApprovalsCount: Int? = nil,
        outboxFlushedCount: Int = 0,
        outboxFailedCount: Int = 0,
        outboxSkippedCount: Int = 0,
        outboxRejectedByGuardCount: Int = 0
    ) {
        self.outcome = outcome
        self.serverID = serverID
        self.pendingApprovalsCount = pendingApprovalsCount
        self.outboxFlushedCount = outboxFlushedCount
        self.outboxFailedCount = outboxFailedCount
        self.outboxSkippedCount = outboxSkippedCount
        self.outboxRejectedByGuardCount = outboxRejectedByGuardCount
    }

    public var isSuccessForBGTask: Bool {
        outcome == .completed || outcome == .skippedUnauthenticated
    }
}

// MARK: - BackgroundSyncCoordinator (`BGAppRefreshTask`)

/// Lightweight background sync coordinator executing within Apple's `BGAppRefreshTask` window:
/// 1. Incremental pending-approval count fetch & app badge refresh.
/// 2. Guarded, idempotent low-risk outbox flush (fail-closed via ``OutboxGuard``).
/// 3. Strict execution time budget (`< 10s`) and cooperative task cancellation.
public final class BackgroundSyncCoordinator: Sendable {
    /// Permitted `BGTaskSchedulerPermittedIdentifiers` task ID declared in `App/Resources/Info.plist`.
    public static let appRefreshTaskIdentifier = "com.fdbase.mobile.refresh"

    private let apiClient: any FDBAPIClientProtocol
    private let credentialVault: any CredentialVaultProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let outboxDispatcher: any OutboxMutationDispatching
    private let badgeUpdater: any AppBadgeUpdating
    private let logger: any SafeLoggerProtocol
    private let config: BackgroundSyncConfig
    private let pinHydrator: (@Sendable (String, String) async -> Void)?
    private let onPendingApprovalsCountUpdated: (@Sendable (String, Int) async -> Void)?

    public init(
        apiClient: any FDBAPIClientProtocol,
        credentialVault: any CredentialVaultProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        outboxDispatcher: (any OutboxMutationDispatching)? = nil,
        badgeUpdater: any AppBadgeUpdating = LiveAppBadgeUpdater(),
        logger: any SafeLoggerProtocol = SafeLogger(),
        config: BackgroundSyncConfig = BackgroundSyncConfig(),
        pinHydrator: (@Sendable (String, String) async -> Void)? = nil,
        onPendingApprovalsCountUpdated: (@Sendable (String, Int) async -> Void)? = nil
    ) {
        self.apiClient = apiClient
        self.credentialVault = credentialVault
        self.offlineCacheStore = offlineCacheStore
        self.outboxDispatcher = outboxDispatcher ?? DefaultOutboxMutationDispatcher(apiClient: apiClient)
        self.badgeUpdater = badgeUpdater
        self.logger = logger
        self.config = config
        self.pinHydrator = pinHydrator
        self.onPendingApprovalsCountUpdated = onPendingApprovalsCountUpdated
    }

    /// Executes an incremental approval-badge refresh and guarded outbox flush bounded by
    /// ``BackgroundSyncConfig/maxExecutionSeconds`` and parent `Task` cancellation.
    public func performRefresh(targetServerID: String? = nil) async -> BackgroundRefreshResult {
        if Task.isCancelled {
            return BackgroundRefreshResult(outcome: .cancelled)
        }

        let deadlineNanoseconds = UInt64(config.maxExecutionSeconds * 1_000_000_000)

        return await withTaskGroup(of: BackgroundRefreshResult.self) { group in
            group.addTask {
                await self.runBoundedRefresh(targetServerID: targetServerID)
            }
            group.addTask {
                do {
                    try await Task.sleep(nanoseconds: deadlineNanoseconds)
                    return BackgroundRefreshResult(outcome: .timedOut, serverID: targetServerID)
                } catch {
                    return BackgroundRefreshResult(outcome: .cancelled, serverID: targetServerID)
                }
            }

            let first = await group.next() ?? BackgroundRefreshResult(outcome: .cancelled, serverID: targetServerID)
            group.cancelAll()
            return first
        }
    }

    private func runBoundedRefresh(targetServerID: String?) async -> BackgroundRefreshResult {
        guard !Task.isCancelled else {
            return BackgroundRefreshResult(outcome: .cancelled, serverID: targetServerID)
        }

        // 1. Resolve target or active server profile and verify Keychain auth presence
        guard let server = await resolveAuthenticatedServer(targetServerID: targetServerID) else {
            return BackgroundRefreshResult(outcome: .skippedUnauthenticated, serverID: targetServerID)
        }

        if let pinHydrator {
            await pinHydrator(server.id, server.baseURL)
        }

        guard !Task.isCancelled else {
            return BackgroundRefreshResult(outcome: .cancelled, serverID: server.id)
        }

        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        var pendingApprovalsCount: Int?
        var authFailed = false

        // 2. Incremental pending-approval count fetch & app badge update
        do {
            let summary = try await apiClient.fetchApprovalCount(
                endpoint: endpoint,
                status: "pending",
                spaceSlug: nil
            )
            let count = max(0, max(summary.pending, summary.count))
            pendingApprovalsCount = count
            await badgeUpdater.setBadgeCount(count)
            if let onPendingApprovalsCountUpdated {
                await onPendingApprovalsCountUpdated(server.id, count)
            }
        } catch {
            if Task.isCancelled {
                return BackgroundRefreshResult(outcome: .cancelled, serverID: server.id)
            }
            if isAuthFailure(error) {
                authFailed = true
            }
            logger.log(.warning, category: "BackgroundSync", message: "approval_badge_refresh_failed")
        }

        if authFailed {
            return BackgroundRefreshResult(
                outcome: .failed,
                serverID: server.id,
                pendingApprovalsCount: pendingApprovalsCount
            )
        }

        guard !Task.isCancelled else {
            return BackgroundRefreshResult(
                outcome: .cancelled,
                serverID: server.id,
                pendingApprovalsCount: pendingApprovalsCount
            )
        }

        // 3. Guarded, bounded low-risk outbox flush honoring backoff & 409 quarantine
        let flushSummary = await UnifiedOutboxReplayer.flushReadyMutations(
            for: server,
            offlineCacheStore: offlineCacheStore,
            dispatcher: outboxDispatcher,
            maxBatchSize: config.maxOutboxBatchSize,
            maxAttempts: config.maxOutboxAttempts,
            logger: logger
        )

        if flushSummary.wasCancelled {
            return BackgroundRefreshResult(
                outcome: .cancelled,
                serverID: server.id,
                pendingApprovalsCount: pendingApprovalsCount,
                outboxFlushedCount: flushSummary.flushedCount,
                outboxFailedCount: flushSummary.failedCount,
                outboxSkippedCount: flushSummary.skippedCount,
                outboxRejectedByGuardCount: flushSummary.rejectedByGuardCount
            )
        }

        if flushSummary.encounteredUnauthorized {
            return BackgroundRefreshResult(
                outcome: .failed,
                serverID: server.id,
                pendingApprovalsCount: pendingApprovalsCount,
                outboxFlushedCount: flushSummary.flushedCount,
                outboxFailedCount: flushSummary.failedCount,
                outboxSkippedCount: flushSummary.skippedCount,
                outboxRejectedByGuardCount: flushSummary.rejectedByGuardCount
            )
        }

        if flushSummary.encounteredTransientStop {
            return BackgroundRefreshResult(
                outcome: pendingApprovalsCount != nil ? .completed : .failed,
                serverID: server.id,
                pendingApprovalsCount: pendingApprovalsCount,
                outboxFlushedCount: flushSummary.flushedCount,
                outboxFailedCount: flushSummary.failedCount,
                outboxSkippedCount: flushSummary.skippedCount,
                outboxRejectedByGuardCount: flushSummary.rejectedByGuardCount
            )
        }

        let finalOutcome: BackgroundRefreshOutcome = (
            pendingApprovalsCount != nil || flushSummary.flushedCount > 0 || flushSummary.totalInspected == 0
        ) ? .completed : .failed

        return BackgroundRefreshResult(
            outcome: finalOutcome,
            serverID: server.id,
            pendingApprovalsCount: pendingApprovalsCount,
            outboxFlushedCount: flushSummary.flushedCount,
            outboxFailedCount: flushSummary.failedCount,
            outboxSkippedCount: flushSummary.skippedCount,
            outboxRejectedByGuardCount: flushSummary.rejectedByGuardCount
        )
    }

    private func resolveAuthenticatedServer(targetServerID: String?) async -> ServerProfile? {
        let candidate: ServerProfile?
        if let targetServerID, !targetServerID.isEmpty {
            let profiles = (try? await offlineCacheStore.listServerProfiles()) ?? []
            candidate = profiles.first { $0.id == targetServerID }
        } else {
            let active = try? await offlineCacheStore.getActiveServerProfile()
            let first = (try? await offlineCacheStore.listServerProfiles())?.first
            candidate = active ?? first
        }
        guard let server = candidate else { return nil }
        let creds = try? await credentialVault.readCredentials(for: server.id)
        guard creds?.hasAuthSecret == true else { return nil }
        return server
    }

    private func isAuthFailure(_ error: any Error) -> Bool {
        guard let appError = error as? FDBAppError else { return false }
        switch appError {
        case .unauthorized:
            return true
        case let .problem(problem):
            return problem.status == 401 || problem.status == 403
        case let .httpStatus(status, _):
            return status == 401 || status == 403
        default:
            return false
        }
    }

    #if canImport(BackgroundTasks) && os(iOS)
    /// Registers ``appRefreshTaskIdentifier`` with `BGTaskScheduler`. Call once during app launch.
    @MainActor
    public static func registerAppRefreshTask(
        coordinatorProvider: @escaping @MainActor () -> BackgroundSyncCoordinator
    ) {
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: appRefreshTaskIdentifier,
            using: nil
        ) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor in
                let coordinator = coordinatorProvider()
                coordinator.handleBGAppRefreshTask(refreshTask)
            }
        }
    }

    /// Schedules the next lightweight `BGAppRefreshTask` wake.
    public func scheduleNextAppRefresh(earliestBeginDate: Date? = nil) {
        let request = BGAppRefreshTaskRequest(identifier: Self.appRefreshTaskIdentifier)
        request.earliestBeginDate = earliestBeginDate ?? Date(timeIntervalSinceNow: config.minimumRefreshIntervalSeconds)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            logger.log(.debug, category: "BackgroundSync", message: "bg_refresh_schedule_skipped")
        }
    }

    @MainActor
    private func handleBGAppRefreshTask(_ task: BGAppRefreshTask) {
        scheduleNextAppRefresh()

        let completionGuard = BGTaskCompletionOnceGuard()
        let workTask = Task {
            let result = await self.performRefresh()
            completionGuard.completeOnce {
                task.setTaskCompleted(success: result.isSuccessForBGTask)
            }
        }

        task.expirationHandler = {
            workTask.cancel()
            completionGuard.completeOnce {
                task.setTaskCompleted(success: false)
            }
        }
    }
    #endif
}

// MARK: - Zero-Content-Leak APNs Push Handler

public enum APNsPushHandlingOutcome: Sendable, Equatable, Hashable {
    case routed(serverID: String, deepLink: FDBDeepLink, strippedLeakKeys: [String])
    case silentRefresh(BackgroundRefreshResult)
    case ignoredUnknownServer(serverID: String)
    case ignoredUnauthenticatedServer(serverID: String)
    case rejected(APNsPayloadParseError)
}

/// Handles incoming APNs remote notifications and notification tap responses under the
/// strict zero-content-leak contract (`{ server_id, event_type, resource_id }` only).
public final class APNsPushHandler: Sendable {
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let credentialVault: any CredentialVaultProtocol
    private let backgroundSyncCoordinator: BackgroundSyncCoordinator
    private let logger: any SafeLoggerProtocol
    private let onRouteDeepLink: @Sendable (ServerProfile, FDBDeepLink) async -> Void

    public init(
        offlineCacheStore: any OfflineCacheStoreProtocol,
        credentialVault: any CredentialVaultProtocol,
        backgroundSyncCoordinator: BackgroundSyncCoordinator,
        logger: any SafeLoggerProtocol = SafeLogger(),
        onRouteDeepLink: @escaping @Sendable (ServerProfile, FDBDeepLink) async -> Void
    ) {
        self.offlineCacheStore = offlineCacheStore
        self.credentialVault = credentialVault
        self.backgroundSyncCoordinator = backgroundSyncCoordinator
        self.logger = logger
        self.onRouteDeepLink = onRouteDeepLink
    }

    /// Processes a user notification tap from raw JSON `Data` (strictly `Sendable` for Swift 6
    /// `nonisolated UNUserNotificationCenterDelegate` bridges).
    public func handleNotificationTap(
        jsonData: Data,
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) async -> APNsPushHandlingOutcome {
        let audit: APNsPayloadAudit
        do {
            audit = try APNsZeroLeakParser.parse(jsonData: jsonData, policy: policy)
        } catch let error as APNsPayloadParseError {
            logParseRejection(error)
            return .rejected(error)
        } catch {
            logger.log(.warning, category: "APNs", message: "apns_payload_malformed")
            return .rejected(.malformedPayload)
        }
        return await routeVerifiedTapAudit(audit)
    }

    /// Processes a user notification tap (`UNUserNotificationCenterDelegate`), strictly verifying
    /// zero content leaks and authenticated workspace membership before dispatching `FDBDeepLink`.
    public func handleNotificationTap(
        userInfo: [AnyHashable: Any],
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) async -> APNsPushHandlingOutcome {
        let audit: APNsPayloadAudit
        do {
            audit = try APNsZeroLeakParser.parse(userInfo: userInfo, policy: policy)
        } catch let error as APNsPayloadParseError {
            logParseRejection(error)
            return .rejected(error)
        } catch {
            logger.log(.warning, category: "APNs", message: "apns_payload_malformed")
            return .rejected(.malformedPayload)
        }
        return await routeVerifiedTapAudit(audit)
    }

    private func routeVerifiedTapAudit(_ audit: APNsPayloadAudit) async -> APNsPushHandlingOutcome {
        if !audit.strippedLeakKeys.isEmpty {
            logger.log(.warning, category: "APNs", message: "apns_stripped_unexpected_keys")
        }

        guard let server = await findServerProfile(id: audit.payload.serverID) else {
            return .ignoredUnknownServer(serverID: audit.payload.serverID)
        }
        let creds = try? await credentialVault.readCredentials(for: server.id)
        guard creds?.hasAuthSecret == true else {
            return .ignoredUnauthenticatedServer(serverID: server.id)
        }

        let deepLink = audit.payload.toDeepLink()
        await onRouteDeepLink(server, deepLink)
        return .routed(
            serverID: server.id,
            deepLink: deepLink,
            strippedLeakKeys: audit.strippedLeakKeys
        )
    }

    /// Processes a silent background remote notification from raw JSON `Data` (`Sendable`).
    public func handleSilentRemoteNotification(
        jsonData: Data,
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) async -> APNsPushHandlingOutcome {
        let audit: APNsPayloadAudit
        do {
            audit = try APNsZeroLeakParser.parse(jsonData: jsonData, policy: policy)
        } catch let error as APNsPayloadParseError {
            logParseRejection(error)
            return .rejected(error)
        } catch {
            logger.log(.warning, category: "APNs", message: "apns_silent_payload_malformed")
            return .rejected(.malformedPayload)
        }
        return await executeVerifiedSilentAudit(audit)
    }

    /// Processes a silent background remote notification (`content-available: 1`), strictly enforcing
    /// zero-content-leak validation before triggering a bounded incremental badge & outbox refresh.
    public func handleSilentRemoteNotification(
        userInfo: [AnyHashable: Any],
        policy: APNsPayloadPolicy = .strictRejectOnLeak
    ) async -> APNsPushHandlingOutcome {
        let audit: APNsPayloadAudit
        do {
            audit = try APNsZeroLeakParser.parse(userInfo: userInfo, policy: policy)
        } catch let error as APNsPayloadParseError {
            logParseRejection(error)
            return .rejected(error)
        } catch {
            logger.log(.warning, category: "APNs", message: "apns_silent_payload_malformed")
            return .rejected(.malformedPayload)
        }
        return await executeVerifiedSilentAudit(audit)
    }

    private func executeVerifiedSilentAudit(_ audit: APNsPayloadAudit) async -> APNsPushHandlingOutcome {
        guard let server = await findServerProfile(id: audit.payload.serverID) else {
            return .ignoredUnknownServer(serverID: audit.payload.serverID)
        }
        let creds = try? await credentialVault.readCredentials(for: server.id)
        guard creds?.hasAuthSecret == true else {
            return .ignoredUnauthenticatedServer(serverID: server.id)
        }

        let refreshResult = await backgroundSyncCoordinator.performRefresh(targetServerID: server.id)
        return .silentRefresh(refreshResult)
    }

    private func findServerProfile(id: String) async -> ServerProfile? {
        let profiles = (try? await offlineCacheStore.listServerProfiles()) ?? []
        return profiles.first { $0.id == id }
    }

    private func logParseRejection(_ error: APNsPayloadParseError) {
        switch error {
        case .contentLeakDetected:
            logger.log(.warning, category: "APNs", message: "apns_rejected_content_leak")
        case .missingRequiredField:
            logger.log(.warning, category: "APNs", message: "apns_rejected_missing_field")
        case .invalidFieldValue:
            logger.log(.warning, category: "APNs", message: "apns_rejected_invalid_field")
        case .unknownEventType:
            logger.log(.warning, category: "APNs", message: "apns_rejected_unknown_event")
        case .malformedPayload:
            logger.log(.warning, category: "APNs", message: "apns_rejected_malformed")
        }
    }
}

// MARK: - AppContainer Convenience Builders

public extension AppContainer {
    /// Builds a production ``BackgroundSyncCoordinator`` bound to this container's infrastructure
    /// and an optional ``FDBAppShellRouter`` for live pending-approval badge synchronization.
    func makeBackgroundSyncCoordinator(
        router: FDBAppShellRouter? = nil,
        badgeUpdater: any AppBadgeUpdating = LiveAppBadgeUpdater(),
        config: BackgroundSyncConfig = BackgroundSyncConfig()
    ) -> BackgroundSyncCoordinator {
        BackgroundSyncCoordinator(
            apiClient: apiClient,
            credentialVault: credentialVault,
            offlineCacheStore: offlineCacheStore,
            badgeUpdater: badgeUpdater,
            logger: logger,
            config: config,
            pinHydrator: { [weak self] serverID, baseURL in
                await self?.hydrateSPKIPins(for: serverID, baseURL: baseURL)
            },
            onPendingApprovalsCountUpdated: { serverID, count in
                await MainActor.run {
                    guard let router, router.activeServer?.id == serverID else { return }
                    router.updatePendingApprovalsCount(count)
                }
            }
        )
    }

    /// Builds a production zero-content-leak ``APNsPushHandler`` wired to an optional `router`.
    /// When `router == nil` (cold-background wake prior to UI scene mount), silent pushes run
    /// headlessly and notification taps enqueue through ``FDBSystemDeepLinkBridge``.
    func makeAPNsPushHandler(
        router: FDBAppShellRouter? = nil,
        badgeUpdater: any AppBadgeUpdating = LiveAppBadgeUpdater(),
        config: BackgroundSyncConfig = BackgroundSyncConfig()
    ) -> APNsPushHandler {
        let syncCoordinator = makeBackgroundSyncCoordinator(
            router: router,
            badgeUpdater: badgeUpdater,
            config: config
        )
        return APNsPushHandler(
            offlineCacheStore: offlineCacheStore,
            credentialVault: credentialVault,
            backgroundSyncCoordinator: syncCoordinator,
            logger: logger,
            onRouteDeepLink: { [weak self, weak router] server, deepLink in
                await Task { @MainActor in
                    if let router {
                        if let self, router.activeServer?.id != server.id {
                            await router.handleServerSwitched(server, using: self)
                        }
                        router.activeDeepLink = deepLink
                    } else {
                        if let self {
                            try? await self.offlineCacheStore.setActiveServer(serverID: server.id)
                        }
                        FDBSystemDeepLinkBridge.shared.dispatch(
                            route: .deepLink(deepLink, quickAskPrompt: nil)
                        )
                    }
                }.value
            }
        )
    }
}
