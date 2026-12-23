package storage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

// PlaceholderPersonalSpaceID is the fixed UUID of the seeded "personal" starter space
// reconciled once bootstrap creates the owner's personal-<username> space.
const PlaceholderPersonalSpaceID = "00000000-0000-0000-0000-000000000002"

// TableRecordSearcher executes federated search over table records owned by core/tables.
type TableRecordSearcher func(ctx context.Context, allowedSpaceIDs []string, query string, limit int, canSensitive bool) ([]TableRecordHit, error)

// TableRecordSearcherFactory builds a TableRecordSearcher for a pgxpool.Pool.
type TableRecordSearcherFactory func(pool *pgxpool.Pool) TableRecordSearcher

// SpaceFileLookup lets the KB/VFS brick resolve space files without internal/storage
// executing direct SQL against space_files.
type SpaceFileLookup interface {
	ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool)
	LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool)
}

// SpaceFileLookupFuncs adapts function callbacks into a SpaceFileLookup implementation.
type SpaceFileLookupFuncs struct {
	ResolvePathByID func(ctx context.Context, spaceID, candidate string) (string, bool)
	LookupFile      func(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool)
}

func (f SpaceFileLookupFuncs) ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool) {
	if f.ResolvePathByID == nil {
		return "", false
	}
	return f.ResolvePathByID(ctx, spaceID, candidate)
}

func (f SpaceFileLookupFuncs) LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool) {
	if f.LookupFile == nil {
		return nil, false
	}
	return f.LookupFile(ctx, spaceID, resourceID)
}

// SpaceFileLookupFactory builds a SpaceFileLookup for a pgxpool.Pool.
type SpaceFileLookupFactory func(pool *pgxpool.Pool) SpaceFileLookup

// SpaceInUseGuard reports whether a Layer 3 brick still holds records referencing spaceID.
// Returning (true, nil) or a non-nil error prevents placeholder personal space reconciliation
// from deleting the space.
type SpaceInUseGuard func(ctx context.Context, spaceID string) (inUse bool, err error)

// SpaceInUseGuardFactory builds a SpaceInUseGuard for a pgxpool.Pool.
type SpaceInUseGuardFactory func(pool *pgxpool.Pool) SpaceInUseGuard

// SpaceDeleteHook runs before DeleteSpace removes the core spaces row so Layer 3 bricks
// can clean up space-scoped state or veto deletion by returning an error.
type SpaceDeleteHook func(ctx context.Context, spaceID, orgID string) error

// SpaceDeleteHookFactory builds a SpaceDeleteHook for a pgxpool.Pool.
type SpaceDeleteHookFactory func(pool *pgxpool.Pool) SpaceDeleteHook

type spaceFileLookupEntry struct {
	id     uint64
	lookup SpaceFileLookup
}

type spaceFileLookupFactoryEntry struct {
	id      uint64
	factory SpaceFileLookupFactory
}

type spaceInUseGuardEntry struct {
	id   uint64
	name string
	fn   SpaceInUseGuard
}

type spaceInUseGuardFactoryEntry struct {
	id      uint64
	name    string
	factory SpaceInUseGuardFactory
}

type spaceDeleteHookEntry struct {
	id   uint64
	name string
	fn   SpaceDeleteHook
}

type spaceDeleteHookFactoryEntry struct {
	id      uint64
	name    string
	factory SpaceDeleteHookFactory
}

var (
	tableSearcherFactoryMu sync.RWMutex
	tableSearcherFactory   TableRecordSearcherFactory

	spaceHooksMu             sync.RWMutex
	nextGlobalHookID         uint64
	spaceFileLookupFactories []spaceFileLookupFactoryEntry
	spaceInUseGuardFactories []spaceInUseGuardFactoryEntry
	spaceDeleteHookFactories []spaceDeleteHookFactoryEntry
)

// RegisterTableRecordSearcherFactory allows core/tables to provide federated record search
// without storage executing direct SQL against table_records / table_fields / tables.
func RegisterTableRecordSearcherFactory(factory TableRecordSearcherFactory) {
	tableSearcherFactoryMu.Lock()
	tableSearcherFactory = factory
	tableSearcherFactoryMu.Unlock()
}

