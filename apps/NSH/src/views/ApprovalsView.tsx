/**
 * ApprovalsView — Unified Approval Log embedded in Settings → Approval Log.
 *
 * Aggregates server-side approvals (`apiClient.listApprovals`) and local Shim HITL
 * delegations (`nativeBridge.shimList`) into a restrained list + detail workspace.
 * Empty states hide the detail pane to avoid OA-style empty chrome.
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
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
  type ApprovalRiskFilter,
  type ApprovalStatusFilter,
  filterApprovals,
  fromServerApproval,
  fromShimSessions,
  riskLabel,
  statusLabel,
  type UnifiedApprovalRecord,
} from "./approvals/approvalsModel";

export interface ApprovalsViewProps {
  /** When mounted inside SettingsView, omit outer scroll container and page margins. */
  embedded?: boolean;
}

export function ApprovalsView(props: ApprovalsViewProps = {}): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  const records = signal<UnifiedApprovalRecord[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const submitting = signal(false);
  const selectedId = signal<string | null>(null);

  const riskFilter = signal<ApprovalRiskFilter>("all");
  const statusFilter = signal<ApprovalStatusFilter>("pending");
  const searchDraft = signal("");
  const searchQuery = signal("");

  let reqSeq = 0;
  let lastLoadedSpaceId: string | null = null;

  const loadApprovals = async (targetSpaceId = activeSpaceId()) => {
    const seq = ++reqSeq;
    const spaceChanged = lastLoadedSpaceId !== null && lastLoadedSpaceId !== targetSpaceId;
    if (spaceChanged) {
      records.update((list) => list.filter((r) => r.source === "local_shim"));
      selectedId.set(null);
    }
    loading.set(true);
    try {
      const [serverResult, shimRes] = await Promise.all([
        apiClient.listApprovals(targetSpaceId).then(
          (res) => ({ ok: true as const, approvals: res.approvals }),
          (err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
        nativeBridge.shimList().catch(() => [] as ShimSessionInfo[]),
      ]);
      if (seq !== reqSeq || activeSpaceId() !== targetSpaceId) {
        return;
      }

      const shimRecords = fromShimSessions(shimRes, isZh());
      if (serverResult.ok) {
        loadError.set(null);
        lastLoadedSpaceId = targetSpaceId;
        const merged = [
          ...shimRecords,
          ...serverResult.approvals.map(fromServerApproval),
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
      } else {
        loadError.set(serverResult.error);
        const retainedServer = spaceChanged
          ? []
          : records().filter((r) => r.source === "server");
        const merged = [...shimRecords, ...retainedServer];
        records.set(merged);
        syncApprovalsPendingState(
          shimRecords
            .filter((r) => r.status === "pending")
            .map((r) => ({
              id: r.id,
              title: r.title,
              summary: r.payloadPreview || r.toolName,
              createdAt: r.createdAt,
            })),
          { scope: "shim_only" },
        );
        if (!selectedId() && merged.length > 0) {
          selectedId.set(merged[0].id);
        }
      }
    } finally {
      if (seq === reqSeq) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    queueMicrotask(() => {
      void loadApprovals(spaceId);
    });
  });

  const filteredRecords = computed<UnifiedApprovalRecord[]>(() =>
    filterApprovals(records(), {
      category: "all",
      risk: riskFilter(),
      status: statusFilter(),
      query: searchQuery(),
    }),
  );

  const selectedRecord = computed<UnifiedApprovalRecord | null>(() => {
    const id = selectedId();
    const list = filteredRecords();
    if (id) {
      const hit = list.find((r) => r.id === id);
      if (hit) return hit;
    }
    return list[0] ?? null;
  });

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
    { value: "all" as ApprovalStatusFilter, label: isZh() ? "全部" : "All", testID: "approvals-status-all" },
  ];

  const handleDecide = async (
    item: UnifiedApprovalRecord,
    decision: "approved" | "rejected",
    note: string,
  ): Promise<boolean> => {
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
      return true;
    } catch (err) {
      pushToast({
        title: isZh() ? "审批提交失败" : "Approval decision failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return false;
    } finally {
      submitting.set(false);
    }
  };

  const resetFilters = () => {
    riskFilter.set("all");
    statusFilter.set("all");
    searchDraft.set("");
    searchQuery.set("");
  };

  const hasActiveFilter = computed(
    () =>
      statusFilter() !== "all" ||
      riskFilter() !== "all" ||
      searchQuery().trim().length > 0,
  );

  const renderBody = (): JSX.Element => (
    <View testID="approvals-view" class="gap-5">
      {/* Header + Refresh */}
      <View class="flex-row items-center justify-between gap-4">
        <Text class="text-xl font-semibold text-foreground">
          {isZh() ? "审批记录" : "Approval Log"}
        </Text>
        <ToneButton
          testID="approvals-refresh-btn"
          variant="secondary"
          size="sm"
          disabled={loading()}
          label={isZh() ? "刷新" : "Refresh"}
          onPress={() => void loadApprovals()}
        />
      </View>

      {/* Compact Toolbar: Status + Risk + Search */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2.5 flex-wrap">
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

        <View class="w-[220px] shrink-0">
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

      {/* Transient Fetch Error Banner */}
      <If when={Boolean(loadError())}>
        <View
          testID="approvals-error-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-destructive/10 px-3.5 py-2.5"
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="flex-1 text-sm text-foreground truncate">
              {isZh()
                ? `加载审批列表失败（待审批提醒已保留）：${loadError() ?? ""}`
                : `Failed to load approvals (pending alerts preserved): ${loadError() ?? ""}`}
            </Text>
          </View>
          <ToneButton
            testID="approvals-retry-btn"
            variant="secondary"
            size="sm"
            disabled={loading()}
            label={isZh() ? "重试" : "Retry"}
            onPress={() => void loadApprovals(activeSpaceId())}
          />
        </View>
      </If>

      {/* Records Split Workspace (hides detail box cleanly when empty) */}
      <If
        when={filteredRecords().length > 0}
        else={
          <View class="py-10">
            <ToneEmpty
              title={
                loadError()
                  ? isZh()
                    ? "审批列表加载失败"
                    : "Failed to load approvals"
                  : statusFilter() === "pending"
                    ? isZh()
                      ? "当前没有待审批请求"
                      : "No pending approvals"
                    : isZh()
                      ? "暂无匹配的审批记录"
                      : "No matching approval records"
              }
              description={loadError() ?? undefined}
              actionLabel={
                loadError()
                  ? isZh()
                    ? "重试"
                    : "Retry"
                  : hasActiveFilter()
                    ? isZh()
                      ? "查看全部记录"
                      : "Show All Records"
                    : undefined
              }
              onAction={
                loadError()
                  ? () => void loadApprovals(activeSpaceId())
                  : hasActiveFilter()
                    ? resetFilters
                    : undefined
              }
            />
          </View>
        }
      >
        <View class="flex-row items-start gap-4">
          <View testID="approvals-list" class="flex-1 min-w-0 gap-2">
            <Each of={filteredRecords()} key={(item) => item.id}>
              {(item) => {
                const isSelected = () => selectedRecord()?.id === item().id;
                return (
                  <Button
                    testID={`approval-row-${item().id}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => selectedId.set(item().id)}
                    class={`w-full rounded-[14px] p-3.5 gap-2 ${
                      isSelected()
                        ? "bg-tint-strong"
                        : "bg-surface hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <If when={item().status === "pending"}>
                          <View class="h-2 w-2 rounded-full bg-warning shrink-0" />
                        </If>
                        <Text class="flex-1 text-base font-semibold text-foreground truncate">
                          {item().title}
                        </Text>
                      </View>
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
                        <If when={item().status !== "pending"}>
                          <ToneBadge
                            label={statusLabel(item().status, isZh())}
                            tone={item().status === "approved" ? "success" : "danger"}
                          />
                        </If>
                      </View>
                    </View>
                    <Text class="text-sm font-mono text-ink-tertiary truncate">
                      {item().toolName}
                    </Text>
                    <If when={Boolean(item().payloadPreview)}>
                      <Text class="text-sm text-ink-secondary truncate">
                        {item().payloadPreview}
                      </Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>

          <ApprovalDetailDrawer
            item={selectedRecord}
            submitting={submitting}
            onDecide={(item, decision, note) => handleDecide(item, decision, note)}
          />
        </View>
      </If>
    </View>
  );

  if (props.embedded) {
    return renderBody();
  }

  return (
    <Scroll class="flex-1 bg-background" contentClass="px-8 py-6">
      {renderBody()}
    </Scroll>
  );
}

export default ApprovalsView;
