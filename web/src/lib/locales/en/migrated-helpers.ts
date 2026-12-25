import type { migratedHelpersZh } from "../zh-CN/migrated-helpers.ts";

export const migratedHelpersEn: Record<keyof typeof migratedHelpersZh, string> = {
  // SpacesConnectorsTab helper labels
  "spaces.connectors.status.ready": "Ready",
  "spaces.connectors.status.syncing": "Syncing",
  "spaces.connectors.status.reauth": "Re-auth Required",
  "spaces.connectors.status.paused": "Paused",
  "spaces.connectors.status.error": "Error",
  "spaces.connectors.status.pending": "Pending",
  "spaces.connectors.syncMode.federated": "Federated Live",
  "spaces.connectors.syncMode.mirror": "Mirror Index",
  "spaces.connectors.aclMode.spaceOnly": "Space Grants Only",
  "spaces.connectors.aclMode.strictExternal": "Strict External ACL",
  "spaces.connectors.aclMode.intersection": "Space ∩ External ACL",

  // CommandPalette hit types & search placeholder
  "cmdPalette.hitType.meeting": "Meeting",
  "cmdPalette.hitType.event": "Event",
  "cmdPalette.hitType.ontology": "Ontology",
  "cmdPalette.hitType.connector": "Connector",
  "cmdPalette.hitType.table": "Table",
  "cmdPalette.hitType.record": "Record",
  "cmdPalette.hitType.project": "Project",
  "cmdPalette.hitType.document": "Doc",
  "cmdPalette.hitType.approval": "Approval",
  "cmdPalette.hitType.workflow": "Workflow",
  "cmdPalette.hitType.conversation": "Chat",
  "cmdPalette.hitType.app": "App",
  "cmdPalette.hitType.skill": "Skill",
  "cmdPalette.hitType.extension": "Extension",
  "cmdPalette.hitType.comment": "Comment",
  "cmdPalette.searchDomainsPlaceholder": "Search {{domains}}, or commands…",
  "cmdPalette.domainSeparator": ", ",

  // SettingsAuditTab targets & actions (ops.audit.*)
  "ops.audit.action.userMember": "Member change",
  "ops.audit.action.auth": "Security action",
  "ops.audit.action.oidc": "Enterprise SSO change",
  "ops.audit.action.gateway": "Model connection change",
  "ops.audit.action.ops": "System operation",
  "ops.audit.action.org": "Organization change",
  "ops.audit.action.approval": "Approval update",
  "ops.audit.action.audit": "Audit action",
  "ops.audit.target.user": "Member",
  "ops.audit.target.space": "Space",
  "ops.audit.target.document": "Document",
  "ops.audit.target.file": "File",
  "ops.audit.target.table": "Table",
  "ops.audit.target.approval": "Approval",
  "ops.audit.target.project": "Project",
  "ops.audit.target.meeting": "Meeting",
  "ops.audit.target.workflow": "Automation",
  "ops.audit.target.org": "Organization",
  "ops.audit.target.session": "Session",
  "ops.audit.target.token": "Token",
  "ops.audit.target.oidc": "Enterprise SSO",
  "ops.audit.target.gateway": "Model",
  "ops.audit.target.backup": "Backup",
  "ops.audit.target.audit": "Audit log",

  // WorkflowCanvasEditor & WorkflowDryRunModal
  "workflows.canvas.noQuerySet": "No query set",
  "workflows.canvas.noPromptSet": "No prompt set",
  "workflows.canvas.noTableSelected": "No table selected",
  "workflows.canvas.humanApprovalRequired": "Human approval required",
  "workflows.dryRun.untitledWorkflow": "Untitled Workflow",
  "workflows.dryRun.dialogTitle": "Test Run: {{name}}",

  // OpsHealthSection
  "ops.health.backupsCountValue": "{{count}}",
  "ops.health.diagnosticsTriggerWithRefinery":
    "System Diagnostics & Technical Details (Database, Runtime, Security & Refinery)",
  "ops.health.diagnosticsTriggerBasic":
    "System Diagnostics & Technical Details (Database, Runtime & Security)",

  // ApprovalDetailPane timeline actions
  "approvals.detail.timeline.created": "Approval requested",
  "approvals.detail.timeline.cancelled": "Request cancelled",
  "approvals.detail.timeline.expired": "Expired automatically",
  "approvals.detail.timeline.resumed": "Downstream execution resumed",
  "approvals.detail.timeline.rejected": "Approval rejected",
  "approvals.detail.timeline.approved": "Approval approved",

  // ToolCallTimeline
};
