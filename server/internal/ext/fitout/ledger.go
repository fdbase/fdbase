package fitout

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// ListAssetLedger returns all tracked fitout_asset_ledger entries for (orgID, slug).
func (s *LifecycleStore) ListAssetLedger(ctx context.Context, orgID, slug string) ([]AssetLedgerEntry, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	return listAssetLedgerQuery(ctx, s.pool, strings.TrimSpace(orgID), slug)
}

func listAssetLedgerQuery(ctx context.Context, q releaseQueryer, orgID, slug string) ([]AssetLedgerEntry, error) {
	rows, err := q.Query(ctx, `
		SELECT org_id, fitout_slug, asset_kind, asset_slug, space_id, space_slug,
		       resource_id, base_hash, last_applied_version, metadata_json, updated_at
		FROM fitout_asset_ledger
		WHERE org_id = $1 AND fitout_slug = $2
		ORDER BY asset_kind ASC, asset_slug ASC
	`, strings.TrimSpace(orgID), slug)
	if err != nil {
		return nil, fmt.Errorf("fitout: query fitout_asset_ledger for (%q, %q): %w", orgID, slug, err)
	}
	defer rows.Close()

	var out []AssetLedgerEntry
	for rows.Next() {
		var e AssetLedgerEntry
		var metaRaw []byte
		if err := rows.Scan(
			&e.OrgID, &e.FitoutSlug, &e.AssetKind, &e.AssetSlug, &e.SpaceID, &e.SpaceSlug,
			&e.ResourceID, &e.BaseHash, &e.LastAppliedVersion, &metaRaw, &e.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("fitout: scan fitout_asset_ledger: %w", err)
		}
		e.Metadata = decodeJSONMapOrEmpty(metaRaw)
		out = append(out, e)
	}
	errRows := rows.Err()
	rows.Close()
	if errRows != nil {
		return nil, fmt.Errorf("fitout: iterate fitout_asset_ledger: %w", errRows)
	}
	if len(out) == 0 && strings.TrimSpace(orgID) != "" {
		// Fallback to legacy org_id='' rows if bundle was installed before org_id scoping.
		return listAssetLedgerQuery(ctx, q, "", slug)
	}
	return out, nil
}

func indexLedgerMap(entries []AssetLedgerEntry) map[string]AssetLedgerEntry {
	out := make(map[string]AssetLedgerEntry, len(entries))
	for _, e := range entries {
		out[e.LedgerKey()] = e
	}
	return out
}

