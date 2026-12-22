package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var (
	reProfileSlug   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	reDynamicEngine = regexp.MustCompile(`^(acp|cli):[a-z0-9_-]{1,32}$`)
)

const agentProfileSelectCols = `
	id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
	kind, engine, billing_mode, node_selector, COALESCE(model_alias, ''), persona_md, COALESCE(avatar_ref, ''),
	capabilities, tool_scope, default_policy, status,
	COALESCE(created_by::text, ''), created_at, updated_at
`

// ValidateProfileForSpace enforces space data-residency policy for an agent profile.
// Spaces with model_policy="local_only" strictly permit only kind="internal" agents
// and hard-block any external agent (external_acp, external_mcp, webhook_bot, service)
// with ErrExternalAgentBlocked.
func ValidateProfileForSpace(profile AgentProfile, spaceModelPolicy string) error {
	policy := strings.ToLower(strings.TrimSpace(spaceModelPolicy))
	if policy == "" {
		policy = SpaceModelPolicyAny
	}
	if policy != SpaceModelPolicyAny && policy != SpaceModelPolicyLocalOnly {
		return fmt.Errorf("%w: invalid space model_policy %q", ErrInvalidInput, spaceModelPolicy)
	}

	kind := strings.ToLower(strings.TrimSpace(profile.Kind))
	if !isValidAgentKind(kind) {
		return fmt.Errorf("%w: invalid agent kind %q", ErrInvalidInput, profile.Kind)
	}

	if policy == SpaceModelPolicyLocalOnly && kind != AgentKindInternal {
		return fmt.Errorf("%w: agent %q (kind=%s) cannot run in local_only space", ErrExternalAgentBlocked, profile.Slug, kind)
	}
	if policy == SpaceModelPolicyLocalOnly && strings.EqualFold(strings.TrimSpace(profile.BillingMode), BillingModeBYOS) {
		return fmt.Errorf("%w: agent %q (billing_mode=%s) cannot run in local_only space", ErrExternalAgentBlocked, profile.Slug, profile.BillingMode)
	}
	return nil
}

