package devstudio

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"net/http"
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
	// MaxL2FileBytes enforces the 5 MiB per-file upper bound for L2 microapp artifacts.
	MaxL2FileBytes = 5 * 1024 * 1024
	// MaxL2TotalBytes enforces the 5 MiB total artifact bundle upper bound for L2 microapps.
	MaxL2TotalBytes = 5 * 1024 * 1024

	// L2BuilderEsbuild indicates bundling was performed by the local esbuild CLI.
	L2BuilderEsbuild = "esbuild"
	// L2BuilderBuiltin indicates bundling was performed by the built-in pure-Go static assembler.
	L2BuilderBuiltin = "builtin"

	// L2SandboxCSP is the strict Content-Security-Policy header enforced on all hosted L2 assets.
	// connect-src 'none' blocks exfiltration and same-origin /api/v1/* calls with host cookies;
	// sandbox allow-scripts allow-forms forces an opaque origin even when opened directly in a top-level tab.
	L2SandboxCSP = "default-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; sandbox allow-scripts allow-forms"

	defaultEsbuildTimeout = 30 * time.Second
)

// L2BuildInput defines the source payload for building and publishing an immutable L2 static microapp.
type L2BuildInput struct {
	AppID     string            `json:"app_id,omitempty"`
	Version   string            `json:"version"`
	EntryHTML string            `json:"entry_html"`
	ScriptJS  string            `json:"script_js,omitempty"`
	StylesCSS string            `json:"styles_css,omitempty"`
	Assets    map[string]string `json:"assets,omitempty"`
	Notes     string            `json:"notes,omitempty"`
}

// L2BuildResult describes the published immutable L2 static microapp artifact.
type L2BuildResult struct {
	AppID     string    `json:"app_id"`
	Slug      string    `json:"slug"`
	Version   string    `json:"version"`
	EntryURL  string    `json:"entry_url"`
	SHA256    string    `json:"sha256"`
	SizeBytes int64     `json:"size_bytes"`
	Builder   string    `json:"builder"`
	Files     []string  `json:"files"`
	BuiltAt   time.Time `json:"built_at"`
}

var (
	reL2Version = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	// Detects <script ... src="http://...">, <script ... src='https://...'>, or protocol-relative <script ... src=//...>.
	reExternalScriptTag = regexp.MustCompile(`(?is)<script\b[^>]*\bsrc\s*=\s*(?:"\s*(?:https?:|//)[^"]*"|'\s*(?:https?:|//)[^']*'|(?:\s*(?:https?:|//)[^\s>]+))`)
)

// blockedL2Extensions blocks executable and server-side script file extensions from L2 static assets.
var blockedL2Extensions = map[string]struct{}{
	".exe":   {},
	".dll":   {},
	".so":    {},
	".dylib": {},
	".bin":   {},
	".elf":   {},
	".app":   {},
	".dmg":   {},
	".pkg":   {},
	".deb":   {},
	".rpm":   {},
	".msi":   {},
	".com":   {},
	".scr":   {},
	".sh":    {},
	".bash":  {},
	".zsh":   {},
	".csh":   {},
	".ksh":   {},
	".bat":   {},
	".cmd":   {},
	".ps1":   {},
	".vbs":   {},
	".php":   {},
	".phtml": {},
	".asp":   {},
	".aspx":  {},
	".jsp":   {},
	".cgi":   {},
	".pl":    {},
	".py":    {},
	".rb":    {},
	".jar":   {},
	".war":   {},
	".class": {},
}

