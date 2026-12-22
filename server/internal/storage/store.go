package storage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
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

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,48}$`)

// Space represents a workspace partition inside StellQore-OS.
type Space struct {
	ID          string    `json:"id"`
	Slug        string    `json:"slug"`
	Name        string    `json:"name"`
	Kind        string    `json:"kind"`
	Description string    `json:"description"`
	MountPath   string    `json:"mount_path"`
	CreatedAt   time.Time `json:"created_at"`
}

// CreateSpaceInput describes parameters for creating a new workspace space.
type CreateSpaceInput struct {
	Slug        string
	Name        string
	Kind        string
	Description string
}

// SessionRecord stores metadata and message snapshots for a pi Agent session.
type SessionRecord struct {
	ID           string          `json:"id"`
	SpaceSlug    string          `json:"space_slug"`
	SpaceID      string          `json:"space_id"`
	Title        string          `json:"title"`
	Mode         string          `json:"mode"`
	Status       string          `json:"status"`
	ModelPattern string          `json:"model_pattern,omitempty"`
	SessionDir   string          `json:"session_dir"`
	LastSeq      int64           `json:"last_seq"`
	Messages     json.RawMessage `json:"messages"`
	CreatedAt    time.Time       `json:"created_at"`
	UpdatedAt    time.Time       `json:"updated_at"`
}

// Store abstracts persistence for Spaces and Agent Sessions across PostgreSQL and local disk mode.
type Store interface {
	ListSpaces(ctx context.Context) ([]Space, error)
	GetSpaceBySlug(ctx context.Context, slug string) (Space, error)
	CreateSpace(ctx context.Context, in CreateSpaceInput) (Space, error)
	ListSessions(ctx context.Context, spaceSlug string) ([]SessionRecord, error)
	GetSession(ctx context.Context, id string) (SessionRecord, error)
	SaveSession(ctx context.Context, rec SessionRecord) error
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
	if !slugPattern.MatchString(slug) {
		return fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9-]{1,48}$", ErrInvalid)
	}
	return nil
}

// PostgresStore persists Spaces and Sessions in PostgreSQL 17.
type PostgresStore struct {
	pool *pgxpool.Pool
}

// NewPostgresStore wraps an initialized pgxpool.Pool.
func NewPostgresStore(pool *pgxpool.Pool) *PostgresStore {
	return &PostgresStore{pool: pool}
}

func (s *PostgresStore) BackendName() string { return "postgres" }

func (s *PostgresStore) ListSpaces(ctx context.Context) ([]Space, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, slug, name, kind, description, mount_path, created_at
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
		if err := rows.Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, sp)
	}
	return out, rows.Err()
}

func (s *PostgresStore) GetSpaceBySlug(ctx context.Context, slug string) (Space, error) {
	var sp Space
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, name, kind, description, mount_path, created_at
		FROM spaces
		WHERE slug = $1
		LIMIT 1
	`, slug).Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Space{}, ErrNotFound
	}
	return sp, err
}

func (s *PostgresStore) CreateSpace(ctx context.Context, in CreateSpaceInput) (Space, error) {
	if err := ValidateSlug(in.Slug); err != nil {
		return Space{}, err
	}
	if in.Name == "" {
		return Space{}, fmt.Errorf("%w: name is required", ErrInvalid)
	}
	if in.Kind == "" {
		in.Kind = "department"
	}

	var orgID string
	if err := s.pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		return Space{}, fmt.Errorf("lookup default org: %w", err)
	}

	var sp Space
	mountPath := "spaces/" + in.Slug
	err := s.pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, kind, slug, name, description, mount_path)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (org_id, slug) DO NOTHING
		RETURNING id::text, slug, name, kind, description, mount_path, created_at
	`, orgID, in.Kind, in.Slug, in.Name, in.Description, mountPath).Scan(
		&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return Space{}, ErrConflict
	}
	return sp, err
}

func (s *PostgresStore) ListSessions(ctx context.Context, spaceSlug string) ([]SessionRecord, error) {
	query := `
		SELECT a.id::text, sp.slug, a.space_id::text, a.title, a.mode, a.status,
		       a.model_pattern, a.session_dir, a.last_seq, a.messages_json, a.created_at, a.updated_at
		FROM agent_sessions a
		JOIN spaces sp ON sp.id = a.space_id
	`
	var args []any
	if spaceSlug != "" {
		query += ` WHERE sp.slug = $1`
		args = append(args, spaceSlug)
	}
	query += ` ORDER BY a.updated_at DESC LIMIT 100`

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []SessionRecord
	for rows.Next() {
		var rec SessionRecord
		if err := rows.Scan(
			&rec.ID, &rec.SpaceSlug, &rec.SpaceID, &rec.Title, &rec.Mode, &rec.Status,
			&rec.ModelPattern, &rec.SessionDir, &rec.LastSeq, &rec.Messages, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *PostgresStore) GetSession(ctx context.Context, id string) (SessionRecord, error) {
	var rec SessionRecord
	err := s.pool.QueryRow(ctx, `
		SELECT a.id::text, sp.slug, a.space_id::text, a.title, a.mode, a.status,
		       a.model_pattern, a.session_dir, a.last_seq, a.messages_json, a.created_at, a.updated_at
		FROM agent_sessions a
		JOIN spaces sp ON sp.id = a.space_id
		WHERE a.id::text = $1
		LIMIT 1
	`, id).Scan(
		&rec.ID, &rec.SpaceSlug, &rec.SpaceID, &rec.Title, &rec.Mode, &rec.Status,
		&rec.ModelPattern, &rec.SessionDir, &rec.LastSeq, &rec.Messages, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return SessionRecord{}, ErrNotFound
	}
	return rec, err
}

func (s *PostgresStore) SaveSession(ctx context.Context, rec SessionRecord) error {
	var orgID, userID string
	if err := s.pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		return err
	}
	if err := s.pool.QueryRow(ctx, `SELECT id::text FROM users ORDER BY created_at ASC LIMIT 1`).Scan(&userID); err != nil {
		return err
	}
	msgs := rec.Messages
	if len(msgs) == 0 {
		msgs = json.RawMessage(`[]`)
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO agent_sessions (id, org_id, space_id, user_id, title, mode, status, model_pattern, session_dir, last_seq, messages_json, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
		ON CONFLICT (id) DO UPDATE SET
			title         = EXCLUDED.title,
			mode          = EXCLUDED.mode,
			status        = EXCLUDED.status,
			model_pattern = EXCLUDED.model_pattern,
			last_seq      = EXCLUDED.last_seq,
			messages_json = EXCLUDED.messages_json,
			updated_at    = EXCLUDED.updated_at
	`, rec.ID, orgID, rec.SpaceID, userID, rec.Title, rec.Mode, rec.Status, rec.ModelPattern, rec.SessionDir, rec.LastSeq, msgs, rec.CreatedAt, rec.UpdatedAt)
	return err
}

