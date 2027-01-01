import FDBCore
import FeatureBots
import FeatureCalendar
import FeatureChat
import FeatureKB
import FeatureMemory
import FeatureOntology
import FeatureTables
import SwiftUI
import ToneIR

struct ChatHostView: View {
    @State private var viewModel: ChatViewModel
    let conversationID: String
    let router: FDBAppShellRouter
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        conversationID: String,
        router: FDBAppShellRouter,
        container: AppContainer,
        ontologyRuntime: ToneIROntologyRuntime? = nil,
        onNavigateBack: @escaping () -> Void,
        onSessionRevoked: @escaping @MainActor () -> Void,
        onOpenDeepLink: @escaping @MainActor (String) -> Void,
        onOpenExternalURL: @escaping @MainActor (String) -> Void
    ) {
        self.conversationID = conversationID
        self.router = router
        self.onNavigateBack = onNavigateBack
        self._viewModel = State(
            initialValue: ChatViewModel(
                endpoint: endpoint,
                conversationID: conversationID,
                apiClient: container.apiClient,
                sseClient: container.sseClient,
                offlineCacheStore: container.offlineCacheStore,
                onSessionRevoked: onSessionRevoked,
                onOpenDeepLink: onOpenDeepLink,
                onOpenExternalURL: onOpenExternalURL,
                ontologyRuntime: ontologyRuntime
            )
        )
    }

    var body: some View {
        ChatRootView(
            viewModel: viewModel,
            onNavigateBack: onNavigateBack
        )
        .task(id: conversationID) {
            if let autoPrompt = router.takePendingChatAutoPrompt(for: conversationID) {
                viewModel.composerInput = autoPrompt
                await viewModel.sendMessage()
            }
        }
        .onChange(of: router.pendingChatAutoPrompt) { _, next in
            guard next?.conversationID == conversationID,
                  let autoPrompt = router.takePendingChatAutoPrompt(for: conversationID) else {
                return
            }
            Task {
                viewModel.composerInput = autoPrompt
                await viewModel.sendMessage()
            }
        }
        .overlay(alignment: .leading) {
            // Preserves native iOS left-edge swipe-back gesture when custom ToneHeaderBar hides UINavigationBar
            Color.clear
                .frame(width: 20)
                .contentShape(.rect)
                .gesture(
                    DragGesture(minimumDistance: 24, coordinateSpace: .local)
                        .onEnded { value in
                            if value.translation.width > 64 && abs(value.translation.height) < 80 {
                                viewModel.disconnectStream()
                                onNavigateBack()
                            }
                        }
                )
                .accessibilityHidden(true)
        }
    }
}

struct WorkspaceModuleHostView: View {
    let endpoint: ServerEndpoint
    let destination: FDBWorkspaceModuleDestination
    let container: AppContainer
    let onNavigateBack: () -> Void
    let onSessionExpired: @MainActor () -> Void
    let onOpenDeepLink: @MainActor (String) -> Void
    let onOpenExternalURL: @MainActor (String) -> Void
    let onOpenConferenceURL: @MainActor (String) -> Void

    var body: some View {
        switch destination {
        case let .kb(spaceSlug, path):
            KBHostView(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                path: path,
                container: container,
                onNavigateBack: onNavigateBack,
                onSessionExpired: onSessionExpired,
                onOpenDeepLink: onOpenDeepLink
            )
        case let .tables(spaceSlug, tableID):
            TablesHostView(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                tableID: tableID,
                container: container,
                onNavigateBack: onNavigateBack,
                onSessionExpired: onSessionExpired
            )
        case let .calendar(eventID):
            CalendarHostView(
                endpoint: endpoint,
                eventID: eventID,
                container: container,
                onNavigateBack: onNavigateBack,
                onOpenDeepLink: onOpenDeepLink,
                onOpenExternalURL: onOpenConferenceURL,
                onSessionExpired: onSessionExpired
            )
        case let .ontology(spaceSlug, namespace, objectType, objectID):
            OntologyHostView(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                namespace: namespace,
                objectType: objectType,
                objectID: objectID,
                container: container,
                onNavigateBack: onNavigateBack,
                onOpenDeepLink: onOpenDeepLink,
                onSessionExpired: onSessionExpired
            )
        case let .bots(spaceID, threadID, botID):
            BotsHostView(
                endpoint: endpoint,
                spaceID: spaceID,
                threadID: threadID,
                botID: botID,
                container: container,
                onNavigateBack: onNavigateBack,
                onOpenDeepLink: onOpenDeepLink,
                onSessionExpired: onSessionExpired
            )
        case let .memory(spaceSlug, entryID):
            MemoryHostView(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                entryID: entryID,
                container: container,
                onNavigateBack: onNavigateBack,
                onOpenDeepLink: onOpenDeepLink,
                onSessionExpired: onSessionExpired
            )
        }
    }
}

private struct KBHostView: View {
    @State private var viewModel: KBViewModel
    let spaceSlug: String?
    let path: String?
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        path: String?,
        container: AppContainer,
        onNavigateBack: @escaping () -> Void,
        onSessionExpired: @escaping @MainActor () -> Void,
        onOpenDeepLink: @escaping @MainActor (String) -> Void
    ) {
        self.spaceSlug = spaceSlug
        self.path = path
        self.onNavigateBack = onNavigateBack
        self._viewModel = State(
            initialValue: KBViewModel(
                endpoint: endpoint,
                apiClient: container.apiClient,
                offlineCacheStore: container.offlineCacheStore,
                onSessionExpired: onSessionExpired,
                onOpenDeepLink: onOpenDeepLink
            )
        )
    }

    var body: some View {
        KBRootView(
            viewModel: viewModel,
            initialSpaceSlug: spaceSlug,
            initialPath: path,
            onNavigateBack: onNavigateBack
        )
    }
}

