import FDBCore
import Foundation
import Testing

@Suite("FDBCore Wire Contracts, Errors, Routing & Tone IR")
struct FDBCoreContractsTests {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    // MARK: - ShellBootstrap & BrandConfig

    @Test("Decodes real GET /api/v1/shell/bootstrap and camelCase BrandConfig with all 10 palette slots")
    func decodesRealShellBootstrapAndBrandConfig() throws {
        let json = """
        {
          "setup": {
            "initialized": true,
            "setup_token_required": false,
            "mode": "enterprise",
            "default_locale": "zh-CN"
          },
          "brand": {
            "brandName": "FDBase Enterprise",
            "brandNameZh": "星核工作台",
            "tagline": "Quiet, native operational workspace",
            "defaultLocale": "zh-CN",
            "palette": {
              "canvasLight": "#FFFFFF",
              "canvasDark": "#0A0A0B",
              "surfaceLight": "#FFFFFF",
              "surfaceDark": "#171719",
              "borderLight": "#E8E8EB",
              "borderDark": "#262629",
              "accentColor": "#006FCA",
              "accentColorDark": "#0068C0",
              "inkMutedLight": "#505056",
              "inkMutedDark": "#B4B4BA"
            },
            "assets": {
              "logoUrl": "/assets/logo.svg",
              "logoDarkUrl": "/assets/logo-dark.svg",
              "faviconUrl": "/assets/favicon.ico",
              "markUrl": "/assets/mark.svg"
            }
          },
          "me": {
            "user": {
              "id": "usr_42",
              "username": "lin.wei",
              "display_name": "林微",
              "email": "lin.wei@corp.example",
              "roles": ["member", "approver"]
            },
            "org": {
              "id": "org_1",
              "name": "北辰科技",
              "slug": "beichen"
            },
            "auth_method": "bearer",
            "session_id": "sess_99",
            "has_password": true,
            "must_change_password": false,
            "scopes": ["spaces:read", "approvals:decide"]
          },
          "spaces": [
            {
              "id": "spc_1",
              "slug": "engineering",
              "name": "研发中心",
              "file_count": 128
            }
          ],
          "pending_approvals_count": 3,
          "capabilities": {
            "approvals": true,
            "chat_sse": true,
            "ontology": false
          },
          "profile": "enterprise",
          "ui_manifest": {
            "slots": [
              {
                "id": "trade-ops",
                "slot": "view.route",
                "extension": "fitout-trade",
                "title": "Trade Ops",
                "title_zh": "履约台",
                "render_tier": "l1_block",
                "meta": {
                  "platforms": ["web", "desktop", "mobile"]
                }
              }
            ],
            "allowed_entry_origins": ["https://fdbase.corp.example"]
          }
        }
        """

        let bootstrap = try decoder.decode(ShellBootstrap.self, from: Data(json.utf8))
        #expect(bootstrap.setup.initialized == true)
        #expect(bootstrap.setup.mode == "enterprise")
        #expect(bootstrap.brand.brandName == "FDBase Enterprise")
        #expect(bootstrap.brand.brandNameZh == "星核工作台")
        #expect(bootstrap.brand.palette?.canvasLight == "#FFFFFF")
        #expect(bootstrap.brand.palette?.canvasDark == "#0A0A0B")
        #expect(bootstrap.brand.palette?.surfaceLight == "#FFFFFF")
        #expect(bootstrap.brand.palette?.surfaceDark == "#171719")
        #expect(bootstrap.brand.palette?.borderLight == "#E8E8EB")
        #expect(bootstrap.brand.palette?.borderDark == "#262629")
        #expect(bootstrap.brand.palette?.accentColor == "#006FCA")
        #expect(bootstrap.brand.palette?.accentColorDark == "#0068C0")
        #expect(bootstrap.brand.palette?.inkMutedLight == "#505056")
        #expect(bootstrap.brand.palette?.inkMutedDark == "#B4B4BA")
        #expect(bootstrap.brand.assets?.logoDarkURL == "/assets/logo-dark.svg")
        #expect(bootstrap.me?.user.displayName == "林微")
        #expect(bootstrap.me?.org?.name == "北辰科技")
        #expect(bootstrap.spaces.count == 1)
        #expect(bootstrap.spaces[0].fileCount == 128)
        #expect(bootstrap.pendingApprovalsCount == 3)
        #expect(bootstrap.capabilities["chat_sse"] == true)
        #expect(bootstrap.capabilities["ontology"] == false)
        #expect(bootstrap.profile == "enterprise")
        #expect(bootstrap.uiManifest.slots.count == 1)
        // Verify live fdbased BrandAssets keys (iconLight/markDark/wordmarkLight/favicon),
        // singular user.role, auth_method="none", pinned conversation, and unknown MobileFallbackMode
        let liveEdgeJSON = """
        {
          "brand": {
            "brandName": "Beichen Corp",
            "assets": {
              "iconLight": "/a/icon-l.svg",
              "iconDark": "/a/icon-d.svg",
              "markLight": "/a/mark-l.svg",
              "markDark": "/a/mark-d.svg",
              "wordmarkLight": "/a/word-l.svg",
              "wordmarkDark": "/a/word-d.svg",
              "favicon": "/a/fav.ico"
            }
          },
          "me": {
            "user": {
              "id": "u_admin",
              "username": "admin",
              "role": "owner"
            },
            "auth_method": "none"
          },
          "ui_manifest": {
            "slots": [
              {
                "id": "s_unknown_fallback",
                "slot": "settings.opsSection",
                "extension": "ext-future",
                "title": "Future Panel",
                "render_tier": "l2_iframe",
                "meta": {
                  "mobile_fallback": { "mode": "future_mode_v2" }
                }
              }
            ]
          }
        }
        """
        let liveEdge = try decoder.decode(ShellBootstrap.self, from: Data(liveEdgeJSON.utf8))
        #expect(liveEdge.brand.assets?.iconLight == "/a/icon-l.svg")
        #expect(liveEdge.brand.assets?.iconDark == "/a/icon-d.svg")
        #expect(liveEdge.brand.assets?.markLight == "/a/mark-l.svg")
        #expect(liveEdge.brand.assets?.markDark == "/a/mark-d.svg")
        #expect(liveEdge.brand.assets?.wordmarkLight == "/a/word-l.svg")
        #expect(liveEdge.brand.assets?.wordmarkDark == "/a/word-d.svg")
        #expect(liveEdge.brand.assets?.favicon == "/a/fav.ico")
        #expect(liveEdge.brand.assets?.logoURL == "/a/word-l.svg")
        #expect(liveEdge.me?.authMethod == AuthMethod.none)
        #expect(try decoder.decode(AuthMethod.self, from: Data("\"mtls_future\"".utf8)) == AuthMethod.none)
        #expect(liveEdge.me?.user.roles == ["owner"])
        #expect(liveEdge.uiManifest.slots.first?.meta?.mobileFallback?.mode == .hide)

        let convJSON = """
        { "id": "c_pin", "title": "重要讨论", "pinned": true }
        """
        let conv = try decoder.decode(ConversationSummary.self, from: Data(convJSON.utf8))
        #expect(conv.isPinned == true)
    }

