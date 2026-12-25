package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/crypto"
)

var validCredentialSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// NormalizeAllowedDomains deduplicates, lowercases, and trims credential domain patterns.
func NormalizeAllowedDomains(domains []string) []string {
	if len(domains) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(domains))
	out := make([]string, 0, len(domains))
	for _, raw := range domains {
		d := strings.ToLower(strings.TrimSpace(raw))
		d = strings.TrimPrefix(d, "https://")
		d = strings.TrimPrefix(d, "http://")
		if slash := strings.IndexByte(d, '/'); slash >= 0 {
			d = d[:slash]
		}
		if colon := strings.IndexByte(d, ':'); colon >= 0 {
			d = d[:colon]
		}
		if d == "" || seen[d] {
			continue
		}
		seen[d] = true
		out = append(out, d)
	}
	return out
}

// ValidateCredentialDomain enforces that targetURL's hostname matches at least one pattern in
// allowedDomains (exact host or wildcard subdomain `*.example.com`).
// If allowedDomains is empty, any valid HTTP(S) target is permitted (callers requiring strict
// pinning should configure allowed_domains on the credential).
func ValidateCredentialDomain(allowedDomains []string, targetURL string) error {
	normalized := NormalizeAllowedDomains(allowedDomains)
	if len(normalized) == 0 {
		return nil
	}
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return fmt.Errorf("%w: target URL is empty", ErrCredentialDomainDenied)
	}
	parsed, err := url.Parse(targetURL)
	if err != nil {
		return fmt.Errorf("%w: invalid target URL: %v", ErrCredentialDomainDenied, err)
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return fmt.Errorf("%w: target URL missing host", ErrCredentialDomainDenied)
	}
	for _, pattern := range normalized {
		if pattern == host {
			return nil
		}
		if strings.HasPrefix(pattern, "*.") {
			suffix := pattern[1:] // ".example.com"
			if len(host) > len(suffix) && strings.HasSuffix(host, suffix) {
				return nil
			}
		}
	}
	return fmt.Errorf("%w: host %q is not in allowed_domains %v", ErrCredentialDomainDenied, host, normalized)
}

func (s *Service) encryptCredentialSecret(credID string, rawSecret []byte) (string, error) {
	if s == nil || s.vault == nil {
		return "", ErrVaultRequired
	}
	return s.vault.EncryptSecret(rawSecret, crypto.RowAAD("workflow_credentials", credID, "secret_enc"))
}

func (s *Service) decryptCredentialSecret(credID, secretEnc string) ([]byte, error) {
	if s == nil || s.vault == nil {
		return nil, ErrVaultRequired
	}
	return s.vault.DecryptSecret(strings.TrimSpace(secretEnc), crypto.RowAAD("workflow_credentials", credID, "secret_enc"))
}

