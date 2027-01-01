import type { Locale } from "../content";
import type { RegistryPreset, RegistryPresetMode } from "./registry";

const BUILTIN_MODULE_LABELS: Record<string, { zh: string; en: string }> = {
  chat: { zh: "对话工作台", en: "AI Chat" },
  bots: { zh: "多 Bot 协作", en: "Multi-Bot" },
  workspace: { zh: "知识工作区", en: "Knowledge Workspace" },
  tables: { zh: "多维表格", en: "Tables" },
  meetings: { zh: "会议录音与纪要", en: "AI Meetings" },
  workflows: { zh: "工作流引擎", en: "Workflows" },
  calendar: { zh: "日程日历", en: "Calendar" },
};

const PRESET_SHORT_LABELS: Record<string, { zh: string; en: string }> = {
  "personal-ai-starter": { zh: "个人极简起步", en: "Personal Starter" },
  "personal-workspace": { zh: "个人全能工作台", en: "Personal Workspace" },
  "enterprise-collab-suite": { zh: "企业团队协作", en: "Enterprise Collab" },
  "enterprise-fde-suite": { zh: "企业 FDE 底座", en: "Enterprise FDE" },
};

export function getBuiltinModuleLabel(moduleId: string, locale: Locale): string {
  const matched = BUILTIN_MODULE_LABELS[moduleId];
  if (!matched) return moduleId;
  return locale === "zh" ? matched.zh : matched.en;
}

export function getPresetModeLabel(mode: RegistryPresetMode, locale: Locale): string {
  if (mode === "opc") {
    return locale === "zh" ? "个人模式 · OPC" : "Personal · OPC";
  }
  return locale === "zh" ? "团队与企业 · Enterprise" : "Enterprise";
}

export function getPresetShortLabel(preset: RegistryPreset, locale: Locale): string {
  const matched = PRESET_SHORT_LABELS[preset.id];
  if (matched) {
    return locale === "zh" ? matched.zh : matched.en;
  }
  return locale === "zh" ? preset.name["zh-CN"] : preset.name.en;
}

export function getPresetPositioning(preset: RegistryPreset, locale: Locale): string {
  return locale === "zh" ? preset.description["zh-CN"] : preset.description.en;
}

export function getPresetCommandHint(preset: RegistryPreset, locale: Locale): string {
  if (preset.mode === "opc") {
    return locale === "zh"
      ? "本地单机 1 分钟拉起（零团队噪音，随时无损升级企业版）"
      : "1-minute local single-user launch (upgrade in-place to Enterprise anytime)";
  }
  return locale === "zh"
    ? "单 Rust 二进制 + PostgreSQL 17 私有化部署（含多角色 RBAC 与 HITL）"
    : "Single Rust binary + PostgreSQL 17 self-hosted (full RBAC & HITL)";
}

export function getPresetChassisSpec(mode: RegistryPresetMode, locale: Locale): string {
  if (mode === "opc") {
    return locale === "zh"
      ? "512 MB 内存 · 本地存储 · 单 Rust 微核"
      : "512 MB RAM · Local storage · Single Rust binary";
  }
  return locale === "zh"
    ? "1–2 GB 内存 · PG17 + S3 · 双 UID 隔离"
    : "1–2 GB RAM · PG17 + S3 · Dual-UID isolation";
}

export function getPresetGovernanceSpec(mode: RegistryPresetMode, locale: Locale): string {
  if (mode === "opc") {
    return locale === "zh"
      ? "单人受控自批 · 本地审计日志 · 卸载不删表"
      : "Controlled self-approval · Local audit · Zero-drop uninstall";
  }
  return locale === "zh"
    ? "OSP/PSP 物理剥敏 · 强制双人 HITL · Ed25519 验签"
    : "OSP/PSP masking · Dual-person HITL · Ed25519 signed";
}