    // MARK: - Huma 422 & AnyJSONValue

    @Test("Decodes Huma 422 ProblemDetail with numeric, bool, object, array, and null AnyJSONValue")
    func decodesHuma422WithDiverseAnyJSONValues() throws {
        let json = """
        {
          "type": "about:blank",
          "code": "validation_failed",
          "status": 422,
          "title": "Unprocessable Entity",
          "detail": "validation failed",
          "request_id": "req_12345",
          "errors": [
            { "location": "body.discount_pct", "message": "expected number <= 15", "value": 42.5 },
            { "location": "body.expedite", "message": "invalid boolean flag", "value": true },
            { "location": "body.tags", "message": "expected at least 1 item", "value": ["a", 1, false] },
            { "location": "body.meta", "message": "invalid format", "value": { "nested": 7, "ok": false, "empty": null } },
            { "location": "body.email", "message": "missing required email", "value": null }
          ]
        }
        """

        let problem = try decoder.decode(ProblemDetail.self, from: Data(json.utf8))
        #expect(problem.status == 422)
        #expect(problem.requestID == "req_12345")
        #expect(problem.errors.count == 5)
        #expect(problem.errors[0].value == .double(42.5))
        #expect(problem.errors[1].value == .bool(true))
        #expect(problem.errors[2].value == .array([.string("a"), .int(1), .bool(false)]))
        #expect(problem.errors[3].value?.objectValue?["nested"] == .int(7))
        #expect(problem.errors[3].value?.objectValue?["ok"] == .bool(false))
        #expect(problem.errors[3].value?.objectValue?["empty"] == .null)
        #expect(problem.errors[4].value == nil)
        #expect(try decoder.decode(AnyJSONValue.self, from: Data("null".utf8)) == .null)

        let roundTripped = try decoder.decode(ProblemDetail.self, from: encoder.encode(problem))
        #expect(roundTripped == problem)
    }

    // MARK: - Resilient Workspace Models