// LocalStore stores Spaces and Session snapshots as atomic JSON files under <DataDir>/meta
// when DATABASE_URL is not configured.
type LocalStore struct {
	mu       sync.RWMutex
	metaPath string
	state    localState
}

type localState struct {
	Spaces   []Space                  `json:"spaces"`
	Sessions map[string]SessionRecord `json:"sessions"`
}

// NewLocalStore initializes a filesystem-backed Store under dataDir/meta/state.json.
func NewLocalStore(dataDir string) (*LocalStore, error) {
	metaDir := filepath.Join(dataDir, "meta")
	if err := os.MkdirAll(metaDir, 0o755); err != nil {
		return nil, err
	}
	s := &LocalStore{
		metaPath: filepath.Join(metaDir, "state.json"),
		state: localState{
			Spaces:   DefaultSpaces(),
			Sessions: make(map[string]SessionRecord),
		},
	}

	raw, err := os.ReadFile(s.metaPath)
	if err == nil {
		if err := json.Unmarshal(raw, &s.state); err != nil {
			return nil, fmt.Errorf("parse local store state: %w", err)
		}
		if s.state.Sessions == nil {
			s.state.Sessions = make(map[string]SessionRecord)
		}
		if len(s.state.Spaces) == 0 {
			s.state.Spaces = DefaultSpaces()
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	} else {
		if err := s.flushLocked(); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *LocalStore) BackendName() string { return "local-json" }

func (s *LocalStore) flushLocked() error {
	raw, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.metaPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, s.metaPath)
}

func (s *LocalStore) ListSpaces(_ context.Context) ([]Space, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Space, len(s.state.Spaces))
	copy(out, s.state.Spaces)
	return out, nil
}

func (s *LocalStore) GetSpaceBySlug(_ context.Context, slug string) (Space, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, sp := range s.state.Spaces {
		if sp.Slug == slug {
			return sp, nil
		}
	}
	return Space{}, ErrNotFound
}

func (s *LocalStore) CreateSpace(_ context.Context, in CreateSpaceInput) (Space, error) {
	if err := ValidateSlug(in.Slug); err != nil {
		return Space{}, err
	}
	if in.Name == "" {
		return Space{}, fmt.Errorf("%w: name is required", ErrInvalid)
	}
	if in.Kind == "" {
		in.Kind = "department"
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, existing := range s.state.Spaces {
		if existing.Slug == in.Slug {
			return Space{}, ErrConflict
		}
	}

	sp := Space{
		ID:          uuid.NewString(),
		Slug:        in.Slug,
		Name:        in.Name,
		Kind:        in.Kind,
		Description: in.Description,
		MountPath:   "spaces/" + in.Slug,
		CreatedAt:   time.Now().UTC(),
	}
	s.state.Spaces = append(s.state.Spaces, sp)
	if err := s.flushLocked(); err != nil {
		return Space{}, err
	}
	return sp, nil
}

func (s *LocalStore) ListSessions(_ context.Context, spaceSlug string) ([]SessionRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []SessionRecord
	for _, rec := range s.state.Sessions {
		if spaceSlug != "" && rec.SpaceSlug != spaceSlug {
			continue
		}
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].UpdatedAt.After(out[j].UpdatedAt)
	})
	return out, nil
}

func (s *LocalStore) GetSession(_ context.Context, id string) (SessionRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rec, ok := s.state.Sessions[id]
	if !ok {
		return SessionRecord{}, ErrNotFound
	}
	return rec, nil
}

func (s *LocalStore) SaveSession(_ context.Context, rec SessionRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(rec.Messages) == 0 {
		rec.Messages = json.RawMessage(`[]`)
	}
	s.state.Sessions[rec.ID] = rec
	return s.flushLocked()
}
