import FDBCore
import FeatureBots
import Foundation
import Security
import SwiftUI
import ToneUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

/// Shared Keychain session credentials used by `FDBaseShare` to post directly without opening the app.
private struct ShareExtensionSession: Sendable, Codable {
    let serverID: String
    let baseURL: URL
    let bearerToken: String

    static func loadFromSharedKeychain(
        service: String = "com.fdbase.mobile.share.session",
        accessGroup: String? = "group.com.fdbase.mobile"
    ) -> ShareExtensionSession? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "active-session",
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
            kSecReturnData as String: kCFBooleanTrue as Any,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(ShareExtensionSession.self, from: data)
    }
}

private enum ShareRecentStore {
    private static let suiteName = "group.com.fdbase.mobile"
    private static let storageKey = "com.fdbase.mobile.share.recentTargets"

    static func load() -> [ShareTargetRef] {
        guard let defaults = UserDefaults(suiteName: suiteName),
              let data = defaults.data(forKey: storageKey),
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
        defaults.set(encoded, forKey: storageKey)
    }
}

/// Direct in-extension HTTP transport that posts shared drafts straight to the active FDBase server
/// using credentials from the Shared Keychain — strictly ZERO private `openURL` calls.
struct ExtensionDirectShareTransport: ShareDirectTransport, Sendable {
    private let baseURL: URL
    private let bearerToken: String

    init(baseURL: URL, bearerToken: String) {
        self.baseURL = baseURL
        self.bearerToken = bearerToken
    }

    func sendDirect(_ payload: ShareDirectPayload) async throws {
        var request = URLRequest(url: baseURL.appendingPathComponent("api/v1/bots/share"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue(payload.clientNonce, forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = try JSONEncoder().encode(payload)
        let (_, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw BotShareEngineError.unreadableFile
        }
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
        guard let session = ShareExtensionSession.loadFromSharedKeychain() else {
            statusBanner = "请先在 FDBase 主应用中登录并选择工作区"
            return
        }
        isSubmitting = true
        defer { isSubmitting = false }
        let fileURL = await onExtractAttachment()
        let transport = ExtensionDirectShareTransport(
            baseURL: session.baseURL,
            bearerToken: session.bearerToken
        )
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