// BuildAndPublishL2 validates, bundles (via esbuild CLI when present or built-in pure-Go bundler),
// writes immutable static assets under <ArtifactsDir>/<slug>/<version>/, computes a deterministic SHA256,
// and publishes an immutable release via PublishRelease so 1-second atomic rollback works natively.
func (s *Service) BuildAndPublishL2(ctx context.Context, in L2BuildInput) (*L2BuildResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}

	appID := strings.TrimSpace(in.AppID)
	if appID == "" {
		return nil, fmt.Errorf("%w: app_id is required", ErrInvalidInput)
	}
	version := strings.TrimSpace(in.Version)
	if err := validateL2Version(version); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	app, err := s.GetApp(ctx, "", appID)
	if err != nil {
		return nil, err
	}
	if err := validateSafePathSegment(app.Slug); err != nil {
		return nil, fmt.Errorf("%w: invalid app slug: %v", ErrInvalidInput, err)
	}

	// Fast immutability check before running build/disk IO.
	for _, existing := range app.Releases {
		if existing.Version == version {
			return nil, fmt.Errorf("%w: app %q already published version %q", ErrReleaseExists, app.Slug, version)
		}
	}

	s.logBuild(app.ID, "info", "l2_build", fmt.Sprintf("starting L2 build for %s@%s", app.Slug, version))

	// 1. Validate raw source inputs & security rules.
	entryHTML := in.EntryHTML
	scriptJS := in.ScriptJS
	stylesCSS := in.StylesCSS

	if strings.TrimSpace(entryHTML) == "" && strings.TrimSpace(scriptJS) == "" && strings.TrimSpace(in.Assets["index.html"]) == "" {
		return nil, fmt.Errorf("%w: entry_html or script_js is required", ErrInvalidInput)
	}

	if int64(len(entryHTML)) > MaxL2FileBytes || int64(len(scriptJS)) > MaxL2FileBytes || int64(len(stylesCSS)) > MaxL2FileBytes {
		s.logBuild(app.ID, "error", "l2_security", "source input exceeds 5 MB single-file limit")
		return nil, fmt.Errorf("%w: %w: input file exceeds maximum size of %d bytes", ErrInvalidInput, ErrUnsafeArtifact, MaxL2FileBytes)
	}

	validatedAssets := make(map[string]string, len(in.Assets))
	for rawName, content := range in.Assets {
		cleanName, err := validateL2AssetPath(rawName)
		if err != nil {
			s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("rejected unsafe asset filename %q: %v", rawName, err))
			return nil, fmt.Errorf("%w: %w: %v", ErrInvalidInput, ErrUnsafeArtifact, err)
		}
		if int64(len(content)) > MaxL2FileBytes {
			s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("asset %q exceeds 5 MB limit", cleanName))
			return nil, fmt.Errorf("%w: %w: asset %q exceeds maximum size of %d bytes", ErrInvalidInput, ErrUnsafeArtifact, cleanName, MaxL2FileBytes)
		}
		if isHTMLAsset(cleanName) {
			if match, found := detectExternalScriptCDN(content); found {
				s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("blocked undeclared external CDN script in %s: %s", cleanName, match))
				return nil, fmt.Errorf("%w: %w: external CDN script injection forbidden in %s (%s)", ErrInvalidInput, ErrUnsafeArtifact, cleanName, match)
			}
		}
		validatedAssets[cleanName] = content
	}

	if strings.TrimSpace(entryHTML) == "" {
		if assetHTML, ok := validatedAssets["index.html"]; ok {
			entryHTML = assetHTML
			delete(validatedAssets, "index.html")
		}
	}
	if match, found := detectExternalScriptCDN(entryHTML); found {
		s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("blocked undeclared external CDN script in index.html: %s", match))
		return nil, fmt.Errorf("%w: %w: external CDN script injection forbidden in index.html (%s)", ErrInvalidInput, ErrUnsafeArtifact, match)
	}

	s.logBuild(app.ID, "info", "l2_security", "security checks passed (filenames, size limits, CSP script policy)")

	// 2. Bundle via esbuild CLI if installed, otherwise smooth pure-Go deterministic bundler.
	outputFiles := make(map[string][]byte, len(validatedAssets)+3)
	for rel, content := range validatedAssets {
		outputFiles[rel] = []byte(content)
	}

	hasStyles := strings.TrimSpace(stylesCSS) != ""
	if hasStyles {
		outputFiles["styles.css"] = []byte(strings.TrimRight(stylesCSS, "\r\n") + "\n")
	}

	builder := L2BuilderBuiltin
	hasScript := strings.TrimSpace(scriptJS) != ""
	if hasScript {
		esbuildBin, lookErr := s.lookupEsbuild()
		if lookErr == nil && esbuildBin != "" {
			bundledJS, err := bundleWithEsbuild(ctx, esbuildBin, scriptJS, validatedAssets)
			if err != nil {
				s.logBuild(app.ID, "error", "l2_bundle", fmt.Sprintf("esbuild failed: %v", err))
				return nil, fmt.Errorf("%w: esbuild bundle failed: %v", ErrInvalidInput, err)
			}
			outputFiles["app.js"] = bundledJS
			builder = L2BuilderEsbuild
		} else {
			outputFiles["app.js"] = bundleBuiltinJS(scriptJS)
			builder = L2BuilderBuiltin
		}
	}

	assembledHTML := assembleEntryHTML(app.Name, entryHTML, hasStyles, hasScript)
	// Re-verify assembled HTML against external CDN script injection.
	if match, found := detectExternalScriptCDN(assembledHTML); found {
		s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("blocked external CDN script in assembled index.html: %s", match))
		return nil, fmt.Errorf("%w: %w: external CDN script injection forbidden (%s)", ErrInvalidInput, ErrUnsafeArtifact, match)
	}
	outputFiles["index.html"] = []byte(assembledHTML)

	// 3. Enforce per-file & total output size caps (<= 5 MiB) and compute deterministic SHA256.
	fileList := make([]string, 0, len(outputFiles))
	for rel := range outputFiles {
		fileList = append(fileList, rel)
	}
	sort.Strings(fileList)

	var totalBytes int64
	hasher := sha256.New()
	for _, rel := range fileList {
		data := outputFiles[rel]
		n := int64(len(data))
		if n > MaxL2FileBytes {
			s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("artifact %q exceeds 5 MB limit (%d bytes)", rel, n))
			return nil, fmt.Errorf("%w: %w: output file %q exceeds maximum size of %d bytes", ErrInvalidInput, ErrUnsafeArtifact, rel, MaxL2FileBytes)
		}
		totalBytes += n
		if totalBytes > MaxL2TotalBytes {
			s.logBuild(app.ID, "error", "l2_security", fmt.Sprintf("total bundle exceeds 5 MB limit (%d bytes)", totalBytes))
			return nil, fmt.Errorf("%w: %w: total artifact size (%d bytes) exceeds maximum limit of %d bytes", ErrInvalidInput, ErrUnsafeArtifact, totalBytes, MaxL2TotalBytes)
		}
		_, _ = hasher.Write([]byte(rel))
		_, _ = hasher.Write([]byte("\n"))
		_, _ = hasher.Write([]byte(strconv.FormatInt(n, 10)))
		_, _ = hasher.Write([]byte("\n"))
		_, _ = hasher.Write(data)
		_, _ = hasher.Write([]byte("\n"))
	}
	digestHex := hex.EncodeToString(hasher.Sum(nil))

	s.logBuild(app.ID, "info", "l2_bundle", fmt.Sprintf("bundled %d file(s) (%d bytes) using %s (sha256=%s)", len(fileList), totalBytes, builder, digestHex[:12]))

	// 4. Write immutable artifact files under <ArtifactsDir>/<slug>/<version>/ with strict path containment.
	absRoot, err := filepath.Abs(s.artifactsDir)
	if err != nil {
		return nil, fmt.Errorf("devstudio: resolve artifacts dir: %w", err)
	}
	appDir := filepath.Join(absRoot, app.Slug)
	versionDir := filepath.Join(appDir, version)
	if !isStrictSubpath(absRoot, appDir) || !isStrictSubpath(appDir, versionDir) {
		return nil, fmt.Errorf("%w: artifact target escapes artifacts root", ErrInvalidInput)
	}
	if err := os.MkdirAll(appDir, 0o755); err != nil {
		return nil, fmt.Errorf("devstudio: prepare app artifacts dir: %w", err)
	}
	if _, statErr := os.Stat(versionDir); statErr == nil {
		return nil, fmt.Errorf("%w: artifact directory for %s@%s already exists", ErrReleaseExists, app.Slug, version)
	}

	stagingDir, err := os.MkdirTemp(appDir, ".l2-staging-*")
	if err != nil {
		return nil, fmt.Errorf("devstudio: create staging dir: %w", err)
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	for _, rel := range fileList {
		dest := filepath.Join(stagingDir, filepath.FromSlash(rel))
		if !isStrictSubpath(stagingDir, dest) {
			return nil, fmt.Errorf("%w: %w: file %q escapes staging root", ErrInvalidInput, ErrUnsafeArtifact, rel)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return nil, fmt.Errorf("devstudio: create parent dir for %s: %w", rel, err)
		}
		if err := os.WriteFile(dest, outputFiles[rel], 0o644); err != nil {
			return nil, fmt.Errorf("devstudio: write artifact %s: %w", rel, err)
		}
	}

	if err := os.Rename(stagingDir, versionDir); err != nil {
		if _, statErr := os.Stat(versionDir); statErr == nil {
			return nil, fmt.Errorf("%w: artifact directory for %s@%s already exists", ErrReleaseExists, app.Slug, version)
		}
		return nil, fmt.Errorf("devstudio: finalize immutable artifact dir: %w", err)
	}
	cleanupStaging = false

	// 5. Commit immutable release via PublishRelease (inherits <1s atomic rollback).
	builtAt := time.Now().UTC()
	entryURL := fmt.Sprintf("/apps/%s/", app.Slug)
	artifactPayload := map[string]any{
		"kind":       "l2_static_microapp",
		"builder":    builder,
		"entry_url":  entryURL,
		"sha256":     digestHex,
		"size_bytes": totalBytes,
		"files":      fileList,
		"notes":      strings.TrimSpace(in.Notes),
		"built_at":   builtAt.Format(time.RFC3339Nano),
	}
	// Persist editable L2 source snapshot inside release metadata (bounded to 256 KiB)
	// so reopening the L2 workbench drawer restores the exact persisted code.
	if len(entryHTML)+len(scriptJS)+len(stylesCSS) <= 256*1024 {
		artifactPayload["source"] = map[string]any{
			"entry_html": entryHTML,
			"script_js":  scriptJS,
			"styles_css": stylesCSS,
		}
	}

	if _, err := s.PublishRelease(ctx, app.ID, version, artifactPayload); err != nil {
		_ = os.RemoveAll(versionDir)
		s.logBuild(app.ID, "error", "l2_publish", fmt.Sprintf("publish release failed: %v", err))
		return nil, err
	}

	s.logBuild(app.ID, "info", "l2_publish", fmt.Sprintf("published %s@%s -> %s", app.Slug, version, entryURL))

	return &L2BuildResult{
		AppID:     app.ID,
		Slug:      app.Slug,
		Version:   version,
		EntryURL:  entryURL,
		SHA256:    digestHex,
		SizeBytes: totalBytes,
		Builder:   builder,
		Files:     fileList,
		BuiltAt:   builtAt,
	}, nil
}

