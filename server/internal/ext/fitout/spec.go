package fitout

import (
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

const (
	// SpecSchemaVersion is the canonical declarative Fit-Out descriptor schema version.
	SpecSchemaVersion = "fdbase.fitout/v1"
	// StorageIsolationNone indicates no dedicated PostgreSQL schema is required.
	StorageIsolationNone = "none"
	// StorageIsolationAppSchema indicates an isolated app_<slug> PostgreSQL schema is provisioned.
	StorageIsolationAppSchema = "app_schema"
)

var semverPattern = regexp.MustCompile(`^v?[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)

// LocalizedText holds bilingual display strings (English and Simplified Chinese).
type LocalizedText struct {
	EN string `json:"en,omitempty"`
	ZH string `json:"zh-CN,omitempty"`
}

// DisplayName returns the preferred non-empty display text, falling back to fallback.
func (l LocalizedText) DisplayName(fallback string) string {
	if s := strings.TrimSpace(l.EN); s != "" {
		return s
	}
	if s := strings.TrimSpace(l.ZH); s != "" {
		return s
	}
	return fallback
}

// Assets describes the declarative starter assets bundled inside a Fit-Out package.
type FitoutAssets struct {
	Spaces     []string       `json:"spaces,omitempty"`
	Tables     []string       `json:"tables,omitempty"`
	Workflows  []string       `json:"workflows,omitempty"`
	Skills     []string       `json:"skills,omitempty"`
	ToneBlocks []string       `json:"tone_blocks,omitempty"`
	Brand      map[string]any `json:"brand,omitempty"`
}

// AssetsSummary is a deterministic, JSON-friendly summary of declarative Fit-Out assets.
type AssetsSummary struct {
	Spaces      []string `json:"spaces"`
	Tables      []string `json:"tables"`
	Workflows   []string `json:"workflows"`
	Skills      []string `json:"skills"`
	ToneBlocks  []string `json:"tone_blocks"`
	HasBrand    bool     `json:"has_brand"`
	TotalAssets int      `json:"total_assets"`
}

// Summary produces a normalized, sorted AssetsSummary from Assets.
func (a FitoutAssets) Summary() AssetsSummary {
	spaces := sortedNonEmptyCopy(a.Spaces)
	tables := sortedNonEmptyCopy(a.Tables)
	workflows := sortedNonEmptyCopy(a.Workflows)
	skills := sortedNonEmptyCopy(a.Skills)
	toneBlocks := sortedNonEmptyCopy(a.ToneBlocks)
	hasBrand := len(a.Brand) > 0
	total := len(spaces) + len(tables) + len(workflows) + len(skills) + len(toneBlocks)
	if hasBrand {
		total++
	}
	return AssetsSummary{
		Spaces:      spaces,
		Tables:      tables,
		Workflows:   workflows,
		Skills:      skills,
		ToneBlocks:  toneBlocks,
		HasBrand:    hasBrand,
		TotalAssets: total,
	}
}

// ToMap serializes Assets into a canonical JSON map suitable for JSONB persistence.
func (a FitoutAssets) ToMap() map[string]any {
	raw, err := json.Marshal(a)
	if err != nil {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return map[string]any{}
	}
	return out
}

// EcosystemPackageRequirement declares a third-party ecosystem package dependency
// (`.difypkg`, `@activepieces/piece-*`, or MIT `n8n-nodes-*`) required by a Fit-Out bundle.
type EcosystemPackageRequirement struct {
	Ecosystem string `json:"ecosystem,omitempty"` // dify | activepieces | n8n_community
	Package   string `json:"package"`
	Version   string `json:"version,omitempty"`
	Optional  bool   `json:"optional,omitempty"`
	Status    string `json:"status,omitempty"` // pending_install | runtime_missing | installed
	Reason    string `json:"reason,omitempty"`
}

// UnmarshalJSON accepts either a shorthand package string (e.g. "@activepieces/piece-notion")
// or a structured EcosystemPackageRequirement object for forward/backward compatibility.
func (e *EcosystemPackageRequirement) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, `"`) {
		var pkg string
		if err := json.Unmarshal(data, &pkg); err != nil {
			return err
		}
		e.Package = strings.TrimSpace(pkg)
		return nil
	}
	type alias EcosystemPackageRequirement
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*e = EcosystemPackageRequirement(decoded)
	e.Ecosystem = strings.TrimSpace(e.Ecosystem)
	e.Package = strings.TrimSpace(e.Package)
	e.Version = strings.TrimSpace(e.Version)
	return nil
}