// CreateProfile validates and inserts a new agent_profiles row.
// When SpaceID is provided, the space's model_policy is checked and external agents
// are hard-blocked with ErrExternalAgentBlocked in local_only spaces.
func (s *Service) CreateProfile(ctx context.Context, in CreateProfileInput) (AgentProfile, error) {
	if s == nil || s.pool == nil {
		return AgentProfile{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}

	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return AgentProfile{}, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}

	spaceID := strings.TrimSpace(in.SpaceID)
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return AgentProfile{}, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
		}
	}

	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !reProfileSlug.MatchString(slug) {
		return AgentProfile{}, fmt.Errorf("%w: invalid profile slug %q (expected [a-z0-9][a-z0-9_-]{0,63})", ErrInvalidInput, in.Slug)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		return AgentProfile{}, fmt.Errorf("%w: name is required", ErrInvalidInput)
	}

	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind == "" {
		kind = AgentKindInternal
	}
	if !isValidAgentKind(kind) {
		return AgentProfile{}, fmt.Errorf("%w: invalid kind %q", ErrInvalidInput, in.Kind)
	}

	engine := strings.ToLower(strings.TrimSpace(in.Engine))
	if engine == "" {
		engine = defaultEngineForKind(kind)
	}
	if !isValidEngine(engine) {
		return AgentProfile{}, fmt.Errorf("%w: invalid engine %q", ErrInvalidInput, in.Engine)
	}

	billingMode := strings.ToLower(strings.TrimSpace(in.BillingMode))
	if billingMode == "" {
		billingMode = BillingModeBYOK
	}
	if !isValidBillingMode(billingMode) {
		return AgentProfile{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalidInput, in.BillingMode)
	}

	nodeSelector, err := normalizeJSONObject(in.NodeSelector, "node_selector")
	if err != nil {
		return AgentProfile{}, err
	}

	capabilities, err := normalizeJSONObject(in.Capabilities, "capabilities")
	if err != nil {
		return AgentProfile{}, err
	}
	toolScope, err := normalizeJSONObject(in.ToolScope, "tool_scope")
	if err != nil {
		return AgentProfile{}, err
	}
	defaultPolicy, err := normalizeJSONObject(in.DefaultPolicy, "default_policy")
	if err != nil {
		return AgentProfile{}, err
	}

	createdBy := strings.TrimSpace(in.CreatedBy)
	if createdBy != "" {
		if _, err := uuid.Parse(createdBy); err != nil {
			return AgentProfile{}, fmt.Errorf("%w: invalid created_by", ErrInvalidInput)
		}
	}

	// Enforce local_only space isolation before persisting the profile.
	if spaceID != "" {
		var spaceOrgID, modelPolicy string
		err := s.pool.QueryRow(ctx, `
			SELECT org_id::text, model_policy
			FROM spaces
			WHERE id = $1::uuid
		`, spaceID).Scan(&spaceOrgID, &modelPolicy)
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentProfile{}, fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if err != nil {
			return AgentProfile{}, mapPGError(err)
		}
		if spaceOrgID != orgID {
			return AgentProfile{}, fmt.Errorf("%w: space does not belong to organization", ErrInvalidInput)
		}
		candidate := AgentProfile{
			OrgID:       orgID,
			SpaceID:     spaceID,
			Slug:        slug,
			Name:        name,
			Kind:        kind,
			Engine:      engine,
			BillingMode: billingMode,
		}
		if err := ValidateProfileForSpace(candidate, modelPolicy); err != nil {
			return AgentProfile{}, err
		}
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO agent_profiles (
			org_id, space_id, slug, name, kind, engine, billing_mode, node_selector, model_alias,
			persona_md, avatar_ref, capabilities, tool_scope, default_policy,
			status, created_by
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9,
			$10, $11, $12::jsonb, $13::jsonb, $14::jsonb,
			'active', $15::uuid
		)
		RETURNING `+agentProfileSelectCols+`
	`,
		orgID,
		nullableUUID(spaceID),
		slug,
		name,
		kind,
		engine,
		billingMode,
		string(nodeSelector),
		nullableText(in.ModelAlias),
		in.PersonaMD,
		nullableText(in.AvatarRef),
		string(capabilities),
		string(toolScope),
		string(defaultPolicy),
		nullableUUID(createdBy),
	)

	profile, err := scanAgentProfile(row)
	if err != nil {
		return AgentProfile{}, mapPGError(err)
	}
	return profile, nil
}

// ListProfiles returns agent profiles matching the filter. Always returns a non-nil slice ([]).
func (s *Service) ListProfiles(ctx context.Context, filter ListProfilesFilter) ([]AgentProfile, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}

	orgID := strings.TrimSpace(filter.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}

	clauses := []string{"org_id = $1::uuid"}
	args := []any{orgID}
	nextArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
		}
		ph := nextArg(spaceID)
		if filter.IncludeOrgWide {
			clauses = append(clauses, fmt.Sprintf("(space_id = %s::uuid OR space_id IS NULL)", ph))
		} else {
			clauses = append(clauses, fmt.Sprintf("space_id = %s::uuid", ph))
		}
	}

	if kind := strings.ToLower(strings.TrimSpace(filter.Kind)); kind != "" {
		if !isValidAgentKind(kind) {
			return nil, fmt.Errorf("%w: invalid kind %q", ErrInvalidInput, filter.Kind)
		}
		clauses = append(clauses, fmt.Sprintf("kind = %s", nextArg(kind)))
	}

	if status := strings.ToLower(strings.TrimSpace(filter.Status)); status != "" {
		if status != ProfileStatusActive && status != ProfileStatusDisabled {
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, filter.Status)
		}
		clauses = append(clauses, fmt.Sprintf("status = %s", nextArg(status)))
	}

	query := `
		SELECT ` + agentProfileSelectCols + `
		FROM agent_profiles
		WHERE ` + strings.Join(clauses, " AND ") + `
		ORDER BY created_at ASC, slug ASC
	`

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]AgentProfile, 0)
	for rows.Next() {
		p, err := scanAgentProfile(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// GetProfile fetches a single agent profile by ID (scoped to orgID when orgID is non-empty).
func (s *Service) GetProfile(ctx context.Context, orgID, id string) (AgentProfile, error) {
	if s == nil || s.pool == nil {
		return AgentProfile{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return AgentProfile{}, fmt.Errorf("%w: invalid profile id", ErrInvalidInput)
	}

	orgID = strings.TrimSpace(orgID)
	var row pgx.Row
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return AgentProfile{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		row = s.pool.QueryRow(ctx, `
			SELECT `+agentProfileSelectCols+`
			FROM agent_profiles
			WHERE id = $1::uuid AND org_id = $2::uuid
		`, id, orgID)
	} else {
		row = s.pool.QueryRow(ctx, `
			SELECT `+agentProfileSelectCols+`
			FROM agent_profiles
			WHERE id = $1::uuid
		`, id)
	}

	p, err := scanAgentProfile(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentProfile{}, ErrNotFound
		}
		return AgentProfile{}, mapPGError(err)
	}
	return p, nil
}

// GetProfileBySlug fetches a single agent profile by (orgID, slug).
func (s *Service) GetProfileBySlug(ctx context.Context, orgID, slug string) (AgentProfile, error) {
	if s == nil || s.pool == nil {
		return AgentProfile{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return AgentProfile{}, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return AgentProfile{}, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT `+agentProfileSelectCols+`
		FROM agent_profiles
		WHERE org_id = $1::uuid AND slug = $2
	`, orgID, slug)

	p, err := scanAgentProfile(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentProfile{}, ErrNotFound
		}
		return AgentProfile{}, mapPGError(err)
	}
	return p, nil
}

