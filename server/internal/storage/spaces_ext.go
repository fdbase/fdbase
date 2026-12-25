package storage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// PlaceholderPersonalSpaceID is the fixed UUID of the seeded "personal" starter space
// reconciled once bootstrap creates the owner's personal-<username> space.
const PlaceholderPersonalSpaceID = "00000000-0000-0000-0000-000000000002"

// SpaceInUseGuard reports whether an optional Layer 3 brick still holds records referencing spaceID.
// Returning (true, nil) or a non-nil error prevents placeholder personal space reconciliation
// from deleting the space.
type SpaceInUseGuard func(ctx context.Context, spaceID string) (inUse bool, err error)

// SpaceDeleteValidator runs in the read-only pre-check phase of DeleteSpace BEFORE any
// destructive SpaceDeleteHook executes. Returning a non-nil error vetoes deletion with zero
// side effects so earlier cleanup hooks can never partially delete data before a later veto.
type SpaceDeleteValidator func(ctx context.Context, spaceID, orgID string) error

// SpaceDeleteHook runs inside DeleteSpace (after all SpaceDeleteValidators succeed) so optional
// Layer 3 bricks can clean up space-scoped state or veto deletion by returning an error.
// When backed by PostgreSQL, DeleteSpace attaches the active transaction to ctx (retrievable via
// SpaceDeleteTxFromContext) so SQL cleanup performed on that tx rolls back atomically if any
// subsequent hook fails or vetoes deletion.
type SpaceDeleteHook func(ctx context.Context, spaceID, orgID string) error

type spaceDeleteTxContextKey struct{}

func withSpaceDeleteTx(ctx context.Context, tx pgx.Tx) context.Context {
	if tx == nil {
		return ctx
	}
	return context.WithValue(ctx, spaceDeleteTxContextKey{}, tx)
}

// SpaceDeleteTxFromContext returns the active PostgreSQL transaction owned by DeleteSpace,
// or nil when DeleteSpace is running without a PG transaction (e.g., mock unit tests).
// SpaceDeleteHooks executing SQL cleanup should prefer this transaction so any downstream veto
// rolls back all prior SQL deletions atomically.
func SpaceDeleteTxFromContext(ctx context.Context) pgx.Tx {
	if ctx == nil {
		return nil
	}
	tx, _ := ctx.Value(spaceDeleteTxContextKey{}).(pgx.Tx)
	return tx
}

type spaceInUseGuardEntry struct {
	id   uint64
	name string
	fn   SpaceInUseGuard
}

type spaceDeleteHookEntry struct {
	id   uint64
	name string
	fn   SpaceDeleteHook
}

// RegisterSpaceInUseGuard attaches a SpaceInUseGuard callback to this PostgresStore instance
// and returns an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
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
	var cur []spaceInUseGuardEntry
	if p := s.spaceInUseGuards.Load(); p != nil {
		cur = *p
	}
	next := make([]spaceInUseGuardEntry, len(cur)+1)
	copy(next, cur)
	next[len(cur)] = spaceInUseGuardEntry{
		id:   id,
		name: trimmed,
		fn:   guard,
	}
	s.spaceInUseGuards.Store(&next)
	s.extMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.extMu.Lock()
			if p := s.spaceInUseGuards.Load(); p != nil {
				cur := *p
				for i, e := range cur {
					if e.id == id {
						next := make([]spaceInUseGuardEntry, 0, len(cur)-1)
						next = append(next, cur[:i]...)
						next = append(next, cur[i+1:]...)
						s.spaceInUseGuards.Store(&next)
						break
					}
				}
			}
			s.extMu.Unlock()
		})
	}
}

// RegisteredSpaceInUseGuards returns the names of currently registered SpaceInUseGuards
// in registration order.
func (s *PostgresStore) RegisteredSpaceInUseGuards() []string {
	if s == nil {
		return nil
	}
	guards := s.activeSpaceInUseGuards()
	out := make([]string, len(guards))
	for i, e := range guards {
		out[i] = e.name
	}
	return out
}

// RegisterSpaceDeleteValidator attaches a read-only pre-delete veto validator to this PostgresStore
// instance and returns an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
// All registered validators run in FIFO order BEFORE any destructive SpaceDeleteHook executes.
func (s *PostgresStore) RegisterSpaceDeleteValidator(name string, validator SpaceDeleteValidator) func() {
	if s == nil || validator == nil {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	s.extMu.Lock()
	s.nextHookID++
	id := s.nextHookID
	var cur []spaceDeleteHookEntry
	if p := s.spaceDeleteValidators.Load(); p != nil {
		cur = *p
	}
	next := make([]spaceDeleteHookEntry, len(cur)+1)
	copy(next, cur)
	next[len(cur)] = spaceDeleteHookEntry{
		id:   id,
		name: trimmed,
		fn:   SpaceDeleteHook(validator),
	}
	s.spaceDeleteValidators.Store(&next)
	s.extMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.extMu.Lock()
			if p := s.spaceDeleteValidators.Load(); p != nil {
				cur := *p
				for i, e := range cur {
					if e.id == id {
						next := make([]spaceDeleteHookEntry, 0, len(cur)-1)
						next = append(next, cur[:i]...)
						next = append(next, cur[i+1:]...)
						s.spaceDeleteValidators.Store(&next)
						break
					}
				}
			}
			s.extMu.Unlock()
		})
	}
}

