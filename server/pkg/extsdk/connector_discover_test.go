package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestConnectorDiscoverSchemaContractValidation(t *testing.T) {
	if extsdk.MethodConnectorDiscoverSchema != "connector.discover_schema" {
		t.Fatalf("MethodConnectorDiscoverSchema = %q, want connector.discover_schema", extsdk.MethodConnectorDiscoverSchema)
	}

	// Valid request with Feishu Bitable URL + optional source table.
	req := extsdk.DiscoverSchemaRequest{
		ConnectorID:  "conn_feishu_bitable_1",
		SpaceSlug:    "trade",
		SourceURL:    "https://example.feishu.cn/base/bascnXXXX?table=tblYYYY",
		SourceTable:  "tblYYYY",
		IncludeViews: true,
	}
	if err := req.Validate(); err != nil {
		t.Fatalf("valid DiscoverSchemaRequest failed: %v", err)
	}

	// Negative request checks.
	badReqs := []struct {
		name string
		req  extsdk.DiscoverSchemaRequest
	}{
		{"missing connector_id", extsdk.DiscoverSchemaRequest{SpaceSlug: "trade"}},
		{"invalid space_slug", extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "../evil"}},
		{"invalid source_table", extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "trade", SourceTable: "tbl; DROP TABLE x"}},
		{"javascript source_url", extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "trade", SourceURL: "javascript:alert(1)"}},
		{"file source_url", extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "trade", SourceURL: "file:///etc/passwd"}},
		{"control char source_url", extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "trade", SourceURL: "https://example.com/\x00foo"}},
		{"oversized source_url", extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "trade", SourceURL: "https://example.com/" + strings.Repeat("a", 2100)}},
	}
	for _, tc := range badReqs {
		if err := tc.req.Validate(); err == nil {
			t.Errorf("%s: expected validation error, got nil", tc.name)
		}
	}

	// Valid response covering options with colors, relation metadata, currency precision, and read-only computed/system fields.
	resp := extsdk.DiscoverSchemaResponse{
		SourceSystem: "feishu_bitable",
		SourceAppID:  "bascnXXXX",
		DiscoveredAt: time.Date(2026, 12, 25, 4, 0, 0, 0, time.UTC),
		Tables: []extsdk.TableSchemaDescriptor{
			{
				SourceTable:     "tblOrders01",
				SourceAppID:     "bascnXXXX",
				Name:            "外贸订单",
				PrimaryKeyField: "fld_order_no",
				CursorField:     "fld_updated_at",
				Fields: []extsdk.FieldSchemaDescriptor{
					{
						Key:           "fld_order_no",
						SourceFieldID: "fld001",
						Name:          "订单号",
						Type:          "text",
						SourceType:    "1",
						Primary:       true,
						Required:      true,
					},
					{
						Key:           "fld_status",
						SourceFieldID: "fld002",
						Name:          "状态",
						Type:          "single_select",
						SourceType:    "3",
						Options: []extsdk.FieldOptionDescriptor{
							{ID: "opt1", Name: "草稿", Color: "tone-neutral"},
							{ID: "opt2", Name: "已签单", Color: "tone-success"},
						},
					},
					{
						Key:           "fld_customer",
						SourceFieldID: "fld003",
						Name:          "关联客户",
						Type:          "link",
						SourceType:    "21",
						Relation: &extsdk.FieldRelationMeta{
							TargetTableID:   "tblCustomers01",
							TargetTableName: "客户台账",
							TargetFieldKey:  "fld_cust_name",
							Bidirectional:   true,
							Multiple:        false,
						},
					},
					{
						Key:           "fld_amount",
						SourceFieldID: "fld004",
						Name:          "金额",
						Type:          "currency",
						SourceType:    "2",
						CurrencyCode:  "USD",
						Precision:     2,
					},
					{
						Key:           "fld_updated_at",
						SourceFieldID: "fld005",
						Name:          "最后更新时间",
						Type:          "updated_time",
						SourceType:    "1002",
						ReadOnly:      true,
					},
				},
			},
		},
	}
	if err := resp.Validate(); err != nil {
		t.Fatalf("valid DiscoverSchemaResponse failed: %v", err)
	}

	// JSON round-trip preserves all fields cleanly.
	raw, err := json.Marshal(resp)
	if err != nil {
		t.Fatalf("marshal DiscoverSchemaResponse: %v", err)
	}
	var decoded extsdk.DiscoverSchemaResponse
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal DiscoverSchemaResponse: %v", err)
	}
	if err := decoded.Validate(); err != nil {
		t.Fatalf("decoded DiscoverSchemaResponse invalid: %v", err)
	}
	if !decoded.Tables[0].Fields[4].ReadOnly || decoded.Tables[0].Fields[2].Relation.TargetTableID != "tblCustomers01" {
		t.Fatalf("round-trip lost metadata: %+v", decoded)
	}
}

