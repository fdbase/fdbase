package devstudio

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
)

const (
	// SQPKGSchemaVersionV1 is the canonical schema_version for declarative sqpkg.json manifests.
	SQPKGSchemaVersionV1 = "fdbase.sqpkg/v1"

	// Anti-ZIP-bomb hard limits.
	MaxSQPKGArchiveBytes      = 20 * 1024 * 1024 // 20 MiB compressed archive
	MaxSQPKGFileCount         = 500              // max ZIP entries
	MaxSQPKGSingleFileBytes   = 5 * 1024 * 1024  // 5 MiB per file uncompressed
	MaxSQPKGTotalUncompressed = 32 * 1024 * 1024 // 32 MiB total uncompressed
	MaxSQPKGCompressionRatio  = 100              // max uncompressed/compressed ratio for >1 MiB files
)

// forbiddenSQPKGExtensions hard-blocks executable binaries, shared libraries, and shell/script payloads.
var forbiddenSQPKGExtensions = map[string]bool{
	".exe":   true,
	".sh":    true,
	".bash":  true,
	".zsh":   true,
	".ksh":   true,
	".csh":   true,
	".bat":   true,
	".cmd":   true,
	".ps1":   true,
	".vbs":   true,
	".so":    true,
	".dylib": true,
	".dll":   true,
	".bin":   true,
	".elf":   true,
	".msi":   true,
	".dmg":   true,
	".pkg":   true,
	".app":   true,
	".apk":   true,
	".jar":   true,
	".class": true,
	".pyc":   true,
	".pyo":   true,
	".wasm":  true,
	".com":   true,
	".scr":   true,
	".deb":   true,
	".rpm":   true,
	".run":   true,
	".out":   true,
}