// RegisterSpaceFileLookupFactory registers a package-level SpaceFileLookupFactory and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
// Most recently registered active factory takes precedence; unregistering restores prior entries.
func RegisterSpaceFileLookupFactory(factory SpaceFileLookupFactory) func() {
	if factory == nil {
		return func() {}
	}
	spaceHooksMu.Lock()
	nextGlobalHookID++
	id := nextGlobalHookID
	spaceFileLookupFactories = append(spaceFileLookupFactories, spaceFileLookupFactoryEntry{
		id:      id,
		factory: factory,
	})
	spaceHooksMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			spaceHooksMu.Lock()
			for i, e := range spaceFileLookupFactories {
				if e.id == id {
					spaceFileLookupFactories = append(spaceFileLookupFactories[:i], spaceFileLookupFactories[i+1:]...)
					break
				}
			}
			spaceHooksMu.Unlock()
		})
	}
}

// RegisterSpaceInUseGuardFactory registers a package-level SpaceInUseGuardFactory and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
func RegisterSpaceInUseGuardFactory(name string, factory SpaceInUseGuardFactory) func() {
	if factory == nil {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	spaceHooksMu.Lock()
	nextGlobalHookID++
	id := nextGlobalHookID
	spaceInUseGuardFactories = append(spaceInUseGuardFactories, spaceInUseGuardFactoryEntry{
		id:      id,
		name:    trimmed,
		factory: factory,
	})
	spaceHooksMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			spaceHooksMu.Lock()
			for i, e := range spaceInUseGuardFactories {
				if e.id == id {
					spaceInUseGuardFactories = append(spaceInUseGuardFactories[:i], spaceInUseGuardFactories[i+1:]...)
					break
				}
			}
			spaceHooksMu.Unlock()
		})
	}
}

// RegisterSpaceDeleteHookFactory registers a package-level SpaceDeleteHookFactory and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
func RegisterSpaceDeleteHookFactory(name string, factory SpaceDeleteHookFactory) func() {
	if factory == nil {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	spaceHooksMu.Lock()
	nextGlobalHookID++
	id := nextGlobalHookID
	spaceDeleteHookFactories = append(spaceDeleteHookFactories, spaceDeleteHookFactoryEntry{
		id:      id,
		name:    trimmed,
		factory: factory,
	})
	spaceHooksMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			spaceHooksMu.Lock()
			for i, e := range spaceDeleteHookFactories {
				if e.id == id {
					spaceDeleteHookFactories = append(spaceDeleteHookFactories[:i], spaceDeleteHookFactories[i+1:]...)
					break
				}
			}
			spaceHooksMu.Unlock()
		})
	}
}

// SetExplicitHooksOnly controls whether PostgresStore ignores package-level hook factories
// and consults ONLY hooks explicitly registered on this store instance (recommended for Cordis DI hosts).
func (s *PostgresStore) SetExplicitHooksOnly(only bool) {
	if s == nil {
		return
	}
	s.extMu.Lock()
	s.explicitHooksOnly = only
	s.extMu.Unlock()
}

// RegisterSpaceFileLookup attaches a SpaceFileLookup hook to this PostgresStore and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
// Active registrations stack with LIFO precedence so unregistering restores any prior lookup cleanly.
func (s *PostgresStore) RegisterSpaceFileLookup(lookup SpaceFileLookup) func() {
	if s == nil || lookup == nil {
		return func() {}
	}
	s.extMu.Lock()
	s.nextHookID++
	id := s.nextHookID
	s.spaceFileLookups = append(s.spaceFileLookups, spaceFileLookupEntry{
		id:     id,
		lookup: lookup,
	})
	s.extMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.extMu.Lock()
			for i, e := range s.spaceFileLookups {
				if e.id == id {
					s.spaceFileLookups = append(s.spaceFileLookups[:i], s.spaceFileLookups[i+1:]...)
					break
				}
			}
			s.extMu.Unlock()
		})
	}
}

// HasSpaceFileLookup reports whether a SpaceFileLookup hook is currently active on this store.
func (s *PostgresStore) HasSpaceFileLookup() bool {
	return s != nil && s.activeSpaceFileLookup() != nil
}

