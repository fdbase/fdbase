package devstudio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

// --- Skills ---

// InstallSkillInput defines parameters for installing/updating a SKILL.md document.
type InstallSkillInput struct {
	OrgID       string `json:"org_id"`
	SpaceID     string `json:"space_id,omitempty"`
	Slug        string `json:"slug"`
	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
	Version     string `json:"version,omitempty"`
	SourcePath  string `json:"source_path,omitempty"`
	Content     string `json:"content"`
	ContentMD   string `json:"content_md,omitempty"`
	Enabled     *bool  `json:"enabled,omitempty"`
}

// ListSkillsFilter filters skills listed via ListSkills.
type ListSkillsFilter struct {
	OrgID       string
	SpaceID     string
	EnabledOnly bool
	Limit       int
}

// InstallSkill runs mandatory static security scanning (`ext/manifest.ScanSkillMarkdown`)
// on the SKILL.md content before persisting it. Any malicious social-engineering command,
// credential exfiltration, obfuscated execution, or prompt injection is rejected with ErrMaliciousSkill.
func (s *Service) InstallSkill(ctx context.Context, in InstallSkillInput) (*Skill, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	skillContent := in.Content
	if strings.TrimSpace(skillContent) == "" && strings.TrimSpace(in.ContentMD) != "" {
		skillContent = in.ContentMD
	}
	if strings.TrimSpace(skillContent) == "" {
		return nil, fmt.Errorf("%w: skill content is required", ErrInvalidInput)
	}

	// Mandatory static security gate before touching the database.
	report := manifest.ScanSkillMarkdown(skillContent)
	if !report.Safe {
		return nil, &MaliciousSkillError{Report: report}
	}

	reportJSON, err := json.Marshal(report)
	if err != nil {
		return nil, fmt.Errorf("devstudio: marshal skill scan report: %w", err)
	}

	fm, _ := manifest.ParseSkillFrontmatter(skillContent)

	name := strings.TrimSpace(in.Name)
	if name == "" || name == slug {
		if strings.TrimSpace(fm.Name) != "" {
			name = strings.TrimSpace(fm.Name)
		}
	}
	if name == "" {
		name = slug
	}
	desc := strings.TrimSpace(in.Description)
	if desc == "" && strings.TrimSpace(fm.Description) != "" {
		desc = strings.TrimSpace(fm.Description)
	}
	version := strings.TrimSpace(in.Version)
	if version == "" || version == "1.0.0" {
		if strings.TrimSpace(fm.Version) != "" {
			version = strings.TrimSpace(fm.Version)
		}
	}
	if version == "" {
		version = "1.0.0"
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	spaceArg, err := nullableUUID(in.SpaceID)
	if err != nil {
		return nil, fmt.Errorf("%w: space_id: %v", ErrInvalidInput, err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO skills (
			org_id, space_id, slug, name, description, version, source_path, content_md, scan_report_json, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9::jsonb, $10
		)
		ON CONFLICT (org_id, space_id, slug) DO UPDATE SET
			name = EXCLUDED.name,
			description = EXCLUDED.description,
			version = EXCLUDED.version,
			source_path = EXCLUDED.source_path,
			content_md = EXCLUDED.content_md,
			scan_report_json = EXCLUDED.scan_report_json,
			enabled = EXCLUDED.enabled,
			updated_at = now()
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, description,
			version, source_path, content_md, scan_report_json, enabled, created_at, updated_at
	`, orgID, spaceArg, slug, name, desc, version,
		strings.TrimSpace(in.SourcePath), skillContent, string(reportJSON), enabled)

	skill, err := scanSkill(row)
	if err != nil {
		return nil, mapPGError(err, "skill")
	}

	s.emitEvent(ctx, "ext.dev-studio.skill.installed", orgID, skill.SpaceID,
		fmt.Sprintf("fdb://org/ext:dev-studio/skill/%s", skill.Slug),
		map[string]any{"skill_id": skill.ID, "slug": skill.Slug, "version": skill.Version})

	return skill, nil
}

// ListSkills returns installed skills matching filter. Always returns a non-nil slice.
func (s *Service) ListSkills(ctx context.Context, filter ListSkillsFilter) ([]Skill, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 4)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		args = append(args, spaceID)
		conds = append(conds, fmt.Sprintf("(space_id = $%d::uuid OR space_id IS NULL)", len(args)))
	}
	if filter.EnabledOnly {
		conds = append(conds, "enabled = true")
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, description,
			version, source_path, content_md, scan_report_json, enabled, created_at, updated_at
		FROM skills
		WHERE %s
		ORDER BY updated_at DESC, created_at DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list skills: %w", err)
	}
	defer rows.Close()

	out := make([]Skill, 0)
	for rows.Next() {
		sk, err := scanSkill(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan skill: %w", err)
		}
		out = append(out, *sk)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate skills: %w", err)
	}
	return out, nil
}

// UpdateSkillInput defines mutable fields for updating an installed SKILL.md document.
// Accepts `content_md` as an alias for `content` for POST/PATCH symmetry.
type UpdateSkillInput struct {
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Version     *string `json:"version,omitempty"`
	SourcePath  *string `json:"source_path,omitempty"`
	Content     *string `json:"content,omitempty"`
	ContentMD   *string `json:"content_md,omitempty"`
	Enabled     *bool   `json:"enabled,omitempty"`
}

// UpdateSkill patches an installed skill scoped to orgID. Whenever `Content` is updated,
// mandatory static security scanning (`manifest.ScanSkillMarkdown`) runs before persisting.
func (s *Service) UpdateSkill(ctx context.Context, orgID, skillID string, in UpdateSkillInput) (*Skill, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	skillID = strings.TrimSpace(skillID)
	if _, err := uuid.Parse(skillID); err != nil {
		return nil, fmt.Errorf("%w: valid skill_id is required", ErrInvalidInput)
	}

	cur, err := scanSkill(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, description,
			version, source_path, content_md, scan_report_json, enabled, created_at, updated_at
		FROM skills
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, skillID, orgID))
	if err != nil {
		return nil, mapPGError(err, "skill")
	}

	name := cur.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return nil, fmt.Errorf("%w: skill name cannot be empty", ErrInvalidInput)
		}
	}
	desc := cur.Description
	if in.Description != nil {
		desc = strings.TrimSpace(*in.Description)
	}
	version := cur.Version
	if in.Version != nil {
		version = strings.TrimSpace(*in.Version)
		if version == "" {
			version = "1.0.0"
		}
	}
	sourcePath := cur.SourcePath
	if in.SourcePath != nil {
		sourcePath = strings.TrimSpace(*in.SourcePath)
	}
	content := cur.ContentMD
	report := cur.ScanReport
	newContent := in.Content
	if (newContent == nil || strings.TrimSpace(*newContent) == "") && in.ContentMD != nil {
		newContent = in.ContentMD
	}
	if newContent != nil {
		if strings.TrimSpace(*newContent) == "" {
			return nil, fmt.Errorf("%w: skill content cannot be empty", ErrInvalidInput)
		}
		report = manifest.ScanSkillMarkdown(*newContent)
		if !report.Safe {
			return nil, &MaliciousSkillError{Report: report}
		}
		content = *newContent
		fm, _ := manifest.ParseSkillFrontmatter(content)
		if in.Name == nil && (name == "" || name == cur.Slug) && strings.TrimSpace(fm.Name) != "" {
			name = strings.TrimSpace(fm.Name)
		}
		if in.Description == nil && desc == "" && strings.TrimSpace(fm.Description) != "" {
			desc = strings.TrimSpace(fm.Description)
		}
		if in.Version == nil && strings.TrimSpace(fm.Version) != "" {
			version = strings.TrimSpace(fm.Version)
		}
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	reportJSON, err := json.Marshal(report)
	if err != nil {
		return nil, fmt.Errorf("devstudio: marshal skill scan report: %w", err)
	}

	updated, err := scanSkill(s.pool.QueryRow(ctx, `
		UPDATE skills
		SET name = $3,
		    description = $4,
		    version = $5,
		    source_path = $6,
		    content_md = $7,
		    scan_report_json = $8::jsonb,
		    enabled = $9,
		    updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, description,
			version, source_path, content_md, scan_report_json, enabled, created_at, updated_at
	`, skillID, orgID, name, desc, version, sourcePath, content, string(reportJSON), enabled))
	if err != nil {
		return nil, mapPGError(err, "skill")
	}
	return updated, nil
}

// DeleteSkill deletes an installed skill owned by orgID.
func (s *Service) DeleteSkill(ctx context.Context, orgID, skillID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	skillID = strings.TrimSpace(skillID)
	if _, err := uuid.Parse(skillID); err != nil {
		return fmt.Errorf("%w: valid skill_id is required", ErrInvalidInput)
	}

	tag, err := s.pool.Exec(ctx, `DELETE FROM skills WHERE id = $1::uuid AND org_id = $2::uuid`, skillID, orgID)
	if err != nil {
		return fmt.Errorf("devstudio: delete skill: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// --- MCP Servers ---

// RegisterMCPServerInput defines parameters for registering an external MCP server.
type RegisterMCPServerInput struct {
	OrgID       string         `json:"org_id"`
	SpaceID     string         `json:"space_id,omitempty"`
	Slug        string         `json:"slug"`
	Name        string         `json:"name,omitempty"`
	Transport   string         `json:"transport,omitempty"` // streamable_http | stdio
	EndpointURL string         `json:"endpoint_url"`
	AuthConfig  map[string]any `json:"auth_config,omitempty"`
	Exposure    string         `json:"exposure,omitempty"` // deferred | eager
	Enabled     *bool          `json:"enabled,omitempty"`
}

// ListMCPServersFilter filters registered MCP servers.
type ListMCPServersFilter struct {
	OrgID       string
	SpaceID     string
	Exposure    string // deferred | eager
	EnabledOnly bool
	Limit       int
}

// RegisterMCPServer registers an external MCP server with encrypted `auth_config_enc`
// and configurable `deferred|eager` exposure policy.
func (s *Service) RegisterMCPServer(ctx context.Context, in RegisterMCPServerInput) (*MCPServer, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	transport := strings.TrimSpace(in.Transport)
	if transport == "" {
		transport = MCPTransportStreamableHTTP
	}
	if transport != MCPTransportStreamableHTTP && transport != MCPTransportStdio {
		return nil, fmt.Errorf("%w: unsupported MCP transport %q", ErrInvalidInput, transport)
	}

	exposure := strings.TrimSpace(in.Exposure)
	if exposure == "" {
		exposure = MCPExposureDeferred
	}
	if exposure != MCPExposureDeferred && exposure != MCPExposureEager {
		return nil, fmt.Errorf("%w: unsupported MCP exposure %q (must be deferred or eager)", ErrInvalidInput, exposure)
	}

	endpointURL := strings.TrimSpace(in.EndpointURL)
	if transport == MCPTransportStreamableHTTP {
		u, err := url.Parse(endpointURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("%w: streamable_http MCP server requires a valid http(s) endpoint_url", ErrInvalidInput)
		}
	} else if endpointURL == "" {
		return nil, fmt.Errorf("%w: endpoint_url (command) is required", ErrInvalidInput)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	spaceArg, err := nullableUUID(in.SpaceID)
	if err != nil {
		return nil, fmt.Errorf("%w: space_id: %v", ErrInvalidInput, err)
	}

	serverID := uuid.NewString()
	var authConfigEnc string
	if len(in.AuthConfig) > 0 {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		rawAuth, err := json.Marshal(in.AuthConfig)
		if err != nil {
			return nil, fmt.Errorf("%w: marshal auth_config: %v", ErrInvalidInput, err)
		}
		authConfigEnc, err = s.vault.EncryptSecret(rawAuth, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc"))
		if err != nil {
			return nil, fmt.Errorf("devstudio: encrypt mcp auth_config: %w", err)
		}
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO mcp_servers (
			id, org_id, space_id, slug, name, transport, endpoint_url, auth_config_enc, exposure, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10
		)
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
	`, serverID, orgID, spaceArg, slug, name, transport, endpointURL, authConfigEnc, exposure, enabled)

	srv, err := scanMCPServer(row)
	if err != nil {
		return nil, mapPGError(err, "mcp_server")
	}
	return srv, nil
}

// ListMCPServers lists registered MCP servers, optionally filtered by exposure (`deferred|eager`).
func (s *Service) ListMCPServers(ctx context.Context, filter ListMCPServersFilter) ([]MCPServer, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 5)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		args = append(args, spaceID)
		conds = append(conds, fmt.Sprintf("(space_id = $%d::uuid OR space_id IS NULL)", len(args)))
	}
	if exp := strings.TrimSpace(filter.Exposure); exp != "" {
		if exp != MCPExposureDeferred && exp != MCPExposureEager {
			return nil, fmt.Errorf("%w: unsupported exposure filter %q", ErrInvalidInput, exp)
		}
		args = append(args, exp)
		conds = append(conds, fmt.Sprintf("exposure = $%d", len(args)))
	}
	if filter.EnabledOnly {
		conds = append(conds, "enabled = true")
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE %s
		ORDER BY exposure DESC, updated_at DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list mcp_servers: %w", err)
	}
	defer rows.Close()

	out := make([]MCPServer, 0)
	for rows.Next() {
		srv, err := scanMCPServer(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan mcp_server: %w", err)
		}
		out = append(out, *srv)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate mcp_servers: %w", err)
	}
	return out, nil
}

