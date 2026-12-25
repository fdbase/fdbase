package kb

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"
)

const (
	PortalTargetSpace  = "space"
	PortalTargetFolder = "folder"

	PortalStatusActive  = "active"
	PortalStatusExpired = "expired"
	PortalStatusRevoked = "revoked"

	portalTokenByteLen       = 32
	portalMaxPasswordBytes   = 72
	portalMaxTitleRunes      = 120
	portalMaxSubtitleRunes   = 300
	portalMaxExpiryDays      = 3650
	portalMaxSearchQueryRune = 200
	portalMaxSearchHits      = 50
)

var (
	ErrPortalNotFound        = errors.New("kb: portal not found or inactive")
	ErrPortalDocNotFound     = errors.New("kb: portal document not found")
	ErrPortalLocked          = errors.New("kb: portal requires password unlock")
	ErrPortalInvalidPassword = errors.New("kb: invalid portal password")
	ErrPortalRateLimited     = errors.New("kb: too many portal unlock attempts")
)

// PortalShareLink is the authenticated space-admin representation of a share_links portal record.
// It NEVER includes plaintext token, token_hash, or password_hash.
type PortalShareLink struct {
	ID          string     `json:"id"`
	TargetType  string     `json:"target_type"`
	TargetPath  string     `json:"target_path"`
	Title       string     `json:"title"`
	Subtitle    string     `json:"subtitle"`
	HasPassword bool       `json:"has_password"`
	Status      string     `json:"status"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	RevokedAt   *time.Time `json:"revoked_at,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
	UpdatedAt   time.Time  `json:"updated_at"`
}

// CreatePortalLinkInput specifies options for creating a new S4 public portal share link.
type CreatePortalLinkInput struct {
	TargetType    string     `json:"target_type,omitempty"`
	TargetPath    string     `json:"target_path,omitempty"`
	Title         string     `json:"title,omitempty"`
	Subtitle      string     `json:"subtitle,omitempty"`
	Password      string     `json:"password,omitempty"`
	ExpiresInDays *int       `json:"expires_in_days,omitempty"`
	ExpiresAt     *time.Time `json:"expires_at,omitempty"`
}

// CreatePortalLinkResult returns the created portal metadata plus the one-time plaintext token.
type CreatePortalLinkResult struct {
	Portal PortalShareLink `json:"portal"`
	Token  string          `json:"token"`
}

// PatchPortalLinkInput specifies mutable fields for updating an existing portal share link.
type PatchPortalLinkInput struct {
	Title         *string `json:"title,omitempty"`
	Subtitle      *string `json:"subtitle,omitempty"`
	Password      *string `json:"password,omitempty"`
	ClearPassword *bool   `json:"clear_password,omitempty"`
	ExpiresInDays *int    `json:"expires_in_days,omitempty"`
	ClearExpiry   *bool   `json:"clear_expiry,omitempty"`
	Revoked       *bool   `json:"revoked,omitempty"`
}

// ListPortalLinksResult wraps space portal share links for admin listing.
type ListPortalLinksResult struct {
	Items []PortalShareLink `json:"items"`
	Total int               `json:"total"`
}

// PortalMeta is the public unauthenticated metadata returned by GET /api/v1/public/portal/meta.
// It strictly omits internal space_id, space_slug, target_id, target_path, and restricted states.
type PortalMeta struct {
	Title            string     `json:"title"`
	Subtitle         string     `json:"subtitle"`
	SpaceName        string     `json:"space_name"`
	ScopeType        string     `json:"scope_type"`
	ScopeLabel       string     `json:"scope_label"`
	PasswordRequired bool       `json:"password_required"`
	Unlocked         bool       `json:"unlocked"`
	ExpiresAt        *time.Time `json:"expires_at,omitempty"`
}

// PortalTreeNode represents a visible folder or published Markdown handbook page in the portal tree.
// All paths are portal-relative (never leaking ancestor folder names for folder-scoped portals).
type PortalTreeNode struct {
	Path      string           `json:"path"`
	Name      string           `json:"name"`
	Title     string           `json:"title"`
	Summary   string           `json:"summary,omitempty"`
	IsDir     bool             `json:"is_dir"`
	UpdatedAt *time.Time       `json:"updated_at,omitempty"`
	Children  []PortalTreeNode `json:"children,omitempty"`
}

// PortalSearchHit represents a zero-token PG17 FTS search match strictly within the 4-locked portal scope.
type PortalSearchHit struct {
	Path      string     `json:"path"`
	Title     string     `json:"title"`
	Snippet   string     `json:"snippet"`
	UpdatedAt *time.Time `json:"updated_at,omitempty"`
}

// PortalTreeResult is returned by GET /api/v1/public/portal/tree (with optional ?q= FTS search).
type PortalTreeResult struct {
	Title          string            `json:"title"`
	DefaultDocPath string            `json:"default_doc_path"`
	Nodes          []PortalTreeNode  `json:"nodes"`
	TotalDocs      int               `json:"total_docs"`
	Query          string            `json:"query"`
	SearchHits     []PortalSearchHit `json:"search_hits"`
}

// PortalDocResult is returned by GET /api/v1/public/portal/doc?path=<portal_rel_path>.
type PortalDocResult struct {
	Path               string    `json:"path"`
	Title              string    `json:"title"`
	ContentMD          string    `json:"content_md"`
	UpdatedAt          time.Time `json:"updated_at"`
	PublishedVersionNo int       `json:"published_version_no"`
}

// PortalResolvedLink carries internal verified share_links state between service calls and HTTP handlers.
type PortalResolvedLink struct {
	ID                string
	OrgID             string
	SpaceID           string
	SpaceSlug         string
	SpaceName         string
	SpaceDescription  string
	TargetType        string
	TargetID          string
	RootFolderPath    string
	RootFolderTitle   string
	RootFolderSummary string
	Title             string
	Subtitle          string
	HasPassword       bool
	PasswordHash      string
	PasswordVersion   int
	ExpiresAt         *time.Time
}

// HashPortalToken returns the 32-byte SHA-256 digest of a raw portal token.
func HashPortalToken(rawToken string) []byte {
	sum := sha256.Sum256([]byte(strings.TrimSpace(rawToken)))
	return sum[:]
}