// DisableProfile transitions an agent profile to status="disabled".
func (s *Service) DisableProfile(ctx context.Context, orgID, id string) (AgentProfile, error) {
	if s == nil || s.pool == nil {
		return AgentProfile{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return AgentProfile{}, fmt.Errorf("%w: invalid profile id", ErrInvalidInput)
	}

	orgID = strings.TrimSpace(orgID)
	var row pgx.Row
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return AgentProfile{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		row = s.pool.QueryRow(ctx, `
			UPDATE agent_profiles
			SET status = 'disabled', updated_at = now()
			WHERE id = $1::uuid AND org_id = $2::uuid
			RETURNING `+agentProfileSelectCols+`
		`, id, orgID)
	} else {
		row = s.pool.QueryRow(ctx, `
			UPDATE agent_profiles
			SET status = 'disabled', updated_at = now()
			WHERE id = $1::uuid
			RETURNING `+agentProfileSelectCols+`
		`, id)
	}

	p, err := scanAgentProfile(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentProfile{}, ErrNotFound
		}
		return AgentProfile{}, mapPGError(err)
	}
	return p, nil
}

// UpdateProfile partially updates an existing agent profile while re-enforcing local_only space isolation.
func (s *Service) UpdateProfile(ctx context.Context, orgID, id string, in UpdateProfileInput) (AgentProfile, error) {
	if s == nil || s.pool == nil {
		return AgentProfile{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return AgentProfile{}, fmt.Errorf("%w: invalid profile id", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return AgentProfile{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
	}

	existing, err := s.GetProfile(ctx, orgID, id)
	if err != nil {
		return AgentProfile{}, err
	}

	name := existing.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return AgentProfile{}, fmt.Errorf("%w: name cannot be empty", ErrInvalidInput)
		}
	}

	kind := existing.Kind
	if in.Kind != nil {
		kind = strings.ToLower(strings.TrimSpace(*in.Kind))
		if !isValidAgentKind(kind) {
			return AgentProfile{}, fmt.Errorf("%w: invalid kind %q", ErrInvalidInput, *in.Kind)
		}
	}

	engine := existing.Engine
	if in.Engine != nil {
		engine = strings.ToLower(strings.TrimSpace(*in.Engine))
		if !isValidEngine(engine) {
			return AgentProfile{}, fmt.Errorf("%w: invalid engine %q", ErrInvalidInput, *in.Engine)
		}
	}

	billingMode := existing.BillingMode
	if billingMode == "" {
		billingMode = BillingModeBYOK
	}
	if in.BillingMode != nil {
		billingMode = strings.ToLower(strings.TrimSpace(*in.BillingMode))
		if !isValidBillingMode(billingMode) {
			return AgentProfile{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalidInput, *in.BillingMode)
		}
	}

	nodeSelector := existing.NodeSelector
	if len(in.NodeSelector) > 0 {
		nodeSelector, err = normalizeJSONObject(in.NodeSelector, "node_selector")
		if err != nil {
			return AgentProfile{}, err
		}
	}
	if len(nodeSelector) == 0 {
		nodeSelector = json.RawMessage(`{}`)
	}

	modelAlias := existing.ModelAlias
	if in.ModelAlias != nil {
		modelAlias = strings.TrimSpace(*in.ModelAlias)
	}

	personaMD := existing.PersonaMD
	if in.PersonaMD != nil {
		personaMD = *in.PersonaMD
	}

	avatarRef := existing.AvatarRef
	if in.AvatarRef != nil {
		avatarRef = strings.TrimSpace(*in.AvatarRef)
	}

	status := existing.Status
	if in.Status != nil {
		status = strings.ToLower(strings.TrimSpace(*in.Status))
		if status != ProfileStatusActive && status != ProfileStatusDisabled {
			return AgentProfile{}, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, *in.Status)
		}
	}

	capabilities := existing.Capabilities
	if len(in.Capabilities) > 0 {
		capabilities, err = normalizeJSONObject(in.Capabilities, "capabilities")
		if err != nil {
			return AgentProfile{}, err
		}
	}
	toolScope := existing.ToolScope
	if len(in.ToolScope) > 0 {
		toolScope, err = normalizeJSONObject(in.ToolScope, "tool_scope")
		if err != nil {
			return AgentProfile{}, err
		}
	}
	defaultPolicy := existing.DefaultPolicy
	if len(in.DefaultPolicy) > 0 {
		defaultPolicy, err = normalizeJSONObject(in.DefaultPolicy, "default_policy")
		if err != nil {
			return AgentProfile{}, err
		}
	}

	// Re-enforce local_only space isolation if profile is scoped to a space.
	if existing.SpaceID != "" {
		var modelPolicy string
		if err := s.pool.QueryRow(ctx, `SELECT model_policy FROM spaces WHERE id = $1::uuid`, existing.SpaceID).Scan(&modelPolicy); err == nil {
			candidate := existing
			candidate.Kind = kind
			candidate.Engine = engine
			candidate.BillingMode = billingMode
			if err := ValidateProfileForSpace(candidate, modelPolicy); err != nil {
				return AgentProfile{}, err
			}
		}
	}

	row := s.pool.QueryRow(ctx, `
		UPDATE agent_profiles
		SET name = $2,
		    kind = $3,
		    engine = $4,
		    billing_mode = $5,
		    node_selector = $6::jsonb,
		    model_alias = $7,
		    persona_md = $8,
		    avatar_ref = $9,
		    capabilities = $10::jsonb,
		    tool_scope = $11::jsonb,
		    default_policy = $12::jsonb,
		    status = $13,
		    updated_at = now()
		WHERE id = $1::uuid AND org_id = $14::uuid
		RETURNING `+agentProfileSelectCols+`
	`,
		existing.ID, name, kind, engine, billingMode, string(nodeSelector), nullableText(modelAlias),
		personaMD, nullableText(avatarRef),
		string(capabilities), string(toolScope), string(defaultPolicy),
		status, existing.OrgID,
	)

	updated, err := scanAgentProfile(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentProfile{}, ErrNotFound
		}
		return AgentProfile{}, mapPGError(err)
	}
	return updated, nil
}