// RegisteredSpaceDeleteValidators returns the names of currently registered SpaceDeleteValidators
// in registration order.
func (s *PostgresStore) RegisteredSpaceDeleteValidators() []string {
	if s == nil {
		return nil
	}
	validators := s.activeSpaceDeleteValidators()
	out := make([]string, len(validators))
	for i, e := range validators {
		out[i] = e.name
	}
	return out
}

func (s *PostgresStore) activeSpaceDeleteValidators() []spaceDeleteHookEntry {
	if s == nil {
		return nil
	}
	p := s.spaceDeleteValidators.Load()
	if p == nil {
		return nil
	}
	return *p
}

// RegisterSpaceDeleteHook attaches a SpaceDeleteHook callback to this PostgresStore instance
// and returns an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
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
	var cur []spaceDeleteHookEntry
	if p := s.spaceDeleteHooks.Load(); p != nil {
		cur = *p
	}
	next := make([]spaceDeleteHookEntry, len(cur)+1)
	copy(next, cur)
	next[len(cur)] = spaceDeleteHookEntry{
		id:   id,
		name: trimmed,
		fn:   hook,
	}
	s.spaceDeleteHooks.Store(&next)
	s.extMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.extMu.Lock()
			if p := s.spaceDeleteHooks.Load(); p != nil {
				cur := *p
				for i, e := range cur {
					if e.id == id {
						next := make([]spaceDeleteHookEntry, 0, len(cur)-1)
						next = append(next, cur[:i]...)
						next = append(next, cur[i+1:]...)
						s.spaceDeleteHooks.Store(&next)
						break
					}
				}
			}
			s.extMu.Unlock()
		})
	}
}

// RegisteredSpaceDeleteHooks returns the names of currently registered SpaceDeleteHooks
// in registration order.
func (s *PostgresStore) RegisteredSpaceDeleteHooks() []string {
	if s == nil {
		return nil
	}
	hooks := s.activeSpaceDeleteHooks()
	out := make([]string, len(hooks))
	for i, e := range hooks {
		out[i] = e.name
	}
	return out
}

func (s *PostgresStore) activeSpaceInUseGuards() []spaceInUseGuardEntry {
	if s == nil {
		return nil
	}
	p := s.spaceInUseGuards.Load()
	if p == nil {
		return nil
	}
	return *p
}

func (s *PostgresStore) activeSpaceDeleteHooks() []spaceDeleteHookEntry {
	if s == nil {
		return nil
	}
	p := s.spaceDeleteHooks.Load()
	if p == nil {
		return nil
	}
	return *p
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

// ExtendedStore exposes pure Layer 1 space governance CRUD without leaking any Layer 3
// business concepts (files, table records, document chunks) into core storage.
type ExtendedStore interface {
	Store
	GetSpaceDetail(ctx context.Context, spaceID string) (SpaceDetail, error)
	UpdateSpace(ctx context.Context, spaceID string, in UpdateSpaceInput) (SpaceDetail, error)
	DeleteSpace(ctx context.Context, spaceID, orgID string) error
	GetSpaceModelPolicy(ctx context.Context, spaceID string) (string, error)
	ListAccessibleSpaces(ctx context.Context, orgID, userID string, deptID *string, isAdminOrOwner bool, minPermRank int) ([]Space, error)
	ReconcilePlaceholderPersonalSpace(ctx context.Context, orgID string)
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

	// Production PG path: run existence check + FOR UPDATE row lock + pre-delete validators +
	// cleanup hooks + core row deletion inside a single PostgreSQL transaction so concurrent
	// deletions serialize cleanly and a late hook veto rolls back any SQL cleanup performed on tx.
	if s.pool != nil && s.spaceExistsFn == nil && s.deleteSpaceRowFn == nil {
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("begin delete space tx: %w", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		var one int
		if err := tx.QueryRow(ctx, `
			SELECT 1 FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid FOR UPDATE
		`, spaceID, orgID).Scan(&one); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}

		hookCtx := withSpaceDeleteTx(ctx, tx)
		// Phase 1: Read-only pre-delete veto checks run before any destructive cleanup hook.
		for _, v := range s.activeSpaceDeleteValidators() {
			if v.fn == nil {
				continue
			}
			if err := v.fn(hookCtx, spaceID, orgID); err != nil {
				if v.name != "" {
					return fmt.Errorf("space delete validator %q: %w", v.name, err)
				}
				return err
			}
		}
		// Phase 2: Cleanup hooks execute with tx attached to ctx; any error rolls back tx atomically.
		for _, h := range s.activeSpaceDeleteHooks() {
			if h.fn == nil {
				continue
			}
			if err := h.fn(hookCtx, spaceID, orgID); err != nil {
				if h.name != "" {
					return fmt.Errorf("space delete hook %q: %w", h.name, err)
				}
				return err
			}
		}
		// Phase 3: Delete core spaces row inside the same transaction and commit.
		tag, err := tx.Exec(ctx, `DELETE FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid`, spaceID, orgID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return tx.Commit(ctx)
	}

	// Mock / test-seam path.
	exists, err := s.spaceExists(ctx, spaceID, orgID)
	if err != nil {
		return err
	}
	if !exists {
		return ErrNotFound
	}
	for _, v := range s.activeSpaceDeleteValidators() {
		if v.fn == nil {
			continue
		}
		if err := v.fn(ctx, spaceID, orgID); err != nil {
			if v.name != "" {
				return fmt.Errorf("space delete validator %q: %w", v.name, err)
			}
			return err
		}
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
