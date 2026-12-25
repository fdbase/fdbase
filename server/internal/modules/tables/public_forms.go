package tables

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	DefaultPublicFormRateLimitPerMin = 30
	MaxPublicFormRateLimitPerMin     = 600
	publicFormTokenBytes             = 32
)

// PublicForm maps to the `table_public_forms` table created in migration 0003.
type PublicForm struct {
	ID              string         `json:"id"`
	TableID         string         `json:"table_id"`
	ViewID          string         `json:"view_id,omitempty"`
	PublicToken     string         `json:"public_token"`
	Enabled         bool           `json:"enabled"`
	Title           string         `json:"title"`
	Description     string         `json:"description"`
	Config          map[string]any `json:"config"`
	RateLimitPerMin int            `json:"rate_limit_per_min"`
	CreatedBy       string         `json:"created_by,omitempty"`
	CreatedAt       time.Time      `json:"created_at"`
	UpdatedAt       time.Time      `json:"updated_at"`
}

// CreatePublicFormInput configures CreatePublicForm.
type CreatePublicFormInput struct {
	ViewID          string         `json:"view_id,omitempty"`
	Title           string         `json:"title,omitempty"`
	Description     string         `json:"description,omitempty"`
	Enabled         *bool          `json:"enabled,omitempty"`
	Config          map[string]any `json:"config,omitempty"`
	RateLimitPerMin int            `json:"rate_limit_per_min,omitempty"`
}

// UpdatePublicFormInput configures UpdatePublicForm.
type UpdatePublicFormInput struct {
	ViewID          *string        `json:"view_id,omitempty"`
	Title           *string        `json:"title,omitempty"`
	Description     *string        `json:"description,omitempty"`
	Enabled         *bool          `json:"enabled,omitempty"`
	Config          map[string]any `json:"config,omitempty"`
	RateLimitPerMin *int           `json:"rate_limit_per_min,omitempty"`
	RotateToken     bool           `json:"rotate_token,omitempty"`
}

// PublicFormFieldSpec is a strictly sanitized writable field definition exposed to anonymous visitors.
// Never exposes internal table_id, target_table_id, sensitive=true fields, or computed/formula internals.
type PublicFormFieldSpec struct {
	FieldKey string         `json:"field_key"`
	Name     string         `json:"name"`
	Type     string         `json:"type"`
	Required bool           `json:"required,omitempty"`
	Options  map[string]any `json:"options,omitempty"`
}

// PublicFormDefinition is the anonymous read response for GET /api/v1/public/forms/{token}.
// Physically omits internal IDs (table_id, space_id, org_id) and any existing records.
type PublicFormDefinition struct {
	FormID           string                `json:"form_id"`
	Title            string                `json:"title"`
	Description      string                `json:"description"`
	SubmitLabel      string                `json:"submit_label,omitempty"`
	SuccessMessage   string                `json:"success_message,omitempty"`
	RateLimitPerMin  int                   `json:"rate_limit_per_min"`
	Fields           []PublicFormFieldSpec `json:"fields"`
	ConditionalRules []any                 `json:"conditional_rules,omitempty"`
}

// PublicFormSubmissionResult is the blind-write receipt returned by POST /api/v1/public/forms/{token}.
// Never returns existing table records, row counts, or internal schema metadata.
type PublicFormSubmissionResult struct {
	Submitted    bool   `json:"submitted"`
	SubmissionID string `json:"submission_id"`
}

func generatePublicFormToken() (string, error) {
	var buf [publicFormTokenBytes]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generate public form token: %w", err)
	}
	return hex.EncodeToString(buf[:]), nil
}

func clampPublicFormRateLimit(v int) int {
	if v <= 0 {
		return DefaultPublicFormRateLimitPerMin
	}
	if v > MaxPublicFormRateLimitPerMin {
		return MaxPublicFormRateLimitPerMin
	}
	return v
}

func scanPublicForm(row pgx.Row) (PublicForm, error) {
	var f PublicForm
	var viewID, createdBy *string
	var cfgRaw []byte
	err := row.Scan(
		&f.ID, &f.TableID, &viewID, &f.PublicToken, &f.Enabled,
		&f.Title, &f.Description, &cfgRaw, &f.RateLimitPerMin,
		&createdBy, &f.CreatedAt, &f.UpdatedAt,
	)
	if err != nil {
		return PublicForm{}, err
	}
	if viewID != nil {
		f.ViewID = *viewID
	}
	if createdBy != nil {
		f.CreatedBy = *createdBy
	}
	f.Config = decodeJSONMap(cfgRaw)
	return f, nil
}