// UpdateMCPServerInput defines mutable fields for updating a registered MCP server.
// Accepts `auth_token` as a convenience alias merged into `AuthConfig["token"]` for POST/PATCH symmetry.
type UpdateMCPServerInput struct {
	Name        *string        `json:"name,omitempty"`
	Transport   *string        `json:"transport,omitempty"`
	EndpointURL *string        `json:"endpoint_url,omitempty"`
	AuthConfig  map[string]any `json:"auth_config,omitempty"`
	AuthToken   *string        `json:"auth_token,omitempty"`
	Exposure    *string        `json:"exposure,omitempty"`
	Enabled     *bool          `json:"enabled,omitempty"`
}

// UpdateMCPServer updates a registered MCP server owned by orgID.
func (s *Service) UpdateMCPServer(ctx context.Context, orgID, serverID string, in UpdateMCPServerInput) (*MCPServer, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return nil, fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}

	var cur MCPServer
	var curAuthEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, serverID, orgID).Scan(
		&cur.ID, &cur.OrgID, &cur.SpaceID, &cur.Slug, &cur.Name,
		&cur.Transport, &cur.EndpointURL, &curAuthEnc, &cur.Exposure, &cur.Enabled, &cur.CreatedAt, &cur.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "mcp_server")
	}

	name := cur.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return nil, fmt.Errorf("%w: mcp server name cannot be empty", ErrInvalidInput)
		}
	}
	transport := cur.Transport
	if in.Transport != nil {
		transport = strings.TrimSpace(*in.Transport)
		if transport != MCPTransportStreamableHTTP && transport != MCPTransportStdio {
			return nil, fmt.Errorf("%w: unsupported MCP transport %q", ErrInvalidInput, transport)
		}
	}
	endpointURL := cur.EndpointURL
	if in.EndpointURL != nil {
		endpointURL = strings.TrimSpace(*in.EndpointURL)
	}
	if transport == MCPTransportStreamableHTTP {
		u, err := url.Parse(endpointURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("%w: streamable_http MCP server requires a valid http(s) endpoint_url", ErrInvalidInput)
		}
	} else if endpointURL == "" {
		return nil, fmt.Errorf("%w: endpoint_url (command) is required", ErrInvalidInput)
	}

	exposure := cur.Exposure
	if in.Exposure != nil {
		exposure = strings.TrimSpace(*in.Exposure)
		if exposure != MCPExposureDeferred && exposure != MCPExposureEager {
			return nil, fmt.Errorf("%w: unsupported MCP exposure %q", ErrInvalidInput, exposure)
		}
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	authConfigEnc := curAuthEnc
	if in.AuthConfig != nil || in.AuthToken != nil {
		mergedAuth := make(map[string]any)
		if in.AuthConfig != nil {
			for k, v := range in.AuthConfig {
				mergedAuth[k] = v
			}
		} else if curAuthEnc != "" && s.vault != nil {
			// Preserve existing auth_config keys when only patching auth_token.
			if plain, decErr := s.vault.DecryptSecret(curAuthEnc, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc")); decErr == nil {
				_ = json.Unmarshal(plain, &mergedAuth)
			}
		}
		if in.AuthToken != nil {
			tok := strings.TrimSpace(*in.AuthToken)
			if tok != "" {
				mergedAuth["token"] = tok
			} else {
				delete(mergedAuth, "token")
			}
		}

		if len(mergedAuth) == 0 {
			authConfigEnc = ""
		} else {
			if s.vault == nil {
				return nil, ErrVaultRequired
			}
			rawAuth, err := json.Marshal(mergedAuth)
			if err != nil {
				return nil, fmt.Errorf("%w: marshal auth_config: %v", ErrInvalidInput, err)
			}
			authConfigEnc, err = s.vault.EncryptSecret(rawAuth, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc"))
			if err != nil {
				return nil, fmt.Errorf("devstudio: encrypt mcp auth_config: %w", err)
			}
		}
	}

	srv, err := scanMCPServer(s.pool.QueryRow(ctx, `
		UPDATE mcp_servers
		SET name = $3,
		    transport = $4,
		    endpoint_url = $5,
		    auth_config_enc = $6,
		    exposure = $7,
		    enabled = $8,
		    updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
	`, serverID, orgID, name, transport, endpointURL, authConfigEnc, exposure, enabled))
	if err != nil {
		return nil, mapPGError(err, "mcp_server")
	}
	invalidateMCPToolsCache(serverID)
	return srv, nil
}

// DeleteMCPServer deletes a registered MCP server owned by orgID.
func (s *Service) DeleteMCPServer(ctx context.Context, orgID, serverID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}

	tag, err := s.pool.Exec(ctx, `DELETE FROM mcp_servers WHERE id = $1::uuid AND org_id = $2::uuid`, serverID, orgID)
	if err != nil {
		return fmt.Errorf("devstudio: delete mcp_server: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	invalidateMCPToolsCache(serverID)
	return nil
}

const mcpToolsCacheTTL = 60 * time.Second

type mcpToolsCacheEntry struct {
	tools     []MCPToolSummary
	expiresAt time.Time
}

var mcpToolsCache sync.Map // map[serverID]mcpToolsCacheEntry

func invalidateMCPToolsCache(serverID string) {
	if id := strings.TrimSpace(serverID); id != "" {
		mcpToolsCache.Delete(id)
	}
}

// MCPToolCallResult holds the normalized output returned by an external MCP server's `tools/call`.
type MCPToolCallResult struct {
	Content   string         `json:"content"`
	IsError   bool           `json:"is_error,omitempty"`
	RawResult map[string]any `json:"raw_result,omitempty"`
}

func (s *Service) decryptMCPAuthHeaders(serverID, authEnc string) map[string]string {
	authHeaders := make(map[string]string)
	if authEnc == "" || s.vault == nil {
		return authHeaders
	}
	plain, decErr := s.vault.DecryptSecret(authEnc, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc"))
	if decErr != nil {
		return authHeaders
	}
	var authCfg map[string]any
	if json.Unmarshal(plain, &authCfg) != nil {
		return authHeaders
	}
	if tok, ok := authCfg["bearer_token"].(string); ok && strings.TrimSpace(tok) != "" {
		authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(tok)
	} else if tok, ok := authCfg["token"].(string); ok && strings.TrimSpace(tok) != "" {
		authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(tok)
	} else if key, ok := authCfg["api_key"].(string); ok && strings.TrimSpace(key) != "" {
		authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(key)
	}
	if hdrs, ok := authCfg["headers"].(map[string]any); ok {
		for k, v := range hdrs {
			if ks := strings.TrimSpace(k); ks != "" {
				authHeaders[ks] = fmt.Sprint(v)
			}
		}
	}
	return authHeaders
}

// ListMCPServerTools returns cached (60s TTL) or freshly discovered JSON-RPC tools for a registered
// streamable_http MCP server. Unreachable servers return an empty slice and error without blocking
// subsequent callers indefinitely.
func (s *Service) ListMCPServerTools(ctx context.Context, orgID, serverID string) ([]MCPToolSummary, error) {
	serverID = strings.TrimSpace(serverID)
	if serverID == "" {
		return nil, fmt.Errorf("%w: server_id is required", ErrInvalidInput)
	}
	if cached, ok := mcpToolsCache.Load(serverID); ok {
		entry := cached.(mcpToolsCacheEntry)
		if time.Now().Before(entry.expiresAt) {
			cp := make([]MCPToolSummary, len(entry.tools))
			copy(cp, entry.tools)
			return cp, nil
		}
	}
	probe, err := s.ProbeMCPServer(ctx, orgID, serverID)
	if err != nil {
		return nil, err
	}
	if !probe.OK {
		// Cache empty failure briefly (15s) to avoid hammering dead external endpoints on every turn.
		mcpToolsCache.Store(serverID, mcpToolsCacheEntry{
			tools:     []MCPToolSummary{},
			expiresAt: time.Now().Add(15 * time.Second),
		})
		return []MCPToolSummary{}, fmt.Errorf("mcp server %s unreachable: %s", probe.Slug, probe.Message)
	}
	tools := probe.Tools
	if tools == nil {
		tools = []MCPToolSummary{}
	}
	mcpToolsCache.Store(serverID, mcpToolsCacheEntry{
		tools:     append([]MCPToolSummary(nil), tools...),
		expiresAt: time.Now().Add(mcpToolsCacheTTL),
	})
	return tools, nil
}

// CallMCPTool executes a JSON-RPC 2.0 `initialize` + `tools/call` against an enabled streamable_http
// MCP server owned by orgID, decrypting its Vault-protected auth headers on demand.
func (s *Service) CallMCPTool(ctx context.Context, orgID, serverID, toolName string, arguments map[string]any) (*MCPToolCallResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return nil, fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}
	toolName = strings.TrimSpace(toolName)
	if toolName == "" {
		return nil, fmt.Errorf("%w: tool_name is required", ErrInvalidInput)
	}

	var srv MCPServer
	var authEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, serverID, orgID).Scan(
		&srv.ID, &srv.OrgID, &srv.SpaceID, &srv.Slug, &srv.Name,
		&srv.Transport, &srv.EndpointURL, &authEnc, &srv.Exposure, &srv.Enabled, &srv.CreatedAt, &srv.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "mcp_server")
	}
	if !srv.Enabled {
		return nil, fmt.Errorf("%w: mcp server %q is disabled", ErrInvalidInput, srv.Slug)
	}
	if srv.Transport != MCPTransportStreamableHTTP {
		return nil, fmt.Errorf("%w: live tool invocation only supports streamable_http transport (got %q)", ErrInvalidInput, srv.Transport)
	}

	authHeaders := s.decryptMCPAuthHeaders(srv.ID, authEnc)
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 15 * time.Second}

	initPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{},
			"clientInfo": map[string]any{
				"name":    "fdbase",
				"version": "1.0.0",
			},
		},
	}
	_, sessionID, err := callMCPJSONRPC(callCtx, client, srv.EndpointURL, authHeaders, "", initPayload)
	if err != nil {
		return nil, fmt.Errorf("mcp %s initialize: %w", srv.Slug, err)
	}

	if arguments == nil {
		arguments = map[string]any{}
	}
	callPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": arguments,
		},
	}
	rawRes, _, err := callMCPJSONRPC(callCtx, client, srv.EndpointURL, authHeaders, sessionID, callPayload)
	if err != nil {
		return nil, fmt.Errorf("mcp %s tools/call(%s): %w", srv.Slug, toolName, err)
	}

	isErr, _ := rawRes["isError"].(bool)
	var textParts []string
	if blocks, ok := rawRes["content"].([]any); ok {
		for _, blk := range blocks {
			bm, ok := blk.(map[string]any)
			if !ok {
				continue
			}
			if txt, ok := bm["text"].(string); ok && strings.TrimSpace(txt) != "" {
				textParts = append(textParts, txt)
			}
		}
	}
	content := strings.Join(textParts, "\n")
	if strings.TrimSpace(content) == "" {
		if encoded, mErr := json.Marshal(rawRes); mErr == nil {
			content = string(encoded)
		}
	}
	return &MCPToolCallResult{
		Content:   content,
		IsError:   isErr,
		RawResult: rawRes,
	}, nil
}

