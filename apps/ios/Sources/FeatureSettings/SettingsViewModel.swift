import FDBCore
import Foundation

@Observable
@MainActor
public final class SettingsViewModel {
    public var activeServer: ServerProfile?
    public var servers: [ServerProfile] = []
    public var themeMode: ThemeMode = .system
    public var sessions: [SessionInfo] = []
    public var serverVersion: String = ""
    public let appVersion: String
    public let apiVersion: String
    public var diagnosticSummary: String = ""

    public var isLoadingSessions: Bool = false
    public private(set) var revokingSessionIDs: Set<String> = []
    public var isShowingLogoutConfirmation: Bool = false
    public var pendingOfflineDraftCount: Int = 0
    public var pendingVoiceSegmentCount: Int = 0
    public var isLoggingOut: Bool = false

    public var hasUnsyncedDataBeforeLogout: Bool {
        pendingOfflineDraftCount > 0 || pendingVoiceSegmentCount > 0
    }

    public var logoutUnsyncedWarningTitle: String? {
        switch (pendingOfflineDraftCount > 0, pendingVoiceSegmentCount > 0) {
        case (true, true):
            return "尚有 \(pendingOfflineDraftCount) 项离线草稿与 \(pendingVoiceSegmentCount) 段录音分片未同步"
        case (false, true):
            return "尚有 \(pendingVoiceSegmentCount) 段录音分片未同步"
        case (true, false):
            return "尚有 \(pendingOfflineDraftCount) 项离线待发送内容未同步"
        case (false, false):
            return nil
        }
    }

    public var logoutUnsyncedWarningMessage: String? {
        switch (pendingOfflineDraftCount > 0, pendingVoiceSegmentCount > 0) {
        case (true, true):
            return "继续退出将永久清除这些尚未同步的离线草稿与录音分片，建议联网同步后再退出。"
        case (false, true):
            return "继续退出将永久清除本机尚未上传的录音分片，建议联网同步后再退出。"
        case (true, false):
            return "继续退出将永久丢弃这些尚未同步的离线草稿，建议联网同步后再退出。"
        case (false, false):
            return nil
        }
    }
    public var feedbackMessage: String?
    public var error: HumanError?

    // Diagnostics & Telemetry preferences (ADR-0009, strictly opt-in before load())
    public var diagnosticsPreferences: DiagnosticsPreferencesSnapshot?
    public var crashReportingEnabled: Bool = false
    public var telemetryEnabled: Bool = false
    public var installIDPreview: String = ""

    // Help & Feedback form state (L0 <= 4 fields)
    public var feedbackCategory: FeedbackCategory = .bug
    public var feedbackDescription: String = ""
    public var feedbackContact: String = ""
    public var feedbackIncludeDiagnostics: Bool = true
    public var isSubmittingFeedback: Bool = false
    public var lastFeedbackTicketCode: String?

