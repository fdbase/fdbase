package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
)

// TablesProvider exposes `table_list`, `table_query`, `table_aggregate`, and `table_propose_upsert`.
type TablesProvider struct {
	Store            *tables.Store
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*TablesProvider)(nil)

func (p *TablesProvider) Name() string { return "tables" }

func (p *TablesProvider) Handles(toolName string) bool {
	switch toolName {
	case "table_list", "table_query", "table_aggregate", "table_propose_upsert":
		return true
	default:
		return false
	}
}

func (p *TablesProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.Store == nil {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "table_list",
			Description: "列出当前空间内的结构化数据表及其 slug、名称与描述。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"limit":{"type":"integer","description":"最多返回表数量，默认 20"}},"required":[]}`),
		},
		{
			Name:        "table_query",
			Description: "服务端查询指定数据表（支持 table_id 或 table_slug），支持跨页关键词搜索、结构化多条件筛选（AND/OR）与排序。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"table_id":{"type":"string","description":"数据表 UUID 或 slug"},"query":{"type":"string","description":"可选服务端跨列关键词搜索"},"filter_conjunction":{"type":"string","enum":["and","or"],"description":"多筛选条件组合逻辑，默认 and"},"filters":{"type":"array","description":"可选结构化筛选条件 [{field, op, value}]","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{}},"required":["field","op"]}},"limit":{"type":"integer","description":"返回记录条数，默认 10，最大 50"}},"required":["table_id"]}`),
		},
		{
			Name:        "table_aggregate",
			Description: "对数据表执行服务端分组统计与多列汇总（sum/avg/min/max/count/empty_count），支持结合筛选条件与关键词搜索。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"table_id":{"type":"string","description":"数据表 UUID 或 slug"},"group_by":{"type":"string","description":"可选分组 field_key"},"metric":{"type":"string","enum":["count","sum","avg","min","max"],"description":"分组指标函数"},"metric_field":{"type":"string","description":"指标字段 field_key"},"query":{"type":"string","description":"可选搜索关键词"},"include_column_summaries":{"type":"boolean","description":"是否返回全表各数值/非敏感列底栏汇总，默认 true"}},"required":["table_id"]}`),
		},
		{
			Name:        "table_propose_upsert",
			Description: "向指定数据表提交结构化 AI Diff 暂存提案（不直接覆盖正式数据），自动执行公式试算与异常检测，供用户在表格 Diff 审阅面板一键核对入库。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"table_id":{"type":"string","description":"数据表 UUID 或 slug"},"summary":{"type":"string","description":"本次提案变更摘要"},"rows":{"type":"array","description":"待写入行数组 [{record_id?, data: {field_key: value}, cell_sources?: {field_key: {uri, anchor, confidence}}}]","items":{"type":"object","properties":{"record_id":{"type":"string"},"data":{"type":"object"},"cell_sources":{"type":"object"}},"required":["data"]}}},"required":["table_id","rows"]}`),
		},
	}
}

func (p *TablesProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if p.Store == nil {
		return conversations.ToolResult{IsError: true, Content: "tables store not configured"}, nil
	}
	switch inv.ToolName {
	case "table_list":
		return p.execTableList(ctx, inv)
	case "table_query":
		return p.execTableQuery(ctx, inv)
	case "table_aggregate":
		return p.execTableAggregate(ctx, inv)
	case "table_propose_upsert":
		return p.execTableProposeUpsert(ctx, inv)
	default:
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("unknown table tool %q", inv.ToolName)}, nil
	}
}