// CreateCredential encrypts and stores a workflow credential using Service.vault (AES-256-GCM
// with RowAAD("workflow_credentials", id, "secret_enc")). Plaintext secrets are never returned.
func (s *Service) CreateCredential(ctx context.Context, in CreateCredentialInput) (Credential, error) {
	if s == nil || s.pool == nil {
		return Credential{}, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	if s.vault == nil {
		return Credential{}, ErrVaultRequired
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		return Credential{}, fmt.Errorf("%w: credential name is required", ErrInvalidInput)
	}
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if slug == "" {
		slug = slugifyCredentialName(name)
	}
	if !validCredentialSlugRe.MatchString(slug) {
		return Credential{}, fmt.Errorf("%w: invalid credential slug %q (must match ^[a-z0-9][a-z0-9_-]{0,63}$)", ErrInvalidInput, slug)
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if !IsValidCredentialKind(kind) {
		return Credential{}, fmt.Errorf("%w: unsupported credential kind %q", ErrInvalidInput, in.Kind)
	}
	secretRaw := strings.TrimSpace(string(in.Secret))
	if secretRaw == "" || secretRaw == "{}" || secretRaw == "null" {
		return Credential{}, fmt.Errorf("%w: credential secret is required", ErrInvalidInput)
	}
	if !json.Valid([]byte(secretRaw)) {
		// Wrap raw scalar token as JSON string so secret payload is always valid JSON.
		encoded, _ := json.Marshal(secretRaw)
		secretRaw = string(encoded)
	}

	oauthMeta, err := normalizeJSONObject("oauth_meta", in.OAuthMeta)
	if err != nil {
		return Credential{}, err
	}

	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	if spaceID != "" || strings.TrimSpace(in.SpaceSlug) != "" {
		resolvedOrg, resolvedSpace, _, err := s.resolveOrgAndSpace(ctx, orgID, spaceID, in.SpaceSlug)
		if err != nil {
			return Credential{}, err
		}
		orgID = resolvedOrg
		spaceID = resolvedSpace
	} else {
		if _, err := uuid.Parse(orgID); err != nil {
			return Credential{}, fmt.Errorf("%w: org_id or space_id/space_slug is required", ErrInvalidInput)
		}
	}

	credID := uuid.NewString()
	secretEnc, err := s.encryptCredentialSecret(credID, []byte(secretRaw))
	if err != nil {
		return Credential{}, fmt.Errorf("workflows: encrypt credential secret: %w", err)
	}

	domains := NormalizeAllowedDomains(in.AllowedDomains)
	var spaceArg any
	if spaceID != "" {
		spaceArg = spaceID
	}

	var cred Credential
	var rawMeta []byte
	err = s.pool.QueryRow(ctx, `
		INSERT INTO workflow_credentials (
			id, org_id, space_id, slug, name, kind,
			secret_enc, allowed_domains, oauth_meta_json, created_by
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, $8, $9::jsonb, $10
		)
		RETURNING
			id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
			allowed_domains, oauth_meta_json, created_by, created_at, updated_at
	`, credID, orgID, spaceArg, slug, name, kind,
		secretEnc, domains, string(oauthMeta), strings.TrimSpace(in.CreatedBy),
	).Scan(
		&cred.ID, &cred.OrgID, &cred.SpaceID, &cred.Slug, &cred.Name, &cred.Kind,
		&cred.AllowedDomains, &rawMeta, &cred.CreatedBy, &cred.CreatedAt, &cred.UpdatedAt,
	)
	if err != nil {
		return Credential{}, fmt.Errorf("workflows: insert credential: %w", err)
	}
	if cred.AllowedDomains == nil {
		cred.AllowedDomains = []string{}
	}
	cred.OAuthMeta = json.RawMessage(rawMeta)
	return cred, nil
}

// ListCredentials returns credential metadata for an org (and optional space), NEVER returning secrets.
func (s *Service) ListCredentials(ctx context.Context, orgID, spaceID, spaceSlug string) ([]Credential, error) {
	if s == nil || s.pool == nil {
		return []Credential{}, nil
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if spaceID != "" || strings.TrimSpace(spaceSlug) != "" {
		resolvedOrg, resolvedSpace, _, err := s.resolveOrgAndSpace(ctx, orgID, spaceID, spaceSlug)
		if err != nil {
			return nil, err
		}
		orgID = resolvedOrg
		spaceID = resolvedSpace
	} else if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}

	var (
		rows pgx.Rows
		err  error
	)
	if spaceID != "" {
		rows, err = s.pool.Query(ctx, `
			SELECT
				id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
				allowed_domains, oauth_meta_json, created_by, created_at, updated_at
			FROM workflow_credentials
			WHERE org_id = $1::uuid AND (space_id = $2::uuid OR space_id IS NULL)
			ORDER BY created_at DESC
		`, orgID, spaceID)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT
				id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
				allowed_domains, oauth_meta_json, created_by, created_at, updated_at
			FROM workflow_credentials
			WHERE org_id = $1::uuid
			ORDER BY created_at DESC
		`, orgID)
	}
	if err != nil {
		return nil, fmt.Errorf("workflows: list credentials: %w", err)
	}
	defer rows.Close()

	items := make([]Credential, 0)
	for rows.Next() {
		var c Credential
		var rawMeta []byte
		if err := rows.Scan(
			&c.ID, &c.OrgID, &c.SpaceID, &c.Slug, &c.Name, &c.Kind,
			&c.AllowedDomains, &rawMeta, &c.CreatedBy, &c.CreatedAt, &c.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("workflows: scan credential: %w", err)
		}
		if c.AllowedDomains == nil {
			c.AllowedDomains = []string{}
		}
		c.OAuthMeta = json.RawMessage(rawMeta)
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("workflows: iterate credentials: %w", err)
	}
	return items, nil
}

// DeleteCredential deletes a workflow credential scoped to orgID.
func (s *Service) DeleteCredential(ctx context.Context, orgID, credentialID string) error {
	if s == nil || s.pool == nil {
		return fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	credentialID = strings.TrimSpace(credentialID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if _, err := uuid.Parse(credentialID); err != nil {
		return fmt.Errorf("%w: invalid credential_id %q", ErrInvalidInput, credentialID)
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM workflow_credentials
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, credentialID, orgID)
	if err != nil {
		return fmt.Errorf("workflows: delete credential: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ResolveCredentialForDomain loads and decrypts a credential by ID or slug within orgID/spaceID,
// strictly enforcing allowed_domains against targetURL before returning plaintext material.
func (s *Service) ResolveCredentialForDomain(
	ctx context.Context,
	orgID, spaceID, credentialRef, targetURL string,
) (*ResolvedCredential, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	credentialRef = strings.TrimSpace(credentialRef)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if credentialRef == "" {
		return nil, fmt.Errorf("%w: credential reference is required", ErrInvalidInput)
	}

	var (
		cred      Credential
		secretEnc string
		rawMeta   []byte
		err       error
	)
	if _, parseErr := uuid.Parse(credentialRef); parseErr == nil {
		err = s.pool.QueryRow(ctx, `
			SELECT
				id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
				secret_enc, allowed_domains, oauth_meta_json, created_by, created_at, updated_at
			FROM workflow_credentials
			WHERE id = $1::uuid AND org_id = $2::uuid
			  AND (space_id IS NULL OR space_id::text = $3)
		`, credentialRef, orgID, spaceID).Scan(
			&cred.ID, &cred.OrgID, &cred.SpaceID, &cred.Slug, &cred.Name, &cred.Kind,
			&secretEnc, &cred.AllowedDomains, &rawMeta, &cred.CreatedBy, &cred.CreatedAt, &cred.UpdatedAt,
		)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT
				id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
				secret_enc, allowed_domains, oauth_meta_json, created_by, created_at, updated_at
			FROM workflow_credentials
			WHERE org_id = $1::uuid AND slug = $2
			  AND (space_id IS NULL OR space_id::text = $3)
			ORDER BY (space_id IS NOT NULL) DESC
			LIMIT 1
		`, orgID, strings.ToLower(credentialRef), spaceID).Scan(
			&cred.ID, &cred.OrgID, &cred.SpaceID, &cred.Slug, &cred.Name, &cred.Kind,
			&secretEnc, &cred.AllowedDomains, &rawMeta, &cred.CreatedBy, &cred.CreatedAt, &cred.UpdatedAt,
		)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("workflows: lookup credential: %w", err)
	}
	if cred.AllowedDomains == nil {
		cred.AllowedDomains = []string{}
	}
	cred.OAuthMeta = json.RawMessage(rawMeta)

	// Enforce allowed_domains BEFORE decrypting secret material.
	if err := ValidateCredentialDomain(cred.AllowedDomains, targetURL); err != nil {
		return nil, err
	}

	plainBytes, err := s.decryptCredentialSecret(cred.ID, secretEnc)
	if err != nil {
		return nil, fmt.Errorf("workflows: decrypt credential secret: %w", err)
	}

	resolved := &ResolvedCredential{
		Credential: cred,
		Secret:     make(map[string]any),
		RawSecret:  string(plainBytes),
	}
	var parsedMap map[string]any
	if err := json.Unmarshal(plainBytes, &parsedMap); err == nil && parsedMap != nil {
		resolved.Secret = parsedMap
	} else {
		var parsedStr string
		if err := json.Unmarshal(plainBytes, &parsedStr); err == nil {
			resolved.RawSecret = parsedStr
			resolved.Secret["token"] = parsedStr
		}
	}
	return resolved, nil
}

func slugifyCredentialName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	var sb strings.Builder
	lastDash := false
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			lastDash = false
		} else if !lastDash && sb.Len() > 0 {
			sb.WriteByte('-')
			lastDash = true
		}
		if sb.Len() >= 48 {
			break
		}
	}
	out := strings.Trim(sb.String(), "-")
	if out == "" {
		out = "cred-" + uuid.NewString()[:8]
	}
	return out
}