// ProbeMCPServer executes a live JSON-RPC 2.0 `initialize` + `tools/list` probe against
// a streamable_http MCP server (handling both JSON and SSE responses), or returns a graceful
// capability report for stdio MCP servers.
func (s *Service) ProbeMCPServer(ctx context.Context, orgID, serverID string) (*MCPProbeResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return nil, fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}

	var srv MCPServer
	var authEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, serverID, orgID).Scan(
		&srv.ID, &srv.OrgID, &srv.SpaceID, &srv.Slug, &srv.Name,
		&srv.Transport, &srv.EndpointURL, &authEnc, &srv.Exposure, &srv.Enabled, &srv.CreatedAt, &srv.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "mcp_server")
	}

	started := time.Now()
	result := &MCPProbeResult{
		ServerID:  srv.ID,
		Slug:      srv.Slug,
		Transport: srv.Transport,
		Tools:     make([]MCPToolSummary, 0),
		CheckedAt: time.Now().UTC(),
	}

	if srv.Transport == MCPTransportStdio {
		result.OK = true
		result.Message = "stdio transport launches on demand inside agent sessions; endpoint command verified non-empty"
		result.LatencyMS = time.Since(started).Milliseconds()
		return result, nil
	}

	authHeaders := make(map[string]string)
	if authEnc != "" && s.vault != nil {
		if plain, decErr := s.vault.DecryptSecret(authEnc, crypto.RowAAD("mcp_servers", srv.ID, "auth_config_enc")); decErr == nil {
			var authCfg map[string]any
			if json.Unmarshal(plain, &authCfg) == nil {
				if tok, ok := authCfg["bearer_token"].(string); ok && strings.TrimSpace(tok) != "" {
					authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(tok)
				} else if tok, ok := authCfg["token"].(string); ok && strings.TrimSpace(tok) != "" {
					authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(tok)
				} else if key, ok := authCfg["api_key"].(string); ok && strings.TrimSpace(key) != "" {
					authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(key)
				}
				if hdrs, ok := authCfg["headers"].(map[string]any); ok {
					for k, v := range hdrs {
						if ks := strings.TrimSpace(k); ks != "" {
							authHeaders[ks] = fmt.Sprint(v)
						}
					}
				}
			}
		}
	}

	probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 8 * time.Second}

	// 1. JSON-RPC initialize
	initPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{},
			"clientInfo": map[string]any{
				"name":    "fdbase",
				"version": "1.0.0",
			},
		},
	}
	initRes, sessionID, err := callMCPJSONRPC(probeCtx, client, srv.EndpointURL, authHeaders, "", initPayload)
	if err != nil {
		result.OK = false
		result.Message = fmt.Sprintf("initialize failed: %v", err)
		result.LatencyMS = time.Since(started).Milliseconds()
		return result, nil
	}
	if pv, ok := initRes["protocolVersion"].(string); ok {
		result.ProtocolVersion = pv
	}
	if si, ok := initRes["serverInfo"].(map[string]any); ok {
		if sn, ok := si["name"].(string); ok {
			result.ServerName = sn
		}
		if sv, ok := si["version"].(string); ok {
			result.ServerVersion = sv
		}
	}

	// 2. JSON-RPC tools/list
	toolsPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
		"params":  map[string]any{},
	}
	toolsRes, _, err := callMCPJSONRPC(probeCtx, client, srv.EndpointURL, authHeaders, sessionID, toolsPayload)
	if err != nil {
		result.OK = true // initialize succeeded even if tools/list unsupported or empty
		result.Message = fmt.Sprintf("initialized (%s); tools/list warning: %v", result.ServerName, err)
		result.LatencyMS = time.Since(started).Milliseconds()
		return result, nil
	}

	if rawTools, ok := toolsRes["tools"].([]any); ok {
		for _, item := range rawTools {
			tm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			ts := MCPToolSummary{
				Name: strings.TrimSpace(fmt.Sprint(tm["name"])),
			}
			if d, ok := tm["description"].(string); ok {
				ts.Description = d
			}
			if schema, ok := tm["inputSchema"].(map[string]any); ok {
				ts.InputSchema = schema
			}
			if ts.Name != "" {
				result.Tools = append(result.Tools, ts)
			}
		}
	}

	result.OK = true
	result.Message = fmt.Sprintf("connected; discovered %d tool(s)", len(result.Tools))
	result.LatencyMS = time.Since(started).Milliseconds()
	mcpToolsCache.Store(srv.ID, mcpToolsCacheEntry{
		tools:     append([]MCPToolSummary(nil), result.Tools...),
		expiresAt: time.Now().Add(mcpToolsCacheTTL),
	})
	return result, nil
}

func callMCPJSONRPC(
	ctx context.Context,
	client *http.Client,
	endpointURL string,
	authHeaders map[string]string,
	sessionID string,
	payload map[string]any,
) (map[string]any, string, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	for k, v := range authHeaders {
		req.Header.Set(k, v)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	respSession := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))
	if respSession == "" {
		respSession = sessionID
	}

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return nil, respSession, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(rawBody))
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		return nil, respSession, fmt.Errorf("HTTP %d: %s", resp.StatusCode, snippet)
	}

	jsonPayload := extractJSONFromMCPReply(resp.Header.Get("Content-Type"), rawBody)
	if len(jsonPayload) == 0 {
		return nil, respSession, fmt.Errorf("empty JSON-RPC response body")
	}

	var envelope struct {
		Result map[string]any `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(jsonPayload, &envelope); err != nil {
		return nil, respSession, fmt.Errorf("decode JSON-RPC response: %w", err)
	}
	if envelope.Error != nil {
		return nil, respSession, fmt.Errorf("JSON-RPC error %d: %s", envelope.Error.Code, envelope.Error.Message)
	}
	if envelope.Result == nil {
		return map[string]any{}, respSession, nil
	}
	return envelope.Result, respSession, nil
}

func extractJSONFromMCPReply(contentType string, raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		scanner := bufio.NewScanner(bytes.NewReader(trimmed))
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if strings.HasPrefix(line, "data:") {
				data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
				if strings.HasPrefix(data, "{") && json.Valid([]byte(data)) {
					return []byte(data)
				}
			}
		}
	}
	return trimmed
}

// --- Read-Only External ERP Connectors ---

// RegisterERPConnectorInput defines parameters for creating a read-only external ERP connector.
type RegisterERPConnectorInput struct {
	OrgID         string   `json:"org_id"`
	Slug          string   `json:"slug"`
	Name          string   `json:"name,omitempty"`
	Driver        string   `json:"driver,omitempty"` // postgres | mysql
	DSN           string   `json:"dsn"`
	AllowedTables []string `json:"allowed_tables"`
	RowLimit      int      `json:"row_limit,omitempty"`
	TimeoutMS     int      `json:"timeout_ms,omitempty"`
	Enabled       *bool    `json:"enabled,omitempty"`
}

// RegisterERPConnector stores an encrypted external database connector with strict table whitelist.
func (s *Service) RegisterERPConnector(ctx context.Context, in RegisterERPConnectorInput) (*ERPConnector, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	driver := strings.ToLower(strings.TrimSpace(in.Driver))
	if driver == "" {
		driver = ERPDriverPostgres
	}
	if driver != ERPDriverPostgres {
		return nil, fmt.Errorf("%w: only PostgreSQL ('postgres') ERP connectors are supported (got %q)", ErrUnsupportedDriver, driver)
	}

	dsn := strings.TrimSpace(in.DSN)
	if dsn == "" {
		return nil, fmt.Errorf("%w: dsn is required", ErrInvalidInput)
	}
	if err := s.validateExternalERPDSN(dsn); err != nil {
		return nil, err
	}

	allowed, err := normalizeAllowedTables(in.AllowedTables)
	if err != nil {
		return nil, err
	}
	if len(allowed) == 0 {
		return nil, fmt.Errorf("%w: allowed_tables must contain at least one whitelisted table", ErrInvalidInput)
	}

	rowLimit := in.RowLimit
	if rowLimit <= 0 {
		rowLimit = DefaultERPRowLimit
	}
	if rowLimit > MaxERPRowLimit {
		rowLimit = MaxERPRowLimit
	}

	timeoutMS := in.TimeoutMS
	if timeoutMS <= 0 {
		timeoutMS = DefaultERPTimeout
	}
	if timeoutMS < MinERPTimeout {
		timeoutMS = MinERPTimeout
	}
	if timeoutMS > MaxERPTimeout {
		timeoutMS = MaxERPTimeout
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	connID := uuid.NewString()
	dsnEnc, err := s.vault.EncryptSecret([]byte(dsn), crypto.RowAAD("external_db_connectors", connID, "dsn_enc"))
	if err != nil {
		return nil, fmt.Errorf("devstudio: encrypt erp dsn: %w", err)
	}

	allowedJSON, err := json.Marshal(allowed)
	if err != nil {
		return nil, fmt.Errorf("devstudio: marshal allowed_tables: %w", err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO external_db_connectors (
			id, org_id, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8, $9, $10
		)
		RETURNING id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
	`, connID, orgID, slug, name, driver, dsnEnc, string(allowedJSON), rowLimit, timeoutMS, enabled)

	conn, err := scanERPConnector(row)
	if err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	return conn, nil
}

