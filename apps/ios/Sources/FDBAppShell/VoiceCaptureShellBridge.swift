import FDBCore
import FDBSystemIntegrations
import FDBVoiceCapture
import Foundation
import Observation
import ToneUI

/// Pending explicit personal-to-team meeting promotion context surfaced after capture finalization.
public struct PendingMeetingPromotionContext: Identifiable, Sendable, Equatable, Hashable {
    public var id: String { meetingID }
    public let meetingID: String
    public let meetingTitle: String
    public let targetSpaces: [TonePromotionSpaceOption]

    public init(
        meetingID: String,
        meetingTitle: String,
        targetSpaces: [TonePromotionSpaceOption]
    ) {
        self.meetingID = meetingID
        self.meetingTitle = meetingTitle
        self.targetSpaces = targetSpaces
    }
}

/// Thin Layer 4 composition bridge mapping `FDBVoiceCapture` / `FDBCore` domain snapshots
/// into pure Layer 0 `ToneUI` visual models and zero-leak Live Activity states without breaking the DAG.
public enum VoiceCaptureToneBridge: Sendable {
    public static func statusBarModel(from snapshot: VoiceCaptureSnapshot) -> ToneVoiceCaptureStatusBarModel {
        let phase: ToneVoiceCapturePhase
        switch snapshot.state {
        case .idle:
            phase = .idle
        case .recording:
            phase = .recording
        case .interrupted:
            phase = .interrupted
        case .reconnecting:
            phase = .reconnecting
        case .finalizing:
            phase = .finalizing
        case .error:
            phase = .error
        }

        let resolvedDetail = snapshot.lastError?.message ?? snapshot.liveTranscriptPreview

        return ToneVoiceCaptureStatusBarModel(
            phase: phase,
            elapsedSeconds: Int(max(0, snapshot.elapsedMs / 1000)),
            routeLabel: snapshot.currentRoute.kind.humanLabel,
            pendingUploadCount: snapshot.pendingUploadCount,
            isVoiceDetected: snapshot.isVoiceDetected,
            statusDetail: resolvedDetail,
            canResume: snapshot.state == .interrupted
        )
    }

    /// Maps a ``VoiceCaptureSnapshot`` and optional promotion state into ``ToneVoiceCaptureCockpitModel``
    /// powering the full-screen ``ToneVoiceCaptureCockpitView`` sheet.
    public static func cockpitModel(
        from snapshot: VoiceCaptureSnapshot,
        workspaceName: String,
        pendingPromotion: PendingMeetingPromotionContext? = nil,
        isPromoting: Bool = false,
        promotionError: HumanError? = nil
    ) -> ToneVoiceCaptureCockpitModel {
        let status = statusBarModel(from: snapshot)
        let pendingItems: [ToneVoicePendingSegmentItem] = (0..<max(0, snapshot.pendingUploadCount)).map { idx in
            ToneVoicePendingSegmentItem(
                id: "pending_seg_\(idx + 1)",
                sequenceNumber: idx + 1,
                durationSeconds: 30,
                sizeLabel: "960 KB",
                statusLabel: "待联网同步"
            )
        }

        let promotionCard: ToneMeetingPromotionCardModel? = pendingPromotion.map { context in
            ToneMeetingPromotionCardModel(
                meetingTitle: context.meetingTitle,
                sourceSpaceName: "个人空间",
                targetSpaces: context.targetSpaces,
                isSubmitting: isPromoting,
                error: promotionError.map { err in
                    ToneErrorUiModel(
                        title: err.title,
                        message: err.message,
                        diagnostic: err.diagnostic
                    )
                }
            )
        }

        return ToneVoiceCaptureCockpitModel(
            workspaceName: workspaceName.isEmpty ? "当前工作区" : workspaceName,
            sessionTitle: "随手录音纪要",
            status: status,
            audioLevels: [],
            transcriptSegments: [],
            livePartialTranscript: snapshot.liveTranscriptPreview,
            isOnDeviceRecognitionAvailable: true,
            pendingSegments: pendingItems,
            promotionCard: promotionCard
        )
    }

    /// Maps an active ``VoiceCaptureSnapshot`` into a zero-leak ``FDBVoiceCaptureLiveState``
    /// (strictly omitting `liveTranscriptPreview`, server URLs, and session tokens).
    /// Returns `nil` when `snapshot.state == .idle` or `.error` so any active Live Activity ends immediately.
    public static func liveActivityState(
        from snapshot: VoiceCaptureSnapshot,
        workspaceName: String
    ) -> FDBVoiceCaptureLiveState? {
        switch snapshot.state {
        case .recording, .interrupted, .reconnecting, .finalizing:
            return FDBVoiceCaptureLiveState(
                workspaceName: workspaceName,
                durationSeconds: Int(max(0, snapshot.elapsedMs / 1000)),
                isVoiceDetected: snapshot.isVoiceDetected,
                pendingUploadCount: snapshot.pendingUploadCount,
                isInterrupted: snapshot.state == .interrupted
            )
        case .idle, .error:
            return nil
        }
    }