func generatePortalToken() (rawToken string, tokenHash []byte, err error) {
	buf := make([]byte, portalTokenByteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", nil, fmt.Errorf("kb: generate portal token: %w", err)
	}
	raw := base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashPortalToken(raw), nil
}

func computePortalStatus(revokedAt, expiresAt *time.Time, now time.Time) string {
	if revokedAt != nil {
		return PortalStatusRevoked
	}
	if expiresAt != nil && !expiresAt.After(now) {
		return PortalStatusExpired
	}
	return PortalStatusActive
}

func validatePortalPassword(password string) (string, error) {
	if password == "" {
		return "", nil
	}
	if strings.TrimSpace(password) == "" {
		return "", fmt.Errorf("%w: password must not be blank whitespace", ErrInvalidInput)
	}
	if len(password) > portalMaxPasswordBytes {
		return "", fmt.Errorf("%w: password exceeds %d bytes", ErrInvalidInput, portalMaxPasswordBytes)
	}
	hashBytes, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return "", fmt.Errorf("kb: hash portal password: %w", err)
	}
	return string(hashBytes), nil
}

// VerifyPortalPassword checks a visitor-supplied password against the stored bcrypt hash.
func VerifyPortalPassword(link *PortalResolvedLink, password string) error {
	if link == nil {
		return ErrPortalNotFound
	}
	if !link.HasPassword || strings.TrimSpace(link.PasswordHash) == "" {
		return nil
	}
	if len(password) == 0 || len(password) > portalMaxPasswordBytes {
		return ErrPortalInvalidPassword
	}
	if err := bcrypt.CompareHashAndPassword([]byte(link.PasswordHash), []byte(password)); err != nil {
		return ErrPortalInvalidPassword
	}
	return nil
}

// BuildPortalMeta constructs the zero-leak public metadata DTO for GET /api/v1/public/portal/meta.
func BuildPortalMeta(link *PortalResolvedLink, unlocked bool) PortalMeta {
	title := strings.TrimSpace(link.Title)
	subtitle := strings.TrimSpace(link.Subtitle)
	scopeLabel := strings.TrimSpace(link.SpaceName)
	if link.TargetType == PortalTargetFolder {
		scopeLabel = strings.TrimSpace(link.RootFolderTitle)
		if scopeLabel == "" {
			scopeLabel = path.Base(link.RootFolderPath)
		}
		if title == "" {
			title = scopeLabel
		}
		if subtitle == "" {
			subtitle = strings.TrimSpace(link.RootFolderSummary)
		}
	} else {
		if title == "" {
			title = strings.TrimSpace(link.SpaceName)
		}
		if subtitle == "" {
			subtitle = strings.TrimSpace(link.SpaceDescription)
		}
	}
	return PortalMeta{
		Title:            title,
		Subtitle:         subtitle,
		SpaceName:        strings.TrimSpace(link.SpaceName),
		ScopeType:        link.TargetType,
		ScopeLabel:       scopeLabel,
		PasswordRequired: link.HasPassword,
		Unlocked:         !link.HasPassword || unlocked,
		ExpiresAt:        link.ExpiresAt,
	}
}

// CreatePortalLink creates a new S4 public portal share link for a space or visible folder.
func (s *VFSService) CreatePortalLink(
	ctx context.Context,
	spaceSlug string,
	in CreatePortalLinkInput,
	actorID string,
) (*CreatePortalLinkResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	targetType := strings.ToLower(strings.TrimSpace(in.TargetType))
	if targetType == "" {
		targetType = PortalTargetSpace
	}
	if targetType != PortalTargetSpace && targetType != PortalTargetFolder {
		return nil, fmt.Errorf("%w: target_type must be 'space' or 'folder'", ErrInvalidInput)
	}

	title := strings.TrimSpace(in.Title)
	if utf8.RuneCountInString(title) > portalMaxTitleRunes {
		return nil, fmt.Errorf("%w: title exceeds %d characters", ErrInvalidInput, portalMaxTitleRunes)
	}
	subtitle := strings.TrimSpace(in.Subtitle)
	if utf8.RuneCountInString(subtitle) > portalMaxSubtitleRunes {
		return nil, fmt.Errorf("%w: subtitle exceeds %d characters", ErrInvalidInput, portalMaxSubtitleRunes)
	}

	targetID := space.ID
	targetPath := ""
	if targetType == PortalTargetFolder {
		cleanFolder, pErr := sanitizeRelPath(in.TargetPath, false)
		if pErr != nil {
			return nil, fmt.Errorf("%w: invalid target_path: %v", ErrInvalidInput, pErr)
		}
		// Enforce S4 Lock #2: cannot share an ACL-restricted folder.
		if _, aclErr := s.EnforcePublicChannelPathACL(ctx, space.ID, cleanFolder, true, ACLPermRead); aclErr != nil {
			return nil, ErrACLForbidden
		}
		// Verify folder exists and ensure it has a space_folders record so target_id is a live UUID.
		exists, eErr := s.folderExistsAnywhere(ctx, space, cleanFolder)
		if eErr != nil {
			return nil, eErr
		}
		if !exists {
			return nil, fmt.Errorf("%w: %s", ErrFolderNotFound, cleanFolder)
		}
		// Check portal_visible across folder and all ancestors.
		folderMap, fErr := s.loadSpaceFoldersMap(ctx, space.ID)
		if fErr != nil {
			return nil, fErr
		}
		if isPathHiddenByPortalVisibility(cleanFolder, true, folderMap) {
			return nil, fmt.Errorf("%w: folder is hidden from public portal", ErrInvalidInput)
		}
		folderID, idErr := s.ensureSpaceFolderRowID(ctx, space.ID, cleanFolder)
		if idErr != nil {
			return nil, idErr
		}
		targetID = folderID
		targetPath = cleanFolder
		if title == "" {
			if fm, ok := folderMap[cleanFolder]; ok && strings.TrimSpace(fm.DisplayTitle) != "" {
				title = strings.TrimSpace(fm.DisplayTitle)
			} else {
				title = path.Base(cleanFolder)
			}
		}
	} else {
		if strings.TrimSpace(in.TargetPath) != "" {
			return nil, fmt.Errorf("%w: target_path must be empty when target_type is 'space'", ErrInvalidInput)
		}
		if title == "" {
			title = strings.TrimSpace(space.Name)
		}
	}

	var passwordHash sql.NullString
	if in.Password != "" {
		hashed, hErr := validatePortalPassword(in.Password)
		if hErr != nil {
			return nil, hErr
		}
		passwordHash = sql.NullString{String: hashed, Valid: true}
	}

	now := time.Now().UTC()
	var expiresAt *time.Time
	if in.ExpiresInDays != nil {
		days := *in.ExpiresInDays
		if days < 0 || days > portalMaxExpiryDays {
			return nil, fmt.Errorf("%w: expires_in_days must be between 0 and %d", ErrInvalidInput, portalMaxExpiryDays)
		}
		if days > 0 {
			exp := now.Add(time.Duration(days) * 24 * time.Hour)
			expiresAt = &exp
		}
	} else if in.ExpiresAt != nil {
		exp := in.ExpiresAt.UTC()
		if !exp.After(now) {
			return nil, fmt.Errorf("%w: expires_at must be in the future", ErrInvalidInput)
		}
		expiresAt = &exp
	}

	rawToken, tokenHash, err := generatePortalToken()
	if err != nil {
		return nil, err
	}

	var (
		id        string
		createdAt time.Time
		updatedAt time.Time
	)
	err = s.pool.QueryRow(ctx, `
		INSERT INTO share_links (
			org_id, space_id, token_hash, target_type, target_id, target_path,
			title, subtitle, label, password_hash, password_version,
			published_only, allow_download, expires_at, created_by, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5::uuid, $6,
			$7, $8, $7, $9, 1,
			true, false, $10, $11::uuid, now(), now()
		)
		RETURNING id::text, created_at, updated_at
	`, space.OrgID, space.ID, tokenHash, targetType, targetID, targetPath,
		title, subtitle, passwordHash, expiresAt, nullableUUID(actorID)).Scan(&id, &createdAt, &updatedAt)
	if err != nil {
		return nil, fmt.Errorf("kb: create portal share link: %w", err)
	}

	portal := PortalShareLink{
		ID:          id,
		TargetType:  targetType,
		TargetPath:  targetPath,
		Title:       title,
		Subtitle:    subtitle,
		HasPassword: passwordHash.Valid,
		Status:      computePortalStatus(nil, expiresAt, now),
		ExpiresAt:   expiresAt,
		CreatedAt:   createdAt.UTC(),
		UpdatedAt:   updatedAt.UTC(),
	}
	return &CreatePortalLinkResult{
		Portal: portal,
		Token:  rawToken,
	}, nil
}

