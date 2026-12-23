package kb

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const MaxTextPreviewBytes = 512 * 1024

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
	Content   string    `json:"content"`
	UpdatedAt time.Time `json:"updated_at"`
}

// SpaceDir returns the absolute on-disk path for a space mount under dataDir/spaces/<slug>.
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

// EnsureSpaceRoot ensures the space directory exists under dataDir/spaces/<slug>
// and seeds a starter README.md if empty.
func EnsureSpaceRoot(dataDir, spaceSlug, spaceName, spaceDesc string) (string, error) {
	root, err := SpaceDir(dataDir, spaceSlug)
	if err != nil {
		return "", err
	}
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

// ReadTextFile reads a text/markdown file inside a space up to MaxTextPreviewBytes using os.Root.
func (s *VFSService) ReadTextFile(ctx context.Context, spaceSlug, relPath string) (FileContent, error) {
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return FileContent{}, fmt.Errorf("%w: %w", ErrPathEscape, err)
	}
	handle, err := s.getSpaceHandle(spaceSlug)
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
	if meta != nil {
		if meta.MimeType != "" {
			mimeType = meta.MimeType
		}
		if !meta.UpdatedAt.IsZero() {
			updatedAt = meta.UpdatedAt
		}
	}
	return FileContent{
		RelPath:   cleanPath,
		Name:      filepath.Base(cleanPath),
		SizeBytes: int64(len(raw)),
		MimeType:  mimeType,
		Content:   string(raw),
		UpdatedAt: updatedAt,
	}, nil
}