// RegisterSpaceInUseGuard attaches a SpaceInUseGuard callback to this PostgresStore and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
// Guards are evaluated in registration order (FIFO); the first guard returning inUse=true or an error
// prevents placeholder personal space reconciliation.
func (s *PostgresStore) RegisterSpaceInUseGuard(name string, guard SpaceInUseGuard) func() {
	if s == nil || guard == nil {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	s.extMu.Lock()
	s.nextHookID++
	id := s.nextHookID
	s.spaceInUseGuards = append(s.spaceInUseGuards, spaceInUseGuardEntry{
		id:   id,
		name: trimmed,
		fn:   guard,
	})
	s.extMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.extMu.Lock()
			for i, e := range s.spaceInUseGuards {
				if e.id == id {
					s.spaceInUseGuards = append(s.spaceInUseGuards[:i], s.spaceInUseGuards[i+1:]...)
					break
				}
			}
			s.extMu.Unlock()
		})
	}
}

// RegisteredSpaceInUseGuards returns the names of currently registered instance-level SpaceInUseGuards
// in registration order.
func (s *PostgresStore) RegisteredSpaceInUseGuards() []string {
	if s == nil {
		return nil
	}
	s.extMu.RLock()
	out := make([]string, len(s.spaceInUseGuards))
	for i, e := range s.spaceInUseGuards {
		out[i] = e.name
	}
	s.extMu.RUnlock()
	return out
}

// RegisterSpaceDeleteHook attaches a SpaceDeleteHook callback to this PostgresStore and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
// Hooks are invoked in registration order (FIFO) before DeleteSpace deletes the core spaces row;
// the first non-nil error aborts deletion.
func (s *PostgresStore) RegisterSpaceDeleteHook(name string, hook SpaceDeleteHook) func() {
	if s == nil || hook == nil {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	s.extMu.Lock()
	s.nextHookID++
	id := s.nextHookID
	s.spaceDeleteHooks = append(s.spaceDeleteHooks, spaceDeleteHookEntry{
		id:   id,
		name: trimmed,
		fn:   hook,
	})
	s.extMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.extMu.Lock()
			for i, e := range s.spaceDeleteHooks {
				if e.id == id {
					s.spaceDeleteHooks = append(s.spaceDeleteHooks[:i], s.spaceDeleteHooks[i+1:]...)
					break
				}
			}
			s.extMu.Unlock()
		})
	}
}

// RegisteredSpaceDeleteHooks returns the names of currently registered instance-level SpaceDeleteHooks
// in registration order.
func (s *PostgresStore) RegisteredSpaceDeleteHooks() []string {
	if s == nil {
		return nil
	}
	s.extMu.RLock()
	out := make([]string, len(s.spaceDeleteHooks))
	for i, e := range s.spaceDeleteHooks {
		out[i] = e.name
	}
	s.extMu.RUnlock()
	return out
}

func (s *PostgresStore) activeSpaceFileLookup() SpaceFileLookup {
	if s == nil {
		return nil
	}
	s.extMu.RLock()
	explicitOnly := s.explicitHooksOnly
	var lookup SpaceFileLookup
	if n := len(s.spaceFileLookups); n > 0 {
		lookup = s.spaceFileLookups[n-1].lookup
	}
	s.extMu.RUnlock()
	if lookup != nil || explicitOnly || s.pool == nil {
		return lookup
	}

	spaceHooksMu.RLock()
	var factory SpaceFileLookupFactory
	if n := len(spaceFileLookupFactories); n > 0 {
		factory = spaceFileLookupFactories[n-1].factory
	}
	spaceHooksMu.RUnlock()
	if factory == nil {
		return nil
	}
	return factory(s.pool)
}

