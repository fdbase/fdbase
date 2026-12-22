package spaces

import (
	"errors"
	"fmt"
	"mime"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const maxPreviewBytes = 512 * 1024

var (
	ErrPathEscape = errors.New("path escapes space root")
	ErrIsDir      = errors.New("target is a directory")
	ErrTooLarge   = errors.New("file exceeds preview size limit")
)

// FileEntry describes a file or directory inside a Space VFS mount.
type FileEntry struct {
	Name      string    `json:"name"`
	RelPath   string    `json:"rel_path"`
	IsDir     bool      `json:"is_dir"`
	SizeBytes int64     `json:"size_bytes"`
	MimeType  string    `json:"mime_type"`
	UpdatedAt time.Time `json:"updated_at"`
}

// FileContent holds a file's metadata and text body for preview/editing.
type FileContent struct {
	RelPath   string    `json:"rel_path"`
	Name      string    `json:"name"`
	SizeBytes int64     `json:"size_bytes"`
	MimeType  string    `json:"mime_type"`
	Content   string    `json:"content"`
	UpdatedAt time.Time `json:"updated_at"`
}

// VFS provides sandboxed filesystem operations scoped strictly within <dataDir>/spaces/<slug>.
type VFS struct {
	dataDir string
}

// NewVFS creates a Space VFS backed by dataDir.
func NewVFS(dataDir string) *VFS {
	return &VFS{dataDir: dataDir}
}

// EnsureSpaceRoot ensures the space directory exists and seeds a starter README if empty.
func (v *VFS) EnsureSpaceRoot(spaceSlug, spaceName, spaceDesc string) (string, error) {
	root, err := v.spaceRoot(spaceSlug)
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

// SpaceDir returns the absolute on-disk path for a space mount.
func (v *VFS) SpaceDir(spaceSlug string) (string, error) {
	return v.spaceRoot(spaceSlug)
}

func (v *VFS) spaceRoot(spaceSlug string) (string, error) {
	if spaceSlug == "" || strings.ContainsAny(spaceSlug, "/\\.\x00") {
		return "", fmt.Errorf("%w: invalid space slug", ErrPathEscape)
	}
	base, err := filepath.Abs(filepath.Join(v.dataDir, "spaces"))
	if err != nil {
		return "", err
	}
	root := filepath.Join(base, spaceSlug)
	if err := ensureWithin(base, root); err != nil {
		return "", err
	}
	return root, nil
}

// Resolve maps a user-supplied relative path safely inside the space root.
func (v *VFS) Resolve(spaceSlug, relPath string) (string, string, error) {
	root, err := v.spaceRoot(spaceSlug)
	if err != nil {
		return "", "", err
	}
	if strings.ContainsRune(relPath, '\x00') {
		return "", "", fmt.Errorf("%w: null byte", ErrPathEscape)
	}

	cleaned := strings.TrimSpace(strings.ReplaceAll(relPath, "\\", "/"))
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return root, "", nil
	}

	for _, seg := range strings.Split(cleaned, "/") {
		if seg == ".." {
			return "", "", ErrPathEscape
		}
	}

	target := filepath.Join(root, filepath.FromSlash(cleaned))
	if err := ensureWithin(root, target); err != nil {
		return "", "", err
	}

	if err := checkNoSymlinkEscape(root, target); err != nil {
		return "", "", err
	}

	normalized, err := filepath.Rel(root, target)
	if err != nil {
		return "", "", ErrPathEscape
	}
	return target, filepath.ToSlash(normalized), nil
}

func checkNoSymlinkEscape(root, target string) error {
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		// Space root might not exist yet on first CreateFolder/ListEntries.
		return nil
	}
	cur := target
	for {
		info, err := os.Lstat(cur)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return ErrPathEscape
			}
			resolved, err := filepath.EvalSymlinks(cur)
			if err != nil {
				return ErrPathEscape
			}
			return ensureWithin(realRoot, resolved)
		}
		parent := filepath.Dir(cur)
		if parent == cur || len(parent) < len(root) {
			return nil
		}
		cur = parent
	}
}

func ensureWithin(root, target string) error {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return ErrPathEscape
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return ErrPathEscape
	}
	return nil
}