    @Test("Decodes ApprovalItem with object context_summary, mixed payload, case-insensitive risk_level, and ApprovalDecision without idempotency_key")
    func decodesResilientApprovalModels() throws {
        let approvalJSON = """
        {
          "id": 901,
          "risk_level": "critical",
          "status": "pending",
          "context_summary": {
            "title": "特批 6.5% 订单折扣",
            "summary": "订单 PO-2026-0841 申请特殊折扣",
            "action": "action://foreign_trade/request_special_discount"
          },
          "payload": {
            "order_no": "PO-2026-0841",
            "discount_pct": 6.5,
            "expedite": true
          },
          "requested_by_name": "陈明",
          "space_slug": "sales"
        }
        """
        let item = try decoder.decode(ApprovalItem.self, from: Data(approvalJSON.utf8))
        #expect(item.id == "901")
        #expect(item.title == "特批 6.5% 订单折扣")
        #expect(item.contextSummary == "订单 PO-2026-0841 申请特殊折扣")
        #expect(item.riskLevel == .l3)
        #expect(item.actionURI == "action://foreign_trade/request_special_discount")
        #expect(item.parameters["order_no"] == "PO-2026-0841")
        #expect(item.parameters["discount_pct"] == "6.5")
        #expect(item.payload?["expedite"] == .bool(true))

        let timelineJSON = """
        [
          { "id": 101, "approval_id": "901", "actor_type": "agent", "action": "approval.created", "created_at": "2026-12-24T08:00:00Z" },
          { "id": "tl_102", "approval_id": "901", "actor_name": "林微", "action": "approval.decided", "detail": { "decision_note": "确认毛利率达标" }, "created_at": "2026-12-24T08:05:00Z" },
          { "id": 103, "approval_id": "901", "action": "approval.hitl_resumed", "created_at": "2026-12-24T08:05:02Z" }
        ]
        """
        let entries = try decoder.decode([ApprovalTimelineEntry].self, from: Data(timelineJSON.utf8))
        #expect(entries.count == 3)
        #expect(entries[0].id == "101")
        #expect(entries[0].humanAction == "发起审批申请")
        #expect(entries[1].humanAction == "已完成审批")
        #expect(entries[1].note == "确认毛利率达标")
        #expect(entries[2].humanAction == "已恢复后续执行")

        // Verify ApprovalDecision JSON body NEVER contains idempotency_key
        let decision = ApprovalDecision(decision: .approve, note: "同意放行")
        let encodedDecision = try String(decoding: encoder.encode(decision), as: UTF8.self)
        #expect(!encodedDecision.contains("idempotency_key"))
        #expect(encodedDecision.contains("\"decision\":\"approve\""))
    }

    @Test("Decodes ChatMessage with sender_type='agent', content_md, and tool_meta.tool_calls")
    func decodesLiveChatMessageWithAgentAndToolMeta() throws {
        let json = """
        {
          "id": 55,
          "conversation_id": "conv_1",
          "sender_type": "agent",
          "content_md": "已核对最近 3 份采购合同，毛利率符合标准。",
          "tool_meta": {
            "tool_calls": [
              {
                "tool_call_id": "tc_1",
                "tool_name": "kb_search",
                "summary": "检索采购合同与报价单",
                "status": "completed",
                "duration_ms": 142
              }
            ]
          },
          "seq": 12
        }
        """

        let message = try decoder.decode(ChatMessage.self, from: Data(json.utf8))
        #expect(message.id == "55")
        #expect(message.role == .assistant)
        #expect(message.content == "已核对最近 3 份采购合同，毛利率符合标准。")
        #expect(message.toolCalls.count == 1)
        #expect(message.toolCalls[0].id == "tc_1")
        #expect(message.toolCalls[0].toolName == "kb_search")
        #expect(message.toolCalls[0].humanSummary == "检索采购合同与报价单")
        #expect(message.toolCalls[0].durationMs == 142)
        #expect(message.seq == 12)
    }

    @Test("Decodes SessionInfo, FileContent, and SearchHit resiliently across live fdbased field names")
    func decodesResilientSessionFileAndSearchModels() throws {
        let sessionJSON = """
        {
          "id": "sess_1",
          "client_label": "iPhone 17",
          "client_kind": "mobile",
          "ip_addr": "10.0.1.14",
          "current": true,
          "last_seen_at": "2026-12-24T09:10:00Z"
        }
        """
        let session = try decoder.decode(SessionInfo.self, from: Data(sessionJSON.utf8))
        #expect(session.clientLabel == "iPhone 17")
        #expect(session.clientKind == "mobile")
        #expect(session.ipAddr == "10.0.1.14")
        #expect(session.current == true)

        let fileJSON = """
        {
          "rel_path": "docs/README.md",
          "content": "# Welcome",
          "size_bytes": 2048
        }
        """
        let file = try decoder.decode(FileContent.self, from: Data(fileJSON.utf8))
        #expect(file.path == "docs/README.md")
        #expect(file.name == "README.md")

        let hitJSON = """
        {
          "id": "hit_1",
          "space_slug": "engineering",
          "title": "Architecture",
          "snippet": "Pure native Swift 6",
          "uri": "fdb://engineering/vfs/file/docs/arch.md",
          "route_hint": "/spaces/engineering?file=docs%2Farch.md",
          "meta": { "rel_path": "docs/arch.md" }
        }
        """
        let hit = try decoder.decode(SearchHit.self, from: Data(hitJSON.utf8))
        #expect(hit.path == "docs/arch.md")
        #expect(hit.resourceURI == "fdb://engineering/vfs/file/docs/arch.md")
    }

