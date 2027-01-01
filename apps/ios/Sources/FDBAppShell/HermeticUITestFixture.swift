#if DEBUG
import FDBCore
import FDBDiagnostics
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FDBSystemIntegrations
import FDBVoiceCapture
import FeatureOnboarding
import Foundation

/// Launch argument detectors controlling hermetic XCUITest fixture bootstrapping.
public enum FDBLaunchArguments: Sendable {
    public static let hermeticUITestFlag = "--uitest-hermetic"

    public static func isHermeticUITestLaunch(
        arguments: [String] = ProcessInfo.processInfo.arguments
    ) -> Bool {
        arguments.contains(hermeticUITestFlag)
    }
}

/// Safe zero-permission LAN discovery browser for `--uitest-hermetic` so iOS Local Network
/// permission prompts never interrupt automated XCUITests.
public struct HermeticNoOpLANDiscoveryBrowser: LANDiscoveryBrowserProtocol, Sendable {
    public init() {}

    public func discoverWorkspaces() -> AsyncStream<[DiscoveredLANWorkspace]> {
        AsyncStream { continuation in
            continuation.yield([])
            continuation.finish()
        }
    }
}

/// Zero-network deterministic ``DiagnosticsServiceProtocol`` for `--uitest-hermetic`,
/// persisting preferences in the isolated test ``DiagnosticsStore`` while succeeding
/// deterministically on feedback submission without hitting external endpoints.
public actor HermeticDiagnosticsService: DiagnosticsServiceProtocol {
    private let store: DiagnosticsStore
    private var ticketSequence: Int = 0

    public init(store: DiagnosticsStore) {
        self.store = store
    }

    public func loadPreferences() async -> DiagnosticsPreferencesSnapshot {
        await store.loadPreferences()
    }

    public func setCrashReportingEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        await store.setCrashReportingEnabled(enabled)
    }

    public func setTelemetryEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        await store.setTelemetryEnabled(enabled)
    }

    public func setOnboardingConsent(enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        await store.setOnboardingConsent(enabled: enabled)
    }

    public func resetInstallID() async -> DiagnosticsPreferencesSnapshot {
        await store.resetInstallID()
    }

    public func listPendingCrashes() async -> [PendingCrashReport] {
        await store.listPendingCrashes()
    }

    public func sendPendingCrash(id: String, userNote: String?) async throws {
        _ = userNote
        await store.removePendingCrash(id: id)
    }

    public func discardPendingCrash(id: String) async {
        await store.removePendingCrash(id: id)
    }

    public func submitFeedback(_ submission: FeedbackSubmission) async throws -> FeedbackTicketReceipt {
        let trimmed = submission.description.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    detail: "请填写问题描述"
                )
            )
        }
        ticketSequence += 1
        return FeedbackTicketReceipt(
            ticketCode: String(format: "FB-DEMO-%03d", ticketSequence),
            receivedAt: "2026-12-26T09:10:00Z"
        )
    }

    public func sendTelemetryIfDue(appVersion: String, osVersion: String) async -> Bool {
        _ = (appVersion, osVersion)
        return false
    }
}

/// Shared actor bridging triggered hermetic agent runs between ``HermeticUITestAPIClient``
/// and ``HermeticUITestSSEClient`` for deterministic live SSE streaming E2E verification.
public actor HermeticChatStreamCoordinator {
    public struct PendingRun: Sendable {
        public let runID: String
        public let conversationID: String
        public let prompt: String
        public let baseSeq: Int64
    }

    private var runCounter: Int = 0
    private var pendingRunsByID: [String: PendingRun] = [:]
    private var latestRunByConversation: [String: PendingRun] = [:]
    private var completionHandler: (@Sendable (String, ChatMessage) async -> Void)?

    public init() {}

    public func setCompletionHandler(_ handler: @escaping @Sendable (String, ChatMessage) async -> Void) {
        completionHandler = handler
    }

    public func registerRun(conversationID: String, prompt: String, baseSeq: Int64) -> PendingRun {
        runCounter += 1
        let runID = "run_hermetic_\(runCounter)"
        let pending = PendingRun(
            runID: runID,
            conversationID: conversationID,
            prompt: prompt,
            baseSeq: baseSeq
        )
        pendingRunsByID[runID] = pending
        latestRunByConversation[conversationID] = pending
        return pending
    }

    public func consumeRun(runID: String?, conversationID: String? = nil) -> PendingRun? {
        if let runID, let found = pendingRunsByID.removeValue(forKey: runID) {
            if latestRunByConversation[found.conversationID]?.runID == runID {
                latestRunByConversation.removeValue(forKey: found.conversationID)
            }
            return found
        }
        if let conversationID, let found = latestRunByConversation.removeValue(forKey: conversationID) {
            pendingRunsByID.removeValue(forKey: found.runID)
            return found
        }
        return nil
    }

    public func recordCompletedAssistantMessage(_ message: ChatMessage, conversationID: String) async {
        if let handler = completionHandler {
            await handler(conversationID, message)
        }
    }
}

/// Deterministic, zero-network, zero-Keychain-disk fixture workspace (`"星核演示空间"`)
/// powering `--uitest-hermetic` end-to-end UI tests across all 10 features.
public enum HermeticUITestFixture: Sendable {
    public static let serverID = "srv_hermetic_demo"
    public static let workspaceName = "星核演示空间"
    public static let baseURL = "https://demo.fdbase.example"
    public static let conversationID = "conv_demo_arch"
    public static let approvalID = "apv_demo_prod_deploy"
    public static let secondaryApprovalID = "apv_demo_quota_adjust"
    public static let spaceSlug = "engineering"
    public static let readmePath = "README.md"
    public static let guidesDirectoryPath = "guides"
    public static let welcomeGuidePath = "guides/welcome.md"
    public static let tableID = "tbl_demo_releases"
    public static let calendarID = "cal_demo_eng"
    public static let calendarEventID = "ev_demo_arch_review"
    public static let ontologyNamespace = "release_ops"
    public static let ontologyPrimaryObjectID = "svc_mobile_gateway"
    public static let ontologyLinkedObjectID = "inc_2026_12"

    public static var demoServer: ServerProfile {
        ServerProfile(
            id: serverID,
            name: workspaceName,
            baseURL: baseURL,
            isActive: true
        )
    }

    public static var demoUser: UserProfile {
        UserProfile(
            id: "usr_demo_architect",
            username: "lin.arch",
            displayName: "林架构师",
            email: "architect@fdbase.example",
            roles: ["owner"]
        )
    }

    public static var demoOrg: OrgSummary {
        OrgSummary(
            id: "org_xinghe",
            name: workspaceName,
            slug: "xinghe-demo",
            mode: "enterprise"
        )
    }

    public static var demoSpace: SpaceSummary {
        SpaceSummary(
            id: "sp_eng_01",
            slug: spaceSlug,
            name: "工程研发空间",
            description: "核心客户端架构规范与发布检查清单",
            role: "editor",
            fileCount: 2,
            updatedAt: "2026-12-26T08:00:00Z"
        )
    }

    public static var demoReadmeContent: String {
        """
        # 星核演示空间研发手册

        欢迎进入离线可验证的纯原生移动工作区。

        ```swift
        struct WorkspaceStatus: Sendable {
            let name: String = "星核演示空间"
            let ready: Bool = true
        }
        ```

        - 所有高风险变更均通过人工审批闭环确认。
        - 支持离线全文检索与防打断会议随手录音。
        """
    }