// ResolveAppAsset reads an immutable static asset belonging ONLY to the app's current active_release_version
// and returns strict sandbox response headers (CSP, nosniff, Referrer-Policy, X-FDBase-App-Version).
// Any path traversal, hidden file access, symlink escape, or cross-version read is blocked.
func (s *Service) ResolveAppAsset(ctx context.Context, slug, relPath string) ([]byte, string, map[string]string, error) {
	return s.ResolveAppAssetForOrg(ctx, "", slug, relPath)
}

// ResolveAppAssetForOrg enforces optional tenant orgID scoping while resolving an immutable static asset
// from the app's current active_release_version.
func (s *Service) ResolveAppAssetForOrg(ctx context.Context, orgID, slug, relPath string) ([]byte, string, map[string]string, error) {
	if s == nil || s.pool == nil {
		return nil, "", nil, ErrDatabaseRequired
	}

	slug = strings.TrimSpace(slug)
	if err := validateSafePathSegment(slug); err != nil {
		return nil, "", nil, fmt.Errorf("%w: invalid app slug: %v", ErrInvalidInput, err)
	}

	cleanRel, err := sanitizeRequestAssetPath(relPath)
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	app, err := s.GetApp(ctx, strings.TrimSpace(orgID), slug)
	if err != nil {
		return nil, "", nil, err
	}
	if !app.Enabled {
		return nil, "", nil, fmt.Errorf("%w: app %q is disabled", ErrNotFound, slug)
	}

	activeVersion := strings.TrimSpace(app.ActiveReleaseVersion)
	if activeVersion == "" {
		return nil, "", nil, fmt.Errorf("%w: app %q has no active release", ErrReleaseNotFound, slug)
	}
	if err := validateL2Version(activeVersion); err != nil {
		return nil, "", nil, fmt.Errorf("%w: invalid active release version: %v", ErrInvalidInput, err)
	}

	absRoot, err := filepath.Abs(s.artifactsDir)
	if err != nil {
		return nil, "", nil, fmt.Errorf("devstudio: resolve artifacts dir: %w", err)
	}
	versionRoot := filepath.Join(absRoot, app.Slug, activeVersion)
	if !isStrictSubpath(absRoot, versionRoot) {
		return nil, "", nil, fmt.Errorf("%w: release path escapes artifacts root", ErrInvalidInput)
	}

	candidate := filepath.Join(versionRoot, filepath.FromSlash(cleanRel))
	if !isStrictSubpath(versionRoot, candidate) {
		return nil, "", nil, fmt.Errorf("%w: asset path escapes active release directory", ErrInvalidInput)
	}

	// Resolve symlinks on both the version root and candidate to defeat symlink traversal.
	resolvedRoot, err := filepath.EvalSymlinks(versionRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", nil, fmt.Errorf("%w: active release %q artifacts not found", ErrNotFound, activeVersion)
		}
		return nil, "", nil, fmt.Errorf("devstudio: inspect release root: %w", err)
	}
	resolvedCandidate, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", nil, fmt.Errorf("%w: asset %q not found in release %q", ErrNotFound, cleanRel, activeVersion)
		}
		return nil, "", nil, fmt.Errorf("devstudio: inspect asset: %w", err)
	}
	if !isStrictSubpath(resolvedRoot, resolvedCandidate) {
		return nil, "", nil, fmt.Errorf("%w: asset symlink escapes active release directory", ErrInvalidInput)
	}

	info, err := os.Stat(resolvedCandidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", nil, fmt.Errorf("%w: asset %q not found", ErrNotFound, cleanRel)
		}
		return nil, "", nil, fmt.Errorf("devstudio: stat asset: %w", err)
	}
	if info.IsDir() {
		return nil, "", nil, fmt.Errorf("%w: asset %q is a directory", ErrNotFound, cleanRel)
	}
	if info.Size() > MaxL2FileBytes {
		return nil, "", nil, fmt.Errorf("%w: asset exceeds maximum size", ErrInvalidInput)
	}

	content, err := os.ReadFile(resolvedCandidate)
	if err != nil {
		return nil, "", nil, fmt.Errorf("devstudio: read asset: %w", err)
	}

	contentType := detectAssetContentType(cleanRel, content)
	headers := map[string]string{
		"Content-Security-Policy": L2SandboxCSP,
		"X-Content-Type-Options":  "nosniff",
		"Referrer-Policy":         "no-referrer",
		"X-FDBase-App-Version":     activeVersion,
	}

	return content, contentType, headers, nil
}

