import FDBCore
import Foundation
import Observation

/// Dictation phase for the inline Bot composer bar (C15).
public enum BotDictationPhase: String, Sendable, Equatable {
    case idle
    case listening
    case error
}

/// ViewModel coordinating named Bots, group-chat channels, duty triggers,
/// `@mention`/`@all` autocomplete, streaming thinking/tool-call chains,
/// inline HITL approvals, AI Gateway model/effort switching (P1-3),
/// 4-tier notification preferences, `clientNonce` idempotency, pasted memory isolation,
/// and monotonic-generation dictation (C15).
@Observable
@MainActor
public final class BotsViewModel {
    public let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let sseClient: (any FDBSSEClientProtocol)?
    private let onSessionExpired: (@MainActor () -> Void)?
    private let onOpenDeepLink: (@MainActor (String) -> Void)?

    public var spaces: [SpaceSummary] = []
    public var selectedSpaceID: String?
    public var bots: [FDBCore.BotSummary] = []
    public var triggers: [BotTriggerSummary] = []
    public var threads: [BotThreadSummary] = []
    public var selectedThreadID: String?
    public var messages: [BotThreadMessage] = []
    public var pendingApprovals: [ApprovalItem] = []

    // C15 4-tier notification controls, filtering, pasted isolation & dictation
    public var filter: BotListFilter = .all
    public var notificationTierByBotID: [String: BotNotificationTier] = [:]
    public var isComposerFromPaste: Bool = false
    public var dictationPhase: BotDictationPhase = .idle
    public private(set) var dictationGeneration: UInt64 = 0
    public var feedbackBanner: String?

    // Model & Reasoning Effort Switcher (GET /api/v1/gateway/models)
    public var availableModels: [GatewayModelEntry] = []
    public var selectedModelID: String?
    public var selectedEffort: BotReasoningEffort = .medium

    // Composer & @mention autocomplete
    public var composerText: String = "" {
        didSet {
            activeMentionCandidates = BotMentionParser.autocompleteCandidates(
                for: composerText,
                bots: bots
            )
        }
    }
    public private(set) var activeMentionCandidates: [BotMentionCandidate] = []

    // Streaming thinking, tool calls, attention badges & inline HITL approvals
    public var streamingState: BotStreamingStateMachine = BotStreamingStateMachine()

    public var isLoading: Bool = false
    public var isLoadingMessages: Bool = false
    public var isSending: Bool = false
    public var isRunningTriggerID: String?
    public var error: HumanError?

