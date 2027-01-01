import FDBCore
import Foundation

/// Resolved navigation action when tapping a `FileTreeNode` in `FeatureSpaces`.
enum SpacesTreeNodeAction: Sendable, Equatable {
    case drillDown(path: String)
    case previewKBFile(path: String)
    case openDeepLink(String)
    case showUnsupportedMetadata(SpaceBinaryPreviewMetadata)
}

enum SpacesWorkspaceNodeSupport: Sendable {
    static func resolveAction(
        for node: FileTreeNode,
        spaceSlug: String,
        hasDeepLinkHandler: Bool
    ) -> SpacesTreeNodeAction {
        if node.kind == .directory || node.workspaceNodeKind?.isContainerKind == true {
            return .drillDown(path: node.path)
        }
        guard let nodeKind = node.workspaceNodeKind else {
            return .previewKBFile(path: node.path)
        }
        switch nodeKind {
        case .page, .file:
            if let docID = node.resolvedKBDocumentID {
                return .previewKBFile(path: docID)
            }
            return .showUnsupportedMetadata(unsupportedMetadata(for: node))
        case .table, .memoryProjectionFile, .unknown:
            if hasDeepLinkHandler,
               let deepLink = WorkspaceTargetURI.canonicalDeepLink(for: node, spaceSlug: spaceSlug) {
                return .openDeepLink(deepLink)
            }
            return .showUnsupportedMetadata(unsupportedMetadata(for: node))
        case .folder, .memoryProjectionFolder:
            return .drillDown(path: node.path)
        }
    }

    static func iconName(for node: FileTreeNode) -> String {
        switch node.workspaceNodeKind {
        case .memoryProjectionFolder, .memoryProjectionFile:
            return "brain"
        case .table:
            return "tablecells"
        case .folder:
            return "folder"
        default:
            break
        }
        guard node.kind == .file else { return "folder" }
        let classifyTarget = node.path.contains(".") ? node.path : node.name
        switch SpaceMediaSafetyPolicy.classify(path: classifyTarget, mimeType: node.mimeType) {
        case .image:
            return "photo"
        case .pdf:
            return "doc.richtext"
        case .markdown, .text:
            return "doc.text"
        case .unsupportedBinary:
            return "doc"
        }
    }

    static func isActiveScriptableFile(path: String, mimeType: String?) -> Bool {
        if let ext = SpaceMediaSafetyPolicy.fileExtension(for: path),
           SpaceMediaSafetyPolicy.blockedActiveExtensions.contains(ext) {
            return true
        }
        if let mime = SpaceMediaSafetyPolicy.normalizedMimeType(mimeType),
           SpaceMediaSafetyPolicy.blockedActiveMimeTypes.contains(mime) || mime.contains("svg") {
            return true
        }
        return false
    }

    private static func unsupportedMetadata(for node: FileTreeNode) -> SpaceBinaryPreviewMetadata {
        SpaceBinaryPreviewMetadata(
            path: node.path,
            name: node.name,
            mimeType: node.mimeType,
            sizeBytes: node.sizeBytes,
            isBlockedActiveType: false
        )
    }
}
