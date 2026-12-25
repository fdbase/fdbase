package workflows

import "encoding/json"

// WorkflowTemplate describes a curated, one-click workflow blueprint with sample mock event payload.
type WorkflowTemplate struct {
	ID                 string               `json:"id"`
	Category           string               `json:"category"` // meetings | tables | knowledge | ops | webhook
	SchemaVersion      int                  `json:"schema_version,omitempty"`
	NameZH             string               `json:"name_zh"`
	NameEN             string               `json:"name_en"`
	DescriptionZH      string               `json:"description_zh"`
	DescriptionEN      string               `json:"description_en"`
	TriggerType        string               `json:"trigger_type"`
	TriggerConfig      json.RawMessage      `json:"trigger_config"`
	Schedule           *UpsertScheduleInput `json:"schedule,omitempty"`
	Steps              []WorkflowStep       `json:"steps"`
	Graph              *WorkflowGraph       `json:"graph,omitempty"`
	SampleTriggerEvent json.RawMessage      `json:"sample_trigger_event"`
	Tags               []string             `json:"tags"`
}

// WorkflowEventField describes a field available on a domain event trigger payload.
type WorkflowEventField struct {
	Path          string `json:"path"`
	Type          string `json:"type"`
	DescriptionZH string `json:"description_zh"`
	DescriptionEN string `json:"description_en"`
}

// WorkflowEventCatalogItem describes an observable CloudEvents v1.0 domain event usable as a workflow trigger.
type WorkflowEventCatalogItem struct {
	EventType     string               `json:"event_type"`
	Category      string               `json:"category"`
	LabelZH       string               `json:"label_zh"`
	LabelEN       string               `json:"label_en"`
	DescriptionZH string               `json:"description_zh"`
	DescriptionEN string               `json:"description_en"`
	FilterKeys    []string             `json:"filter_keys"`
	Fields        []WorkflowEventField `json:"fields"`
	SamplePayload json.RawMessage      `json:"sample_payload"`
}

