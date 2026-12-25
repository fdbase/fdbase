package storage

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("already exists")
	ErrInvalid  = errors.New("invalid input")
)

// Space represents a workspace partition inside FDBase.
type Space struct {
	ID          string    `json:"id"`
	OrgID       string    `json:"org_id,omitempty"`
	Slug        string    `json:"slug"`
	Name        string    `json:"name"`
	Kind        string    `json:"kind"`
	Description string    `json:"description"`
	MountPath   string    `json:"mount_path"`
	CreatedAt   time.Time `json:"created_at"`
}

// CreateSpaceInput describes parameters for creating a new workspace space.
type CreateSpaceInput struct {
	OrgID       string
	OwnerID     string
	Slug        string
	Name        string
	Kind        string
	Description string
}

// Store abstracts PostgreSQL persistence for Spaces.
type Store interface {
	ListSpaces(ctx context.Context) ([]Space, error)
	GetSpaceBySlug(ctx context.Context, orgID, slug string) (Space, error)
	CreateSpace(ctx context.Context, in CreateSpaceInput) (Space, error)
	BackendName() string
}

// DefaultSpaces returns the built-in organization and personal starter spaces.
func DefaultSpaces() []Space {
	now := time.Now().UTC()
	return []Space{
		{
			ID:          "00000000-0000-0000-0000-000000000001",
			Slug:        "org-all",
			Name:        "全员空间",
			Kind:        "enterprise",
			Description: "企业共享知识库、制度文档与通用技能沉淀空间",
			MountPath:   "spaces/org-all",
			CreatedAt:   now,
		},
		{
			ID:          "00000000-0000-0000-0000-000000000002",
			Slug:        "personal",
			Name:        "个人空间",
			Kind:        "personal",
			Description: "私有文件、草稿、个人记忆与快捷工作区",
			MountPath:   "spaces/personal",
			CreatedAt:   now,
		},
	}
}

// ValidateSlug checks whether a space slug is safe for URLs and filesystem mount paths.
func ValidateSlug(slug string) error {
	if len(slug) < 2 || len(slug) > 49 {
		return fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9-]{1,48}$", ErrInvalid)
	}
	c0 := slug[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= '0' && c0 <= '9')) {
		return fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9-]{1,48}$", ErrInvalid)
	}
	for i := 1; i < len(slug); i++ {
		c := slug[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9-]{1,48}$", ErrInvalid)
		}
	}
	return nil
}

// PostgresStore persists Spaces in PostgreSQL 17.
type PostgresStore struct {
	pool *pgxpool.Pool

	extMu                 sync.Mutex
	nextHookID            uint64
	spaceInUseGuards      atomic.Pointer[[]spaceInUseGuardEntry]
	spaceDeleteValidators atomic.Pointer[[]spaceDeleteHookEntry]
	spaceDeleteHooks      atomic.Pointer[[]spaceDeleteHookEntry]

	// Unexported test seams (nil in production -> executes against pool).
	spaceExistsFn    func(ctx context.Context, spaceID, orgID string) (bool, error)
	deleteSpaceRowFn func(ctx context.Context, spaceID, orgID string) error
	reconcileRowFn   func(ctx context.Context, orgID, spaceID string) (bool, error)
	reconcileDelFn   func(ctx context.Context, orgID, spaceID string) error
}

// NewPostgresStore wraps an initialized pgxpool.Pool.
func NewPostgresStore(pool *pgxpool.Pool) *PostgresStore {
	return &PostgresStore{pool: pool}
}

func (s *PostgresStore) BackendName() string { return "postgres" }

func (s *PostgresStore) ListSpaces(ctx context.Context) ([]Space, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, slug, name, kind, description, mount_path, created_at
		FROM spaces
		ORDER BY created_at ASC, slug ASC
	`)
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

func (s *PostgresStore) GetSpaceBySlug(ctx context.Context, orgID, slug string) (Space, error) {
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return Space{}, fmt.Errorf("%w: org_id is required", ErrInvalid)
	}
	var sp Space
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, name, kind, description, mount_path, created_at
		FROM spaces
		WHERE org_id = $1::uuid AND slug = $2
		LIMIT 1
	`, orgID, slug).Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Space{}, ErrNotFound
	}
	return sp, err
}

// GetSpaceByID performs an O(1) primary-key lookup of a space (including org_id and slug).
func (s *PostgresStore) GetSpaceByID(ctx context.Context, spaceID string) (Space, error) {
	if s == nil || s.pool == nil {
		return Space{}, ErrNotFound
	}
	sid := strings.TrimSpace(spaceID)
	if sid == "" {
		return Space{}, ErrNotFound
	}
	var sp Space
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, name, kind, description, mount_path, created_at
		FROM spaces
		WHERE id = $1::uuid
		LIMIT 1
	`, sid).Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Space{}, ErrNotFound
	}
	return sp, err
}

func (s *PostgresStore) CreateSpace(ctx context.Context, in CreateSpaceInput) (Space, error) {
	if err := ValidateSlug(in.Slug); err != nil {
		return Space{}, err
	}
	if strings.TrimSpace(in.Name) == "" {
		return Space{}, fmt.Errorf("%w: name is required", ErrInvalid)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		return Space{}, fmt.Errorf("%w: org_id is required", ErrInvalid)
	}
	if in.Kind == "" {
		in.Kind = "department"
	}

	var ownerArg any
	if ownerID := strings.TrimSpace(in.OwnerID); ownerID != "" {
		ownerArg = ownerID
	}

	spaceID := uuid.NewString()
	mountPath := "spaces/" + orgID + "/" + spaceID
	var sp Space
	err := s.pool.QueryRow(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, description, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)
		ON CONFLICT (org_id, slug) DO NOTHING
		RETURNING id::text, org_id::text, slug, name, kind, description, mount_path, created_at
	`, spaceID, orgID, ownerArg, in.Kind, in.Slug, in.Name, in.Description, mountPath).Scan(
		&sp.ID, &sp.OrgID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return Space{}, ErrConflict
	}
	return sp, err
}
