/**
 * ApprovalsView — Standalone Unified HITL Approval Center (ROADMAP §7 P1-2).
 *
 * Aggregates:
 * - Bot write operations (`bot_write`)
 * - Local high-risk delegations (`node_run_task` / `local_exec` + native Shim HITL)
 * - MemoryHub proposals (`memory_proposal`)
 * - ManifestV2 plugin permission requests (`plugin_permission`)
 *
 * Supports filtering by category / risk level / status / search query, full context &
 * parameter preview, and one-click Approve / Reject with audit notes.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeSpaceId,
  clearApprovalNotification,
  pushToast,
  syncApprovalsPendingState,
} from "../lib/store";
import type { ApprovalItem, ShimSessionInfo } from "../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
} from "../ui";
import { ApprovalDetailDrawer } from "./approvals/ApprovalDetailDrawer";
import {
  type ApprovalCategoryFilter,
  type ApprovalRiskFilter,
  type ApprovalStatusFilter,
  categoryLabel,
  filterApprovals,
  fromServerApproval,
  fromShimSessions,
  riskLabel,
  statusLabel,
  type UnifiedApprovalRecord,
} from "./approvals/approvalsModel";

export function ApprovalsView(): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  const records = signal<UnifiedApprovalRecord[]>([]);
  const loading = signal(false);
  const submitting = signal(false);
  const selectedId = signal<string | null>(null);

  const categoryFilter = signal<ApprovalCategoryFilter>("all");
  const riskFilter = signal<ApprovalRiskFilter>("all");
  const statusFilter = signal<ApprovalStatusFilter>("pending");
  const searchDraft = signal("");
  const searchQuery = signal("");

  const loadApprovals = async () => {
    loading.set(true);
    try {
      const spaceId = activeSpaceId();
      const [serverRes, shimRes] = await Promise.all([
        apiClient
          .listApprovals(spaceId)
          .catch(() => ({ approvals: [] as ApprovalItem[] })),
        nativeBridge.shimList().catch(() => [] as ShimSessionInfo[]),
      ]);
      const merged = [
        ...fromShimSessions(shimRes, isZh()),
        ...serverRes.approvals.map(fromServerApproval),
      ];
      records.set(merged);
      syncApprovalsPendingState(
        merged
          .filter((r) => r.status === "pending")
          .map((r) => ({
            id: r.id,
            title: r.title,
            summary: r.payloadPreview || r.toolName,
            createdAt: r.createdAt,
          })),
      );
      if (!selectedId() && merged.length > 0) {
        selectedId.set(merged[0].id);
      }
    } finally {
      loading.set(false);
    }
  };

  void loadApprovals();

  const filteredRecords = computed<UnifiedApprovalRecord[]>(() =>
    filterApprovals(records(), {
      category: categoryFilter(),
      risk: riskFilter(),
      status: statusFilter(),
      query: searchQuery(),
    }),
  );

  const selectedRecord = computed<UnifiedApprovalRecord | null>(() => {
    const id = selectedId();
    const list = filteredRecords();
    if (id) {
      const hit = records().find((r) => r.id === id);
      if (hit) return hit;
    }
    return list[0] ?? null;
  });

  const pendingCount = computed(() => records().filter((r) => r.status === "pending").length);
  const highRiskPendingCount = computed(
    () => records().filter((r) => r.status === "pending" && r.riskLevel === "high").length,
  );
  const decidedCount = computed(() => records().filter((r) => r.status !== "pending").length);

  const categoryTabs = () => [
    { value: "all" as ApprovalCategoryFilter, label: isZh() ? "全部类型" : "All Types" },
    { value: "bot_write" as ApprovalCategoryFilter, label: isZh() ? "Bot 写操作" : "Bot Write" },
    { value: "local_exec" as ApprovalCategoryFilter, label: isZh() ? "本机高危委托" : "Local Exec" },
    { value: "memory_proposal" as ApprovalCategoryFilter, label: isZh() ? "记忆提案" : "Memory" },
    { value: "plugin_permission" as ApprovalCategoryFilter, label: isZh() ? "插件权限" : "Plugin Perm" },
  ];

  const riskItems = () => [
    { value: "all" as ApprovalRiskFilter, label: isZh() ? "全部风险" : "All Risks", testID: "approvals-risk-all" },
    { value: "high" as ApprovalRiskFilter, label: isZh() ? "高危" : "High", testID: "approvals-risk-high" },
    { value: "medium" as ApprovalRiskFilter, label: isZh() ? "中危" : "Medium", testID: "approvals-risk-medium" },
    { value: "low" as ApprovalRiskFilter, label: isZh() ? "低危" : "Low", testID: "approvals-risk-low" },
  ];

  const statusItems = () => [
    { value: "pending" as ApprovalStatusFilter, label: isZh() ? "待审批" : "Pending", testID: "approvals-status-pending" },
    { value: "approved" as ApprovalStatusFilter, label: isZh() ? "已批准" : "Approved", testID: "approvals-status-approved" },
    { value: "rejected" as ApprovalStatusFilter, label: isZh() ? "已拒绝" : "Rejected", testID: "approvals-status-rejected" },
    { value: "all" as ApprovalStatusFilter, label: isZh() ? "全部状态" : "All", testID: "approvals-status-all" },
  ];

  const handleDecide = async (
    item: UnifiedApprovalRecord,
    decision: "approved" | "rejected",
    note: string,
  ) => {
    submitting.set(true);
    try {
      if (item.source === "local_shim" && item.shimSessionId) {
        await nativeBridge.shimResolveHitl(
          item.shimSessionId,
          item.id,
          decision === "approved" ? "allow_once" : "deny",
        );
      } else {
        await apiClient.decideApproval(item.id, decision, note || undefined);
      }
      records.update((list) =>
        list.map((r) =>
          r.id === item.id
            ? { ...r, status: decision, decisionNote: note || r.decisionNote }
            : r,
        ),
      );
      clearApprovalNotification(item.id);
      pushToast({
        title:
          decision === "approved"
            ? isZh()
              ? `已批准「${item.title}」`
              : `Approved "${item.title}"`
            : isZh()
              ? `已拒绝「${item.title}」`
              : `Rejected "${item.title}"`,
        severity: decision === "approved" ? "success" : "warning",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "审批提交失败" : "Approval decision failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      submitting.set(false);
    }
  };

  const resetFilters = () => {
    categoryFilter.set("all");
    riskFilter.set("all");
    statusFilter.set("all");
    searchDraft.set("");
    searchQuery.set("");
  };

  return (
    <Scroll testID="approvals-view" class="flex-1 bg-background" contentClass="px-8 py-6 gap-5">
      {/* Header + Refresh */}
      <View class="flex-row items-center justify-between gap-4">
        <View class="gap-1">
          <Text class="text-2xl font-semibold text-foreground">
            {isZh() ? "审批中心 (HITL)" : "Approval Center (HITL)"}
          </Text>
          <Text class="text-sm text-ink-secondary">
            {isZh()
              ? "统一收口 Bot 写操作、本机高危委托、记忆提案与插件权限申请"
              : "Unified review for Bot writes, local delegations, memory proposals, and plugin permissions"}
          </Text>
        </View>
        <ToneButton
          testID="approvals-refresh-btn"
          variant="secondary"
          size="sm"
          disabled={loading()}
          label={isZh() ? "刷新" : "Refresh"}
          onPress={() => void loadApprovals()}
        />
      </View>

      {/* Summary Metrics Strip */}
      <View class="flex-row gap-3">
        <View style={G2} class="flex-1 rounded-[14px] bg-surface border border-border px-4 py-3 gap-0.5">
          <Text class="text-xs text-ink-tertiary">{isZh() ? "待审批" : "Pending"}</Text>
          <Text testID="approvals-kpi-pending" class="text-2xl font-semibold text-foreground tabular-nums">
            {String(pendingCount())}
          </Text>
        </View>
        <View style={G2} class="flex-1 rounded-[14px] bg-surface border border-border px-4 py-3 gap-0.5">
          <Text class="text-xs text-ink-tertiary">{isZh() ? "高危待审" : "High-Risk Pending"}</Text>
          <Text testID="approvals-kpi-high" class="text-2xl font-semibold text-destructive tabular-nums">
            {String(highRiskPendingCount())}
          </Text>
        </View>
        <View style={G2} class="flex-1 rounded-[14px] bg-surface border border-border px-4 py-3 gap-0.5">
          <Text class="text-xs text-ink-tertiary">{isZh() ? "已处理" : "Decided"}</Text>
          <Text testID="approvals-kpi-decided" class="text-2xl font-semibold text-foreground tabular-nums">
            {String(decidedCount())}
          </Text>
        </View>
      </View>

      {/* Category Capsule Tabs + Search */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View testID="approvals-category-tabs" class="flex-row items-center gap-1.5 flex-wrap">
          <Each of={categoryTabs()} key={(tab) => tab.value}>
            {(tab) => {
              const active = () => categoryFilter() === tab().value;
              return (
                <Button
                  testID={`approvals-cat-${tab().value}`}
                  selected={active()}
                  style={MOTION.press}
                  onPress={() => categoryFilter.set(tab().value)}
                  class={`h-8 px-3 rounded-full items-center justify-center ${
                    active() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text
                    class={`text-sm ${active() ? "font-medium text-foreground" : "text-ink-secondary"}`}
                  >
                    {tab().label}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        <View class="w-[240px] shrink-0">
          <ToneInput
            testID="approvals-search-input"
            value={searchDraft()}
            placeholder={isZh() ? "搜索工具名、标题或参数..." : "Search tool, title, payload..."}
            prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
            onChange={(val) => searchDraft.set(val)}
            onCommittedChange={(val) => searchQuery.set(val)}
          />
        </View>
      </View>

      {/* Risk & Status Segmented Filters */}
      <View class="flex-row items-center gap-3 flex-wrap">
        <ToneSegmented
          testID="approvals-status-filter"
          items={statusItems()}
          value={statusFilter}
          onChange={(v) => statusFilter.set(v)}
        />
        <ToneSegmented
          testID="approvals-risk-filter"
          items={riskItems()}
          value={riskFilter}
          onChange={(v) => riskFilter.set(v)}
        />
      </View>

      {/* Split Workspace: Approval List (Left) + Detail Drawer (Right) */}
      <View class="flex-row items-start gap-4">
        <View testID="approvals-list" class="flex-1 min-w-0 gap-2">
          <If
            when={filteredRecords().length > 0}
            else={
              <ToneEmpty
                title={isZh() ? "暂无匹配的审批单" : "No matching approvals"}
                description={
                  isZh()
                    ? "当前筛选条件下没有审批记录，可切换状态或清除筛选查看全部历史。"
                    : "Try switching status or clearing filters to view all approvals."
                }
                actionLabel={isZh() ? "重置筛选" : "Reset Filters"}
                onAction={resetFilters}
              />
            }
          >
            <Each of={filteredRecords()} key={(item) => item.id}>
              {(item) => {
                const isSelected = () => selectedRecord()?.id === item().id;
                return (
                  <Button
                    testID={`approval-row-${item().id}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => selectedId.set(item().id)}
                    class={`w-full rounded-[14px] p-3.5 gap-2 border ${
                      isSelected()
                        ? "bg-tint-field border-cobalt"
                        : "bg-surface border-border hover:bg-tint-field/60"
                    }`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="flex-1 text-sm font-semibold text-foreground truncate">
                        {item().title}
                      </Text>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <ToneBadge
                          label={riskLabel(item().riskLevel, isZh())}
                          tone={
                            item().riskLevel === "high"
                              ? "danger"
                              : item().riskLevel === "medium"
                                ? "warning"
                                : "neutral"
                          }
                        />
                        <ToneBadge
                          label={statusLabel(item().status, isZh())}
                          tone={
                            item().status === "approved"
                              ? "success"
                              : item().status === "rejected"
                                ? "danger"
                                : "warning"
                          }
                        />
                      </View>
                    </View>
                    <View class="flex-row items-center gap-2">
                      <ToneBadge label={categoryLabel(item().category, isZh())} tone="accent" />
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {item().toolName}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-secondary truncate">{item().payloadPreview}</Text>
                  </Button>
                );
              }}
            </Each>
          </If>
        </View>

        <ApprovalDetailDrawer
          item={selectedRecord}
          submitting={submitting}
          onDecide={(item, decision, note) => void handleDecide(item, decision, note)}
        />
      </View>
    </Scroll>
  );
}

export default ApprovalsView;