// Spec is the declarative Fit-Out descriptor (`fitout.json`) at the root of a `.fdbpkg` bundle.
type Spec struct {
	SchemaVersion             string                          `json:"schema_version"`
	Slug                      string                          `json:"slug"`
	Version                   string                          `json:"version"`
	Name                      LocalizedText                   `json:"name"`
	Description               LocalizedText                   `json:"description,omitempty"`
	RequiresCoreVersion       string                          `json:"requires_core_version,omitempty"`
	RequiredCapabilities      []string                        `json:"required_capabilities,omitempty"`
	RequiresPlugins           []string                        `json:"requires_plugins,omitempty"`
	RequiredEcosystemPackages []EcosystemPackageRequirement   `json:"required_ecosystem_packages,omitempty"`
	StorageIsolation          string                          `json:"storage_isolation,omitempty"`
	SchemaName                string                          `json:"schema_name,omitempty"`
	DefaultsFile              string                          `json:"defaults_file,omitempty"`
	Defaults                  map[string]any                  `json:"defaults,omitempty"`
	Ontology                  string                          `json:"ontology,omitempty"`
	Evals                     []string                        `json:"evals,omitempty"`
	Assets                    FitoutAssets                    `json:"assets,omitempty"`
}

// ParseSpec parses and strictly validates a fitout.json descriptor.
func ParseSpec(raw []byte) (*Spec, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: empty fitout.json", ErrInvalidSpec)
	}
	var spec Spec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("%w: parse fitout.json: %v", ErrInvalidSpec, err)
	}
	// Accept camelCase "requiresPlugins" alongside canonical "requires_plugins" for registry/manifest parity.
	var camelProbe struct {
		RequiresPluginsCamel []string `json:"requiresPlugins"`
	}
	if err := json.Unmarshal(raw, &camelProbe); err == nil && len(camelProbe.RequiresPluginsCamel) > 0 {
		spec.RequiresPlugins = append(spec.RequiresPlugins, camelProbe.RequiresPluginsCamel...)
	}
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	return &spec, nil
}

// Validate enforces schema_version, slug, semver, localized name, storage_isolation/schema_name,
// and safe relative path constraints.
func (s *Spec) Validate() error {
	if s == nil {
		return fmt.Errorf("%w: spec is nil", ErrInvalidSpec)
	}
	if strings.TrimSpace(s.SchemaVersion) != SpecSchemaVersion {
		return fmt.Errorf("%w: schema_version must be %q, got %q", ErrInvalidSpec, SpecSchemaVersion, s.SchemaVersion)
	}
	if err := overlay.ValidateFitoutSlug(s.Slug); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidSpec, err)
	}
	ver := strings.TrimSpace(s.Version)
	if !semverPattern.MatchString(ver) {
		return fmt.Errorf("%w: invalid semver version %q", ErrInvalidSpec, s.Version)
	}
	if strings.TrimSpace(s.Name.EN) == "" && strings.TrimSpace(s.Name.ZH) == "" {
		return fmt.Errorf("%w: name.en or name.zh-CN is required", ErrInvalidSpec)
	}

	iso := strings.TrimSpace(s.StorageIsolation)
	if iso == "" {
		iso = StorageIsolationNone
		s.StorageIsolation = iso
	}
	switch iso {
	case StorageIsolationNone:
		if strings.TrimSpace(s.SchemaName) != "" {
			return fmt.Errorf("%w: schema_name must be empty when storage_isolation is %q", ErrInvalidSpec, StorageIsolationNone)
		}
	case StorageIsolationAppSchema:
		expected, err := overlay.AppSchemaNameForSlug(s.Slug)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrInvalidSpec, err)
		}
		if sn := strings.TrimSpace(s.SchemaName); sn != "" {
			if err := overlay.ValidateAppSchemaName(sn); err != nil {
				return fmt.Errorf("%w: %v", ErrInvalidSpec, err)
			}
			if sn != expected {
				return fmt.Errorf("%w: schema_name %q must match canonical %q", ErrInvalidSpec, sn, expected)
			}
		} else {
			s.SchemaName = expected
		}
	default:
		return fmt.Errorf("%w: storage_isolation must be %q or %q, got %q", ErrInvalidSpec, StorageIsolationNone, StorageIsolationAppSchema, iso)
	}

	if df := strings.TrimSpace(s.DefaultsFile); df != "" {
		if _, err := ValidateArchivePath(df); err != nil {
			return fmt.Errorf("%w: defaults_file: %v", ErrInvalidSpec, err)
		}
	}
	if len(s.Defaults) > 0 {
		norm, err := overlay.NormalizeJSONMap(s.Defaults)
		if err != nil {
			return fmt.Errorf("%w: defaults: %v", ErrInvalidSpec, err)
		}
		s.Defaults = norm
	}
	if len(s.RequiresPlugins) > 0 {
		normalized, err := normalizeAndValidateRequiresPlugins(s.Slug, s.RequiresPlugins)
		if err != nil {
			return err
		}
		s.RequiresPlugins = normalized
	}
	if err := validateOntologySpecFields(s); err != nil {
		return err
	}
	return nil
}

