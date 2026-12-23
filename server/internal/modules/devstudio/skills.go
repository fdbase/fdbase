package devstudio

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
)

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

// InstallSkill runs mandatory static security scanning (`ext/manifest.ScanSkillMarkdown`)
// on the SKILL.md content before persisting it. Any malicious social-engineering command,
// credential exfiltration, obfuscated execution, or prompt injection is rejected with ErrMaliciousSkill.
func (s *Service) InstallSkill(ctx context.Context, in InstallSkillInput) (*Skill, error) {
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

// UpdateSkill patches an installed skill scoped to orgID. Whenever `Content` is updated,
// mandatory static security scanning (`manifest.ScanSkillMarkdown`) runs before persisting.
func (s *Service) UpdateSkill(ctx context.Context, orgID, skillID string, in UpdateSkillInput) (*Skill, error) {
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
