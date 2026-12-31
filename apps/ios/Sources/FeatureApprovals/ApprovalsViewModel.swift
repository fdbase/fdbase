import FDBCore
import Foundation

public enum ApprovalFilter: String, Sendable, CaseIterable, Hashable {
    case pending
    case approved
    case rejected
    case all

    public var title: String {
        switch self {
        case .pending: return "待处理"
        case .approved: return "已批准"
        case .rejected: return "已拒绝"
        case .all: return "全部"
        }
    }

    public var wireStatus: String? {
        self == .all ? nil : rawValue
    }
}

@Observable
@MainActor
public final class ApprovalsViewModel {
    public var filter: ApprovalFilter = .pending
    public var items: [ApprovalItem] = []
    public var selectedApproval: ApprovalItem?
    public var timeline: [ApprovalTimelineEntry] = []
    public var decisionNote: String = ""
    public var requireBiometricConfirmation: Bool = false

    public var isLoadingList: Bool = false
    public var isLoadingDetail: Bool = false
    public var isSubmittingDecision: Bool = false
    public var isOffline: Bool = false
    public var feedbackMessage: String?
    public var error: HumanError?

    public private(set) var lastCompletedDecisionAction: ApprovalDecisionAction?
    public private(set) var completedDecisionCounter: Int = 0

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let biometricAuth: (any BiometricAuthProtocol)?
    private let idempotencyKeyGenerator: @Sendable () -> String
    private let onPendingCountChanged: (@MainActor (Int) -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        biometricAuth: (any BiometricAuthProtocol)? = nil,
        idempotencyKeyGenerator: @escaping @Sendable () -> String = { UUID().uuidString },
        onPendingCountChanged: (@MainActor (Int) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.offlineCacheStore = offlineCacheStore
        self.biometricAuth = biometricAuth
        self.idempotencyKeyGenerator = idempotencyKeyGenerator
        self.onPendingCountChanged = onPendingCountChanged
        self.onSessionExpired = onSessionExpired
    }

    public func loadApprovals(filter targetFilter: ApprovalFilter? = nil) async {
        let activeFilter = targetFilter ?? filter
        filter = activeFilter
        isLoadingList = true
        error = nil

        do {
            let fetched = try await apiClient.listApprovals(
                endpoint: endpoint,
                status: activeFilter.wireStatus,
                spaceSlug: nil,
                limit: nil,
                offset: nil
            )
            if activeFilter == .pending || activeFilter == .all {
                try? await offlineCacheStore.cacheApprovals(fetched, for: endpoint.serverID)
            }
            let pendingCount = activeFilter == .pending
                ? fetched.count
                : fetched.filter { $0.status == .pending }.count
            items = fetched
            isLoadingList = false
            isOffline = false
            error = nil
            if activeFilter == .pending || activeFilter == .all {
                onPendingCountChanged?(pendingCount)
            }
        } catch {
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction == .signInAgain {
                isLoadingList = false
                self.error = presented
                onSessionExpired?()
                return
            }
            let cached = (try? await offlineCacheStore.readApprovals(for: endpoint.serverID)) ?? []
            let filtered: [ApprovalItem]
            switch activeFilter {
            case .pending:
                filtered = cached.filter { $0.status == .pending }
            case .approved:
                filtered = cached.filter { $0.status == .approved }
            case .rejected:
                filtered = cached.filter { $0.status == .rejected }
            case .all:
                filtered = cached
            }
            let treatAsOffline = presented.recoveryAction == .checkNetwork || !cached.isEmpty
            items = filtered
            isLoadingList = false
            isOffline = treatAsOffline
            self.error = cached.isEmpty ? presented : nil
        }
    }

    public func selectFilter(_ newFilter: ApprovalFilter) async {
        if newFilter == filter && !items.isEmpty { return }
        await loadApprovals(filter: newFilter)
    }

    public func openApprovalDetail(approvalID: String) async {
        let cachedItem = items.first { $0.id == approvalID }
        selectedApproval = cachedItem ?? selectedApproval
        timeline = []
        decisionNote = ""
        isLoadingDetail = true
        feedbackMessage = nil
        error = nil

        let currentEndpoint = endpoint
        let client = apiClient

        async let detailFetch: Result<ApprovalItem, any Error> = {
            do {
                return .success(try await client.fetchApproval(endpoint: currentEndpoint, approvalID: approvalID))
            } catch {
                return .failure(error)
            }
        }()

        async let timelineFetch: [ApprovalTimelineEntry] = {
            (try? await client.fetchApprovalTimeline(endpoint: currentEndpoint, approvalID: approvalID)) ?? []
        }()

        let detailResult = await detailFetch
        let fetchedTimeline = await timelineFetch

        switch detailResult {
        case let .success(approval):
            selectedApproval = approval
            timeline = fetchedTimeline
            isLoadingDetail = false
            isOffline = false
            error = nil

        case let .failure(err):
            let presented = HumanError.present(anyError: err)
            if presented.recoveryAction == .signInAgain {
                isLoadingDetail = false
                error = presented
                onSessionExpired?()
                return
            }
            isLoadingDetail = false
            isOffline = cachedItem != nil || presented.recoveryAction == .checkNetwork
            error = cachedItem != nil ? nil : presented
        }
    }

    public func closeDetail() {
        selectedApproval = nil
        timeline = []
        decisionNote = ""
        feedbackMessage = nil
        error = nil
    }

    /// Executes an online-only HITL approval decision with optional Face ID / Touch ID check
    /// and a fresh UUID `Idempotency-Key` header. Never performs fake offline optimistic approval.
    public func requestDecision(_ action: ApprovalDecisionAction) async {
        guard let approval = selectedApproval, !isSubmittingDecision else { return }

        if isOffline {
            error = HumanError(
                title: "离线状态下无法审批拍板",
                message: "为保障决策一致性与审计安全，审批操作需在联网状态下完成。",
                recoveryAction: .checkNetwork,
                diagnostic: "offline_approval_blocked"
            )
            return
        }

        guard approval.status == .pending else { return }

        let needsBiometric = requireBiometricConfirmation || approval.riskLevel == .l3
        if needsBiometric, let biometricAuth {
            let actionLabel = action == .approve ? "批准" : "拒绝"
            do {
                let verified = try await biometricAuth.authenticate(reason: "确认\(actionLabel)：\(approval.title)")
                if !verified {
                    error = HumanError(
                        title: "未完成身份验证",
                        message: "高风险审批需通过面容或指纹验证后才能提交，请重试。",
                        recoveryAction: .retry,
                        diagnostic: "biometric_not_verified",
                        isRetryable: true
                    )
                    return
                }
            } catch {
                self.error = HumanError(
                    title: "身份验证未能完成",
                    message: "无法完成本机生物识别验证，请检查系统面容或指纹设置后重试。",
                    recoveryAction: .retry,
                    diagnostic: "biometric_auth_error",
                    isRetryable: true
                )
                return
            }
        }

        await submitDecision(action)
    }

    public func submitDecision(_ action: ApprovalDecisionAction) async {
        guard let approval = selectedApproval, !isOffline, !isSubmittingDecision else { return }

        let wasInLoadedList = items.contains { $0.id == approval.id }
        let idempotencyKey = idempotencyKeyGenerator()
        let trimmedNote = decisionNote.trimmingCharacters(in: .whitespacesAndNewlines)
        let noteValue = trimmedNote.isEmpty ? nil : trimmedNote
        let decision = ApprovalDecision(
            decision: action,
            note: noteValue,
            reason: action == .reject ? noteValue : nil
        )

        isSubmittingDecision = true
        error = nil
        feedbackMessage = nil

        do {
            let response = try await apiClient.decideApproval(
                endpoint: endpoint,
                approvalID: approval.id,
                decision: decision,
                idempotencyKey: idempotencyKey
            )
            let resolvedStatus = response.approval?.status
                ?? response.status
                ?? (action == .approve ? .approved : .rejected)

            let updatedApproval = response.approval ?? ApprovalItem(
                id: approval.id,
                title: approval.title,
                contextSummary: approval.contextSummary,
                riskLevel: approval.riskLevel,
                status: resolvedStatus,
                requestedByName: approval.requestedByName,
                spaceSlug: approval.spaceSlug,
                actionURI: approval.actionURI,
                scope: approval.scope,
                parameters: approval.parameters,
                payload: approval.payload,
                createdAt: approval.createdAt,
                expiresAt: approval.expiresAt
            )

            let refreshedTimeline = (try? await apiClient.fetchApprovalTimeline(
                endpoint: endpoint,
                approvalID: approval.id
            )) ?? timeline

            var updatedItems = items.map { $0.id == approval.id ? updatedApproval : $0 }
            if filter == .pending {
                updatedItems = updatedItems.filter { $0.status == .pending }
            }
            if wasInLoadedList {
                try? await offlineCacheStore.cacheApprovals(updatedItems, for: endpoint.serverID)
            }

            let pendingCount: Int
            if wasInLoadedList {
                pendingCount = updatedItems.filter { $0.status == .pending }.count
            } else if let summary = try? await apiClient.fetchApprovalCount(
                endpoint: endpoint,
                status: "pending",
                spaceSlug: nil
            ) {
                pendingCount = max(summary.pending, summary.count)
            } else {
                pendingCount = updatedItems.filter { $0.status == .pending }.count
            }

            items = updatedItems
            selectedApproval = updatedApproval
            timeline = refreshedTimeline
            decisionNote = ""
            isSubmittingDecision = false
            lastCompletedDecisionAction = action
            completedDecisionCounter += 1
            feedbackMessage = action == .approve ? "已批准该项申请" : "已拒绝该项申请"
            error = nil
            onPendingCountChanged?(pendingCount)
        } catch {
            let presented = HumanError.present(anyError: error)
            isSubmittingDecision = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func clearError() {
        error = nil
    }

    public func clearFeedback() {
        feedbackMessage = nil
    }

    /// Extracts structured `before -> after` payload diffs into a native `DiffReviewBlock` for HITL inspection.
    public static func extractDiffReviewBlock(from approval: ApprovalItem) -> ToneIRBlock? {
        guard let payload = approval.payload, !payload.isEmpty else { return nil }
        var diffItems: [[String: AnyJSONValue]] = []

        let arrayKeys = ["diff", "diffs", "changes"]
        for key in arrayKeys {
            if let arr = payload[key]?.arrayValue {
                for element in arr {
                    guard let obj = element.objectValue else { continue }
                    let beforeVal = obj["before"] ?? obj["old"] ?? obj["from"]
                    let afterVal = obj["after"] ?? obj["new"] ?? obj["to"]
                    guard beforeVal != nil || afterVal != nil else { continue }
                    let rawLabel = obj["label"]?.displayString
                        ?? obj["field"]?.displayString
                        ?? obj["field_key"]?.displayString
                        ?? "变更项"
                    diffItems.append([
                        "label": .string(HumanFormat.approvalParameterLabel(rawLabel)),
                        "before": .string(beforeVal?.displayString ?? "—"),
                        "after": .string(afterVal?.displayString ?? "—"),
                    ])
                }
            }
        }

        if diffItems.isEmpty,
           let beforeRoot = payload["before"] ?? payload["old"],
           let afterRoot = payload["after"] ?? payload["new"] {
            if let beforeObj = beforeRoot.objectValue, let afterObj = afterRoot.objectValue {
                let allKeys = Set(beforeObj.keys).union(afterObj.keys).sorted()
                for key in allKeys {
                    let bStr = beforeObj[key]?.displayString ?? "—"
                    let aStr = afterObj[key]?.displayString ?? "—"
                    guard bStr != aStr else { continue }
                    diffItems.append([
                        "label": .string(HumanFormat.approvalParameterLabel(key)),
                        "before": .string(bStr),
                        "after": .string(aStr),
                    ])
                }
            } else {
                let bStr = beforeRoot.displayString
                let aStr = afterRoot.displayString
                if bStr != aStr {
                    diffItems.append([
                        "label": .string("变更值"),
                        "before": .string(bStr),
                        "after": .string(aStr),
                    ])
                }
            }
        }

        guard !diffItems.isEmpty else { return nil }
        return ToneIRBlock(
            id: "appr_diff_\(approval.id)",
            type: "DiffReviewBlock",
            title: "变更内容对比",
            items: diffItems
        )
    }

    public static func formattedExpiryBadge(
        expiresAt: String?,
        now: Date = Date()
    ) -> (label: String, isUrgent: Bool)? {
        guard let raw = expiresAt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let date = HumanFormat.parseISO8601(raw) else {
            return nil
        }
        let deltaSeconds = date.timeIntervalSince(now)
        if deltaSeconds <= 0 {
            return ("已过期", true)
        }
        let minutes = Int((deltaSeconds / 60.0).rounded(.up))
        if minutes < 60 {
            return ("剩余 \(max(1, minutes)) 分钟到期", true)
        }
        let hours = minutes / 60
        if hours < 24 {
            return ("剩余 \(hours) 小时到期", hours <= 3)
        }
        return ("有效期至 \(HumanFormat.shortDateTime(date))", false)
    }

    /// Maps technical scope identifiers (e.g. `gateway.routes.write`, `finance:write`, `contract:approve`)
    /// into calm L0 Chinese labels so raw dot/colon tokens never leak into primary UI.
    public static func humanizeScope(_ rawScope: String) -> String {
        let trimmed = rawScope.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "受控权限" }

        // Already localized (contains CJK characters) and free of machine delimiters
        if trimmed.unicodeScalars.contains(where: { (0x4E00...0x9FFF).contains($0.value) }),
           !trimmed.contains("."),
           !trimmed.contains(":") {
            return trimmed
        }

        let tokens = trimmed
            .lowercased()
            .split(whereSeparator: { $0 == "." || $0 == ":" || $0 == "/" || $0 == "-" || $0 == "_" })
            .map(String.init)
            .filter { !$0.isEmpty }

        guard !tokens.isEmpty else { return "受控权限" }

        let actionMap: [String: String] = [
            "read": "查看",
            "view": "查看",
            "list": "浏览",
            "get": "查看",
            "write": "修改",
            "update": "更新",
            "edit": "编辑",
            "put": "修改",
            "patch": "修改",
            "create": "新增",
            "add": "新增",
            "delete": "删除",
            "remove": "移除",
            "approve": "审批",
            "decide": "拍板",
            "execute": "执行",
            "run": "运行",
            "export": "导出",
            "import": "导入",
            "admin": "管理",
            "manage": "管理",
            "publish": "发布",
            "deploy": "部署",
        ]

        let domainMap: [String: String] = [
            "gateway": "网关",
            "route": "路由",
            "routes": "路由",
            "finance": "财务",
            "billing": "账单",
            "budget": "预算",
            "contract": "合同",
            "contracts": "合同",
            "space": "空间",
            "spaces": "空间",
            "vfs": "文档",
            "file": "文件",
            "files": "文件",
            "kb": "资料库",
            "table": "数据表",
            "tables": "数据表",
            "record": "记录",
            "records": "记录",
            "calendar": "日程",
            "event": "活动",
            "events": "活动",
            "ontology": "业务模型",
            "action": "操作",
            "actions": "操作",
            "approval": "审批",
            "approvals": "审批",
            "chat": "对话",
            "conversation": "对话",
            "conversations": "对话",
            "user": "成员",
            "users": "成员",
            "member": "成员",
            "members": "成员",
            "org": "工作区",
            "session": "会话",
            "sessions": "会话",
            "auth": "身份验证",
            "plugin": "扩展",
            "plugins": "扩展",
            "extension": "扩展",
            "extensions": "扩展",
            "settings": "设置",
            "config": "配置",
        ]

        var actionLabel: String?
        var domainParts: [String] = []

        for (index, token) in tokens.enumerated() {
            if index == tokens.count - 1, let mappedAction = actionMap[token] {
                actionLabel = mappedAction
            } else if let mappedDomain = domainMap[token] {
                if !domainParts.contains(mappedDomain) {
                    domainParts.append(mappedDomain)
                }
            } else if actionLabel == nil, let mappedAction = actionMap[token] {
                actionLabel = mappedAction
            }
        }

        let domainPrefix = domainParts.prefix(2).joined()
        switch (domainPrefix.isEmpty, actionLabel) {
        case (false, let action?):
            return domainPrefix.hasSuffix(action) ? domainPrefix : "\(domainPrefix)\(action)"
        case (false, nil):
            return "\(domainPrefix)权限"
        case (true, let action?):
            return "\(action)权限"
        case (true, nil):
            return "受控权限"
        }
    }
}