func (p *TablesProvider) execTableList(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		Limit int `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	limit := args.Limit
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	tbls, err := p.Store.ListTables(ctx, tables.ListTablesFilter{OrgID: inv.OrgID, SpaceID: inv.SpaceID})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(tbls) == 0 {
		return conversations.ToolResult{Content: "当前空间暂无数据表。", Data: json.RawMessage(`{"tables":[]}`)}, nil
	}
	if len(tbls) > limit {
		tbls = tbls[:limit]
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	var sb strings.Builder
	citations := make([]conversations.CitationRef, 0, len(tbls))
	for _, t := range tbls {
		uri := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, t.ID)
		desc := strings.TrimSpace(t.Description)
		if desc != "" {
			fmt.Fprintf(&sb, "- **%s** (`%s`): %s — `%s`\n", t.Name, t.Slug, desc, uri)
		} else {
			fmt.Fprintf(&sb, "- **%s** (`%s`) — `%s`\n", t.Name, t.Slug, uri)
		}
		citations = append(citations, conversations.CitationRef{URI: uri, Title: t.Name, Kind: "table"})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"tables": tbls}),
	}, nil
}

func (p *TablesProvider) execTableQuery(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		TableID           string               `json:"table_id"`
		Query             string               `json:"query"`
		FilterConjunction string               `json:"filter_conjunction"`
		Filters           []tables.QueryFilter `json:"filters"`
		Limit             int                  `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	target := strings.TrimSpace(args.TableID)
	if target == "" {
		return conversations.ToolResult{IsError: true, Content: "table_id is required"}, nil
	}
	limit := args.Limit
	if limit <= 0 {
		limit = 10
	}
	if limit > 50 {
		limit = 50
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	tblSchema, err := p.Store.GetTableWithSchema(ctx, target)
	if err != nil {
		tblSchema, err = p.Store.GetTableBySlug(ctx, spaceSlug, target)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	}
	if strings.TrimSpace(inv.SpaceID) != "" && tblSchema.Table.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return conversations.ToolResult{IsError: true, Content: "table does not belong to the active space"}, nil
	}
	res, err := p.Store.QueryRecords(ctx, tblSchema.Table.ID, tables.QueryRecordsInput{
		Limit:             limit,
		Search:            strings.TrimSpace(args.Query),
		FilterConjunction: strings.TrimSpace(args.FilterConjunction),
		Filters:           args.Filters,
		CanViewSensitive:  false,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	matched := res.Items
	if matched == nil {
		matched = []tables.Record{}
	}
	tableURI := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, tblSchema.Table.ID)
	citations := []conversations.CitationRef{{URI: tableURI, Title: tblSchema.Table.Name, Kind: "table"}}
	fields := res.Fields
	if len(fields) == 0 {
		fields = tblSchema.Fields
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "数据表 **%s** (`%s`，命中 %d 条记录，展示 %d 条)：\n", tblSchema.Table.Name, tableURI, res.Total, len(matched))
	for _, rec := range matched {
		recURI := fmt.Sprintf("fdb://%s/tables/record/%s/%s", spaceSlug, tblSchema.Table.ID, rec.ID)
		summary := FormatRecordSummary(rec.Data, rec.Computed, fields)
		fmt.Fprintf(&sb, "- #%d: %s (`%s`)\n", rec.AutoNumber, summary, recURI)
		citations = append(citations, conversations.CitationRef{
			URI:     recURI,
			Title:   fmt.Sprintf("%s #%d", tblSchema.Table.Name, rec.AutoNumber),
			Kind:    "record",
			Snippet: ClipRunes(summary, 140),
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"table": tblSchema.Table, "total": res.Total, "items": matched}),
	}, nil
}

func (p *TablesProvider) execTableAggregate(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		TableID                string               `json:"table_id"`
		GroupBy                string               `json:"group_by"`
		Metric                 string               `json:"metric"`
		MetricField            string               `json:"metric_field"`
		Query                  string               `json:"query"`
		Filters                []tables.QueryFilter `json:"filters"`
		IncludeColumnSummaries *bool                `json:"include_column_summaries"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	target := strings.TrimSpace(args.TableID)
	if target == "" {
		return conversations.ToolResult{IsError: true, Content: "table_id is required"}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	tblSchema, err := p.Store.GetTableWithSchema(ctx, target)
	if err != nil {
		tblSchema, err = p.Store.GetTableBySlug(ctx, spaceSlug, target)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	}
	if strings.TrimSpace(inv.SpaceID) != "" && tblSchema.Table.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return conversations.ToolResult{IsError: true, Content: "table does not belong to the active space"}, nil
	}
	includeSummaries := true
	if args.IncludeColumnSummaries != nil {
		includeSummaries = *args.IncludeColumnSummaries
	}
	res, err := p.Store.AggregateRecords(ctx, tblSchema.Table.ID, tables.AggregateInput{
		GroupBy:                strings.TrimSpace(args.GroupBy),
		Metric:                 strings.TrimSpace(args.Metric),
		MetricField:            strings.TrimSpace(args.MetricField),
		Search:                 strings.TrimSpace(args.Query),
		Filters:                args.Filters,
		IncludeColumnSummaries: includeSummaries,
		CanViewSensitive:       false,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	tableURI := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, tblSchema.Table.ID)
	var sb strings.Builder
	fmt.Fprintf(&sb, "数据表 **%s** 汇总统计（共 %d 条记录）：\n", tblSchema.Table.Name, res.TotalCount)
	if res.GroupBy != "" && len(res.Buckets) > 0 {
		fmt.Fprintf(&sb, "- 按 `%s` 分组（%s）：\n", res.GroupBy, res.Metric)
		for _, b := range res.Buckets {
			if b.Sum != nil {
				fmt.Fprintf(&sb, "  - %s: %d 条（sum=%.2f, avg=%.2f）\n", b.Key, b.Count, *b.Sum, *b.Avg)
			} else {
				fmt.Fprintf(&sb, "  - %s: %d 条\n", b.Key, b.Count)
			}
		}
	}
	if len(res.ColumnSummaries) > 0 {
		sb.WriteString("- 数值列汇总：\n")
		for _, f := range tblSchema.Fields {
			if cs, ok := res.ColumnSummaries[f.FieldKey]; ok && cs.Sum != nil {
				fmt.Fprintf(&sb, "  - %s (`%s`): sum=%.2f, avg=%.2f, min=%.2f, max=%.2f（非空 %d/%d）\n",
					f.Name, f.FieldKey, *cs.Sum, *cs.Avg, *cs.Min, *cs.Max, cs.NonEmptyCount, cs.Count)
			}
		}
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: []conversations.CitationRef{{URI: tableURI, Title: tblSchema.Table.Name, Kind: "table"}},
		Data:      conversations.FormatJSON(res),
	}, nil
}

func (p *TablesProvider) execTableProposeUpsert(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		TableID string                 `json:"table_id"`
		Summary string                 `json:"summary"`
		Rows    []tables.BatchRowInput `json:"rows"`
	}
	if err := json.Unmarshal(inv.Arguments, &args); err != nil {
		return conversations.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
	}
	target := strings.TrimSpace(args.TableID)
	if target == "" || len(args.Rows) == 0 {
		return conversations.ToolResult{IsError: true, Content: "table_id and non-empty rows are required"}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	tblSchema, err := p.Store.GetTableWithSchema(ctx, target)
	if err != nil {
		tblSchema, err = p.Store.GetTableBySlug(ctx, spaceSlug, target)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	}
	if strings.TrimSpace(inv.SpaceID) != "" && tblSchema.Table.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return conversations.ToolResult{IsError: true, Content: "table does not belong to the active space"}, nil
	}
	sensitiveKeys := make(map[string]struct{})
	for _, f := range tblSchema.Fields {
		if f.Sensitive {
			sensitiveKeys[f.FieldKey] = struct{}{}
		}
	}
	cleanRows := make([]tables.BatchRowInput, 0, len(args.Rows))
	for _, row := range args.Rows {
		cleanData := make(map[string]any, len(row.Data))
		for k, v := range row.Data {
			if _, blocked := sensitiveKeys[k]; blocked {
				continue
			}
			cleanData[k] = v
		}
		if len(cleanData) == 0 {
			continue
		}
		cleanRows = append(cleanRows, tables.BatchRowInput{
			RecordID:            row.RecordID,
			ExpectedDataVersion: row.ExpectedDataVersion,
			Data:                cleanData,
			CellSources:         row.CellSources,
		})
	}
	if len(cleanRows) == 0 {
		return conversations.ToolResult{IsError: true, Content: "no writable non-sensitive fields in proposed rows"}, nil
	}
	actor := tables.Actor{Type: tables.ActorAgent, ID: "ai-hub", RunID: inv.RunID}
	prop, err := p.Store.ProposeUpsertBatch(ctx, tblSchema.Table.ID, actor, cleanRows)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	summaryText := strings.TrimSpace(args.Summary)
	if summaryText == "" {
		summaryText = fmt.Sprintf("AI Hub 暂存 %d 条变更提案", len(cleanRows))
	}
	_ = p.Store.SaveStagedBatch(ctx, tables.StagedBatchRecord{
		ID:          prop.ProposalID,
		TableID:     tblSchema.Table.ID,
		SpaceID:     tblSchema.Table.SpaceID,
		SummaryText: summaryText,
		ExtractMode: "llm",
		Rows:        cleanRows,
		Proposal:    prop,
		CreatedAt:   time.Now().UTC(),
		ExpiresAt:   time.Now().UTC().Add(24 * time.Hour),
	})
	tableURI := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, tblSchema.Table.ID)
	msg := fmt.Sprintf("已为数据表 **%s** 创建暂存 Diff 提案（`proposal_id=%s`）：共 %d 行（新增 %d / 更新 %d，异常格 %d 个）。请前往数据表审阅并一键落库。",
		tblSchema.Table.Name, prop.ProposalID, prop.Summary.TotalRows, prop.Summary.InsertCount, prop.Summary.UpdateCount, prop.ExceptionCount)
	return conversations.ToolResult{
		Content:   msg,
		Citations: []conversations.CitationRef{{URI: tableURI, Title: tblSchema.Table.Name, Kind: "table"}},
		Data:      conversations.FormatJSON(prop),
	}, nil
}