    /// Calm L0 domain label without raw protocol/port syntax.
    public var activeServerHostDisplay: String {
        let raw = activeServer?.baseURL ?? endpoint.baseURL
        if let host = URLComponents(string: raw)?.host?.lowercased(), !host.isEmpty {
            return host
        }
        return raw
    }

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let credentialVault: any CredentialVaultProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let themePreferenceStore: any ThemePreferenceStoreProtocol
    private let diagnosticsService: (any DiagnosticsServiceProtocol)?
    private let onThemeModeChanged: (@MainActor (ThemeMode) -> Void)?
    private let onServerSwitched: (@MainActor (ServerProfile) -> Void)?
    private let onAddServerRequested: (@MainActor () -> Void)?
    private let onLoggedOut: (@MainActor () -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?
    private let pendingVoiceSegmentsCount: (@MainActor () async -> Int)?

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        credentialVault: any CredentialVaultProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        themePreferenceStore: any ThemePreferenceStoreProtocol,
        diagnosticsService: (any DiagnosticsServiceProtocol)? = nil,
        appVersion: String = "0.1.0",
        apiVersion: String = "v1",
        onThemeModeChanged: (@MainActor (ThemeMode) -> Void)? = nil,
        onServerSwitched: (@MainActor (ServerProfile) -> Void)? = nil,
        onAddServerRequested: (@MainActor () -> Void)? = nil,
        onLoggedOut: (@MainActor () -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil,
        pendingVoiceSegmentsCount: (@MainActor () async -> Int)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.credentialVault = credentialVault
        self.offlineCacheStore = offlineCacheStore
        self.themePreferenceStore = themePreferenceStore
        self.diagnosticsService = diagnosticsService
        self.appVersion = appVersion
        self.apiVersion = apiVersion
        self.onThemeModeChanged = onThemeModeChanged
        self.onServerSwitched = onServerSwitched
        self.onAddServerRequested = onAddServerRequested
        self.onLoggedOut = onLoggedOut
        self.onSessionExpired = onSessionExpired
        self.pendingVoiceSegmentsCount = pendingVoiceSegmentsCount
    }

    public func load() async {
        isLoadingSessions = true
        error = nil

        themeMode = await themePreferenceStore.loadThemeMode()
        if let prefs = await diagnosticsService?.loadPreferences() {
            applyDiagnosticsPreferences(prefs)
        }

        let storedServers = (try? await offlineCacheStore.listServerProfiles()) ?? []
        let fallbackName = URLComponents(string: endpoint.baseURL)?.host?.lowercased() ?? "当前工作区"
        let active = (try? await offlineCacheStore.getActiveServerProfile())
            ?? storedServers.first { $0.id == endpoint.serverID }
            ?? ServerProfile(
                id: endpoint.serverID,
                name: fallbackName,
                baseURL: endpoint.baseURL,
                isActive: true
            )

        var resolvedVersion = active.serverVersion?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if resolvedVersion.isEmpty {
            if let caps = try? await apiClient.fetchCapabilities(baseURL: endpoint.baseURL, ifNoneMatch: nil).value {
                resolvedVersion = caps.serverVersion
            }
        }

        activeServer = active
        servers = storedServers
        serverVersion = resolvedVersion
        diagnosticSummary = Self.buildDiagnosticSummary(
            appVersion: appVersion,
            serverVersion: resolvedVersion,
            apiVersion: apiVersion,
            serverID: endpoint.serverID,
            baseURL: endpoint.baseURL
        )

        do {
            let fetchedSessions = try await apiClient.listAuthSessions(endpoint: endpoint)
            sessions = fetchedSessions
            isLoadingSessions = false
            error = nil
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoadingSessions = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func selectThemeMode(_ mode: ThemeMode) async {
        await themePreferenceStore.saveThemeMode(mode)
        themeMode = mode
        onThemeModeChanged?(mode)
    }

    public func switchServer(_ serverID: String) async {
        guard serverID != endpoint.serverID else { return }
        do {
            try await offlineCacheStore.setActiveServer(serverID: serverID)
            let updatedList = try await offlineCacheStore.listServerProfiles()
            servers = updatedList
            if let target = updatedList.first(where: { $0.id == serverID }) {
                activeServer = target
                onServerSwitched?(target)
            }
        } catch {
            self.error = HumanError.present(anyError: error)
        }
    }

    public func requestAddServer() {
        onAddServerRequested?()
    }

    public func revokeSession(_ sessionID: String) async {
        guard !revokingSessionIDs.contains(sessionID) else { return }
        revokingSessionIDs.insert(sessionID)
        defer { revokingSessionIDs.remove(sessionID) }

        do {
            _ = try await apiClient.revokeAuthSession(endpoint: endpoint, sessionID: sessionID)
            sessions.removeAll { $0.id == sessionID }
            feedbackMessage = "已下线该登录设备"
            error = nil
        } catch {
            let presented = HumanError.present(anyError: error)
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    /// Inspects pending local outbox drafts and unsynced voice recording segments before presenting
    /// a two-step destructive logout confirmation sheet.
    public func requestLogout() async {
        guard !isLoggingOut else { return }
        let pending = (try? await offlineCacheStore.listPendingOutboxMutations(for: endpoint.serverID)) ?? []
        let voiceSegments = max(0, await pendingVoiceSegmentsCount?() ?? 0)
        pendingOfflineDraftCount = pending.count
        pendingVoiceSegmentCount = voiceSegments
        isShowingLogoutConfirmation = true
    }

    public func cancelLogout() {
        isShowingLogoutConfirmation = false
    }

    public func confirmLogout() async {
        isShowingLogoutConfirmation = false
        await logout()
    }

    public func logout() async {
        guard !isLoggingOut else { return }
        isShowingLogoutConfirmation = false
        isLoggingOut = true
        error = nil

        // Best-effort remote logout; always wipe local Keychain & per-server SQLite WAL cache cleanly.
        _ = try? await apiClient.logout(endpoint: endpoint)
        try? await credentialVault.clearServer(endpoint.serverID)
        try? await offlineCacheStore.clearServerCache(serverID: endpoint.serverID)
        try? await offlineCacheStore.removeServerProfile(serverID: endpoint.serverID)

        pendingOfflineDraftCount = 0
        pendingVoiceSegmentCount = 0
        isLoggingOut = false
        onLoggedOut?()
    }

    public func clearError() {
        error = nil
    }

    public func clearFeedback() {
        feedbackMessage = nil
    }

    public func setCrashReportingEnabled(_ enabled: Bool) async {
        crashReportingEnabled = enabled
        if let updated = await diagnosticsService?.setCrashReportingEnabled(enabled) {
            applyDiagnosticsPreferences(updated)
        }
    }

    public func setTelemetryEnabled(_ enabled: Bool) async {
        telemetryEnabled = enabled
        if let updated = await diagnosticsService?.setTelemetryEnabled(enabled) {
            applyDiagnosticsPreferences(updated)
        }
    }

    public func resetAnonymousInstallID() async {
        guard let updated = await diagnosticsService?.resetInstallID() else { return }
        applyDiagnosticsPreferences(updated)
        feedbackMessage = "已重置匿名标识"
    }

    public func submitFeedback() async {
        guard !isSubmittingFeedback else { return }
        let trimmed = feedbackDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            error = HumanError(
                title: "请填写问题描述",
                message: "简要描述您遇到的问题或建议后再提交。",
                recoveryAction: .fixInput,
                diagnostic: "empty_feedback_description"
            )
            return
        }
        guard let diagnosticsService else {
            error = HumanError(
                title: "暂无法提交反馈",
                message: "诊断服务尚未就绪，请稍后重试。",
                recoveryAction: .retry,
                diagnostic: "diagnostics_service_missing"
            )
            return
        }

        isSubmittingFeedback = true
        error = nil
        let submission = FeedbackSubmission(
            category: feedbackCategory,
            description: trimmed,
            contact: feedbackContact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? nil
                : feedbackContact.trimmingCharacters(in: .whitespacesAndNewlines),
            includeDiagnostics: feedbackIncludeDiagnostics,
            diagnosticsSummary: feedbackIncludeDiagnostics ? diagnosticSummary : nil
        )

        do {
            let receipt = try await diagnosticsService.submitFeedback(submission)
            isSubmittingFeedback = false
            lastFeedbackTicketCode = receipt.ticketCode
            feedbackDescription = ""
            feedbackMessage = "反馈已收到，工单编号：\(receipt.ticketCode)"
            error = nil
        } catch {
            isSubmittingFeedback = false
            self.error = HumanError.present(anyError: error)
        }
    }

    private func applyDiagnosticsPreferences(_ prefs: DiagnosticsPreferencesSnapshot) {
        diagnosticsPreferences = prefs
        crashReportingEnabled = prefs.crashReportingEnabled
        telemetryEnabled = prefs.telemetryEnabled
        installIDPreview = String(prefs.installID.prefix(8))
    }

    private static func buildDiagnosticSummary(
        appVersion: String,
        serverVersion: String,
        apiVersion: String,
        serverID: String,
        baseURL: String
    ) -> String {
        let resolvedServer = serverVersion.isEmpty ? "unknown" : serverVersion
        // l2-diagnostic
        return [
            "FDBase iOS Diagnostic",
            "app_version=\(appVersion)",
            "server_version=\(resolvedServer)",
            "api_version=\(apiVersion)",
            "server_id=\(serverID)",
            "server_origin=\(baseURL)",
        ].joined(separator: "\n")
    }
}