func (s *PostgresStore) activeSpaceInUseGuards() []spaceInUseGuardEntry {
	if s == nil {
		return nil
	}
	s.extMu.RLock()
	explicitOnly := s.explicitHooksOnly
	out := make([]spaceInUseGuardEntry, len(s.spaceInUseGuards))
	copy(out, s.spaceInUseGuards)
	s.extMu.RUnlock()

	if explicitOnly || s.pool == nil {
		return out
	}

	seen := make(map[string]struct{}, len(out))
	for _, e := range out {
		if e.name != "" {
			seen[e.name] = struct{}{}
		}
	}

	spaceHooksMu.RLock()
	factories := make([]spaceInUseGuardFactoryEntry, len(spaceInUseGuardFactories))
	copy(factories, spaceInUseGuardFactories)
	spaceHooksMu.RUnlock()

	for _, f := range factories {
		if f.factory == nil {
			continue
		}
		if f.name != "" {
			if _, exists := seen[f.name]; exists {
				continue
			}
			seen[f.name] = struct{}{}
		}
		if guard := f.factory(s.pool); guard != nil {
			out = append(out, spaceInUseGuardEntry{id: f.id, name: f.name, fn: guard})
		}
	}
	return out
}

func (s *PostgresStore) activeSpaceDeleteHooks() []spaceDeleteHookEntry {
	if s == nil {
		return nil
	}
	s.extMu.RLock()
	explicitOnly := s.explicitHooksOnly
	out := make([]spaceDeleteHookEntry, len(s.spaceDeleteHooks))
	copy(out, s.spaceDeleteHooks)
	s.extMu.RUnlock()

	if explicitOnly || s.pool == nil {
		return out
	}

	seen := make(map[string]struct{}, len(out))
	for _, e := range out {
		if e.name != "" {
			seen[e.name] = struct{}{}
		}
	}

	spaceHooksMu.RLock()
	factories := make([]spaceDeleteHookFactoryEntry, len(spaceDeleteHookFactories))
	copy(factories, spaceDeleteHookFactories)
	spaceHooksMu.RUnlock()

	for _, f := range factories {
		if f.factory == nil {
			continue
		}
		if f.name != "" {
			if _, exists := seen[f.name]; exists {
				continue
			}
			seen[f.name] = struct{}{}
		}
		if hook := f.factory(s.pool); hook != nil {
			out = append(out, spaceDeleteHookEntry{id: f.id, name: f.name, fn: hook})
		}
	}
	return out
}

// SpaceDetail extends Space with space-level governance policy fields.
type SpaceDetail struct {
	ID            string    `json:"id"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Kind          string    `json:"kind"`
	Description   string    `json:"description"`
	MountPath     string    `json:"mount_path"`
	ModelPolicy   string    `json:"model_policy"`
	AllowCrossRef bool      `json:"allow_cross_ref"`
	CreatedAt     time.Time `json:"created_at"`
}

// UpdateSpaceInput describes mutable space attributes.
type UpdateSpaceInput struct {
	Name          *string
	Description   *string
	ModelPolicy   *string
	AllowCrossRef *bool
}

// SpaceFileMeta describes basic indexed metadata for a space_files row.
type SpaceFileMeta struct {
	ID             string
	RelPath        string
	MimeType       string
	SizeBytes      int64
	SHA256         string
	RefineryStatus string
}

// TableRecordHit represents a federated search match against table_records.
type TableRecordHit struct {
	RecordID   string
	TableID    string
	SpaceID    string
	TableName  string
	TableSlug  string
	AutoNumber int64
	Data       map[string]any
	UpdatedAt  time.Time
}

// ExtendedStore exposes space governance, file lookup, and cross-table search queries
// without requiring higher layers (`internal/server`, `internal/compose`, `internal/api`)
// to hold or query `*pgxpool.Pool` directly.
type ExtendedStore interface {
	Store
	GetSpaceDetail(ctx context.Context, spaceID string) (SpaceDetail, error)
	UpdateSpace(ctx context.Context, spaceID string, in UpdateSpaceInput) (SpaceDetail, error)
	DeleteSpace(ctx context.Context, spaceID, orgID string) error
	GetSpaceModelPolicy(ctx context.Context, spaceID string) (string, error)
	ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool)
	LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool)
	ListAccessibleSpaces(ctx context.Context, orgID, userID string, deptID *string, isAdminOrOwner bool, minPermRank int) ([]Space, error)
	ReconcilePlaceholderPersonalSpace(ctx context.Context, orgID string)
	SearchTableRecords(ctx context.Context, allowedSpaceIDs []string, query string, limit int, canSensitive bool) ([]TableRecordHit, error)
	LookupDocumentChunkByURI(ctx context.Context, spaceID, canonicalURI, baseURI string) (content string, anchorMeta map[string]any, ok bool)
}

var _ ExtendedStore = (*PostgresStore)(nil)

func (s *PostgresStore) GetSpaceDetail(ctx context.Context, spaceID string) (SpaceDetail, error) {
	if s == nil || s.pool == nil {
		return SpaceDetail{}, ErrNotFound
	}
	var view SpaceDetail
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''),
		       COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false), created_at
		FROM spaces
		WHERE id = $1::uuid
	`, spaceID).Scan(
		&view.ID, &view.Slug, &view.Name, &view.Kind, &view.Description, &view.MountPath,
		&view.ModelPolicy, &view.AllowCrossRef, &view.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return SpaceDetail{}, ErrNotFound
	}
	return view, err
}