    public static func promotionRequest(
        from draft: ToneMeetingPromotionDraft,
        spaces: [TonePromotionSpaceOption]
    ) -> PromoteMeetingRequest? {
        guard let selectedID = draft.selectedSpaceID?.trimmingCharacters(in: .whitespacesAndNewlines),
              !selectedID.isEmpty else {
            return nil
        }
        let matched = spaces.first { $0.id == selectedID }
        let trimmedNote = draft.note.trimmingCharacters(in: .whitespacesAndNewlines)
        return PromoteMeetingRequest(
            targetSpaceID: matched?.id ?? selectedID,
            targetSpaceSlug: matched?.slug,
            stripRawAudio: draft.stripRawAudio,
            redactSpeakers: draft.redactSpeakers,
            includeVoiceprintMatches: draft.includeVoiceprintMatches,
            note: trimmedNote.isEmpty ? nil : trimmedNote
        )
    }

    public static func promotionSpaceOptions(from spaces: [SpaceSummary]) -> [TonePromotionSpaceOption] {
        spaces
            .filter { !$0.slug.lowercased().hasPrefix("personal") }
            .map { TonePromotionSpaceOption(id: $0.id, slug: $0.slug, name: $0.name) }
    }

    /// Resolves the preferred capture target space (real UUID `id` + `slug`) from the active space
    /// or available workspace spaces, avoiding non-UUID slug/placeholder fallbacks.
    public static func preferredCaptureSpace(
        activeSpace: SpaceSummary?,
        availableSpaces: [SpaceSummary]
    ) -> SpaceSummary? {
        if let activeSpace, CaptureSessionSyncClient.validUUID(activeSpace.id) != nil {
            return activeSpace
        }
        if let personal = availableSpaces.first(where: {
            $0.slug.lowercased().hasPrefix("personal") && CaptureSessionSyncClient.validUUID($0.id) != nil
        }) {
            return personal
        }
        if let firstUUIDSpace = availableSpaces.first(where: { CaptureSessionSyncClient.validUUID($0.id) != nil }) {
            return firstUUIDSpace
        }
        return activeSpace ?? availableSpaces.first
    }
}

/// `@MainActor` UI controller coordinating live ``VoiceCaptureEngine`` state, throttled Live Activity
/// synchronization, full-screen cockpit presentation, offline segment sync, and explicit promotion.
@Observable
@MainActor
public final class VoiceCaptureShellController {
    public var snapshot: VoiceCaptureSnapshot = VoiceCaptureSnapshot()
    public var isPanelExpanded: Bool = false
    public var isCockpitPresented: Bool = false
    public var pendingPromotion: PendingMeetingPromotionContext?
    public var promotionDraft: ToneMeetingPromotionDraft = ToneMeetingPromotionDraft()
    public var isPromoting: Bool = false
    public var promotionError: HumanError?
    public var statusFeedbackMessage: String?

    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var lastSyncedLiveState: FDBVoiceCaptureLiveState?
    @ObservationIgnored private var hasSyncedLiveStateOnce: Bool = false

    public init() {}

    public var isActiveOrHasPendingWork: Bool {
        snapshot.state != .idle || snapshot.pendingUploadCount > 0 || snapshot.lastError != nil
    }

    public func refresh(
        for serverID: String,
        workspaceName: String = "",
        using container: AppContainer
    ) async {
        let engine = container.voiceCaptureEngine(for: serverID)
        snapshot = await engine.snapshot()
        await syncLiveActivity(serverID: serverID, workspaceName: workspaceName, force: false, using: container)
        updatePollingLoop(for: serverID, workspaceName: workspaceName, using: container)
    }

    public func startRecording(
        server: ServerProfile,
        activeSpace: SpaceSummary?,
        availableSpaces: [SpaceSummary],
        using container: AppContainer
    ) async {
        let targetSpace = VoiceCaptureToneBridge.preferredCaptureSpace(
            activeSpace: activeSpace,
            availableSpaces: availableSpaces
        )
        await startRecording(
            server: server,
            preferredSpaceID: CaptureSessionSyncClient.validUUID(targetSpace?.id),
            preferredSpaceSlug: targetSpace?.slug,
            using: container
        )
    }

    public func startRecording(
        server: ServerProfile,
        preferredSpaceID: String? = nil,
        preferredSpaceSlug: String? = nil,
        using container: AppContainer
    ) async {
        statusFeedbackMessage = nil
        let engine = container.voiceCaptureEngine(for: server.id)
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        do {
            snapshot = try await engine.startSession(
                endpoint: endpoint,
                spaceID: preferredSpaceID,
                spaceSlug: preferredSpaceSlug,
                deviceID: container.deviceName,
                title: nil
            )
            isPanelExpanded = true
            await syncLiveActivity(serverID: server.id, workspaceName: server.name, force: true, using: container)
            updatePollingLoop(for: server.id, workspaceName: server.name, using: container)
        } catch {
            snapshot = await engine.snapshot()
            isPanelExpanded = true
            await syncLiveActivity(serverID: server.id, workspaceName: server.name, force: true, using: container)
        }
    }