// --- L2 internal helpers ---

func (s *Service) lookupEsbuild() (string, error) {
	if s != nil && s.esbuildLookup != nil {
		return s.esbuildLookup("esbuild")
	}
	return exec.LookPath("esbuild")
}

func (s *Service) logBuild(appID, level, stage, msg string) {
	if s == nil || s.logHub == nil {
		return
	}
	s.logHub.Append(appID, level, stage, msg)
}

func validateL2Version(version string) error {
	if version == "" || len(version) > 64 {
		return errors.New("version must be 1..64 characters")
	}
	if strings.Contains(version, "..") || !reL2Version.MatchString(version) {
		return fmt.Errorf("version %q contains invalid characters", version)
	}
	return nil
}

func validateSafePathSegment(seg string) error {
	if seg == "" || seg == "." || seg == ".." {
		return fmt.Errorf("invalid path segment %q", seg)
	}
	if strings.HasPrefix(seg, ".") {
		return fmt.Errorf("hidden path segment %q is forbidden", seg)
	}
	if strings.ContainsAny(seg, "/\\\x00:") || strings.Contains(seg, "..") {
		return fmt.Errorf("path segment %q contains forbidden characters", seg)
	}
	return nil
}

func validateL2AssetPath(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("asset filename must not be empty")
	}
	if strings.ContainsAny(raw, "\x00\\:") {
		return "", fmt.Errorf("asset filename %q contains forbidden characters", raw)
	}
	if strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("asset filename %q must be relative (absolute paths forbidden)", raw)
	}
	parts := strings.Split(raw, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("asset filename %q contains traversal or empty segment", raw)
		}
		if strings.HasPrefix(seg, ".") {
			return "", fmt.Errorf("asset filename %q contains hidden segment %q", raw, seg)
		}
	}
	cleaned := path.Clean(raw)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("asset filename %q escapes artifact root", raw)
	}
	base := path.Base(cleaned)
	ext := strings.ToLower(path.Ext(base))
	if _, blocked := blockedL2Extensions[ext]; blocked {
		return "", fmt.Errorf("asset filename %q has disallowed executable extension %q", raw, ext)
	}
	return cleaned, nil
}

