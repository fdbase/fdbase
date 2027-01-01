import FDBCore
import FDBSecurity
import FeatureBots
import Foundation
import Security
import SwiftUI
import ToneUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

private enum ShareRecentStore {
    private static let suiteName = ShareExtensionSession.appGroupIdentifier
    private static let recentTargetsEntry = "com.fdbase.mobile.share.recentTargets"

    static func load() -> [ShareTargetRef] {
        guard let defaults = UserDefaults(suiteName: suiteName),
              let data = defaults.data(forKey: recentTargetsEntry),
              let decoded = try? JSONDecoder().decode([ShareTargetRef].self, from: data),
              !decoded.isEmpty else {
            return [
                ShareTargetRef(id: "bot-inbox", displayName: "个人速记助手"),
                ShareTargetRef(id: "bot-research", displayName: "文档研读助手"),
                ShareTargetRef(id: "group-ops", displayName: "项目协同群", isGroup: true),
            ]
        }
        return Array(decoded.prefix(BotShareEngine.maxRecentTargets))
    }

    static func save(_ targets: [ShareTargetRef]) {
        guard let defaults = UserDefaults(suiteName: suiteName),
              let encoded = try? JSONEncoder().encode(Array(targets.prefix(BotShareEngine.maxRecentTargets))) else {
            return
        }
        defaults.set(encoded, forKey: recentTargetsEntry)
    }
}

/// Direct in-extension HTTP transport that posts shared drafts straight to the active FDBase server
/// using credentials & SPKI TLS pins from the Shared App Group Keychain (`FDBSecurity`),
/// strictly enforcing TLS Pinning (zero `URLSession.shared`) and real OpenAPI Bot Thread endpoints.
struct ExtensionDirectShareTransport: ShareDirectTransport, Sendable {
    private let sessionInfo: ShareExtensionSession

    init(sessionInfo: ShareExtensionSession) {
        self.sessionInfo = sessionInfo
    }

    func sendDirect(_ payload: ShareDirectPayload) async throws {
        guard let spaceID = Self.validatedPathSegment(payload.spaceID ?? sessionInfo.defaultSpaceID) else {
            throw BotShareEngineError.unreadableFile
        }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinningDelegate = SPKIPinningDelegate(credentialVault: vault)
        if !sessionInfo.spkiPins.isEmpty, let host = sessionInfo.baseURL.host {
            try await pinningDelegate.registerPins(
                sessionInfo.spkiPins,
                for: sessionInfo.serverID,
                host: host,
                port: sessionInfo.baseURL.port
            )
        }

        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.timeoutIntervalForRequest = 30
        let pinnedSession = URLSession(configuration: config, delegate: pinningDelegate, delegateQueue: nil)
        defer { pinnedSession.finishTasksAndInvalidate() }

        let threadID: String
        if let existingThreadID = Self.validatedPathSegment(payload.threadID ?? sessionInfo.defaultBotThreadID) {
            threadID = existingThreadID
        } else {
            threadID = try await createBotThread(
                spaceID: spaceID,
                title: payload.attachmentName ?? "分享内容",
                participantBotID: payload.targetBotID,
                idempotencyKey: payload.clientNonce,
                using: pinnedSession
            )
        }

        let messageURL = try Self.makeEndpointURL(
            baseURL: sessionInfo.baseURL,
            pathSegments: ["api", "v1", "spaces", spaceID, "bots", "threads", threadID, "messages"]
        )
        var request = URLRequest(url: messageURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(sessionInfo.bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue(payload.clientNonce, forHTTPHeaderField: "Idempotency-Key")
        let formattedContent = Self.formatSharedMessageContent(payload)
        request.httpBody = try JSONEncoder().encode(PostBotThreadMessageRequest(content: formattedContent))

        let (_, response) = try await pinnedSession.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw BotShareEngineError.unreadableFile
        }
    }

    private func createBotThread(
        spaceID: String,
        title: String,
        participantBotID: String,
        idempotencyKey: String,
        using pinnedSession: URLSession
    ) async throws -> String {
        let createURL = try Self.makeEndpointURL(
            baseURL: sessionInfo.baseURL,
            pathSegments: ["api", "v1", "spaces", spaceID, "bots", "threads"]
        )
        var request = URLRequest(url: createURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(sessionInfo.bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        let participantIDs = UUID(uuidString: participantBotID) != nil ? [participantBotID] : []
        request.httpBody = try JSONEncoder().encode(
            CreateBotThreadRequest(title: title, participantBotIDs: participantIDs)
        )
        let (data, response) = try await pinnedSession.data(for: request)
        guard let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode),
              let created = try? JSONDecoder().decode(BotThreadSummary.self, from: data),
              let safeThreadID = Self.validatedPathSegment(created.id) else {
            throw BotShareEngineError.unreadableFile
        }
        return safeThreadID
    }

    private static func formatSharedMessageContent(_ payload: ShareDirectPayload) -> String {
        var parts: [String] = []
        if !payload.text.isEmpty {
            parts.append(payload.text)
        }
        if let name = payload.attachmentName, !name.isEmpty {
            parts.append("[\(name) (\(payload.attachmentByteCount) bytes)]")
        }
        return parts.joined(separator: "\n")
    }

    private static func validatedPathSegment(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#") else {
            return nil
        }
        return trimmed
    }

    private static func makeEndpointURL(baseURL: URL, pathSegments: [String]) throws -> URL {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw BotShareEngineError.unreadableFile
        }
        var basePath = components.path
        while basePath.hasSuffix("/") {
            basePath.removeLast()
        }
        components.path = basePath + "/" + pathSegments.joined(separator: "/")
        guard let url = components.url else {
            throw BotShareEngineError.unreadableFile
        }
        return url
    }
}