    @Test("Rescues FDBase-iOS identity from generic Browser Unknown OS label and formats MIME / approval labels")
    func rescuesNativeSessionIdentityAndHumanizesMetadata() throws {
        let genericSessionJSON = """
        {
          "id": "sess_ios",
          "client_label": "Browser · Unknown OS",
          "client_kind": "browser",
          "user_agent": "FDBase-iOS/0.1.0 (iOS; Apple)",
          "current": true
        }
        """
        let iosSession = try decoder.decode(SessionInfo.self, from: Data(genericSessionJSON.utf8))
        #expect(iosSession.displayClientLabel == "FDBase-iOS")

        let explicitSession = SessionInfo(id: "sess_mac", clientLabel: "MacBook Pro", userAgent: "FDBase-Desktop/0.3.0")
        #expect(explicitSession.displayClientLabel == "MacBook Pro")

        #expect(HumanFormat.mimeTypeLabel("text/markdown; charset=utf-8") == "Markdown")
        #expect(HumanFormat.mimeTypeLabel("text/plain; charset=utf-8") == "纯文本")
        #expect(HumanFormat.mimeTypeLabel("application/json") == "JSON")
        #expect(HumanFormat.approvalParameterLabel("action") == "执行操作")

        let duplicateContextJSON = """
        {
          "id": "apv_dup",
          "title": "向团队公告发布移动端版本说明",
          "context_summary": {
            "title": "向团队公告发布移动端版本说明",
            "summary": "向团队公告发布移动端版本说明",
            "action": "publish_release_notes"
          },
          "payload": { "action": "publish_release_notes" },
          "risk_level": "medium",
          "status": "pending"
        }
        """
        let apv = try decoder.decode(ApprovalItem.self, from: Data(duplicateContextJSON.utf8))
        #expect(apv.contextSummary.isEmpty)
        #expect(apv.parameters["action"] == "publish_release_notes")
    }

    @Test("Redacts secrets in PairCodeRedeemResult and ServerCredentials descriptions")
    func redactsSecretsInDescriptions() {
        let redeem = PairCodeRedeemResult(
            desktopToken: "fdb_secret_live_token_999",
            sessionID: "sess_secret_123",
            user: UserProfile(id: "u1", username: "alice")
        )
        #expect(!redeem.description.contains("fdb_secret_live_token_999"))
        #expect(!redeem.description.contains("sess_secret_123"))
        #expect(redeem.description.contains("[REDACTED]"))

        let creds = ServerCredentials(
            bearerToken: "fdb_bearer_top_secret",
            sessionCookie: "cookie_secret_value",
            sessionID: "sess_42",
            spkiPins: ["sha256/abc"]
        )
        #expect(creds.hasAuthSecret)
        #expect(!creds.description.contains("fdb_bearer_top_secret"))
        #expect(!creds.description.contains("cookie_secret_value"))
        #expect(!creds.description.contains("sess_42"))
    }

    // MARK: - Version Skew Evaluator