// SQPKGManifest models the declarative `sqpkg.json` root manifest inside a `.sqpkg.zip`.
type SQPKGManifest struct {
	SchemaVersion string    `json:"schema_version"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Version       string    `json:"version"`
	Description   string    `json:"description,omitempty"`
	Author        string    `json:"author,omitempty"`
	License       string    `json:"license,omitempty"`
	ExportedAt    time.Time `json:"exported_at"`
	SpaceSkeleton []string  `json:"space_skeleton"`
	TableFiles    []string  `json:"table_files,omitempty"`
	BlockFiles    []string  `json:"block_files,omitempty"`
	SkillFiles    []string  `json:"skill_files,omitempty"`
}

// SQPKGTableFieldSchema describes a multi-dimensional table column using immutable field_key.
type SQPKGTableFieldSchema struct {
	FieldKey      string         `json:"field_key"`
	Name          string         `json:"name"`
	Type          string         `json:"type"`
	AIBlockPreset string         `json:"ai_block_preset,omitempty"`
	Sensitive     bool           `json:"sensitive,omitempty"`
	Options       map[string]any `json:"options,omitempty"`
}

// SQPKGTableSchema describes a declarative multi-dimensional table included in an SQPKG suite.
type SQPKGTableSchema struct {
	Slug        string                  `json:"slug"`
	Name        string                  `json:"name"`
	Description string                  `json:"description,omitempty"`
	Fields      []SQPKGTableFieldSchema `json:"fields"`
}

// SQPKGSkillFile describes a declarative SKILL.md document included in an SQPKG suite.
type SQPKGSkillFile struct {
	Slug    string `json:"slug"`
	Path    string `json:"path,omitempty"`
	Content string `json:"content"`
}

// SQPKGAuditSummary reports security validation stats for an imported `.sqpkg.zip`.
type SQPKGAuditSummary struct {
	FilesInspected       int      `json:"files_inspected"`
	TotalUncompressedB   int64    `json:"total_uncompressed_bytes"`
	SkillsScanned        int      `json:"skills_scanned"`
	ToneBlocksValidated  int      `json:"tone_blocks_validated"`
	ZeroBinariesVerified bool     `json:"zero_binaries_verified"`
	Warnings             []string `json:"warnings,omitempty"`
}

// SQPKGPackage is the complete in-memory representation of a pure-declarative `.sqpkg.zip` industry suite.
type SQPKGPackage struct {
	Manifest      SQPKGManifest        `json:"manifest"`
	SpaceSkeleton []string             `json:"space_skeleton"`
	MemoryMD      string               `json:"memory_md"`
	Tables        []SQPKGTableSchema   `json:"tables"`
	ToneBlocks    []ToneBlocksDocument `json:"tone_blocks"`
	Skills        []SQPKGSkillFile     `json:"skills"`
	ExtraFiles    map[string]string    `json:"extra_files,omitempty"`
	Audit         *SQPKGAuditSummary   `json:"audit,omitempty"`
}

// ExportSQPKG exports a pure-declarative `.sqpkg.zip` industry suite via Service.
func (s *Service) ExportSQPKG(ctx context.Context, pkg SQPKGPackage, w io.Writer) error {
	return ExportSQPKG(ctx, pkg, w)
}

// ValidateAndImportSQPKG validates and parses a `.sqpkg.zip` industry suite via Service.
func (s *Service) ValidateAndImportSQPKG(ctx context.Context, zipBytes []byte) (*SQPKGPackage, error) {
	return ValidateAndImportSQPKG(ctx, zipBytes)
}

// ExportSQPKG serializes a pure-declarative SQPKGPackage into a deterministic `.sqpkg.zip` stream:
//   - `sqpkg.json` manifest
//   - space directory skeleton (`skeleton/<dir>/.gitkeep`)
//   - `MEMORY.md` white-box memory template
//   - `tables/<slug>.json` multi-dimensional table schemas
//   - `blocks/<id>.json` validated Tone Blocks IR documents
//   - `skills/<slug>/SKILL.md` statically vetted AI skills
func ExportSQPKG(ctx context.Context, pkg SQPKGPackage, w io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if w == nil {
		return fmt.Errorf("%w: output writer is nil", ErrInvalidInput)
	}

	slug := strings.TrimSpace(pkg.Manifest.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return fmt.Errorf("%w: manifest.slug: %v", ErrInvalidInput, err)
	}
	version := strings.TrimSpace(pkg.Manifest.Version)
	if version == "" {
		version = "1.0.0"
	}
	name := strings.TrimSpace(pkg.Manifest.Name)
	if name == "" {
		name = slug
	}

	// Collect skeleton directories cleanly.
	skelDirs := pkg.SpaceSkeleton
	if len(skelDirs) == 0 && len(pkg.Manifest.SpaceSkeleton) > 0 {
		skelDirs = pkg.Manifest.SpaceSkeleton
	}
	cleanSkeleton := make([]string, 0, len(skelDirs))
	seenSkel := make(map[string]bool)
	for _, rawDir := range skelDirs {
		d, err := sanitizeArchiveRelPath(rawDir)
		if err != nil {
			return fmt.Errorf("%w: invalid space skeleton dir %q: %v", ErrUnsafeSQPKG, rawDir, err)
		}
		if d != "" && !seenSkel[d] {
			seenSkel[d] = true
			cleanSkeleton = append(cleanSkeleton, d)
		}
	}
	sort.Strings(cleanSkeleton)

	// Validate all Tone Blocks IR documents before export.
	for i := range pkg.ToneBlocks {
		if err := pkg.ToneBlocks[i].Validate(); err != nil {
			return fmt.Errorf("devstudio: export sqpkg tone_blocks[%d]: %w", i, err)
		}
	}

	// Validate all SKILL.md entries with static security scanner before export.
	for _, sk := range pkg.Skills {
		report := manifest.ScanSkillMarkdown(sk.Content)
		if !report.Safe {
			return fmt.Errorf("%w: skill %q failed security scan: %w", ErrUnsafeSQPKG, sk.Slug, &MaliciousSkillError{Report: report})
		}
	}

	// Validate any extra declarative files before export.
	extraKeys := make([]string, 0, len(pkg.ExtraFiles))
	for k, content := range pkg.ExtraFiles {
		cleanPath, err := sanitizeArchiveRelPath(k)
		if err != nil {
			return fmt.Errorf("%w: invalid extra file path %q: %v", ErrUnsafeSQPKG, k, err)
		}
		if err := inspectDeclarativeEntry(cleanPath, []byte(content)); err != nil {
			return err
		}
		extraKeys = append(extraKeys, cleanPath)
	}
	sort.Strings(extraKeys)

	zw := zip.NewWriter(w)

	tableFiles := make([]string, 0, len(pkg.Tables))
	blockFiles := make([]string, 0, len(pkg.ToneBlocks))
	skillFiles := make([]string, 0, len(pkg.Skills))

	// Write tables/<slug>.json
	for i, tbl := range pkg.Tables {
		tblSlug := strings.TrimSpace(tbl.Slug)
		if tblSlug == "" {
			tblSlug = fmt.Sprintf("table_%d", i+1)
		}
		if err := validateResourceSlug(tblSlug); err != nil {
			_ = zw.Close()
			return fmt.Errorf("%w: invalid table slug %q: %v", ErrInvalidInput, tblSlug, err)
		}
		for _, f := range tbl.Fields {
			if f.FieldKey != "" && !IsValidFieldKey(f.FieldKey) {
				_ = zw.Close()
				return fmt.Errorf("%w: table %q field %q must use immutable fld_* field_key", ErrInvalidInput, tblSlug, f.FieldKey)
			}
		}
		entryPath := fmt.Sprintf("tables/%s.json", tblSlug)
		raw, err := json.MarshalIndent(tbl, "", "  ")
		if err != nil {
			_ = zw.Close()
			return fmt.Errorf("devstudio: marshal table %q: %w", tblSlug, err)
		}
		if err := writeZipFile(zw, entryPath, raw); err != nil {
			_ = zw.Close()
			return err
		}
		tableFiles = append(tableFiles, entryPath)
	}

	// Write blocks/<id>.json
	for i, blk := range pkg.ToneBlocks {
		blkID := strings.TrimSpace(blk.ID)
		if blkID == "" {
			blkID = fmt.Sprintf("block_%d", i+1)
		}
		cleanID, err := sanitizeArchiveRelPath(blkID)
		if err != nil || strings.Contains(cleanID, "/") {
			_ = zw.Close()
			return fmt.Errorf("%w: invalid block id %q", ErrInvalidInput, blkID)
		}
		entryPath := fmt.Sprintf("blocks/%s.json", cleanID)
		raw, err := json.MarshalIndent(blk, "", "  ")
		if err != nil {
			_ = zw.Close()
			return fmt.Errorf("devstudio: marshal tone block %q: %w", cleanID, err)
		}
		if err := writeZipFile(zw, entryPath, raw); err != nil {
			_ = zw.Close()
			return err
		}
		blockFiles = append(blockFiles, entryPath)
	}

	// Write skills/<slug>/SKILL.md
	for i, sk := range pkg.Skills {
		skSlug := strings.TrimSpace(sk.Slug)
		if skSlug == "" {
			skSlug = fmt.Sprintf("skill_%d", i+1)
		}
		if err := validateResourceSlug(skSlug); err != nil {
			_ = zw.Close()
			return fmt.Errorf("%w: invalid skill slug %q: %v", ErrInvalidInput, skSlug, err)
		}
		entryPath := fmt.Sprintf("skills/%s/SKILL.md", skSlug)
		if err := writeZipFile(zw, entryPath, []byte(sk.Content)); err != nil {
			_ = zw.Close()
			return err
		}
		skillFiles = append(skillFiles, entryPath)
	}

	// Write space skeleton markers
	for _, dir := range cleanSkeleton {
		if err := writeZipFile(zw, path.Join("skeleton", dir, ".gitkeep"), []byte("")); err != nil {
			_ = zw.Close()
			return err
		}
	}

	// Write MEMORY.md
	memoryMD := pkg.MemoryMD
	if memoryMD == "" {
		memoryMD = "# Space Memory\n\n<!-- Declarative white-box memory template -->\n"
	}
	if err := writeZipFile(zw, "MEMORY.md", []byte(memoryMD)); err != nil {
		_ = zw.Close()
		return err
	}

	// Write extra declarative files
	for _, cleanPath := range extraKeys {
		if err := writeZipFile(zw, cleanPath, []byte(pkg.ExtraFiles[cleanPath])); err != nil {
			_ = zw.Close()
			return err
		}
	}

	// Write sqpkg.json manifest
	exportedAt := pkg.Manifest.ExportedAt.UTC()
	if exportedAt.IsZero() {
		exportedAt = time.Now().UTC()
	}
	license := strings.TrimSpace(pkg.Manifest.License)
	if license == "" {
		license = "Apache-2.0"
	}
	m := SQPKGManifest{
		SchemaVersion: SQPKGSchemaVersionV1,
		Slug:          slug,
		Name:          name,
		Version:       version,
		Description:   strings.TrimSpace(pkg.Manifest.Description),
		Author:        strings.TrimSpace(pkg.Manifest.Author),
		License:       license,
		ExportedAt:    exportedAt,
		SpaceSkeleton: cleanSkeleton,
		TableFiles:    tableFiles,
		BlockFiles:    blockFiles,
		SkillFiles:    skillFiles,
	}
	manifestBytes, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		_ = zw.Close()
		return fmt.Errorf("devstudio: marshal sqpkg.json: %w", err)
	}
	if err := writeZipFile(zw, "sqpkg.json", manifestBytes); err != nil {
		_ = zw.Close()
		return err
	}

	if err := zw.Close(); err != nil {
		return fmt.Errorf("devstudio: finalize sqpkg zip: %w", err)
	}
	return nil
}

// ValidateAndImportSQPKG validates and unpacks a pure-declarative `.sqpkg.zip` archive.
//
// Security invariants enforced (all violations return wrapped ErrUnsafeSQPKG):
//   - Anti-ZIP-bomb limits: max archive size, max entry count, max single/total uncompressed bytes, compression ratio check;
//   - Anti-Zip-Slip: rejects `..`, absolute paths, backslashes, NUL bytes, and symlinks;
//   - Zero executable binaries/scripts: rejects forbidden extensions (`.exe`, `.sh`, `.so`, `.dylib`, `.dll`, `.bin`, etc.),
//     magic headers (ELF, Mach-O, PE/MZ, WASM, shebang `#!`), NUL bytes, and non-UTF-8 binary blobs;
//   - Mandatory `ext/manifest.ScanSkillMarkdown` on every `SKILL.md` inside the archive;
//   - Strict `sqpkg.json` and L1 `Tone Blocks IR` validation.
func ValidateAndImportSQPKG(ctx context.Context, zipBytes []byte) (*SQPKGPackage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(zipBytes) == 0 {
		return nil, fmt.Errorf("%w: empty zip archive", ErrUnsafeSQPKG)
	}
	if len(zipBytes) > MaxSQPKGArchiveBytes {
		return nil, fmt.Errorf("%w: archive size %d exceeds max %d bytes", ErrUnsafeSQPKG, len(zipBytes), MaxSQPKGArchiveBytes)
	}

	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return nil, fmt.Errorf("%w: invalid zip archive: %v", ErrUnsafeSQPKG, err)
	}
	if len(zr.File) == 0 {
		return nil, fmt.Errorf("%w: zip archive contains no files", ErrUnsafeSQPKG)
	}
	if len(zr.File) > MaxSQPKGFileCount {
		return nil, fmt.Errorf("%w: archive contains %d entries (max %d)", ErrUnsafeSQPKG, len(zr.File), MaxSQPKGFileCount)
	}

	var (
		totalUncompressed int64
		filesInspected    int
		skillsScanned     int
		blocksValidated   int
		hasManifest       bool
		pkg               = &SQPKGPackage{
			SpaceSkeleton: make([]string, 0),
			Tables:        make([]SQPKGTableSchema, 0),
			ToneBlocks:    make([]ToneBlocksDocument, 0),
			Skills:        make([]SQPKGSkillFile, 0),
			ExtraFiles:    make(map[string]string),
		}
		skelSeen = make(map[string]bool)
	)

	for _, f := range zr.File {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		// Reject symlinks in ZIP.
		if f.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: symlink entry %q is forbidden", ErrUnsafeSQPKG, f.Name)
		}

		// Zip Slip path validation.
		cleanPath, err := sanitizeArchiveRelPath(f.Name)
		if err != nil {
			return nil, fmt.Errorf("%w: unsafe archive entry path %q: %v", ErrUnsafeSQPKG, f.Name, err)
		}
		if f.FileInfo().IsDir() || strings.HasSuffix(f.Name, "/") {
			if strings.HasPrefix(cleanPath, "skeleton/") {
				dir := strings.TrimPrefix(cleanPath, "skeleton/")
				if dir != "" && !skelSeen[dir] {
					skelSeen[dir] = true
					pkg.SpaceSkeleton = append(pkg.SpaceSkeleton, dir)
				}
			}
			continue
		}

		// Check declared sizes against ZIP-bomb limits before inflating.
		if f.UncompressedSize64 > MaxSQPKGSingleFileBytes {
			return nil, fmt.Errorf("%w: entry %q declared size %d exceeds max %d bytes", ErrUnsafeSQPKG, cleanPath, f.UncompressedSize64, MaxSQPKGSingleFileBytes)
		}
		if f.UncompressedSize64 > 1024*1024 {
			comp := f.CompressedSize64
			if comp == 0 {
				comp = 1
			}
			if f.UncompressedSize64/comp > MaxSQPKGCompressionRatio {
				return nil, fmt.Errorf("%w: entry %q compression ratio exceeds safety threshold (potential ZIP bomb)", ErrUnsafeSQPKG, cleanPath)
			}
		}

		// Read entry with strict LimitReader to defend against spoofed ZIP headers.
		rc, err := f.Open()
		if err != nil {
			return nil, fmt.Errorf("%w: open archive entry %q: %v", ErrUnsafeSQPKG, cleanPath, err)
		}
		limited := io.LimitReader(rc, MaxSQPKGSingleFileBytes+1)
		data, readErr := io.ReadAll(limited)
		_ = rc.Close()
		if readErr != nil {
			return nil, fmt.Errorf("%w: read archive entry %q: %v", ErrUnsafeSQPKG, cleanPath, readErr)
		}
		if int64(len(data)) > MaxSQPKGSingleFileBytes {
			return nil, fmt.Errorf("%w: entry %q exceeds max uncompressed file size %d bytes", ErrUnsafeSQPKG, cleanPath, MaxSQPKGSingleFileBytes)
		}

		totalUncompressed += int64(len(data))
		if totalUncompressed > MaxSQPKGTotalUncompressed {
			return nil, fmt.Errorf("%w: total uncompressed archive size exceeds max %d bytes (ZIP bomb protection)", ErrUnsafeSQPKG, MaxSQPKGTotalUncompressed)
		}
		filesInspected++

		// Hard reject executable binaries, forbidden extensions, magic headers, shebangs, and binary blobs.
		if err := inspectDeclarativeEntry(cleanPath, data); err != nil {
			return nil, err
		}

		// Route and validate declarative contents.
		lowerPath := strings.ToLower(cleanPath)
		baseName := strings.ToLower(path.Base(cleanPath))

		switch {
		case cleanPath == "sqpkg.json":
			var m SQPKGManifest
			if err := json.Unmarshal(data, &m); err != nil {
				return nil, fmt.Errorf("%w: invalid sqpkg.json: %v", ErrUnsafeSQPKG, err)
			}
			if err := validateSQPKGManifest(&m); err != nil {
				return nil, err
			}
			pkg.Manifest = m
			hasManifest = true
			for _, dir := range m.SpaceSkeleton {
				sanDir, err := sanitizeArchiveRelPath(dir)
				if err != nil {
					return nil, fmt.Errorf("%w: invalid space_skeleton entry %q: %v", ErrUnsafeSQPKG, dir, err)
				}
				if sanDir != "" && !skelSeen[sanDir] {
					skelSeen[sanDir] = true
					pkg.SpaceSkeleton = append(pkg.SpaceSkeleton, sanDir)
				}
			}

		case cleanPath == "MEMORY.md":
			pkg.MemoryMD = string(data)

		case baseName == "skill.md" || (strings.HasPrefix(lowerPath, "skills/") && strings.HasSuffix(lowerPath, ".md")):
			content := string(data)
			report := manifest.ScanSkillMarkdown(content)
			skillsScanned++
			if !report.Safe {
				return nil, fmt.Errorf("%w: malicious SKILL.md at %q: %w", ErrUnsafeSQPKG, cleanPath, &MaliciousSkillError{Report: report})
			}
			skSlug := deriveSkillSlug(cleanPath)
			pkg.Skills = append(pkg.Skills, SQPKGSkillFile{
				Slug:    skSlug,
				Path:    cleanPath,
				Content: content,
			})

		case strings.HasPrefix(lowerPath, "tables/") && strings.HasSuffix(lowerPath, ".json"):
			var tbl SQPKGTableSchema
			if err := json.Unmarshal(data, &tbl); err != nil {
				return nil, fmt.Errorf("%w: invalid table schema %q: %v", ErrUnsafeSQPKG, cleanPath, err)
			}
			for _, field := range tbl.Fields {
				if field.FieldKey != "" && !IsValidFieldKey(field.FieldKey) {
					return nil, fmt.Errorf("%w: table %q field %q must use immutable fld_* field_key", ErrUnsafeSQPKG, cleanPath, field.FieldKey)
				}
			}
			pkg.Tables = append(pkg.Tables, tbl)

		case strings.HasPrefix(lowerPath, "blocks/") && strings.HasSuffix(lowerPath, ".json"):
			doc, err := ParseAndValidateToneBlocksIR(data)
			if err != nil {
				return nil, fmt.Errorf("%w: invalid Tone Blocks IR in %q: %v", ErrUnsafeSQPKG, cleanPath, err)
			}
			blocksValidated++
			pkg.ToneBlocks = append(pkg.ToneBlocks, *doc)

		case strings.HasPrefix(cleanPath, "skeleton/"):
			dir := strings.TrimPrefix(path.Dir(cleanPath), "skeleton/")
			dir = strings.TrimPrefix(dir, "skeleton")
			dir = strings.Trim(dir, "/")
			if dir != "" && !skelSeen[dir] {
				skelSeen[dir] = true
				pkg.SpaceSkeleton = append(pkg.SpaceSkeleton, dir)
			}

		default:
			pkg.ExtraFiles[cleanPath] = string(data)
		}
	}

	if !hasManifest {
		return nil, fmt.Errorf("%w: missing required sqpkg.json manifest", ErrUnsafeSQPKG)
	}

	sort.Strings(pkg.SpaceSkeleton)
	pkg.Audit = &SQPKGAuditSummary{
		FilesInspected:       filesInspected,
		TotalUncompressedB:   totalUncompressed,
		SkillsScanned:        skillsScanned,
		ToneBlocksValidated:  blocksValidated,
		ZeroBinariesVerified: true,
	}
	return pkg, nil
}