func normalizeAndValidateRequiresPlugins(selfSlug string, raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	selfNorm := strings.ToLower(strings.TrimSpace(selfSlug))
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for i, dep := range raw {
		trimmed := strings.TrimSpace(dep)
		if trimmed == "" {
			return nil, fmt.Errorf("%w: requires_plugins[%d] must not be empty", ErrInvalidSpec, i)
		}
		if err := overlay.ValidateFitoutSlug(trimmed); err != nil {
			return nil, fmt.Errorf("%w: requires_plugins[%d]: %v", ErrInvalidSpec, i, err)
		}
		if selfNorm != "" && strings.EqualFold(trimmed, selfNorm) {
			return nil, fmt.Errorf("%w: requires_plugins cannot reference self slug %q", ErrInvalidSpec, trimmed)
		}
		if !seen[trimmed] {
			seen[trimmed] = true
			out = append(out, trimmed)
		}
	}
	return out, nil
}

// ToMap converts the Spec into a JSON map for audit/release persistence.
func (s *Spec) ToMap() map[string]any {
	if s == nil {
		return map[string]any{}
	}
	raw, err := json.Marshal(s)
	if err != nil {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return map[string]any{}
	}
	return out
}

// ResolveArchiveSpec parses fitout.json from an ExtractedArchive and resolves Layer 2 defaults
// from either spec.Defaults, spec.DefaultsFile, or a bundled overlay-v*.json file.
func ResolveArchiveSpec(extracted *ExtractedArchive) (*Spec, map[string]any, error) {
	if extracted == nil {
		return nil, nil, fmt.Errorf("%w: extracted archive is nil", ErrInvalidSpec)
	}
	rawSpec, ok := extracted.Files[SpecFileName]
	if !ok {
		return nil, nil, fmt.Errorf("%w: missing %s in archive", ErrInvalidSpec, SpecFileName)
	}
	spec, err := ParseSpec(rawSpec)
	if err != nil {
		return nil, nil, err
	}

	var fileDefaults map[string]any
	if df := strings.TrimSpace(spec.DefaultsFile); df != "" {
		rawDef, exists := extracted.Files[df]
		if !exists {
			return nil, nil, fmt.Errorf("%w: defaults_file %q not found in archive", ErrInvalidSpec, df)
		}
		if err := json.Unmarshal(rawDef, &fileDefaults); err != nil {
			return nil, nil, fmt.Errorf("%w: parse defaults_file %q: %v", ErrInvalidSpec, df, err)
		}
	} else if len(spec.Defaults) == 0 {
		// Fall back to overlay-v*.json if present at the archive root.
		var overlayFiles []string
		for p := range extracted.Files {
			if path.Dir(p) == "." && strings.HasPrefix(p, "overlay-v") && strings.HasSuffix(p, ".json") {
				overlayFiles = append(overlayFiles, p)
			}
		}
		sort.Strings(overlayFiles)
		if len(overlayFiles) > 0 {
			rawDef := extracted.Files[overlayFiles[len(overlayFiles)-1]]
			if err := json.Unmarshal(rawDef, &fileDefaults); err != nil {
				return nil, nil, fmt.Errorf("%w: parse %q: %v", ErrInvalidSpec, overlayFiles[len(overlayFiles)-1], err)
			}
		}
	}

	merged := overlay.MergePatch(fileDefaults, spec.Defaults)
	norm, err := overlay.NormalizeJSONMap(merged)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: normalize defaults: %v", ErrInvalidSpec, err)
	}
	return spec, norm, nil
}

func sortedNonEmptyCopy(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		t := strings.TrimSpace(s)
		if t == "" || seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
	}
	sort.Strings(out)
	return out
}