// ListEventCatalog returns all domain events subscribed by mod-workflows along with field schemas and sample payloads.
func ListEventCatalog() []WorkflowEventCatalogItem {
	return []WorkflowEventCatalogItem{
		{
			EventType:     "ext.meetings.enhanced",
			Category:      "meetings",
			LabelZH:       "会议纪要 AI 增强完成",
			LabelEN:       "Meeting AI Enhancement Completed",
			DescriptionZH: "当会议中心完成音频转写并生成结构化纪要与行动项时触发。",
			DescriptionEN: "Fires when a meeting finishes transcription and AI summary/action-item extraction.",
			FilterKeys:    []string{"meeting_id", "title"},
			Fields: []WorkflowEventField{
				{Path: "trigger.meeting_id", Type: "string", DescriptionZH: "会议 ID", DescriptionEN: "Meeting UUID"},
				{Path: "trigger.title", Type: "string", DescriptionZH: "会议标题", DescriptionEN: "Meeting title"},
				{Path: "trigger.summary", Type: "string", DescriptionZH: "会议摘要", DescriptionEN: "AI meeting summary"},
				{Path: "trigger.action_items_count", Type: "number", DescriptionZH: "提取待办条数", DescriptionEN: "Extracted action item count"},
			},
			SamplePayload: json.RawMessage(`{"event_type":"ext.meetings.enhanced","meeting_id":"mtg-demo-001","title":"Q2 产品与交付周会","summary":"确认 Phase 2 交付节奏与客户验收标准，共识别 3 项核心待办。","action_items_count":3}`),
		},
		{
			EventType:     "ext.meetings.ingested",
			Category:      "meetings",
			LabelZH:       "新会议录音/文字入库",
			LabelEN:       "Meeting Ingested",
			DescriptionZH: "当会议中心导入新的录音或会议记录时触发。",
			DescriptionEN: "Fires when a new meeting recording or transcript is ingested.",
			FilterKeys:    []string{"meeting_id", "source"},
			Fields: []WorkflowEventField{
				{Path: "trigger.meeting_id", Type: "string", DescriptionZH: "会议 ID", DescriptionEN: "Meeting UUID"},
				{Path: "trigger.title", Type: "string", DescriptionZH: "会议标题", DescriptionEN: "Meeting title"},
				{Path: "trigger.source", Type: "string", DescriptionZH: "来源渠道", DescriptionEN: "Ingestion source"},
			},
			SamplePayload: json.RawMessage(`{"event_type":"ext.meetings.ingested","meeting_id":"mtg-demo-002","title":"客户需求澄清会","source":"web_upload"}`),
		},
		{
			EventType:     "base.record.upserted",
			Category:      "tables",
			LabelZH:       "业务表/表单新增或更新记录",
			LabelEN:       "Table / Form Record Upserted",
			DescriptionZH: "当业务表或外部表单写入/修改记录时触发，可按表标识过滤。",
			DescriptionEN: "Fires when a business table or form record is created or updated; filterable by table_slug.",
			FilterKeys:    []string{"table_slug", "record_id", "op"},
			Fields: []WorkflowEventField{
				{Path: "trigger.table_slug", Type: "string", DescriptionZH: "业务表标识", DescriptionEN: "Table slug"},
				{Path: "trigger.record_id", Type: "string", DescriptionZH: "记录 ID", DescriptionEN: "Record UUID"},
				{Path: "trigger.title", Type: "string", DescriptionZH: "记录标题/主字段", DescriptionEN: "Primary title field"},
				{Path: "trigger.fields", Type: "object", DescriptionZH: "记录字段内容", DescriptionEN: "Record field values"},
			},
			SamplePayload: json.RawMessage(`{"event_type":"base.record.upserted","table_slug":"customer_feedback","record_id":"rec-demo-001","title":"发票导出超时求助","fields":{"customer":"北欧光伏设备","priority":"high","content":"导出 500 条商业发票时网关超时"}}`),
		},
		{
			EventType:     "vfs.file.upserted",
			Category:      "knowledge",
			LabelZH:       "空间文档上传或更新",
			LabelEN:       "Space Document Upserted",
			DescriptionZH: "当文档库新增或更新文件时触发，可按路径前缀过滤。",
			DescriptionEN: "Fires when a file is uploaded or updated in the space vault; filterable by path_prefix.",
			FilterKeys:    []string{"path_prefix", "path"},
			Fields: []WorkflowEventField{
				{Path: "trigger.path", Type: "string", DescriptionZH: "文件相对路径", DescriptionEN: "Relative file path"},
				{Path: "trigger.filename", Type: "string", DescriptionZH: "文件名", DescriptionEN: "File name"},
				{Path: "trigger.mime_type", Type: "string", DescriptionZH: "文件类型", DescriptionEN: "MIME type"},
			},
			SamplePayload: json.RawMessage(`{"event_type":"vfs.file.upserted","path":"inbox/2026-Q2-客户合同评审.pdf","filename":"2026-Q2-客户合同评审.pdf","mime_type":"application/pdf"}`),
		},
		{
			EventType:     "kb.source.indexed",
			Category:      "knowledge",
			LabelZH:       "知识库索引构建完成",
			LabelEN:       "Knowledge Source Indexed",
			DescriptionZH: "当新文档完成向量与全文索引可被检索时触发。",
			DescriptionEN: "Fires after a document finishes full-text and vector indexing.",
			FilterKeys:    []string{"source_kind", "path_prefix"},
			Fields: []WorkflowEventField{
				{Path: "trigger.source_uri", Type: "string", DescriptionZH: "资源 URI", DescriptionEN: "Canonical fdb:// URI"},
				{Path: "trigger.source_kind", Type: "string", DescriptionZH: "来源类型", DescriptionEN: "Source kind"},
				{Path: "trigger.chunks", Type: "number", DescriptionZH: "切分块数", DescriptionEN: "Chunk count"},
			},
			SamplePayload: json.RawMessage(`{"event_type":"kb.source.indexed","source_uri":"fdb://org-all/doc/handbook.md","source_kind":"vfs","chunks":18}`),
		},
		{
			EventType:     "agent.run.finished",
			Category:      "ops",
			LabelZH:       "AI 员工任务执行完成",
			LabelEN:       "AI Agent Run Finished",
			DescriptionZH: "当空间内 AI 员工完成一次独立回合任务后触发下游归档或通知。",
			DescriptionEN: "Fires when an AI agent finishes a run turn to trigger downstream archival or alerts.",
			FilterKeys:    []string{"status", "agent_profile_id"},
			Fields: []WorkflowEventField{
				{Path: "trigger.run_id", Type: "string", DescriptionZH: "执行 ID", DescriptionEN: "Agent run ID"},
				{Path: "trigger.status", Type: "string", DescriptionZH: "执行状态", DescriptionEN: "Run status"},
				{Path: "trigger.summary", Type: "string", DescriptionZH: "产出摘要", DescriptionEN: "Run summary"},
			},
			SamplePayload: json.RawMessage(`{"event_type":"agent.run.finished","run_id":"run-demo-001","status":"succeeded","summary":"已完成今日财务对账巡检"}`),
		},
	}
}