    public static var demoWelcomeGuideContent: String {
        """
        # 移动端巡检与研发入门指南

        本手册汇总日常巡检、发布前门禁与跨端协作规范。

        ## 日常核查步骤

        1. 确认所有待办审批已完成风险评估。
        2. 核对多维表中的发版进度与责任人。
        3. 检查关键日程与线上评审链接。
        """
    }

    public static var demoConversation: ConversationSummary {
        ConversationSummary(
            id: conversationID,
            title: "移动端架构巡检与发布核对",
            spaceSlug: spaceSlug,
            lastMessagePreview: "已完成全模块静态门禁与离线检索校验。",
            unreadCount: 0,
            updatedAt: "2026-12-26T08:30:00Z",
            isPinned: true,
            lastSeq: 2
        )
    }

    public static var demoMessages: [ChatMessage] {
        [
            ChatMessage(
                id: "msg_demo_1",
                conversationID: conversationID,
                role: .user,
                content: "请汇总当前移动端工作区发布前核对结果，并附上示例代码。",
                createdAt: "2026-12-26T08:29:00Z",
                seq: 1
            ),
            ChatMessage(
                id: "msg_demo_2",
                conversationID: conversationID,
                role: .assistant,
                content: """
                已完成「星核演示空间」发布前核对，各项指标正常：

                ```swift
                let status = ReleaseChecklist(allGatesGreen: true, pendingApprovals: 2)
                ```

                您可以在「审批」页确认待处理的网关变更申请。
                """,
                toolCalls: [
                    ChatToolCall(
                        id: "tc_demo_1",
                        toolName: "workspace.inspect_release_gates",
                        humanSummary: "已核对工程研发空间 README.md",
                        status: .completed
                    ),
                ],
                createdAt: "2026-12-26T08:30:00Z",
                seq: 2
            ),
        ]
    }

    public static var demoApproval: ApprovalItem {
        ApprovalItem(
            id: approvalID,
            title: "生产环境网关路由配置变更审批",
            contextSummary: "将移动端静态资源缓存策略升级为按版本指纹校验。",
            riskLevel: .l2,
            status: .pending,
            requestedByName: "发布助手",
            spaceSlug: spaceSlug,
            scope: ["gateway.routes.write"],
            parameters: [
                "target_env": "production",
                "change_ticket": "REL-2026-12",
            ],
            createdAt: "2026-12-26T08:15:00Z",
            expiresAt: "2026-12-27T08:15:00Z"
        )
    }

    public static var demoSecondaryApproval: ApprovalItem {
        ApprovalItem(
            id: secondaryApprovalID,
            title: "研发空间存储配额扩容审批",
            contextSummary: "为工程研发空间临时扩容至 256 GB 以承载构建归档。",
            riskLevel: .l1,
            status: .pending,
            requestedByName: "基础设施助手",
            spaceSlug: spaceSlug,
            scope: ["spaces.quota.write"],
            parameters: [
                "space": spaceSlug,
                "quota_gb": "256",
            ],
            createdAt: "2026-12-26T08:20:00Z",
            expiresAt: "2026-12-27T08:20:00Z"
        )
    }

    public static var demoApprovals: [ApprovalItem] {
        [demoApproval, demoSecondaryApproval]
    }

    public static var demoTableSummary: TableSummary {
        TableSummary(
            id: tableID,
            orgID: demoOrg.id,
            spaceID: demoSpace.id,
            slug: "release-tracker",
            name: "版本发布追踪表",
            description: "移动端与服务端发版任务与门禁检查清单",
            primaryFieldID: "fld_title",
            updatedAt: "2026-12-26T08:00:00Z"
        )
    }

    public static var demoTableFields: [TableField] {
        [
            TableField(
                id: "fld_title",
                tableID: tableID,
                fieldKey: "title",
                name: "任务名称",
                type: "text",
                position: 0,
                indexed: true
            ),
            TableField(
                id: "fld_owner",
                tableID: tableID,
                fieldKey: "owner",
                name: "负责人",
                type: "text",
                position: 1
            ),
            TableField(
                id: "fld_status",
                tableID: tableID,
                fieldKey: "status",
                name: "状态",
                type: "single_select",
                options: [
                    "choices": .array([
                        .string("进行中"),
                        .string("已完成"),
                        .string("待评审"),
                    ]),
                ],
                position: 2
            ),
            TableField(
                id: "fld_progress",
                tableID: tableID,
                fieldKey: "progress",
                name: "完成度",
                type: "percent",
                position: 3
            ),
        ]
    }

    public static var demoTableRecords: [TableRecord] {
        [
            TableRecord(
                id: "rec_demo_1",
                tableID: tableID,
                spaceID: demoSpace.id,
                autoNumber: 1,
                data: [
                    "title": .string("v0.1.0 模拟器全量回归"),
                    "owner": .string("林架构师"),
                    "status": .string("进行中"),
                    "progress": .int(85),
                ],
                updatedAt: "2026-12-26T08:10:00Z"
            ),
            TableRecord(
                id: "rec_demo_2",
                tableID: tableID,
                spaceID: demoSpace.id,
                autoNumber: 2,
                data: [
                    "title": .string("Tone UI v1.3 视觉验收"),
                    "owner": .string("陈设计"),
                    "status": .string("已完成"),
                    "progress": .int(100),
                ],
                updatedAt: "2026-12-26T08:25:00Z"
            ),
        ]
    }

    public static var demoCalendars: [WorkspaceCalendarSummary] {
        [
            WorkspaceCalendarSummary(
                id: calendarID,
                spaceSlug: spaceSlug,
                name: "工程研发日历",
                description: "核心架构与发版评审日程",
                colorToken: "accent",
                timezone: TimeZone.current.identifier,
                isReadOnly: false
            ),
            WorkspaceCalendarSummary(
                id: "cal_demo_release",
                spaceSlug: spaceSlug,
                name: "发布窗口日历",
                description: "生产变更窗口与冻结期",
                colorToken: "info",
                timezone: TimeZone.current.identifier,
                isReadOnly: false
            ),
        ]
    }

    public static func demoCalendarEvents(referenceDate: Date = Date()) -> [CalendarEventItem] {
        let formatter = ISO8601DateFormatter()
        let firstStart = referenceDate.addingTimeInterval(3600)
        let firstEnd = firstStart.addingTimeInterval(3600)
        let secondStart = referenceDate.addingTimeInterval(86_400)
        let secondEnd = secondStart.addingTimeInterval(2700)
        return [
            CalendarEventItem(
                id: calendarEventID,
                eventID: calendarEventID,
                calendarID: calendarID,
                calendarName: "工程研发日历",
                spaceSlug: spaceSlug,
                title: "移动端架构评审例会",
                description: "核对 Tone UI v1.3 性能基线与审批安全闭环。",
                location: "3F 会议室 A",
                conferenceURL: "https://meet.example.com/fdb-arch-review",
                startUTC: formatter.string(from: firstStart),
                endUTC: formatter.string(from: firstEnd),
                startTZ: TimeZone.current.identifier,
                endTZ: TimeZone.current.identifier,
                status: "confirmed",
                attendees: [
                    CalendarAttendee(
                        email: "architect@fdbase.example",
                        name: "林架构师",
                        status: "accepted"
                    ),
                ],
                linkedURIs: ["fdb://spaces/\(spaceSlug)"]
            ),
            CalendarEventItem(
                id: "ev_demo_release_sync",
                eventID: "ev_demo_release_sync",
                calendarID: "cal_demo_release",
                calendarName: "发布窗口日历",
                spaceSlug: spaceSlug,
                title: "版本发布对齐会",
                description: "确认 TestFlight 灰度发布清单。",
                location: "线上会议",
                startUTC: formatter.string(from: secondStart),
                endUTC: formatter.string(from: secondEnd),
                startTZ: TimeZone.current.identifier,
                endTZ: TimeZone.current.identifier,
                status: "tentative"
            ),
        ]
    }

