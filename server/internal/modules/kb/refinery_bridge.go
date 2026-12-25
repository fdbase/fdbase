package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/storage"
)

var _ contracts.VFSRefineryBridge = (*VFSService)(nil)
var _ contracts.VFSFilePathResolver = (*VFSService)(nil)

// ShouldSkipRefineryPath reports whether relPath should bypass document RefineryTrigger
// (currently all internal meeting audio/attachment paths under `.meetings/`).
func ShouldSkipRefineryPath(relPath string) bool {
	return contracts.IsMeetingsInternalPath(relPath)
}

// ReadVFSFileForRefinery implements contracts.VFSRefineryBridge by reading raw bytes and metadata
// from the space VFS without exposing internal/modules/kb types or SQL to ext-refinery.
func (s *VFSService) ReadVFSFileForRefinery(ctx context.Context, spaceSlug, relPath string) ([]byte, *contracts.VFSFileRef, error) {
	if s == nil {
		return nil, nil, fmt.Errorf("%w: VFSService is nil", ErrInvalidInput)
	}
	raw, sf, err := s.ReadFile(ctx, spaceSlug, relPath)
	if err != nil {
		return nil, nil, err
	}
	return raw, spaceFileToRefineryRef(sf), nil
}

// LookupVFSFileRefineryMeta implements contracts.VFSRefineryBridge for GET /files/refined metadata reads.
func (s *VFSService) LookupVFSFileRefineryMeta(ctx context.Context, spaceSlug, relPath string) (*contracts.VFSFileRef, error) {
	if s == nil {
		return nil, fmt.Errorf("%w: VFSService is nil", ErrInvalidInput)
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	ref := &contracts.VFSFileRef{
		SpaceID:          space.ID,
		SpaceSlug:        space.Slug,
		RelPath:          cleanPath,
		RefineryStatus:   RefineryStatusPending,
		RefineryTier:     RefineryTierMetaOnly,
		RefineryWarnings: []string{},
		RefineryMeta:     map[string]any{},
	}

	if space.ID != "" && s.pool != nil {
		var warningsRaw, metaRaw []byte
		qErr := s.pool.QueryRow(ctx, `
			SELECT id::text, COALESCE(sha256, ''), refinery_status, refinery_tier,
			       COALESCE(refinery_engine, ''), COALESCE(refinery_profile_hash, ''),
			       COALESCE(refinery_error, ''), COALESCE(refinery_warnings, '[]'::jsonb),
			       COALESCE(refinery_meta, '{}'::jsonb), chunks_count
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, space.ID, cleanPath).Scan(
			&ref.ID, &ref.SHA256, &ref.RefineryStatus, &ref.RefineryTier,
			&ref.RefineryEngine, &ref.RefineryProfileHash, &ref.RefineryError,
			&warningsRaw, &metaRaw, &ref.ChunksCount,
		)
		if qErr != nil {
			if errors.Is(qErr, pgx.ErrNoRows) {
				if _, _, rErr := s.ReadFile(ctx, spaceSlug, cleanPath); rErr != nil {
					return nil, rErr
				}
			} else {
				return nil, fmt.Errorf("kb: query refined file metadata: %w", qErr)
			}
		} else {
			if len(warningsRaw) > 0 {
				var w []string
				if json.Unmarshal(warningsRaw, &w) == nil && w != nil {
					ref.RefineryWarnings = w
				}
			}
			if len(metaRaw) > 0 {
				var m map[string]any
				if json.Unmarshal(metaRaw, &m) == nil && m != nil {
					ref.RefineryMeta = m
				}
			}
		}
	}
	return ref, nil
}

// MarkVFSFileRefineryQueued implements contracts.VFSRefineryBridge.
func (s *VFSService) MarkVFSFileRefineryQueued(ctx context.Context, spaceSlug, relPath, jobID string) error {
	if s == nil || s.pool == nil || ShouldSkipRefineryPath(relPath) {
		return nil
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE space_files
		SET refinery_status = 'queued',
		    refinery_error = '',
		    last_job_id = CASE WHEN $3 <> '' THEN $3 ELSE last_job_id END,
		    updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
	`, space.ID, cleanPath, strings.TrimSpace(jobID))
	return err
}

// MarkVFSFileRefineryParsing implements contracts.VFSRefineryBridge.
func (s *VFSService) MarkVFSFileRefineryParsing(ctx context.Context, fileID, jobID string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(fileID) == "" {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE space_files
		SET refinery_status = 'parsing',
		    refinery_error = '',
		    last_job_id = CASE WHEN $2 <> '' THEN $2 ELSE last_job_id END,
		    updated_at = now()
		WHERE id = $1::uuid
	`, strings.TrimSpace(fileID), strings.TrimSpace(jobID))
	return err
}

// UpdateVFSFileRefineryResult implements contracts.VFSRefineryBridge.
func (s *VFSService) UpdateVFSFileRefineryResult(ctx context.Context, fileID string, upd contracts.VFSRefineryStatusUpdate) error {
	if s == nil || s.pool == nil || strings.TrimSpace(fileID) == "" {
		return nil
	}
	warnings := upd.Warnings
	if warnings == nil {
		warnings = []string{}
	}
	meta := upd.Meta
	if meta == nil {
		meta = map[string]any{}
	}
	warningsJSON, _ := json.Marshal(warnings)
	metaJSON, _ := json.Marshal(meta)
	if _, err := s.pool.Exec(ctx, `
		UPDATE space_files
		SET refinery_tier = $2,
		    refinery_status = $3,
		    refinery_engine = $4,
		    refinery_profile_hash = $5,
		    refinery_error = '',
		    refinery_warnings = $6::jsonb,
		    refinery_meta = $7::jsonb,
		    chunks_count = $8,
		    refinery_cache_sha256 = $9,
		    refined_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, strings.TrimSpace(fileID), upd.Tier, upd.Status, upd.Engine, upd.ProfileHash, string(warningsJSON), string(metaJSON), upd.ChunksCount, upd.CacheSHA256); err != nil {
		return fmt.Errorf("kb: update space_files refinery status: %w", err)
	}
	return nil
}

// MarkVFSFileRefineryFailed implements contracts.VFSRefineryBridge.
func (s *VFSService) MarkVFSFileRefineryFailed(ctx context.Context, fileID, errMsg string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(fileID) == "" {
		return nil
	}
	msg := strings.TrimSpace(errMsg)
	if len(msg) > 2000 {
		msg = msg[:2000]
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE space_files
		SET refinery_status = 'failed',
		    refinery_error = $2,
		    updated_at = now()
		WHERE id = $1::uuid
	`, strings.TrimSpace(fileID), msg)
	return err
}

// CountVFSRefineryStatuses implements contracts.VFSRefineryBridge.
func (s *VFSService) CountVFSRefineryStatuses(ctx context.Context, spaceSlug string) (string, string, contracts.VFSRefineryStatusCounts, error) {
	if s == nil {
		return "", "", contracts.VFSRefineryStatusCounts{}, fmt.Errorf("%w: VFSService is nil", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return "", "", contracts.VFSRefineryStatusCounts{}, err
	}
	var counts contracts.VFSRefineryStatusCounts
	if space.ID != "" && s.pool != nil {
		rows, qErr := s.pool.Query(ctx, `
			SELECT refinery_status, COUNT(*)::int
			FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			GROUP BY refinery_status
		`, space.ID)
		if qErr != nil {
			return "", "", counts, fmt.Errorf("kb: query refinery status counts: %w", qErr)
		}
		defer rows.Close()
		for rows.Next() {
			var status string
			var cnt int
			if err := rows.Scan(&status, &cnt); err != nil {
				return "", "", counts, err
			}
			switch status {
			case RefineryStatusPending:
				counts.Pending += cnt
			case RefineryStatusQueued:
				counts.Queued += cnt
			case RefineryStatusParsing:
				counts.Parsing += cnt
			case RefineryStatusIndexed, "ready", "done":
				counts.Indexed += cnt
			case RefineryStatusPartial:
				counts.Partial += cnt
			case RefineryStatusFailed:
				counts.Failed += cnt
			default:
				counts.Pending += cnt
			}
		}
		if err := rows.Err(); err != nil {
			return "", "", counts, err
		}
	}
	return space.ID, space.Slug, counts, nil
}

// OnSpaceDelete implements the SpaceDeleteHook callback for ext-vfs, cleaning up cached
// local space handles and any remaining VFS rows owned by internal/modules/kb.
// When invoked inside storage.PostgresStore.DeleteSpace, SQL deletions execute on the shared
// transaction from ctx so a later hook veto rolls back all deletions atomically.
func (s *VFSService) OnSpaceDelete(ctx context.Context, spaceID string) error {
	if s == nil || strings.TrimSpace(spaceID) == "" {
		return nil
	}
	type sqlExecQuerier interface {
		Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
		QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	}
	var db sqlExecQuerier
	if tx := storage.SpaceDeleteTxFromContext(ctx); tx != nil {
		db = tx
	} else if s.pool != nil {
		db = s.pool
	}
	var slug string
	if db != nil {
		_ = db.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&slug)
		if _, err := db.Exec(ctx, `DELETE FROM space_file_versions WHERE file_id IN (SELECT id FROM space_files WHERE space_id = $1::uuid)`, spaceID); err != nil {
			return fmt.Errorf("kb: delete space_file_versions on space delete: %w", err)
		}
		if _, err := db.Exec(ctx, `DELETE FROM share_links WHERE space_id = $1::uuid`, spaceID); err != nil {
			return fmt.Errorf("kb: delete share_links on space delete: %w", err)
		}
		if _, err := db.Exec(ctx, `DELETE FROM space_files WHERE space_id = $1::uuid`, spaceID); err != nil {
			return fmt.Errorf("kb: delete space_files on space delete: %w", err)
		}
		if _, err := db.Exec(ctx, `DELETE FROM space_folders WHERE space_id = $1::uuid`, spaceID); err != nil {
			return fmt.Errorf("kb: delete space_folders on space delete: %w", err)
		}
	}
	if slug != "" {
		s.handlesMu.Lock()
		if h, ok := s.handles[slug]; ok {
			_ = h.close()
			delete(s.handles, slug)
		}
		s.handlesMu.Unlock()
	}
	return nil
}

func spaceFileToRefineryRef(sf *SpaceFile) *contracts.VFSFileRef {
	if sf == nil {
		return nil
	}
	return &contracts.VFSFileRef{
		ID:                  sf.ID,
		SpaceID:             sf.SpaceID,
		SpaceSlug:           sf.SpaceSlug,
		RelPath:             sf.RelPath,
		MimeType:            sf.MimeType,
		SizeBytes:           sf.SizeBytes,
		SHA256:              sf.SHA256,
		RefineryTier:        sf.RefineryTier,
		RefineryStatus:      sf.RefineryStatus,
		RefineryEngine:      sf.RefineryEngine,
		RefineryProfileHash: sf.RefineryProfileHash,
		RefineryError:       sf.RefineryError,
		RefineryWarnings:    append([]string(nil), sf.RefineryWarnings...),
		RefineryMeta:        sf.RefineryMeta,
		ChunksCount:         sf.ChunksCount,
		LastJobID:           sf.LastJobID,
	}
}