func validateSQPKGManifest(m *SQPKGManifest) error {
	if m.SchemaVersion != SQPKGSchemaVersionV1 {
		return fmt.Errorf("%w: unsupported sqpkg.json schema_version %q (expected %q)", ErrUnsafeSQPKG, m.SchemaVersion, SQPKGSchemaVersionV1)
	}
	if err := validateResourceSlug(strings.TrimSpace(m.Slug)); err != nil {
		return fmt.Errorf("%w: invalid sqpkg.json slug %q: %v", ErrUnsafeSQPKG, m.Slug, err)
	}
	if strings.TrimSpace(m.Version) == "" {
		return fmt.Errorf("%w: sqpkg.json version is required", ErrUnsafeSQPKG)
	}
	return nil
}

// inspectDeclarativeEntry enforces zero executable binaries and zero shell scripts on every entry.
func inspectDeclarativeEntry(entryPath string, data []byte) error {
	ext := strings.ToLower(path.Ext(entryPath))
	if forbiddenSQPKGExtensions[ext] {
		return fmt.Errorf("%w: forbidden executable/script extension %q on %q", ErrUnsafeSQPKG, ext, entryPath)
	}

	// Inspect binary magic headers regardless of file extension (blocks renamed ELF/Mach-O/PE/WASM).
	if kind := detectExecutableMagic(data); kind != "" {
		return fmt.Errorf("%w: forbidden executable binary (%s) detected in %q", ErrUnsafeSQPKG, kind, entryPath)
	}

	// Reject NUL bytes (binary payloads masquerading as declarative text).
	if bytes.IndexByte(data, 0x00) >= 0 {
		return fmt.Errorf("%w: binary NUL byte detected in declarative entry %q", ErrUnsafeSQPKG, entryPath)
	}

	// Declarative SQPKG entries must be valid UTF-8 text.
	if !utf8.Valid(data) {
		return fmt.Errorf("%w: non-UTF-8 binary content detected in %q", ErrUnsafeSQPKG, entryPath)
	}

	return nil
}