    public static var demoOntologySchema: OntologySchemaRecord {
        OntologySchemaRecord(
            id: "schema_demo_eng",
            spaceSlug: spaceSlug,
            namespace: ontologyNamespace,
            version: 1,
            effectiveSchema: OntologySchemaDefinition(
                namespace: ontologyNamespace,
                description: "核心服务与变更工单关系模型",
                objectTypes: [
                    OntologyObjectTypeDef(
                        id: "service",
                        displayName: ["zh-CN": "核心服务", "en": "Service"],
                        description: "线上运行的关键业务服务",
                        primaryKey: "id",
                        titleProperty: "name",
                        properties: [
                            OntologyPropertyDef(key: "owner", displayName: ["zh-CN": "负责人"], type: "string"),
                            OntologyPropertyDef(key: "tier", displayName: ["zh-CN": "等级"], type: "string"),
                            OntologyPropertyDef(key: "region", displayName: ["zh-CN": "部署区"], type: "string"),
                        ]
                    ),
                    OntologyObjectTypeDef(
                        id: "incident",
                        displayName: ["zh-CN": "变更工单", "en": "Change Ticket"],
                        description: "与服务关联的发布与巡检工单",
                        primaryKey: "id",
                        titleProperty: "name",
                        properties: [
                            OntologyPropertyDef(key: "ticket_no", displayName: ["zh-CN": "工单号"], type: "string"),
                            OntologyPropertyDef(key: "state", displayName: ["zh-CN": "当前状态"], type: "string"),
                        ]
                    ),
                ],
                linkTypes: [
                    OntologyLinkTypeDef(
                        id: "owns_ticket",
                        displayName: ["zh-CN": "关联工单", "en": "Tickets"],
                        from: "service",
                        to: "incident",
                        cardinality: "one_to_many"
                    ),
                ],
                actionTypes: [
                    OntologyActionTypeDef(
                        id: "verify_deployment",
                        displayName: ["zh-CN": "触发发布校验", "en": "Verify Deployment"],
                        description: "对目标服务执行预演校验与健康检查",
                        riskLevel: "L1",
                        parameters: [
                            OntologyActionParamDef(
                                name: "target_id",
                                displayName: ["zh-CN": "目标服务标识"],
                                description: "例如 svc_mobile_gateway",
                                type: "string",
                                objectType: "service",
                                required: true,
                                defaultValue: .string(ontologyPrimaryObjectID)
                            ),
                        ],
                        alwaysRequiresApproval: false
                    ),
                    OntologyActionTypeDef(
                        id: "promote_release",
                        displayName: ["zh-CN": "提交灰度发布", "en": "Promote Release"],
                        description: "提交生产灰度发布申请并进入人工审批队列",
                        riskLevel: "L2",
                        parameters: [
                            OntologyActionParamDef(
                                name: "target_id",
                                displayName: ["zh-CN": "目标服务标识"],
                                type: "string",
                                objectType: "service",
                                required: true,
                                defaultValue: .string(ontologyPrimaryObjectID)
                            ),
                        ],
                        alwaysRequiresApproval: true
                    ),
                ]
            )
        )
    }

    public static var demoOntologyObjects: [OntologyObjectInstance] {
        [
            OntologyObjectInstance(
                uri: "fdb://\(spaceSlug)/ontology/service/\(ontologyNamespace):\(ontologyPrimaryObjectID)",
                ontologyURI: "ontology://\(ontologyNamespace)/service",
                namespace: ontologyNamespace,
                objectType: "service",
                id: ontologyPrimaryObjectID,
                title: "移动端接入网关",
                properties: [
                    "owner": .string("林架构师"),
                    "tier": .string("P0 核心"),
                    "region": .string("华东主集群"),
                ],
                updatedAt: "2026-12-26T08:00:00Z"
            ),
            OntologyObjectInstance(
                uri: "fdb://\(spaceSlug)/ontology/service/\(ontologyNamespace):svc_sync_worker",
                ontologyURI: "ontology://\(ontologyNamespace)/service",
                namespace: ontologyNamespace,
                objectType: "service",
                id: "svc_sync_worker",
                title: "离线同步引擎",
                properties: [
                    "owner": .string("王后端"),
                    "tier": .string("P1 关键"),
                    "region": .string("华东主集群"),
                ],
                updatedAt: "2026-12-26T08:05:00Z"
            ),
            OntologyObjectInstance(
                uri: "fdb://\(spaceSlug)/ontology/incident/\(ontologyNamespace):\(ontologyLinkedObjectID)",
                ontologyURI: "ontology://\(ontologyNamespace)/incident",
                namespace: ontologyNamespace,
                objectType: "incident",
                id: ontologyLinkedObjectID,
                title: "网关缓存策略升级工单",
                properties: [
                    "ticket_no": .string("REL-2026-12"),
                    "state": .string("待审批"),
                ],
                updatedAt: "2026-12-26T08:15:00Z"
            ),
        ]
    }

    public static var demoBootstrap: ShellBootstrap {
        ShellBootstrap(
            setup: ShellSetupStatus(initialized: true, setupTokenRequired: false, mode: "enterprise"),
            brand: BrandConfig(brandName: workspaceName, brandNameZh: workspaceName, tagline: "沉静高信任移动工作区"),
            me: ShellAuthMe(
                user: demoUser,
                org: demoOrg,
                authMethod: .bearer,
                sessionID: "sess_hermetic_01",
                hasPassword: true,
                mustChangePassword: false
            ),
            spaces: [demoSpace],
            pendingApprovalsCount: demoApprovals.count,
            capabilities: [
                FDBExtensionSlugs.workspaceHubChat: true,
                FDBExtensionSlugs.workspaceMeetings: true,
                FDBExtensionSlugs.workspaceCalendar: true,
            ],
            profile: "enterprise",
            uiManifest: UIManifest(
                version: 1,
                profile: "enterprise",
                capabilities: [
                    FDBExtensionSlugs.workspaceHubChat: true,
                    FDBExtensionSlugs.workspaceMeetings: true,
                    FDBExtensionSlugs.workspaceCalendar: true,
                ],
                extensions: [
                    UIManifestExtension(slug: FDBExtensionSlugs.workspaceHubChat, enabled: true, status: "ready"),
                    UIManifestExtension(slug: FDBExtensionSlugs.workspaceMeetings, enabled: true, status: "ready"),
                    UIManifestExtension(slug: FDBExtensionSlugs.workspaceCalendar, enabled: true, status: "ready"),
                ]
            )
        )
    }

    public static var demoInlineToneIRJSON: String {
        #"{"schema_version":"tone.blocks/v1","title":"发布健康度指标","blocks":[{"id":"metrics_release_health","type":"MetricStrip","title":"工作区发布概览","items":[{"label":"质量门禁通过率","value":"100%","delta":"+0.0%","field_key":"fld_gate_pass_rate"},{"label":"待处理审批","value":"2","delta":"实时","field_key":"fld_pending_approvals"}]}]}"#
    }
}