// ListPortalLinks lists all S4 portal share links for a space (most recent first).
func (s *VFSService) ListPortalLinks(ctx context.Context, spaceSlug string) (*ListPortalLinksResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT sl.id::text, sl.target_type,
		       COALESCE(sf.rel_path, sl.target_path, ''),
		       COALESCE(NULLIF(sl.title, ''), NULLIF(sl.label, ''), ''),
		       COALESCE(sl.subtitle, ''),
		       (sl.password_hash IS NOT NULL AND sl.password_hash <> ''),
		       sl.expires_at, sl.revoked_at, sl.created_at, COALESCE(sl.updated_at, sl.created_at)
		FROM share_links sl
		LEFT JOIN space_folders sf
		       ON sl.target_type = 'folder'
		      AND sf.id = sl.target_id
		      AND sf.space_id = sl.space_id
		      AND sf.deleted_at IS NULL
		WHERE sl.space_id = $1::uuid
		  AND sl.target_type IN ('space', 'folder')
		ORDER BY sl.created_at DESC
	`, space.ID)
	if err != nil {
		return nil, fmt.Errorf("kb: list portal share links: %w", err)
	}
	defer rows.Close()

	now := time.Now().UTC()
	items := make([]PortalShareLink, 0)
	for rows.Next() {
		var (
			item      PortalShareLink
			expiresAt sql.NullTime
			revokedAt sql.NullTime
		)
		if err := rows.Scan(
			&item.ID, &item.TargetType, &item.TargetPath,
			&item.Title, &item.Subtitle, &item.HasPassword,
			&expiresAt, &revokedAt, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: scan portal share link: %w", err)
		}
		item.CreatedAt = item.CreatedAt.UTC()
		item.UpdatedAt = item.UpdatedAt.UTC()
		if expiresAt.Valid {
			t := expiresAt.Time.UTC()
			item.ExpiresAt = &t
		}
		if revokedAt.Valid {
			t := revokedAt.Time.UTC()
			item.RevokedAt = &t
		}
		item.Status = computePortalStatus(item.RevokedAt, item.ExpiresAt, now)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: iterate portal share links: %w", err)
	}
	return &ListPortalLinksResult{
		Items: items,
		Total: len(items),
	}, nil
}

// PatchPortalLink updates title, subtitle, password (bumping password_version), expiry, or revocation state.
func (s *VFSService) PatchPortalLink(
	ctx context.Context,
	spaceSlug string,
	linkID string,
	in PatchPortalLinkInput,
) (*PortalShareLink, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(linkID)); err != nil {
		return nil, ErrPortalNotFound
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	setClauses := []string{"updated_at = now()"}
	args := []any{linkID, space.ID}
	argIdx := 3

	if in.Title != nil {
		t := strings.TrimSpace(*in.Title)
		if utf8.RuneCountInString(t) > portalMaxTitleRunes {
			return nil, fmt.Errorf("%w: title exceeds %d characters", ErrInvalidInput, portalMaxTitleRunes)
		}
		setClauses = append(setClauses, fmt.Sprintf("title = $%d, label = $%d", argIdx, argIdx))
		args = append(args, t)
		argIdx++
	}
	if in.Subtitle != nil {
		sub := strings.TrimSpace(*in.Subtitle)
		if utf8.RuneCountInString(sub) > portalMaxSubtitleRunes {
			return nil, fmt.Errorf("%w: subtitle exceeds %d characters", ErrInvalidInput, portalMaxSubtitleRunes)
		}
		setClauses = append(setClauses, fmt.Sprintf("subtitle = $%d", argIdx))
		args = append(args, sub)
		argIdx++
	}

	bumpPasswordVersion := false
	if in.ClearPassword != nil && *in.ClearPassword {
		setClauses = append(setClauses, "password_hash = NULL")
		bumpPasswordVersion = true
	} else if in.Password != nil {
		if *in.Password == "" {
			setClauses = append(setClauses, "password_hash = NULL")
			bumpPasswordVersion = true
		} else {
			hashed, hErr := validatePortalPassword(*in.Password)
			if hErr != nil {
				return nil, hErr
			}
			setClauses = append(setClauses, fmt.Sprintf("password_hash = $%d", argIdx))
			args = append(args, hashed)
			argIdx++
			bumpPasswordVersion = true
		}
	}

	now := time.Now().UTC()
	if in.ClearExpiry != nil && *in.ClearExpiry {
		setClauses = append(setClauses, "expires_at = NULL")
	} else if in.ExpiresInDays != nil {
		days := *in.ExpiresInDays
		if days < 0 || days > portalMaxExpiryDays {
			return nil, fmt.Errorf("%w: expires_in_days must be between 0 and %d", ErrInvalidInput, portalMaxExpiryDays)
		}
		if days == 0 {
			setClauses = append(setClauses, "expires_at = NULL")
		} else {
			exp := now.Add(time.Duration(days) * 24 * time.Hour)
			setClauses = append(setClauses, fmt.Sprintf("expires_at = $%d", argIdx))
			args = append(args, exp)
			argIdx++
		}
	}

	if in.Revoked != nil {
		if *in.Revoked {
			setClauses = append(setClauses, "revoked_at = COALESCE(revoked_at, now())")
		} else {
			setClauses = append(setClauses, "revoked_at = NULL")
		}
		bumpPasswordVersion = true
	}

	if bumpPasswordVersion {
		setClauses = append(setClauses, "password_version = password_version + 1")
	}

	query := fmt.Sprintf(`
		UPDATE share_links
		SET %s
		WHERE id = $1::uuid AND space_id = $2::uuid AND target_type IN ('space', 'folder')
		RETURNING id::text, target_type, target_path,
		          COALESCE(NULLIF(title, ''), NULLIF(label, ''), ''),
		          COALESCE(subtitle, ''),
		          (password_hash IS NOT NULL AND password_hash <> ''),
		          expires_at, revoked_at, created_at, updated_at
	`, strings.Join(setClauses, ", "))

	var (
		item      PortalShareLink
		expiresAt sql.NullTime
		revokedAt sql.NullTime
	)
	err = s.pool.QueryRow(ctx, query, args...).Scan(
		&item.ID, &item.TargetType, &item.TargetPath,
		&item.Title, &item.Subtitle, &item.HasPassword,
		&expiresAt, &revokedAt, &item.CreatedAt, &item.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrPortalNotFound
		}
		return nil, fmt.Errorf("kb: update portal share link: %w", err)
	}
	item.CreatedAt = item.CreatedAt.UTC()
	item.UpdatedAt = item.UpdatedAt.UTC()
	if expiresAt.Valid {
		t := expiresAt.Time.UTC()
		item.ExpiresAt = &t
	}
	if revokedAt.Valid {
		t := revokedAt.Time.UTC()
		item.RevokedAt = &t
	}
	item.Status = computePortalStatus(item.RevokedAt, item.ExpiresAt, time.Now().UTC())
	return &item, nil
}

// DeletePortalLink permanently removes a share link (immediately invalidating token & cookies).
func (s *VFSService) DeletePortalLink(ctx context.Context, spaceSlug, linkID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(linkID)); err != nil {
		return ErrPortalNotFound
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM share_links
		WHERE id = $1::uuid AND space_id = $2::uuid AND target_type IN ('space', 'folder')
	`, linkID, space.ID)
	if err != nil {
		return fmt.Errorf("kb: delete portal share link: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrPortalNotFound
	}
	return nil
}