    @Test("Evaluates compatible, warn, hardBlock, and apiVersion skew states")
    func evaluatesVersionSkew() {
        let caps = ServerCapabilities(
            serverVersion: "1.4.0",
            minDesktopVersion: "1.2.0",
            hardBlockBelow: "1.0.0"
        )
        #expect(VersionSkewEvaluator.evaluate(clientVersion: "1.3.0", capabilities: caps) == .compatible)
        #expect(
            VersionSkewEvaluator.evaluate(clientVersion: "1.1.5", capabilities: caps)
                == .warn(clientVersion: "1.1.5", recommendedMinVersion: "1.2.0")
        )
        #expect(
            VersionSkewEvaluator.evaluate(clientVersion: "0.9.9", capabilities: caps)
                == .hardBlock(clientVersion: "0.9.9", hardBlockBelow: "1.0.0")
        )

        // Unsupported API version (e.g. v2) MUST hardBlock immediately regardless of semver
        let v2Caps = ServerCapabilities(serverVersion: "2.0.0", apiVersion: "v2")
        #expect(
            VersionSkewEvaluator.evaluate(clientVersion: "2.0.0", capabilities: v2Caps)
                == .hardBlock(clientVersion: "2.0.0", hardBlockBelow: "api:v2")
        )

        #expect(FDBVersion.current == "0.1.0")
        #expect(FDBVersion.userAgent() == "FDBase-iOS/0.1.0 (iOS; Apple)")
    }

    // MARK: - HumanErrorPresenter L0 / L2 Separation

    @Test("HumanErrorPresenter keeps raw diagnostics in L2, redacts secrets, and localizes Huma 422 fields")
    func presentsCalmHumanErrorWithStrictL2Isolation() {
        let problem = ProblemDetail(
            code: "validation_failed",
            status: 422,
            title: "Unprocessable Entity",
            detail: "sqlstate 23505 Bearer fdb_topsecret_abc123",
            requestID: "req_xyz",
            errors: [
                FieldValidationError(location: "body.space_slug", message: "field is required", value: .null),
                FieldValidationError(location: "body.email", message: "invalid email format", value: .string("bad")),
            ]
        )

        let presented = HumanErrorPresenter.present(.problem(problem), locale: .zh)
        #expect(presented.title == "部分填写内容需要调整")
        #expect(!presented.title.contains("422"))
        #expect(!presented.message.contains("sqlstate"))
        #expect(!presented.message.contains("fdb_topsecret_abc123"))
        #expect(presented.recoveryAction == .fixInput)
        #expect(presented.fieldErrors.count == 2)
        #expect(presented.fieldErrors[0].label == "空间名称")
        #expect(presented.fieldErrors[0].message == "此项为必填内容")
        #expect(presented.fieldErrors[1].label == "邮箱")
        #expect(presented.fieldErrors[1].message == "请输入有效的邮箱地址")
        #expect(presented.diagnostic.contains("req_xyz"))
        #expect(!presented.diagnostic.contains("fdb_topsecret_abc123"))
        #expect(presented.diagnostic.contains("[REDACTED]"))
    }

    // MARK: - FDBDeepLinkParser

    @Test("FDBDeepLinkParser handles valid links, rejects malformed %ZZ encoding safely, and redacts codes")
    func parsesAndSanitizesDeepLinks() {
        let pairLink = FDBDeepLinkParser.parse(
            "fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example%2F&code=PAIR-SECRET-888&spki=sha256%2Fabc+def%3D"
        )
        #expect(
            pairLink == .pair(
                origin: "https://fdbase.corp.example",
                code: "PAIR-SECRET-888",
                spki: "sha256/abc+def="
            )
        )
        if let pairLink {
            #expect(!pairLink.description.contains("PAIR-SECRET-888"))
            #expect(pairLink.description.contains("[REDACTED]"))
        }

        // Loopback HTTP allowed and canonicalized; RFC-1918 LAN HTTP, userinfo spoofing,
        // non-root path/query/fragment, encoded traversal, and control chars must be rejected
        #expect(
            FDBDeepLinkParser.parse("fdb://pair?origin=http%3A%2F%2F127.0.0.1%3A18080%2F&code=dev1")
                == .pair(origin: "http://127.0.0.1:18080", code: "dev1", spki: nil)
        )
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=http%3A%2F%2F192.168.1.20%3A18080&code=lan1") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=http%3A%2F%2F10.0.0.5&code=lan2") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=https%3A%2F%2Fevil%40fdbase.corp.example&code=u1") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example%2Fevil%3Fx%3D1&code=p1") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example%23frag&code=f1") == nil)

        // Malformed percent encoding, encoded traversal, backslashes, and control chars must return nil
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example&code=%ZZ") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://chat/conv%2") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://pair?origin=http%3A%2F%2Fevil.example&code=abc") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://spaces/../secret") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://spaces/..%2Fsecret") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://spaces/a%2F..%2Fb") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://spaces/foo%5Cbar") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://hub\r\ninjected") == nil)
        #expect(FDBDeepLinkParser.parse("fdb://chat/conv%00null") == nil)

        // Literal '+' in RFC 3986 path segment must be preserved verbatim
        #expect(FDBDeepLinkParser.parse("fdb://spaces/c++") == .spaceDetail(slug: "c++"))

        // OIDC callback & workspace routes
        let callback = FDBDeepLinkParser.parse("fdb://auth/callback?code=auth_code_99&state=st_1")
        #expect(callback == .authCallback(code: "auth_code_99", state: "st_1", error: nil))
        if let callback {
            #expect(!callback.description.contains("auth_code_99"))
        }

        #expect(FDBDeepLinkParser.parse("fdb://hub") == .hub)
        #expect(FDBDeepLinkParser.parse("fdb://chat") == .chat(conversationID: nil))
        #expect(FDBDeepLinkParser.parse("fdb://chat/c_42") == .chat(conversationID: "c_42"))
        #expect(FDBDeepLinkParser.parse("fdb://approvals") == .approvals)
        #expect(FDBDeepLinkParser.parse("fdb://approvals/ap_7") == .approvalDetail(approvalID: "ap_7"))
        #expect(FDBDeepLinkParser.parse("fdb://sales/approvals/approval/ap_9") == .approvalDetail(approvalID: "ap_9"))
        #expect(FDBDeepLinkParser.parse("fdb://spaces/engineering") == .spaceDetail(slug: "engineering"))
        #expect(FDBDeepLinkParser.parse("fdb://settings") == .settings)

        // IPv6 origin normalization & host canonicalization (zero double brackets)
        #expect(FDBDeepLinkParser.canonicalizeHost("[::1]") == "::1")
        #expect(FDBDeepLinkParser.canonicalizeHost("[2001:DB8::42]") == "2001:db8::42")
        #expect(FDBDeepLinkParser.normalizePairOrigin("https://[::1]:8443/") == "https://[::1]:8443")
        #expect(FDBDeepLinkParser.normalizePairOrigin("https://[2001:db8::1]:443") == "https://[2001:db8::1]")
        #expect(FDBDeepLinkParser.normalizePairOrigin("http://[::1]:18080/") == "http://[::1]:18080")
        #expect(FDBDeepLinkParser.normalizePairOrigin("http://[2001:db8::1]:8080") == nil)

        // Space-scoped upstream URIs (vfs/file, kb, tables, ontology, chat, and space-name collision safety)
        #expect(
            FDBDeepLinkParser.parse("fdb://engineering/vfs/file/docs/arch.md")
                == .spaceFile(slug: "engineering", path: "docs/arch.md")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://spaces/engineering/vfs/file/docs/arch.md")
                == .spaceFile(slug: "engineering", path: "docs/arch.md")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://chat/vfs/file/notes/standup.md")
                == .spaceFile(slug: "chat", path: "notes/standup.md")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://sales/kb/playbooks/q4.md")
                == .spaceKB(slug: "sales", path: "playbooks/q4.md")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://sales/tables/tbl_orders")
                == .spaceTable(slug: "sales", tableID: "tbl_orders")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://sales/ontology/Order/ord_1")
                == .spaceOntology(slug: "sales", subpath: "Order/ord_1")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://sales/chat/conv_77")
                == .chat(conversationID: "conv_77")
        )
    }

    @Test("HumanErrorPresenter.redactDiagnostic satisfies 100% of contracts/diagnostics-redaction-golden.json plus iOS paths & cookies")
    func redactsAllADR0009GoldenVectors() throws {
        struct RedactionCase: Decodable {
            let id: String
            let category: String
            let input: String
            let expected: String
            let mustNotContain: [String]

            enum CodingKeys: String, CodingKey {
                case id
                case category
                case input
                case expected
                case mustNotContain = "must_not_contain"
            }
        }
        struct RedactionFixture: Decodable {
            let schemaVersion: String
            let cases: [RedactionCase]

            enum CodingKeys: String, CodingKey {
                case schemaVersion = "schema_version"
                case cases
            }
        }

        let fileURL = URL(fileURLWithPath: #filePath)
        let repoRoot = fileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let goldenURL = repoRoot
            .appendingPathComponent("contracts")
            .appendingPathComponent("diagnostics-redaction-golden.json")

        let fixture = try decoder.decode(RedactionFixture.self, from: Data(contentsOf: goldenURL))
        #expect(fixture.cases.count >= 8)

        for vector in fixture.cases {
            let redacted = HumanErrorPresenter.redactDiagnostic(vector.input)
            #expect(redacted == vector.expected, "Golden redaction mismatch for case \(vector.id)")
            for forbidden in vector.mustNotContain {
                #expect(!redacted.contains(forbidden), "Redacted output leaked \(forbidden) in case \(vector.id)")
            }
        }

        // Additional iOS sandbox container path, Cookie header, and fdb://pair one-time code checks
        // (both code= after origin= AND code= as the very first query item, plus quoted URIs)
        let iosExtra = "path=/var/mobile/Containers/Data/Application/12345678-ABCD-1234-ABCD-1234567890AB/Documents/db.sqlite "
            + "link1=fdb://pair?origin=https%3A%2F%2Fbox.example.com&code=PAIR-ONE-TIME-777 "
            + "link2=fdb://pair?code=PAIR-FIRST-111&origin=https%3A%2F%2Fbox.example.com "
            + "quoted1=\"fdb://pair?code=PAIR-QUOTED-222\" "
            + "quoted2='fdb://pair?origin=https%3A%2F%2Fbox.example.com&code=PAIR-QUOTED-333'\n"
            + "Cookie: fdbase_session=sess_cookie_999; theme=dark"
        let redactedExtra = HumanErrorPresenter.redactDiagnostic(iosExtra)
        #expect(!redactedExtra.contains("12345678-ABCD"))
        #expect(!redactedExtra.contains("PAIR-ONE-TIME-777"))
        #expect(!redactedExtra.contains("PAIR-FIRST-111"))
        #expect(!redactedExtra.contains("PAIR-QUOTED-222"))
        #expect(!redactedExtra.contains("PAIR-QUOTED-333"))
        #expect(redactedExtra.contains("link2=fdb://pair?code=[REDACTED]&origin=https%3A%2F%2Fbox.example.com"))
        #expect(redactedExtra.contains("quoted1=\"fdb://pair?code=[REDACTED]\""))
        #expect(redactedExtra.contains("quoted2='fdb://pair?origin=https%3A%2F%2Fbox.example.com&code=[REDACTED]'"))
        #expect(!redactedExtra.contains("sess_cookie_999"))
        #expect(redactedExtra.contains("/var/mobile/Containers/Data/Application/[REDACTED]/Documents/db.sqlite"))

        // Verify workspace-meetings extension discovery helper
        let manifest = UIManifest(
            extensions: [UIManifestExtension(slug: FDBExtensionSlugs.workspaceMeetings, enabled: true, status: "ready")]
        )
        #expect(manifest.isWorkspaceMeetingsAvailable() == true)
    }

    // MARK: - HumanFormat

    @Test("HumanFormat formats calm timestamps, sizes, approval actions, and caps dot-joins to 2 segments")
    func formatsCalmHumanCopy() {
        let now = Date(timeIntervalSince1970: 1_766_563_200) // fixed reference
        let twoMinutesAgo = now.addingTimeInterval(-125)
        #expect(HumanFormat.relativeTime(from: twoMinutesAgo, relativeTo: now, locale: .zh) == "2 分钟前")
        #expect(HumanFormat.byteSize(1_536) == "1.5 KB")
        #expect(HumanFormat.approvalAction("approval.created") == "发起审批申请")
        #expect(HumanFormat.approvalAction("approval.decided") == "已完成审批")
        #expect(HumanFormat.approvalAction("approval.hitl_resumed") == "已恢复后续执行")
        #expect(HumanFormat.joinCalm(["研发中心", "刚刚更新", "12ms"]) == "研发中心 · 刚刚更新")
    }

    // MARK: - Tone IR Golden Fixture Parity

    @Test("Decodes contracts/tone-ir-golden.json covering all 14 blocks, 9 charts, manifest cases, and XSS keys")
    func decodesToneIRGoldenFixture() throws {
        struct GoldenDocumentCase: Decodable {
            let name: String
            let expectedValid: Bool
            let coveredBlockTypes: [String]?
            let coveredChartTypes: [String]?
            let doc: ToneIRDocument
        }
        struct DegradationCase: Decodable {
            let name: String
            let expectedMobileBehavior: String
            let slotContribution: UIManifestSlot
        }
        struct NegativeCase: Decodable {
            let name: String
            let doc: ToneIRDocument
        }
        struct GoldenFixture: Decodable {
            let standardToneBlockTypes: [String]
            let standardToneChartTypes: [String]
            let goldenDocuments: [GoldenDocumentCase]
            let uiManifestMobileDegradationCases: [DegradationCase]
            let negativeValidationCases: [NegativeCase]

            enum CodingKeys: String, CodingKey {
                case standardToneBlockTypes = "standard_tone_block_types"
                case standardToneChartTypes = "standard_tone_chart_types"
                case goldenDocuments = "golden_documents"
                case uiManifestMobileDegradationCases = "ui_manifest_mobile_degradation_cases"
                case negativeValidationCases = "negative_validation_cases"
            }
        }

        // Navigate from Tests/FDBCoreTests/<file> -> repo root/contracts/tone-ir-golden.json
        let fileURL = URL(fileURLWithPath: #filePath)
        let repoRoot = fileURL
            .deletingLastPathComponent() // FDBCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // repo root
        let goldenURL = repoRoot
            .appendingPathComponent("contracts")
            .appendingPathComponent("tone-ir-golden.json")

        let data = try Data(contentsOf: goldenURL)
        let fixture = try decoder.decode(GoldenFixture.self, from: data)

        #expect(fixture.standardToneBlockTypes.count == 14)
        #expect(Set(fixture.standardToneBlockTypes) == Set(ToneIRBlockType.allCases.map(\.rawValue)))
        #expect(fixture.standardToneChartTypes.count == 9)
        #expect(Set(fixture.standardToneChartTypes) == Set(ToneIRChartType.allCases.map(\.rawValue)))

        // Collect every block type & chart type decoded from golden_documents
        var seenBlocks: Set<ToneIRBlockType> = []
        var seenCharts: Set<ToneIRChartType> = []

        func walk(_ block: ToneIRBlock) {
            if let kind = block.blockType {
                seenBlocks.insert(kind)
            }
            if let chartKind = block.chart?.resolvedChartType {
                seenCharts.insert(chartKind)
            }
            for child in block.children {
                walk(child)
            }
        }

        for docCase in fixture.goldenDocuments {
            #expect(ToneIRDocument.supportedSchemaVersions.contains(docCase.doc.schemaVersion))
            for block in docCase.doc.topLevelBlocks {
                walk(block)
            }
        }

        #expect(seenBlocks == Set(ToneIRBlockType.allCases))
        #expect(seenCharts == Set(ToneIRChartType.allCases))
        #expect(fixture.goldenDocuments.contains { $0.name == "pm.milestones.timeline" })
        #expect(fixture.uiManifestMobileDegradationCases.count >= 4)
        #expect(fixture.uiManifestMobileDegradationCases[1].slotContribution.meta?.mobileFallback?.mode == .summaryCard)
        #expect(fixture.uiManifestMobileDegradationCases[2].slotContribution.meta?.mobileFallback?.mode == .hide)
        let pmGanttCase = fixture.uiManifestMobileDegradationCases.first { $0.name == "l2_iframe_pm_gantt_degrades_to_summary_card" }
        #expect(pmGanttCase?.slotContribution.meta?.mobileFallback?.mode == .summaryCard)

        // Verify XSS object key in negative fixture is preserved in unknownFields for validator rejection
        let xssKeyCase = fixture.negativeValidationCases.first { $0.name == "reject_xss_object_key" }
        #expect(xssKeyCase != nil)
        #expect(xssKeyCase?.doc.blocks.first?.unknownFields.keys.contains("<script>evil()</script>") == true)
    }

    @Test("Mobile User-Agent parity and SessionInfo.displayClientLabel handle legacy and native upstream fdbased labels")
    func mobileUserAgentParityAndSessionLabels() {
        let ua = FDBClientUserAgent.iOS(version: "0.2.0")
        #expect(ua.hasPrefix("FDBase-iOS/0.2.0"))
        #expect(ua.contains("iPhone"))
        #expect(ua.contains("iOS"))
        #expect(ua.contains("Mobile"))

        let legacyMobileFallback = SessionInfo(
            id: "s1",
            clientLabel: "Mobile · iOS",
            clientKind: "mobile",
            userAgent: ua
        )
        #expect(legacyMobileFallback.displayClientLabel == "FDBase-iOS")

        let legacyAndroidFallback = SessionInfo(
            id: "s2",
            clientLabel: "Mobile · Android",
            clientKind: "mobile",
            userAgent: "FDBase-Android/0.2.0 (Android; Mobile)"
        )
        #expect(legacyAndroidFallback.displayClientLabel == "FDBase-Android")

        let nativeUpstreamLabel = SessionInfo(
            id: "s3",
            clientLabel: "FDBase iOS",
            clientKind: "mobile",
            userAgent: ua
        )
        #expect(nativeUpstreamLabel.displayClientLabel == "FDBase iOS")
    }

    @Test("Parses expanded M2 workspace deep links (kb, tables, calendar, ontology & canonical resource URIs)")
    func parsesExpandedWorkspaceDeepLinks() {
        #expect(
            FDBDeepLinkParser.parse("fdb://kb/engineering/docs/arch.md")
                == .kb(spaceSlug: "engineering", path: "docs/arch.md")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://tables/tbl_deals?space=sales")
                == .tables(spaceSlug: "sales", tableID: "tbl_deals")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://calendar/ev_42")
                == .calendar(eventID: "ev_42")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://eng/workspace-calendar/event/ev_99")
                == .calendar(eventID: "ev_99")
        )
        #expect(
            FDBDeepLinkParser.parse("fdb://supply/ontology/purchase_order/procurement:po_101")
                == .ontology(spaceSlug: "supply", namespace: "procurement", objectType: "purchase_order", objectID: "po_101")
        )
    }

    @Test("MobileFallbackMode.fromWire maps bare tone_ir and tone_ir_compact without falling back to hide")
    func mobileFallbackModeMapsBareToneIRAndCompact() throws {
        #expect(MobileFallbackMode.fromWire("tone_ir") == .toneIRCompact)
        #expect(MobileFallbackMode.fromWire("  TONE_IR  ") == .toneIRCompact)
        #expect(MobileFallbackMode.fromWire("tone_ir_compact") == .toneIRCompact)
        #expect(MobileFallbackMode.fromWire(" TONE_IR_COMPACT ") == .toneIRCompact)
        #expect(MobileFallbackMode.fromWire("summary_card") == .summaryCard)
        #expect(MobileFallbackMode.fromWire("link") == .link)
        #expect(MobileFallbackMode.fromWire("hide") == .hide)
        #expect(MobileFallbackMode.fromWire("hidden") == .hide)
        #expect(MobileFallbackMode.fromWire("unknown_future_mode") == .hide)
        #expect(MobileFallbackMode.fromWire(nil) == .hide)

        let bareShorthand = try decoder.decode(MobileFallbackPolicy.self, from: Data("\"tone_ir\"".utf8))
        #expect(bareShorthand.mode == .toneIRCompact)

        let compactShorthand = try decoder.decode(MobileFallbackPolicy.self, from: Data("\"tone_ir_compact\"".utf8))
        #expect(compactShorthand.mode == .toneIRCompact)

        let bareObject = try decoder.decode(
            MobileFallbackPolicy.self,
            from: Data(#"{"mode":"tone_ir","title_zh":"原生摘要"}"#.utf8)
        )
        #expect(bareObject.mode == .toneIRCompact)
        #expect(bareObject.titleZh == "原生摘要")

        let slotJSON = """
        {
          "id": "ext_pm_overview",
          "slot": "nav.workspace",
          "extension": "ext-pm",
          "title": "Projects",
          "render_tier": "l2_iframe",
          "entry_url": "/apps/ext-pm/",
          "meta": {
            "platforms": ["web", "desktop"],
            "mobile_fallback": "tone_ir"
          }
        }
        """
        let decodedSlot = try decoder.decode(UIManifestSlot.self, from: Data(slotJSON.utf8))
        #expect(decodedSlot.meta?.mobileFallback?.mode == .toneIRCompact)
    }
}
