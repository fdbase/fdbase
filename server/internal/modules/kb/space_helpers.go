package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
)

const (
	MaxTextPreviewBytes = 512 * 1024
	defaultOrgUUID      = "00000000-0000-0000-0000-000000000010"
)

type spaceOrgIDContextKey struct{}

// WithSpaceOrgID explicitly scopes KB VFS space lookups to orgID (useful for background/job callers
// that do not carry an HTTP auth Principal in context).
func WithSpaceOrgID(ctx context.Context, orgID string) context.Context {
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return ctx
	}
	return context.WithValue(ctx, spaceOrgIDContextKey{}, orgID)
}

func orgIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(spaceOrgIDContextKey{}).(string); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	if p, ok := coreauth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
		return strings.TrimSpace(p.Org.ID)
	}
	return ""
}

func isSafeSpacePathSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	return !strings.ContainsAny(seg, "/\\\x00") && !strings.Contains(seg, "..")
}

var (
	ErrPathEscape = errors.New("path escapes space root")
	ErrIsDir      = errors.New("target is a directory")
	ErrTooLarge   = errors.New("file exceeds preview size limit")
)

// FileContent holds a file's metadata and text body for preview/editing.
type FileContent struct {
	RelPath   string    `json:"rel_path"`
	Name      string    `json:"name"`
	SizeBytes int64     `json:"size_bytes"`
	MimeType  string    `json:"mime_type"`
	SHA256    string    `json:"sha256,omitempty"`
	Content   string    `json:"content"`
	UpdatedAt time.Time `json:"updated_at"`
}

// SpaceDir returns the legacy on-disk path for a space mount under dataDir/spaces/<slug>.
func SpaceDir(dataDir, spaceSlug string) (string, error) {
	if spaceSlug == "" || strings.ContainsAny(spaceSlug, "/\\.\x00") {
		return "", fmt.Errorf("%w: invalid space slug", ErrPathEscape)
	}
	base, err := filepath.Abs(filepath.Join(dataDir, "spaces"))
	if err != nil {
		return "", err
	}
	root := filepath.Join(base, spaceSlug)
	rel, err := filepath.Rel(base, root)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", ErrPathEscape
	}
	return root, nil
}

// SpaceDirForMount resolves the absolute on-disk root for a space using Expand-and-Contract:
//   - Partitioned mount_path ("spaces/<org_id>/<space_id>") -> <dataDir>/spaces/<org_id>/<space_id>
//   - Non-default org spaces without a partitioned mount_path -> <dataDir>/spaces/<org_id>/<space_id>
//   - Legacy default-org mounts ("spaces/<slug>" or "<slug>") -> preserves <dataDir>/spaces/<slug>
func SpaceDirForMount(dataDir, mountPath, orgID, spaceID, spaceSlug string) (string, error) {
	base, err := filepath.Abs(filepath.Join(dataDir, "spaces"))
	if err != nil {
		return "", err
	}
	confine := func(parts ...string) (string, error) {
		for _, p := range parts {
			if !isSafeSpacePathSegment(p) {
				return "", fmt.Errorf("%w: invalid space path segment", ErrPathEscape)
			}
		}
		elems := append([]string{base}, parts...)
		root := filepath.Join(elems...)
		rel, err := filepath.Rel(base, root)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", ErrPathEscape
		}
		return root, nil
	}

	mp := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(mountPath)), "/")
	if strings.HasPrefix(mp, "spaces/") {
		rest := strings.TrimPrefix(mp, "spaces/")
		if parts := strings.Split(rest, "/"); len(parts) == 2 && isSafeSpacePathSegment(parts[0]) && isSafeSpacePathSegment(parts[1]) {
			return confine(parts[0], parts[1])
		}
	}

	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if orgID != "" && orgID != defaultOrgUUID && spaceID != "" {
		return confine(orgID, spaceID)
	}
	return SpaceDir(dataDir, spaceSlug)
}