private struct TablesHostView: View {
    @State private var viewModel: TablesViewModel
    let spaceSlug: String?
    let tableID: String?
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        tableID: String?,
        container: AppContainer,
        onNavigateBack: @escaping () -> Void,
        onSessionExpired: @escaping @MainActor () -> Void
    ) {
        self.spaceSlug = spaceSlug
        self.tableID = tableID
        self.onNavigateBack = onNavigateBack
        self._viewModel = State(
            initialValue: TablesViewModel(
                endpoint: endpoint,
                apiClient: container.apiClient,
                onSessionExpired: onSessionExpired
            )
        )
    }

    var body: some View {
        TablesRootView(
            viewModel: viewModel,
            initialSpaceSlug: spaceSlug,
            initialTableID: tableID,
            onNavigateBack: onNavigateBack
        )
    }
}

private struct CalendarHostView: View {
    @State private var viewModel: CalendarViewModel
    let eventID: String?
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        eventID: String?,
        container: AppContainer,
        onNavigateBack: @escaping () -> Void,
        onOpenDeepLink: @escaping @MainActor (String) -> Void,
        onOpenExternalURL: @escaping @MainActor (String) -> Void,
        onSessionExpired: @escaping @MainActor () -> Void
    ) {
        self.eventID = eventID
        self.onNavigateBack = onNavigateBack
        self._viewModel = State(
            initialValue: CalendarViewModel(
                endpoint: endpoint,
                apiClient: container.apiClient,
                onOpenDeepLink: onOpenDeepLink,
                onOpenExternalURL: onOpenExternalURL,
                onSessionExpired: onSessionExpired
            )
        )
    }

    var body: some View {
        CalendarRootView(
            viewModel: viewModel,
            initialEventID: eventID,
            onNavigateBack: onNavigateBack
        )
    }
}

private struct OntologyHostView: View {
    @State private var viewModel: OntologyViewModel
    let spaceSlug: String?
    let namespace: String?
    let objectType: String?
    let objectID: String?
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        namespace: String?,
        objectType: String?,
        objectID: String?,
        container: AppContainer,
        onNavigateBack: @escaping () -> Void,
        onOpenDeepLink: @escaping @MainActor (String) -> Void,
        onSessionExpired: @escaping @MainActor () -> Void
    ) {
        self.spaceSlug = spaceSlug
        self.namespace = namespace
        self.objectType = objectType
        self.objectID = objectID
        self.onNavigateBack = onNavigateBack
        self._viewModel = State(
            initialValue: OntologyViewModel(
                endpoint: endpoint,
                apiClient: container.apiClient,
                onOpenDeepLink: onOpenDeepLink,
                onSessionExpired: onSessionExpired
            )
        )
    }

    var body: some View {
        OntologyRootView(
            viewModel: viewModel,
            initialSpaceSlug: spaceSlug,
            initialNamespace: namespace,
            initialObjectType: objectType,
            initialObjectID: objectID,
            onNavigateBack: onNavigateBack
        )
    }
}

private struct BotsHostView: View {
    @State private var viewModel: BotsViewModel
    let spaceID: String?
    let threadID: String?
    let botID: String?
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        spaceID: String?,
        threadID: String?,
        botID: String?,
        container: AppContainer,
        onNavigateBack: @escaping () -> Void,
        onOpenDeepLink: @escaping @MainActor (String) -> Void,
        onSessionExpired: @escaping @MainActor () -> Void
    ) {
        self.spaceID = spaceID
        self.threadID = threadID
        self.botID = botID
        self.onNavigateBack = onNavigateBack
        self._viewModel = State(
            initialValue: BotsViewModel(
                endpoint: endpoint,
                apiClient: container.apiClient,
                sseClient: container.sseClient,
                onSessionExpired: onSessionExpired,
                onOpenDeepLink: onOpenDeepLink
            )
        )
    }

    var body: some View {
        BotsRootView(
            viewModel: viewModel,
            initialSpaceID: spaceID,
            initialThreadID: threadID,
            initialBotID: botID,
            onNavigateBack: onNavigateBack
        )
    }
}

private struct MemoryHostView: View {
    @State private var viewModel: MemoryViewModel
    let spaceSlug: String?
    let entryID: String?
    let onNavigateBack: () -> Void

    init(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        entryID: String?,
        container: AppContainer,
        onNavigateBack: @escaping () -> Void,
        onOpenDeepLink: @escaping @MainActor (String) -> Void,
        onSessionExpired: @escaping @MainActor () -> Void
    ) {
        self.spaceSlug = spaceSlug
        self.entryID = entryID
        self.onNavigateBack = onNavigateBack
        // Strictly volatile-only: never pass offlineCacheStore or any disk persistence layer.
        self._viewModel = State(
            initialValue: MemoryViewModel(
                endpoint: endpoint,
                apiClient: container.apiClient,
                onSessionExpired: onSessionExpired,
                onOpenDeepLink: onOpenDeepLink
            )
        )
    }

    var body: some View {
        MemoryRootView(
            viewModel: viewModel,
            initialSpaceSlug: spaceSlug,
            initialEntryID: entryID,
            onNavigateBack: onNavigateBack
        )
    }
}