/// Zero-network, deterministic in-memory ``FDBAPIClientProtocol`` implementation covering all 10 features for `--uitest-hermetic`.
public actor HermeticUITestAPIClient: FDBAPIClientProtocol {
    private let streamCoordinator: HermeticChatStreamCoordinator
    private var spaces: [SpaceSummary] = [HermeticUITestFixture.demoSpace]
    private var conversations: [ConversationSummary] = [HermeticUITestFixture.demoConversation]
    private var messagesByConversation: [String: [ChatMessage]] = [
        HermeticUITestFixture.conversationID: HermeticUITestFixture.demoMessages,
    ]
    private var approvals: [ApprovalItem] = HermeticUITestFixture.demoApprovals
    private var timelinesByApproval: [String: [ApprovalTimelineEntry]] = [
        HermeticUITestFixture.approvalID: [
            ApprovalTimelineEntry(
                id: "tl_demo_1",
                approvalID: HermeticUITestFixture.approvalID,
                actorName: "发布助手",
                action: "created",
                humanAction: "发起网关变更申请",
                createdAt: "2026-12-26T08:15:00Z"
            ),
            ApprovalTimelineEntry(
                id: "tl_demo_2",
                approvalID: HermeticUITestFixture.approvalID,
                actorName: "安全巡检",
                action: "verified",
                humanAction: "通过变更预演与配置校验",
                createdAt: "2026-12-26T08:16:00Z"
            ),
        ],
        HermeticUITestFixture.secondaryApprovalID: [
            ApprovalTimelineEntry(
                id: "tl_demo_3",
                approvalID: HermeticUITestFixture.secondaryApprovalID,
                actorName: "基础设施助手",
                action: "created",
                humanAction: "发起存储扩容申请",
                createdAt: "2026-12-26T08:20:00Z"
            ),
        ],
    ]
    private var sessions: [SessionInfo] = [
        SessionInfo(
            id: "sess_hermetic_01",
            ipAddr: "10.0.0.12",
            userAgent: FDBClientUserAgent.iOS(),
            createdAt: "2026-12-26T08:00:00Z",
            lastSeenAt: "2026-12-26T08:30:00Z",
            current: true
        ),
        SessionInfo(
            id: "sess_hermetic_02",
            ipAddr: "10.0.0.28",
            userAgent: "FDBase-Desktop/0.1.0 (macOS)",
            createdAt: "2026-12-25T14:20:00Z",
            lastSeenAt: "2026-12-26T07:45:00Z",
            current: false
        ),
    ]
    private var tableRecords: [TableRecord] = HermeticUITestFixture.demoTableRecords
    private var calendarEvents: [CalendarEventItem] = HermeticUITestFixture.demoCalendarEvents()
    private var ontologyObjects: [OntologyObjectInstance] = HermeticUITestFixture.demoOntologyObjects
    private var ontologyExecutions: [OntologyActionExecutionRecord] = [
        OntologyActionExecutionRecord(
            id: "exec_demo_01",
            namespace: HermeticUITestFixture.ontologyNamespace,
            actionType: "verify_deployment",
            status: "succeeded",
            createdAt: "2026-12-26T08:10:00Z"
        ),
    ]

    public init(streamCoordinator: HermeticChatStreamCoordinator = HermeticChatStreamCoordinator()) {
        self.streamCoordinator = streamCoordinator
    }

    public func appendCompletedAssistantMessage(_ message: ChatMessage, conversationID: String) {
        var list = messagesByConversation[conversationID] ?? []
        if !list.contains(where: { $0.id == message.id }) {
            list.append(message)
            messagesByConversation[conversationID] = list
        }
    }

    public func fetchHealth(baseURL: String) async throws -> ServerHealthResponse {
        _ = baseURL
        return ServerHealthResponse(status: "ok", service: "fdbased", version: "1.4.0")
    }

    public func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        _ = (baseURL, ifNoneMatch)
        return CachedResponse(
            value: ServerCapabilities(
                serverVersion: "1.4.0",
                apiVersion: "v1",
                oidcEnabled: false
            ),
            etag: "W/\"hermetic-caps-1\"",
            notModified: false
        )
    }

    public func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        _ = (endpoint, ifNoneMatch)
        let pendingCount = approvals.filter { $0.status == .pending }.count
        let baseBoot = HermeticUITestFixture.demoBootstrap
        let boot = ShellBootstrap(
            setup: baseBoot.setup,
            brand: baseBoot.brand,
            me: baseBoot.me,
            spaces: spaces,
            pendingApprovalsCount: pendingCount,
            capabilities: baseBoot.capabilities,
            profile: baseBoot.profile,
            uiManifest: baseBoot.uiManifest
        )
        return CachedResponse(
            value: boot,
            etag: "W/\"hermetic-boot-\(pendingCount)\"",
            notModified: false
        )
    }

    public func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig {
        _ = endpoint
        return HermeticUITestFixture.demoBootstrap.brand
    }

    public func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse {
        _ = (endpoint, request)
        return LoginResponse(
            sessionID: "sess_hermetic_01",
            desktopToken: "fdb_hermetic_demo_token",
            user: HermeticUITestFixture.demoUser,
            org: HermeticUITestFixture.demoOrg
        )
    }

    public func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        _ = endpoint
        return ShellAuthMe(
            user: HermeticUITestFixture.demoUser,
            org: HermeticUITestFixture.demoOrg,
            authMethod: .bearer,
            sessionID: "sess_hermetic_01",
            hasPassword: true
        )
    }

    public func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] {
        _ = endpoint
        return sessions
    }

    public func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool {
        _ = endpoint
        sessions.removeAll { $0.id == sessionID }
        return true
    }

    public func logout(endpoint: ServerEndpoint) async throws -> Bool {
        _ = endpoint
        return true
    }

    public func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        _ = code
        return PairCodePreview(
            orgName: HermeticUITestFixture.workspaceName,
            origin: baseURL,
            username: HermeticUITestFixture.demoUser.username,
            displayName: HermeticUITestFixture.demoUser.displayName,
            expiresAt: "2026-12-27T08:00:00Z"
        )
    }

    public func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        _ = (baseURL, request)
        return PairCodeRedeemResponse(
            result: PairCodeRedeemResult(
                desktopToken: "fdb_hermetic_paired_token",
                sessionID: "sess_hermetic_pair",
                user: HermeticUITestFixture.demoUser,
                org: HermeticUITestFixture.demoOrg
            )
        )
    }

    public func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] {
        _ = baseURL
        return []
    }

    public func startOIDCLogin(
        baseURL: String,
        providerSlug: String,
        request: OIDCStartRequest
    ) async throws -> OIDCStartResponse {
        _ = (baseURL, providerSlug, request)
        return OIDCStartResponse(
            authorizationURL: "https://idp.hermetic.invalid/authorize?state=hermetic_state",
            state: "hermetic_state"
        )
    }

    public func completeOIDCCallback(
        baseURL: String,
        providerSlug: String,
        request: OIDCCallbackRequest
    ) async throws -> LoginResponse {
        _ = (baseURL, providerSlug, request)
        return LoginResponse(
            sessionID: "sess_hermetic_oidc",
            desktopToken: "fdb_hermetic_oidc_token",
            user: HermeticUITestFixture.demoUser,
            org: HermeticUITestFixture.demoOrg
        )
    }

    public func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse {
        _ = (baseURL, request)
        return LoginResponse(
            sessionID: "sess_hermetic_oidc",
            desktopToken: "fdb_hermetic_oidc_token",
            user: HermeticUITestFixture.demoUser,
            org: HermeticUITestFixture.demoOrg
        )
    }

    // MARK: - Spaces & KB

    public func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] {
        _ = endpoint
        return spaces
    }

    public func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] {
        _ = (endpoint, spaceSlug)
        let normalizedPath = (path ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        if normalizedPath == HermeticUITestFixture.guidesDirectoryPath {
            return [
                FileTreeNode(
                    path: HermeticUITestFixture.welcomeGuidePath,
                    name: "welcome.md",
                    kind: .file,
                    sizeBytes: Int64(HermeticUITestFixture.demoWelcomeGuideContent.utf8.count),
                    mimeType: "text/markdown",
                    updatedAt: "2026-12-26T08:10:00Z"
                ),
            ]
        }
        return [
            FileTreeNode(
                path: HermeticUITestFixture.guidesDirectoryPath,
                name: "guides",
                kind: .directory,
                sizeBytes: 0,
                updatedAt: "2026-12-26T08:00:00Z"
            ),
            FileTreeNode(
                path: HermeticUITestFixture.readmePath,
                name: HermeticUITestFixture.readmePath,
                kind: .file,
                sizeBytes: Int64(HermeticUITestFixture.demoReadmeContent.utf8.count),
                mimeType: "text/markdown",
                updatedAt: "2026-12-26T08:00:00Z"
            ),
        ]
    }

    public func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        _ = (endpoint, spaceSlug)
        let normalized = path.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        let body: String
        if normalized == HermeticUITestFixture.welcomeGuidePath || normalized.hasSuffix("welcome.md") {
            body = HermeticUITestFixture.demoWelcomeGuideContent
        } else {
            body = HermeticUITestFixture.demoReadmeContent
        }
        return FileContent(
            path: normalized,
            name: (normalized as NSString).lastPathComponent,
            content: body,
            mimeType: "text/markdown",
            sizeBytes: Int64(body.utf8.count),
            updatedAt: "2026-12-26T08:00:00Z"
        )
    }

    public func fetchFileGovernance(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> KBFileGovernance? {
        _ = (endpoint, spaceSlug)
        return KBFileGovernance(
            path: path,
            status: "published",
            ownerID: HermeticUITestFixture.demoUser.id,
            ownerName: HermeticUITestFixture.demoUser.displayName,
            reviewCycleDays: 30,
            tags: ["核心规范", "移动端"],
            summary: "经工程架构组审核发布",
            updatedAt: "2026-12-26T08:00:00Z"
        )
    }

    public func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] {
        _ = (endpoint, spaceSlug, limit)
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        var hits: [SearchHit] = []
        if HermeticUITestFixture.demoWelcomeGuideContent.localizedCaseInsensitiveContains(q)
            || "welcome.md".localizedCaseInsensitiveContains(q)
            || "巡检".localizedCaseInsensitiveContains(q)
            || "指南".localizedCaseInsensitiveContains(q) {
            hits.append(
                SearchHit(
                    id: "hit_welcome",
                    spaceSlug: HermeticUITestFixture.spaceSlug,
                    path: HermeticUITestFixture.welcomeGuidePath,
                    title: "welcome.md",
                    snippet: "移动端巡检与研发入门指南 — 日常核查步骤与门禁规范",
                    score: 0.96
                )
            )
        }
        if HermeticUITestFixture.demoReadmeContent.localizedCaseInsensitiveContains(q)
            || HermeticUITestFixture.readmePath.localizedCaseInsensitiveContains(q)
            || "研发手册".localizedCaseInsensitiveContains(q)
            || "星核".localizedCaseInsensitiveContains(q) {
            hits.append(
                SearchHit(
                    id: "hit_readme",
                    spaceSlug: HermeticUITestFixture.spaceSlug,
                    path: HermeticUITestFixture.readmePath,
                    title: HermeticUITestFixture.readmePath,
                    snippet: "星核演示空间研发手册 — 核心客户端架构规范与发布检查清单",
                    score: 0.92
                )
            )
        }
        return hits
    }

    // MARK: - Hub Chat & Headless Agent Run

    public func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] {
        _ = (endpoint, spaceSlug, limit, offset)
        return conversations
    }

    public func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        _ = endpoint
        let nextIndex = conversations.count + 1
        let created = ConversationSummary(
            id: "conv_demo_new_\(nextIndex)",
            title: request.title ?? "新建工作区对话 \(nextIndex)",
            spaceSlug: request.spaceSlug ?? HermeticUITestFixture.spaceSlug,
            lastMessagePreview: nil,
            unreadCount: 0,
            updatedAt: "2026-12-26T09:00:00Z"
        )
        conversations.insert(created, at: 0)
        messagesByConversation[created.id] = []
        return created
    }

    public func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary {
        _ = (endpoint, spaceSlug)
        return ConversationUnreadSummary(totalUnread: 0, totalUnreadMentions: 0, items: [])
    }

    public func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] {
        _ = (endpoint, limit)
        let all = messagesByConversation[conversationID] ?? []
        if let afterSeq {
            return all.filter { ($0.seq ?? 0) > afterSeq }
        }
        return all
    }

    public func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        _ = endpoint
        var list = messagesByConversation[conversationID] ?? []
        let nextSeq = (list.compactMap(\.seq).max() ?? Int64(list.count)) + 1
        let userMsg = ChatMessage(
            id: "msg_user_\(nextSeq)",
            conversationID: conversationID,
            role: .user,
            content: request.content,
            createdAt: "2026-12-26T09:01:00Z",
            seq: nextSeq
        )
        list.append(userMsg)
        messagesByConversation[conversationID] = list
        return SendMessageResult(userMessage: userMsg, lastSeq: nextSeq)
    }

    public func triggerConversationAgentRun(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: TriggerAgentRunRequest
    ) async throws -> TriggerAgentRunResult {
        _ = endpoint
        let list = messagesByConversation[conversationID] ?? []
        let baseSeq = (list.compactMap(\.seq).max() ?? Int64(list.count))
        let pending = await streamCoordinator.registerRun(
            conversationID: conversationID,
            prompt: request.prompt,
            baseSeq: baseSeq
        )
        return TriggerAgentRunResult(
            run: AgentRunSummary(
                id: pending.runID,
                status: "running"
            )
        )
    }

    public func cancelAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        reason: String?
    ) async throws -> CancelAgentRunResult {
        _ = (endpoint, reason)
        return CancelAgentRunResult(
            run: HeadlessAgentRun(id: runID, status: "canceled"),
            canceled: true
        )
    }

    public func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool {
        _ = (endpoint, conversationID)
        return true
    }

    public func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool {
        _ = (endpoint, conversationID, lastReadSeq)
        return true
    }

    // MARK: - Approvals

    public func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] {
        _ = (endpoint, spaceSlug, limit, offset)
        switch status?.lowercased() {
        case "pending":
            return approvals.filter { $0.status == .pending }
        case "approved":
            return approvals.filter { $0.status == .approved }
        case "rejected":
            return approvals.filter { $0.status == .rejected }
        default:
            return approvals
        }
    }

    public func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary {
        _ = (endpoint, status, spaceSlug)
        let pending = approvals.filter { $0.status == .pending }.count
        let approved = approvals.filter { $0.status == .approved }.count
        let rejected = approvals.filter { $0.status == .rejected }.count
        return ApprovalCountSummary(
            count: pending,
            pending: pending,
            approved: approved,
            rejected: rejected,
            total: approvals.count
        )
    }

    public func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        _ = endpoint
        if let match = approvals.first(where: { $0.id == approvalID }) {
            return match
        }
        return HermeticUITestFixture.demoApproval
    }

    public func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] {
        _ = endpoint
        return timelinesByApproval[approvalID] ?? [
            ApprovalTimelineEntry(
                id: "tl_default_\(approvalID)",
                approvalID: approvalID,
                actorName: "发布助手",
                action: "created",
                humanAction: "发起变更申请",
                createdAt: "2026-12-26T08:15:00Z"
            ),
        ]
    }

    public func decideApproval(
        endpoint: ServerEndpoint,
        approvalID: String,
        decision: ApprovalDecision,
        idempotencyKey: String
    ) async throws -> DecideApprovalResponse {
        _ = (endpoint, idempotencyKey)
        let newStatus: ApprovalStatus = decision.decision == .approve ? .approved : .rejected
        let humanAction = decision.decision == .approve ? "批准了该项变更申请" : "拒绝了该项变更申请"
        var timeline = timelinesByApproval[approvalID] ?? []
        timeline.append(
            ApprovalTimelineEntry(
                id: "tl_decision_\(timeline.count + 1)",
                approvalID: approvalID,
                actorName: HermeticUITestFixture.demoUser.displayName,
                action: decision.decision.rawValue,
                humanAction: humanAction,
                note: decision.note,
                createdAt: "2026-12-26T09:05:00Z"
            )
        )
        timelinesByApproval[approvalID] = timeline

        if let idx = approvals.firstIndex(where: { $0.id == approvalID }) {
            let old = approvals[idx]
            let updated = ApprovalItem(
                id: old.id,
                title: old.title,
                contextSummary: old.contextSummary,
                riskLevel: old.riskLevel,
                status: newStatus,
                requestedByName: old.requestedByName,
                spaceSlug: old.spaceSlug,
                actionURI: old.actionURI,
                scope: old.scope,
                parameters: old.parameters,
                payload: old.payload,
                createdAt: old.createdAt,
                expiresAt: old.expiresAt
            )
            approvals[idx] = updated
            return DecideApprovalResponse(id: updated.id, status: newStatus, approval: updated)
        }
        return DecideApprovalResponse(id: approvalID, status: newStatus, approval: nil)
    }

    public func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview {
        _ = (endpoint, days, spaceSlug)
        let pending = approvals.filter { $0.status == .pending }
        return DashboardOverview(
            pendingApprovalsCount: pending.count,
            unreadConversationsCount: 0,
            activeSpacesCount: spaces.count,
            recentSpaces: spaces,
            recentApprovals: pending
        )
    }

    public func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest {
        _ = endpoint
        return HermeticUITestFixture.demoBootstrap.uiManifest
    }

    // MARK: - M2 Multi-Dimensional Tables

    public func listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [TableSummary] {
        _ = (endpoint, spaceSlug, limit, offset)
        return [HermeticUITestFixture.demoTableSummary]
    }

    public func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        _ = (endpoint, tableID)
        return TableWithSchema(
            table: HermeticUITestFixture.demoTableSummary,
            fields: HermeticUITestFixture.demoTableFields,
            views: [
                TableViewSpec(id: "view_grid", tableID: HermeticUITestFixture.tableID, name: "默认视图", kind: "grid"),
            ]
        )
    }

    public func queryTableRecords(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableQueryRequest
    ) async throws -> TableQueryResult {
        _ = (endpoint, tableID)
        var filtered = tableRecords
        if let q = request.search?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            filtered = filtered.filter { rec in
                rec.data.values.contains { val in
                    TableRecord.formatJSONValue(val).localizedCaseInsensitiveContains(q)
                }
            }
        }
        if let primarySort = request.sorts.first {
            filtered.sort { lhs, rhs in
                let lVal = lhs.value(for: primarySort.field).map { TableRecord.formatJSONValue($0) } ?? ""
                let rVal = rhs.value(for: primarySort.field).map { TableRecord.formatJSONValue($0) } ?? ""
                return primarySort.desc ? (lVal > rVal) : (lVal < rVal)
            }
        }
        return TableQueryResult(
            items: filtered,
            total: Int64(filtered.count),
            fields: HermeticUITestFixture.demoTableFields,
            nextCursor: nil
        )
    }

    public func createTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableRecordRequest
    ) async throws -> TableRecord {
        _ = endpoint
        let nextAuto = (tableRecords.map(\.autoNumber).max() ?? 0) + 1
        let created = TableRecord(
            id: "rec_demo_\(nextAuto)",
            tableID: tableID,
            spaceID: HermeticUITestFixture.demoSpace.id,
            autoNumber: nextAuto,
            data: request.data,
            updatedAt: "2026-12-26T09:10:00Z"
        )
        tableRecords.insert(created, at: 0)
        return created
    }

    public func updateTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        request: UpdateTableRecordRequest
    ) async throws -> TableRecord {
        _ = (endpoint, tableID)
        if let idx = tableRecords.firstIndex(where: { $0.id == recordID }) {
            let old = tableRecords[idx]
            var merged = old.data
            for (k, v) in request.data {
                merged[k] = v
            }
            let updated = TableRecord(
                id: old.id,
                tableID: old.tableID,
                spaceID: old.spaceID,
                autoNumber: old.autoNumber,
                data: merged,
                dataVersion: old.dataVersion + 1,
                updatedAt: "2026-12-26T09:12:00Z"
            )
            tableRecords[idx] = updated
            return updated
        }
        return TableRecord(id: recordID, tableID: tableID, data: request.data)
    }

    // MARK: - M2 Workspace Calendar

    public func listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> [WorkspaceCalendarSummary] {
        _ = (endpoint, spaceSlug)
        return HermeticUITestFixture.demoCalendars
    }

    public func listCalendarEvents(
        endpoint: ServerEndpoint,
        start: String?,
        end: String?,
        timezone: String?,
        calendarID: String?,
        spaceSlug: String?,
        query: String?,
        limit: Int?
    ) async throws -> [CalendarEventItem] {
        _ = (endpoint, start, end, timezone, spaceSlug, limit)
        var items = calendarEvents
        if let calendarID, !calendarID.isEmpty {
            items = items.filter { $0.calendarID == calendarID }
        }
        if let query = query?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty {
            items = items.filter { $0.title.localizedCaseInsensitiveContains(query) }
        }
        return items
    }

    public func createCalendarEvent(
        endpoint: ServerEndpoint,
        request: CreateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        _ = endpoint
        let nextID = "ev_demo_new_\(calendarEvents.count + 1)"
        let calName = HermeticUITestFixture.demoCalendars
            .first(where: { $0.id == request.calendarID })?.name ?? "工程研发日历"
        let created = CalendarEventItem(
            id: nextID,
            eventID: nextID,
            calendarID: request.calendarID,
            calendarName: calName,
            spaceSlug: HermeticUITestFixture.spaceSlug,
            title: request.title,
            description: request.description,
            location: request.location,
            startUTC: request.start,
            endUTC: request.end,
            startTZ: request.startTZ,
            endTZ: request.endTZ,
            isAllDay: request.isAllDay,
            status: "confirmed"
        )
        calendarEvents.insert(created, at: 0)
        return created
    }

    public func fetchCalendarFreeBusy(
        endpoint: ServerEndpoint,
        request: CalendarFreeBusyRequest
    ) async throws -> CalendarFreeBusyResult {
        _ = endpoint
        let formatter = ISO8601DateFormatter()
        let busyStart = Date().addingTimeInterval(3600)
        let busyEnd = busyStart.addingTimeInterval(3600)
        let interval = CalendarBusyInterval(
            startUTC: formatter.string(from: busyStart),
            endUTC: formatter.string(from: busyEnd)
        )
        return CalendarFreeBusyResult(
            start: request.start,
            end: request.end,
            timezone: request.timezone,
            calendars: [HermeticUITestFixture.calendarID: [interval]],
            mergedBusy: [interval]
        )
    }

    public func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        _ = endpoint
        let formatter = ISO8601DateFormatter()
        let slot1Start = Date().addingTimeInterval(7200)
        let slot1End = slot1Start.addingTimeInterval(TimeInterval(request.durationMinutes * 60))
        let slot2Start = Date().addingTimeInterval(14_400)
        let slot2End = slot2Start.addingTimeInterval(TimeInterval(request.durationMinutes * 60))
        return CalendarFindSlotsResult(
            timezone: request.timezone,
            durationMinutes: request.durationMinutes,
            slots: [
                CalendarAvailableSlot(
                    startUTC: formatter.string(from: slot1Start),
                    endUTC: formatter.string(from: slot1End),
                    startLocal: "今天 14:00 - 14:30",
                    endLocal: "14:30",
                    timezone: request.timezone,
                    weekday: "工作日"
                ),
                CalendarAvailableSlot(
                    startUTC: formatter.string(from: slot2Start),
                    endUTC: formatter.string(from: slot2End),
                    startLocal: "今天 16:00 - 16:30",
                    endLocal: "16:30",
                    timezone: request.timezone,
                    weekday: "工作日"
                ),
            ]
        )
    }

    // MARK: - M2 Ontology

    public func listOntologySchemas(
        endpoint: ServerEndpoint,
        spaceSlug: String
    ) async throws -> [OntologySchemaRecord] {
        _ = (endpoint, spaceSlug)
        return [HermeticUITestFixture.demoOntologySchema]
    }

    public func queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        request: OntologyQueryObjectsRequest
    ) async throws -> OntologyQueryObjectsResult {
        _ = (endpoint, spaceSlug, request)
        let matching = ontologyObjects.filter {
            $0.namespace == namespace && $0.objectType == objectType
        }
        return OntologyQueryObjectsResult(
            ontologyURI: "ontology://\(namespace)/\(objectType)",
            namespace: namespace,
            objectType: objectType,
            backingKind: "native_table",
            items: matching,
            total: matching.count,
            hasMore: false
        )
    }

    public func fetchOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectID: String
    ) async throws -> OntologyObjectInstance {
        _ = (endpoint, spaceSlug)
        if let found = ontologyObjects.first(where: { $0.id == objectID }) {
            return found
        }
        return OntologyObjectInstance(
            namespace: namespace,
            objectType: objectType,
            id: objectID,
            title: objectID
        )
    }

    public func traverseOntologyLinks(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        linkType: String,
        request: OntologyTraverseLinksRequest
    ) async throws -> OntologyTraverseLinksResult {
        _ = (endpoint, spaceSlug)
        let linked = ontologyObjects.filter { $0.id == HermeticUITestFixture.ontologyLinkedObjectID }
        let edges = request.fromIDs.compactMap { fromID -> OntologyLinkEdge? in
            guard let target = linked.first else { return nil }
            return OntologyLinkEdge(
                linkType: linkType,
                fromID: fromID,
                toID: target.id
            )
        }
        return OntologyTraverseLinksResult(
            namespace: namespace,
            linkPath: request.linkPath.isEmpty ? [linkType] : request.linkPath,
            fromObjectType: "service",
            toObjectType: "incident",
            items: linked,
            edges: edges
        )
    }

    public func listOntologyActionExecutions(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String?,
        limit: Int?
    ) async throws -> [OntologyActionExecutionRecord] {
        _ = (endpoint, spaceSlug, namespace, limit)
        return ontologyExecutions
    }

    public func executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: OntologyActionExecuteRequest
    ) async throws -> OntologyActionExecuteResponse {
        _ = (endpoint, spaceSlug)
        if request.dryRun {
            return OntologyActionExecuteResponse(
                executionID: "exec_dry_\(ontologyExecutions.count + 1)",
                actionURI: "action://\(namespace)/\(actionType)",
                namespace: namespace,
                actionType: actionType,
                status: "dry_run",
                requiresApproval: false
            )
        }

        let requiresApproval = (actionType == "promote_release")
        let execID = "exec_demo_\(ontologyExecutions.count + 1)"
        let status = requiresApproval ? "pending_approval" : "succeeded"
        let approvalID = requiresApproval ? HermeticUITestFixture.approvalID : nil
        ontologyExecutions.insert(
            OntologyActionExecutionRecord(
                id: execID,
                namespace: namespace,
                actionType: actionType,
                status: status,
                approvalID: approvalID,
                createdAt: "2026-12-26T09:15:00Z"
            ),
            at: 0
        )
        return OntologyActionExecuteResponse(
            executionID: execID,
            actionURI: "action://\(namespace)/\(actionType)",
            namespace: namespace,
            actionType: actionType,
            status: status,
            requiresApproval: requiresApproval,
            approvalID: approvalID
        )
    }
}