    public func resumeRecording(server: ServerProfile, using container: AppContainer) async {
        let engine = container.voiceCaptureEngine(for: server.id)
        try? await engine.resumeAfterInterruption()
        snapshot = await engine.snapshot()
        await syncLiveActivity(serverID: server.id, workspaceName: server.name, force: true, using: container)
        updatePollingLoop(for: server.id, workspaceName: server.name, using: container)
    }

    public func retryPendingUploads(server: ServerProfile, using container: AppContainer) async {
        let engine = container.voiceCaptureEngine(for: server.id)
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        if let summary = try? await engine.flushPendingUploads(endpoint: endpoint) {
            if summary.remainingCount == 0 {
                statusFeedbackMessage = "待传录音分片已全部同步"
            }
        }
        snapshot = await engine.snapshot()
        await syncLiveActivity(serverID: server.id, workspaceName: server.name, force: true, using: container)
    }

    public func stopAndFinalize(
        server: ServerProfile,
        availableSpaces: [SpaceSummary],
        using container: AppContainer
    ) async {
        let engine = container.voiceCaptureEngine(for: server.id)
        do {
            let result = try await engine.finalizeSession(autoTranscribe: true)
            snapshot = await engine.snapshot()
            await syncLiveActivity(serverID: server.id, workspaceName: server.name, force: true, using: container)
            updatePollingLoop(for: server.id, workspaceName: server.name, using: container)

            let teamOptions = VoiceCaptureToneBridge.promotionSpaceOptions(from: availableSpaces)
            if let remoteMeetingID = result.remoteSession?.meetingID,
               !remoteMeetingID.isEmpty,
               !teamOptions.isEmpty {
                promotionDraft = ToneMeetingPromotionDraft(selectedSpaceID: teamOptions.first?.id)
                promotionError = nil
                pendingPromotion = PendingMeetingPromotionContext(
                    meetingID: remoteMeetingID,
                    meetingTitle: "个人录音纪要",
                    targetSpaces: teamOptions
                )
            } else if result.remainingPendingUploads > 0 {
                statusFeedbackMessage = "录音已安全保存在本地，联网后将自动同步"
            } else {
                statusFeedbackMessage = "录音已保存并提交整理"
            }
        } catch {
            snapshot = await engine.snapshot()
            await syncLiveActivity(serverID: server.id, workspaceName: server.name, force: true, using: container)
            updatePollingLoop(for: server.id, workspaceName: server.name, using: container)
        }
    }

    public func confirmPromotion(server: ServerProfile, using container: AppContainer) async {
        guard let context = pendingPromotion, !isPromoting else { return }
        guard let request = VoiceCaptureToneBridge.promotionRequest(
            from: promotionDraft,
            spaces: context.targetSpaces
        ) else {
            return
        }

        isPromoting = true
        promotionError = nil
        let engine = container.voiceCaptureEngine(for: server.id)
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)

        do {
            _ = try await engine.promoteMeeting(
                endpoint: endpoint,
                meetingID: context.meetingID,
                request: request
            )
            isPromoting = false
            pendingPromotion = nil
            statusFeedbackMessage = "已生成副本并分享到所选团队空间"
        } catch {
            isPromoting = false
            promotionError = HumanError.present(anyError: error)
        }
    }

    public func dismissPromotion() {
        guard !isPromoting else { return }
        pendingPromotion = nil
        promotionError = nil
    }

    public func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    private func syncLiveActivity(
        serverID: String,
        workspaceName: String,
        force: Bool,
        using container: AppContainer
    ) async {
        let liveState = VoiceCaptureToneBridge.liveActivityState(
            from: snapshot,
            workspaceName: workspaceName
        )
        if !force && hasSyncedLiveStateOnce && liveState == lastSyncedLiveState {
            return
        }
        hasSyncedLiveStateOnce = true
        lastSyncedLiveState = liveState
        await container.liveActivityController.syncVoiceCaptureActivity(
            serverID: serverID,
            workspaceName: workspaceName,
            state: liveState
        )
    }

    private func updatePollingLoop(
        for serverID: String,
        workspaceName: String,
        using container: AppContainer
    ) {
        let shouldPoll = snapshot.state == .recording
            || snapshot.state == .reconnecting
            || snapshot.state == .finalizing
        if !shouldPoll {
            stopPolling()
            return
        }
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { break }
                let engine = container.voiceCaptureEngine(for: serverID)
                let latest = await engine.snapshot()
                self.snapshot = latest
                await self.syncLiveActivity(
                    serverID: serverID,
                    workspaceName: workspaceName,
                    force: false,
                    using: container
                )
                if latest.state != .recording && latest.state != .reconnecting && latest.state != .finalizing {
                    self.stopPolling()
                    break
                }
            }
        }
    }
}