// ListERPConnectors lists registered read-only ERP connectors for an organization.
func (s *Service) ListERPConnectors(ctx context.Context, orgID string) ([]ERPConnector, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	args := make([]any, 0, 1)
	where := "1=1"
	if trimmed := strings.TrimSpace(orgID); trimmed != "" {
		args = append(args, trimmed)
		where = "org_id = $1::uuid"
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
		FROM external_db_connectors
		WHERE `+where+`
		ORDER BY updated_at DESC, created_at DESC
		LIMIT 200
	`, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list external_db_connectors: %w", err)
	}
	defer rows.Close()

	out := make([]ERPConnector, 0)
	for rows.Next() {
		conn, err := scanERPConnector(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan external_db_connector: %w", err)
		}
		out = append(out, *conn)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate external_db_connectors: %w", err)
	}
	return out, nil
}

// UpdateERPConnectorInput defines mutable fields for updating a read-only external ERP connector.
type UpdateERPConnectorInput struct {
	Name          *string   `json:"name,omitempty"`
	DSN           *string   `json:"dsn,omitempty"`
	AllowedTables *[]string `json:"allowed_tables,omitempty"`
	RowLimit      *int      `json:"row_limit,omitempty"`
	TimeoutMS     *int      `json:"timeout_ms,omitempty"`
	Enabled       *bool     `json:"enabled,omitempty"`
}

// ERPTestResult reports the live connectivity check result for an external ERP connector.
type ERPTestResult struct {
	ConnectorID   string    `json:"connector_id"`
	Slug          string    `json:"slug"`
	Driver        string    `json:"driver"`
	OK            bool      `json:"ok"`
	LatencyMS     int64     `json:"latency_ms"`
	ServerVersion string    `json:"server_version,omitempty"`
	Error         string    `json:"error,omitempty"`
	CheckedAt     time.Time `json:"checked_at"`
}

// ERPTableColumn describes a single column on a whitelisted external ERP table.
type ERPTableColumn struct {
	Name     string `json:"name"`
	DataType string `json:"data_type"`
	Nullable bool   `json:"nullable"`
}

// ERPTableSchema describes one whitelisted external ERP table's introspected columns.
type ERPTableSchema struct {
	Table   string           `json:"table"`
	Columns []ERPTableColumn `json:"columns"`
}

// ERPSchemaResult returns column metadata for all allowed_tables on an ERP connector.
type ERPSchemaResult struct {
	ConnectorID string           `json:"connector_id"`
	Slug        string           `json:"slug"`
	Tables      []ERPTableSchema `json:"tables"`
}

// UpdateERPConnector patches an external ERP connector owned by orgID.
func (s *Service) UpdateERPConnector(ctx context.Context, orgID, connectorID string, in UpdateERPConnectorInput) (*ERPConnector, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	connectorID = strings.TrimSpace(connectorID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(connectorID); err != nil {
		return nil, fmt.Errorf("%w: valid connector_id is required", ErrInvalidInput)
	}

	var cur ERPConnector
	var curDSNEnc string
	var allowedRaw []byte
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
		FROM external_db_connectors
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, connectorID, orgID).Scan(
		&cur.ID, &cur.OrgID, &cur.Slug, &cur.Name, &cur.Driver, &curDSNEnc, &allowedRaw,
		&cur.RowLimit, &cur.TimeoutMS, &cur.Enabled, &cur.CreatedAt, &cur.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	_ = json.Unmarshal(allowedRaw, &cur.AllowedTables)

	name := cur.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	dsnEnc := curDSNEnc
	if in.DSN != nil && strings.TrimSpace(*in.DSN) != "" {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		dsn := strings.TrimSpace(*in.DSN)
		if err := s.validateExternalERPDSN(dsn); err != nil {
			return nil, err
		}
		enc, err := s.vault.EncryptSecret([]byte(dsn), crypto.RowAAD("external_db_connectors", cur.ID, "dsn_enc"))
		if err != nil {
			return nil, fmt.Errorf("devstudio: encrypt erp dsn: %w", err)
		}
		dsnEnc = enc
	}
	allowed := cur.AllowedTables
	if in.AllowedTables != nil {
		norm, err := normalizeAllowedTables(*in.AllowedTables)
		if err != nil {
			return nil, err
		}
		if len(norm) == 0 {
			return nil, fmt.Errorf("%w: allowed_tables must contain at least one table", ErrInvalidInput)
		}
		allowed = norm
	}
	allowedJSON, err := json.Marshal(allowed)
	if err != nil {
		return nil, fmt.Errorf("devstudio: marshal allowed_tables: %w", err)
	}
	rowLimit := cur.RowLimit
	if in.RowLimit != nil {
		rowLimit = *in.RowLimit
		if rowLimit <= 0 {
			rowLimit = DefaultERPRowLimit
		}
		if rowLimit > MaxERPRowLimit {
			rowLimit = MaxERPRowLimit
		}
	}
	timeoutMS := cur.TimeoutMS
	if in.TimeoutMS != nil {
		timeoutMS = *in.TimeoutMS
		if timeoutMS < MinERPTimeout {
			timeoutMS = MinERPTimeout
		}
		if timeoutMS > MaxERPTimeout {
			timeoutMS = MaxERPTimeout
		}
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	row := s.pool.QueryRow(ctx, `
		UPDATE external_db_connectors
		SET name = $3, dsn_enc = $4, allowed_tables = $5::jsonb, row_limit = $6, timeout_ms = $7, enabled = $8, updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
	`, connectorID, orgID, name, dsnEnc, string(allowedJSON), rowLimit, timeoutMS, enabled)
	return scanERPConnector(row)
}

// DeleteERPConnector deletes an external ERP connector owned by orgID.
func (s *Service) DeleteERPConnector(ctx context.Context, orgID, connectorID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM external_db_connectors WHERE id = $1::uuid AND org_id = $2::uuid`,
		strings.TrimSpace(connectorID), strings.TrimSpace(orgID))
	if err != nil {
		return fmt.Errorf("devstudio: delete external_db_connector: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// TestERPConnector opens a short-lived read-only connection and executes `SELECT version()` to verify connectivity.
func (s *Service) TestERPConnector(ctx context.Context, orgID, connectorID string) (*ERPTestResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	var id, slug, driver, dsnEnc string
	var timeoutMS int
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, driver, dsn_enc, timeout_ms
		FROM external_db_connectors
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, strings.TrimSpace(connectorID), strings.TrimSpace(orgID)).Scan(&id, &slug, &driver, &dsnEnc, &timeoutMS); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	res := &ERPTestResult{
		ConnectorID: id,
		Slug:        slug,
		Driver:      driver,
		CheckedAt:   time.Now().UTC(),
	}
	if driver != ERPDriverPostgres {
		res.Error = fmt.Sprintf("unsupported driver %q", driver)
		return res, nil
	}
	dsnBytes, err := s.vault.DecryptSecret(dsnEnc, crypto.RowAAD("external_db_connectors", id, "dsn_enc"))
	if err != nil {
		res.Error = err.Error()
		return res, nil
	}
	if err := s.validateExternalERPDSN(string(dsnBytes)); err != nil {
		res.Error = err.Error()
		return res, nil
	}
	if timeoutMS < MinERPTimeout || timeoutMS > MaxERPTimeout {
		timeoutMS = DefaultERPTimeout
	}
	start := time.Now()
	probeCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()
	pgConn, err := pgx.Connect(probeCtx, string(dsnBytes))
	if err != nil {
		res.LatencyMS = time.Since(start).Milliseconds()
		res.Error = err.Error()
		return res, nil
	}
	defer func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cCancel()
		_ = pgConn.Close(cCtx)
	}()
	var ver string
	if err := pgConn.QueryRow(probeCtx, "SELECT version()").Scan(&ver); err != nil {
		res.LatencyMS = time.Since(start).Milliseconds()
		res.Error = err.Error()
		return res, nil
	}
	res.OK = true
	res.ServerVersion = ver
	res.LatencyMS = time.Since(start).Milliseconds()
	return res, nil
}

// InspectERPSchema introspects column names and types strictly for the connector's allowed_tables whitelist.
func (s *Service) InspectERPSchema(ctx context.Context, orgID, connectorID string) (*ERPSchemaResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	var id, slug, driver, dsnEnc string
	var allowedRaw []byte
	var timeoutMS int
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, driver, dsn_enc, allowed_tables, timeout_ms
		FROM external_db_connectors
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, strings.TrimSpace(connectorID), strings.TrimSpace(orgID)).Scan(&id, &slug, &driver, &dsnEnc, &allowedRaw, &timeoutMS); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	var allowedTables []string
	_ = json.Unmarshal(allowedRaw, &allowedTables)
	if driver != ERPDriverPostgres {
		return nil, fmt.Errorf("%w: only postgres supported", ErrUnsupportedDriver)
	}
	dsnBytes, err := s.vault.DecryptSecret(dsnEnc, crypto.RowAAD("external_db_connectors", id, "dsn_enc"))
	if err != nil {
		return nil, err
	}
	if err := s.validateExternalERPDSN(string(dsnBytes)); err != nil {
		return nil, err
	}
	if timeoutMS < MinERPTimeout || timeoutMS > MaxERPTimeout {
		timeoutMS = DefaultERPTimeout
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()
	pgConn, err := pgx.Connect(qCtx, string(dsnBytes))
	if err != nil {
		return nil, fmt.Errorf("devstudio: connect external postgres: %w", err)
	}
	defer func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cCancel()
		_ = pgConn.Close(cCtx)
	}()

	tx, err := pgConn.BeginTx(qCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() {
		rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer rbCancel()
		_ = tx.Rollback(rbCtx)
	}()

	out := &ERPSchemaResult{
		ConnectorID: id,
		Slug:        slug,
		Tables:      make([]ERPTableSchema, 0, len(allowedTables)),
	}
	for _, tbl := range allowedTables {
		schemaName := "public"
		tableName := tbl
		if parts := strings.SplitN(tbl, ".", 2); len(parts) == 2 {
			schemaName = parts[0]
			tableName = parts[1]
		}
		rows, err := tx.Query(qCtx, `
			SELECT column_name, data_type, (is_nullable = 'YES')
			FROM information_schema.columns
			WHERE table_schema = $1 AND table_name = $2
			ORDER BY ordinal_position ASC
		`, schemaName, tableName)
		if err != nil {
			continue
		}
		cols := make([]ERPTableColumn, 0)
		for rows.Next() {
			var c ERPTableColumn
			if rows.Scan(&c.Name, &c.DataType, &c.Nullable) == nil {
				cols = append(cols, c)
			}
		}
		rows.Close()
		out.Tables = append(out.Tables, ERPTableSchema{
			Table:   tbl,
			Columns: cols,
		})
	}
	return out, nil
}

// ExecuteReadOnlyQuery executes a whitelisted read-only SQL query against connectorID.
// Prefer ExecuteReadOnlyQueryForOrg in HTTP handlers to enforce strict organization ownership.
func (s *Service) ExecuteReadOnlyQuery(ctx context.Context, connectorID, sqlQuery string) (*ERPQueryResult, error) {
	return s.executeReadOnlyQuery(ctx, "", connectorID, sqlQuery, false)
}

// ExecuteReadOnlyQueryForOrg enforces strict organization ownership (`org_id = orgID`),
// rejects non-PostgreSQL or self-DB targets, validates `sqlQuery` against the strict read-only
// AST/lexical whitelist, enforces `allowed_tables` + hard `LIMIT <= 200`, and runs inside
// a PostgreSQL READ ONLY transaction with `statement_timeout`.
func (s *Service) ExecuteReadOnlyQueryForOrg(ctx context.Context, orgID, connectorID, sqlQuery string) (*ERPQueryResult, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	return s.executeReadOnlyQuery(ctx, orgID, connectorID, sqlQuery, true)
}

func (s *Service) executeReadOnlyQuery(ctx context.Context, orgID, connectorID, sqlQuery string, requireOrg bool) (*ERPQueryResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	connectorID = strings.TrimSpace(connectorID)
	if connectorID == "" {
		return nil, fmt.Errorf("%w: connectorID is required", ErrInvalidInput)
	}

	where := "slug = $1"
	if _, err := uuid.Parse(connectorID); err == nil {
		where = "id = $1::uuid"
	}
	args := []any{connectorID}
	if requireOrg {
		where += " AND org_id = $2::uuid"
		args = append(args, orgID)
	}

	var (
		id         string
		driver     string
		dsnEnc     string
		allowedRaw []byte
		rowLimit   int
		timeoutMS  int
		enabled    bool
	)
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled
		FROM external_db_connectors
		WHERE `+where, args...).Scan(&id, &driver, &dsnEnc, &allowedRaw, &rowLimit, &timeoutMS, &enabled); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	if !enabled {
		return nil, fmt.Errorf("%w: connector %q is disabled", ErrInvalidInput, connectorID)
	}

	var allowedTables []string
	if len(allowedRaw) > 0 {
		_ = json.Unmarshal(allowedRaw, &allowedTables)
	}
	if rowLimit <= 0 || rowLimit > MaxERPRowLimit {
		rowLimit = MaxERPRowLimit
	}
	if timeoutMS < MinERPTimeout || timeoutMS > MaxERPTimeout {
		timeoutMS = DefaultERPTimeout
	}

	// Enforce strict read-only lexical/structural validation BEFORE connecting.
	wrappedSQL, refTables, err := ValidateReadOnlySQL(sqlQuery, allowedTables, rowLimit)
	if err != nil {
		return nil, err
	}

	dsnBytes, err := s.vault.DecryptSecret(dsnEnc, crypto.RowAAD("external_db_connectors", id, "dsn_enc"))
	if err != nil {
		return nil, fmt.Errorf("devstudio: decrypt erp connector dsn: %w", err)
	}

	if driver != ERPDriverPostgres {
		return nil, fmt.Errorf("%w: only PostgreSQL ('postgres') ERP connectors are supported (got %q)", ErrUnsupportedDriver, driver)
	}
	if err := s.validateExternalERPDSN(string(dsnBytes)); err != nil {
		return nil, err
	}

	start := time.Now()
	queryCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()

	pgConn, err := pgx.Connect(queryCtx, string(dsnBytes))
	if err != nil {
		return nil, fmt.Errorf("devstudio: connect external postgres: %w", err)
	}
	defer func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer closeCancel()
		_ = pgConn.Close(closeCtx)
	}()

	tx, err := pgConn.BeginTx(queryCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("devstudio: begin read-only tx: %w", err)
	}
	defer func() {
		rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer rbCancel()
		_ = tx.Rollback(rbCtx)
	}()

	if _, err := tx.Exec(queryCtx, fmt.Sprintf("SET LOCAL statement_timeout = '%dms'", timeoutMS)); err != nil {
		return nil, fmt.Errorf("devstudio: set statement_timeout: %w", err)
	}

	rows, err := tx.Query(queryCtx, wrappedSQL)
	if err != nil {
		return nil, fmt.Errorf("devstudio: execute read-only query: %w", err)
	}
	defer rows.Close()

	fds := rows.FieldDescriptions()
	cols := make([]string, len(fds))
	for i, fd := range fds {
		cols[i] = string(fd.Name)
	}

	resultRows := make([]map[string]any, 0)
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan query row: %w", err)
		}
		record := make(map[string]any, len(cols))
		for i, col := range cols {
			if i < len(vals) {
				record[col] = normalizePGValue(vals[i])
			} else {
				record[col] = nil
			}
		}
		resultRows = append(resultRows, record)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate query rows: %w", err)
	}

	return &ERPQueryResult{
		ConnectorID:      id,
		Columns:          cols,
		Rows:             resultRows,
		RowCount:         len(resultRows),
		RowLimit:         rowLimit,
		ReferencedTables: refTables,
		ExecutedSQL:      wrappedSQL,
		DurationMS:       time.Since(start).Milliseconds(),
	}, nil
}

func (s *Service) validateExternalERPDSN(rawDSN string) error {
	extCfg, err := pgx.ParseConfig(strings.TrimSpace(rawDSN))
	if err != nil {
		return fmt.Errorf("%w: invalid PostgreSQL DSN: %v", ErrInvalidInput, err)
	}
	if s.allowSelfDBERP || strings.EqualFold(strings.TrimSpace(os.Getenv("FDBASE_ALLOW_SELF_DB_ERP")), "true") {
		return nil
	}
	if s.pool == nil || s.pool.Config() == nil || s.pool.Config().ConnConfig == nil {
		return nil
	}
	selfCfg := s.pool.Config().ConnConfig
	if normalizeDBHost(extCfg.Host) == normalizeDBHost(selfCfg.Host) &&
		extCfg.Port == selfCfg.Port &&
		strings.EqualFold(strings.TrimSpace(extCfg.Database), strings.TrimSpace(selfCfg.Database)) {
		return fmt.Errorf("%w: external ERP connector cannot target FDBase's own control-plane database", ErrUnsafeSQL)
	}
	return nil
}

func normalizeDBHost(h string) string {
	h = strings.ToLower(strings.TrimSpace(h))
	switch h {
	case "", "localhost", "127.0.0.1", "::1":
		return "loopback"
	default:
		return h
	}
}

// --- Read-Only SQL Lexer & Whitelist Validator ---

type sqlTokenKind int

const (
	tokWord sqlTokenKind = iota
	tokIdent
	tokString
	tokNumber
	tokPunct
)

type sqlToken struct {
	kind  sqlTokenKind
	raw   string
	upper string
}

var forbiddenSQLKeywords = map[string]bool{
	"INSERT":     true,
	"UPDATE":     true,
	"DELETE":     true,
	"DROP":       true,
	"ALTER":      true,
	"TRUNCATE":   true,
	"COPY":       true,
	"GRANT":      true,
	"REVOKE":     true,
	"CREATE":     true,
	"REPLACE":    true,
	"MERGE":      true,
	"CALL":       true,
	"EXEC":       true,
	"EXECUTE":    true,
	"PREPARE":    true,
	"DEALLOCATE": true,
	"DO":         true,
	"SET":        true,
	"RESET":      true,
	"LOCK":       true,
	"VACUUM":     true,
	"ANALYZE":    true,
	"CLUSTER":    true,
	"REINDEX":    true,
	"COMMENT":    true,
	"IMPORT":     true,
	"LOAD":       true,
	"INTO":       true,
	"LISTEN":     true,
	"NOTIFY":     true,
	"EXPLAIN":    true,
	"SHOW":       true,
	"SECURITY":   true,
}

var forbiddenSQLFunctions = map[string]bool{
	"PG_READ_FILE":              true,
	"PG_READ_BINARY_FILE":       true,
	"PG_LS_DIR":                 true,
	"PG_STAT_FILE":              true,
	"LO_IMPORT":                 true,
	"LO_EXPORT":                 true,
	"LO_GET":                    true,
	"LO_PUT":                    true,
	"DBLINK":                    true,
	"DBLINK_EXEC":               true,
	"DBLINK_CONNECT":            true,
	"PG_TERMINATE_BACKEND":      true,
	"PG_CANCEL_BACKEND":         true,
	"SET_CONFIG":                true,
	"PG_SLEEP":                  true,
	"QUERY_TO_XML":              true,
	"PG_EXECUTE_SERVER_PROGRAM": true,
	"LOAD_FILE":                 true,
}

var fromClauseTerminators = map[string]bool{
	"WHERE": true, "GROUP": true, "HAVING": true, "ORDER": true, "LIMIT": true,
	"OFFSET": true, "FETCH": true, "UNION": true, "INTERSECT": true, "EXCEPT": true,
	"WINDOW": true, "FOR": true, "JOIN": true, "INNER": true, "LEFT": true,
	"RIGHT": true, "FULL": true, "CROSS": true, "NATURAL": true, "ON": true, "USING": true,
}

var fromFunctionContextKeywords = map[string]bool{
	"EXTRACT": true, "TRIM": true, "SUBSTRING": true, "OVERLAY": true,
}

// ValidateReadOnlySQL strictly validates a read-only ERP SQL query:
//   - Only a single SELECT or WITH ... SELECT statement is allowed;
//   - Multi-statements (semicolons followed by tokens), comments with executable directives,
//     dollar-quoting, DML/DDL/DCL keywords, row locks, and dangerous PG functions are hard-blocked;
//   - Every referenced table in FROM/JOIN clauses (including subqueries and CTE bodies)
//     must appear in `allowedTables`;
//   - Returns a wrapped SQL query enforcing `LIMIT <= rowLimit` (capped at 200).
func ValidateReadOnlySQL(sqlQuery string, allowedTables []string, rowLimit int) (string, []string, error) {
	if rowLimit <= 0 || rowLimit > MaxERPRowLimit {
		rowLimit = MaxERPRowLimit
	}
	trimmed := strings.TrimSpace(sqlQuery)
	if trimmed == "" {
		return "", nil, fmt.Errorf("%w: SQL query must not be empty", ErrUnsafeSQL)
	}

	tokens, cleanSQL, err := lexReadOnlySQL(trimmed)
	if err != nil {
		return "", nil, err
	}
	if len(tokens) == 0 {
		return "", nil, fmt.Errorf("%w: SQL query contains no executable tokens", ErrUnsafeSQL)
	}

	// Reject semicolons anywhere except a single optional trailing semicolon.
	for i, tok := range tokens {
		if tok.kind == tokPunct && tok.raw == ";" {
			if i != len(tokens)-1 {
				return "", nil, fmt.Errorf("%w: multiple SQL statements are forbidden", ErrUnsafeSQL)
			}
		}
	}
	if tokens[len(tokens)-1].kind == tokPunct && tokens[len(tokens)-1].raw == ";" {
		tokens = tokens[:len(tokens)-1]
		cleanSQL = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(cleanSQL), ";"))
	}
	if len(tokens) == 0 {
		return "", nil, fmt.Errorf("%w: SQL query is empty", ErrUnsafeSQL)
	}

	// Top-level query MUST begin with SELECT or WITH.
	first := tokens[0]
	if first.kind != tokWord || (first.upper != "SELECT" && first.upper != "WITH") {
		return "", nil, fmt.Errorf("%w: only SELECT or WITH ... SELECT queries are allowed (got %q)", ErrUnsafeSQL, first.raw)
	}

	// Verify balanced parentheses, block forbidden keywords/functions, and check outer SELECT for WITH.
	depth := 0
	hasOuterSelect := first.upper == "SELECT"
	for i, tok := range tokens {
		if tok.kind == tokPunct {
			if tok.raw == "(" {
				depth++
			} else if tok.raw == ")" {
				depth--
				if depth < 0 {
					return "", nil, fmt.Errorf("%w: unbalanced closing parenthesis", ErrUnsafeSQL)
				}
			}
			continue
		}
		if tok.kind == tokWord {
			if forbiddenSQLKeywords[tok.upper] {
				return "", nil, fmt.Errorf("%w: forbidden keyword %q", ErrUnsafeSQL, tok.upper)
			}
			if tok.upper == "FOR" && i+1 < len(tokens) {
				next := tokens[i+1]
				if next.kind == tokWord && (next.upper == "UPDATE" || next.upper == "SHARE" || next.upper == "NO" || next.upper == "KEY") {
					return "", nil, fmt.Errorf("%w: row-locking clause FOR %s is forbidden", ErrUnsafeSQL, next.upper)
				}
			}
			if forbiddenSQLFunctions[tok.upper] {
				return "", nil, fmt.Errorf("%w: forbidden function %q", ErrUnsafeSQL, tok.raw)
			}
			if depth == 0 && tok.upper == "SELECT" {
				hasOuterSelect = true
			}
		}
		if tok.kind == tokIdent && forbiddenSQLFunctions[tok.upper] {
			return "", nil, fmt.Errorf("%w: forbidden function %q", ErrUnsafeSQL, tok.raw)
		}
	}
	if depth != 0 {
		return "", nil, fmt.Errorf("%w: unbalanced opening parenthesis", ErrUnsafeSQL)
	}
	if !hasOuterSelect {
		return "", nil, fmt.Errorf("%w: WITH query must terminate in a SELECT statement", ErrUnsafeSQL)
	}

	// Collect CTE names declared via WITH [RECURSIVE] <cte> [(...)] AS (...).
	cteNames := extractCTENames(tokens)

	// Extract all physical tables referenced in FROM / JOIN clauses across main query, CTEs, and subqueries.
	tables, err := extractReferencedTables(tokens, cteNames)
	if err != nil {
		return "", nil, err
	}

	// Enforce allowed_tables whitelist.
	allowedSet := make(map[string]bool, len(allowedTables))
	for _, t := range allowedTables {
		norm := strings.ToLower(strings.TrimSpace(t))
		if norm != "" {
			allowedSet[norm] = true
		}
	}
	for _, ref := range tables {
		if !isTableWhitelisted(ref, allowedSet) {
			return "", nil, fmt.Errorf("%w: table %q is not in allowed_tables", ErrTableNotAllowed, ref)
		}
	}

	wrappedSQL := fmt.Sprintf("SELECT * FROM (%s) AS _fdbase_erp_q LIMIT %d", cleanSQL, rowLimit)
	return wrappedSQL, tables, nil
}

func lexReadOnlySQL(src string) ([]sqlToken, string, error) {
	var (
		tokens []sqlToken
		clean  strings.Builder
		n      = len(src)
		i      = 0
	)

	for i < n {
		c := src[i]

		// Whitespace
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
			clean.WriteByte(' ')
			i++
			continue
		}

		// Line comment -- ...
		if c == '-' && i+1 < n && src[i+1] == '-' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			clean.WriteByte(' ')
			continue
		}

		// Block comment /* ... */ (reject MySQL executable comments /*! ... */ and unclosed comments)
		if c == '/' && i+1 < n && src[i+1] == '*' {
			if i+2 < n && src[i+2] == '!' {
				return nil, "", fmt.Errorf("%w: executable SQL comments (/*! ... */) are forbidden", ErrUnsafeSQL)
			}
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if src[i] == '/' && i+1 < n && src[i+1] == '*' {
					depth++
					i += 2
					continue
				}
				if src[i] == '*' && i+1 < n && src[i+1] == '/' {
					depth--
					i += 2
					continue
				}
				i++
			}
			if depth != 0 {
				return nil, "", fmt.Errorf("%w: unclosed block comment", ErrUnsafeSQL)
			}
			clean.WriteByte(' ')
			continue
		}

		// Dollar-quoting ($$ or $tag$) is forbidden in read-only ERP queries.
		if c == '$' {
			return nil, "", fmt.Errorf("%w: dollar-quoted strings and positional parameters are forbidden", ErrUnsafeSQL)
		}

		// Single-quoted string literal (including E'...')
		if c == '\'' || ((c == 'E' || c == 'e') && i+1 < n && src[i+1] == '\'') {
			start := i
			escaped := false
			if c == 'E' || c == 'e' {
				escaped = true
				i++
			}
			i++ // skip opening '
			closed := false
			for i < n {
				if escaped && src[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if src[i] == '\'' {
					if i+1 < n && src[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, "", fmt.Errorf("%w: unterminated string literal", ErrUnsafeSQL)
			}
			raw := src[start:i]
			clean.WriteString(raw)
			tokens = append(tokens, sqlToken{kind: tokString, raw: raw})
			continue
		}

		// Double-quoted identifier
		if c == '"' {
			start := i
			i++
			var ident strings.Builder
			closed := false
			for i < n {
				if src[i] == '"' {
					if i+1 < n && src[i+1] == '"' {
						ident.WriteByte('"')
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				ident.WriteByte(src[i])
				i++
			}
			if !closed {
				return nil, "", fmt.Errorf("%w: unterminated quoted identifier", ErrUnsafeSQL)
			}
			clean.WriteString(src[start:i])
			val := ident.String()
			tokens = append(tokens, sqlToken{kind: tokIdent, raw: val, upper: strings.ToUpper(val)})
			continue
		}

		// Backtick identifier
		if c == '`' {
			start := i
			i++
			var ident strings.Builder
			closed := false
			for i < n {
				if src[i] == '`' {
					if i+1 < n && src[i+1] == '`' {
						ident.WriteByte('`')
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				ident.WriteByte(src[i])
				i++
			}
			if !closed {
				return nil, "", fmt.Errorf("%w: unterminated backtick identifier", ErrUnsafeSQL)
			}
			clean.WriteString(src[start:i])
			val := ident.String()
			tokens = append(tokens, sqlToken{kind: tokIdent, raw: val, upper: strings.ToUpper(val)})
			continue
		}

		// Word / unquoted identifier
		if unicode.IsLetter(rune(c)) || c == '_' {
			start := i
			i++
			for i < n && (unicode.IsLetter(rune(src[i])) || unicode.IsDigit(rune(src[i])) || src[i] == '_') {
				i++
			}
			raw := src[start:i]
			clean.WriteString(raw)
			tokens = append(tokens, sqlToken{kind: tokWord, raw: raw, upper: strings.ToUpper(raw)})
			continue
		}

		// Numeric literal
		if unicode.IsDigit(rune(c)) {
			start := i
			i++
			for i < n && (unicode.IsDigit(rune(src[i])) || src[i] == '.') {
				i++
			}
			raw := src[start:i]
			clean.WriteString(raw)
			tokens = append(tokens, sqlToken{kind: tokNumber, raw: raw})
			continue
		}

		// Punctuation / operator characters
		clean.WriteByte(c)
		if c == '(' || c == ')' || c == ',' || c == '.' || c == ';' {
			tokens = append(tokens, sqlToken{kind: tokPunct, raw: string(c)})
		}
		i++
	}

	return tokens, strings.TrimSpace(clean.String()), nil
}

func extractCTENames(tokens []sqlToken) map[string]bool {
	ctes := make(map[string]bool)
	for i := 0; i < len(tokens); i++ {
		if tokens[i].kind != tokWord || tokens[i].upper != "WITH" {
			continue
		}
		j := i + 1
		if j < len(tokens) && tokens[j].kind == tokWord && tokens[j].upper == "RECURSIVE" {
			j++
		}
		for j < len(tokens) {
			if tokens[j].kind != tokWord && tokens[j].kind != tokIdent {
				break
			}
			name := strings.ToLower(tokens[j].raw)
			j++
			// Optional column list: cte_name (col1, col2)
			if j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "(" {
				j = skipBalancedParens(tokens, j)
			}
			if j >= len(tokens) || tokens[j].kind != tokWord || tokens[j].upper != "AS" {
				break
			}
			j++
			// Optional MATERIALIZED / NOT MATERIALIZED
			if j < len(tokens) && tokens[j].kind == tokWord && tokens[j].upper == "NOT" {
				j++
			}
			if j < len(tokens) && tokens[j].kind == tokWord && tokens[j].upper == "MATERIALIZED" {
				j++
			}
			if j >= len(tokens) || tokens[j].kind != tokPunct || tokens[j].raw != "(" {
				break
			}
			ctes[name] = true
			j = skipBalancedParens(tokens, j)
			if j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "," {
				j++
				continue
			}
			break
		}
	}
	return ctes
}

func skipBalancedParens(tokens []sqlToken, openIdx int) int {
	if openIdx >= len(tokens) || tokens[openIdx].kind != tokPunct || tokens[openIdx].raw != "(" {
		return openIdx
	}
	depth := 1
	j := openIdx + 1
	for j < len(tokens) && depth > 0 {
		if tokens[j].kind == tokPunct {
			if tokens[j].raw == "(" {
				depth++
			} else if tokens[j].raw == ")" {
				depth--
			}
		}
		j++
	}
	return j
}

func extractReferencedTables(tokens []sqlToken, cteNames map[string]bool) ([]string, error) {
	seen := make(map[string]bool)
	refs := make([]string, 0)
	addRef := func(name string) {
		norm := strings.ToLower(name)
		if !seen[norm] {
			seen[norm] = true
			refs = append(refs, norm)
		}
	}

	// Track whether the current paren nesting is inside EXTRACT/TRIM/SUBSTRING/OVERLAY where FROM is not a table clause.
	var funcParenStack []bool
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind == tokPunct && tok.raw == "(" {
			isFromFunc := i > 0 && tokens[i-1].kind == tokWord && fromFunctionContextKeywords[tokens[i-1].upper]
			funcParenStack = append(funcParenStack, isFromFunc)
			continue
		}
		if tok.kind == tokPunct && tok.raw == ")" {
			if len(funcParenStack) > 0 {
				funcParenStack = funcParenStack[:len(funcParenStack)-1]
			}
			continue
		}
		if tok.kind != tokWord || (tok.upper != "FROM" && tok.upper != "JOIN") {
			continue
		}
		// Skip FROM inside EXTRACT(year FROM created_at), TRIM(BOTH ' ' FROM col), etc.
		if tok.upper == "FROM" && len(funcParenStack) > 0 && funcParenStack[len(funcParenStack)-1] {
			continue
		}

		isFrom := tok.upper == "FROM"
		j := i + 1
		for j < len(tokens) {
			// Skip LATERAL / ONLY modifiers
			if tokens[j].kind == tokWord && (tokens[j].upper == "LATERAL" || tokens[j].upper == "ONLY") {
				j++
				continue
			}
			if j >= len(tokens) {
				break
			}
			// Subquery in FROM/JOIN: inner FROM/JOIN will be scanned by the outer loop.
			if tokens[j].kind == tokPunct && tokens[j].raw == "(" {
				j = skipBalancedParens(tokens, j)
				j = skipOptionalAlias(tokens, j)
			} else if tokens[j].kind == tokWord || tokens[j].kind == tokIdent {
				part1 := tokens[j].raw
				j++
				fullName := part1
				parts := 1
				for j+1 < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "." &&
					(tokens[j+1].kind == tokWord || tokens[j+1].kind == tokIdent) {
					parts++
					if parts > 2 {
						return nil, fmt.Errorf("%w: cross-database 3-part table reference is forbidden", ErrUnsafeSQL)
					}
					fullName = fullName + "." + tokens[j+1].raw
					j += 2
				}
				// Table-valued function call in FROM/JOIN (e.g., unnest(...))
				if j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "(" {
					fnUpper := strings.ToUpper(fullName)
					if fnUpper != "UNNEST" && fnUpper != "GENERATE_SERIES" && fnUpper != "JSONB_ARRAY_ELEMENTS" && fnUpper != "JSONB_EACH" && fnUpper != "JSON_ARRAY_ELEMENTS" {
						return nil, fmt.Errorf("%w: table-valued function %q is not permitted in ERP queries", ErrUnsafeSQL, fullName)
					}
					j = skipBalancedParens(tokens, j)
					j = skipOptionalAlias(tokens, j)
				} else {
					lowerFull := strings.ToLower(fullName)
					if parts > 1 || !cteNames[lowerFull] {
						addRef(lowerFull)
					}
					j = skipOptionalAlias(tokens, j)
				}
			} else {
				break
			}

			// Comma-separated table list in FROM clause: FROM orders o, customers c
			if isFrom && j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "," {
				j++
				continue
			}
			break
		}
	}

	return refs, nil
}