// EnsureSpaceRoot ensures the space directory exists under dataDir/spaces/<slug>
// and seeds a starter README.md if empty.
func EnsureSpaceRoot(dataDir, spaceSlug, spaceName, spaceDesc string) (string, error) {
	root, err := SpaceDir(dataDir, spaceSlug)
	if err != nil {
		return "", err
	}
	return ensureSpaceRootDir(root, spaceName, spaceDesc)
}

// EnsureSpaceRootForMount ensures the partitioned (or legacy) space directory exists
// and seeds a starter README.md if empty.
func EnsureSpaceRootForMount(dataDir, mountPath, orgID, spaceID, spaceSlug, spaceName, spaceDesc string) (string, error) {
	root, err := SpaceDirForMount(dataDir, mountPath, orgID, spaceID, spaceSlug)
	if err != nil {
		return "", err
	}
	return ensureSpaceRootDir(root, spaceName, spaceDesc)
}

func ensureSpaceRootDir(root, spaceName, spaceDesc string) (string, error) {
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return "", err
	}
	if len(entries) == 0 {
		readmePath := filepath.Join(root, "README.md")
		body := fmt.Sprintf("# %s\n\n%s\n", spaceName, spaceDesc)
		if err := os.WriteFile(readmePath, []byte(body), 0o644); err != nil {
			return "", err
		}
	}
	return root, nil
}

// SpaceDir returns the absolute on-disk path for a space mount managed by VFSService.
func (s *VFSService) SpaceDir(spaceSlug string) (string, error) {
	return SpaceDir(s.dataDir, spaceSlug)
}

// EnsureSpaceRoot ensures the space directory exists and seeds a starter README.md if empty.
func (s *VFSService) EnsureSpaceRoot(spaceSlug, spaceName, spaceDesc string) (string, error) {
	return EnsureSpaceRoot(s.dataDir, spaceSlug, spaceName, spaceDesc)
}

// EnsureSpaceRootForMount ensures the partitioned (or legacy) space directory exists under VFSService.
func (s *VFSService) EnsureSpaceRootForMount(mountPath, orgID, spaceID, spaceSlug, spaceName, spaceDesc string) (string, error) {
	return EnsureSpaceRootForMount(s.dataDir, mountPath, orgID, spaceID, spaceSlug, spaceName, spaceDesc)
}

// ReadTextFile reads a text/markdown file inside a space up to MaxTextPreviewBytes using os.Root.
func (s *VFSService) ReadTextFile(ctx context.Context, spaceSlug, relPath string) (FileContent, error) {
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return FileContent{}, fmt.Errorf("%w: %w", ErrPathEscape, err)
	}
	handle, err := s.getSpaceHandleForContext(ctx, spaceSlug)
	if err != nil {
		return FileContent{}, err
	}
	info, err := handle.storage.Stat(ctx, cleanPath)
	if err != nil {
		if os.IsNotExist(err) {
			return FileContent{}, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return FileContent{}, err
	}
	if info.IsDir {
		return FileContent{}, ErrIsDir
	}
	if info.Size > MaxTextPreviewBytes {
		return FileContent{}, ErrTooLarge
	}
	raw, meta, err := s.ReadFile(ctx, spaceSlug, cleanPath)
	if err != nil {
		return FileContent{}, err
	}
	mimeType := detectMimeType(cleanPath)
	updatedAt := info.ModTime
	fileSHA256 := ""
	if meta != nil {
		if meta.MimeType != "" {
			mimeType = meta.MimeType
		}
		if !meta.UpdatedAt.IsZero() {
			updatedAt = meta.UpdatedAt
		}
		fileSHA256 = meta.SHA256
	}
	if fileSHA256 == "" {
		sum := sha256.Sum256(raw)
		fileSHA256 = hex.EncodeToString(sum[:])
	}
	return FileContent{
		RelPath:   cleanPath,
		Name:      filepath.Base(cleanPath),
		SizeBytes: int64(len(raw)),
		MimeType:  mimeType,
		SHA256:    fileSHA256,
		Content:   string(raw),
		UpdatedAt: updatedAt,
	}, nil
}
