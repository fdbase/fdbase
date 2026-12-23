package drivers

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"sort"
	"strings"
	"time"
)

var (
	ErrInvalidPath     = errors.New("storage: invalid or escaping path")
	ErrSymlinkRejected = errors.New("storage: symbolic link target rejected")
	ErrStorageClosed   = errors.New("storage: driver is closed")
)

// FileInfo describes a file or directory stored inside LocalRootStorage.
type FileInfo struct {
	RelPath string      `json:"rel_path"`
	Name    string      `json:"name"`
	Size    int64       `json:"size"`
	IsDir   bool        `json:"is_dir"`
	Mode    fs.FileMode `json:"mode"`
	ModTime time.Time   `json:"mod_time"`
}

// LocalRootStorage provides os.Root-confined local POSIX file storage
// (kernel-level openat2/O_NOFOLLOW directory descriptor confinement) to eliminate
// symlink TOCTOU escape vulnerabilities.
type LocalRootStorage struct {
	root *os.Root
	dir  string
}

// NewLocalRootStorage opens (creating if absent) rootDir as an os.Root confined storage backend.
func NewLocalRootStorage(rootDir string) (*LocalRootStorage, error) {
	if strings.TrimSpace(rootDir) == "" {
		return nil, fmt.Errorf("%w: empty root directory", ErrInvalidPath)
	}
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		return nil, fmt.Errorf("storage: ensure root dir: %w", err)
	}
	r, err := os.OpenRoot(rootDir)
	if err != nil {
		return nil, fmt.Errorf("storage: open os.Root: %w", err)
	}
	return &LocalRootStorage{
		root: r,
		dir:  rootDir,
	}, nil
}

func (s *LocalRootStorage) Name() string { return "local-os-root" }

// RootDir returns the host path originally opened by this LocalRootStorage.
func (s *LocalRootStorage) RootDir() string { return s.dir }

// Root returns the underlying os.Root handle owned by this LocalRootStorage.
// Callers must NOT close the returned *os.Root directly; call LocalRootStorage.Close instead.
func (s *LocalRootStorage) Root() *os.Root { return s.root }

// Close releases the underlying os.Root directory handle.
func (s *LocalRootStorage) Close() error {
	if s == nil || s.root == nil {
		return nil
	}
	return s.root.Close()
}

// Read reads the complete file contents via os.Root, rejecting any path or symlink escaping root.
func (s *LocalRootStorage) Read(ctx context.Context, relPath string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.root == nil {
		return nil, ErrStorageClosed
	}
	clean, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	data, err := s.root.ReadFile(clean)
	if err != nil {
		return nil, err
	}
	return data, nil
}

// WriteAtomic writes data to a temporary file inside the same parent directory through os.Root,
// fsyncs it, and atomically renames it into place. Parent directories are created via os.Root.MkdirAll.
func (s *LocalRootStorage) WriteAtomic(ctx context.Context, relPath string, data []byte, perm fs.FileMode) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.root == nil {
		return ErrStorageClosed
	}
	clean, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return err
	}
	if perm == 0 {
		perm = 0o644
	}

	parent := path.Dir(clean)
	if parent != "." && parent != "" {
		if err := s.root.MkdirAll(parent, 0o755); err != nil {
			return err
		}
	}

	// Refuse overwriting an existing symlink directly for defense-in-depth.
	if info, err := s.root.Lstat(clean); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s", ErrSymlinkRejected, clean)
		}
	}

	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return fmt.Errorf("storage: generate temp name: %w", err)
	}
	tmpName := ".fdbase-tmp-" + hex.EncodeToString(rnd[:])
	if parent != "." && parent != "" {
		tmpName = parent + "/" + tmpName
	}

	f, err := s.root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}

	cleanup := func() {
		_ = f.Close()
		_ = s.root.Remove(tmpName)
	}

	if _, err := f.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := f.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := f.Close(); err != nil {
		_ = s.root.Remove(tmpName)
		return err
	}
	if err := s.root.Rename(tmpName, clean); err != nil {
		_ = s.root.Remove(tmpName)
		return err
	}
	return nil
}