func skipOptionalAlias(tokens []sqlToken, j int) int {
	if j >= len(tokens) {
		return j
	}
	if tokens[j].kind == tokWord && tokens[j].upper == "AS" {
		if j+1 < len(tokens) && (tokens[j+1].kind == tokWord || tokens[j+1].kind == tokIdent) {
			return j + 2
		}
		return j + 1
	}
	if tokens[j].kind == tokIdent {
		return j + 1
	}
	if tokens[j].kind == tokWord && !fromClauseTerminators[tokens[j].upper] {
		return j + 1
	}
	return j
}

func isTableWhitelisted(ref string, allowedSet map[string]bool) bool {
	if allowedSet[ref] {
		return true
	}
	if strings.Contains(ref, ".") {
		parts := strings.SplitN(ref, ".", 2)
		if parts[0] == "public" && allowedSet[parts[1]] {
			return true
		}
		return false
	}
	return allowedSet["public."+ref]
}

func normalizeAllowedTables(tables []string) ([]string, error) {
	seen := make(map[string]bool, len(tables))
	out := make([]string, 0, len(tables))
	for _, raw := range tables {
		t := strings.ToLower(strings.TrimSpace(raw))
		if t == "" {
			continue
		}
		parts := strings.Split(t, ".")
		if len(parts) > 2 {
			return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
		}
		for _, p := range parts {
			if p == "" {
				return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
			}
			for idx, r := range p {
				if idx == 0 && !(unicode.IsLetter(r) || r == '_') {
					return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
				}
				if !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_') {
					return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
				}
			}
		}
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out, nil
}