func sanitizeRequestAssetPath(raw string) (string, error) {
	if strings.ContainsAny(raw, "\x00\\") {
		return "", fmt.Errorf("asset path %q contains invalid characters", raw)
	}
	trimmed := strings.TrimPrefix(raw, "/")
	if trimmed == "" {
		return "index.html", nil
	}
	if strings.HasPrefix(trimmed, "/") || strings.Contains(trimmed, ":") {
		return "", fmt.Errorf("asset path %q must be relative", raw)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." || seg == "." {
			return "", fmt.Errorf("asset path %q contains forbidden traversal segment", raw)
		}
		if strings.HasPrefix(seg, ".") {
			return "", fmt.Errorf("asset path %q accesses hidden file", raw)
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == "" {
		return "index.html", nil
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("asset path %q escapes active release root", raw)
	}
	return cleaned, nil
}

func isStrictSubpath(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

func isHTMLAsset(rel string) bool {
	ext := strings.ToLower(path.Ext(rel))
	return ext == ".html" || ext == ".htm" || ext == ".svg"
}

func detectExternalScriptCDN(html string) (string, bool) {
	if html == "" {
		return "", false
	}
	match := reExternalScriptTag.FindString(html)
	if match == "" {
		return "", false
	}
	if len(match) > 120 {
		match = match[:120] + "..."
	}
	return match, true
}

func bundleWithEsbuild(ctx context.Context, esbuildBin, scriptJS string, assets map[string]string) ([]byte, error) {
	tmpDir, err := os.MkdirTemp("", "fdbase-l2-esbuild-*")
	if err != nil {
		return nil, fmt.Errorf("create temp workspace: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	for rel, content := range assets {
		dest := filepath.Join(tmpDir, filepath.FromSlash(rel))
		if !isStrictSubpath(tmpDir, dest) {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return nil, fmt.Errorf("prepare temp asset dir: %w", err)
		}
		if err := os.WriteFile(dest, []byte(content), 0o600); err != nil {
			return nil, fmt.Errorf("write temp asset %s: %w", rel, err)
		}
	}

	entryFile := filepath.Join(tmpDir, "__fdbase_entry__.ts")
	outFile := filepath.Join(tmpDir, "__fdbase_out__.js")
	if err := os.WriteFile(entryFile, []byte(scriptJS), 0o600); err != nil {
		return nil, fmt.Errorf("write entry script: %w", err)
	}

	buildCtx, cancel := context.WithTimeout(ctx, defaultEsbuildTimeout)
	defer cancel()

	cmd := exec.CommandContext(buildCtx, esbuildBin, entryFile, "--bundle", "--format=esm", "--target=es2020", "--outfile="+outFile)
	cmd.Dir = tmpDir
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		errDetail := strings.TrimSpace(stderr.String())
		if errDetail != "" {
			return nil, fmt.Errorf("%w: %s", err, errDetail)
		}
		return nil, err
	}

	bundled, err := os.ReadFile(outFile)
	if err != nil {
		return nil, fmt.Errorf("read esbuild output: %w", err)
	}
	return bundled, nil
}

func bundleBuiltinJS(scriptJS string) []byte {
	body := strings.TrimRight(scriptJS, "\r\n")
	return []byte("/* FDBase L2 Builtin Static Bundle */\n" + body + "\n")
}

func assembleEntryHTML(appName, entryHTML string, hasStyles, hasScript bool) string {
	trimmed := strings.TrimSpace(entryHTML)
	if trimmed == "" {
		title := strings.TrimSpace(appName)
		if title == "" {
			title = "FDBase Microapp"
		}
		var b strings.Builder
		b.WriteString("<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>")
		b.WriteString(escapeHTMLText(title))
		b.WriteString("</title>\n")
		if hasStyles {
			b.WriteString("  <link rel=\"stylesheet\" href=\"./styles.css\">\n")
		}
		b.WriteString("</head>\n<body>\n  <div id=\"app\"></div>\n")
		if hasScript {
			b.WriteString("  <script type=\"module\" src=\"./app.js\"></script>\n")
		}
		b.WriteString("</body>\n</html>\n")
		return b.String()
	}

	out := trimmed
	if hasStyles && !strings.Contains(strings.ToLower(out), "styles.css") {
		styleTag := `<link rel="stylesheet" href="./styles.css">`
		if idx := strings.Index(strings.ToLower(out), "</head>"); idx >= 0 {
			out = out[:idx] + "  " + styleTag + "\n" + out[idx:]
		} else {
			out = styleTag + "\n" + out
		}
	}
	if hasScript && !strings.Contains(strings.ToLower(out), "app.js") {
		scriptTag := `<script type="module" src="./app.js"></script>`
		if idx := strings.Index(strings.ToLower(out), "</body>"); idx >= 0 {
			out = out[:idx] + "  " + scriptTag + "\n" + out[idx:]
		} else {
			out = out + "\n" + scriptTag
		}
	}
	if !strings.HasSuffix(out, "\n") {
		out += "\n"
	}
	return out
}

func escapeHTMLText(s string) string {
	r := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&#39;",
	)
	return r.Replace(s)
}

func detectAssetContentType(relPath string, content []byte) string {
	switch strings.ToLower(path.Ext(relPath)) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "application/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".ico":
		return "image/x-icon"
	case ".txt", ".md":
		return "text/plain; charset=utf-8"
	case ".woff2":
		return "font/woff2"
	case ".wasm":
		return "application/wasm"
	}
	if ct := mime.TypeByExtension(path.Ext(relPath)); ct != "" {
		return ct
	}
	if len(content) == 0 {
		return "application/octet-stream"
	}
	return http.DetectContentType(content)
}