// Stat returns metadata for relPath confined strictly inside os.Root.
func (s *LocalRootStorage) Stat(ctx context.Context, relPath string) (FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return FileInfo{}, err
	}
	if s.root == nil {
		return FileInfo{}, ErrStorageClosed
	}
	clean, err := sanitizeRelPath(relPath, true)
	if err != nil {
		return FileInfo{}, err
	}
	info, err := s.root.Stat(clean)
	if err != nil {
		return FileInfo{}, err
	}
	displayRel := clean
	if displayRel == "." {
		displayRel = ""
	}
	return FileInfo{
		RelPath: displayRel,
		Name:    info.Name(),
		Size:    info.Size(),
		IsDir:   info.IsDir(),
		Mode:    info.Mode(),
		ModTime: info.ModTime().UTC(),
	}, nil
}

// Delete removes a file or empty directory confined inside os.Root.
func (s *LocalRootStorage) Delete(ctx context.Context, relPath string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.root == nil {
		return ErrStorageClosed
	}
	clean, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return err
	}
	return s.root.Remove(clean)
}

// List enumerates direct children of relDir via os.Root, sorting directories first then by name.
func (s *LocalRootStorage) List(ctx context.Context, relDir string) ([]FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.root == nil {
		return nil, ErrStorageClosed
	}
	clean, err := sanitizeRelPath(relDir, true)
	if err != nil {
		return nil, err
	}
	dirFile, err := s.root.Open(clean)
	if err != nil {
		return nil, err
	}
	defer dirFile.Close()

	entries, err := dirFile.ReadDir(-1)
	if err != nil {
		return nil, err
	}

	out := make([]FileInfo, 0, len(entries))
	for _, de := range entries {
		name := de.Name()
		if strings.HasPrefix(name, ".fdbase-tmp-") {
			continue
		}
		entryRel := name
		if clean != "." {
			entryRel = clean + "/" + name
		}
		// Resolve via os.Root.Stat so any symlink escaping root is skipped safely.
		info, statErr := s.root.Stat(entryRel)
		if statErr != nil {
			continue
		}
		out = append(out, FileInfo{
			RelPath: entryRel,
			Name:    name,
			Size:    info.Size(),
			IsDir:   info.IsDir(),
			Mode:    info.Mode(),
			ModTime: info.ModTime().UTC(),
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

func sanitizeRelPath(raw string, allowRoot bool) (string, error) {
	hasBackslash := false
	for i := 0; i < len(raw); i++ {
		if raw[i] == 0 {
			return "", fmt.Errorf("%w: null byte", ErrInvalidPath)
		}
		if raw[i] == '\\' {
			hasBackslash = true
		}
	}
	normalized := raw
	if hasBackslash {
		normalized = strings.ReplaceAll(raw, "\\", "/")
	}
	if strings.HasPrefix(normalized, "/") {
		return "", fmt.Errorf("%w: absolute path not allowed", ErrInvalidPath)
	}
	if normalized == "" || normalized == "." {
		if allowRoot {
			return ".", nil
		}
		return "", fmt.Errorf("%w: empty path", ErrInvalidPath)
	}
	for i := 0; i < len(normalized); {
		slash := strings.IndexByte(normalized[i:], '/')
		var seg string
		if slash < 0 {
			seg = normalized[i:]
			i = len(normalized)
		} else {
			seg = normalized[i : i+slash]
			i += slash + 1
		}
		if seg == ".." {
			return "", fmt.Errorf("%w: parent traversal not allowed", ErrInvalidPath)
		}
	}
	clean := path.Clean(normalized)
	if clean == "." || clean == "/" {
		if allowRoot {
			return ".", nil
		}
		return "", fmt.Errorf("%w: path resolves to root", ErrInvalidPath)
	}
	if clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("%w: escapes root", ErrInvalidPath)
	}
	return clean, nil
}
