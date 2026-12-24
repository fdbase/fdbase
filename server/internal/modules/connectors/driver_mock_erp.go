package connectors

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// MockERPDriver is a deterministic built-in pure-Go connector driver for offline E2E tests,
// CI pipelines, and the Foreign Trade ERP ontology showcase.
type MockERPDriver struct {
	mu                sync.Mutex
	writebackAttempts map[string]int
	writebackRecords  map[string]extsdk.WritebackRequest
}

// NewMockERPDriver creates a deterministic MockERPDriver instance.
func NewMockERPDriver() *MockERPDriver {
	return &MockERPDriver{
		writebackAttempts: make(map[string]int),
		writebackRecords:  make(map[string]extsdk.WritebackRequest),
	}
}

func (d *MockERPDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverMockERP
}

// RecordedWriteback returns a previously accepted writeback request by idempotency request_id (for tests).
func (d *MockERPDriver) RecordedWriteback(requestID string) (extsdk.WritebackRequest, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	r, ok := d.writebackRecords[requestID]
	return r, ok
}

type mockFixtureRow struct {
	pk      string
	cursor  string
	deleted bool
	data    map[string]any
}

func (d *MockERPDriver) SyncBatch(
	_ context.Context,
	src *ConnectorSource,
	_ map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	table := strings.TrimSpace(req.SourceTable)
	if table == "" && src != nil {
		table = src.SourceTable
	}
	rows := buildMockERPFixtures(table, src)

	sort.Slice(rows, func(i, j int) bool {
		if rows[i].cursor != rows[j].cursor {
			return rows[i].cursor < rows[j].cursor
		}
		return rows[i].pk < rows[j].pk
	})

	cursorVal := ""
	if req.SyncMode == extsdk.SyncModeIncrementalCursor && req.Cursor != nil {
		cursorVal = strings.TrimSpace(req.Cursor.Value)
	}

	filtered := make([]mockFixtureRow, 0, len(rows))
	for _, r := range rows {
		if cursorVal != "" && r.cursor <= cursorVal {
			continue
		}
		filtered = append(filtered, r)
	}

	batchSize := req.BatchSize
	if batchSize <= 0 || batchSize > extsdk.MaxConnectorBatchSize {
		batchSize = 100
	}
	hasMore := false
	if len(filtered) > batchSize {
		filtered = filtered[:batchSize]
		hasMore = true
	}

	now := time.Now().UTC()
	sourceSystem := "mock_erp"
	if src != nil && strings.TrimSpace(src.Slug) != "" {
		sourceSystem = "mock_erp:" + src.Slug
	}
	cursorCol := "updated_at"
	if src != nil && strings.TrimSpace(src.CursorColumn) != "" {
		cursorCol = src.CursorColumn
	}

	out := make([]extsdk.ProjectedRecord, 0, len(filtered))
	deletedCount := 0
	lastCursor := cursorVal
	for _, row := range filtered {
		if row.deleted {
			deletedCount++
		}
		payload := make(map[string]any, len(row.data)+1)
		for k, v := range row.data {
			payload[k] = v
		}
		payload[cursorCol] = row.cursor
		out = append(out, extsdk.ProjectedRecord{
			SourcePK: row.pk,
			Data:     payload,
			Deleted:  row.deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    table,
				SourcePK:       row.pk,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksum(payload, row.deleted),
			},
		})
		lastCursor = row.cursor
	}

	var nextCursor *extsdk.SyncCursor
	if lastCursor != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:    cursorCol,
			Value:     lastCursor,
			UpdatedAt: now,
		}
	}

	return &extsdk.SyncBatchResponse{
		Records:    out,
		NextCursor: nextCursor,
		HasMore:    hasMore,
		Stats: &extsdk.SyncBatchStats{
			Fetched: len(out),
			Deleted: deletedCount,
		},
	}, nil
}

func (d *MockERPDriver) Writeback(
	_ context.Context,
	src *ConnectorSource,
	_ map[string]string,
	_ extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}
	cfg := map[string]any{}
	if src != nil && src.Config != nil {
		cfg = src.Config
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	if existing, ok := d.writebackRecords[req.RequestID]; ok {
		return &extsdk.WritebackResponse{
			RequestID:   existing.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: "erp-wb-" + existing.RequestID,
			Message:     "idempotent replay accepted by mock_erp",
			Result:      map[string]any{"operation": existing.Operation, "replayed": true},
			CompletedAt: time.Now().UTC(),
		}, nil
	}

	d.writebackAttempts[req.RequestID]++
	attempt := d.writebackAttempts[req.RequestID]

	if configBool(cfg, "non_retryable_fail") {
		return &extsdk.WritebackResponse{
			RequestID: req.RequestID,
			Status:    extsdk.WritebackStatusFailed,
			Message:   "mock_erp rejected payload: validation error (non-retryable)",
			Retryable: false,
		}, &DriverError{Retryable: false, Message: "mock_erp rejected payload (non-retryable)"}
	}
	if configBool(cfg, "always_fail_writeback") {
		return &extsdk.WritebackResponse{
			RequestID: req.RequestID,
			Status:    extsdk.WritebackStatusFailed,
			Message:   fmt.Sprintf("mock_erp upstream unavailable (attempt %d)", attempt),
			Retryable: true,
		}, &DriverError{Retryable: true, Message: fmt.Sprintf("mock_erp upstream unavailable (attempt %d)", attempt)}
	}
	if failTimes := configInt(cfg, "fail_writeback_times", 0); failTimes > 0 && attempt <= failTimes {
		return &extsdk.WritebackResponse{
			RequestID: req.RequestID,
			Status:    extsdk.WritebackStatusFailed,
			Message:   fmt.Sprintf("mock_erp transient timeout (attempt %d/%d)", attempt, failTimes),
			Retryable: true,
		}, &DriverError{Retryable: true, Message: fmt.Sprintf("mock_erp transient timeout (attempt %d/%d)", attempt, failTimes)}
	}

	d.writebackRecords[req.RequestID] = req
	return &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatusSucceeded,
		ExternalRef: "erp-wb-" + req.RequestID,
		Message:     "writeback applied in mock_erp",
		Result: map[string]any{
			"operation":   req.Operation,
			"approval_id": req.ApprovalID,
			"attempt":     attempt,
			"applied":     true,
		},
		CompletedAt: time.Now().UTC(),
	}, nil
}