// DeleteProfile permanently removes an agent profile by ID (scoped to orgID when non-empty).
func (s *Service) DeleteProfile(ctx context.Context, orgID, id string) error {
	if s == nil || s.pool == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("%w: invalid profile id", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	var (
		tag pgconn.CommandTag
		err error
	)
	if orgID != "" {
		if _, parseErr := uuid.Parse(orgID); parseErr != nil {
			return fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		tag, err = s.pool.Exec(ctx, `DELETE FROM agent_profiles WHERE id = $1::uuid AND org_id = $2::uuid`, id, orgID)
	} else {
		tag, err = s.pool.Exec(ctx, `DELETE FROM agent_profiles WHERE id = $1::uuid`, id)
	}
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanAgentProfile(r rowScanner) (AgentProfile, error) {
	var p AgentProfile
	if err := r.Scan(
		&p.ID, &p.OrgID, &p.SpaceID, &p.Slug, &p.Name,
		&p.Kind, &p.Engine, &p.BillingMode, &p.NodeSelector, &p.ModelAlias, &p.PersonaMD, &p.AvatarRef,
		&p.Capabilities, &p.ToolScope, &p.DefaultPolicy, &p.Status,
		&p.CreatedBy, &p.CreatedAt, &p.UpdatedAt,
	); err != nil {
		return AgentProfile{}, err
	}
	if p.BillingMode == "" {
		p.BillingMode = BillingModeBYOK
	}
	if len(p.NodeSelector) == 0 {
		p.NodeSelector = json.RawMessage(`{}`)
	}
	if len(p.Capabilities) == 0 {
		p.Capabilities = json.RawMessage(`{}`)
	}
	if len(p.ToolScope) == 0 {
		p.ToolScope = json.RawMessage(`{}`)
	}
	if len(p.DefaultPolicy) == 0 {
		p.DefaultPolicy = json.RawMessage(`{}`)
	}
	return p, nil
}

func isValidAgentKind(kind string) bool {
	switch kind {
	case AgentKindInternal, AgentKindExternalACP, AgentKindExternalMCP, AgentKindWebhookBot, AgentKindService:
		return true
	default:
		return false
	}
}

func isValidEngine(engine string) bool {
	switch engine {
	case EnginePi, EngineMCP, EngineWebhook:
		return true
	default:
		return reDynamicEngine.MatchString(engine)
	}
}

func isValidBillingMode(mode string) bool {
	switch mode {
	case BillingModeBYOK, BillingModeBYOS, BillingModeLocalFree:
		return true
	default:
		return false
	}
}

func defaultEngineForKind(kind string) string {
	switch kind {
	case AgentKindExternalACP:
		return EngineACPOpenCode
	case AgentKindExternalMCP:
		return EngineMCP
	case AgentKindWebhookBot:
		return EngineWebhook
	default:
		return EnginePi
	}
}

func normalizeJSONObject(raw json.RawMessage, field string) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return json.RawMessage(`{}`), nil
	}
	if !json.Valid([]byte(trimmed)) {
		return nil, fmt.Errorf("%w: %s must be valid JSON", ErrInvalidInput, field)
	}
	return json.RawMessage(trimmed), nil
}

func nullableUUID(v string) any {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	return v
}

func nullableText(v string) any {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	return v
}

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: foreign key violation (%s)", ErrNotFound, pgErr.ConstraintName)
		case "22P02", "23514":
			return fmt.Errorf("%w: %s", ErrInvalidInput, pgErr.Message)
		}
	}
	return err
}