// CreatePublicForm creates an anonymous external form definition with a 32-byte cryptographically random token.
func (s *Store) CreatePublicForm(ctx context.Context, tableID, createdBy string, in CreatePublicFormInput) (PublicForm, error) {
	if s.pooled == nil {
		return PublicForm{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return PublicForm{}, err
	}
	viewID := strings.TrimSpace(in.ViewID)
	if viewID != "" {
		if _, err := uuid.Parse(viewID); err != nil {
			return PublicForm{}, fmt.Errorf("%w: invalid view_id", ErrInvalid)
		}
	}
	token, err := generatePublicFormToken()
	if err != nil {
		return PublicForm{}, err
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = schema.Table.Name
	}
	desc := strings.TrimSpace(in.Description)
	if desc == "" {
		desc = schema.Table.Description
	}
	cfg := in.Config
	if cfg == nil {
		cfg = map[string]any{}
	}
	cfgJSON, err := json.Marshal(cfg)
	if err != nil {
		return PublicForm{}, fmt.Errorf("%w: invalid form config: %v", ErrInvalid, err)
	}
	rateLimit := clampPublicFormRateLimit(in.RateLimitPerMin)

	form, err := scanPublicForm(s.pooled.QueryRow(ctx, `
		INSERT INTO table_public_forms (
			table_id, view_id, public_token, enabled, title, description,
			config, rate_limit_per_min, created_by
		)
		VALUES (
			$1::uuid, NULLIF($2, '')::uuid, $3, $4, $5, $6,
			$7::jsonb, $8, NULLIF($9, '')::uuid
		)
		RETURNING id::text, table_id::text, view_id::text, public_token, enabled,
		          title, description, config, rate_limit_per_min,
		          created_by::text, created_at, updated_at
	`, schema.Table.ID, viewID, token, enabled, title, desc, cfgJSON, rateLimit, validUUIDOrEmpty(createdBy)))
	if err != nil {
		return PublicForm{}, mapPGError(err)
	}
	return form, nil
}

// ListPublicForms lists all public form definitions configured for tableID.
func (s *Store) ListPublicForms(ctx context.Context, tableID string) ([]PublicForm, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	rows, err := s.pooled.Query(ctx, `
		SELECT id::text, table_id::text, view_id::text, public_token, enabled,
		       title, description, config, rate_limit_per_min,
		       created_by::text, created_at, updated_at
		FROM table_public_forms
		WHERE table_id = $1::uuid
		ORDER BY created_at DESC, id DESC
	`, tableID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]PublicForm, 0)
	for rows.Next() {
		f, err := scanPublicForm(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// GetPublicForm loads a single public form by (tableID, formID).
func (s *Store) GetPublicForm(ctx context.Context, tableID, formID string) (PublicForm, error) {
	if s.pooled == nil {
		return PublicForm{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	f, err := scanPublicForm(s.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, view_id::text, public_token, enabled,
		       title, description, config, rate_limit_per_min,
		       created_by::text, created_at, updated_at
		FROM table_public_forms
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, formID, tableID))
	if errors.Is(err, pgx.ErrNoRows) {
		return PublicForm{}, fmt.Errorf("%w: public form %s", ErrNotFound, formID)
	}
	if err != nil {
		return PublicForm{}, mapPGError(err)
	}
	return f, nil
}

// UpdatePublicForm updates mutable properties of a public form and optionally rotates its public_token.
func (s *Store) UpdatePublicForm(ctx context.Context, tableID, formID string, in UpdatePublicFormInput) (PublicForm, error) {
	curr, err := s.GetPublicForm(ctx, tableID, formID)
	if err != nil {
		return PublicForm{}, err
	}
	if in.ViewID != nil {
		vid := strings.TrimSpace(*in.ViewID)
		if vid != "" {
			if _, err := uuid.Parse(vid); err != nil {
				return PublicForm{}, fmt.Errorf("%w: invalid view_id", ErrInvalid)
			}
		}
		curr.ViewID = vid
	}
	if in.Title != nil {
		curr.Title = strings.TrimSpace(*in.Title)
	}
	if in.Description != nil {
		curr.Description = strings.TrimSpace(*in.Description)
	}
	if in.Enabled != nil {
		curr.Enabled = *in.Enabled
	}
	if in.Config != nil {
		curr.Config = in.Config
	}
	if in.RateLimitPerMin != nil {
		curr.RateLimitPerMin = clampPublicFormRateLimit(*in.RateLimitPerMin)
	}
	if in.RotateToken {
		tok, err := generatePublicFormToken()
		if err != nil {
			return PublicForm{}, err
		}
		curr.PublicToken = tok
	}
	cfgJSON, err := json.Marshal(curr.Config)
	if err != nil {
		return PublicForm{}, fmt.Errorf("%w: invalid form config: %v", ErrInvalid, err)
	}
	updated, err := scanPublicForm(s.pooled.QueryRow(ctx, `
		UPDATE table_public_forms
		SET view_id = NULLIF($1, '')::uuid,
		    public_token = $2,
		    enabled = $3,
		    title = $4,
		    description = $5,
		    config = $6::jsonb,
		    rate_limit_per_min = $7,
		    updated_at = now()
		WHERE id = $8::uuid AND table_id = $9::uuid
		RETURNING id::text, table_id::text, view_id::text, public_token, enabled,
		          title, description, config, rate_limit_per_min,
		          created_by::text, created_at, updated_at
	`, curr.ViewID, curr.PublicToken, curr.Enabled, curr.Title, curr.Description, cfgJSON, curr.RateLimitPerMin, curr.ID, curr.TableID))
	if err != nil {
		return PublicForm{}, mapPGError(err)
	}
	return updated, nil
}

// DeletePublicForm permanently removes a public form definition.
func (s *Store) DeletePublicForm(ctx context.Context, tableID, formID string) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	tag, err := s.pooled.Exec(ctx, `
		DELETE FROM table_public_forms
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, formID, tableID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: public form %s", ErrNotFound, formID)
	}
	return nil
}

func (s *Store) loadEnabledPublicFormByToken(ctx context.Context, token string) (PublicForm, error) {
	if s.pooled == nil {
		return PublicForm{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	tok := strings.TrimSpace(token)
	if len(tok) < 16 {
		return PublicForm{}, fmt.Errorf("%w: public form not found", ErrNotFound)
	}
	f, err := scanPublicForm(s.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, view_id::text, public_token, enabled,
		       title, description, config, rate_limit_per_min,
		       created_by::text, created_at, updated_at
		FROM table_public_forms
		WHERE public_token = $1 AND enabled = true
	`, tok))
	if errors.Is(err, pgx.ErrNoRows) {
		return PublicForm{}, fmt.Errorf("%w: public form not found", ErrNotFound)
	}
	if err != nil {
		return PublicForm{}, mapPGError(err)
	}
	return f, nil
}

func isPublicFormWritableField(f Field) bool {
	if f.Sensitive {
		return false
	}
	ft := NormalizeFieldType(f.Type)
	if ft == FieldTypeAutoNumber || IsComputedFieldType(ft) || IsAIFieldType(ft) {
		return false
	}
	// Never expose internal relation/user/attachment selectors that leak workspace directory IDs
	// or allow anonymous visitors to forge internal VFS URIs.
	if ft == FieldTypeLink || ft == FieldTypeUser || ft == FieldTypeAttachment {
		return false
	}
	return true
}

func sanitizePublicFieldOptions(f Field) map[string]any {
	if len(f.Options) == 0 {
		return nil
	}
	out := make(map[string]any)
	// Allow only safe presentation/choice keys; strip any formula/target_table_id/internal hints.
	for _, k := range []string{"choices", "options", "currency", "precision", "placeholder", "help_text"} {
		if v, ok := f.Options[k]; ok {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func extractConfigStringSet(cfg map[string]any, keys ...string) map[string]struct{} {
	for _, k := range keys {
		raw, ok := cfg[k]
		if !ok || raw == nil {
			continue
		}
		vals := extractStringSlice(raw)
		if len(vals) > 0 {
			set := make(map[string]struct{}, len(vals))
			for _, v := range vals {
				set[v] = struct{}{}
			}
			return set
		}
	}
	return nil
}

func buildPublicFormDefinition(form PublicForm, schema TableWithSchema) PublicFormDefinition {
	visibleSet := extractConfigStringSet(form.Config, "visible_fields", "visible_field_keys", "fields")
	hiddenSet := extractConfigStringSet(form.Config, "hidden_fields", "hidden_field_keys")
	requiredSet := extractConfigStringSet(form.Config, "required_fields", "required_field_keys")

	fields := make([]PublicFormFieldSpec, 0, len(schema.Fields))
	for _, f := range schema.Fields {
		if !isPublicFormWritableField(f) {
			continue
		}
		if visibleSet != nil {
			if _, ok := visibleSet[f.FieldKey]; !ok {
				continue
			}
		}
		if hiddenSet != nil {
			if _, hidden := hiddenSet[f.FieldKey]; hidden {
				continue
			}
		}
		_, req := requiredSet[f.FieldKey]
		fields = append(fields, PublicFormFieldSpec{
			FieldKey: f.FieldKey,
			Name:     f.Name,
			Type:     f.Type,
			Required: req,
			Options:  sanitizePublicFieldOptions(f),
		})
	}

	def := PublicFormDefinition{
		FormID:          form.ID,
		Title:           form.Title,
		Description:     form.Description,
		RateLimitPerMin: clampPublicFormRateLimit(form.RateLimitPerMin),
		Fields:          fields,
	}
	if v, ok := form.Config["submit_label"].(string); ok {
		def.SubmitLabel = strings.TrimSpace(v)
	}
	if v, ok := form.Config["success_message"].(string); ok {
		def.SuccessMessage = strings.TrimSpace(v)
	}
	if rules, ok := form.Config["conditional_rules"].([]any); ok && len(rules) > 0 {
		def.ConditionalRules = rules
	}
	return def
}

// GetPublicFormByToken returns the sanitized anonymous form schema for GET /api/v1/public/forms/{token}.
func (s *Store) GetPublicFormByToken(ctx context.Context, token string) (PublicFormDefinition, error) {
	form, err := s.loadEnabledPublicFormByToken(ctx, token)
	if err != nil {
		return PublicFormDefinition{}, err
	}
	schema, err := s.GetTableWithSchema(ctx, form.TableID)
	if err != nil {
		return PublicFormDefinition{}, err
	}
	return buildPublicFormDefinition(form, schema), nil
}

// SubmitPublicForm performs a strictly isolated blind-write insert from an anonymous form submission.
// Only sanitized writable form fields are accepted; sensitive/computed/hidden fields are rejected;
// never returns any existing table rows or internal metadata.
func (s *Store) SubmitPublicForm(ctx context.Context, token string, rawData map[string]any) (PublicFormSubmissionResult, error) {
	form, err := s.loadEnabledPublicFormByToken(ctx, token)
	if err != nil {
		return PublicFormSubmissionResult{}, err
	}
	schema, err := s.GetTableWithSchema(ctx, form.TableID)
	if err != nil {
		return PublicFormSubmissionResult{}, err
	}
	def := buildPublicFormDefinition(form, schema)
	allowed := make(map[string]PublicFormFieldSpec, len(def.Fields))
	for _, f := range def.Fields {
		allowed[f.FieldKey] = f
	}

	sanitized := make(map[string]any, len(rawData))
	for k, v := range rawData {
		if _, ok := allowed[k]; !ok {
			return PublicFormSubmissionResult{}, fmt.Errorf("%w: field %q is not writable via this public form", ErrInvalid, k)
		}
		sanitized[k] = v
	}
	for _, f := range def.Fields {
		if !f.Required {
			continue
		}
		val, exists := sanitized[f.FieldKey]
		if !exists || isCellValueEmpty(val) {
			return PublicFormSubmissionResult{}, fmt.Errorf("%w: required field %q is missing", ErrInvalid, f.FieldKey)
		}
	}
	if len(sanitized) == 0 {
		return PublicFormSubmissionResult{}, fmt.Errorf("%w: submission data cannot be empty", ErrInvalid)
	}
	if err := ValidateCellSizes(sanitized); err != nil {
		return PublicFormSubmissionResult{}, err
	}

	// Blind-write single row with compliant ActorType ("import") and anonymous context (zero caller session).
	anonActor := Actor{
		Type: ActorImport,
		ID:   "public_form:" + form.ID,
	}
	rec, err := s.UpsertRecord(ctx, schema.Table.ID, anonActor, UpsertRecordInput{
		Data: sanitized,
	})
	if err != nil {
		return PublicFormSubmissionResult{}, err
	}
	return PublicFormSubmissionResult{
		Submitted:    true,
		SubmissionID: rec.ID,
	}, nil
}
