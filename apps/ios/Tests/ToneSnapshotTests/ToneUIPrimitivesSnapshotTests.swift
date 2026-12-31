import SwiftUI
import Testing
import ToneUI

@Suite("ToneUI Primitives Snapshot Regression (iPhone 17: Light, Dark & Accessibility XXL)")
struct ToneUIPrimitivesSnapshotTests {
    @MainActor
    @Test("All ToneUI primitive components match committed baselines across Light, Dark, and Accessibility XXL")
    func verifiesAllToneUIPrimitives() throws {
        var allRecords: [ToneSnapshotRecord] = []

        let fixtures: [(name: String, theme: ToneTheme, expectA11yGrowth: Bool, builder: @MainActor () -> AnyView)] = [
            (
                name: "tone_buttons_and_icons",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            ToneButton("确认提交", systemImage: "checkmark", variant: .primary, fullWidth: true) {}
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ToneButton("次要操作", variant: .secondary) {}
                                ToneButton("轻按钮", variant: .ghost) {}
                            }
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ToneButton("删除", variant: .danger) {}
                                ToneButton("撤回", variant: .dangerOutline) {}
                                ToneIconButton(systemImage: "slider.horizontal.3", accessibilityLabel: "筛选", isBordered: true) {}
                            }
                            ToneButton("不可用状态", variant: .primary, isDisabled: true, fullWidth: true) {}
                        }
                    )
                }
            ),
            (
                name: "tone_cards_and_dividers",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            ToneCard(elevation: .standard) {
                                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                                    Text("标准实底卡片")
                                        .toneFont(.base, weight: .semibold)
                                    ToneDivider(subtle: true)
                                    Text("遵循 Solid-First 与 90/9/1 视觉层级，拒绝毛玻璃滥用。")
                                        .toneFont(.caption, weight: .regular)
                                }
                            }
                            ToneCard(elevation: .elevated) {
                                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                                    Text("抬升浮层卡片")
                                        .toneFont(.base, weight: .semibold)
                                    ToneDivider()
                                    Text("用于高优先级摘要与独立操作面板。")
                                        .toneFont(.caption, weight: .regular)
                                }
                            }
                        }
                    )
                }
            ),
            (
                name: "tone_inputs_and_segmented",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            ToneSegmentedControl(
                                options: ["概览", "审批", "空间"],
                                selection: .constant("审批"),
                                title: { $0 }
                            )
                            ToneTextField(
                                label: "空间名称",
                                placeholder: "输入工作空间名称",
                                text: .constant("外贸履约中心"),
                                helperText: "仅对当前组织成员可见"
                            )
                            ToneTextField(
                                label: "折扣比例",
                                placeholder: "0 - 15%",
                                text: .constant("25%"),
                                errorMessage: "折扣超出自动放行阈值，需要提交审批"
                            )
                        }
                    )
                }
            ),
            (
                name: "tone_chips_and_badges",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ToneChip("全部", isSelected: true) {}
                                ToneChip("待审批", systemImage: "clock", isSelected: false) {}
                                ToneChip("高风险", isSelected: false) {}
                            }
                            HStack(spacing: ToneTokens.Spacing.space1_5) {
                                ToneBadge("默认", tone: .neutral)
                                ToneBadge("通过", tone: .success)
                                ToneBadge("警告", tone: .warning)
                            }
                            HStack(spacing: ToneTokens.Spacing.space1_5) {
                                ToneBadge("高危", tone: .danger)
                                ToneBadge("提示", tone: .info)
                                ToneBadge("AI 协助", tone: .ai)
                            }
                        }
                    )
                }
            ),
            (
                name: "tone_banners_and_empty_state",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            ToneInlineBanner(
                                title: "离线只读模式",
                                message: "当前展示本地缓存内容，恢复联网后将自动同步。",
                                tone: .warning
                            )
                            ToneInlineBanner(
                                title: "智能摘要已就绪",
                                message: "已基于最新合同变更生成审阅建议。",
                                tone: .ai
                            )
                            ToneEmptyState(
                                systemImage: "checkmark.seal",
                                title: "暂无待处理审批",
                                message: "所有高风险操作均已处理完成。",
                                actionTitle: "刷新列表",
                                action: {}
                            )
                        }
                    )
                }
            ),
            (
                name: "tone_error_and_l2_disclosure",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            ToneErrorView(
                                model: ToneErrorUiModel(
                                    title: "提交未能完成",
                                    message: "请检查标红字段并重试。",
                                    actionLabel: "重新提交",
                                    diagnostic: "request_id=req_snap_001 status=422",
                                    fieldErrors: [
                                        ToneFieldErrorItem(field: "name", label: "名称", message: "不能为空"),
                                    ]
                                ),
                                onAction: {}
                            )
                            ToneL2Disclosure(title: "查看技术详情", initiallyExpanded: true) {
                                Text("schema=tone.blocks/v1 · build=snapshot")
                                    .toneFont(.code, weight: .regular)
                            }
                        }
                    )
                }
            ),
            (
                name: "tone_chrome_header_tabbar_sheet",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            ToneHeaderBar(
                                title: "个人指挥中心",
                                subtitle: "今日 3 项待办",
                                trailing: {
                                    ToneBadge("3 待审", tone: .warning)
                                }
                            )
                            ToneTabBar(
                                items: [
                                    ToneTabItem(id: "hub", title: "指挥中心", systemImage: "square.grid.2x2"),
                                    ToneTabItem(id: "approvals", title: "审批", systemImage: "checkmark.square", badgeCount: 5),
                                    ToneTabItem(id: "spaces", title: "空间", systemImage: "folder"),
                                    ToneTabItem(id: "settings", title: "设置", systemImage: "slider.horizontal.3"),
                                ],
                                selectedID: .constant("approvals")
                            )
                            ToneSheet(title: "快速筛选", onClose: {}) {
                                Text("实底抬升抽屉容器，带 36×4pt 连续曲率把手。")
                                    .toneFont(.caption, weight: .regular)
                            }
                        }
                    )
                }
            ),
            (
                name: "tone_markdown_gfm",
                theme: .default,
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        ToneMarkdownView(
                            content: """
                            ## 季度履约摘要
                            - 已完成 **18** 项关键里程碑
                            - 待审特批折扣：`6.5%`

                            | 区域 | 订单额 | 毛利率 |
                            | --- | ---: | ---: |
                            | 欧洲 | $412,000 | 24.8% |
                            | 北美 | $389,500 | 26.1% |

                            ```swift
                            let status = "ready"
                            ```
                            """
                        )
                    )
                }
            ),
            (
                name: "tone_brand_override_wcag",
                theme: ToneTheme(
                    brandOverride: ToneBrandOverride(
                        canvasLight: "#F8F9FA",
                        canvasDark: "#0B0C0E",
                        surfaceLight: "#FFFFFF",
                        surfaceDark: "#15171A",
                        accentColor: "#0052CC",
                        accentColorDark: "#FFC53D"
                    )
                ),
                expectA11yGrowth: true,
                builder: {
                    AnyView(
                        ToneCard {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                                Text("企业白标皮肤覆盖")
                                    .toneFont(.base, weight: .semibold)
                                ToneButton("批准方案", variant: .primary, fullWidth: true) {}
                                ToneBadge("WCAG AA", tone: .success)
                            }
                        }
                    )
                }
            ),
        ]

        for fixture in fixtures {
            var perTrait: [ToneSnapshotTrait: ToneSnapshotRecord] = [:]
            for trait in ToneSnapshotTrait.allCases {
                let record = try ToneSnapshotEngine.capture(
                    name: fixture.name,
                    trait: trait,
                    theme: fixture.theme
                ) {
                    fixture.builder()
                }
                perTrait[trait] = record
                allRecords.append(record)
            }
            ToneSnapshotEngine.assertTraitMatrixCoherence(
                name: fixture.name,
                recordsByTrait: perTrait,
                expectA11yHeightGrowth: fixture.expectA11yGrowth
            )
        }

        try ToneSnapshotEngine.verifySuite(
            suiteFileName: "tone-ui-primitives.snapshots.json",
            records: allRecords
        )
    }
}