// ResolvePortalLinkByToken looks up an active (non-revoked, non-expired) portal by raw token.
func (s *VFSService) ResolvePortalLinkByToken(ctx context.Context, rawToken string) (*PortalResolvedLink, error) {
	trimmed := strings.TrimSpace(rawToken)
	if trimmed == "" {
		return nil, ErrPortalNotFound
	}
	return s.resolvePortalLink(ctx, "sl.token_hash = $1", HashPortalToken(trimmed))
}

// ResolvePortalLinkByID looks up an active (non-revoked, non-expired) portal by share_links.id.
func (s *VFSService) ResolvePortalLinkByID(ctx context.Context, linkID string) (*PortalResolvedLink, error) {
	if _, err := uuid.Parse(strings.TrimSpace(linkID)); err != nil {
		return nil, ErrPortalNotFound
	}
	return s.resolvePortalLink(ctx, "sl.id = $1::uuid", strings.TrimSpace(linkID))
}

func (s *VFSService) resolvePortalLink(ctx context.Context, whereExpr string, arg any) (*PortalResolvedLink, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	query := fmt.Sprintf(`
		SELECT sl.id::text, sl.org_id::text, sl.space_id::text,
		       sp.slug, COALESCE(sp.name, ''), COALESCE(sp.description, ''),
		       sl.target_type, sl.target_id::text, COALESCE(sl.target_path, ''),
		       COALESCE(NULLIF(sl.title, ''), NULLIF(sl.label, ''), ''),
		       COALESCE(sl.subtitle, ''),
		       COALESCE(sl.password_hash, ''),
		       COALESCE(sl.password_version, 1),
		       sl.expires_at, sl.revoked_at
		FROM share_links sl
		JOIN spaces sp ON sp.id = sl.space_id
		WHERE %s
		  AND sl.target_type IN ('space', 'folder')
		LIMIT 1
	`, whereExpr)

	var (
		link      PortalResolvedLink
		expiresAt sql.NullTime
		revokedAt sql.NullTime
	)
	err := s.pool.QueryRow(ctx, query, arg).Scan(
		&link.ID, &link.OrgID, &link.SpaceID,
		&link.SpaceSlug, &link.SpaceName, &link.SpaceDescription,
		&link.TargetType, &link.TargetID, &link.RootFolderPath,
		&link.Title, &link.Subtitle,
		&link.PasswordHash, &link.PasswordVersion,
		&expiresAt, &revokedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrPortalNotFound
		}
		return nil, fmt.Errorf("kb: resolve portal link: %w", err)
	}
	if revokedAt.Valid {
		return nil, ErrPortalNotFound
	}
	if expiresAt.Valid {
		t := expiresAt.Time.UTC()
		if !t.After(time.Now().UTC()) {
			return nil, ErrPortalNotFound
		}
		link.ExpiresAt = &t
	}
	link.HasPassword = strings.TrimSpace(link.PasswordHash) != ""

	// Live defense for folder-scoped portals: verify folder still exists, is not hidden, and is not ACL-restricted.
	if link.TargetType == PortalTargetFolder {
		var liveRelPath, displayTitle, summary string
		var portalVisible bool
		fErr := s.pool.QueryRow(ctx, `
			SELECT rel_path, COALESCE(display_title, ''), COALESCE(summary, ''), COALESCE(portal_visible, true)
			FROM space_folders
			WHERE id = $1::uuid AND space_id = $2::uuid AND deleted_at IS NULL
			LIMIT 1
		`, link.TargetID, link.SpaceID).Scan(&liveRelPath, &displayTitle, &summary, &portalVisible)
		if fErr != nil {
			if errors.Is(fErr, pgx.ErrNoRows) {
				return nil, ErrPortalNotFound
			}
			return nil, fmt.Errorf("kb: resolve portal target folder: %w", fErr)
		}
		cleanRoot, pErr := sanitizeRelPath(liveRelPath, false)
		if pErr != nil || !portalVisible {
			return nil, ErrPortalNotFound
		}
		folderMap, fmErr := s.loadSpaceFoldersMap(ctx, link.SpaceID)
		if fmErr != nil {
			return nil, fmErr
		}
		if isPathHiddenByPortalVisibility(cleanRoot, true, folderMap) {
			return nil, ErrPortalNotFound
		}
		if _, aclErr := s.EnforcePublicChannelPathACL(ctx, link.SpaceID, cleanRoot, true, ACLPermRead); aclErr != nil {
			return nil, ErrPortalNotFound
		}
		link.RootFolderPath = cleanRoot
		link.RootFolderTitle = displayTitle
		link.RootFolderSummary = summary
	}

	return &link, nil
}