func (s *PostgresStore) UpdateSpace(ctx context.Context, spaceID string, in UpdateSpaceInput) (SpaceDetail, error) {
	if s == nil || s.pool == nil {
		return SpaceDetail{}, ErrNotFound
	}
	var curName, curDesc, curModelPolicy string
	var curAllowCrossRef bool
	if err := s.pool.QueryRow(ctx, `
		SELECT name, COALESCE(description, ''), COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false)
		FROM spaces WHERE id = $1::uuid
	`, spaceID).Scan(&curName, &curDesc, &curModelPolicy, &curAllowCrossRef); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return SpaceDetail{}, ErrNotFound
		}
		return SpaceDetail{}, err
	}

	newName := curName
	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" || len(trimmed) > 100 {
			return SpaceDetail{}, fmt.Errorf("%w: space name must be 1-100 characters", ErrInvalid)
		}
		newName = trimmed
	}
	newDesc := curDesc
	if in.Description != nil {
		newDesc = strings.TrimSpace(*in.Description)
	}
	newModelPolicy := curModelPolicy
	if in.ModelPolicy != nil && strings.TrimSpace(*in.ModelPolicy) != "" {
		mp := strings.ToLower(strings.TrimSpace(*in.ModelPolicy))
		if mp != "any" && mp != "local_only" {
			return SpaceDetail{}, fmt.Errorf("%w: model_policy must be 'any' or 'local_only'", ErrInvalid)
		}
		newModelPolicy = mp
	}
	newAllowCrossRef := curAllowCrossRef
	if in.AllowCrossRef != nil {
		newAllowCrossRef = *in.AllowCrossRef
	}

	var view SpaceDetail
	err := s.pool.QueryRow(ctx, `
		UPDATE spaces
		SET name = $2,
		    description = $3,
		    model_policy = $4,
		    allow_cross_ref = $5,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''),
		          COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false), created_at
	`, spaceID, newName, newDesc, newModelPolicy, newAllowCrossRef).Scan(
		&view.ID, &view.Slug, &view.Name, &view.Kind, &view.Description, &view.MountPath,
		&view.ModelPolicy, &view.AllowCrossRef, &view.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return SpaceDetail{}, ErrNotFound
	}
	return view, err
}

