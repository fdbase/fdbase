import FDBCore
import Foundation
import ToneUI

extension KBViewModel {
    public static let defaultBlankPageTitle = "未命名文档"
    public static let defaultTableName = "未命名表格"

    private static let replaceableBlankTitles: Set<String> = [
        "", "未命名文档", "空白文档", "untitled", "untitled page", "blank page",
    ]

    public var canCreatePage: Bool { selectedSpace != nil && createOptions.hasPageOption }
    public var canCreateTable: Bool { selectedSpace != nil && createOptions.hasTablesOption && apiClient.supportsTableCreation }

    /// Resolves parent workspace node ID for creation; falls back to space root (`nil`) for `memory_projection_*` or `file`.
    public var resolvedCreationParentNodeID: String? {
        guard let directoryNode = currentDirectoryNode else { return nil }
        if directoryNode.isVirtualMemoryProjection || directoryNode.workspaceNodeKind == .file {
            return nil
        }
        return ResilientDecode.nonBlank(directoryNode.workspaceNodeID) ?? ResilientDecode.nonBlank(directoryNode.path)
    }

    public var creationParentContextLabel: String? {
        guard resolvedCreationParentNodeID != nil else { return nil }
        return ResilientDecode.nonBlank(currentDirectoryNode?.name)
    }

    public var isOpenedDocumentEditablePage: Bool {
        guard let doc = openedDocument else { return false }
        if openedDocumentNodeKind == .file || openedDocumentNodeKind?.isVirtualMemoryProjection == true {
            return false
        }
        return openedDocumentNodeKind == .page
            || SpaceMediaSafetyPolicy.classify(path: doc.path, mimeType: doc.mimeType) == .markdown
    }