func TestConnectorDiscoverSchemaResponseRejectsInvalidDescriptors(t *testing.T) {
	cases := []struct {
		name string
		resp extsdk.DiscoverSchemaResponse
	}{
		{
			name: "missing source_system",
			resp: extsdk.DiscoverSchemaResponse{
				Tables: []extsdk.TableSchemaDescriptor{{SourceTable: "t1", Name: "T1", Fields: []extsdk.FieldSchemaDescriptor{{Key: "f1", Name: "F1", Type: "text"}}}},
			},
		},
		{
			name: "empty tables",
			resp: extsdk.DiscoverSchemaResponse{SourceSystem: "feishu_bitable"},
		},
		{
			name: "duplicate source_table",
			resp: extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				Tables: []extsdk.TableSchemaDescriptor{
					{SourceTable: "t1", Name: "T1", Fields: []extsdk.FieldSchemaDescriptor{{Key: "f1", Name: "F1", Type: "text"}}},
					{SourceTable: "t1", Name: "T1 dup", Fields: []extsdk.FieldSchemaDescriptor{{Key: "f1", Name: "F1", Type: "text"}}},
				},
			},
		},
		{
			name: "unsupported field type",
			resp: extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				Tables: []extsdk.TableSchemaDescriptor{
					{SourceTable: "t1", Name: "T1", Fields: []extsdk.FieldSchemaDescriptor{{Key: "f1", Name: "F1", Type: "evil_script"}}},
				},
			},
		},
		{
			name: "duplicate option name",
			resp: extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				Tables: []extsdk.TableSchemaDescriptor{
					{
						SourceTable: "t1", Name: "T1",
						Fields: []extsdk.FieldSchemaDescriptor{{
							Key: "f1", Name: "Status", Type: "select",
							Options: []extsdk.FieldOptionDescriptor{{Name: "Open"}, {Name: "Open"}},
						}},
					},
				},
			},
		},
		{
			name: "relation missing target_table_id",
			resp: extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				Tables: []extsdk.TableSchemaDescriptor{
					{
						SourceTable: "t1", Name: "T1",
						Fields: []extsdk.FieldSchemaDescriptor{{
							Key: "f1", Name: "Link", Type: "link",
							Relation: &extsdk.FieldRelationMeta{Bidirectional: true},
						}},
					},
				},
			},
		},
		{
			name: "unknown primary_key_field",
			resp: extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				Tables: []extsdk.TableSchemaDescriptor{
					{
						SourceTable: "t1", Name: "T1", PrimaryKeyField: "missing_key",
						Fields: []extsdk.FieldSchemaDescriptor{{Key: "f1", Name: "F1", Type: "text"}},
					},
				},
			},
		},
		{
			name: "invalid precision",
			resp: extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				Tables: []extsdk.TableSchemaDescriptor{
					{
						SourceTable: "t1", Name: "T1",
						Fields: []extsdk.FieldSchemaDescriptor{{Key: "f1", Name: "Amt", Type: "currency", Precision: 20}},
					},
				},
			},
		},
	}

	for _, tc := range cases {
		if err := tc.resp.Validate(); err == nil {
			t.Errorf("%s: expected validation error, got nil", tc.name)
		}
	}
}