    @ObservationIgnored private var sseTask: Task<Void, Never>?
    @ObservationIgnored private var lastRev: Int64 = 0
    @ObservationIgnored private var sentClientNonces: Set<String> = []
    @ObservationIgnored private var dictationBaseDraft: String = ""
    @ObservationIgnored private var dictationSegment: String = ""

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        sseClient: (any FDBSSEClientProtocol)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.sseClient = sseClient
        self.onSessionExpired = onSessionExpired
        self.onOpenDeepLink = onOpenDeepLink
    }

    // MARK: - Derived Properties

    public var selectedSpace: SpaceSummary? {
        guard let selectedSpaceID else { return spaces.first }
        return spaces.first { $0.id == selectedSpaceID || $0.slug == selectedSpaceID }
    }

    public var selectedThread: BotThreadSummary? {
        guard let selectedThreadID else { return nil }
        return threads.first { $0.id == selectedThreadID }
    }

    public var selectedModel: GatewayModelEntry? {
        if let selectedModelID,
           let matched = availableModels.first(where: { $0.id == selectedModelID }) {
            return matched
        }
        return availableModels.first(where: \.isDefault) ?? availableModels.first
    }

    /// Supported reasoning effort levels for the currently selected model.
    public var supportedEffortsForSelectedModel: [BotReasoningEffort] {
        guard let model = selectedModel, model.capabilities.thinking else {
            return []
        }
        let parsed = model.supportedEffortLevels.compactMap { BotReasoningEffort.fromWire($0) }
        return parsed.isEmpty ? [.low, .medium, .high] : parsed
    }

    public var isThinkingEffortSupported: Bool {
        !supportedEffortsForSelectedModel.isEmpty
    }

    public var knownBotSlugs: Set<String> {
        Set(bots.map { $0.slug.lowercased() })
    }

    public var pendingApprovalCount: Int {
        pendingApprovals.filter { $0.status == .pending }.count
    }

    /// Strict badge count: counts ONLY `Needs you` items (pending approvals).
    /// Non-`needsYou` notification tiers (`.completed`, `.passive`, `.muted`) never inflate the badge.
    public var needsYouBadgeCount: Int {
        pendingApprovalCount
    }

    public var filteredBots: [FDBCore.BotSummary] {
        switch filter {
        case .all:
            return bots
        case .needsYou:
            return bots.filter { bot in
                notificationTier(for: bot.id) == .needsYou
                    || streamingState.runningBotIDs.contains(bot.id)
            }
        case .groups:
            let groupBotIDs = Set(
                threads
                    .filter { $0.participantBotIDs.count > 1 }
                    .flatMap(\.participantBotIDs)
            )
            return bots.filter { groupBotIDs.contains($0.id) }
        }
    }

    public func bot(for botID: String?) -> FDBCore.BotSummary? {
        guard let botID else { return nil }
        return bots.first { $0.id == botID }
    }

    public func triggers(for botID: String) -> [BotTriggerSummary] {
        triggers.filter { $0.botID == botID }
    }

    public func notificationTier(for botID: String) -> BotNotificationTier {
        notificationTierByBotID[botID] ?? .needsYou
    }

    public func setNotificationTier(_ tier: BotNotificationTier, for botID: String) {
        notificationTierByBotID[botID] = tier
        if let matched = bots.first(where: { $0.id == botID }) {
            feedbackBanner = "\(matched.name) 通知已设为「\(tier.displayTitle)」"
        }
    }

    // MARK: - Bootstrap & Deep Link Landing

    public func loadInitial(
        initialSpaceID: String? = nil,
        initialThreadID: String? = nil,
        initialBotID: String? = nil
    ) async {
        isLoading = true
        error = nil
        defer { isLoading = false }

        do {
            async let spacesTask = apiClient.listSpaces(endpoint: endpoint)
            async let modelsTask = fetchGatewayModelsSafely()
            async let approvalsTask = fetchPendingApprovalsSafely()

            let loadedSpaces = try await spacesTask
            spaces = loadedSpaces
            let loadedModels = await modelsTask
            applyLoadedModels(loadedModels)
            pendingApprovals = await approvalsTask

            let resolvedSpace = resolveTargetSpace(preferred: initialSpaceID, from: loadedSpaces)
            selectedSpaceID = resolvedSpace?.id

            if let spaceID = selectedSpaceID {
                try await loadSpaceBotsAndThreads(spaceID: spaceID)
            }

            applyDeepLinkSelection(threadID: initialThreadID, botID: initialBotID)
            if let threadID = selectedThreadID {
                await loadMessages(for: threadID)
            }
            connectEventStream()
        } catch {
            handleError(error)
        }
    }

    public func selectSpace(_ spaceID: String) async {
        guard spaceID != selectedSpaceID else { return }
        selectedSpaceID = spaceID
        selectedThreadID = nil
        messages = []
        streamingState.resetForThreadSwitch(to: nil)
        isLoading = true
        error = nil
        defer { isLoading = false }

        do {
            try await loadSpaceBotsAndThreads(spaceID: spaceID)
            connectEventStream()
        } catch {
            handleError(error)
        }
    }

    public func selectThread(_ threadID: String) async {
        selectedThreadID = threadID
        streamingState.resetForThreadSwitch(to: threadID)
        await loadMessages(for: threadID)
    }

    public func loadMessages(for threadID: String) async {
        guard let spaceID = selectedSpaceID else { return }
        isLoadingMessages = true
        error = nil
        defer { isLoadingMessages = false }

        do {
            let loaded = try await apiClient.listBotThreadMessages(
                endpoint: endpoint,
                spaceID: spaceID,
                threadID: threadID,
                sinceRev: nil
            )
            messages = loaded.sorted { $0.rev < $1.rev }
            lastRev = messages.last?.rev ?? 0
            streamingState.clearStreamingBuffers()
            syncInlineApprovalsForActiveThread(threadID: threadID)
        } catch {
            handleError(error)
        }
    }

    // MARK: - Channel Creation & Messaging

    public func createThread(title: String, participantBotIDs: [String]) async {
        guard let spaceID = selectedSpaceID else { return }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        error = nil
        do {
            let created = try await apiClient.createBotThread(
                endpoint: endpoint,
                spaceID: spaceID,
                request: CreateBotThreadRequest(
                    title: trimmed,
                    participantBotIDs: participantBotIDs.isEmpty ? bots.map(\.id) : participantBotIDs
                )
            )
            threads.insert(created, at: 0)
            await selectThread(created.id)
        } catch {
            handleError(error)
        }
    }

    public func insertMentionCandidate(_ candidate: BotMentionCandidate) {
        composerText = BotMentionParser.applyCandidate(candidate, to: composerText)
    }

    @discardableResult
    public func sendMessage(
        clientNonce: String? = nil,
        isPasted: Bool? = nil
    ) async -> Bool {
        guard let spaceID = selectedSpaceID,
              let threadID = selectedThreadID else {
            return false
        }
        let content = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty, !isSending else { return false }

        let resolvedNonce = clientNonce ?? UUID().uuidString
        guard !sentClientNonces.contains(resolvedNonce) else { return false }

        sentClientNonces.insert(resolvedNonce)
        let wasPasted = isPasted ?? isComposerFromPaste
        isSending = true
        error = nil
        defer { isSending = false }

        let effortWire: String? = isThinkingEffortSupported ? selectedEffort.rawValue : nil
        let request = PostBotThreadMessageRequest(
            content: content,
            reasoningEffort: effortWire,
            model: selectedModel?.id
        )

        do {
            composerText = ""
            isComposerFromPaste = false
            let response = try await apiClient.postBotThreadMessage(
                endpoint: endpoint,
                spaceID: spaceID,
                threadID: threadID,
                request: request
            )
            appendUniqueMessages(
                [response.userMessage]
                    + response.dispatchedBotReplies
                    + (response.summaryMessage.map { [$0] } ?? [])
            )
            lastRev = max(lastRev, response.rev)
            streamingState.clearStreamingBuffers()
            return true
        } catch {
            sentClientNonces.remove(resolvedNonce)
            composerText = content
            isComposerFromPaste = wasPasted
            handleError(error)
            return false
        }
    }

    // MARK: - Inline Dictation (Monotonic Generation Guard · C15)

    /// Starts a new dictation generation so late callbacks from cancelled sessions are ignored,
    /// while preserving any existing draft text for `X` undo restoration.
    @discardableResult
    public func beginDictation() -> UInt64 {
        dictationGeneration &+= 1
        dictationBaseDraft = composerText
        dictationSegment = ""
        dictationPhase = .listening
        return dictationGeneration
    }

    public func applyDictationResult(_ transcript: String, generation: UInt64, isFinal: Bool) {
        guard generation == dictationGeneration else { return }
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            dictationSegment = trimmed
            composerText = Self.joinDictationDraft(base: dictationBaseDraft, segment: trimmed)
            isComposerFromPaste = false
        }
        if isFinal {
            dictationBaseDraft = composerText
            dictationSegment = ""
            dictationPhase = .idle
        }
    }

    public func confirmDictation() {
        dictationBaseDraft = composerText
        dictationSegment = ""
        dictationPhase = .idle
    }

    public func cancelDictation() {
        dictationGeneration &+= 1
        composerText = dictationBaseDraft
        dictationSegment = ""
        dictationPhase = .idle
    }

    private static func joinDictationDraft(base: String, segment: String) -> String {
        guard !base.isEmpty else { return segment }
        if let last = base.last, !last.isWhitespace,
           let first = segment.first, last.isASCII, first.isASCII {
            return base + " " + segment
        }
        return base + segment
    }

    // MARK: - Model & Reasoning Effort Switching

    public func selectModel(_ modelID: String) {
        guard let target = availableModels.first(where: { $0.id == modelID }) else {
            return
        }
        selectedModelID = target.id

        if target.capabilities.thinking {
            let allowed = target.supportedEffortLevels.compactMap { BotReasoningEffort.fromWire($0) }
            if !allowed.isEmpty && !allowed.contains(selectedEffort) {
                if let defaultEffort = BotReasoningEffort.fromWire(target.defaultEffort),
                   allowed.contains(defaultEffort) {
                    selectedEffort = defaultEffort
                } else if let firstAllowed = allowed.first {
                    selectedEffort = firstAllowed
                }
            } else if let defaultEffort = BotReasoningEffort.fromWire(target.defaultEffort),
                      allowed.isEmpty {
                selectedEffort = defaultEffort
            }
        }
    }

    public func selectEffort(_ effort: BotReasoningEffort) {
        guard supportedEffortsForSelectedModel.contains(effort) else { return }
        selectedEffort = effort
    }

    // MARK: - Inline HITL Approval Actions

    public func decideInlineApproval(
        approvalID: String,
        approved: Bool,
        note: String? = nil
    ) async {
        streamingState.markApprovalSubmitting(approvalID, submitting: true)
        error = nil
        let decisionValue: ApprovalDecisionAction = approved ? .approve : .reject
        let idempotencyKey = "ios-bot-hitl-\(approvalID)-\(decisionValue.rawValue)"

        do {
            let response = try await apiClient.decideApproval(
                endpoint: endpoint,
                approvalID: approvalID,
                decision: ApprovalDecision(decision: decisionValue, note: note),
                idempotencyKey: idempotencyKey
            )
            let resolvedStatus = response.status ?? (approved ? .approved : .rejected)
            streamingState.applyApprovalDecision(approvalID, status: resolvedStatus, note: note)
            pendingApprovals.removeAll { $0.id == approvalID }
            feedbackBanner = approved ? "已批准执行" : "已拒绝该请求"
        } catch {
            streamingState.markApprovalSubmitting(approvalID, submitting: false)
            handleError(error)
        }
    }

    public func openPendingApprovalsInbox() {
        onOpenDeepLink?("fdb://approvals")
    }

    public func openApprovalDeepLink(_ approvalID: String) {
        onOpenDeepLink?("fdb://approvals/\(approvalID)")
    }

    // MARK: - Duty Triggers

    public func runDutyTrigger(_ trigger: BotTriggerSummary) async {
        guard let spaceID = selectedSpaceID, isRunningTriggerID == nil else { return }
        isRunningTriggerID = trigger.id
        error = nil
        defer { isRunningTriggerID = nil }

        do {
            let response = try await apiClient.runBotTrigger(
                endpoint: endpoint,
                spaceID: spaceID,
                triggerID: trigger.id,
                request: RunBotTriggerRequest()
            )
            if let idx = triggers.firstIndex(where: { $0.id == trigger.id }) {
                triggers[idx] = response.trigger
            }
            if let targetThreadID = response.run.threadID ?? trigger.threadID {
                if targetThreadID == selectedThreadID {
                    appendUniqueMessages(response.postedMessages)
                } else {
                    await selectThread(targetThreadID)
                }
            }
        } catch {
            handleError(error)
        }
    }

    // MARK: - SSE Realtime Stream

    public func connectEventStream() {
        disconnectEventStream()
        guard let sseClient, let spaceID = selectedSpaceID else { return }
        let revCursor = lastRev > 0 ? lastRev : nil
        let targetEndpoint = endpoint

        sseTask = Task { [weak self] in
            let stream = sseClient.streamSystemEvents(
                endpoint: targetEndpoint,
                sinceRev: revCursor,
                spaceID: spaceID
            )
            do {
                for try await frame in stream {
                    if Task.isCancelled { break }
                    if let event = BotRealtimeEvent.parse(frame: frame) {
                        self?.handleRealtimeEvent(event)
                    }
                }
            } catch {
                // Non-fatal background stream disconnect; user can pull-to-refresh or send to resync.
            }
        }
    }

    public func disconnectEventStream() {
        sseTask?.cancel()
        sseTask = nil
    }

    public func handleRealtimeEvent(_ event: BotRealtimeEvent) {
        streamingState.apply(event, activeThreadID: selectedThreadID)
    }

    // MARK: - Private Helpers

    private func loadSpaceBotsAndThreads(spaceID: String) async throws {
        async let botsTask = apiClient.listBots(endpoint: endpoint, spaceID: spaceID)
        async let threadsTask = apiClient.listBotThreads(endpoint: endpoint, spaceID: spaceID)
        async let triggersTask = apiClient.listSpaceBotTriggers(endpoint: endpoint, spaceID: spaceID)

        bots = try await botsTask
        threads = try await threadsTask
        triggers = (try? await triggersTask) ?? []
    }

    private func fetchGatewayModelsSafely() async -> [GatewayModelEntry] {
        (try? await apiClient.listGatewayModels(endpoint: endpoint)) ?? []
    }

    private func fetchPendingApprovalsSafely() async -> [ApprovalItem] {
        (try? await apiClient.listApprovals(
            endpoint: endpoint,
            status: "pending",
            spaceSlug: selectedSpace?.slug,
            limit: 20,
            offset: nil
        )) ?? []
    }

    private func applyLoadedModels(_ loaded: [GatewayModelEntry]) {
        availableModels = loaded
        guard !loaded.isEmpty else { return }
        if selectedModelID == nil || !loaded.contains(where: { $0.id == selectedModelID }) {
            let preferred = loaded.first(where: \.isDefault) ?? loaded[0]
            selectModel(preferred.id)
        }
    }

    private func resolveTargetSpace(preferred: String?, from loaded: [SpaceSummary]) -> SpaceSummary? {
        if let preferred = preferred?.trimmingCharacters(in: .whitespacesAndNewlines), !preferred.isEmpty {
            if let matched = loaded.first(where: { $0.id == preferred || $0.slug == preferred }) {
                return matched
            }
        }
        return loaded.first
    }

    private func applyDeepLinkSelection(threadID: String?, botID: String?) {
        if let threadID = threadID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !threadID.isEmpty,
           threads.contains(where: { $0.id == threadID }) {
            selectedThreadID = threadID
            return
        }
        if let botID = botID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !botID.isEmpty,
           let matchedThread = threads.first(where: { $0.participantBotIDs.contains(botID) }) {
            selectedThreadID = matchedThread.id
        }
    }

    private func syncInlineApprovalsForActiveThread(threadID: String) {
        let cards = pendingApprovals
            .filter { $0.status == .pending }
            .prefix(3)
            .map { item in
                BotInlineApprovalCardState(
                    approvalID: item.id,
                    threadID: threadID,
                    title: item.title,
                    summary: item.contextSummary,
                    riskLevel: item.riskLevel.rawValue,
                    status: item.status
                )
            }
        streamingState.seedInlineApprovals(Array(cards))
    }

    private func appendUniqueMessages(_ incoming: [BotThreadMessage]) {
        var existingIDs = Set(messages.map(\.id))
        for msg in incoming where !existingIDs.contains(msg.id) {
            existingIDs.insert(msg.id)
            messages.append(msg)
        }
        messages.sort { $0.rev < $1.rev }
    }

    private func handleError(_ rawError: any Error) {
        let presented = HumanError.present(anyError: rawError)
        if presented.recoveryAction == .signInAgain {
            onSessionExpired?()
            return
        }
        error = presented
    }
}