func syncAssetLedgerTx(
	ctx context.Context,
	tx pgx.Tx,
	orgID, slug, version string,
	entries []AssetLedgerEntry,
	prior map[string]AssetLedgerEntry,
	replaceAll bool,
) error {
	orgNorm := strings.TrimSpace(orgID)
	if replaceAll {
		if _, err := tx.Exec(ctx, `
			DELETE FROM fitout_asset_ledger
			WHERE (org_id = $1 OR ($1 <> '' AND org_id = '')) AND fitout_slug = $2
		`, orgNorm, slug); err != nil {
			return fmt.Errorf("fitout: clear asset ledger for rollback (%q, %q): %w", orgNorm, slug, err)
		}
	}

	for _, entry := range entries {
		kind := strings.TrimSpace(entry.AssetKind)
		aSlug := strings.TrimSpace(entry.AssetSlug)
		if kind == "" || aSlug == "" {
			continue
		}
		baseHash := strings.TrimSpace(entry.BaseHash)
		appliedVer := strings.TrimSpace(entry.LastAppliedVersion)
		if appliedVer == "" {
			appliedVer = version
		}
		// When an asset drifted in L5 and was preserved, keep its original base_hash & last_applied_version
		// so subsequent upgrades continue detecting it accurately as customer-customized.
		if entry.PreservedDrift {
			if prev, ok := prior[LedgerKey(kind, aSlug)]; ok && prev.BaseHash != "" {
				baseHash = prev.BaseHash
				if prev.LastAppliedVersion != "" {
					appliedVer = prev.LastAppliedVersion
				}
			}
		}
		metaRaw, err := marshalMapOrEmpty(entry.Metadata)
		if err != nil {
			return fmt.Errorf("fitout: marshal ledger metadata for %s:%s: %w", kind, aSlug, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO fitout_asset_ledger (
				org_id, fitout_slug, asset_kind, asset_slug, space_id, space_slug,
				resource_id, base_hash, last_applied_version, metadata_json, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
			ON CONFLICT (org_id, fitout_slug, asset_kind, asset_slug)
			DO UPDATE SET
				space_id             = EXCLUDED.space_id,
				space_slug           = EXCLUDED.space_slug,
				resource_id          = EXCLUDED.resource_id,
				base_hash            = EXCLUDED.base_hash,
				last_applied_version = EXCLUDED.last_applied_version,
				metadata_json        = EXCLUDED.metadata_json,
				updated_at           = NOW()
		`, orgNorm, slug, kind, aSlug, strings.TrimSpace(entry.SpaceID), strings.TrimSpace(entry.SpaceSlug),
			strings.TrimSpace(entry.ResourceID), baseHash, appliedVer, metaRaw); err != nil {
			return fmt.Errorf("fitout: upsert asset ledger %s:%s: %w", kind, aSlug, err)
		}
	}
	return nil
}

// ApplySpaceGrant resolves declarative space grants (org, department, user) against shared Layer 1
// tables (`organizations`, `departments`, `users`, `space_grants`). Role-named grants that refer to
// declarative Fit-Out business roles are persisted in fitout_asset_ledger for policy inspection.
func (s *LifecycleStore) ApplySpaceGrant(ctx context.Context, orgID, spaceID string, grant SpaceGrantSpec) (bool, string, error) {
	if s == nil || s.pool == nil {
		return false, "", nil
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return false, "", nil
	}
	perm := strings.ToLower(strings.TrimSpace(grant.Permission))
	if perm == "" {
		perm = "read"
	}
	switch perm {
	case "read", "write", "admin":
	case "comment":
		perm = "read"
	default:
		return false, "", fmt.Errorf("%w: unsupported space grant permission %q", ErrInvalidSpec, grant.Permission)
	}

	subjType := strings.ToLower(strings.TrimSpace(grant.SubjectType))
	subjID := strings.TrimSpace(grant.SubjectID)
	roleName := strings.ToLower(strings.TrimSpace(grant.Role))
	deptName := strings.TrimSpace(grant.Department)

	if subjType == "" {
		switch {
		case deptName != "":
			subjType = "department"
		case roleName == "org" || roleName == "all" || roleName == "everyone" || roleName == "member":
			subjType = "org"
		case roleName != "":
			subjType = "role"
		default:
			subjType = "org"
		}
	}

	switch subjType {
	case "org":
		if subjID == "" {
			subjID = orgID
		}
		if _, err := uuid.Parse(subjID); err != nil {
			return false, "", nil
		}
	case "department":
		if subjID == "" || uuid.Validate(subjID) != nil {
			lookupName := deptName
			if lookupName == "" {
				lookupName = subjID
			}
			if lookupName == "" || uuid.Validate(orgID) != nil {
				return false, "", nil
			}
			var resolvedDeptID string
			err := s.pool.QueryRow(ctx, `
				SELECT id::text FROM departments
				WHERE org_id = $1::uuid AND lower(name) = lower($2)
				LIMIT 1
			`, orgID, lookupName).Scan(&resolvedDeptID)
			if errors.Is(err, pgx.ErrNoRows) {
				if cErr := s.pool.QueryRow(ctx, `
					INSERT INTO departments (org_id, name)
					VALUES ($1::uuid, $2)
					RETURNING id::text
				`, orgID, lookupName).Scan(&resolvedDeptID); cErr != nil {
					return false, "", nil
				}
			} else if err != nil {
				return false, "", err
			}
			subjID = resolvedDeptID
		}
	case "user":
		if uuid.Validate(subjID) != nil {
			if subjID == "" || uuid.Validate(orgID) != nil {
				return false, "", nil
			}
			var resolvedUserID string
			if err := s.pool.QueryRow(ctx, `
				SELECT id::text FROM users
				WHERE org_id = $1::uuid AND (lower(username) = lower($2) OR lower(email) = lower($2))
				LIMIT 1
			`, orgID, subjID).Scan(&resolvedUserID); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return false, "", nil
				}
				return false, "", err
			}
			subjID = resolvedUserID
		}
	default:
		// Declarative Fit-Out business role grant (recorded in fitout_asset_ledger; space_grants only accepts org|department|user).
		return false, "", nil
	}

	var grantID string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, $2, $3::uuid, $4)
		ON CONFLICT (space_id, subject_type, subject_id)
		DO UPDATE SET permission = EXCLUDED.permission, updated_at = NOW()
		RETURNING id::text
	`, spaceID, subjType, subjID, perm).Scan(&grantID)
	if err != nil {
		return false, "", fmt.Errorf("fitout: upsert space_grants: %w", err)
	}
	return true, grantID, nil
}

// RemoveSpaceGrantByID removes a space grant created during an aborted installation.
func (s *LifecycleStore) RemoveSpaceGrantByID(ctx context.Context, grantID string) error {
	if s == nil || s.pool == nil || uuid.Validate(strings.TrimSpace(grantID)) != nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM space_grants WHERE id = $1::uuid`, strings.TrimSpace(grantID))
	return err
}

// inMemoryCASBlobStore provides a zero-dependency in-memory CAS BlobStore fallback when an
// external L2 BlobStore has not been injected (e.g., standalone unit tests), ensuring
// historical .fdbpkg archives are always retained for 1-click real asset rollback.
type inMemoryCASBlobStore struct {
	mu    sync.RWMutex
	blobs map[string]memBlobObj
}

type memBlobObj struct {
	data        []byte
	contentType string
	modTime     time.Time
}

func newInMemoryCASBlobStore() *inMemoryCASBlobStore {
	return &inMemoryCASBlobStore{blobs: make(map[string]memBlobObj)}
}

func (m *inMemoryCASBlobStore) Name() string                       { return "fitout-memory-cas" }
func (m *inMemoryCASBlobStore) EnsureReady(context.Context) error  { return nil }
func (m *inMemoryCASBlobStore) Close() error                       { return nil }

func (m *inMemoryCASBlobStore) Put(_ context.Context, key string, r io.Reader, _ int64, contentType string) (drivers.BlobInfo, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return drivers.BlobInfo{}, err
	}
	now := time.Now().UTC()
	m.mu.Lock()
	m.blobs[key] = memBlobObj{data: data, contentType: contentType, modTime: now}
	m.mu.Unlock()
	return drivers.BlobInfo{
		Key:         key,
		SizeBytes:   int64(len(data)),
		ContentType: contentType,
		ModTime:     now,
	}, nil
}

func (m *inMemoryCASBlobStore) Get(_ context.Context, key string) (io.ReadCloser, drivers.BlobInfo, error) {
	m.mu.RLock()
	obj, ok := m.blobs[key]
	m.mu.RUnlock()
	if !ok {
		return nil, drivers.BlobInfo{}, drivers.ErrBlobNotFound
	}
	cp := append([]byte(nil), obj.data...)
	return io.NopCloser(bytes.NewReader(cp)), drivers.BlobInfo{
		Key:         key,
		SizeBytes:   int64(len(cp)),
		ContentType: obj.contentType,
		ModTime:     obj.modTime,
	}, nil
}

func (m *inMemoryCASBlobStore) GetRange(_ context.Context, key string, offset, length int64) (io.ReadCloser, drivers.BlobInfo, error) {
	m.mu.RLock()
	obj, ok := m.blobs[key]
	m.mu.RUnlock()
	if !ok {
		return nil, drivers.BlobInfo{}, drivers.ErrBlobNotFound
	}
	if offset < 0 || offset > int64(len(obj.data)) {
		return nil, drivers.BlobInfo{}, drivers.ErrRangeNotSatisfiable
	}
	end := int64(len(obj.data))
	if length >= 0 && offset+length < end {
		end = offset + length
	}
	cp := append([]byte(nil), obj.data[offset:end]...)
	return io.NopCloser(bytes.NewReader(cp)), drivers.BlobInfo{
		Key:         key,
		SizeBytes:   int64(len(cp)),
		ContentType: obj.contentType,
		ModTime:     obj.modTime,
	}, nil
}

func (m *inMemoryCASBlobStore) Stat(_ context.Context, key string) (drivers.BlobInfo, error) {
	m.mu.RLock()
	obj, ok := m.blobs[key]
	m.mu.RUnlock()
	if !ok {
		return drivers.BlobInfo{}, drivers.ErrBlobNotFound
	}
	return drivers.BlobInfo{
		Key:         key,
		SizeBytes:   int64(len(obj.data)),
		ContentType: obj.contentType,
		ModTime:     obj.modTime,
	}, nil
}

func (m *inMemoryCASBlobStore) Delete(_ context.Context, key string) error {
	m.mu.Lock()
	delete(m.blobs, key)
	m.mu.Unlock()
	return nil
}

func (m *inMemoryCASBlobStore) PresignGet(context.Context, string, time.Duration) (string, error) {
	return "", drivers.ErrPresignUnavailable
}

func (m *inMemoryCASBlobStore) PresignPut(context.Context, string, string, time.Duration) (string, error) {
	return "", drivers.ErrPresignUnavailable
}