func normalizePGValue(v any) any {
	switch val := v.(type) {
	case nil:
		return nil
	case [16]byte:
		if u, err := uuid.FromBytes(val[:]); err == nil {
			return u.String()
		}
		return fmt.Sprintf("%x", val)
	case pgtype.Numeric:
		if !val.Valid {
			return nil
		}
		if f, err := val.Float64Value(); err == nil && f.Valid {
			return f.Float64
		}
		return fmt.Sprintf("%v", val.Int)
	case time.Time:
		return val.UTC().Format(time.RFC3339Nano)
	case []byte:
		return string(val)
	default:
		return val
	}
}

// --- Compute Nodes (Heterogeneous Compute Pool with Heartbeat Leases) ---

// HeartbeatNodeInput registers or renews a heterogeneous compute node's heartbeat lease.
type HeartbeatNodeInput struct {
	OrgID           string                 `json:"org_id"`
	OwnerUserID     string                 `json:"owner_user_id,omitempty"`
	Slug            string                 `json:"slug"`
	Name            string                 `json:"name,omitempty"`
	Kind            string                 `json:"kind"`                     // embedded | server | electron_local | remote_gpu | k8s
	RuntimeDriver   string                 `json:"runtime_driver,omitempty"` // process | docker | podman | runsc | k8s
	Transport       string                 `json:"transport,omitempty"`      // heartbeat_only | reverse_ws | netmesh_http
	Labels          map[string]any         `json:"labels,omitempty"`
	Capabilities    map[string]any         `json:"capabilities,omitempty"`
	InstalledAgents []InstalledAgentInfo   `json:"installed_agents,omitempty"`
	LocalModels     []LocalModelServerInfo `json:"local_models,omitempty"`
	MaxSlots        int                    `json:"max_slots,omitempty"`
	ActiveSlots     int                    `json:"active_slots,omitempty"`
	EndpointURL     string                 `json:"endpoint_url,omitempty"`
	Status          string                 `json:"status,omitempty"` // online | draining
	LeaseTTL        time.Duration          `json:"lease_ttl,omitempty"`
	Now             time.Time              `json:"now,omitempty"`
}

