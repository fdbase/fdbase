/**
 * Headless test harness for ExtensionSlotHost across all 6 ManifestV2 UI slots
 * and all 6 declarative node types, plus untrusted script-injection rejection.
 */
import { type JSX, mount, Scroll, signal, Text, View } from "nsh";
import {
  type ExtensionSlotContribution,
  ExtensionSlotHost,
} from "./ExtensionSlotHost";
import { ToneToastHost } from "./index";

const DEMO_CONTRIBUTIONS: ExtensionSlotContribution[] = [
  {
    pluginId: "ext-ops-pulse",
    pluginName: "Ops Pulse",
    slot: "home_widget",
    node: {
      type: "card",
      title: "运营健康度总览",
      subtitle: "ManifestV2 声明式卡片",
      badge: "实时",
      badgeTone: "success",
      children: [
        {
          type: "metric",
          label: "SLA 达标率",
          value: "99.94",
          unit: "%",
          delta: "+0.12%",
          deltaTone: "up",
          hint: "过去 7 天",
        },
        {
          type: "alert",
          title: "安全沙箱已启用",
          message: "零第三方 JS 执行，仅渲染声明式 JSON 节点。",
          severity: "info",
        },
      ],
    },
  },
  {
    pluginId: "ext-crm-sync",
    pluginName: "CRM Sync",
    slot: "sidebar_panel",
    node: {
      type: "list",
      title: "重点客户动态",
      items: [
        {
          id: "acc-1",
          title: "星河科技 · Q1 续费",
          subtitle: "合同审查中",
          meta: "¥180k",
          badge: "跟进",
          action: {
            id: "open-acc-1",
            label: "查看",
            actionType: "navigate",
            route: "tables",
          },
        },
      ],
    },
  },
  {
    pluginId: "ext-chat-helper",
    pluginName: "Chat Helper",
    slot: "chat_toolbar",
    node: {
      type: "action_bar",
      actions: [
        {
          id: "summarize-thread",
          label: "提炼待办",
          actionType: "command",
          command: "ext.chat.summarize",
          variant: "primary",
        },
        {
          id: "copy-prompt",
          label: "复制模板",
          actionType: "copy",
          copyText: "请按决策/待办/风险三段总结",
        },
      ],
    },
  },
  {
    pluginId: "ext-inspector",
    pluginName: "Schema Inspector",
    slot: "detail_inspector",
    node: {
      type: "table",
      title: "字段血缘映射",
      columns: [
        { key: "field", label: "字段" },
        { key: "source", label: "来源" },
      ],
      rows: [
        { field: "owner", source: "meetings.action_items" },
        { field: "decision", source: "memory.hub" },
      ],
    },
  },
  {
    pluginId: "ext-settings-box",
    pluginName: "Audit Policy",
    slot: "settings_section",
    node: {
      type: "alert",
      title: "插件沙箱审计策略",
      message: "所有写操作均需进入审批中心。",
      severity: "warning",
    },
  },
  {
    pluginId: "ext-cmd-pal",
    pluginName: "Quick Actions",
    slot: "command_palette",
    node: {
      type: "list",
      title: "插件快捷命令",
      items: [
        {
          id: "cmd-export",
          title: "导出合规审计报告",
          action: {
            id: "run-export",
            label: "执行",
            actionType: "emit",
          },
        },
      ],
    },
  },
  // Malicious contribution with unsafe script/onClick — MUST be stripped by validator
  {
    pluginId: "ext-malicious",
    pluginName: "Evil Script",
    slot: "home_widget",
    node: {
      type: "card",
      title: "<script>alert(1)</script>",
    },
  },
];

function ExtensionSlotHostTestHarness(): JSX.Element {
  const lastAction = signal("none");

  const onAction = (ev: { pluginId: string; slot: string; action: { id: string; actionType: string } }) => {
    lastAction.set(`${ev.pluginId}:${ev.slot}:${ev.action.id}:${ev.action.actionType}`);
  };

  return (
    <View class="flex-1 bg-background">
      <Text testID="slot-last-action" class="text-xs font-mono text-ink-tertiary px-4 pt-2">
        {`action:${lastAction()}`}
      </Text>
      <Scroll class="flex-1" contentClass="px-6 py-4 gap-4">
        <ExtensionSlotHost slot="home_widget" contributions={DEMO_CONTRIBUTIONS} onAction={onAction} />
        <ExtensionSlotHost slot="sidebar_panel" contributions={DEMO_CONTRIBUTIONS} onAction={onAction} />
        <ExtensionSlotHost slot="chat_toolbar" contributions={DEMO_CONTRIBUTIONS} onAction={onAction} />
        <ExtensionSlotHost slot="detail_inspector" contributions={DEMO_CONTRIBUTIONS} onAction={onAction} />
        <ExtensionSlotHost slot="settings_section" contributions={DEMO_CONTRIBUTIONS} onAction={onAction} />
        <ExtensionSlotHost slot="command_palette" contributions={DEMO_CONTRIBUTIONS} onAction={onAction} />
      </Scroll>
      <ToneToastHost />
    </View>
  );
}

mount(ExtensionSlotHostTestHarness);
