package gitkb

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	defaultGitTimeout      = 2 * time.Minute
	defaultReadBlobMaxSize = 16 * 1024 * 1024 // 16 MiB hard ceiling to protect control-plane memory
	defaultLogLimit        = 20
	maxLogLimit            = 200
	defaultGrepLimit       = 50
	maxGrepLimit           = 500
)

var (
	reSafeSlug   = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	reSafeGitRef = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$`)
)

// GitAuth holds decrypted transient credentials used only for the duration of a single
// git subprocess invocation and never persisted or passed into Agent sandboxes.
type GitAuth struct {
	Mode   string // none | pat | oauth_app | deploy_key
	Secret string
}

// GitExecutor runs system `git` CLI commands as isolated read-only subprocesses
// with hooks, submodules, symlinks, and (by default) file:// protocol hard-disabled.
type GitExecutor struct {
	GitBin            string
	AllowFileProtocol bool
	CommandTimeout    time.Duration
}

// DefaultGitExecutor is the production-hardened GitExecutor with protocol.file.allow=never.
var DefaultGitExecutor = &GitExecutor{
	GitBin:            "git",
	AllowFileProtocol: false,
	CommandTimeout:    defaultGitTimeout,
}

// MirrorPath returns the canonical read-only bare mirror path:
//
//	<dataDir>/git/<space-slug>/<repo-slug>/mirror.git
//
// Bare mirrors are strictly kept outside Space VFS directories and never checked out.
func MirrorPath(dataDir, spaceSlug, repoSlug string) (string, error) {
	if strings.TrimSpace(dataDir) == "" {
		return "", fmt.Errorf("%w: dataDir is required", ErrInvalidInput)
	}
	if err := validatePathSlug("space_slug", spaceSlug); err != nil {
		return "", err
	}
	if err := validatePathSlug("repo_slug", repoSlug); err != nil {
		return "", err
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return "", fmt.Errorf("gitkb: resolve dataDir: %w", err)
	}
	return filepath.Join(absDataDir, "git", spaceSlug, repoSlug, "mirror.git"), nil
}

func validatePathSlug(field, slug string) error {
	if !reSafeSlug.MatchString(slug) || strings.Contains(slug, "..") {
		return fmt.Errorf("%w: invalid %s %q", ErrInvalidInput, field, slug)
	}
	return nil
}

func validateGitRef(ref string) error {
	if ref == "" {
		return nil
	}
	if !reSafeGitRef.MatchString(ref) || strings.Contains(ref, "..") || strings.Contains(ref, "@{") || strings.HasPrefix(ref, "-") {
		return fmt.Errorf("%w: invalid git ref %q", ErrInvalidInput, ref)
	}
	return nil
}

func sanitizeRepoPath(p string) (string, error) {
	cleaned := strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	cleaned = strings.TrimPrefix(cleaned, "./")
	if cleaned == "" || strings.HasPrefix(cleaned, "/") || strings.HasPrefix(cleaned, "-") {
		return "", fmt.Errorf("%w: invalid repository path %q", ErrInvalidInput, p)
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: unsafe repository path %q", ErrInvalidInput, p)
		}
	}
	return path.Clean(cleaned), nil
}

// BuildBaseArgs returns the mandatory security configuration flags prepended to every git invocation.
func (g *GitExecutor) BuildBaseArgs() []string {
	args := []string{
		"-c", "core.hooksPath=/dev/null",
		"-c", "submodule.recurse=false",
		"-c", "core.symlinks=false",
		"-c", "core.fsmonitor=false",
		"-c", "protocol.ext.allow=never",
	}
	if g == nil || !g.AllowFileProtocol {
		args = append(args, "-c", "protocol.file.allow=never")
	} else {
		args = append(args, "-c", "protocol.file.allow=always")
	}
	return args
}

func (g *GitExecutor) gitBin() string {
	if g != nil && strings.TrimSpace(g.GitBin) != "" {
		return g.GitBin
	}
	return "git"
}

func (g *GitExecutor) timeout() time.Duration {
	if g != nil && g.CommandTimeout > 0 {
		return g.CommandTimeout
	}
	return defaultGitTimeout
}

// run executes a git subprocess with a clean environment and hard security flags.
func (g *GitExecutor) run(ctx context.Context, auth *GitAuth, gitArgs ...string) ([]byte, []byte, error) {
	runCtx, cancel := context.WithTimeout(ctx, g.timeout())
	defer cancel()

	fullArgs := append(g.BuildBaseArgs(), gitArgs...)
	cmd := exec.CommandContext(runCtx, g.gitBin(), fullArgs...)

	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + os.TempDir(),
		"LC_ALL=C",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"SSH_ASKPASS=",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
	}

	var cleanup func()
	if auth != nil && auth.Secret != "" {
		switch auth.Mode {
		case AuthModePAT, AuthModeOAuthApp:
			// Pass HTTP Authorization header via GIT_CONFIG_* env vars so credentials
			// never appear in process argv (`ps`).
			basic := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + auth.Secret))
			env = append(env,
				"GIT_CONFIG_COUNT=1",
				"GIT_CONFIG_KEY_0=http.extraHeader",
				"GIT_CONFIG_VALUE_0=Authorization: Basic "+basic,
			)
		case AuthModeDeployKey:
			tmpDir, err := os.MkdirTemp("", "fdbase-git-ssh-*")
			if err != nil {
				return nil, nil, fmt.Errorf("gitkb: create transient ssh key dir: %w", err)
			}
			keyPath := filepath.Join(tmpDir, "id_key")
			if err := os.WriteFile(keyPath, []byte(auth.Secret+"\n"), 0o600); err != nil {
				_ = os.RemoveAll(tmpDir)
				return nil, nil, fmt.Errorf("gitkb: write transient ssh key: %w", err)
			}
			cleanup = func() { _ = os.RemoveAll(tmpDir) }
			env = append(env, fmt.Sprintf(
				"GIT_SSH_COMMAND=ssh -i %s -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o BatchMode=yes",
				keyPath,
			))
		}
	}
	if cleanup != nil {
		defer cleanup()
	}

	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
}

// SyncBareMirror performs an initial shallow bare clone or subsequent shallow fetch
// into mirrorDir using the production-hardened DefaultGitExecutor.
func SyncBareMirror(ctx context.Context, mirrorDir, remoteURL, ref string, depth int) (beforeSHA, afterSHA string, err error) {
	return DefaultGitExecutor.SyncBareMirror(ctx, mirrorDir, remoteURL, ref, depth, nil)
}

// SyncBareMirror clones (on first sync) or fetches (on subsequent syncs) a read-only bare mirror.
// No working tree is ever checked out.
func (g *GitExecutor) SyncBareMirror(ctx context.Context, mirrorDir, remoteURL, ref string, depth int, auth *GitAuth) (beforeSHA, afterSHA string, err error) {
	if strings.TrimSpace(mirrorDir) == "" {
		return "", "", fmt.Errorf("%w: mirrorDir is required", ErrInvalidInput)
	}
	if strings.TrimSpace(remoteURL) == "" {
		return "", "", fmt.Errorf("%w: remoteURL is required", ErrInvalidInput)
	}
	if err := validateGitRef(ref); err != nil {
		return "", "", err
	}
	if depth <= 0 {
		depth = DefaultCloneDepth
	}

	effectiveRemote := remoteURL
	if g != nil && g.AllowFileProtocol && isLocalFilesystemPath(remoteURL) {
		effectiveRemote = "file://" + remoteURL
	}

	headFile := filepath.Join(mirrorDir, "HEAD")
	_, statErr := os.Stat(headFile)
	if os.IsNotExist(statErr) {
		if err := os.MkdirAll(filepath.Dir(mirrorDir), 0o755); err != nil {
			return "", "", fmt.Errorf("gitkb: create mirror parent dir: %w", err)
		}
		// Ensure stale empty/corrupt target directory does not block fresh clone.
		_ = os.RemoveAll(mirrorDir)

		args := []string{
			"clone",
			"--bare",
			fmt.Sprintf("--depth=%d", depth),
			"--single-branch",
			"--no-tags",
		}
		if ref != "" {
			args = append(args, "--branch", ref)
		}
		args = append(args, "--", effectiveRemote, mirrorDir)

		if _, stderr, runErr := g.run(ctx, auth, args...); runErr != nil {
			_ = os.RemoveAll(mirrorDir)
			return "", "", fmt.Errorf("%w: clone bare mirror: %s (%v)", ErrGitCommand, sanitizeGitStderr(stderr), runErr)
		}

		afterSHA, err = g.ResolveRef(ctx, mirrorDir, ref)
		if err != nil {
			return "", "", err
		}
		return "", afterSHA, nil
	} else if statErr != nil {
		return "", "", fmt.Errorf("gitkb: stat mirror HEAD: %w", statErr)
	}

	// Existing bare mirror: record current ref SHA, then fetch shallow update.
	beforeSHA, _ = g.ResolveRef(ctx, mirrorDir, ref)

	fetchArgs := []string{
		"--git-dir", mirrorDir,
		"fetch",
		fmt.Sprintf("--depth=%d", depth),
		"--no-tags",
		"--prune",
		effectiveRemote,
	}
	if ref != "" {
		fetchArgs = append(fetchArgs, fmt.Sprintf("+refs/heads/%s:refs/heads/%s", ref, ref))
	} else {
		fetchArgs = append(fetchArgs, "+HEAD:HEAD")
	}

	if _, stderr, runErr := g.run(ctx, auth, fetchArgs...); runErr != nil {
		// Fallback for non-branch refspecs (e.g. tag or direct ref).
		if ref != "" {
			fallbackArgs := []string{
				"--git-dir", mirrorDir,
				"fetch",
				fmt.Sprintf("--depth=%d", depth),
				"--no-tags",
				effectiveRemote,
				ref,
			}
			if _, fbErrOut, fbErr := g.run(ctx, auth, fallbackArgs...); fbErr != nil {
				return beforeSHA, "", fmt.Errorf("%w: fetch bare mirror: %s (%v)", ErrGitCommand, sanitizeGitStderr(fbErrOut), fbErr)
			}
			afterSHA, err = g.ResolveRef(ctx, mirrorDir, "FETCH_HEAD")
			if err != nil {
				return beforeSHA, "", err
			}
			return beforeSHA, afterSHA, nil
		}
		return beforeSHA, "", fmt.Errorf("%w: fetch bare mirror: %s (%v)", ErrGitCommand, sanitizeGitStderr(stderr), runErr)
	}

	afterSHA, err = g.ResolveRef(ctx, mirrorDir, ref)
	if err != nil {
		return beforeSHA, "", err
	}
	return beforeSHA, afterSHA, nil
}

// ResolveRef resolves a branch, tag, or commitish inside a bare mirror to its full 40-char SHA.
func (g *GitExecutor) ResolveRef(ctx context.Context, mirrorDir, ref string) (string, error) {
	candidates := make([]string, 0, 4)
	if ref != "" {
		candidates = append(candidates,
			"refs/heads/"+ref,
			"refs/tags/"+ref,
			ref,
		)
	}
	candidates = append(candidates, "HEAD")

	var lastStderr []byte
	var lastErr error
	for _, c := range candidates {
		out, stderr, err := g.run(ctx, nil, "--git-dir", mirrorDir, "rev-parse", "--verify", c+"^{commit}")
		if err == nil {
			sha := strings.TrimSpace(string(out))
			if sha != "" {
				return sha, nil
			}
		}
		lastStderr = stderr
		lastErr = err
	}
	return "", fmt.Errorf("%w: resolve ref %q: %s (%v)", ErrGitCommand, ref, sanitizeGitStderr(lastStderr), lastErr)
}

// ListTreeFiles lists all regular file blobs in commit inside a bare mirror.
// Symlinks (120000) and submodules/gitlinks (160000) are strictly skipped.
func ListTreeFiles(ctx context.Context, mirrorDir, commit string) ([]TreeEntry, error) {
	return DefaultGitExecutor.ListTreeFiles(ctx, mirrorDir, commit)
}

// ListTreeFiles lists all regular file blobs in commit inside a bare mirror.
// Symlinks (120000) and submodules/gitlinks (160000) are strictly skipped.
func (g *GitExecutor) ListTreeFiles(ctx context.Context, mirrorDir, commit string) ([]TreeEntry, error) {
	if err := validateGitRef(commit); err != nil {
		return nil, err
	}
	if commit == "" {
		commit = "HEAD"
	}

	out, stderr, err := g.run(ctx, nil, "--git-dir", mirrorDir, "ls-tree", "-r", "-z", "-l", commit)
	if err != nil {
		return nil, fmt.Errorf("%w: ls-tree %s: %s (%v)", ErrGitCommand, commit, sanitizeGitStderr(stderr), err)
	}

	entries := make([]TreeEntry, 0)
	for _, rec := range bytes.Split(out, []byte{0}) {
		if len(rec) == 0 {
			continue
		}
		tabIdx := bytes.IndexByte(rec, '\t')
		if tabIdx <= 0 || tabIdx >= len(rec)-1 {
			continue
		}
		meta := strings.Fields(string(rec[:tabIdx]))
		if len(meta) < 4 {
			continue
		}
		mode, objType, hash, sizeStr := meta[0], meta[1], meta[2], meta[3]
		// Strictly index regular file blobs only — never follow symlinks (120000) or submodules (160000).
		if objType != "blob" || (mode != "100644" && mode != "100755") {
			continue
		}
		filePath := string(rec[tabIdx+1:])
		size, _ := strconv.ParseInt(sizeStr, 10, 64)
		entries = append(entries, TreeEntry{
			Mode: mode,
			Hash: hash,
			Size: size,
			Path: filePath,
		})
	}
	return entries, nil
}

// ListTreeDir lists immediate directory and regular-file children at dirPath inside a bare mirror
// using non-recursive `git ls-tree -z -l`. Symlinks (120000) and submodules/gitlinks (160000) are hard-filtered.
func (g *GitExecutor) ListTreeDir(ctx context.Context, mirrorDir, ref, dirPath string) ([]RepoTreeNode, error) {
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}
	if ref == "" {
		ref = "HEAD"
	}

	cleanDir := strings.Trim(strings.TrimSpace(strings.ReplaceAll(dirPath, "\\", "/")), "/")
	args := []string{"--git-dir", mirrorDir, "ls-tree", "-z", "-l", ref}
	if cleanDir != "" && cleanDir != "." {
		sanitized, err := sanitizeRepoPath(cleanDir)
		if err != nil {
			return nil, err
		}
		cleanDir = sanitized
		args = append(args, "--", cleanDir+"/")
	}

	out, stderr, err := g.run(ctx, nil, args...)
	if err != nil {
		return nil, fmt.Errorf("%w: ls-tree %s %q: %s (%v)", ErrGitCommand, ref, cleanDir, sanitizeGitStderr(stderr), err)
	}

	nodes := make([]RepoTreeNode, 0)
	for _, rec := range bytes.Split(out, []byte{0}) {
		if len(rec) == 0 {
			continue
		}
		tabIdx := bytes.IndexByte(rec, '\t')
		if tabIdx <= 0 || tabIdx >= len(rec)-1 {
			continue
		}
		meta := strings.Fields(string(rec[:tabIdx]))
		if len(meta) < 4 {
			continue
		}
		mode, objType, sizeStr := meta[0], meta[1], meta[3]
		// Strictly allow regular trees (040000) and regular file blobs (100644/100755);
		// hard-filter symlinks (120000) and submodules/gitlinks (160000).
		var kind string
		var size int64
		switch {
		case objType == "tree" && mode == "040000":
			kind = "tree"
		case objType == "blob" && (mode == "100644" || mode == "100755"):
			kind = "blob"
			size, _ = strconv.ParseInt(sizeStr, 10, 64)
		default:
			continue
		}
		entryPath := string(rec[tabIdx+1:])
		nodes = append(nodes, RepoTreeNode{
			Name: path.Base(entryPath),
			Path: entryPath,
			Kind: kind,
			Size: size,
			Mode: mode,
		})
	}

	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].Kind != nodes[j].Kind {
			return nodes[i].Kind == "tree"
		}
		return strings.ToLower(nodes[i].Name) < strings.ToLower(nodes[j].Name)
	})
	return nodes, nil
}

// DiffChangedFiles computes the tree diff between beforeSHA and afterSHA in a bare mirror.
func DiffChangedFiles(ctx context.Context, mirrorDir, beforeSHA, afterSHA string) ([]DiffChange, error) {
	return DefaultGitExecutor.DiffChangedFiles(ctx, mirrorDir, beforeSHA, afterSHA)
}

// DiffChangedFiles computes added, modified, deleted, and renamed paths between beforeSHA and afterSHA.
// Returns ErrCommitUnreachable if either commit is not present in the shallow mirror.
func (g *GitExecutor) DiffChangedFiles(ctx context.Context, mirrorDir, beforeSHA, afterSHA string) ([]DiffChange, error) {
	if err := validateGitRef(beforeSHA); err != nil {
		return nil, err
	}
	if err := validateGitRef(afterSHA); err != nil {
		return nil, err
	}
	if beforeSHA == "" || afterSHA == "" {
		return nil, fmt.Errorf("%w: beforeSHA and afterSHA are required", ErrInvalidInput)
	}
	if beforeSHA == afterSHA {
		return []DiffChange{}, nil
	}

	// Verify both commit objects exist in the mirror object store.
	if _, _, err := g.run(ctx, nil, "--git-dir", mirrorDir, "cat-file", "-e", beforeSHA+"^{commit}"); err != nil {
		return nil, fmt.Errorf("%w: before commit %s", ErrCommitUnreachable, beforeSHA)
	}
	if _, _, err := g.run(ctx, nil, "--git-dir", mirrorDir, "cat-file", "-e", afterSHA+"^{commit}"); err != nil {
		return nil, fmt.Errorf("%w: after commit %s", ErrCommitUnreachable, afterSHA)
	}

	out, stderr, err := g.run(ctx, nil,
		"--git-dir", mirrorDir,
		"diff-tree", "-r", "--no-commit-id", "--name-status", "-z", "-M",
		beforeSHA, afterSHA,
	)
	if err != nil {
		return nil, fmt.Errorf("%w: diff-tree: %s (%v)", ErrGitCommand, sanitizeGitStderr(stderr), err)
	}

	tokens := bytes.Split(out, []byte{0})
	changes := make([]DiffChange, 0)
	for i := 0; i < len(tokens); {
		statusRaw := string(tokens[i])
		i++
		if statusRaw == "" {
			continue
		}
		code := statusRaw[:1]
		switch code {
		case "R", "C":
			if i+1 >= len(tokens) {
				break
			}
			oldPath := string(tokens[i])
			newPath := string(tokens[i+1])
			i += 2
			changes = append(changes, DiffChange{
				Status:  code,
				OldPath: oldPath,
				Path:    newPath,
			})
		default:
			if i >= len(tokens) {
				break
			}
			p := string(tokens[i])
			i++
			changes = append(changes, DiffChange{
				Status: code,
				Path:   p,
			})
		}
	}
	return changes, nil
}

// ReadBlob reads a regular file blob directly from the bare mirror object store without checking out.
func ReadBlob(ctx context.Context, mirrorDir, ref, filePath string) ([]byte, error) {
	return DefaultGitExecutor.ReadBlob(ctx, mirrorDir, ref, filePath)
}

// ReadBlob reads a regular file blob from the bare mirror object store.
// Rejects symlinks, submodules, traversal paths, and blobs exceeding defaultReadBlobMaxSize.
func (g *GitExecutor) ReadBlob(ctx context.Context, mirrorDir, ref, filePath string) ([]byte, error) {
	return g.ReadBlobWithLimit(ctx, mirrorDir, ref, filePath, defaultReadBlobMaxSize)
}

// ReadBlobWithLimit reads a regular file blob from the bare mirror with an explicit size ceiling.
func (g *GitExecutor) ReadBlobWithLimit(ctx context.Context, mirrorDir, ref, filePath string, maxBytes int64) ([]byte, error) {
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}
	if ref == "" {
		ref = "HEAD"
	}
	cleanPath, err := sanitizeRepoPath(filePath)
	if err != nil {
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = defaultReadBlobMaxSize
	}

	// Verify entry mode via ls-tree so symlinks (120000) and gitlinks (160000) are never read.
	lsOut, lsErrOut, lsErr := g.run(ctx, nil, "--git-dir", mirrorDir, "ls-tree", "-l", ref, "--", cleanPath)
	if lsErr != nil {
		return nil, fmt.Errorf("%w: ls-tree %s:%s: %s (%v)", ErrGitCommand, ref, cleanPath, sanitizeGitStderr(lsErrOut), lsErr)
	}
	line := strings.TrimSpace(string(lsOut))
	if line == "" {
		return nil, fmt.Errorf("%w: blob %s:%s", ErrNotFound, ref, cleanPath)
	}
	tabIdx := strings.IndexByte(line, '\t')
	if tabIdx <= 0 {
		return nil, fmt.Errorf("%w: unexpected ls-tree output for %s", ErrGitCommand, cleanPath)
	}
	meta := strings.Fields(line[:tabIdx])
	if len(meta) < 4 {
		return nil, fmt.Errorf("%w: malformed ls-tree metadata for %s", ErrGitCommand, cleanPath)
	}
	mode, objType, sizeStr := meta[0], meta[1], meta[3]
	if objType != "blob" || (mode != "100644" && mode != "100755") {
		return nil, fmt.Errorf("%w: path %q is not a regular file blob (mode=%s type=%s)", ErrInvalidInput, cleanPath, mode, objType)
	}
	if sz, parseErr := strconv.ParseInt(sizeStr, 10, 64); parseErr == nil && sz > maxBytes {
		return nil, fmt.Errorf("%w: blob %q size %d exceeds limit %d", ErrInvalidInput, cleanPath, sz, maxBytes)
	}

	spec := ref + ":" + cleanPath
	out, stderr, err := g.run(ctx, nil, "--git-dir", mirrorDir, "cat-file", "-p", spec)
	if err != nil {
		return nil, fmt.Errorf("%w: cat-file %s: %s (%v)", ErrGitCommand, spec, sanitizeGitStderr(stderr), err)
	}
	return out, nil
}

// BatchBlobReader streams blob contents from a bare Git mirror through a single long-lived
// `git cat-file --batch` subprocess, eliminating per-file process fork overhead during indexing.
type BatchBlobReader struct {
	cmd    *exec.Cmd
	cancel context.CancelFunc
	stdin  io.WriteCloser
	stdout *bufio.Reader
	stderr bytes.Buffer
	broken bool
	closed bool
}

// OpenBatchBlobReader starts a long-lived `git --git-dir <mirrorDir> cat-file --batch` pipe
// with the executor's security flags and timeout/cancellation wiring. Callers must call Close().
func (g *GitExecutor) OpenBatchBlobReader(ctx context.Context, mirrorDir string) (*BatchBlobReader, error) {
	if strings.TrimSpace(mirrorDir) == "" {
		return nil, fmt.Errorf("%w: mirrorDir is required", ErrInvalidInput)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	runCtx, cancel := context.WithTimeout(ctx, g.timeout())
	fullArgs := append(g.BuildBaseArgs(), "--git-dir", mirrorDir, "cat-file", "--batch")
	cmd := exec.CommandContext(runCtx, g.gitBin(), fullArgs...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + os.TempDir(),
		"LC_ALL=C",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"SSH_ASKPASS=",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("%w: cat-file --batch stdin pipe: %v", ErrGitCommand, err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("%w: cat-file --batch stdout pipe: %v", ErrGitCommand, err)
	}

	r := &BatchBlobReader{
		cmd:    cmd,
		cancel: cancel,
		stdin:  stdin,
		stdout: bufio.NewReaderSize(stdout, 64*1024),
	}
	cmd.Stderr = &r.stderr

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("%w: start cat-file --batch: %v", ErrGitCommand, err)
	}
	return r, nil
}

// ReadBlob fetches a single blob object (by SHA or ref:path) over the persistent batch pipe.
// Non-blob objects or blobs larger than maxBytes are safely drained to io.Discard without
// allocating them in memory, keeping the pipe synchronized for subsequent reads.
func (r *BatchBlobReader) ReadBlob(ctx context.Context, objectSpec string, maxBytes int64) ([]byte, error) {
	if r == nil || r.closed {
		return nil, fmt.Errorf("%w: batch blob reader is closed", ErrGitCommand)
	}
	if r.broken {
		return nil, fmt.Errorf("%w: batch blob reader stream is broken", ErrGitCommand)
	}
	if err := ctx.Err(); err != nil {
		r.broken = true
		r.cancel()
		return nil, err
	}
	if objectSpec == "" || strings.ContainsAny(objectSpec, "\n\r\x00") {
		return nil, fmt.Errorf("%w: invalid git object spec %q", ErrInvalidInput, objectSpec)
	}
	if maxBytes <= 0 {
		maxBytes = defaultReadBlobMaxSize
	}

	if _, err := io.WriteString(r.stdin, objectSpec+"\n"); err != nil {
		r.broken = true
		return nil, fmt.Errorf("%w: write cat-file request %s: %v", ErrGitCommand, objectSpec, err)
	}

	headerLine, err := r.stdout.ReadString('\n')
	if err != nil {
		r.broken = true
		return nil, fmt.Errorf("%w: read cat-file header for %s: %s (%v)", ErrGitCommand, objectSpec, sanitizeGitStderr(r.stderr.Bytes()), err)
	}
	header := strings.TrimRight(headerLine, "\r\n")
	if strings.HasSuffix(header, " missing") || strings.HasSuffix(header, " ambiguous") {
		return nil, fmt.Errorf("%w: blob %s", ErrNotFound, objectSpec)
	}

	parts := strings.Fields(header)
	if len(parts) < 3 {
		r.broken = true
		return nil, fmt.Errorf("%w: malformed cat-file header %q for %s", ErrGitCommand, header, objectSpec)
	}
	objType := parts[1]
	size, parseErr := strconv.ParseInt(parts[2], 10, 64)
	if parseErr != nil || size < 0 {
		r.broken = true
		return nil, fmt.Errorf("%w: invalid cat-file size %q for %s", ErrGitCommand, parts[2], objectSpec)
	}

	// Enforce type and size ceiling BEFORE allocating to prevent OOM on giant blobs.
	// Drain payload + trailing LF so the batch pipe stays aligned for subsequent objects.
	if objType != "blob" || size > maxBytes {
		if _, drainErr := io.CopyN(io.Discard, r.stdout, size+1); drainErr != nil {
			r.broken = true
			return nil, fmt.Errorf("%w: drain oversized/non-blob object %s: %v", ErrGitCommand, objectSpec, drainErr)
		}
		if objType != "blob" {
			return nil, fmt.Errorf("%w: object %q is not a blob (type=%s)", ErrInvalidInput, objectSpec, objType)
		}
		return nil, fmt.Errorf("%w: blob %q size %d exceeds limit %d", ErrInvalidInput, objectSpec, size, maxBytes)
	}

	buf := make([]byte, size)
	if size > 0 {
		if _, err := io.ReadFull(r.stdout, buf); err != nil {
			r.broken = true
			return nil, fmt.Errorf("%w: read cat-file payload for %s: %v", ErrGitCommand, objectSpec, err)
		}
	}
	nl, err := r.stdout.ReadByte()
	if err != nil || nl != '\n' {
		r.broken = true
		return nil, fmt.Errorf("%w: missing trailing newline after %s (%v)", ErrGitCommand, objectSpec, err)
	}
	return buf, nil
}

// Close closes stdin, cleans up the subprocess, and releases context resources. Safe to call repeatedly.
func (r *BatchBlobReader) Close() error {
	if r == nil || r.closed {
		return nil
	}
	r.closed = true
	if r.stdin != nil {
		_ = r.stdin.Close()
	}
	if r.broken {
		r.cancel()
	}
	err := r.cmd.Wait()
	r.cancel()
	return err
}

// Log returns recent commits on ref directly from the bare mirror.
func Log(ctx context.Context, mirrorDir, ref string, limit int) ([]LogEntry, error) {
	return DefaultGitExecutor.Log(ctx, mirrorDir, ref, limit)
}

// Log returns up to limit commits on ref from the bare mirror.
func (g *GitExecutor) Log(ctx context.Context, mirrorDir, ref string, limit int) ([]LogEntry, error) {
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}
	if ref == "" {
		ref = "HEAD"
	}
	if limit <= 0 {
		limit = defaultLogLimit
	}
	if limit > maxLogLimit {
		limit = maxLogLimit
	}

	out, stderr, err := g.run(ctx, nil,
		"--git-dir", mirrorDir,
		"log",
		fmt.Sprintf("-n%d", limit),
		"--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
		ref,
	)
	if err != nil {
		return nil, fmt.Errorf("%w: log %s: %s (%v)", ErrGitCommand, ref, sanitizeGitStderr(stderr), err)
	}

	entries := make([]LogEntry, 0)
	for _, rawLine := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if rawLine == "" {
			continue
		}
		parts := strings.SplitN(rawLine, "\x1f", 5)
		if len(parts) != 5 {
			continue
		}
		authoredAt, _ := time.Parse(time.RFC3339, parts[3])
		entries = append(entries, LogEntry{
			Commit:      parts[0],
			AuthorName:  parts[1],
			AuthorEmail: parts[2],
			AuthoredAt:  authoredAt,
			Subject:     parts[4],
		})
	}
	return entries, nil
}

// Grep searches text files in ref directly inside the bare mirror object store.
func Grep(ctx context.Context, mirrorDir, ref, pattern string, limit int) ([]GrepMatch, error) {
	return DefaultGitExecutor.Grep(ctx, mirrorDir, ref, pattern, limit)
}

// Grep searches non-binary files in ref directly from the bare mirror.
// Returns an empty non-nil slice when no matches exist (git exit code 1).
func (g *GitExecutor) Grep(ctx context.Context, mirrorDir, ref, pattern string, limit int) ([]GrepMatch, error) {
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}
	if ref == "" {
		ref = "HEAD"
	}
	if strings.TrimSpace(pattern) == "" {
		return nil, fmt.Errorf("%w: grep pattern is required", ErrInvalidInput)
	}
	if limit <= 0 {
		limit = defaultGrepLimit
	}
	if limit > maxGrepLimit {
		limit = maxGrepLimit
	}

	out, stderr, err := g.run(ctx, nil,
		"--git-dir", mirrorDir,
		"grep", "-n", "-I", "-F",
		"-e", pattern,
		ref,
	)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return []GrepMatch{}, nil
		}
		return nil, fmt.Errorf("%w: grep %s: %s (%v)", ErrGitCommand, ref, sanitizeGitStderr(stderr), err)
	}

	prefix := ref + ":"
	matches := make([]GrepMatch, 0)
	for _, rawLine := range strings.Split(strings.TrimRight(string(out), "\n"), "\n") {
		if rawLine == "" {
			continue
		}
		trimmed := strings.TrimPrefix(rawLine, prefix)
		firstColon := strings.IndexByte(trimmed, ':')
		if firstColon <= 0 {
			continue
		}
		rest := trimmed[firstColon+1:]
		secondColon := strings.IndexByte(rest, ':')
		if secondColon <= 0 {
			continue
		}
		lineNo, parseErr := strconv.Atoi(rest[:secondColon])
		if parseErr != nil {
			continue
		}
		matches = append(matches, GrepMatch{
			Path:       trimmed[:firstColon],
			LineNumber: lineNo,
			Line:       rest[secondColon+1:],
		})
		if len(matches) >= limit {
			break
		}
	}
	return matches, nil
}

// DirSizeBytes calculates total disk usage in bytes under dir.
func DirSizeBytes(dir string) (int64, error) {
	var total int64
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if os.IsNotExist(walkErr) {
				return nil
			}
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil {
			if os.IsNotExist(infoErr) {
				return nil
			}
			return infoErr
		}
		total += info.Size()
		return nil
	})
	return total, err
}

func sanitizeGitStderr(stderr []byte) string {
	s := strings.TrimSpace(string(stderr))
	if len(s) > 512 {
		s = s[:512] + "..."
	}
	return s
}