    public var shouldShowEmptyPageStarter: Bool {
        isOpenedDocumentEditablePage && documentDraftContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public func loadCreateOptions(for space: SpaceSummary) async {
        do {
            let options = try await apiClient.listWorkspaceCreateOptions(endpoint: endpoint, spaceId: resolvedSpaceID(for: space))
            createOptions = (options.nodeTypes.isEmpty && options.pageTemplates.isEmpty) ? .defaultFallback() : options
        } catch {
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction == .signInAgain { onSessionExpired?() }
            createOptions = .defaultFallback()
        }
    }

    public func createBlankPage() async {
        await createPage(title: Self.defaultBlankPageTitle, contentMarkdown: "", enterEditMode: true)
    }

    public func createPageFromTemplate(_ template: WorkspacePageTemplate) async {
        await createPage(title: template.displaySuggestedTitle, contentMarkdown: template.contentMarkdown, enterEditMode: false)
    }

    public func createTable(name: String? = nil) async {
        guard let space = selectedSpace, canCreateTable, !isCreatingNode else { return }
        isCreatingNode = true
        error = nil
        nodeNotice = nil
        defer { isCreatingNode = false }

        let spaceID = resolvedSpaceID(for: space)
        let parentNodeID = resolvedCreationParentNodeID
        let tableName = ResilientDecode.nonBlank(name) ?? Self.defaultTableName
        do {
            let created = try await apiClient.createTable(
                endpoint: endpoint,
                request: CreateTableRequest(spaceID: spaceID, name: tableName)
            )
            let targetURI = "fdb://\(spaceID)/table/\(created.id)"
            let registered = try? await apiClient.createWorkspaceNode(
                endpoint: endpoint,
                spaceId: spaceID,
                request: CreateWorkspaceNodeRequest(
                    parentID: parentNodeID, providerPlugin: "core.tables",
                    nodeKind: "table", targetURI: targetURI, titleCache: created.name
                )
            )
            insertCreatedNodeIfVisible(
                FileTreeNode(
                    path: targetURI, name: created.name, kind: .file, updatedAt: created.updatedAt,
                    workspaceNodeID: registered?.id ?? "tbl:\(created.id)", parentID: parentNodeID,
                    position: registered?.position, providerPlugin: "core.tables",
                    workspaceNodeKind: .table, targetURI: targetURI
                ),
                targetParentID: parentNodeID
            )
            isOffline = false
            if let onOpenDeepLink {
                onOpenDeepLink("fdb://\(space.slug)/tables/\(created.id)")
            } else {
                nodeNotice = "已创建数据表「\(created.name)」，请前往数据表模块查看。"
            }
        } catch {
            handleCreationOrSaveError(error)
        }
    }

    public func updateDocumentDraftContent(_ nextContent: String) {
        documentDraftContent = nextContent
    }

    public func beginEditingOpenedDocument() {
        guard isOpenedDocumentEditablePage, let doc = openedDocument else { return }
        documentDraftTitle = doc.name ?? ""
        documentDraftContent = doc.content
        isEditingDocument = true
    }

    public func cancelEditingOpenedDocument() {
        if let doc = openedDocument {
            documentDraftTitle = doc.name ?? ""
            documentDraftContent = doc.content
        }
        isEditingDocument = false
    }

    public func applyEmptyPageTemplate(_ template: WorkspacePageTemplate) async {
        guard isOpenedDocumentEditablePage, openedDocument != nil, !isSavingDocument else { return }
        documentDraftContent = template.contentMarkdown
        if Self.replaceableBlankTitles.contains(documentDraftTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
            documentDraftTitle = template.displaySuggestedTitle
        }
        await saveOpenedDocument(exitEditMode: true)
    }

    public func saveOpenedDocument(exitEditMode: Bool = true) async {
        guard isOpenedDocumentEditablePage, let doc = openedDocument, !isSavingDocument,
              let docID = ResilientDecode.nonBlank(openedDocumentID) ?? ResilientDecode.nonBlank(doc.path) else {
            return
        }
        isSavingDocument = true
        error = nil
        defer { isSavingDocument = false }

        let resolvedTitle = ResilientDecode.nonBlank(documentDraftTitle)
            ?? ResilientDecode.nonBlank(doc.name) ?? Self.defaultBlankPageTitle
        do {
            let updated = try await apiClient.updateKBDocument(
                endpoint: endpoint,
                documentID: docID,
                request: UpdateKBDocumentRequest(title: resolvedTitle, contentMD: documentDraftContent)
            )
            let finalTitle = ResilientDecode.nonBlank(updated.title) ?? resolvedTitle
            let finalContent = updated.contentMD
            applyOpenedDocument(
                FileContent(
                    path: docID, name: finalTitle, content: finalContent,
                    mimeType: updated.mimeType.isEmpty ? (doc.mimeType ?? "text/markdown") : updated.mimeType,
                    sizeBytes: updated.sizeBytes > 0 ? updated.sizeBytes : Int64(finalContent.utf8.count),
                    etag: doc.etag, updatedAt: updated.updatedAt ?? doc.updatedAt
                ),
                documentID: docID, nodeKind: openedDocumentNodeKind ?? .page, governance: openedGovernance
            )
            syncNodeTitleInTree(documentID: docID, title: finalTitle)
            if exitEditMode { isEditingDocument = false }
            isOffline = false
        } catch {
            handleCreationOrSaveError(error)
        }
    }

    private func createPage(title: String, contentMarkdown: String, enterEditMode: Bool) async {
        guard let space = selectedSpace, !isCreatingNode else { return }
        isCreatingNode = true
        error = nil
        nodeNotice = nil
        defer { isCreatingNode = false }

        let spaceID = resolvedSpaceID(for: space)
        let parentNodeID = resolvedCreationParentNodeID
        do {
            let created = try await apiClient.createKBDocument(
                endpoint: endpoint,
                request: CreateKBDocumentRequest(spaceID: spaceID, title: title, folderID: nil, contentMD: contentMarkdown)
            )
            let resolvedTitle = ResilientDecode.nonBlank(created.title) ?? title
            let targetURI = "fdb://\(spaceID)/page/\(created.id)"
            let registered = try? await apiClient.createWorkspaceNode(
                endpoint: endpoint, spaceId: spaceID,
                request: CreateWorkspaceNodeRequest(
                    parentID: parentNodeID, providerPlugin: "core.workspace",
                    nodeKind: "page", targetURI: targetURI, titleCache: resolvedTitle
                )
            )
            let resolvedMime = created.mimeType.isEmpty ? "text/markdown" : created.mimeType
            let resolvedSize = created.sizeBytes > 0 ? created.sizeBytes : Int64(created.contentMD.utf8.count)
            insertCreatedNodeIfVisible(
                FileTreeNode(
                    path: created.id, name: resolvedTitle, kind: .file, sizeBytes: resolvedSize,
                    mimeType: resolvedMime, updatedAt: created.updatedAt,
                    workspaceNodeID: registered?.id ?? "kb:\(created.id)", parentID: parentNodeID,
                    position: registered?.position, providerPlugin: "core.workspace",
                    workspaceNodeKind: .page, targetURI: targetURI, backingDocumentID: created.id
                ),
                targetParentID: parentNodeID
            )
            pane = .document
            applyOpenedDocument(
                FileContent(
                    path: created.id, name: resolvedTitle, content: created.contentMD,
                    mimeType: resolvedMime, sizeBytes: resolvedSize, updatedAt: created.updatedAt
                ),
                documentID: created.id, nodeKind: .page, governance: nil
            )
            isEditingDocument = enterEditMode
            isOffline = false
        } catch {
            handleCreationOrSaveError(error)
        }
    }

    private func resolvedSpaceID(for space: SpaceSummary) -> String {
        ResilientDecode.nonBlank(space.id) ?? space.slug
    }

    private func insertCreatedNodeIfVisible(_ node: FileTreeNode, targetParentID: String?) {
        guard resolvedCreationParentNodeID == targetParentID, !nodes.contains(where: { $0.id == node.id }) else { return }
        nodes.append(node)
    }

    private func syncNodeTitleInTree(documentID: String, title: String) {
        guard let idx = nodes.firstIndex(where: { $0.resolvedKBDocumentID == documentID }) else { return }
        let n = nodes[idx]
        nodes[idx] = FileTreeNode(
            path: n.path, name: title, kind: n.kind, sizeBytes: n.sizeBytes, mimeType: n.mimeType,
            updatedAt: n.updatedAt, children: n.children, workspaceNodeID: n.workspaceNodeID,
            parentID: n.parentID, position: n.position, providerPlugin: n.providerPlugin,
            workspaceNodeKind: n.workspaceNodeKind, targetURI: n.targetURI,
            backingDocumentID: n.backingDocumentID, isPinned: n.isPinned, hasChildren: n.hasChildren
        )
    }

    private func handleCreationOrSaveError(_ err: any Error) {
        let presented = HumanError.present(anyError: err)
        error = presented
        if presented.recoveryAction == .signInAgain { onSessionExpired?() }
    }
}