type portalFolderRow struct {
	RelPath            string
	DisplayTitle       string
	Summary            string
	StorefrontFilePath string
	PortalVisible      bool
	PortalSortOrder    int
}

func (s *VFSService) loadSpaceFoldersMap(ctx context.Context, spaceID string) (map[string]portalFolderRow, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT rel_path, COALESCE(display_title, ''), COALESCE(summary, ''),
		       COALESCE(storefront_file_path, ''), COALESCE(portal_visible, true),
		       COALESCE(portal_sort_order, 0)
		FROM space_folders
		WHERE space_id = $1::uuid AND deleted_at IS NULL
	`, spaceID)
	if err != nil {
		return nil, fmt.Errorf("kb: load portal space folders: %w", err)
	}
	defer rows.Close()

	out := make(map[string]portalFolderRow)
	for rows.Next() {
		var r portalFolderRow
		if err := rows.Scan(
			&r.RelPath, &r.DisplayTitle, &r.Summary,
			&r.StorefrontFilePath, &r.PortalVisible, &r.PortalSortOrder,
		); err != nil {
			return nil, fmt.Errorf("kb: scan portal space folder: %w", err)
		}
		clean := strings.Trim(strings.TrimSpace(r.RelPath), "/")
		if clean == "" {
			continue
		}
		r.RelPath = clean
		out[clean] = r
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *VFSService) ensureSpaceFolderRowID(ctx context.Context, spaceID, cleanFolder string) (string, error) {
	var id string
	err := s.pool.QueryRow(ctx, `
		SELECT id::text FROM space_folders
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		LIMIT 1
	`, spaceID, cleanFolder).Scan(&id)
	if err == nil && id != "" {
		return id, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("kb: lookup folder id: %w", err)
	}
	// Ensure ancestor + target folder rows exist (never inserting rel_path='').
	parts := strings.Split(cleanFolder, "/")
	cur := ""
	for _, seg := range parts {
		if cur == "" {
			cur = seg
		} else {
			cur = cur + "/" + seg
		}
		_, insErr := s.pool.Exec(ctx, `
			INSERT INTO space_folders (space_id, rel_path, created_at, updated_at)
			VALUES ($1::uuid, $2, now(), now())
			ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL DO NOTHING
		`, spaceID, cur)
		if insErr != nil {
			return "", fmt.Errorf("kb: ensure folder row %q: %w", cur, insErr)
		}
	}
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text FROM space_folders
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		LIMIT 1
	`, spaceID, cleanFolder).Scan(&id); err != nil {
		return "", fmt.Errorf("kb: reload folder id: %w", err)
	}
	return id, nil
}

func isPathHiddenByPortalVisibility(relPath string, isDir bool, folders map[string]portalFolderRow) bool {
	if len(folders) == 0 || relPath == "" {
		return false
	}
	checkPath := relPath
	if !isDir {
		dir := path.Dir(relPath)
		if dir == "." || dir == "/" {
			return false
		}
		checkPath = dir
	}
	cur := checkPath
	for cur != "" && cur != "." && cur != "/" {
		if row, ok := folders[cur]; ok && !row.PortalVisible {
			return true
		}
		parent := path.Dir(cur)
		if parent == cur || parent == "." || parent == "/" {
			break
		}
		cur = parent
	}
	return false
}

func isPathRestrictedByPolicies(relPath string, isDir bool, policies []ACLPolicy) bool {
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, relPath, isDir) {
			return true
		}
	}
	return false
}

type portalVisibleDocRecord struct {
	FileID             string
	SpaceRelPath       string
	PortalRelPath      string
	Title              string
	PublishedVersionNo int
	UpdatedAt          time.Time
}

type portalScopeSnapshot struct {
	Folders      map[string]portalFolderRow
	Policies     []ACLPolicy
	Docs         []portalVisibleDocRecord
	BySpacePath  map[string]portalVisibleDocRecord
	ByPortalPath map[string]portalVisibleDocRecord
	LinkCtx      portalLinkContext
}