// ListNodesFilter filters compute nodes returned by ListNodes.
type ListNodesFilter struct {
	OrgID          string
	OwnerUserID    string
	IncludeOrgWide bool
	Kind           string
	Status         string
	Limit          int
}

// HeartbeatNode registers a compute node or renews its active heartbeat lease.
func (s *Service) HeartbeatNode(ctx context.Context, in HeartbeatNodeInput) (*ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if !IsValidNodeKind(in.Kind) {
		return nil, fmt.Errorf("%w: unsupported compute node kind %q", ErrInvalidInput, in.Kind)
	}
	driver := strings.TrimSpace(in.RuntimeDriver)
	if driver == "" {
		driver = RuntimeDriverProcess
	}
	if !IsValidRuntimeDriver(driver) {
		return nil, fmt.Errorf("%w: unsupported runtime_driver %q", ErrInvalidInput, driver)
	}

	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = NodeStatusOnline
	}
	if !IsValidNodeStatus(status) {
		return nil, fmt.Errorf("%w: unsupported node status %q", ErrInvalidInput, status)
	}

	transportProvided := strings.TrimSpace(in.Transport) != ""
	transport := strings.TrimSpace(in.Transport)
	if transport == "" {
		transport = NodeTransportHeartbeatOnly
	}
	if !IsValidNodeTransport(transport) {
		return nil, fmt.Errorf("%w: unsupported node transport %q", ErrInvalidInput, transport)
	}

	ownerUserID := strings.TrimSpace(in.OwnerUserID)
	if ownerUserID != "" {
		if _, err := uuid.Parse(ownerUserID); err != nil {
			return nil, fmt.Errorf("%w: invalid owner_user_id", ErrInvalidInput)
		}
	}

	maxSlots := in.MaxSlots
	if maxSlots <= 0 {
		maxSlots = 4
	}
	activeSlots := in.ActiveSlots
	if activeSlots < 0 {
		activeSlots = 0
	}
	if activeSlots > maxSlots {
		activeSlots = maxSlots
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}

	labels := in.Labels
	if labels == nil {
		labels = map[string]any{}
	}
	caps := in.Capabilities
	if caps == nil {
		caps = map[string]any{}
	}
	labelsJSON, err := json.Marshal(labels)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal labels: %v", ErrInvalidInput, err)
	}
	capsJSON, err := json.Marshal(caps)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal capabilities: %v", ErrInvalidInput, err)
	}

	agentsProvided := in.InstalledAgents != nil
	agentsSlice := in.InstalledAgents
	if agentsSlice == nil {
		agentsSlice = []InstalledAgentInfo{}
	}
	agentsJSON, err := json.Marshal(agentsSlice)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal installed_agents: %v", ErrInvalidInput, err)
	}

	modelsProvided := in.LocalModels != nil
	modelsSlice := in.LocalModels
	if modelsSlice == nil {
		modelsSlice = []LocalModelServerInfo{}
	}
	modelsJSON, err := json.Marshal(modelsSlice)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal local_models: %v", ErrInvalidInput, err)
	}

	now := in.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	ttl := in.LeaseTTL
	if ttl <= 0 {
		ttl = DefaultComputeLeaseTTL
	}
	leaseExpires := now.Add(ttl)

	row := s.pool.QueryRow(ctx, `
		INSERT INTO compute_nodes (
			org_id, owner_user_id, slug, name, kind, runtime_driver, transport,
			labels, capabilities, installed_agents, local_models,
			max_slots, active_slots, endpoint_url, status, lease_expires_at, last_heartbeat_at
		) VALUES (
			$1::uuid, NULLIF($2, '')::uuid, $3, $4, $5, $6, $7,
			$8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb,
			$12, $13, $14, $15, $16, $17
		)
		ON CONFLICT (slug) DO UPDATE SET
			owner_user_id = COALESCE(EXCLUDED.owner_user_id, compute_nodes.owner_user_id),
			name = EXCLUDED.name,
			kind = EXCLUDED.kind,
			runtime_driver = EXCLUDED.runtime_driver,
			transport = CASE WHEN $18 THEN EXCLUDED.transport ELSE compute_nodes.transport END,
			labels = EXCLUDED.labels,
			capabilities = EXCLUDED.capabilities,
			installed_agents = CASE WHEN $19 THEN EXCLUDED.installed_agents ELSE compute_nodes.installed_agents END,
			local_models = CASE WHEN $20 THEN EXCLUDED.local_models ELSE compute_nodes.local_models END,
			max_slots = EXCLUDED.max_slots,
			active_slots = EXCLUDED.active_slots,
			endpoint_url = EXCLUDED.endpoint_url,
			status = EXCLUDED.status,
			lease_expires_at = EXCLUDED.lease_expires_at,
			last_heartbeat_at = EXCLUDED.last_heartbeat_at,
			updated_at = now()
		RETURNING `+computeNodeSelectCols+`
	`, orgID, ownerUserID, slug, name, in.Kind, driver, transport,
		string(labelsJSON), string(capsJSON), string(agentsJSON), string(modelsJSON),
		maxSlots, activeSlots, strings.TrimSpace(in.EndpointURL), status, leaseExpires, now,
		transportProvided, agentsProvided, modelsProvided)

	node, err := scanComputeNode(row)
	if err != nil {
		return nil, mapPGError(err, "compute_node")
	}
	return node, nil
}