// ListEntries returns sorted directory entries (folders first, then files alphabetically).
func (v *VFS) ListEntries(spaceSlug, relDir string) ([]FileEntry, error) {
	target, normDir, err := v.Resolve(spaceSlug, relDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(target, 0o755); err != nil && normDir == "" {
		return nil, err
	}

	dirEntries, err := os.ReadDir(target)
	if err != nil {
		return nil, err
	}

	out := make([]FileEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		// Reject symlinks that resolve outside the space root.
		if de.Type()&os.ModeSymlink != 0 {
			continue
		}
		info, err := de.Info()
		if err != nil {
			continue
		}
		rel := de.Name()
		if normDir != "" {
			rel = normDir + "/" + de.Name()
		}
		mimeType := "inode/directory"
		if !de.IsDir() {
			mimeType = detectMime(de.Name())
		}
		out = append(out, FileEntry{
			Name:      de.Name(),
			RelPath:   rel,
			IsDir:     de.IsDir(),
			SizeBytes: info.Size(),
			MimeType:  mimeType,
			UpdatedAt: info.ModTime().UTC(),
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// CreateFolder creates a folder (and parent directories if needed) inside a space.
func (v *VFS) CreateFolder(spaceSlug, relPath string) (string, error) {
	target, norm, err := v.Resolve(spaceSlug, relPath)
	if err != nil {
		return "", err
	}
	if norm == "" {
		return "", ErrPathEscape
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return "", err
	}
	return norm, nil
}

// ReadFile reads a text/markdown file inside a space up to maxPreviewBytes.
func (v *VFS) ReadFile(spaceSlug, relPath string) (FileContent, error) {
	target, norm, err := v.Resolve(spaceSlug, relPath)
	if err != nil {
		return FileContent{}, err
	}
	if norm == "" {
		return FileContent{}, ErrIsDir
	}
	info, err := os.Lstat(target)
	if err != nil {
		return FileContent{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return FileContent{}, ErrPathEscape
	}
	if info.IsDir() {
		return FileContent{}, ErrIsDir
	}
	if info.Size() > maxPreviewBytes {
		return FileContent{}, ErrTooLarge
	}

	raw, err := os.ReadFile(target)
	if err != nil {
		return FileContent{}, err
	}
	return FileContent{
		RelPath:   norm,
		Name:      filepath.Base(target),
		SizeBytes: info.Size(),
		MimeType:  detectMime(target),
		Content:   string(raw),
		UpdatedAt: info.ModTime().UTC(),
	}, nil
}

// WriteFile writes or updates a file atomically inside a space.
func (v *VFS) WriteFile(spaceSlug, relPath, content string) (FileEntry, error) {
	target, norm, err := v.Resolve(spaceSlug, relPath)
	if err != nil {
		return FileEntry{}, err
	}
	if norm == "" {
		return FileEntry{}, ErrIsDir
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return FileEntry{}, err
	}

	tmp := target + ".sqtmp"
	if err := os.WriteFile(tmp, []byte(content), 0o644); err != nil {
		return FileEntry{}, err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return FileEntry{}, err
	}

	info, err := os.Stat(target)
	if err != nil {
		return FileEntry{}, err
	}
	return FileEntry{
		Name:      filepath.Base(target),
		RelPath:   norm,
		IsDir:     false,
		SizeBytes: info.Size(),
		MimeType:  detectMime(target),
		UpdatedAt: info.ModTime().UTC(),
	}, nil
}

// DeleteEntry deletes a file or directory tree inside a space (never deleting the space root).
func (v *VFS) DeleteEntry(spaceSlug, relPath string) error {
	target, norm, err := v.Resolve(spaceSlug, relPath)
	if err != nil {
		return err
	}
	if norm == "" {
		return ErrPathEscape
	}
	if _, err := os.Lstat(target); err != nil {
		return err
	}
	return os.RemoveAll(target)
}

func detectMime(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".md", ".markdown":
		return "text/markdown; charset=utf-8"
	case ".txt", ".log":
		return "text/plain; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	}
	if m := mime.TypeByExtension(ext); m != "" {
		return m
	}
	return "application/octet-stream"
}