func detectExecutableMagic(data []byte) string {
	if len(data) >= 4 {
		// ELF executable / shared library
		if data[0] == 0x7f && data[1] == 'E' && data[2] == 'L' && data[3] == 'F' {
			return "ELF"
		}
		// Mach-O 32/64-bit little/big endian & Universal Fat binary
		if (data[0] == 0xfe && data[1] == 0xed && data[2] == 0xfa && data[3] == 0xce) ||
			(data[0] == 0xce && data[1] == 0xfa && data[2] == 0xed && data[3] == 0xfe) ||
			(data[0] == 0xfe && data[1] == 0xed && data[2] == 0xfa && data[3] == 0xcf) ||
			(data[0] == 0xcf && data[1] == 0xfa && data[2] == 0xed && data[3] == 0xfe) ||
			(data[0] == 0xca && data[1] == 0xfe && data[2] == 0xba && data[3] == 0xbe) ||
			(data[0] == 0xbe && data[1] == 0xba && data[2] == 0xfe && data[3] == 0xca) {
			return "Mach-O"
		}
		// WebAssembly binary
		if data[0] == 0x00 && data[1] == 'a' && data[2] == 's' && data[3] == 'm' {
			return "WASM"
		}
	}
	// Windows PE / DOS MZ executable
	if len(data) >= 2 && data[0] == 'M' && data[1] == 'Z' {
		return "PE/MZ"
	}
	// Unix shebang script (#!/bin/sh, #!/usr/bin/env python3, etc.)
	if len(data) >= 2 && data[0] == '#' && data[1] == '!' {
		return "shebang-script"
	}
	return ""
}