// ListBuiltinTemplates returns 6 high-value enterprise automation templates with valid interpolation keys and mock payloads.
func ListBuiltinTemplates() []WorkflowTemplate {
	return []WorkflowTemplate{
		{
			ID:            "meeting_weekly_todo",
			Category:      "meetings",
			NameZH:        "会议结束自动生成周报并同步待办",
			NameEN:        "Meeting Wrap-up to Weekly Brief & Todo Sync",
			DescriptionZH: "监听会议 AI 增强完成事件，自动提炼执行摘要与责任人待办，写入空间待办表并推送至群通道。",
			DescriptionEN: "On meeting AI enhancement, distills executive highlights and action items, upserts into a task table, and notifies channels.",
			TriggerType:   TriggerEvent,
			TriggerConfig: json.RawMessage(`{"event_type":"ext.meetings.enhanced","dedupe_window_seconds":300}`),
			Steps: []WorkflowStep{
				{
					ID:     "cond_has_summary",
					Name:   "check_meeting_content",
					Type:   StepTypeCondition,
					Config: json.RawMessage(`{"field":"{{trigger.summary}}","operator":"not_empty","on_false":"stop"}`),
				},
				{
					ID:     "ai_meeting_brief",
					Name:   "ai_meeting_brief",
					Type:   StepTypeAgentPrompt,
					Config: json.RawMessage(`{"prompt":"会议《{{trigger.title}}》已结束，摘要：{{trigger.summary}}。请整理为周报条目（核心结论 / 风险项 / 待办及负责人），语言简练可直接发群。","timeout_seconds":90}`),
				},
				{
					ID:     "sync_todo_table",
					Name:   "sync_todo_table",
					Type:   StepTypeTableUpsert,
					Config: json.RawMessage(`{"table_slug":"action_items","data":{"title":"会议跟进：{{trigger.title}}","summary":"{{steps.ai_meeting_brief.assistant_output}}","status":"pending"}}`),
				},
				{
					ID:     "notify_team",
					Name:   "notify_team",
					Type:   StepTypeNotify,
					Config: json.RawMessage(`{"title":"会议周报与待办已同步：{{trigger.title}}","message":"{{steps.ai_meeting_brief.assistant_output}}","channel_slugs":[],"digest_by_user":false}`),
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"event_type":"ext.meetings.enhanced","meeting_id":"mtg-2026-041","title":"Q2 交付与客户复盘会","summary":"确定下周上线自动化流程中心与开发者调试台，需完成安全压测与文档更新。","action_items_count":3}`),
			Tags:               []string{"会议中心", "AI 提炼", "入表", "通知"},
		},
		{
			ID:            "form_ai_triage",
			Category:      "tables",
			NameZH:        "表单/业务表新增记录自动 AI 分类并入表",
			NameEN:        "Auto AI Triage & Enrich New Form/Table Records",
			DescriptionZH: "业务表或表单收到新提交时，先判断非空再由 AI 判定优先级与归属团队，高优先级自动挂审批或告警并回写分类。",
			DescriptionEN: "Classifies newly upserted form/table rows via AI, routes high-priority items through conditional branching, and writes tags back.",
			TriggerType:   TriggerEvent,
			TriggerConfig: json.RawMessage(`{"event_type":"base.record.upserted","match":{"table_slug":"customer_feedback"},"dedupe_window_seconds":120}`),
			Steps: []WorkflowStep{
				{
					ID:     "ai_classify",
					Name:   "ai_classify",
					Type:   StepTypeAgentPrompt,
					Config: json.RawMessage(`{"prompt":"请分析表单记录（标题：{{trigger.title}}，详情：{{trigger.fields}}），输出分类标签（bug/feature/billing/urgent）、优先级（P0/P1/P2）及 1 句处理建议。","timeout_seconds":60}`),
				},
				{
					ID:     "write_back_tag",
					Name:   "write_back_tag",
					Type:   StepTypeTableUpsert,
					Config: json.RawMessage(`{"table_slug":"customer_feedback","data":{"title":"{{trigger.title}}","ai_triage":"{{steps.ai_classify.assistant_output}}"}}`),
				},
				{
					ID:     "cond_urgent",
					Name:   "check_urgent",
					Type:   StepTypeCondition,
					Config: json.RawMessage(`{"field":"{{steps.ai_classify.assistant_output}}","operator":"contains","value":"P0","on_false":"stop"}`),
				},
				{
					ID:     "notify_oncall",
					Name:   "notify_oncall",
					Type:   StepTypeNotify,
					Config: json.RawMessage(`{"title":"高优工单预警：{{trigger.title}}","message":"{{steps.ai_classify.assistant_output}}","channel_slugs":[],"digest_by_user":false}`),
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"event_type":"base.record.upserted","table_slug":"customer_feedback","record_id":"rec-109","title":"海外仓 ERP 同步延迟 P0","fields":{"customer":"莱茵工业","urgency":"高","detail":"上午 10 点起订单回传延迟超过 20 分钟"}}`),
			Tags:               []string{"业务表", "条件分支", "AI 分类", "自动回写"},
		},
		{
			ID:            "file_digest",
			Category:      "knowledge",
			NameZH:        "文档入库自动摘要推送",
			NameEN:        "Auto-Summarize Ingested Documents",
			DescriptionZH: "监听空间新文档入库，结合知识库上下文提炼 3-5 条关键结论与风险点，并推送至指定成员或消息通道。",
			DescriptionEN: "Triggers on new document ingestion, enriches with KB context, generates key takeaways, and dispatches notifications.",
			TriggerType:   TriggerEvent,
			TriggerConfig: json.RawMessage(`{"event_type":"vfs.file.upserted","match":{"path_prefix":"inbox/"},"dedupe_window_seconds":300}`),
			Steps: []WorkflowStep{
				{
					ID:     "search_related",
					Name:   "search_related",
					Type:   StepTypeKBSearch,
					Config: json.RawMessage(`{"query":"{{trigger.filename}}","top_k":4}`),
				},
				{
					ID:     "summarize_file",
					Name:   "summarize_file",
					Type:   StepTypeAgentPrompt,
					Config: json.RawMessage(`{"prompt":"新文件已入库（路径：{{trigger.path}}）。关联上下文：{{steps.search_related.summary}}。请提炼 3-5 条核心结论、关键数字及建议后续动作。","timeout_seconds":90}`),
				},
				{
					ID:     "notify_summary",
					Name:   "notify_summary",
					Type:   StepTypeNotify,
					Config: json.RawMessage(`{"title":"新文档 AI 摘要：{{trigger.filename}}","message":"{{steps.summarize_file.assistant_output}}","channel_slugs":[],"digest_by_user":true}`),
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"event_type":"vfs.file.upserted","path":"inbox/2026-Q2-供应商报价对比.md","filename":"2026-Q2-供应商报价对比.md","mime_type":"text/markdown"}`),
			Tags:               []string{"文档库", "知识检索", "AI 摘要", "防炸群合并"},
		},
		{
			ID:            "daily_inspect",
			Category:      "ops",
			NameZH:        "工作日 09:00 AI 员工晨间巡检",
			NameEN:        "Workday 09:00 AI Morning Inspection",
			DescriptionZH: "按多国法定节假日自动跳过休息日（含中国调休补班），每日早 9 点巡检空间异常与重点待办并推送晨报。",
			DescriptionEN: "Holiday-aware cron schedule that skips off-days and runs an AI morning anomaly & priority inspection.",
			TriggerType:   TriggerSchedule,
			TriggerConfig: json.RawMessage(`{"cron_expr":"0 9 * * 1-5","timezone":"Asia/Shanghai","holiday_country":"CN","workdays_only":true,"dedupe_window_seconds":600}`),
			Schedule: &UpsertScheduleInput{
				CronExpr:       "0 9 * * 1-5",
				Timezone:       "Asia/Shanghai",
				HolidayCountry: "CN",
				WorkdaysOnly:   true,
				MisfirePolicy:  MisfirePolicySkip,
			},
			Steps: []WorkflowStep{
				{
					ID:     "ai_inspect",
					Name:   "ai_inspect",
					Type:   StepTypeAgentPrompt,
					Config: json.RawMessage(`{"prompt":"请巡检当前空间最近 24 小时的业务表异常、新增文档与未闭环待办，按「关键异常 / 今日重点 / 建议动作」三段式输出简明 Markdown 晨报。","timeout_seconds":90}`),
				},
				{
					ID:     "deliver_report",
					Name:   "deliver_report",
					Type:   StepTypeNotify,
					Config: json.RawMessage(`{"title":"每日 AI 巡检晨报","message":"{{steps.ai_inspect.assistant_output}}","channel_slugs":[],"digest_by_user":false}`),
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"trigger_type":"schedule","scheduled_for":"2026-04-20T01:00:00Z","timezone":"Asia/Shanghai"}`),
			Tags:               []string{"定时调度", "节假日感知", "AI 巡检"},
		},
		{
			ID:            "weekly_report",
			Category:      "ops",
			NameZH:        "每周五 17:00 空间进展周报",
			NameEN:        "Friday 17:00 Space Weekly Digest",
			DescriptionZH: "自动检索本周知识库里程碑与风险记录，由 AI 汇总周报并推送团队（已修复 kb_search.summary 变量映射）。",
			DescriptionEN: "Retrieves weekly milestones and risks from KB, synthesizes an executive weekly report, and delivers it.",
			TriggerType:   TriggerSchedule,
			TriggerConfig: json.RawMessage(`{"cron_expr":"0 17 * * 5","timezone":"Asia/Shanghai","holiday_country":"CN","workdays_only":true,"dedupe_window_seconds":600}`),
			Schedule: &UpsertScheduleInput{
				CronExpr:       "0 17 * * 5",
				Timezone:       "Asia/Shanghai",
				HolidayCountry: "CN",
				WorkdaysOnly:   true,
				MisfirePolicy:  MisfirePolicyFireOnce,
			},
			Steps: []WorkflowStep{
				{
					ID:     "search_updates",
					Name:   "search_updates",
					Type:   StepTypeKBSearch,
					Config: json.RawMessage(`{"query":"本周 进展 里程碑 风险","top_k":8}`),
				},
				{
					ID:     "weekly_ai",
					Name:   "weekly_ai",
					Type:   StepTypeAgentPrompt,
					Config: json.RawMessage(`{"prompt":"结合知识库检索摘要：{{steps.search_updates.summary}}，输出本周空间核心产出、未闭环风险与下周推进计划。","timeout_seconds":120}`),
				},
				{
					ID:     "send_weekly",
					Name:   "send_weekly",
					Type:   StepTypeNotify,
					Config: json.RawMessage(`{"title":"空间每周进展周报","message":"{{steps.weekly_ai.assistant_output}}","channel_slugs":[],"digest_by_user":false}`),
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"trigger_type":"schedule","scheduled_for":"2026-04-24T09:00:00Z","timezone":"Asia/Shanghai"}`),
			Tags:               []string{"周报", "知识检索", "定时调度"},
		},
		{
			ID:            "webhook_alert_approval",
			Category:      "webhook",
			NameZH:        "外部 Webhook 告警分级与审批回调闭环",
			NameEN:        "Inbound Webhook Alert Gate & Outbound Callback",
			DescriptionZH: "接收经 HMAC-SHA256 签名的外部系统告警，条件判断高风险后 0 内存挂起人工审批，批准后自动回调下游系统。",
			DescriptionEN: "Accepts HMAC-verified external webhooks, gates high-severity incidents via 0-RAM HITL approval, and calls back downstream APIs.",
			TriggerType:   TriggerWebhook,
			TriggerConfig: json.RawMessage(`{"require_signature":true,"replay_window_sec":300,"dedupe_window_seconds":300}`),
			Steps: []WorkflowStep{
				{
					ID:     "cond_severity",
					Name:   "check_severity",
					Type:   StepTypeCondition,
					Config: json.RawMessage(`{"field":"{{trigger.severity}}","operator":"equals","value":"high","on_false":"skip_next"}`),
				},
				{
					ID:     "approve_remediation",
					Name:   "approve_remediation",
					Type:   StepTypeApprovalGate,
					Config: json.RawMessage(`{"title":"高危告警自动处置审批：{{trigger.service}}","summary":"外部监控上报 {{trigger.service}} 异常：{{trigger.message}}","risk_level":"high"}`),
				},
				{
					ID:             "callback_ops",
					Name:           "callback_ops",
					Type:           StepTypeHTTPWebhook,
					Config:         json.RawMessage(`{"url":"https://ops.internal/hooks/remediate","method":"POST","body":{"service":"{{trigger.service}}","incident_id":"{{trigger.incident_id}}","approved":true}}`),
					MaxRetries:     2,
					RetryBackoffMS: 500,
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"incident_id":"INC-2026-884","service":"erp-sync-worker","severity":"high","message":"连接池耗尽，建议触发优雅重启"}`),
			Tags:               []string{"Webhook", "HMAC 签名", "人工审批", "重试"},
		},
		{
			ID:            "v2_parallel_approval",
			Category:      "ops",
			SchemaVersion: 2,
			NameZH:        "并行多路会签审批（Workflow v2）",
			NameEN:        "Parallel Dual-Track Approval Sign-Off (v2)",
			DescriptionZH: "收到高金额采购单后并发分叉至财务与法务双路 0-RAM 人工会签审批，全部通过后经 Merge(all) 栅栏汇聚并自动通知。",
			DescriptionEN: "Forks incoming high-value purchase orders into parallel finance and legal 0-RAM HITL approvals, joins via merge(all), and notifies the team.",
			TriggerType:   TriggerEvent,
			TriggerConfig: json.RawMessage(`{"event_type":"base.record.upserted","match":{"table_slug":"purchase_orders"},"dedupe_window_seconds":120}`),
			Steps:         []WorkflowStep{},
			Graph: &WorkflowGraph{
				SchemaVersion: 2,
				Viewport:      &GraphViewport{X: 0, Y: 0, Zoom: 1},
				Nodes: []WorkflowNode{
					{
						ID:       "trigger",
						Type:     NodeTypeTrigger,
						Name:     "采购单提交触发",
						Position: NodePosition{X: 60, Y: 200},
						Config:   json.RawMessage(`{"trigger_type":"event","event_type":"base.record.upserted"}`),
					},
					{
						ID:       "approve_finance",
						Type:     StepTypeApprovalGate,
						Name:     "财务会签审批",
						Position: NodePosition{X: 340, Y: 100},
						Config:   json.RawMessage(`{"title":"财务会签：{{trigger.title}}","summary":"请复核采购单预算与毛利：{{trigger.fields}}","approval_kind":"parallel_finance_signoff","risk_level":"high"}`),
					},
					{
						ID:       "approve_legal",
						Type:     StepTypeApprovalGate,
						Name:     "法务会签审批",
						Position: NodePosition{X: 340, Y: 300},
						Config:   json.RawMessage(`{"title":"法务会签：{{trigger.title}}","summary":"请复核供应商合同条款与合规要求","approval_kind":"parallel_legal_signoff","risk_level":"medium"}`),
					},
					{
						ID:       "merge_approvals",
						Type:     NodeTypeMerge,
						Name:     "双路会签汇聚",
						Position: NodePosition{X: 640, Y: 200},
						JoinMode: JoinModeAll,
						Config:   json.RawMessage(`{"mode":"object"}`),
					},
					{
						ID:       "notify_approved",
						Type:     StepTypeNotify,
						Name:     "推送放行通知",
						Position: NodePosition{X: 920, Y: 200},
						Config:   json.RawMessage(`{"title":"采购单双路会签已通过：{{trigger.title}}","message":"财务与法务并行会签均已批准，单据 {{trigger.record_id}} 可进入付款执行。","channel_slugs":[],"digest_by_user":false}`),
					},
				},
				Edges: []WorkflowEdge{
					{ID: "e_pa_1", Source: "trigger", SourceHandle: "default", Target: "approve_finance", TargetHandle: "default"},
					{ID: "e_pa_2", Source: "trigger", SourceHandle: "default", Target: "approve_legal", TargetHandle: "default"},
					{ID: "e_pa_3", Source: "approve_finance", SourceHandle: "approved", Target: "merge_approvals", TargetHandle: "in_0"},
					{ID: "e_pa_4", Source: "approve_legal", SourceHandle: "approved", Target: "merge_approvals", TargetHandle: "in_1"},
					{ID: "e_pa_5", Source: "merge_approvals", SourceHandle: "default", Target: "notify_approved", TargetHandle: "default"},
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"event_type":"base.record.upserted","table_slug":"purchase_orders","record_id":"po-2026-088","title":"Q2 算力服务器扩容采购单","fields":{"vendor":"星云智算","amount_usd":85000}}`),
			Tags:               []string{"Workflow v2", "并行会签", "Merge", "人工审批"},
		},
		{
			ID:            "v2_ai_route_ontology",
			Category:      "tables",
			SchemaVersion: 2,
			NameZH:        "AI 意图分类路由 + Ontology 行动写回（Workflow v2）",
			NameEN:        "AI Intent Routing & Ontology Action Write-Back (v2)",
			DescriptionZH: "使用原生 llm_classify 对业务事件进行结构化意图分类：标准场景直接触发 Ontology Action 写回，高风险场景自动转人工审批。",
			DescriptionEN: "Classifies incoming tickets with llm_classify, routing standard requests to an Ontology Action tool and high-risk requests to HITL approval.",
			TriggerType:   TriggerEvent,
			TriggerConfig: json.RawMessage(`{"event_type":"base.record.upserted","match":{"table_slug":"service_tickets"},"dedupe_window_seconds":120}`),
			Steps:         []WorkflowStep{},
			Graph: &WorkflowGraph{
				SchemaVersion: 2,
				Viewport:      &GraphViewport{X: 0, Y: 0, Zoom: 1},
				Nodes: []WorkflowNode{
					{
						ID:       "trigger",
						Type:     NodeTypeTrigger,
						Name:     "工单事件触发",
						Position: NodePosition{X: 60, Y: 200},
						Config:   json.RawMessage(`{"trigger_type":"event","event_type":"base.record.upserted"}`),
					},
					{
						ID:       "classify_intent",
						Type:     NodeTypeLLMClassify,
						Name:     "AI 意图分类",
						Position: NodePosition{X: 320, Y: 200},
						Config:   json.RawMessage(`{"mode":"classify","prompt":"请根据工单标题《{{trigger.title}}》与详情 {{trigger.fields}} 判定处理路径。","categories":[{"id":"auto_resolve","label":"自动写回","description":"常规状态同步或配置更新，可直接执行 Ontology Action"},{"id":"escalate_hitl","label":"人工审批","description":"涉及退款、合同变更或敏感权限，需进入人工审批"}]}`),
					},
					{
						ID:       "ontology_action",
						Type:     NodeTypeTool,
						Name:     "执行 Ontology Action 写回",
						Position: NodePosition{X: 620, Y: 100},
						Config:   json.RawMessage(`{"tool_name":"action_update_ticket_status","ecosystem":"ontology","arguments":{"ticket_id":"{{trigger.record_id}}","status":"auto_triaged","category":"{{nodes.classify_intent.category_id}}"}}`),
					},
					{
						ID:       "escalate_approval",
						Type:     StepTypeApprovalGate,
						Name:     "高风险人工审批",
						Position: NodePosition{X: 620, Y: 300},
						Config:   json.RawMessage(`{"title":"高风险工单处置审批：{{trigger.title}}","summary":"AI 识别为高风险工单，请确认是否批准变更操作。","approval_kind":"ontology_high_risk_action","risk_level":"high"}`),
					},
					{
						ID:       "notify_routed",
						Type:     StepTypeNotify,
						Name:     "通知路由结果",
						Position: NodePosition{X: 920, Y: 200},
						JoinMode: JoinModeAny,
						Config:   json.RawMessage(`{"title":"工单智能分流已完成：{{trigger.title}}","message":"意图分类结果：{{nodes.classify_intent.category_id}}，已完成对应动作闭环。","channel_slugs":[],"digest_by_user":false}`),
					},
				},
				Edges: []WorkflowEdge{
					{ID: "e_ao_1", Source: "trigger", SourceHandle: "default", Target: "classify_intent", TargetHandle: "default"},
					{ID: "e_ao_2", Source: "classify_intent", SourceHandle: "case_auto_resolve", Target: "ontology_action", TargetHandle: "default"},
					{ID: "e_ao_3", Source: "classify_intent", SourceHandle: "case_escalate_hitl", Target: "escalate_approval", TargetHandle: "default"},
					{ID: "e_ao_4", Source: "ontology_action", SourceHandle: "default", Target: "notify_routed", TargetHandle: "in_0"},
					{ID: "e_ao_5", Source: "escalate_approval", SourceHandle: "approved", Target: "notify_routed", TargetHandle: "in_1"},
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"event_type":"base.record.upserted","table_slug":"service_tickets","record_id":"tkt-2026-309","title":"调整测试空间 API 限流配额","fields":{"customer":"星河制造","detail":"将只读查询配额从 60 req/min 调整为 120 req/min"}}`),
			Tags:               []string{"Workflow v2", "AI 意图路由", "Ontology", "审批分流"},
		},
		{
			ID:            "v2_dify_mcp_research",
			Category:      "knowledge",
			SchemaVersion: 2,
			NameZH:        "Dify/MCP 外部研报抓取 + 知识库融合（Workflow v2）",
			NameEN:        "Dify/MCP External Research & KB Fusion (v2)",
			DescriptionZH: "并行检索内部空间知识库与 Dify/MCP 外部研报工具，经 Merge 汇聚后由 llm_extract 抽取结构化洞察并自动写入业务研报表。",
			DescriptionEN: "Runs internal KB retrieval and external Dify/MCP web research in parallel, merges evidence, extracts structured findings with llm_extract, and upserts into a table.",
			TriggerType:   TriggerManual,
			TriggerConfig: json.RawMessage(`{"input_variables":[{"name":"topic","type":"string","required":true}]}`),
			Steps:         []WorkflowStep{},
			Graph: &WorkflowGraph{
				SchemaVersion: 2,
				Viewport:      &GraphViewport{X: 0, Y: 0, Zoom: 1},
				Nodes: []WorkflowNode{
					{
						ID:       "trigger",
						Type:     NodeTypeTrigger,
						Name:     "手动输入调研主题",
						Position: NodePosition{X: 60, Y: 200},
						Config:   json.RawMessage(`{"trigger_type":"manual"}`),
					},
					{
						ID:       "search_internal_kb",
						Type:     StepTypeKBSearch,
						Name:     "检索内部知识库",
						Position: NodePosition{X: 320, Y: 100},
						Config:   json.RawMessage(`{"query":"{{trigger.topic}}","top_k":5}`),
					},
					{
						ID:       "fetch_external_report",
						Type:     NodeTypeTool,
						Name:     "抓取外部研报（Dify/MCP）",
						Position: NodePosition{X: 320, Y: 300},
						Config:   json.RawMessage(`{"tool_name":"dify__langgenius_tavily__tavily_search","ecosystem":"dify","arguments":{"query":"{{trigger.topic}} industry research report","max_results":5}}`),
					},
					{
						ID:       "merge_sources",
						Type:     NodeTypeMerge,
						Name:     "内外情报融合汇聚",
						Position: NodePosition{X: 600, Y: 200},
						JoinMode: JoinModeAll,
						Config:   json.RawMessage(`{"mode":"object"}`),
					},
					{
						ID:       "extract_brief",
						Type:     NodeTypeLLMExtract,
						Name:     "结构化洞察抽取",
						Position: NodePosition{X: 860, Y: 200},
						Config:   json.RawMessage(`{"mode":"extract","prompt":"请综合内部知识库与外部研报，围绕主题《{{trigger.topic}}》提炼结构化结论与风险：{{nodes.merge_sources.merged}}","response_schema":{"type":"object","properties":{"topic":{"type":"string"},"key_findings":{"type":"string"},"risk_summary":{"type":"string"}},"required":["topic","key_findings"]}}`),
					},
					{
						ID:       "save_research_table",
						Type:     StepTypeTableUpsert,
						Name:     "写入研报洞察表",
						Position: NodePosition{X: 1140, Y: 200},
						Config:   json.RawMessage(`{"table_slug":"market_research","match_field":"topic","data":{"topic":"{{trigger.topic}}","summary":"{{nodes.extract_brief.text}}","source":"dify_mcp_kb_fusion"}}`),
					},
				},
				Edges: []WorkflowEdge{
					{ID: "e_dm_1", Source: "trigger", SourceHandle: "default", Target: "search_internal_kb", TargetHandle: "default"},
					{ID: "e_dm_2", Source: "trigger", SourceHandle: "default", Target: "fetch_external_report", TargetHandle: "default"},
					{ID: "e_dm_3", Source: "search_internal_kb", SourceHandle: "default", Target: "merge_sources", TargetHandle: "in_0"},
					{ID: "e_dm_4", Source: "fetch_external_report", SourceHandle: "default", Target: "merge_sources", TargetHandle: "in_1"},
					{ID: "e_dm_5", Source: "merge_sources", SourceHandle: "default", Target: "extract_brief", TargetHandle: "default"},
					{ID: "e_dm_6", Source: "extract_brief", SourceHandle: "default", Target: "save_research_table", TargetHandle: "default"},
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"topic":"2026 工业储能欧洲市场渠道与合规趋势"}`),
			Tags:               []string{"Workflow v2", "Dify/MCP", "知识库融合", "结构化抽取"},
		},
		{
			ID:            "v2_saas_sync_iteration",
			Category:      "ops",
			SchemaVersion: 2,
			NameZH:        "Activepieces SaaS 批量同步迭代（Workflow v2）",
			NameEN:        "Activepieces SaaS Batch Sync Iteration (v2)",
			DescriptionZH: "定时拉取外部 SaaS（Activepieces MIT 连接器）增量商机列表，通过 Iteration 容器并发逐条风控校验并幂等入表，最后推送同步汇总。",
			DescriptionEN: "Scheduled pull from an Activepieces MIT SaaS connector, iterating items in parallel for risk checks and idempotent table upserts before sending a summary notification.",
			TriggerType:   TriggerSchedule,
			TriggerConfig: json.RawMessage(`{"cron_expr":"0 */2 * * 1-5","timezone":"Asia/Shanghai","holiday_country":"CN","workdays_only":true,"dedupe_window_seconds":600}`),
			Schedule: &UpsertScheduleInput{
				CronExpr:       "0 */2 * * 1-5",
				Timezone:       "Asia/Shanghai",
				HolidayCountry: "CN",
				WorkdaysOnly:   true,
				MisfirePolicy:  MisfirePolicySkip,
			},
			Steps: []WorkflowStep{},
			Graph: &WorkflowGraph{
				SchemaVersion: 2,
				Viewport:      &GraphViewport{X: 0, Y: 0, Zoom: 1},
				Nodes: []WorkflowNode{
					{
						ID:       "trigger",
						Type:     NodeTypeTrigger,
						Name:     "工作日定时同步触发",
						Position: NodePosition{X: 60, Y: 200},
						Config:   json.RawMessage(`{"trigger_type":"schedule","cron_expr":"0 */2 * * 1-5"}`),
					},
					{
						ID:       "pull_saas_records",
						Type:     NodeTypeTool,
						Name:     "拉取 SaaS 增量列表",
						Position: NodePosition{X: 320, Y: 200},
						Config:   json.RawMessage(`{"tool_name":"ap__crm__list_updated_deals","ecosystem":"activepieces","arguments":{"since":"{{trigger.scheduled_for}}","limit":50}}`),
					},
					{
						ID:       "iterate_records",
						Type:     NodeTypeIteration,
						Name:     "并发逐条风控与入表",
						Position: NodePosition{X: 600, Y: 200},
						Config:   json.RawMessage(`{"items_expr":"coalesce(nodes.pull_saas_records.items, trigger.items)","max_concurrency":4,"error_mode":"continue"}`),
					},
					{
						ID:       "risk_check",
						Type:     NodeTypeIfElse,
						Name:     "校验商机风控字段",
						ParentID: "iterate_records",
						Position: NodePosition{X: 640, Y: 260},
						Config:   json.RawMessage(`{"expr":"loop.item != nil"}`),
					},
					{
						ID:       "upsert_deal",
						Type:     StepTypeTableUpsert,
						Name:     "幂等写入商机表",
						ParentID: "iterate_records",
						Position: NodePosition{X: 880, Y: 260},
						Config:   json.RawMessage(`{"table_slug":"saas_deals","match_field":"external_id","data":{"external_id":"{{loop.item.id}}","name":"{{loop.item.name}}","amount":"{{loop.item.amount}}"}}`),
					},
					{
						ID:       "notify_sync_summary",
						Type:     StepTypeNotify,
						Name:     "发送同步异常汇总通知",
						Position: NodePosition{X: 1160, Y: 200},
						Config:   json.RawMessage(`{"title":"Activepieces SaaS 同步完成","message":"本轮批量同步共处理 {{nodes.iterate_records.count}} 条记录，请查看异常项详情。","channel_slugs":[],"digest_by_user":false}`),
					},
				},
				Edges: []WorkflowEdge{
					{ID: "e_ss_1", Source: "trigger", SourceHandle: "default", Target: "pull_saas_records", TargetHandle: "default"},
					{ID: "e_ss_2", Source: "pull_saas_records", SourceHandle: "default", Target: "iterate_records", TargetHandle: "default"},
					{ID: "e_ss_3", Source: "iterate_records", SourceHandle: "loop_body", Target: "risk_check", TargetHandle: "default"},
					{ID: "e_ss_4", Source: "risk_check", SourceHandle: "true", Target: "upsert_deal", TargetHandle: "default"},
					{ID: "e_ss_5", Source: "iterate_records", SourceHandle: "done", Target: "notify_sync_summary", TargetHandle: "default"},
				},
			},
			SampleTriggerEvent: json.RawMessage(`{"trigger_type":"schedule","scheduled_for":"2026-04-20T02:00:00Z","items":[{"id":"deal-101","name":"北欧光伏年框","amount":120000},{"id":"deal-102","name":"莱茵工业备件单","amount":34000}]}`),
			Tags:               []string{"Workflow v2", "Activepieces", "Iteration", "批量同步"},
		},
	}
}
