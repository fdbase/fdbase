import FDBCore
import FeatureKB
import Foundation
import Testing

@Suite("FeatureKB Create Options & Starter Templates")
struct FeatureKBCreateOptionsTests {
    private let endpoint = ServerEndpoint(serverID: "srv_kb_create", baseURL: "https://kb.example.com")

    @Test("Decodes workspace create-options JSON with exact snake_case fields, enums, and 4 starter templates")
    func decodesCreateOptionsWireJSON() throws {
        let json = """
        {
          "node_types": [
            {"provider_plugin":"core.workspace","node_kind":"page","group":"core","create_mode":"instant_page","title_zh":"空白文档","title_en":"Blank Page","description_zh":"撰写块级文档","description_en":"Write block notes","icon":"file-text","supports_children":true},
            {"provider_plugin":"core.tables","node_kind":"table","group":"core","create_mode":"instant_table","title_zh":"多维表格","title_en":"New Table","description_zh":"结构化数据表","description_en":"Structured table","icon":"table-2","supports_children":true},
            {"provider_plugin":"ext.whiteboard","node_kind":"canvas","group":"extension","create_mode":"plugin_resource","title_zh":"协作白板","title_en":"Whiteboard","description_zh":"自由画布","description_en":"Freeform canvas","icon":"puzzle","supports_children":false}
          ],
          "page_templates": [
            {"id":"meeting-notes","icon":"calendar","title_zh":"会议纪要","title_en":"Meeting Notes","description_zh":"议程与待办","description_en":"Agenda","suggested_title_zh":"会议纪要","suggested_title_en":"Meeting Notes","content_markdown":"## 会议纪要\\n\\n- 参会人："},
            {"id":"project-spec","icon":"file-text","title_zh":"方案规格","title_en":"Project Spec","description_zh":"目标与里程碑","description_en":"Goals","suggested_title_zh":"方案规格","suggested_title_en":"Project Spec","content_markdown":"## 背景与目标"},
            {"id":"weekly-review","icon":"target","title_zh":"周报复盘","title_en":"Weekly Review","description_zh":"进展与复盘","description_en":"Progress","suggested_title_zh":"周报复盘","suggested_title_en":"Weekly Review","content_markdown":"## 本周进展"},
            {"id":"decision-log","icon":"scale","title_zh":"决策记录","title_en":"Decision Log","description_zh":"背景与结论","description_en":"Context","suggested_title_zh":"决策记录","suggested_title_en":"Decision Log","content_markdown":"## 决策背景"}
          ]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceCreateOptionsResponse.self, from: Data(json.utf8))
        #expect(decoded.nodeTypes.count == 3)
        #expect(decoded.nodeTypes[0].providerPlugin == "core.workspace")
        #expect(decoded.nodeTypes[0].group == .core)
        #expect(decoded.nodeTypes[0].createMode == .instantPage)
        #expect(decoded.nodeTypes[0].supportsChildren == true)
        #expect(decoded.nodeTypes[1].createMode == .instantTable)
        #expect(decoded.nodeTypes[2].group == .extension)
        #expect(decoded.nodeTypes[2].createMode == .pluginResource)
        #expect(decoded.nodeTypes[2].supportsChildren == false)
        #expect(decoded.hasTablesOption == true)
        #expect(decoded.extensionOptions.count == 1)
        #expect(decoded.pageTemplates.map(\.id) == ["meeting-notes", "project-spec", "weekly-review", "decision-log"])
        #expect(decoded.pageTemplates[0].suggestedTitleZh == "会议纪要")
        #expect(decoded.pageTemplates[3].contentMarkdown == "## 决策背景")
    }

    @MainActor
    @Test("Gracefully falls back to default create options and 4 starter templates on 404")
    func graceful404FallbackInViewModel() async {
        let api = MockKBAPIClient()
        let space = SpaceSummary(id: "sp_legacy", slug: "legacy", name: "旧版空间")
        await api.configure(
            spaces: [space],
            createOptionsResult: .failure(FDBAppError.httpStatus(404, rawBody: "not_found"))
        )

        let vm = KBViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: MockKBCache())
        await vm.load()

        #expect(vm.error == nil)
        #expect(vm.createOptions.hasPageOption == true)
        #expect(vm.createOptions.hasTablesOption == true)
        #expect(vm.createOptions.pageTemplates.map(\.id) == ["meeting-notes", "project-spec", "weekly-review", "decision-log"])
    }

    @MainActor
    @Test("Creates blank page instantly without modal, seeds template page, and gates table creation")
    func instantBlankPageTemplateSeedAndTableCreation() async {
        let api = MockKBAPIClient(supportsTableCreation: true)
        let space = SpaceSummary(id: "sp_eng", slug: "engineering", name: "工程知识库")
        await api.configure(spaces: [space])

        var openedLinks: [String] = []
        let vm = KBViewModel(
            endpoint: endpoint, apiClient: api, offlineCacheStore: MockKBCache(),
            onOpenDeepLink: { openedLinks.append($0) }
        )
        await vm.load()
        #expect(vm.canCreatePage == true)
        #expect(vm.canCreateTable == true)

        await vm.createBlankPage()
        #expect(vm.pane == .document)
        #expect(vm.openedDocument?.name == KBViewModel.defaultBlankPageTitle)
        #expect(vm.openedDocument?.content == "")
        #expect(vm.isOpenedDocumentEditablePage == true)
        #expect(vm.shouldShowEmptyPageStarter == true)
        #expect(vm.isEditingDocument == true)

        let docs = await api.takeCreatedDocuments()
        #expect(docs.count == 1)
        #expect(docs[0].spaceID == "sp_eng")
        #expect(docs[0].title == KBViewModel.defaultBlankPageTitle)
        #expect(docs[0].contentMD == "")

        guard let specTemplate = vm.createOptions.pageTemplates.first(where: { $0.id == "project-spec" }) else {
            Issue.record("Missing project-spec starter template")
            return
        }
        await vm.createPageFromTemplate(specTemplate)
        #expect(vm.pane == .document)
        #expect(vm.openedDocument?.name == "方案规格")
        #expect(vm.openedDocument?.content == specTemplate.contentMarkdown)
        #expect(!vm.openedMarkdownBlocks.isEmpty)
        #expect(vm.shouldShowEmptyPageStarter == false)

        await vm.createTable()
        let tables = await api.takeCreatedTables()
        #expect(tables.count == 1)
        #expect(tables[0].spaceID == "sp_eng")
        #expect(tables[0].name == KBViewModel.defaultTableName)
        #expect(openedLinks == ["fdb://engineering/tables/tbl-new-1"])

        let readOnlyClient = MockKBAPIClient(supportsTableCreation: false)
        await readOnlyClient.configure(spaces: [space])
        let vmNoTables = KBViewModel(endpoint: endpoint, apiClient: readOnlyClient, offlineCacheStore: MockKBCache())
        await vmNoTables.load()
        #expect(vmNoTables.canCreateTable == false)
    }

    @MainActor
    @Test("Resolves parent context for regular pages/folders and falls back to space root for memory_projection and file nodes")
    func parentResolutionSkipsVirtualMemoryAndFileNodes() async {
        let api = MockKBAPIClient()
        let space = SpaceSummary(id: "sp_ws", slug: "engineering", name: "工程空间")
        let regularPageFolder = FileTreeNode(
            path: "node-arch", name: "架构文档", kind: .directory, workspaceNodeID: "node-arch",
            providerPlugin: "core.workspace", workspaceNodeKind: .page,
            targetURI: "fdb://sp_ws/page/doc-arch", backingDocumentID: "doc-arch", hasChildren: true
        )
        let memFolder = FileTreeNode(
            path: "node-mem-root", name: "memory", kind: .directory, workspaceNodeID: "node-mem-root",
            providerPlugin: "core.workspace", workspaceNodeKind: .memoryProjectionFolder,
            targetURI: "fdb://sp_ws/memory-projection/memory", hasChildren: true
        )
        let fileDirCompat = FileTreeNode(
            path: "node-file-parent", name: "attachment.pdf", kind: .directory, workspaceNodeID: "node-file-parent",
            providerPlugin: "core.kb", workspaceNodeKind: .file, targetURI: "fdb://sp_ws/file/doc-pdf"
        )

        await api.configure(
            spaces: [space],
            treeByPath: ["": [regularPageFolder, memFolder, fileDirCompat], "node-arch": [], "node-mem-root": [], "node-file-parent": []]
        )

        let vm = KBViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: MockKBCache())
        await vm.load()
        #expect(vm.resolvedCreationParentNodeID == nil)

        await vm.openNode(regularPageFolder)
        #expect(vm.resolvedCreationParentNodeID == "node-arch")
        #expect(vm.creationParentContextLabel == "架构文档")
        await vm.createBlankPage()

        _ = await vm.navigateUp()
        _ = await vm.navigateUp()
        await vm.openNode(memFolder)
        #expect(vm.resolvedCreationParentNodeID == nil)
        #expect(vm.creationParentContextLabel == nil)
        await vm.createBlankPage()

        _ = await vm.navigateUp()
        _ = await vm.navigateUp()
        await vm.openNode(fileDirCompat)
        #expect(vm.resolvedCreationParentNodeID == nil)

        let registered = await api.takeCreatedWorkspaceNodes()
        #expect(registered.count == 2)
        #expect(registered[0].request.parentID == "node-arch")
        #expect(registered[1].request.parentID == nil)
    }

    @MainActor
    @Test("Empty-page starter applies template, persists update, and automatically hides when typing")
    func emptyPageStarterTemplateApplyAndAutoHide() async {
        let api = MockKBAPIClient()
        let space = SpaceSummary(id: "sp_eng", slug: "engineering", name: "工程知识库")
        let emptyPageNode = FileTreeNode(
            path: "doc-empty-1", name: "未命名文档", kind: .file, mimeType: "text/markdown",
            workspaceNodeID: "node-empty-1", providerPlugin: "core.workspace", workspaceNodeKind: .page,
            targetURI: "fdb://sp_eng/page/doc-empty-1", backingDocumentID: "doc-empty-1"
        )
        let emptyFileNode = FileTreeNode(
            path: "doc-bin-1", name: "report.pdf", kind: .file, mimeType: "application/pdf",
            workspaceNodeID: "node-bin-1", providerPlugin: "core.kb", workspaceNodeKind: .file,
            targetURI: "fdb://sp_eng/file/doc-bin-1", backingDocumentID: "doc-bin-1"
        )

        await api.configure(
            spaces: [space],
            treeByPath: ["": [emptyPageNode, emptyFileNode]],
            fileByPath: [
                "doc-empty-1": FileContent(path: "doc-empty-1", name: "未命名文档", content: "", mimeType: "text/markdown"),
                "doc-bin-1": FileContent(path: "doc-bin-1", name: "report.pdf", content: "", mimeType: "application/pdf"),
            ]
        )

        let vm = KBViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: MockKBCache())
        await vm.load()

        await vm.openNode(emptyFileNode)
        #expect(vm.isOpenedDocumentEditablePage == false)
        #expect(vm.shouldShowEmptyPageStarter == false)

        _ = await vm.navigateUp()
        await vm.openNode(emptyPageNode)
        #expect(vm.isOpenedDocumentEditablePage == true)
        #expect(vm.shouldShowEmptyPageStarter == true)

        vm.updateDocumentDraftContent("开始输入正文")
        #expect(vm.shouldShowEmptyPageStarter == false)
        vm.updateDocumentDraftContent("   ")
        #expect(vm.shouldShowEmptyPageStarter == true)

        guard let decisionTemplate = vm.createOptions.pageTemplates.first(where: { $0.id == "decision-log" }) else {
            Issue.record("Missing decision-log starter template")
            return
        }
        await vm.applyEmptyPageTemplate(decisionTemplate)

        #expect(vm.shouldShowEmptyPageStarter == false)
        #expect(vm.openedDocument?.name == "决策记录")
        #expect(vm.openedDocument?.content == decisionTemplate.contentMarkdown)
        #expect(!vm.openedMarkdownBlocks.isEmpty)
        #expect(vm.isEditingDocument == false)

        let updates = await api.takeUpdatedDocuments()
        #expect(updates.count == 1)
        #expect(updates[0].documentID == "doc-empty-1")
        #expect(updates[0].request.title == "决策记录")
        #expect(updates[0].request.contentMD == decisionTemplate.contentMarkdown)
    }
}
