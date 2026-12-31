import type { Locale } from "../content";
import type { RegistryPreset, RegistryPresetMode } from "./registry";

const BUILTIN_MODULE_LABELS: Record<string, { zh: string; en: string }> = {
  chat: { zh: "AI 助手", en: "AI Chat" },
  kb: { zh: "AI 知识馆", en: "Knowledge Base" },
  tables: { zh: "多维业务表", en: "Tables" },
  calendar: { zh: "日历提醒", en: "Calendar" },
  meetings: { zh: "AI 会议纪要", en: "AI Meetings" },
  projects: { zh: "项目里程碑", en: "Projects" },
  collab: { zh: "协同评论", en: "Collab" },
  refinery: { zh: "文档精炼", en: "Refinery" },
  rag: { zh: "混合检索 RAG", en: "Hybrid RAG" },
  gitkb: { zh: "Git 同步", en: "Git Sync" },
  workflows: { zh: "工作流", en: "Workflows" },
  ontology: { zh: "企业本体", en: "Ontology" },
  connectors: { zh: "连接器框架", en: "Connectors" },
  channels: { zh: "IM 通道网关", en: "IM Channels" },
  devstudio: { zh: "开发者工坊", en: "Dev Studio" },
};

const PRESET_SHORT_LABELS: Record<string, { zh: string; en: string }> = {
  "personal-ai-starter": { zh: "个人极简起步", en: "Personal Starter" },
  "personal-workspace": { zh: "个人全能工作台", en: "Personal Workspace" },
  "enterprise-collab-suite": { zh: "企业团队协作", en: "Enterprise Collab" },
  "enterprise-ontology-fde": { zh: "本体与 FDE 底座", en: "Ontology & FDE" },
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