func (s *PostgresStore) spaceExists(ctx context.Context, spaceID, orgID string) (bool, error) {
	if s.spaceExistsFn != nil {
		return s.spaceExistsFn(ctx, spaceID, orgID)
	}
	if s.pool == nil {
		return false, nil
	}
	var one int
	err := s.pool.QueryRow(ctx, `SELECT 1 FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid`, spaceID, orgID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func (s *PostgresStore) deleteSpaceRow(ctx context.Context, spaceID, orgID string) error {
	if s.deleteSpaceRowFn != nil {
		return s.deleteSpaceRowFn(ctx, spaceID, orgID)
	}
	if s.pool == nil {
		return ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid`, spaceID, orgID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *PostgresStore) DeleteSpace(ctx context.Context, spaceID, orgID string) error {
	if s == nil {
		return ErrNotFound
	}
	if s.pool == nil && s.deleteSpaceRowFn == nil {
		return ErrNotFound
	}
	exists, err := s.spaceExists(ctx, spaceID, orgID)
	if err != nil {
		return err
	}
	if !exists {
		return ErrNotFound
	}
	for _, h := range s.activeSpaceDeleteHooks() {
		if h.fn == nil {
			continue
		}
		if err := h.fn(ctx, spaceID, orgID); err != nil {
			if h.name != "" {
				return fmt.Errorf("space delete hook %q: %w", h.name, err)
			}
			return err
		}
	}
	return s.deleteSpaceRow(ctx, spaceID, orgID)
}

func (s *PostgresStore) GetSpaceModelPolicy(ctx context.Context, spaceID string) (string, error) {
	if s == nil || s.pool == nil {
		return "any", nil
	}
	var policy string
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(model_policy, 'any') FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&policy)
	if errors.Is(err, pgx.ErrNoRows) {
		return "any", ErrNotFound
	}
	if err != nil {
		return "any", err
	}
	if strings.TrimSpace(policy) == "" {
		return "any", nil
	}
	return strings.TrimSpace(policy), nil
}

func (s *PostgresStore) ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool) {
	if s == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(candidate)
	if _, err := uuid.Parse(trimmed); err != nil {
		return "", false
	}
	lookup := s.activeSpaceFileLookup()
	if lookup == nil {
		return "", false
	}
	return lookup.ResolveSpaceFilePathByID(ctx, spaceID, trimmed)
}

func (s *PostgresStore) LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool) {
	if s == nil {
		return nil, false
	}
	lookup := s.activeSpaceFileLookup()
	if lookup == nil {
		return nil, false
	}
	return lookup.LookupSpaceFile(ctx, spaceID, resourceID)
}

func (s *PostgresStore) ListAccessibleSpaces(
	ctx context.Context,
	orgID, userID string,
	deptID *string,
	isAdminOrOwner bool,
	minPermRank int,
) ([]Space, error) {
	if s == nil || s.pool == nil {
		return []Space{}, nil
	}
	if isAdminOrOwner {
		rows, err := s.pool.Query(ctx, `
			SELECT id::text, org_id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''), created_at
			FROM spaces
			WHERE org_id = $1::uuid
			ORDER BY created_at ASC
		`, orgID)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var out []Space
		for rows.Next() {
			var sp Space
			if err := rows.Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
				return nil, err
			}
			out = append(out, sp)
		}
		return out, rows.Err()
	}

	var deptArg any
	if deptID != nil && strings.TrimSpace(*deptID) != "" {
		deptArg = *deptID
	}
	rows, err := s.pool.Query(ctx, `
		SELECT s.id::text, s.org_id::text, s.slug, s.name, s.kind, COALESCE(s.description, ''), COALESCE(s.mount_path, ''), s.created_at
		FROM spaces s
		WHERE s.org_id = $1::uuid
		  AND EXISTS (
		      SELECT 1
		      FROM space_grants g
		      WHERE g.space_id = s.id
		        AND (
		            (g.subject_type = 'user' AND g.subject_id = $2::uuid)
		            OR (g.subject_type = 'org' AND g.subject_id = $1::uuid)
		            OR ($3::uuid IS NOT NULL AND g.subject_type = 'department' AND g.subject_id = $3::uuid)
		        )
		        AND (
		            CASE g.permission
		                WHEN 'admin' THEN 3
		                WHEN 'write' THEN 2
		                WHEN 'read' THEN 1
		                ELSE 0
		            END
		        ) >= $4
		  )
		ORDER BY s.created_at ASC
	`, orgID, userID, deptArg, minPermRank)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Space
	for rows.Next() {
		var sp Space
		if err := rows.Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, sp)
	}
	return out, rows.Err()
}

func (s *PostgresStore) placeholderPersonalSpaceExists(ctx context.Context, orgID string) (bool, error) {
	if s.reconcileRowFn != nil {
		return s.reconcileRowFn(ctx, orgID, PlaceholderPersonalSpaceID)
	}
	if s.pool == nil {
		return false, nil
	}
	var one int
	err := s.pool.QueryRow(ctx, `
		SELECT 1
		FROM spaces
		WHERE org_id = $1::uuid
		  AND id = $2::uuid
		  AND slug = 'personal'
	`, orgID, PlaceholderPersonalSpaceID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func (s *PostgresStore) deletePlaceholderPersonalSpaceRow(ctx context.Context, orgID string) error {
	if s.reconcileDelFn != nil {
		return s.reconcileDelFn(ctx, orgID, PlaceholderPersonalSpaceID)
	}
	if s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		DELETE FROM spaces
		WHERE org_id = $1::uuid
		  AND id = $2::uuid
		  AND slug = 'personal'
	`, orgID, PlaceholderPersonalSpaceID)
	return err
}

// ReconcilePlaceholderPersonalSpace deletes the empty seeded "personal" placeholder space
// once bootstrap creates the owner's personal-<username> space, consulting registered
// SpaceInUseGuard hooks from mounted Layer 3 bricks without executing any Layer 3 SQL directly.
func (s *PostgresStore) ReconcilePlaceholderPersonalSpace(ctx context.Context, orgID string) {
	if s == nil || strings.TrimSpace(orgID) == "" {
		return
	}
	if s.pool == nil && s.reconcileDelFn == nil {
		return
	}

	exists, err := s.placeholderPersonalSpaceExists(ctx, orgID)
	if err != nil {
		slog.Warn("failed to check placeholder personal space before reconciling",
			"org_id", orgID, "error", err)
		return
	}
	if !exists {
		return
	}

	for _, g := range s.activeSpaceInUseGuards() {
		if g.fn == nil {
			continue
		}
		inUse, gErr := g.fn(ctx, PlaceholderPersonalSpaceID)
		if gErr != nil {
			slog.Warn("space-in-use guard failed during placeholder personal space reconciliation",
				"guard", g.name, "org_id", orgID, "space_id", PlaceholderPersonalSpaceID, "error", gErr)
			return
		}
		if inUse {
			return
		}
	}

	if err := s.deletePlaceholderPersonalSpaceRow(ctx, orgID); err != nil {
		slog.Warn("failed to reconcile empty placeholder personal space after bootstrap",
			"org_id", orgID, "error", err)
	}
}

// BuildTableRecordFTSPrefixQuery builds a safe PostgreSQL 'simple' prefix tsquery
// (e.g., "sku:* & 001:*") for GIN-indexed table_records JSONB value search.
// Returns "" when the query has no indexable tokens.
func BuildTableRecordFTSPrefixQuery(raw string) string {
	var tokens []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if len(tok) > 64 {
			tok = tok[:64]
		}
		tokens = append(tokens, tok+":*")
	}
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
		if len(tokens) >= 8 {
			break
		}
	}
	flush()
	return strings.Join(tokens, " & ")
}

