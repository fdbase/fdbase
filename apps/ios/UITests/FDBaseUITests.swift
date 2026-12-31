import Foundation
import XCTest

final class FDBaseUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    // MARK: - 1. Default Cold Launch & Onboarding Smoke (Zero XCTSkip)

    @MainActor
    func testHermeticOnboardingSmoke() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = XCUIApplication()
        app.launch()

        let onboardingURL = app.textFields["onboarding_server_url"].firstMatch
        let hubTab = tabButton(for: "hub", in: app)
        let rendered = onboardingURL.waitForExistence(timeout: 8) || hubTab.waitForExistence(timeout: 3)
        XCTAssertTrue(rendered, "FDBase.app should render Onboarding or Hub on cold launch")

        if onboardingURL.exists {
            captureScreenshot(named: "hermetic-01-onboarding.png", directory: screenshotDir)

            let consentSwitch = element(withIdentifier: "onboarding_diagnostics_consent", in: app)
            if scrollToElement(consentSwitch, in: app, maxSwipes: 3) {
                let rawValue = "\(consentSwitch.value ?? "")"
                XCTAssertFalse(
                    rawValue == "1" || rawValue.lowercased() == "true",
                    "Diagnostics opt-in consent must be OFF by default"
                )
            }

            app.swipeDown()
            XCTAssertTrue(waitForHittable(onboardingURL, timeout: 4))
            onboardingURL.tap()
            onboardingURL.typeText("not a valid url")

            let connectBtn = app.buttons["onboarding_connect_btn"].firstMatch
            XCTAssertTrue(waitForHittable(connectBtn, timeout: 4))
            connectBtn.tap()

            let errorText = app.staticTexts.containing(
                NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@ OR label CONTAINS %@", "地址", "格式", "无法")
            ).firstMatch
            XCTAssertTrue(
                errorText.waitForExistence(timeout: 5),
                "Invalid server URL must surface a calm human-readable error message"
            )
        }
    }

    // MARK: - 2. Hub + Chat (Seeded History, L2 Trace, Live SSE Reply + ToneIR)

    @MainActor
    func testHermeticHubAndChatMarkdownFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let hubTab = tabButton(for: "hub", in: app)
        XCTAssertTrue(hubTab.exists, "Hermetic shell must expose fdb.tab.hub")

        let newChatBtn = app.buttons["hub_new_chat_btn"].firstMatch
        XCTAssertTrue(newChatBtn.waitForExistence(timeout: 8), "Hermetic Hub must render hub_new_chat_btn")
        captureScreenshot(named: "hermetic-02-hub.png", directory: screenshotDir)

        let seededConv = buttonOrElement(withIdentifier: "hub_conv_conv_demo_arch", in: app)
        XCTAssertTrue(scrollToElement(seededConv, in: app, maxSwipes: 3), "Seeded conversation row must be visible")
        seededConv.tap()

        let traceToggle = app.buttons["查看过程记录"].firstMatch
        XCTAssertTrue(traceToggle.waitForExistence(timeout: 8), "Seeded assistant reply should expose L2 trace disclosure")
        traceToggle.tap()
        _ = waitForPredicate(NSPredicate(format: "value CONTAINS %@", "已展开"), on: traceToggle, timeout: 3)

        let chatInput = app.textViews["chat_input"].exists ? app.textViews["chat_input"] : app.textFields["chat_input"]
        XCTAssertTrue(chatInput.waitForExistence(timeout: 6), "Chat composer input must be visible")
        chatInput.tap()
        chatInput.typeText("检查发布门禁状态")

        let sendBtn = app.buttons["chat_send_btn"].firstMatch
        XCTAssertTrue(waitForHittable(sendBtn, timeout: 5))
        sendBtn.tap()

        let liveReply = app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "已收到指令", "实时核查结果")
        ).firstMatch
        XCTAssertTrue(liveReply.waitForExistence(timeout: 10), "Live hermetic SSE stream should render assistant reply")

        let toneIRMetric = app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "质量门禁通过率", "工作区发布概览")
        ).firstMatch
        XCTAssertTrue(toneIRMetric.waitForExistence(timeout: 8), "Inline ToneIR document from SSE frame should render")
        captureScreenshot(named: "hermetic-03-chat-sse.png", directory: screenshotDir)

        let backBtn = buttonOrElement(withIdentifier: "chat_back_btn", in: app)
        XCTAssertTrue(backBtn.waitForExistence(timeout: 5), "Chat back button must exist")
        backBtn.tap()
        XCTAssertTrue(newChatBtn.waitForExistence(timeout: 6), "Returning from Chat should restore Hub cleanly")
    }

    // MARK: - 3. Approvals (Pending Item -> Timeline -> Approve -> Badge Decrement)

    @MainActor
    func testHermeticApprovalsQueueFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let approvalsTab = tabButton(for: "approvals", in: app)
        XCTAssertTrue(approvalsTab.waitForExistence(timeout: 6), "Hermetic shell must expose fdb.tab.approvals")
        approvalsTab.tap()

        let targetRow = buttonOrElement(withIdentifier: "approval_row_apv_demo_prod_deploy", in: app)
        XCTAssertTrue(targetRow.waitForExistence(timeout: 8), "Seeded pending approval must render in queue")
        targetRow.tap()

        XCTAssertTrue(app.staticTexts["流转记录"].waitForExistence(timeout: 8), "Approval detail must display timeline")
        let approveBtn = app.buttons["approval_approve_btn"].firstMatch
        XCTAssertTrue(scrollToElement(approveBtn, in: app, maxSwipes: 3), "Approve button must be reachable")
        captureScreenshot(named: "hermetic-04-approval-detail.png", directory: screenshotDir)

        approveBtn.tap()
        XCTAssertTrue(
            app.staticTexts["已批准该项申请"].waitForExistence(timeout: 8),
            "Approving seeded item should succeed deterministically"
        )

        let backBtn = buttonOrElement(withIdentifier: "approval_back_btn", in: app)
        if backBtn.waitForExistence(timeout: 4) {
            backBtn.tap()
        }

        let remainingSecondary = buttonOrElement(withIdentifier: "approval_row_apv_demo_quota_adjust", in: app)
        XCTAssertTrue(
            remainingSecondary.waitForExistence(timeout: 6),
            "Remaining pending approval should remain listed after decrement"
        )
    }

    // MARK: - 4. Spaces (Drill Dir -> Markdown Preview -> Back -> Search -> Open Hit)

    @MainActor
    func testHermeticSpacesExplorerFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let spacesTab = tabButton(for: "spaces", in: app)
        XCTAssertTrue(spacesTab.waitForExistence(timeout: 6), "Hermetic shell must expose fdb.tab.spaces")
        spacesTab.tap()

        let engSpace = buttonOrElement(withIdentifier: "space_row_engineering", in: app)
        XCTAssertTrue(engSpace.waitForExistence(timeout: 8), "Seeded engineering space must appear")
        engSpace.tap()

        let guidesDir = buttonOrElement(withIdentifier: "space_node_guides", in: app)
        XCTAssertTrue(guidesDir.waitForExistence(timeout: 8), "guides directory must appear in space tree")
        guidesDir.tap()

        let welcomeFile = buttonOrElement(withIdentifier: "space_node_welcome.md", in: app)
        XCTAssertTrue(welcomeFile.waitForExistence(timeout: 8), "welcome.md must appear under guides/")
        welcomeFile.tap()

        XCTAssertTrue(app.staticTexts["只读预览"].waitForExistence(timeout: 8), "Markdown read-only preview must render")
        captureScreenshot(named: "hermetic-05-spaces-preview.png", directory: screenshotDir)

        for _ in 0..<3 {
            let backBtn = buttonOrElement(withIdentifier: "spaces_back_btn", in: app)
            if waitForHittable(backBtn, timeout: 3) {
                backBtn.tap()
            }
        }
        XCTAssertTrue(
            waitForHittable(buttonOrElement(withIdentifier: "space_row_engineering", in: app), timeout: 8),
            "Spaces root list must reappear before searching"
        )

        let searchField = app.textFields["spaces_search_input"].firstMatch
        XCTAssertTrue(waitForHittable(searchField, timeout: 8), "Spaces search field must be visible at root")
        searchField.tap()
        if !app.keyboards.firstMatch.waitForExistence(timeout: 2) {
            searchField.tap()
        }
        searchField.typeText("巡检")

        let searchBtn = app.buttons["spaces_search_btn"].firstMatch
        XCTAssertTrue(waitForHittable(searchBtn, timeout: 5))
        searchBtn.tap()

        let hitRow = buttonOrElement(withIdentifier: "space_search_hit_hit_welcome", in: app)
        XCTAssertTrue(hitRow.waitForExistence(timeout: 8), "Search should surface welcome.md hit")
        hitRow.tap()
        XCTAssertTrue(app.staticTexts["只读预览"].waitForExistence(timeout: 8), "Opening search hit should render preview")
    }

    // MARK: - 5. Command Palette (Trigger -> Type Query -> Results -> Navigate)

    @MainActor
    func testHermeticCommandPaletteTriggerFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let trigger = buttonOrElement(withIdentifier: "fdb.command_palette.trigger", in: app)
        XCTAssertTrue(trigger.waitForExistence(timeout: 8), "Hermetic shell must expose fdb.command_palette.trigger")
        trigger.tap()

        let paletteSearch = app.textFields["fdb.command_palette.search"].firstMatch
        XCTAssertTrue(paletteSearch.waitForExistence(timeout: 6), "Command palette search field must open")
        paletteSearch.tap()
        paletteSearch.typeText("资料库")
        captureScreenshot(named: "hermetic-06-command-palette.png", directory: screenshotDir)

        let kbAction = app.buttons.containing(
            NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "fdb.command_palette.item.", "资料库")
        ).firstMatch
        XCTAssertTrue(kbAction.waitForExistence(timeout: 6), "Command palette should filter matching KB quick action")
        kbAction.tap()

        XCTAssertTrue(
            app.textFields["kb_search_input"].waitForExistence(timeout: 8),
            "Selecting KB action from Command Palette should open KB module"
        )
    }

    // MARK: - 6. Voice Capture Bar & Cockpit (Start -> Stop Cleanly)

    @MainActor
    func testHermeticVoiceCaptureBarFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let voiceBar = element(withIdentifier: "fdb.voice.bar", in: app)
        XCTAssertTrue(voiceBar.waitForExistence(timeout: 8), "Voice capture bar fdb.voice.bar must be mounted")
        voiceBar.tap()

        let cockpit = element(withIdentifier: "fdb.voice.cockpit", in: app)
        if !cockpit.waitForExistence(timeout: 4) {
            let openCockpitBtn = buttonOrElement(withIdentifier: "voice_capture_cockpit_btn", in: app)
            if openCockpitBtn.waitForExistence(timeout: 3) {
                openCockpitBtn.tap()
            }
        }
        XCTAssertTrue(cockpit.waitForExistence(timeout: 6), "Voice capture cockpit sheet must open")
        captureScreenshot(named: "hermetic-07-voice-cockpit.png", directory: screenshotDir)

        let startBtn = app.buttons["fdb.voice.cockpit.start"].firstMatch
        if startBtn.waitForExistence(timeout: 4), startBtn.isHittable {
            startBtn.tap()
        }

        let stopBtn = app.buttons["fdb.voice.cockpit.stop"].firstMatch
        XCTAssertTrue(stopBtn.waitForExistence(timeout: 8), "Starting hermetic voice capture should reveal stop button")
        stopBtn.tap()

        XCTAssertTrue(
            startBtn.waitForExistence(timeout: 8) || app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "完成")).firstMatch.waitForExistence(timeout: 4),
            "Stopping hermetic voice capture should finalize cleanly"
        )
    }

    // MARK: - 7. All 4 M2 Workspace Modules from Hub (KB, Tables, Calendar, Ontology)

    @MainActor
    func testHermeticWorkspaceModulesFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let hubTab = tabButton(for: "hub", in: app)

        // 7a. KB
        let kbTile = buttonOrElement(withIdentifier: "hub_module_kb", in: app)
        XCTAssertTrue(scrollToElement(kbTile, in: app, maxSwipes: 3), "Hub must expose hub_module_kb")
        kbTile.tap()

        let kbSearch = app.textFields["kb_search_input"].firstMatch
        XCTAssertTrue(kbSearch.waitForExistence(timeout: 8), "KB module must render kb_search_input")
        kbSearch.tap()
        kbSearch.typeText("巡检")
        app.buttons["kb_search_btn"].firstMatch.tap()

        let kbHit = buttonOrElement(withIdentifier: "kb_hit_hit_welcome", in: app)
        XCTAssertTrue(kbHit.waitForExistence(timeout: 8), "KB search must return welcome.md hit")
        kbHit.tap()
        let kbMarkdownRendered = app.staticTexts["移动端巡检与研发入门指南"].waitForExistence(timeout: 8)
            || app.staticTexts["已发布"].waitForExistence(timeout: 3)
            || app.staticTexts["Markdown"].waitForExistence(timeout: 3)
        XCTAssertTrue(kbMarkdownRendered, "KB hit must open rendered Markdown document preview")
        captureScreenshot(named: "hermetic-08-kb.png", directory: screenshotDir)

        let kbBack = buttonOrElement(withIdentifier: "kb_back_btn", in: app)
        if kbBack.waitForExistence(timeout: 4) { kbBack.tap() }
        if kbBack.waitForExistence(timeout: 3) { kbBack.tap() }
        XCTAssertTrue(hubTab.waitForExistence(timeout: 6), "Hub tab bar must remain intact after KB")

        // 7b. Tables (cards/grid toggle + create record)
        let tablesTile = buttonOrElement(withIdentifier: "hub_module_tables", in: app)
        XCTAssertTrue(scrollToElement(tablesTile, in: app, maxSwipes: 3), "Hub must expose hub_module_tables")
        tablesTile.tap()

        let tableRow = buttonOrElement(withIdentifier: "table_row_tbl_demo_releases", in: app)
        XCTAssertTrue(tableRow.waitForExistence(timeout: 8), "Tables list must render seeded release tracker")
        tableRow.tap()

        XCTAssertTrue(
            element(withIdentifier: "table_card_rec_demo_1", in: app).waitForExistence(timeout: 8),
            "Table cards view must render seeded record"
        )
        let modePicker = element(withIdentifier: "tables_mode_picker", in: app)
        if modePicker.waitForExistence(timeout: 4) {
            let gridSegment = modePicker.buttons.element(boundBy: 1)
            if gridSegment.exists && gridSegment.isHittable {
                gridSegment.tap()
            }
        }
        let createRecordBtn = app.buttons["tables_create_btn"].firstMatch
        XCTAssertTrue(createRecordBtn.waitForExistence(timeout: 6), "Tables create record CTA must exist")
        createRecordBtn.tap()

        let saveRecordBtn = app.buttons["tables_save_record_btn"].firstMatch
        XCTAssertTrue(saveRecordBtn.waitForExistence(timeout: 6), "Create record sheet must open")
        let firstField = app.textFields.firstMatch
        if firstField.waitForExistence(timeout: 4), firstField.isHittable {
            firstField.tap()
            firstField.typeText("自动化回归验证项")
        }
        saveRecordBtn.tap()
        captureScreenshot(named: "hermetic-09-tables.png", directory: screenshotDir)

        let tablesBack = buttonOrElement(withIdentifier: "tables_back_btn", in: app)
        if tablesBack.waitForExistence(timeout: 4) { tablesBack.tap() }
        if tablesBack.waitForExistence(timeout: 3) { tablesBack.tap() }
        XCTAssertTrue(hubTab.waitForExistence(timeout: 6), "Hub tab bar must remain intact after Tables")

        // 7c. Calendar (events + free/busy + create event)
        let calendarTile = buttonOrElement(withIdentifier: "hub_module_calendar", in: app)
        XCTAssertTrue(scrollToElement(calendarTile, in: app, maxSwipes: 3), "Hub must expose hub_module_calendar")
        calendarTile.tap()

        let calEvent = buttonOrElement(withIdentifier: "calendar_event_ev_demo_arch_review", in: app)
        XCTAssertTrue(calEvent.waitForExistence(timeout: 8), "Calendar must render seeded architecture review event")

        let sectionPicker = element(withIdentifier: "calendar_section_picker", in: app)
        if sectionPicker.waitForExistence(timeout: 4) {
            let freeBusySeg = sectionPicker.buttons.element(boundBy: 1)
            if freeBusySeg.exists && freeBusySeg.isHittable {
                freeBusySeg.tap()
            }
        }

        let createEventBtn = app.buttons["calendar_create_btn"].firstMatch
        XCTAssertTrue(createEventBtn.waitForExistence(timeout: 6), "Calendar create button must exist")
        createEventBtn.tap()

        let titleField = app.textFields["calendar_create_title"].firstMatch
        XCTAssertTrue(titleField.waitForExistence(timeout: 6), "Create event sheet must expose title input")
        titleField.tap()
        titleField.typeText("自动化日程核对")

        let submitEventBtn = app.buttons["calendar_create_submit_btn"].firstMatch
        XCTAssertTrue(scrollToElement(submitEventBtn, in: app, maxSwipes: 3))
        submitEventBtn.tap()
        captureScreenshot(named: "hermetic-10-calendar.png", directory: screenshotDir)

        let calBack = buttonOrElement(withIdentifier: "calendar_back_btn", in: app)
        if calBack.waitForExistence(timeout: 4) { calBack.tap() }
        XCTAssertTrue(hubTab.waitForExistence(timeout: 6), "Hub tab bar must remain intact after Calendar")

        // 7d. Ontology (object detail -> linked object -> action dry-run)
        let ontologyTile = buttonOrElement(withIdentifier: "hub_module_ontology", in: app)
        XCTAssertTrue(scrollToElement(ontologyTile, in: app, maxSwipes: 3), "Hub must expose hub_module_ontology")
        ontologyTile.tap()

        let primaryObj = buttonOrElement(withIdentifier: "ontology_object_svc_mobile_gateway", in: app)
        XCTAssertTrue(primaryObj.waitForExistence(timeout: 8), "Ontology must render seeded primary object")
        primaryObj.tap()

        let linkedObj = element(withIdentifier: "ontology_linked_inc_2026_12", in: app)
        XCTAssertTrue(scrollToElement(linkedObj, in: app, maxSwipes: 3), "Ontology detail must show linked incident")

        let actionBtn = buttonOrElement(withIdentifier: "ontology_action_verify_deployment", in: app)
        XCTAssertTrue(scrollToElement(actionBtn, in: app, maxSwipes: 3), "Ontology detail must list verify_deployment action")
        actionBtn.tap()

        let dryRunBtn = app.buttons["ontology_action_dry_run_btn"].firstMatch
        XCTAssertTrue(scrollToElement(dryRunBtn, in: app, maxSwipes: 3), "Action sheet must expose dry-run button")
        dryRunBtn.tap()
        captureScreenshot(named: "hermetic-11-ontology.png", directory: screenshotDir)

        let ontBack = buttonOrElement(withIdentifier: "ontology_back_btn", in: app)
        for _ in 0..<3 {
            if waitForHittable(ontBack, timeout: 3) {
                ontBack.tap()
            }
        }
        XCTAssertTrue(hubTab.waitForExistence(timeout: 6), "Hub tab bar must remain intact after Ontology")
    }

    // MARK: - 8. Settings (Theme Cycle, L2 Diagnostics, Feedback, Session Revoke, Two-Step Logout)

    @MainActor
    func testHermeticSettingsThemeAndLogoutFlow() throws {
        let screenshotDir = configuredScreenshotDir()
        let app = launchHermeticWorkspace()

        let settingsTab = tabButton(for: "settings", in: app)
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 6), "Hermetic shell must expose fdb.tab.settings")
        settingsTab.tap()

        // Light -> Dark -> Light
        let darkBtn = app.buttons["theme_dark_btn"].firstMatch
        let lightBtn = app.buttons["theme_light_btn"].firstMatch
        XCTAssertTrue(darkBtn.waitForExistence(timeout: 6), "Settings theme switcher must render")
        darkBtn.tap()
        XCTAssertTrue(waitForSelected(darkBtn, timeout: 4), "Dark theme button should become selected")
        captureScreenshot(named: "hermetic-12-settings-dark.png", directory: screenshotDir)

        XCTAssertTrue(lightBtn.waitForExistence(timeout: 4))
        lightBtn.tap()
        XCTAssertTrue(waitForSelected(lightBtn, timeout: 4), "Light theme button should become selected")

        // Revoke non-current session
        let revokeSessionBtn = app.buttons["settings_revoke_session_sess_hermetic_02"].firstMatch
        if scrollToElement(revokeSessionBtn, in: app, maxSwipes: 4) {
            revokeSessionBtn.tap()
            XCTAssertTrue(
                waitForPredicate(NSPredicate(format: "exists == false"), on: revokeSessionBtn, timeout: 6),
                "Revoking non-current session should remove it from list"
            )
        }

        // Feedback submit
        let feedbackField = app.textFields["settings_feedback_description"].exists
            ? app.textFields["settings_feedback_description"].firstMatch
            : app.textViews["settings_feedback_description"].firstMatch
        if scrollToElement(feedbackField, in: app, maxSwipes: 4) {
            feedbackField.tap()
            feedbackField.typeText("模拟器自动化回归反馈")
            let submitFeedbackBtn = app.buttons["settings_feedback_submit_btn"].firstMatch
            if scrollToElement(submitFeedbackBtn, in: app, maxSwipes: 2) {
                submitFeedbackBtn.tap()
                let receiptText = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "FB-DEMO-")).firstMatch
                XCTAssertTrue(receiptText.waitForExistence(timeout: 6), "Feedback submission must show ticket receipt")
            }
        }

        // L2 Diagnostics expand
        let diagBtn = app.buttons["诊断与版本信息"].firstMatch
        if scrollToElement(diagBtn, in: app, maxSwipes: 4) {
            diagBtn.tap()
            _ = waitForPredicate(NSPredicate(format: "value CONTAINS %@", "已展开"), on: diagBtn, timeout: 3)
        }

        // Two-step confirmed logout: Cancel must stay in Settings, Confirm must return to Onboarding
        let logoutBtn = logoutButton(in: app)
        XCTAssertTrue(scrollToElement(logoutBtn, in: app, maxSwipes: 5), "fdb.settings.logout must be reachable")
        logoutBtn.tap()

        let cancelBtn = app.buttons["confirm_sheet_cancel"].firstMatch
        XCTAssertTrue(cancelBtn.waitForExistence(timeout: 5), "Logout must present two-step confirmation sheet")
        cancelBtn.tap()
        XCTAssertTrue(logoutBtn.waitForExistence(timeout: 5), "Cancelling logout sheet must stay in Settings")

        logoutBtn.tap()
        let confirmBtn = app.buttons["confirm_sheet_confirm"].firstMatch
        XCTAssertTrue(confirmBtn.waitForExistence(timeout: 5), "Logout confirmation button must appear")
        confirmBtn.tap()

        XCTAssertTrue(
            app.textFields["onboarding_server_url"].waitForExistence(timeout: 8),
            "Confirming logout in hermetic mode must transition cleanly to Onboarding"
        )
    }

    // MARK: - 9. Deep Links (`fdb://approvals`, `fdb://spaces/...`, `fdb://kb`)

    @MainActor
    func testHermeticDeepLinkRoutingFlow() throws {
        let app = launchHermeticWorkspace()

        let approvalsURL = try XCTUnwrap(URL(string: "fdb://approvals"))
        app.open(approvalsURL)
        XCTAssertTrue(
            buttonOrElement(withIdentifier: "approval_row_apv_demo_prod_deploy", in: app).waitForExistence(timeout: 8),
            "fdb://approvals deep link must route to Approvals queue"
        )

        let spaceFileURL = try XCTUnwrap(URL(string: "fdb://spaces/engineering/README.md"))
        app.open(spaceFileURL)
        XCTAssertTrue(
            app.staticTexts["只读预览"].waitForExistence(timeout: 8),
            "fdb://spaces/engineering/README.md deep link must open file preview"
        )

        let kbURL = try XCTUnwrap(URL(string: "fdb://kb"))
        app.open(kbURL)
        XCTAssertTrue(
            app.textFields["kb_search_input"].waitForExistence(timeout: 8),
            "fdb://kb deep link must open KB module"
        )
    }

    // MARK: - Env-Gated Live E2E Verification Against Local `fdbased` (Zero Blocking Sleeps)

    /// Full live end-to-end verification against a real local `fdbased` instance.
    /// Env-gated via `TEST_RUNNER_FDBASE_LIVE_E2E_URL`, `TEST_RUNNER_FDBASE_LIVE_E2E_USERNAME`,
    /// `TEST_RUNNER_FDBASE_LIVE_E2E_PASSWORD` (and optional `TEST_RUNNER_FDBASE_E2E_SCREENSHOT_DIR`
    /// and `TEST_RUNNER_FDBASE_LIVE_E2E_PAIR_URI`); skips cleanly in hermetic CI.
    @MainActor
    func testLiveEndToEndFlows() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let baseURL = env["FDBASE_LIVE_E2E_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !baseURL.isEmpty,
              let username = env["FDBASE_LIVE_E2E_USERNAME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !username.isEmpty,
              let password = env["FDBASE_LIVE_E2E_PASSWORD"],
              !password.isEmpty else {
            throw XCTSkip("Live E2E environment variables not configured; skipping in hermetic CI.")
        }

        let screenshotDir = env["FDBASE_E2E_SCREENSHOT_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let pairURI = env["FDBASE_LIVE_E2E_PAIR_URI"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        let app = XCUIApplication()
        app.launch()

        let initialSettingsTab = tabButton(for: "settings", in: app)
        if initialSettingsTab.waitForExistence(timeout: 2) {
            initialSettingsTab.tap()
            let lightBtn = app.buttons["theme_light_btn"].firstMatch
            if lightBtn.waitForExistence(timeout: 4) {
                lightBtn.tap()
                _ = waitForSelected(lightBtn, timeout: 3)
            }
            let existingLogoutBtn = logoutButton(in: app)
            if scrollToElement(existingLogoutBtn, in: app, maxSwipes: 4) {
                existingLogoutBtn.tap()
                let confirmSheetBtn = app.buttons["confirm_sheet_confirm"].firstMatch
                if confirmSheetBtn.waitForExistence(timeout: 3) {
                    confirmSheetBtn.tap()
                }
            }
        }

        // Flow 1 — Onboarding (/capabilities handshake + password login)
        let urlField = app.textFields["onboarding_server_url"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 10), "Onboarding URL field should be visible")
        captureScreenshot(named: "ios-e2e-01-onboarding-light.png", directory: screenshotDir)

        urlField.tap()
        urlField.typeText(baseURL)

        let connectBtn = app.buttons["onboarding_connect_btn"]
        XCTAssertTrue(connectBtn.waitForExistence(timeout: 5))
        connectBtn.tap()

        let usernameField = app.textFields["onboarding_username"]
        XCTAssertTrue(usernameField.waitForExistence(timeout: 10), "/capabilities handshake should reveal login form")
        usernameField.tap()
        usernameField.typeText(username)

        let passwordField = app.secureTextFields["onboarding_password"]
        XCTAssertTrue(passwordField.waitForExistence(timeout: 5))
        passwordField.tap()
        passwordField.typeText(password)

        let loginBtn = app.buttons["onboarding_login_btn"]
        XCTAssertTrue(scrollToElement(loginBtn, in: app, maxSwipes: 3))
        loginBtn.tap()

        // Flow 2 — Hub (/shell/bootstrap, enterprise BrandPalette, pending badge, recent chats)
        let newChatBtn = app.buttons["hub_new_chat_btn"]
        XCTAssertTrue(waitForHittable(newChatBtn, timeout: 12), "Login should transition cleanly to Hub")
        _ = app.staticTexts["待处理审批"].waitForExistence(timeout: 8)
        captureScreenshot(named: "ios-e2e-02-hub-light.png", directory: screenshotDir)

        // Flow 3 — Chat (live URLSession.bytes SSE + L0 tool summary + ToneL2Disclosure + /read)
        newChatBtn.tap()
        let chatInput = app.textViews["chat_input"].exists ? app.textViews["chat_input"] : app.textFields["chat_input"]
        XCTAssertTrue(chatInput.waitForExistence(timeout: 10), "Chat composer should be visible")
        chatInput.tap()
        chatInput.typeText("请检查当前工作区概览")

        let sendBtn = app.buttons["chat_send_btn"]
        XCTAssertTrue(waitForHittable(sendBtn, timeout: 5))
        sendBtn.tap()

        let traceToggle = app.buttons["查看过程记录"].firstMatch
        XCTAssertTrue(traceToggle.waitForExistence(timeout: 15), "Live SSE reply with L0 tool summary should arrive")
        traceToggle.tap()
        _ = waitForPredicate(NSPredicate(format: "value CONTAINS %@", "已展开"), on: traceToggle, timeout: 3)
        captureScreenshot(named: "ios-e2e-03-chat-sse-light.png", directory: screenshotDir)

        let chatBackBtn = app.buttons["返回"].firstMatch
        XCTAssertTrue(chatBackBtn.waitForExistence(timeout: 5))
        chatBackBtn.tap()

        let spacesTab = tabButton(for: "spaces", in: app)
        XCTAssertTrue(spacesTab.waitForExistence(timeout: 8))

        // Flow 4 — Spaces (tree drill-down -> file preview -> global search + open hit)
        spacesTab.tap()
        let orgAllSpace = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "全员空间")).firstMatch
        XCTAssertTrue(orgAllSpace.waitForExistence(timeout: 10), "Spaces list should load from fdbased")
        orgAllSpace.tap()

        let guidesDir = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "guides")).firstMatch
        XCTAssertTrue(guidesDir.waitForExistence(timeout: 10), "Space root tree should list guides/")
        guidesDir.tap()

        let welcomeFile = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "welcome.md")).firstMatch
        XCTAssertTrue(welcomeFile.waitForExistence(timeout: 10), "guides/ tree should list welcome.md")
        welcomeFile.tap()

        let previewBadge = app.staticTexts["只读预览"]
        XCTAssertTrue(previewBadge.waitForExistence(timeout: 10), "File preview should render welcome.md")
        captureScreenshot(named: "ios-e2e-04-spaces-light.png", directory: screenshotDir)

        for _ in 0..<3 {
            let upBtn = app.buttons["返回上一级"].firstMatch
            if waitForHittable(upBtn, timeout: 3) {
                upBtn.tap()
            }
        }
        let searchInput = app.textFields["spaces_search_input"]
        XCTAssertTrue(waitForHittable(searchInput, timeout: 8), "Spaces search input should be visible")
        searchInput.tap()
        searchInput.typeText("巡检")
        let searchBtn = app.buttons["spaces_search_btn"]
        XCTAssertTrue(waitForHittable(searchBtn, timeout: 5))
        searchBtn.tap()

        _ = app.staticTexts["搜索结果"].waitForExistence(timeout: 6)
        let dailyCheckHit = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "daily-check")).firstMatch
        if dailyCheckHit.waitForExistence(timeout: 5) {
            dailyCheckHit.tap()
            _ = app.staticTexts["只读预览"].waitForExistence(timeout: 8)
            let upBtn = app.buttons["返回上一级"].firstMatch
            if upBtn.waitForExistence(timeout: 3) {
                upBtn.tap()
            }
        }

        // Flow 5 — Approvals (pending queue -> detail + timeline -> Approve -> badge decrement)
        let approvalsTab = tabButton(for: "approvals", in: app)
        XCTAssertTrue(approvalsTab.waitForExistence(timeout: 6))
        approvalsTab.tap()
        let firstApproval = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "版本说明")).firstMatch
        let fallbackApproval = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "巡检脚本")).firstMatch
        let targetApproval = firstApproval.waitForExistence(timeout: 8) ? firstApproval : fallbackApproval
        XCTAssertTrue(targetApproval.waitForExistence(timeout: 8), "Pending approval should appear in queue")
        targetApproval.tap()

        let approveBtn = app.buttons["approval_approve_btn"]
        XCTAssertTrue(scrollToElement(approveBtn, in: app, maxSwipes: 3), "Approval detail actions should render")
        XCTAssertTrue(app.staticTexts["流转记录"].waitForExistence(timeout: 6), "Timeline section should render")
        captureScreenshot(named: "ios-e2e-05-approvals-light.png", directory: screenshotDir)

        approveBtn.tap()
        XCTAssertTrue(app.staticTexts["已批准该项申请"].waitForExistence(timeout: 10), "Online approve should succeed")

        let backToList = app.buttons["返回审批列表"].firstMatch
        if backToList.waitForExistence(timeout: 5) {
            backToList.tap()
        }

        // Flow 6 — Settings (Light -> Dark mode live switch, sessions, L2 diagnostics)
        let settingsTab = tabButton(for: "settings", in: app)
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 6))
        settingsTab.tap()
        let darkBtn = app.buttons["theme_dark_btn"].firstMatch
        XCTAssertTrue(darkBtn.waitForExistence(timeout: 8), "Settings theme switcher should be visible")
        darkBtn.tap()
        _ = waitForSelected(darkBtn, timeout: 4)

        let diagBtn = app.buttons["诊断与版本信息"].firstMatch
        if scrollToElement(diagBtn, in: app, maxSwipes: 3) {
            diagBtn.tap()
            _ = waitForPredicate(NSPredicate(format: "value CONTAINS %@", "已展开"), on: diagBtn, timeout: 3)
        }
        app.swipeDown()
        _ = waitForHittable(darkBtn, timeout: 3)
        captureScreenshot(named: "ios-e2e-06-settings-dark.png", directory: screenshotDir)

        let hubTab = tabButton(for: "hub", in: app)
        XCTAssertTrue(hubTab.waitForExistence(timeout: 5))
        hubTab.tap()
        _ = app.buttons["hub_new_chat_btn"].waitForExistence(timeout: 5)
        let recentChatRow = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "发版前巡检沟通")).firstMatch
        let fallbackChatRow = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "新对话")).firstMatch
        let chatTarget = fallbackChatRow.waitForExistence(timeout: 4) ? fallbackChatRow : recentChatRow
        if chatTarget.waitForExistence(timeout: 6) {
            chatTarget.tap()
            let darkTrace = app.buttons["查看过程记录"].firstMatch
            if darkTrace.waitForExistence(timeout: 6) {
                darkTrace.tap()
                _ = waitForPredicate(NSPredicate(format: "value CONTAINS %@", "已展开"), on: darkTrace, timeout: 3)
            }
            captureScreenshot(named: "ios-e2e-03-chat-sse-dark.png", directory: screenshotDir)
            let backBtn = app.buttons["返回"].firstMatch
            if backBtn.waitForExistence(timeout: 3) {
                backBtn.tap()
            }
        }

        // Flow 7 — fdb://pair two-step anti-CSRF deep link confirmation sheet
        let resolvedPairURI: String?
        if let pairURI, !pairURI.isEmpty {
            resolvedPairURI = pairURI
        } else {
            resolvedPairURI = await Self.mintFreshPairURI(baseURL: baseURL, username: username, password: password)
        }
        if let resolvedPairURI, let parsedPairURL = URL(string: resolvedPairURI) {
            app.open(parsedPairURL)
            let confirmSheetBtn = app.buttons["pair_confirm_btn"]
            XCTAssertTrue(
                waitForHittable(confirmSheetBtn, timeout: 12),
                "fdb://pair deep link MUST show two-step confirmation sheet before redeeming"
            )
            captureScreenshot(named: "ios-e2e-07-pair-confirm-dark.png", directory: screenshotDir)

            confirmSheetBtn.tap()
            XCTAssertTrue(
                app.buttons["hub_new_chat_btn"].waitForExistence(timeout: 12),
                "Confirming pair sheet should redeem and land cleanly in Hub"
            )
        }

        // Flow 8 — Clean Logout (wipes Keychain + SQLite WAL, returns to Onboarding)
        let shouldSkipLogout = env["FDBASE_E2E_KEEP_SESSION_FOR_OFFLINE_TEST"] == "1"
        if !shouldSkipLogout {
            let finalSettingsTab = tabButton(for: "settings", in: app)
            XCTAssertTrue(finalSettingsTab.waitForExistence(timeout: 6))
            finalSettingsTab.tap()
            let finalLogoutBtn = logoutButton(in: app)
            XCTAssertTrue(scrollToElement(finalLogoutBtn, in: app, maxSwipes: 5), "Logout button should be reachable")
            finalLogoutBtn.tap()
            let confirmLogoutBtn = app.buttons["confirm_sheet_confirm"].firstMatch
            if confirmLogoutBtn.waitForExistence(timeout: 3) {
                confirmLogoutBtn.tap()
            }
            XCTAssertTrue(
                app.textFields["onboarding_server_url"].waitForExistence(timeout: 10),
                "Logout should wipe credentials and return cleanly to Onboarding"
            )
        }
    }

    /// Env-gated offline resilience verification (invoked while local `fdbased` is stopped):
    /// verifies Hub restores cached conversations & surfaces the gentle offline banner without crashing.
    @MainActor
    func testOfflineCacheResilience() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["FDBASE_E2E_OFFLINE_CHECK"] == "1" else {
            throw XCTSkip("Offline resilience check not requested.")
        }
        let screenshotDir = env["FDBASE_E2E_SCREENSHOT_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        let app = XCUIApplication()
        app.launch()

        let offlineBanner = app.staticTexts["当前处于离线模式"]
        XCTAssertTrue(offlineBanner.waitForExistence(timeout: 12), "Hub should display gentle offline banner when server is unreachable")
        XCTAssertTrue(app.staticTexts["最近对话"].waitForExistence(timeout: 5), "Hub should retain cached conversations offline")
        captureScreenshot(named: "ios-e2e-08-offline-hub-dark.png", directory: screenshotDir)
    }

    /// Env-gated clean logout verification: taps Logout in Settings and asserts return to Onboarding.
    @MainActor
    func testCleanLogoutFlow() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["FDBASE_E2E_LOGOUT_CHECK"] == "1" else {
            throw XCTSkip("Clean logout check not requested.")
        }

        let app = XCUIApplication()
        app.launch()

        let settingsTab = tabButton(for: "settings", in: app)
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 10), "Authenticated session should restore before logout")
        settingsTab.tap()

        let targetLogoutBtn = logoutButton(in: app)
        XCTAssertTrue(scrollToElement(targetLogoutBtn, in: app, maxSwipes: 5), "Logout button should be reachable")
        targetLogoutBtn.tap()

        let confirmBtn = app.buttons["confirm_sheet_confirm"].firstMatch
        if confirmBtn.waitForExistence(timeout: 3) {
            confirmBtn.tap()
        }

        XCTAssertTrue(
            app.textFields["onboarding_server_url"].waitForExistence(timeout: 10),
            "Logout should wipe Keychain & SQLite WAL and return cleanly to Onboarding"
        )
    }

    // MARK: - Zero-Sleep Condition Wait & Query Helpers

    @MainActor
    private func launchHermeticWorkspace() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments.append("--uitest-hermetic")
        app.launch()

        let hubTab = tabButton(for: "hub", in: app)
        XCTAssertTrue(
            hubTab.waitForExistence(timeout: 10),
            "Hermetic workspace (--uitest-hermetic) must boot cleanly and expose fdb.tab.hub"
        )
        return app
    }

    private func configuredScreenshotDir() -> String? {
        let raw = ProcessInfo.processInfo.environment["FDBASE_E2E_SCREENSHOT_DIR"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (raw?.isEmpty == false) ? raw : nil
    }

    @MainActor
    private func element(withIdentifier identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    @MainActor
    private func buttonOrElement(withIdentifier identifier: String, in app: XCUIApplication) -> XCUIElement {
        let buttonMatch = app.buttons.matching(identifier: identifier).firstMatch
        if buttonMatch.exists {
            return buttonMatch
        }
        return app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    @MainActor
    private func tabButton(for slug: String, in app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "identifier IN %@", ["fdb.tab.\(slug)", "tab_\(slug)"])
        return app.buttons.matching(predicate).firstMatch
    }

    @MainActor
    private func logoutButton(in app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "identifier IN %@", ["fdb.settings.logout", "settings_logout_btn"])
        return app.buttons.matching(predicate).firstMatch
    }

    @MainActor
    private func waitForPredicate(
        _ predicate: NSPredicate,
        on object: Any,
        timeout: TimeInterval
    ) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: object)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    @MainActor
    private func waitForHittable(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        waitForPredicate(
            NSPredicate(format: "exists == true AND isHittable == true"),
            on: element,
            timeout: timeout
        )
    }

    @MainActor
    private func waitForSelected(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        waitForPredicate(
            NSPredicate(format: "exists == true AND isSelected == true"),
            on: element,
            timeout: timeout
        )
    }

    private static func mintFreshPairURI(baseURL: String, username: String, password: String) async -> String? {
        let trimmedBase = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
        guard let loginURL = URL(string: "\(trimmedBase)/api/v1/auth/login"),
              let pairURL = URL(string: "\(trimmedBase)/api/v1/auth/pair-codes") else {
            return nil
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 10
        let session = URLSession(configuration: config)

        do {
            var loginReq = URLRequest(url: loginURL)
            loginReq.httpMethod = "POST"
            loginReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
            loginReq.setValue(trimmedBase, forHTTPHeaderField: "Origin")
            loginReq.httpBody = try JSONSerialization.data(withJSONObject: [
                "username": username,
                "password": password,
            ])
            let (_, loginResp) = try await session.data(for: loginReq)
            guard let httpResp = loginResp as? HTTPURLResponse,
                  (200...299).contains(httpResp.statusCode) else {
                return nil
            }

            var pairReq = URLRequest(url: pairURL)
            pairReq.httpMethod = "POST"
            pairReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
            pairReq.setValue(trimmedBase, forHTTPHeaderField: "Origin")
            pairReq.httpBody = Data("{\"expires_in_sec\":120}".utf8)
            let (pairData, pairResp) = try await session.data(for: pairReq)
            guard let pairHTTP = pairResp as? HTTPURLResponse,
                  (200...299).contains(pairHTTP.statusCode),
                  let obj = try JSONSerialization.jsonObject(with: pairData) as? [String: Any],
                  let uri = obj["pair_uri"] as? String else {
                return nil
            }
            return uri
        } catch {
            return nil
        }
    }

    @MainActor
    private func scrollToElement(
        _ element: XCUIElement,
        in app: XCUIApplication,
        maxSwipes: Int
    ) -> Bool {
        if element.exists && element.isHittable {
            return true
        }
        for _ in 0..<maxSwipes {
            app.swipeUp()
            if waitForHittable(element, timeout: 1.5) {
                return true
            }
        }
        return element.exists
    }

    @MainActor
    private func captureScreenshot(named filename: String, directory: String?) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = filename
        attachment.lifetime = .keepAlways
        add(attachment)

        if let directory, !directory.isEmpty {
            let dirURL = URL(fileURLWithPath: directory, isDirectory: true)
            try? FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
            let fileURL = dirURL.appendingPathComponent(filename)
            try? screenshot.pngRepresentation.write(to: fileURL, options: .atomic)
        }
    }
}