// ListNodes returns compute nodes matching filter. Always returns a non-nil slice.
func (s *Service) ListNodes(ctx context.Context, filter ListNodesFilter) ([]ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 4)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if ownerID := strings.TrimSpace(filter.OwnerUserID); ownerID != "" {
		args = append(args, ownerID)
		if filter.IncludeOrgWide {
			conds = append(conds, fmt.Sprintf("(owner_user_id = $%d::uuid OR owner_user_id IS NULL)", len(args)))
		} else {
			conds = append(conds, fmt.Sprintf("owner_user_id = $%d::uuid", len(args)))
		}
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		args = append(args, kind)
		conds = append(conds, fmt.Sprintf("kind = $%d", len(args)))
	}
	if status := strings.TrimSpace(filter.Status); status != "" {
		args = append(args, status)
		conds = append(conds, fmt.Sprintf("status = $%d", len(args)))
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT %s
		FROM compute_nodes
		WHERE %s
		ORDER BY status ASC, last_heartbeat_at DESC
		LIMIT $%d
	`, computeNodeSelectCols, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list compute_nodes: %w", err)
	}
	defer rows.Close()

	out := make([]ComputeNode, 0)
	for rows.Next() {
		node, err := scanComputeNode(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan compute_node: %w", err)
		}
		out = append(out, *node)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate compute_nodes: %w", err)
	}
	return out, nil
}

// ReapExpiredNodes transitions all compute nodes whose lease has expired at the current UTC time
// to `offline` and returns the count of reaped nodes. Designed for background supervisor sweeps.
func (s *Service) ReapExpiredNodes(ctx context.Context) (int, error) {
	reaped, err := s.ReapStaleNodes(ctx, time.Now().UTC())
	if err != nil {
		return 0, err
	}
	return len(reaped), nil
}

// ReapStaleNodes transitions all non-offline compute nodes whose `lease_expires_at <= now`
// to `offline` and reclaims their `active_slots` back to 0.
func (s *Service) ReapStaleNodes(ctx context.Context, now time.Time) ([]ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	rows, err := s.pool.Query(ctx, `
		UPDATE compute_nodes
		SET status = 'offline',
		    active_slots = 0,
		    updated_at = $1
		WHERE status <> 'offline'
		  AND lease_expires_at <= $1
		RETURNING `+computeNodeSelectCols+`
	`, now)
	if err != nil {
		return nil, fmt.Errorf("devstudio: reap stale compute_nodes: %w", err)
	}
	defer rows.Close()

	reaped := make([]ComputeNode, 0)
	for rows.Next() {
		node, err := scanComputeNode(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan reaped compute_node: %w", err)
		}
		reaped = append(reaped, *node)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate reaped compute_nodes: %w", err)
	}

	for _, node := range reaped {
		s.emitEvent(ctx, "ext.dev-studio.compute_node.reaped", node.OrgID, "",
			fmt.Sprintf("fdb://org/ext:dev-studio/compute_node/%s", node.Slug),
			map[string]any{"node_id": node.ID, "slug": node.Slug, "kind": node.Kind})
	}
	return reaped, nil
}

// --- Scanners ---

func scanSkill(r rowScanner) (*Skill, error) {
	var (
		sk        Skill
		reportRaw []byte
	)
	if err := r.Scan(
		&sk.ID, &sk.OrgID, &sk.SpaceID, &sk.Slug, &sk.Name, &sk.Description,
		&sk.Version, &sk.SourcePath, &sk.ContentMD, &reportRaw, &sk.Enabled, &sk.CreatedAt, &sk.UpdatedAt,
	); err != nil {
		return nil, err
	}
	if len(reportRaw) > 0 {
		_ = json.Unmarshal(reportRaw, &sk.ScanReport)
	}
	return &sk, nil
}

func scanMCPServer(r rowScanner) (*MCPServer, error) {
	var (
		srv     MCPServer
		authEnc string
	)
	if err := r.Scan(
		&srv.ID, &srv.OrgID, &srv.SpaceID, &srv.Slug, &srv.Name,
		&srv.Transport, &srv.EndpointURL, &authEnc, &srv.Exposure, &srv.Enabled, &srv.CreatedAt, &srv.UpdatedAt,
	); err != nil {
		return nil, err
	}
	srv.HasAuthConfig = authEnc != ""
	return &srv, nil
}

func scanERPConnector(r rowScanner) (*ERPConnector, error) {
	var (
		conn       ERPConnector
		dsnEnc     string
		allowedRaw []byte
	)
	if err := r.Scan(
		&conn.ID, &conn.OrgID, &conn.Slug, &conn.Name, &conn.Driver,
		&dsnEnc, &allowedRaw, &conn.RowLimit, &conn.TimeoutMS, &conn.Enabled, &conn.CreatedAt, &conn.UpdatedAt,
	); err != nil {
		return nil, err
	}
	conn.HasDSN = dsnEnc != ""
	conn.AllowedTables = make([]string, 0)
	if len(allowedRaw) > 0 {
		_ = json.Unmarshal(allowedRaw, &conn.AllowedTables)
	}
	return &conn, nil
}

const computeNodeSelectCols = `id::text, org_id::text, COALESCE(owner_user_id::text, ''), slug, name, kind, runtime_driver, transport,
	(node_token_hash IS NOT NULL), labels, capabilities, installed_agents, local_models,
	max_slots, active_slots, endpoint_url, status, lease_expires_at, last_heartbeat_at, created_at, updated_at`

func scanComputeNode(r rowScanner) (*ComputeNode, error) {
	var (
		node      ComputeNode
		labelsRaw []byte
		capsRaw   []byte
		agentsRaw []byte
		modelsRaw []byte
	)
	if err := r.Scan(
		&node.ID, &node.OrgID, &node.OwnerUserID, &node.Slug, &node.Name, &node.Kind, &node.RuntimeDriver,
		&node.Transport, &node.HasNodeToken, &labelsRaw, &capsRaw, &agentsRaw, &modelsRaw,
		&node.MaxSlots, &node.ActiveSlots, &node.EndpointURL,
		&node.Status, &node.LeaseExpiresAt, &node.LastHeartbeatAt, &node.CreatedAt, &node.UpdatedAt,
	); err != nil {
		return nil, err
	}
	node.Labels = map[string]any{}
	if len(labelsRaw) > 0 {
		_ = json.Unmarshal(labelsRaw, &node.Labels)
	}
	node.Capabilities = map[string]any{}
	if len(capsRaw) > 0 {
		_ = json.Unmarshal(capsRaw, &node.Capabilities)
	}
	node.InstalledAgents = make([]InstalledAgentInfo, 0)
	if len(agentsRaw) > 0 {
		_ = json.Unmarshal(agentsRaw, &node.InstalledAgents)
	}
	node.LocalModels = make([]LocalModelServerInfo, 0)
	if len(modelsRaw) > 0 {
		_ = json.Unmarshal(modelsRaw, &node.LocalModels)
	}
	return &node, nil
}
