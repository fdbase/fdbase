package tables

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// CapTableWashWriter is the Cordis capability token exposing Wash-on-Ingest table creation
// and deterministic bulk row ingestion without cross-module imports.
var CapTableWashWriter = extruntime.NewToken[contracts.TableWashWriter](contracts.TokenIDTableWashWriter, contracts.LivingKBTokenVersion)

var _ contracts.TableWashWriter = (*Store)(nil)

const washRollbackTimeout = 10 * time.Second

// CreateTableWithRows implements contracts.TableWashWriter by creating a strongly-typed
// FDBase table and ingesting Go-normalized rows via high-throughput pgx.CopyFrom in
// 5,000-row chunks under a single shared batch_id. If any chunk fails, the newly created
// table is compensated via DeleteTable so zero orphan tables remain.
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

	batchRows := make([]BatchRowInput, 0, len(in.Rows))
	for _, row := range in.Rows {
		if len(row) == 0 {
			continue
		}
		batchRows = append(batchRows, BatchRowInput{Data: row})
	}

	commitRes, err := s.commitImportCopyFrom(ctx, tbl, actor, batchRows)
	if err != nil {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), washRollbackTimeout)
		defer cancel()
		if delErr := s.DeleteTable(cleanupCtx, tbl.Table.ID); delErr != nil {
			slog.Warn("tables: failed to rollback orphan table after wash copy-import error",
				"table_id", tbl.Table.ID,
				"rollback_error", delErr,
				"cause", err,
			)
		}
		return nil, fmt.Errorf("tables: copy-import washed rows into table %s: %w", tbl.Table.ID, err)
	}

	return &contracts.WashCreateTableResult{
		TableID:      tbl.Table.ID,
		TableSlug:    tbl.Table.Slug,
		TableName:    tbl.Table.Name,
		RecordsCount: commitRes.Inserted,
		BatchID:      commitRes.BatchID,
	}, nil
}