#if canImport(UIKit)
/// Native SwiftUI-hosted Share Extension (`FDBaseShare`):
/// - Sends directly inside the extension (never calls private `openURL`).
/// - Inspects large files via `.mappedIfSafe` to keep peak extension RAM strictly `< 80MB`.
/// - Displays up to 3 `Recent` Bot/Group targets, tags `isPasted: true`, and attaches `clientNonce`.
@MainActor
final class ShareViewController: UIViewController {
    private var hostingController: UIHostingController<ShareComposerRootView>?

    override func viewDidLoad() {
        super.viewDidLoad()
        let root = ShareComposerRootView(
            recentTargets: ShareRecentStore.load(),
            onExtractAttachment: { [weak self] in
                await self?.extractSharedFileURL()
            },
            onDismiss: { [weak self] in
                self?.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
            }
        )
        let host = UIHostingController(rootView: root)
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
        hostingController = host
    }

    private func extractSharedFileURL() async -> URL? {
        guard let items = extensionContext?.inputItems as? [NSExtensionItem] else {
            return nil
        }
        for item in items {
            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
                    return await loadFileURL(from: provider, typeID: UTType.pdf.identifier)
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier) {
                    return await loadFileURL(from: provider, typeID: UTType.data.identifier)
                }
            }
        }
        return nil
    }

    private func loadFileURL(from provider: NSItemProvider, typeID: String) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: typeID, options: nil) { item, _ in
                continuation.resume(returning: item as? URL)
            }
        }
    }
}

private struct ShareComposerRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let recentTargets: [ShareTargetRef]
    let onExtractAttachment: @MainActor () async -> URL?
    let onDismiss: @MainActor () -> Void

    @State private var selectedTargetID: String
    @State private var noteText: String = ""
    @State private var statusBanner: String?
    @State private var isSubmitting: Bool = false

    init(
        recentTargets: [ShareTargetRef],
        onExtractAttachment: @escaping @MainActor () async -> URL?,
        onDismiss: @escaping @MainActor () -> Void
    ) {
        self.recentTargets = Array(recentTargets.prefix(BotShareEngine.maxRecentTargets))
        self.onExtractAttachment = onExtractAttachment
        self.onDismiss = onDismiss
        self._selectedTargetID = State(initialValue: recentTargets.first?.id ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                Text("发送到机器人")
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Spacer()
                ToneButton("取消", variant: .ghost) {
                    onDismiss()
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(recentTargets) { target in
                        ToneChip(
                            target.displayName,
                            isSelected: selectedTargetID == target.id
                        ) {
                            selectedTargetID = target.id
                        }
                    }
                }
            }

            ToneTextField(placeholder: "补充说明（自动标记粘贴来源）", text: $noteText)

            if let statusBanner {
                ToneInlineBanner(title: statusBanner, tone: .info)
            }

            ToneButton(
                isSubmitting ? "发送中…" : "扩展内直发",
                variant: .primary,
                isLoading: isSubmitting,
                isDisabled: isSubmitting,
                fullWidth: true
            ) {
                Task { await submit() }
            }
        }
        .padding(ToneTokens.Spacing.space4)
        .background(theme.colors.bg.color(for: colorScheme))
    }

    private func submit() async {
        guard let target = recentTargets.first(where: { $0.id == selectedTargetID }) else {
            return
        }
        let sharedStore = SharedExtensionKeychainStore()
        guard let session = try? sharedStore.loadShareSession() else {
            statusBanner = "请先在 FDBase 主应用中登录并选择工作区"
            return
        }
        isSubmitting = true
        defer { isSubmitting = false }
        let fileURL = await onExtractAttachment()
        let transport = ExtensionDirectShareTransport(sessionInfo: session)
        let engine = BotShareEngine(
            initialRecentTargets: recentTargets,
            transport: transport
        )
        do {
            _ = try await engine.submitDirect(
                serverID: session.serverID,
                target: target,
                text: noteText,
                attachmentURL: fileURL,
                clientNonce: UUID().uuidString,
                isPasted: true
            )
            ShareRecentStore.save(await engine.currentRecentTargets())
            statusBanner = "已通过幂等直发至 \(target.displayName)"
            onDismiss()
        } catch BotShareEngineError.emptyPayload {
            statusBanner = "请输入说明文字或附带分享内容"
        } catch BotShareEngineError.fileTooLarge {
            statusBanner = "文件超出分享体积上限"
        } catch {
            statusBanner = "直发失败，请稍后重试"
        }
    }
}
#endif