func (s *PostgresStore) SearchTableRecords(
	ctx context.Context,
	allowedSpaceIDs []string,
	query string,
	limit int,
	canSensitive bool,
) ([]TableRecordHit, error) {
	if s == nil {
		return nil, nil
	}
	s.extMu.RLock()
	searcher := s.tableRecordSearcher
	s.extMu.RUnlock()
	if searcher == nil && s.pool != nil {
		tableSearcherFactoryMu.RLock()
		factory := tableSearcherFactory
		tableSearcherFactoryMu.RUnlock()
		if factory != nil {
			searcher = factory(s.pool)
		}
	}
	if searcher == nil {
		return nil, nil
	}
	return searcher(ctx, allowedSpaceIDs, query, limit, canSensitive)
}

// LookupDocumentChunkByURI delegates chunk URI lookup to the active ChunkIndexStore (when enabled),
// returning false cleanly when the RAG plugin is absent or disabled.
func (s *PostgresStore) LookupDocumentChunkByURI(ctx context.Context, spaceID, canonicalURI, baseURI string) (string, map[string]any, bool) {
	if s == nil {
		return "", nil, false
	}
	s.extMu.RLock()
	ci := s.chunkIndex
	set := s.chunkIndexSet
	s.extMu.RUnlock()
	if !set {
		ci = db.OpenChunkIndex(s.pool)
	}
	if ci == nil {
		return "", nil, false
	}
	rec, ok := ci.LookupFirstByURIs(ctx, spaceID, []string{canonicalURI, baseURI})
	if !ok {
		return "", nil, false
	}
	return rec.Content, rec.AnchorMeta, true
}
