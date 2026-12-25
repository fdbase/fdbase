package calendar

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

// ServiceOption customizes a Calendar Service instance.
type ServiceOption func(*Service)

// WithVault wires the Layer 1 secret vault for Phase 2 external provider credentials.
func WithVault(v *platformcrypto.Vault) ServiceOption {
	return func(s *Service) { s.vault = v }
}

// WithNetsecPolicy configures the SSRF policy for external read-only ICS feed fetches.
func WithNetsecPolicy(p netsec.Policy) ServiceOption {
	return func(s *Service) { s.netsecPolicy = p }
}

// WithNowFunc overrides the wall clock for deterministic unit/integration tests.
func WithNowFunc(fn func() time.Time) ServiceOption {
	return func(s *Service) {
		if fn != nil {
			s.nowFn = fn
		}
	}
}

// Service implements all mod-calendar domain logic on standard PostgreSQL 17.
type Service struct {
	pool         *pgxpool.Pool
	bus          drivers.EventBus
	vault        *platformcrypto.Vault
	netsecPolicy netsec.Policy
	nowFn        func() time.Time
	providers    map[string]ProviderAdapter
}

// NewService constructs a Calendar Service.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus, opts ...ServiceOption) *Service {
	s := &Service{
		pool:  pool,
		bus:   bus,
		nowFn: func() time.Time { return time.Now().UTC() },
		providers: map[string]ProviderAdapter{
			ProviderLocal: LocalProvider{},
		},
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	s.providers[ProviderICS] = ICSFeedProvider{Policy: s.netsecPolicy}
	return s
}

// Provider returns the registered ProviderAdapter for providerID, if any.
func (s *Service) Provider(providerID string) (ProviderAdapter, bool) {
	if s == nil {
		return nil, false
	}
	p, ok := s.providers[strings.ToLower(strings.TrimSpace(providerID))]
	return p, ok
}

// SetVault updates the optional secret vault reference.
func (s *Service) SetVault(v *platformcrypto.Vault) {
	if s != nil {
		s.vault = v
	}
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

func (s *Service) requirePool() error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	return nil
}

// --- Calendars CRUD ---

// CreateCalendar creates a space-scoped calendar container.
func (s *Service) CreateCalendar(ctx context.Context, in CreateCalendarInput) (*Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || len([]rune(name)) > 200 {
		return nil, fmt.Errorf("%w: calendar name must be 1..200 characters", ErrInvalidInput)
	}
	if strings.TrimSpace(in.OrgID) == "" || strings.TrimSpace(in.SpaceID) == "" {
		return nil, fmt.Errorf("%w: org_id and space_id are required", ErrInvalidInput)
	}
	colorToken, err := ValidateColorToken(in.ColorToken)
	if err != nil {
		return nil, err
	}
	_, tzName, err := ValidateTimezone(in.Timezone)
	if err != nil {
		return nil, err
	}
	vis := strings.ToLower(strings.TrimSpace(in.Visibility))
	if vis == "" {
		vis = VisibilityShared
	}
	switch vis {
	case VisibilityPrivate, VisibilityShared, VisibilityPublic:
	default:
		return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, in.Visibility)
	}

	prov := strings.ToLower(strings.TrimSpace(in.Provider))
	if prov == "" {
		prov = ProviderLocal
	}
	switch prov {
	case ProviderLocal, ProviderICS, ProviderCalDAV, ProviderGoogle, ProviderMicrosoft, ProviderFeishu:
	default:
		return nil, fmt.Errorf("%w: invalid provider %q", ErrInvalidInput, in.Provider)
	}

	feedURL := strings.TrimSpace(in.FeedURL)
	isReadOnly := prov == ProviderICS
	if feedURL != "" {
		if _, err := ValidateICSFeedURL(feedURL, s.netsecPolicy); err != nil {
			return nil, err
		}
	}

	var ownerPtr *string
	if _, err := uuid.Parse(strings.TrimSpace(in.OwnerID)); err == nil {
		o := strings.TrimSpace(in.OwnerID)
		ownerPtr = &o
	}

	var id string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO calendars (
			org_id, space_id, owner_id, name, description, color_token,
			timezone, visibility, provider, feed_url, secret_ref, is_read_only
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, $8, $9, $10, $11, $12
		) RETURNING id::text
	`, in.OrgID, in.SpaceID, ownerPtr, name, strings.TrimSpace(in.Description), colorToken,
		tzName, vis, prov, feedURL, strings.TrimSpace(in.SecretRef), isReadOnly,
	).Scan(&id)
	if err != nil {
		return nil, fmt.Errorf("create calendar: %w", err)
	}
	return s.GetCalendar(ctx, id)
}

// GetCalendar retrieves an active calendar by UUID.
func (s *Service) GetCalendar(ctx context.Context, calendarID string) (*Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(calendarID)); err != nil {
		return nil, ErrNotFound
	}
	var c Calendar
	err := s.pool.QueryRow(ctx, `
		SELECT
			c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
			COALESCE(c.owner_id::text, ''), c.name, c.description, c.color_token,
			c.external_color, c.timezone, c.visibility, c.provider,
			c.external_id, c.feed_url, c.is_read_only, c.created_at, c.updated_at
		FROM calendars c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		WHERE c.id = $1::uuid AND c.deleted_at IS NULL
	`, calendarID).Scan(
		&c.ID, &c.OrgID, &c.SpaceID, &c.SpaceSlug,
		&c.OwnerID, &c.Name, &c.Description, &c.ColorToken,
		&c.ExternalColor, &c.Timezone, &c.Visibility, &c.Provider,
		&c.ExternalID, &c.FeedURL, &c.IsReadOnly, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	c.URI = BuildCalendarURI(c.SpaceSlug, c.ID)
	return &c, nil
}

// ListCalendars returns all active calendars belonging to orgID and any of spaceIDs.
func (s *Service) ListCalendars(ctx context.Context, orgID string, spaceIDs []string) ([]Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if len(spaceIDs) == 0 {
		return []Calendar{}, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
			COALESCE(c.owner_id::text, ''), c.name, c.description, c.color_token,
			c.external_color, c.timezone, c.visibility, c.provider,
			c.external_id, c.feed_url, c.is_read_only, c.created_at, c.updated_at
		FROM calendars c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		WHERE c.org_id = $1::uuid
		  AND c.space_id = ANY($2::uuid[])
		  AND c.deleted_at IS NULL
		ORDER BY c.created_at ASC, c.id ASC
	`, orgID, spaceIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Calendar, 0)
	for rows.Next() {
		var c Calendar
		if err := rows.Scan(
			&c.ID, &c.OrgID, &c.SpaceID, &c.SpaceSlug,
			&c.OwnerID, &c.Name, &c.Description, &c.ColorToken,
			&c.ExternalColor, &c.Timezone, &c.Visibility, &c.Provider,
			&c.ExternalID, &c.FeedURL, &c.IsReadOnly, &c.CreatedAt, &c.UpdatedAt,
		); err != nil {
			return nil, err
		}
		c.URI = BuildCalendarURI(c.SpaceSlug, c.ID)
		out = append(out, c)
	}
	return out, rows.Err()
}

