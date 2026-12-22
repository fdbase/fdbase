package server

import (
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/tables"
)

func TestTableStagedProposalCacheLifecycle(t *testing.T) {
	cache := newStagedProposalCache()

	rows1 := []tables.BatchRowInput{
		{
			RecordID: "rec-1",
			Data:     map[string]any{"arr": 198000, "stage": "已签约"},
			CellSources: map[string]tables.CellSource{
				"arr": {URI: "fdb://product-kb/file/reports/q4.md", Anchor: "ARR 198000", Confidence: 0.72},
			},
		},
	}
	prop1 := tables.BatchProposal{
		ProposalID:     "prop-1",
		TableID:        "tbl-a",
		ExceptionCount: 1,
		Summary: tables.BatchProposalSummary{
			TotalRows:      1,
			UpdateCount:    1,
			ExceptionRows:  1,
			ExceptionCells: 1,
		},
		Rows: []tables.ProposedRow{
			{
				RowIndex:     0,
				Action:       "update",
				RecordID:     "rec-1",
				BeforeData:   map[string]any{"arr": 185000},
				AfterData:    map[string]any{"arr": 198000},
				HasException: true,
			},
		},
	}

	cache.putProposal(prop1, rows1, "AI staged sync #1")
	time.Sleep(2 * time.Millisecond)

	// Legacy MCP-style put remains compatible and discoverable in listForTable.
	rows2 := []tables.BatchRowInput{
		{Data: map[string]any{"customer": "天枢云计算中心", "arr": 176000}},
	}
	cache.put("prop-2", "tbl-a", rows2)
	cache.put("prop-other", "tbl-b", rows2)

	listedA := cache.listForTable("tbl-a")
	if len(listedA) != 2 {
		t.Fatalf("expected 2 proposals for tbl-a, got %d", len(listedA))
	}
	if listedA[0].proposalID != "prop-2" || listedA[1].proposalID != "prop-1" {
		t.Fatalf("expected newest-first ordering [prop-2, prop-1], got [%s, %s]", listedA[0].proposalID, listedA[1].proposalID)
	}
	if listedA[1].summaryText != "AI staged sync #1" || listedA[1].proposal == nil || len(listedA[1].proposal.Rows) != 1 {
		t.Fatalf("expected cached proposal snapshot & summaryText on prop-1, got %+v", listedA[1])
	}

	// deleteForTable must respect table isolation.
	if cache.deleteForTable("prop-1", "tbl-b") {
		t.Fatalf("deleteForTable should not delete prop-1 from wrong table tbl-b")
	}
	if !cache.deleteForTable("prop-1", "tbl-a") {
		t.Fatalf("expected deleteForTable to delete prop-1 from tbl-a")
	}
	if _, ok := cache.get("prop-1", "tbl-a"); ok {
		t.Fatalf("expected prop-1 to be removed after deleteForTable")
	}
	if len(cache.listForTable("tbl-b")) != 1 {
		t.Fatalf("expected tbl-b proposal to remain untouched")
	}
}
