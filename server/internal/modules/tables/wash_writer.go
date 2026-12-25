package tables

import (
	"context"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// CapTableWashWriter is the Cordis capability token exposing Wash-on-Ingest table creation
// and deterministic bulk row ingestion without cross-module imports.
var CapTableWashWriter = extruntime.NewToken[contracts.TableWashWriter](contracts.TokenIDTableWashWriter, contracts.LivingKBTokenVersion)

var _ contracts.TableWashWriter = (*Store)(nil)

const washBulkChunkSize = 500

// CreateTableWithRows implements contracts.TableWashWriter by atomically creating a strongly-typed
// FDBase table and batch-inserting Go-normalized rows via BulkRecords (each chunk tagged with a
// shared batch_id for auditability and 1-click Undo).
func (s *Store) CreateTableWithRows(ctx context.Context, in contracts.WashCreateTableInput) (*contracts.WashCreateTableResult, error) {
	if s == nil {
		return nil, fmt.Errorf("%w: tables store unavailable", ErrInvalid)
	}
	fields := make([]AddFieldInput, 0, len(in.Columns))
	for i, col := range in.Columns {
		ft := NormalizeFieldType(col.FieldType)
		if !IsValidFieldType(ft) || IsComputedFieldType(ft) || ft == FieldTypeAutoNumber {
			ft = FieldTypeText
		}
		pos := i
		fields = append(fields, AddFieldInput{
			FieldKey: col.Key,
			Name:     col.Name,
			Type:     ft,
			Options:  col.Options,
			Position: &pos,
		})
	}
	desc := strings.TrimSpace(in.Description)
	if src := strings.TrimSpace(in.SourceURI); src != "" && !strings.Contains(desc, src) {
		if desc != "" {
			desc += "\n"
		}
		desc += "Source: " + src
	}
	tbl, err := s.CreateTable(ctx, CreateTableInput{
		OrgID:       in.OrgID,
		SpaceID:     in.SpaceID,
		SpaceSlug:   in.SpaceSlug,
		Name:        in.Name,
		Description: desc,
		CreatedBy:   in.CreatedBy,
		Fields:      fields,
	})
	if err != nil {
		return nil, err
	}

	actor := Actor{
		Type: ActorImport,
		ID:   strings.TrimSpace(in.CreatedBy),
	}
	if actor.ID == "" {
		actor.ID = "kb-wash"
	}

	inserted := 0
	var lastBatchID string
	for start := 0; start < len(in.Rows); start += washBulkChunkSize {
		end := start + washBulkChunkSize
		if end > len(in.Rows) {
			end = len(in.Rows)
		}
		items := make([]BulkRowValue, 0, end-start)
		for _, row := range in.Rows[start:end] {
			if len(row) == 0 {
				continue
			}
			items = append(items, BulkRowValue{Data: row})
		}
		if len(items) == 0 {
			continue
		}
		bulkRes, err := s.BulkRecords(ctx, tbl.Table.ID, actor, BulkRecordsInput{
			Action:     "update",
			ValuesList: items,
		})
		if err != nil {
			return nil, fmt.Errorf("tables: bulk ingest washed rows [%d:%d]: %w", start, end, err)
		}
		inserted += bulkRes.Inserted
		lastBatchID = bulkRes.BatchID
	}

	return &contracts.WashCreateTableResult{
		TableID:      tbl.Table.ID,
		TableSlug:    tbl.Table.Slug,
		TableName:    tbl.Table.Name,
		RecordsCount: inserted,
		BatchID:      lastBatchID,
	}, nil
}