/// Zero-network ``FDBSSEClientProtocol`` emitting deterministic thinking, tool_call, Markdown delta,
/// inline ``ToneIRDocument``, and `done` frames when a hermetic chat run is triggered.
public struct HermeticUITestSSEClient: FDBSSEClientProtocol, Sendable {
    private let streamCoordinator: HermeticChatStreamCoordinator

    public init(streamCoordinator: HermeticChatStreamCoordinator = HermeticChatStreamCoordinator()) {
        self.streamCoordinator = streamCoordinator
    }

    public func streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runID: String,
        lastEventID: String?,
        afterSeq: Int64?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        _ = (endpoint, lastEventID, afterSeq)
        let coordinator = streamCoordinator
        return AsyncThrowingStream { continuation in
            let task = Task {
                guard let pending = await coordinator.consumeRun(runID: runID) else {
                    continuation.finish()
                    return
                }
                await Self.emitDeterministicFrames(
                    pending: pending,
                    coordinator: coordinator,
                    continuation: continuation
                )
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    public func streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        runID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        _ = (endpoint, afterSeq)
        let coordinator = streamCoordinator
        return AsyncThrowingStream { continuation in
            let task = Task {
                guard let pending = await coordinator.consumeRun(runID: runID, conversationID: conversationID) else {
                    continuation.finish()
                    return
                }
                await Self.emitDeterministicFrames(
                    pending: pending,
                    coordinator: coordinator,
                    continuation: continuation
                )
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    public func streamAuthEvents(
        endpoint: ServerEndpoint,
        lastEventID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        _ = (endpoint, lastEventID)
        return AsyncThrowingStream { continuation in
            continuation.onTermination = { _ in }
        }
    }

    private static func emitDeterministicFrames(
        pending: HermeticChatStreamCoordinator.PendingRun,
        coordinator: HermeticChatStreamCoordinator,
        continuation: AsyncThrowingStream<SSEFrame, any Error>.Continuation
    ) async {
        let escapedRunID = jsonString(pending.runID)
        let escapedPrompt = jsonString(pending.prompt)
        let seq = pending.baseSeq
        let messageID = "msg_stream_\(pending.runID)"
        let markdownPart1 = "已收到指令「\(pending.prompt)」，实时核查结果如下：\n\n"
        let markdownPart2 = """
        ```swift
        struct LiveGateSummary: Sendable {
            let workspace = "星核演示空间"
            let passed = true
        }
        ```

        下方已附上实时工作区指标卡片。
        """
        let fullMarkdown = markdownPart1 + markdownPart2
        let thinkingText = "正在检查工程研发空间文档与待办审批队列状态…"

        let frames: [SSEFrame] = [
            SSEFrame(
                id: "ev_\(pending.runID)_1",
                event: "thinking_delta",
                data: #"{"run_id":\#(escapedRunID),"delta":\#(jsonString(thinkingText))}"#,
                seq: seq + 1
            ),
            SSEFrame(
                id: "ev_\(pending.runID)_2",
                event: "tool_start",
                data: #"{"run_id":\#(escapedRunID),"step_id":"tc_live_1","tool_name":"workspace.inspect_status","human_summary":"正在检查工程研发空间与待办审批","input_preview":\#(escapedPrompt)}"#,
                seq: seq + 2
            ),
            SSEFrame(
                id: "ev_\(pending.runID)_3",
                event: "tool_end",
                data: #"{"run_id":\#(escapedRunID),"step_id":"tc_live_1","tool_name":"workspace.inspect_status","status":"completed","duration_ms":38,"human_summary":"已核对工程研发空间与 2 项待办审批"}"#,
                seq: seq + 3
            ),
            SSEFrame(
                id: "ev_\(pending.runID)_4",
                event: "text_delta",
                data: #"{"run_id":\#(escapedRunID),"delta":\#(jsonString(markdownPart1))}"#,
                seq: seq + 4
            ),
            SSEFrame(
                id: "ev_\(pending.runID)_5",
                event: "text_delta",
                data: #"{"run_id":\#(escapedRunID),"delta":\#(jsonString(markdownPart2))}"#,
                seq: seq + 5
            ),
            SSEFrame(
                id: "ev_\(pending.runID)_6",
                event: "tone_ir",
                data: #"{"run_id":\#(escapedRunID),"document":\#(HermeticUITestFixture.demoInlineToneIRJSON)}"#,
                seq: seq + 6
            ),
            SSEFrame(
                id: "ev_\(pending.runID)_7",
                event: "done",
                data: #"{"run_id":\#(escapedRunID),"id":\#(jsonString(messageID)),"seq":\#(seq + 7),"reason":"completed"}"#,
                seq: seq + 7
            ),
        ]

        for frame in frames {
            if Task.isCancelled {
                continuation.finish()
                return
            }
            continuation.yield(frame)
            try? await Task.sleep(for: .milliseconds(20))
        }

        let completedMsg = ChatMessage(
            id: messageID,
            conversationID: pending.conversationID,
            role: .assistant,
            content: fullMarkdown,
            thinking: thinkingText,
            toolCalls: [
                ChatToolCall(
                    id: "tc_live_1",
                    toolName: "workspace.inspect_status",
                    humanSummary: "已核对工程研发空间与 2 项待办审批",
                    status: .completed,
                    durationMs: 38
                ),
            ],
            createdAt: "2026-12-26T09:01:02Z",
            runID: pending.runID,
            seq: seq + 7
        )
        await coordinator.recordCompletedAssistantMessage(completedMsg, conversationID: pending.conversationID)
        continuation.finish()
    }

    private static func jsonString(_ value: String) -> String {
        if let data = try? JSONEncoder().encode(value),
           let encoded = String(data: data, encoding: .utf8) {
            return encoded
        }
        return "\"\""
    }
}

/// Hardware-independent audio session configurator for `--uitest-hermetic` voice capture flows.
actor HermeticVoiceSessionConfigurator: AudioSessionConfiguring {
    func configureAndActivate(_ configuration: AudioSessionConfiguration) async throws -> AudioRouteDescriptor {
        _ = configuration
        return .builtInDefault
    }

    func rebindPreferredInputRoute() async throws -> AudioRouteDescriptor {
        .builtInDefault
    }

    func currentInputRoute() async -> AudioRouteDescriptor {
        .builtInDefault
    }

    func deactivate() async throws {}
}

/// Hardware-independent audio input adapter for `--uitest-hermetic` voice capture flows.
actor HermeticVoiceAudioInput: VoiceProcessingAudioInputProtocol {
    private var capturing = false

    func startCapture(
        sampleRate: Double,
        enableVoiceProcessing: Bool,
        mode: AudioSessionModeChoice
    ) async throws -> VoiceProcessingCapabilities {
        _ = (sampleRate, enableVoiceProcessing)
        capturing = true
        return VoiceProcessingCapabilities(
            hardwareAECEnabled: true,
            hardwareAGCEnabled: true,
            hardwareNSEnabled: true,
            mode: mode
        )
    }

    func pauseCapture() async {
        capturing = false
    }

    func resumeCapture() async throws {
        capturing = true
    }

    func rebindInputRoute(_ route: AudioRouteDescriptor) async throws {
        _ = route
    }

    func stopCapture() async {
        capturing = false
    }
}

/// Zero-network ``CaptureSessionSyncClientProtocol`` for `--uitest-hermetic` voice capture flows.
actor HermeticCaptureSyncClient: CaptureSessionSyncClientProtocol {
    func createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        _ = endpoint
        return CaptureSessionDTO(
            id: "cs_hermetic_01",
            spaceID: request.spaceID ?? "sp_personal",
            spaceSlug: request.spaceSlug ?? "personal-demo",
            deviceID: request.deviceID,
            sourceType: request.sourceType.rawValue,
            channelLayout: request.channelLayout.rawValue,
            startedAt: request.startedAt,
            status: "recording",
            isPrimary: true,
            qualityScore: request.qualityScore
        )
    }

    func uploadSegmentAudioToVFS(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        sessionID: String,
        fileName: String,
        sha256: String,
        wavData: Data
    ) async throws -> String {
        _ = (endpoint, spaceSlug, sessionID, sha256, wavData)
        return "vfs_hermetic_\(fileName)"
    }

    func uploadSegment(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: UploadCaptureSegmentRequest
    ) async throws -> CaptureAudioSegmentDTO {
        _ = endpoint
        return CaptureAudioSegmentDTO(
            id: "seg_hermetic_\(request.seqNo)",
            sessionID: sessionID,
            seqNo: request.seqNo,
            startMs: request.startMs,
            endMs: request.endMs,
            sha256: request.sha256,
            audioFingerprint: request.audioFingerprint,
            durationMs: request.durationMs,
            sizeBytes: request.sizeBytes,
            dedupStatus: "unique",
            isDuplicate: false
        )
    }

    func finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: FinalizeCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        _ = endpoint
        return CaptureSessionDTO(
            id: sessionID,
            status: "finalized",
            meetingID: "mtg_hermetic_01",
            isPrimary: true,
            qualityScore: request.qualityScore,
            transcriptionEnqueued: true,
            dedupDecision: "primary"
        )
    }

    func fetchCaptureSession(endpoint: ServerEndpoint, sessionID: String) async throws -> CaptureSessionDTO {
        _ = endpoint
        return CaptureSessionDTO(id: sessionID, status: "recording", isPrimary: true)
    }

    func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO {
        _ = endpoint
        return PromotedMeetingDTO(
            id: "mtg_team_01",
            spaceID: request.targetSpaceID,
            spaceSlug: request.targetSpaceSlug,
            status: "promoted",
            promotedFromMeetingID: meetingID
        )
    }
}

/// Zero-prompt biometric stub succeeding deterministically during `--uitest-hermetic`.
struct HermeticBiometricAuth: BiometricAuthProtocol, Sendable {
    func capability() async -> BiometricCapability { .faceID }
    func authenticate(reason: String) async throws -> Bool {
        _ = reason
        return true
    }
}

/// Zero-browser OIDC stub for `--uitest-hermetic`.
struct HermeticOIDCLauncher: OIDCAuthLauncherProtocol, Sendable {
    func authenticate(baseURL: String, providerSlug: String, callbackScheme: String) async throws -> OIDCAuthResult {
        _ = (baseURL, providerSlug, callbackScheme)
        return OIDCAuthResult(code: "hermetic_code", state: "hermetic_state", codeVerifier: "hermetic_verifier")
    }

    func authenticate(
        authorizationURL: URL,
        expectedState: String,
        callbackScheme: String,
        redirectURI: String
    ) async throws -> OIDCAuthResult {
        _ = (authorizationURL, callbackScheme, redirectURI)
        return OIDCAuthResult(code: "hermetic_code", state: expectedState, codeVerifier: "")
    }
}
#endif