// UpdateCalendar mutates editable metadata on an active calendar.
func (s *Service) UpdateCalendar(ctx context.Context, calendarID string, in UpdateCalendarInput) (*Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	cur, err := s.GetCalendar(ctx, calendarID)
	if err != nil {
		return nil, err
	}
	name := cur.Name
	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" || len([]rune(trimmed)) > 200 {
			return nil, fmt.Errorf("%w: calendar name must be 1..200 characters", ErrInvalidInput)
		}
		name = trimmed
	}
	desc := cur.Description
	if in.Description != nil {
		desc = strings.TrimSpace(*in.Description)
	}
	color := cur.ColorToken
	if in.ColorToken != nil {
		c, err := ValidateColorToken(*in.ColorToken)
		if err != nil {
			return nil, err
		}
		color = c
	}
	tz := cur.Timezone
	if in.Timezone != nil {
		_, resolved, err := ValidateTimezone(*in.Timezone)
		if err != nil {
			return nil, err
		}
		tz = resolved
	}
	vis := cur.Visibility
	if in.Visibility != nil {
		v := strings.ToLower(strings.TrimSpace(*in.Visibility))
		switch v {
		case VisibilityPrivate, VisibilityShared, VisibilityPublic:
			vis = v
		default:
			return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, *in.Visibility)
		}
	}

	_, err = s.pool.Exec(ctx, `
		UPDATE calendars
		SET name = $2, description = $3, color_token = $4, timezone = $5, visibility = $6, updated_at = now()
		WHERE id = $1::uuid AND deleted_at IS NULL
	`, cur.ID, name, desc, color, tz, vis)
	if err != nil {
		return nil, err
	}
	return s.GetCalendar(ctx, cur.ID)
}

// DeleteCalendar soft-deletes a calendar and clears its materialized occurrences.
func (s *Service) DeleteCalendar(ctx context.Context, calendarID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	cur, err := s.GetCalendar(ctx, calendarID)
	if err != nil {
		return err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `DELETE FROM event_occurrences WHERE calendar_id = $1::uuid`, cur.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE calendar_events SET deleted_at = now(), updated_at = now() WHERE calendar_id = $1::uuid AND deleted_at IS NULL`, cur.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE calendars SET deleted_at = now(), updated_at = now() WHERE id = $1::uuid AND deleted_at IS NULL`, cur.ID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