// loadPortalScopeSnapshot fetches all portal-visible published Markdown docs in 3 single queries (zero N+1),
// strictly enforcing S4 Locks #1 (published_only + no raw_archive), #2 (restricted ACL), and #3 (prefix + portal_visible).
func (s *VFSService) loadPortalScopeSnapshot(ctx context.Context, link *PortalResolvedLink) (*portalScopeSnapshot, error) {
	folders, err := s.loadSpaceFoldersMap(ctx, link.SpaceID)
	if err != nil {
		return nil, err
	}
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, link.SpaceID)
	if err != nil {
		return nil, err
	}

	var rows pgx.Rows
	if link.TargetType == PortalTargetFolder {
		likePrefix := escapeLikePrefix(link.RootFolderPath) + "/%"
		rows, err = s.pool.Query(ctx, `
			SELECT sf.id::text, sf.rel_path, sf.mime_type,
			       g.published_version_no, COALESCE(g.published_at, sf.updated_at),
			       COALESCE(fts.title, '')
			FROM space_files sf
			JOIN kb_doc_governance g ON g.file_id = sf.id
			LEFT JOIN space_file_fts fts ON fts.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND COALESCE(sf.source_role, '') <> 'raw_archive'
			  AND g.published_version_no IS NOT NULL
			  AND g.published_version_no > 0
			  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
			  AND sf.rel_path LIKE $2 ESCAPE '\'
			ORDER BY sf.rel_path ASC
		`, link.SpaceID, likePrefix)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT sf.id::text, sf.rel_path, sf.mime_type,
			       g.published_version_no, COALESCE(g.published_at, sf.updated_at),
			       COALESCE(fts.title, '')
			FROM space_files sf
			JOIN kb_doc_governance g ON g.file_id = sf.id
			LEFT JOIN space_file_fts fts ON fts.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND COALESCE(sf.source_role, '') <> 'raw_archive'
			  AND g.published_version_no IS NOT NULL
			  AND g.published_version_no > 0
			  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
			ORDER BY sf.rel_path ASC
		`, link.SpaceID)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: query portal visible docs: %w", err)
	}
	defer rows.Close()

	snap := &portalScopeSnapshot{
		Folders:      folders,
		Policies:     policies,
		Docs:         make([]portalVisibleDocRecord, 0),
		BySpacePath:  make(map[string]portalVisibleDocRecord),
		ByPortalPath: make(map[string]portalVisibleDocRecord),
		LinkCtx: portalLinkContext{
			SpaceSlug:      link.SpaceSlug,
			RootFolderPath: link.RootFolderPath,
			BySpacePath:    make(map[string]portalVisibleDoc),
			BySpacePathLow: make(map[string]portalVisibleDoc),
			ByFileID:       make(map[string]portalVisibleDoc),
		},
	}

	rootPrefixWithSlash := ""
	if link.TargetType == PortalTargetFolder {
		rootPrefixWithSlash = link.RootFolderPath + "/"
	}

	for rows.Next() {
		var (
			fileID, relPath, mimeType, ftsTitle string
			pubVer                              int
			updatedAt                           time.Time
		)
		if err := rows.Scan(&fileID, &relPath, &mimeType, &pubVer, &updatedAt, &ftsTitle); err != nil {
			return nil, fmt.Errorf("kb: scan portal visible doc: %w", err)
		}
		// Only living Markdown handbooks are exposed in the reading portal.
		if !IsMarkdownFile(relPath, mimeType) {
			continue
		}
		cleanSpacePath, pErr := sanitizeRelPath(relPath, false)
		if pErr != nil {
			continue
		}
		// Lock #3a: strict directory prefix lock for folder portals.
		portalPath := cleanSpacePath
		if link.TargetType == PortalTargetFolder {
			if !strings.HasPrefix(cleanSpacePath, rootPrefixWithSlash) {
				continue
			}
			portalPath = strings.TrimPrefix(cleanSpacePath, rootPrefixWithSlash)
			if portalPath == "" {
				continue
			}
		}
		// Lock #3b: exclude portal_visible = false folders & all descendants.
		if isPathHiddenByPortalVisibility(cleanSpacePath, false, folders) {
			continue
		}
		// Lock #2: enforce public channel ACL (exclude any restricted path/folder).
		if isPathRestrictedByPolicies(cleanSpacePath, false, policies) {
			continue
		}

		title := strings.TrimSpace(ftsTitle)
		if title == "" {
			title = trimMarkdownExt(path.Base(portalPath))
		}
		rec := portalVisibleDocRecord{
			FileID:             fileID,
			SpaceRelPath:       cleanSpacePath,
			PortalRelPath:      portalPath,
			Title:              title,
			PublishedVersionNo: pubVer,
			UpdatedAt:          updatedAt.UTC(),
		}
		snap.Docs = append(snap.Docs, rec)
		snap.BySpacePath[cleanSpacePath] = rec
		snap.ByPortalPath[portalPath] = rec

		vis := portalVisibleDoc{
			FileID:             fileID,
			SpaceRelPath:       cleanSpacePath,
			PortalRelPath:      portalPath,
			Title:              title,
			PublishedVersionNo: pubVer,
			UpdatedAtRFC3339:   rec.UpdatedAt.Format(time.RFC3339),
		}
		snap.LinkCtx.BySpacePath[cleanSpacePath] = vis
		snap.LinkCtx.BySpacePathLow[strings.ToLower(cleanSpacePath)] = vis
		snap.LinkCtx.ByFileID[strings.ToLower(fileID)] = vis
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return snap, nil
}

// GetPortalTree returns the 4-locked directory & handbook tree plus optional zero-token PG17 FTS search hits.
func (s *VFSService) GetPortalTree(ctx context.Context, link *PortalResolvedLink, rawQuery string) (*PortalTreeResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if link == nil {
		return nil, ErrPortalNotFound
	}

	snap, err := s.loadPortalScopeSnapshot(ctx, link)
	if err != nil {
		return nil, err
	}

	meta := BuildPortalMeta(link, true)
	nodes := buildPortalTreeHierarchy(link, snap)
	defaultDocPath := selectPortalDefaultDocPath(link, snap)

	q := strings.TrimSpace(rawQuery)
	if utf8.RuneCountInString(q) > portalMaxSearchQueryRune {
		q = string([]rune(q)[:portalMaxSearchQueryRune])
	}

	searchHits := make([]PortalSearchHit, 0)
	if q != "" && len(snap.Docs) > 0 {
		hits, sErr := s.searchPortalFTS(ctx, link, snap, q)
		if sErr != nil {
			return nil, sErr
		}
		searchHits = hits
	}

	return &PortalTreeResult{
		Title:          meta.Title,
		DefaultDocPath: defaultDocPath,
		Nodes:          nodes,
		TotalDocs:      len(snap.Docs),
		Query:          q,
		SearchHits:     searchHits,
	}, nil
}

// searchPortalFTS executes zero-token native PG17 FTS against published snapshots only,
// and intersects every result with snap.BySpacePath (enforcing all 4 S4 security locks).
func (s *VFSService) searchPortalFTS(
	ctx context.Context,
	link *PortalResolvedLink,
	snap *portalScopeSnapshot,
	query string,
) ([]PortalSearchHit, error) {
	escapedLike := escapeLikePrefix(query)
	var (
		rows pgx.Rows
		err  error
	)
	if link.TargetType == PortalTargetFolder {
		likePrefix := escapeLikePrefix(link.RootFolderPath) + "/%"
		prefixOffset := utf8.RuneCountInString(link.RootFolderPath) + 2 // 1-based UTF-8 char index after "root/"
		rows, err = s.pool.Query(ctx, `
			SELECT sf.rel_path, COALESCE(fts.title, ''), COALESCE(fts.excerpt, ''),
			       COALESCE(ts_rank_cd(fts.search_tokens, plainto_tsquery('simple', $2)), 0.0) AS rank
			FROM space_files sf
			JOIN kb_doc_governance g ON g.file_id = sf.id
			JOIN space_file_fts fts ON fts.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND COALESCE(sf.source_role, '') <> 'raw_archive'
			  AND g.published_version_no IS NOT NULL
			  AND g.published_version_no > 0
			  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
			  AND fts.lifecycle_status = 'published'
			  AND sf.rel_path LIKE $4 ESCAPE '\'
			  AND (
			      fts.search_tokens @@ plainto_tsquery('simple', $2)
			      OR fts.title ILIKE '%' || $3 || '%' ESCAPE '\'
			      OR fts.excerpt ILIKE '%' || $3 || '%' ESCAPE '\'
			      OR substr(sf.rel_path, $5::int) ILIKE '%' || $3 || '%' ESCAPE '\'
			  )
			ORDER BY rank DESC, COALESCE(g.published_at, sf.updated_at) DESC
			LIMIT $6
		`, link.SpaceID, query, escapedLike, likePrefix, prefixOffset, portalMaxSearchHits*2)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT sf.rel_path, COALESCE(fts.title, ''), COALESCE(fts.excerpt, ''),
			       COALESCE(ts_rank_cd(fts.search_tokens, plainto_tsquery('simple', $2)), 0.0) AS rank
			FROM space_files sf
			JOIN kb_doc_governance g ON g.file_id = sf.id
			JOIN space_file_fts fts ON fts.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND COALESCE(sf.source_role, '') <> 'raw_archive'
			  AND g.published_version_no IS NOT NULL
			  AND g.published_version_no > 0
			  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
			  AND fts.lifecycle_status = 'published'
			  AND (
			      fts.search_tokens @@ plainto_tsquery('simple', $2)
			      OR fts.title ILIKE '%' || $3 || '%' ESCAPE '\'
			      OR fts.excerpt ILIKE '%' || $3 || '%' ESCAPE '\'
			      OR sf.rel_path ILIKE '%' || $3 || '%' ESCAPE '\'
			  )
			ORDER BY rank DESC, COALESCE(g.published_at, sf.updated_at) DESC
			LIMIT $4
		`, link.SpaceID, query, escapedLike, portalMaxSearchHits*2)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: portal PG17 FTS search: %w", err)
	}
	defer rows.Close()

	hits := make([]PortalSearchHit, 0)
	for rows.Next() {
		var relPath, ftsTitle, excerpt string
		var rank float64
		if err := rows.Scan(&relPath, &ftsTitle, &excerpt, &rank); err != nil {
			return nil, fmt.Errorf("kb: scan portal FTS hit: %w", err)
		}
		// Intersect with 4-locked visible docs snapshot (Lock #1 + #2 + #3).
		doc, ok := snap.BySpacePath[relPath]
		if !ok {
			continue
		}
		// Apply Lock #4 sanitization to snippet so restricted [[...]] / fdb:// never leak in search previews,
		// then strip raw Markdown syntax so search hits render clean plain-text excerpts.
		safeExcerpt := sanitizePortalMarkdown(excerpt, doc.SpaceRelPath, snap.LinkCtx)
		plainExcerpt := stripMarkdownForSnippet(safeExcerpt)
		snippet := buildSnippet(plainExcerpt, query, 220)
		title := strings.TrimSpace(ftsTitle)
		if title == "" {
			title = doc.Title
		}
		updated := doc.UpdatedAt
		hits = append(hits, PortalSearchHit{
			Path:      doc.PortalRelPath,
			Title:     title,
			Snippet:   snippet,
			UpdatedAt: &updated,
		})
		if len(hits) >= portalMaxSearchHits {
			break
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return hits, nil
}

// GetPortalDoc reads a single published document strictly enforcing all 4 S4 security locks.
// Any violation (unpublished, restricted ACL, hidden folder, out-of-scope, path traversal) returns ErrPortalDocNotFound (404).
func (s *VFSService) GetPortalDoc(ctx context.Context, link *PortalResolvedLink, portalRelPath string) (*PortalDocResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if link == nil {
		return nil, ErrPortalNotFound
	}

	// Lock #3: strict path normalization rejecting .., leading /, \, NUL, empty.
	cleanPortalPath, err := sanitizeRelPath(portalRelPath, false)
	if err != nil {
		return nil, ErrPortalDocNotFound
	}
	spaceRelPath := cleanPortalPath
	if link.TargetType == PortalTargetFolder {
		spaceRelPath = link.RootFolderPath + "/" + cleanPortalPath
		if !strings.HasPrefix(spaceRelPath, link.RootFolderPath+"/") {
			return nil, ErrPortalDocNotFound
		}
	}

	// Lock #2: explicit EnforcePublicChannelPathACL check (zero existence oracle -> 404).
	if _, aclErr := s.EnforcePublicChannelPathACL(ctx, link.SpaceID, spaceRelPath, false, ACLPermRead); aclErr != nil {
		return nil, ErrPortalDocNotFound
	}

	snap, err := s.loadPortalScopeSnapshot(ctx, link)
	if err != nil {
		return nil, err
	}
	doc, ok := snap.BySpacePath[spaceRelPath]
	if !ok || doc.PublishedVersionNo <= 0 {
		return nil, ErrPortalDocNotFound
	}

	// Lock #1: read ONLY immutable published_version_no bytes (NEVER working copy / candidate draft!).
	space := spaceRecord{
		ID:          link.SpaceID,
		OrgID:       link.OrgID,
		Slug:        link.SpaceSlug,
		Name:        link.SpaceName,
		Description: link.SpaceDescription,
	}
	rawBytes, err := s.ReadVersionBytes(ctx, space, doc.FileID, doc.SpaceRelPath, doc.PublishedVersionNo)
	if err != nil {
		// Fail-closed: never fall back to working copy.
		return nil, ErrPortalDocNotFound
	}
	if int64(len(rawBytes)) > MaxTextPreviewBytes {
		return nil, ErrTooLarge
	}

	// Lock #4: server-side rewrite/strip of [[...]], fdb://, and out-of-scope relative links.
	safeMD := sanitizePortalMarkdown(string(rawBytes), doc.SpaceRelPath, snap.LinkCtx)
	title := extractDocumentTitle(doc.PortalRelPath, []byte(safeMD))
	if strings.TrimSpace(title) == "" {
		title = doc.Title
	}
	if strings.TrimSpace(title) == "" {
		title = trimMarkdownExt(filepath.Base(doc.PortalRelPath))
	}

	return &PortalDocResult{
		Path:               doc.PortalRelPath,
		Title:              title,
		ContentMD:          safeMD,
		UpdatedAt:          doc.UpdatedAt,
		PublishedVersionNo: doc.PublishedVersionNo,
	}, nil
}

type portalTreeBuilder struct {
	path      string
	spacePath string
	name      string
	title     string
	summary   string
	sortOrder int
	dirs      map[string]*portalTreeBuilder
	files     []PortalTreeNode
}

func buildPortalTreeHierarchy(link *PortalResolvedLink, snap *portalScopeSnapshot) []PortalTreeNode {
	root := &portalTreeBuilder{dirs: make(map[string]*portalTreeBuilder)}

	for _, doc := range snap.Docs {
		parts := strings.Split(doc.PortalRelPath, "/")
		cur := root
		portalDir := ""
		for i := 0; i < len(parts)-1; i++ {
			seg := parts[i]
			if portalDir == "" {
				portalDir = seg
			} else {
				portalDir = portalDir + "/" + seg
			}
			spaceDir := portalDir
			if link.TargetType == PortalTargetFolder {
				spaceDir = link.RootFolderPath + "/" + portalDir
			}
			child, exists := cur.dirs[seg]
			if !exists {
				title := seg
				summary := ""
				sortOrder := 0
				if fm, ok := snap.Folders[spaceDir]; ok {
					if strings.TrimSpace(fm.DisplayTitle) != "" {
						title = strings.TrimSpace(fm.DisplayTitle)
					}
					summary = strings.TrimSpace(fm.Summary)
					sortOrder = fm.PortalSortOrder
				}
				child = &portalTreeBuilder{
					path:      portalDir,
					spacePath: spaceDir,
					name:      seg,
					title:     title,
					summary:   summary,
					sortOrder: sortOrder,
					dirs:      make(map[string]*portalTreeBuilder),
				}
				cur.dirs[seg] = child
			}
			cur = child
		}
		updated := doc.UpdatedAt
		cur.files = append(cur.files, PortalTreeNode{
			Path:      doc.PortalRelPath,
			Name:      parts[len(parts)-1],
			Title:     doc.Title,
			IsDir:     false,
			UpdatedAt: &updated,
		})
	}

	return flattenPortalTreeBuilder(root)
}

func flattenPortalTreeBuilder(b *portalTreeBuilder) []PortalTreeNode {
	dirList := make([]*portalTreeBuilder, 0, len(b.dirs))
	for _, d := range b.dirs {
		dirList = append(dirList, d)
	}
	sort.Slice(dirList, func(i, j int) bool {
		if dirList[i].sortOrder != dirList[j].sortOrder {
			return dirList[i].sortOrder < dirList[j].sortOrder
		}
		return strings.ToLower(dirList[i].name) < strings.ToLower(dirList[j].name)
	})

	sort.Slice(b.files, func(i, j int) bool {
		ri := isStorefrontIndexFile(b.files[i].Name)
		rj := isStorefrontIndexFile(b.files[j].Name)
		if ri != rj {
			return ri
		}
		return strings.ToLower(b.files[i].Name) < strings.ToLower(b.files[j].Name)
	})

	out := make([]PortalTreeNode, 0, len(b.files)+len(dirList))
	// Place root README/index files first, then folders, then remaining files.
	for _, f := range b.files {
		if isStorefrontIndexFile(f.Name) {
			out = append(out, f)
		}
	}
	for _, d := range dirList {
		children := flattenPortalTreeBuilder(d)
		if len(children) == 0 {
			continue
		}
		out = append(out, PortalTreeNode{
			Path:     d.path,
			Name:     d.name,
			Title:    d.title,
			Summary:  d.summary,
			IsDir:    true,
			Children: children,
		})
	}
	for _, f := range b.files {
		if !isStorefrontIndexFile(f.Name) {
			out = append(out, f)
		}
	}
	return out
}

func isStorefrontIndexFile(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "readme.md", "index.md", "_index.md":
		return true
	default:
		return false
	}
}

func selectPortalDefaultDocPath(link *PortalResolvedLink, snap *portalScopeSnapshot) string {
	if len(snap.Docs) == 0 {
		return ""
	}
	// 1. Explicit storefront_file_path for folder portal
	if link.TargetType == PortalTargetFolder {
		if fm, ok := snap.Folders[link.RootFolderPath]; ok && strings.TrimSpace(fm.StorefrontFilePath) != "" {
			if expSpacePath, err := resolveExplicitStorefrontPath(link.RootFolderPath, fm.StorefrontFilePath); err == nil {
				if doc, exists := snap.BySpacePath[expSpacePath]; exists {
					return doc.PortalRelPath
				}
			}
		}
	}
	// 2. Root-level README.md / index.md / _index.md
	for _, candidate := range []string{"README.md", "readme.md", "index.md", "_index.md"} {
		for _, doc := range snap.Docs {
			if strings.EqualFold(doc.PortalRelPath, candidate) {
				return doc.PortalRelPath
			}
		}
	}
	// 3. First visible doc in deterministic order
	return snap.Docs[0].PortalRelPath
}