func buildMockERPFixtures(table string, src *ConnectorSource) []mockFixtureRow {
	var rows []mockFixtureRow
	switch strings.ToLower(strings.TrimSpace(table)) {
	case "sales_orders", "erp_sales_orders":
		rows = []mockFixtureRow{
			{
				pk:     "SO-2026-0001",
				cursor: "2026-01-10T08:00:00Z",
				data: map[string]any{
					"order_no": "SO-2026-0001", "customer_code": "CUST-001", "incoterm": "FOB",
					"currency": "USD", "total_amount": 48500.00, "status": "confirmed", "region": "EU",
				},
			},
			{
				pk:     "SO-2026-0002",
				cursor: "2026-01-12T10:30:00Z",
				data: map[string]any{
					"order_no": "SO-2026-0002", "customer_code": "CUST-002", "incoterm": "CIF",
					"currency": "USD", "total_amount": 128000.00, "status": "pending_shipment", "region": "NA",
				},
			},
			{
				pk:     "SO-2026-0003",
				cursor: "2026-01-15T14:15:00Z",
				data: map[string]any{
					"order_no": "SO-2026-0003", "customer_code": "CUST-001", "incoterm": "DDP",
					"currency": "EUR", "total_amount": 92000.00, "status": "in_production", "region": "EU",
				},
			},
		}
	case "inventory_skus", "erp_inventory":
		rows = []mockFixtureRow{
			{
				pk:     "SKU-LED-400W",
				cursor: "2026-01-05T09:00:00Z",
				data: map[string]any{
					"sku": "SKU-LED-400W", "name": "Industrial LED High Bay 400W",
					"available_qty": 1200, "unit_cost_usd": 42.50, "warehouse": "SZ-01",
				},
			},
			{
				pk:     "SKU-INV-5KW",
				cursor: "2026-01-08T11:00:00Z",
				data: map[string]any{
					"sku": "SKU-INV-5KW", "name": "Hybrid Solar Inverter 5kW",
					"available_qty": 340, "unit_cost_usd": 315.00, "warehouse": "NB-02",
				},
			},
		}
	default: // "customers" / "erp_customers"
		rows = []mockFixtureRow{
			{
				pk:     "CUST-001",
				cursor: "2026-01-01T00:00:01Z",
				data: map[string]any{
					"customer_code": "CUST-001", "company_name": "Nordic Solar GmbH",
					"country": "DE", "region": "EU", "credit_tier": "A", "credit_limit_usd": 500000,
				},
			},
			{
				pk:     "CUST-002",
				cursor: "2026-01-02T00:00:01Z",
				data: map[string]any{
					"customer_code": "CUST-002", "company_name": "Pacific Grid Imports LLC",
					"country": "US", "region": "NA", "credit_tier": "A+", "credit_limit_usd": 850000,
				},
			},
			{
				pk:     "CUST-003",
				cursor: "2026-01-03T00:00:01Z",
				data: map[string]any{
					"customer_code": "CUST-003", "company_name": "Meridian Trade Co.",
					"country": "SG", "region": "APAC", "credit_tier": "B", "credit_limit_usd": 200000,
				},
			},
		}
	}

	// Optional config-driven extra records / soft-delete tombstones for incremental sync tests.
	if src != nil && src.Config != nil {
		if rawExtras, ok := src.Config["extra_records"].([]any); ok {
			for _, item := range rawExtras {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				pk := strings.TrimSpace(fmt.Sprintf("%v", m["source_pk"]))
				cur := strings.TrimSpace(fmt.Sprintf("%v", m["cursor"]))
				if pk == "" || cur == "" {
					continue
				}
				del, _ := m["deleted"].(bool)
				data, _ := m["data"].(map[string]any)
				if data == nil {
					data = map[string]any{}
				}
				rows = append(rows, mockFixtureRow{
					pk:      pk,
					cursor:  cur,
					deleted: del,
					data:    data,
				})
			}
		}
	}
	return rows
}