func sanitizeArchiveRelPath(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("empty path")
	}
	if strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("contains NUL byte")
	}
	if strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("contains backslash")
	}
	if strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("absolute path forbidden")
	}
	trimmed := strings.TrimSuffix(raw, "/")
	if trimmed == "" {
		return "", nil
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." {
			return "", fmt.Errorf("path traversal segment '..' forbidden")
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("path escapes archive root")
	}
	return cleaned, nil
}

func deriveSkillSlug(entryPath string) string {
	dir := path.Dir(entryPath)
	base := path.Base(entryPath)
	if strings.EqualFold(base, "SKILL.md") && dir != "." && dir != "skills" {
		return path.Base(dir)
	}
	name := strings.TrimSuffix(base, path.Ext(base))
	return strings.ToLower(name)
}

func writeZipFile(zw *zip.Writer, name string, data []byte) error {
	hdr := &zip.FileHeader{
		Name:     name,
		Method:   zip.Deflate,
		Modified: time.Unix(0, 0).UTC(),
	}
	hdr.SetMode(0o644)
	fw, err := zw.CreateHeader(hdr)
	if err != nil {
		return fmt.Errorf("devstudio: create zip entry %q: %w", name, err)
	}
	if _, err := fw.Write(data); err != nil {
		return fmt.Errorf("devstudio: write zip entry %q: %w", name, err)
	}
	return nil
}
