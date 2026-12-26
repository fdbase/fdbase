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

// KBDocumentAsset declares a Markdown/text handbook bundled inside a Fit-Out archive
// to be materialized into a target Living KB space (with optional space_slug routing).
// Accepts either a shorthand relative path string or an object.
type KBDocumentAsset struct {
	Path       string `json:"path"`
	SpaceSlug  string `json:"space_slug,omitempty"`
	TargetPath string `json:"target_path,omitempty"`
	Title      string `json:"title,omitempty"`
	MimeType   string `json:"mime_type,omitempty"`
}

func (d *KBDocumentAsset) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, `"`) {
		var p string
		if err := json.Unmarshal(data, &p); err != nil {
			return err
		}
		d.Path = strings.TrimSpace(p)
		return nil
	}
	type alias KBDocumentAsset
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*d = KBDocumentAsset(decoded)
	d.Path = strings.TrimSpace(d.Path)
	d.SpaceSlug = strings.TrimSpace(d.SpaceSlug)
	d.TargetPath = strings.TrimSpace(d.TargetPath)
	d.Title = strings.TrimSpace(d.Title)
	d.MimeType = strings.TrimSpace(d.MimeType)
	return nil
}

func (d KBDocumentAsset) MarshalJSON() ([]byte, error) {
	if d.SpaceSlug == "" && d.TargetPath == "" && d.Title == "" && d.MimeType == "" {
		return json.Marshal(d.Path)
	}
	type alias KBDocumentAsset
	return json.Marshal(alias(d))
}

// VFSTemplateAsset declares a document/template file (e.g. .docx, .xlsx, .md) bundled in a
// Fit-Out archive to be materialized into a target space's VFS.
type VFSTemplateAsset struct {
	Path       string `json:"path"`
	SpaceSlug  string `json:"space_slug,omitempty"`
	TargetPath string `json:"target_path,omitempty"`
	Name       string `json:"name,omitempty"`
	MimeType   string `json:"mime_type,omitempty"`
}

func (t *VFSTemplateAsset) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, `"`) {
		var p string
		if err := json.Unmarshal(data, &p); err != nil {
			return err
		}
		t.Path = strings.TrimSpace(p)
		return nil
	}
	type alias VFSTemplateAsset
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*t = VFSTemplateAsset(decoded)
	t.Path = strings.TrimSpace(t.Path)
	t.SpaceSlug = strings.TrimSpace(t.SpaceSlug)
	t.TargetPath = strings.TrimSpace(t.TargetPath)
	t.Name = strings.TrimSpace(t.Name)
	t.MimeType = strings.TrimSpace(t.MimeType)
	return nil
}

func (t VFSTemplateAsset) MarshalJSON() ([]byte, error) {
	if t.SpaceSlug == "" && t.TargetPath == "" && t.Name == "" && t.MimeType == "" {
		return json.Marshal(t.Path)
	}
	type alias VFSTemplateAsset
	return json.Marshal(alias(t))
}

// DemoSeedAsset declares a controlled demo/starter dataset JSON file bundled inside a
// Fit-Out archive (materialized inside an audited approved execution context without
// ever disabling table approval_lock_fields).
type DemoSeedAsset struct {
	Path      string `json:"path"`
	SpaceSlug string `json:"space_slug,omitempty"`
	TableSlug string `json:"table_slug,omitempty"`
}

func (s *DemoSeedAsset) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, `"`) {
		var p string
		if err := json.Unmarshal(data, &p); err != nil {
			return err
		}
		s.Path = strings.TrimSpace(p)
		return nil
	}
	type alias DemoSeedAsset
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*s = DemoSeedAsset(decoded)
	s.Path = strings.TrimSpace(s.Path)
	s.SpaceSlug = strings.TrimSpace(s.SpaceSlug)
	s.TableSlug = strings.TrimSpace(s.TableSlug)
	return nil
}

func (s DemoSeedAsset) MarshalJSON() ([]byte, error) {
	if s.SpaceSlug == "" && s.TableSlug == "" {
		return json.Marshal(s.Path)
	}
	type alias DemoSeedAsset
	return json.Marshal(alias(s))
}

// FitoutRoleSpec declares an industry/domain business role (e.g. sales_manager, risk_partner)
// with default base RBAC role mapping and ABAC attribute presets.
type FitoutRoleSpec struct {
	Slug         string         `json:"slug"`
	Name         LocalizedText  `json:"name,omitempty"`
	Description  LocalizedText  `json:"description,omitempty"`
	BaseRole     string         `json:"base_role,omitempty"` // member | fde | admin | owner (default "member")
	Permissions  []string       `json:"permissions,omitempty"`
	ABACDefaults map[string]any `json:"abac_defaults,omitempty"`
}

// RequiredSecretSpec declares a secret/credential key required by workflows or connectors
// in a Fit-Out bundle so post-install readiness probes can report pending configuration.
type RequiredSecretSpec struct {
	Key         string        `json:"key"`
	Scope       string        `json:"scope,omitempty"` // vault | workflow | connector | env
	Description LocalizedText `json:"description,omitempty"`
	Optional    bool          `json:"optional,omitempty"`
}

func (r *RequiredSecretSpec) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, `"`) {
		var k string
		if err := json.Unmarshal(data, &k); err != nil {
			return err
		}
		r.Key = strings.TrimSpace(k)
		return nil
	}
	type alias RequiredSecretSpec
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*r = RequiredSecretSpec(decoded)
	r.Key = strings.TrimSpace(r.Key)
	r.Scope = strings.TrimSpace(r.Scope)
	return nil
}

// FitoutAssets describes the declarative starter assets bundled inside a Fit-Out package.
type FitoutAssets struct {
	Spaces       []string           `json:"spaces,omitempty"`
	Tables       []string           `json:"tables,omitempty"`
	Workflows    []string           `json:"workflows,omitempty"`
	Skills       []string           `json:"skills,omitempty"`
	ToneBlocks   []string           `json:"tone_blocks,omitempty"`
	KBDocuments  []KBDocumentAsset  `json:"kb_documents,omitempty"`
	VFSTemplates []VFSTemplateAsset `json:"vfs_templates,omitempty"`
	DemoSeeds    []DemoSeedAsset    `json:"demo_seeds,omitempty"`
	Brand        map[string]any     `json:"brand,omitempty"`
}

// AssetsSummary is a deterministic, JSON-friendly summary of declarative Fit-Out assets.
type AssetsSummary struct {
	Spaces       []string `json:"spaces"`
	Tables       []string `json:"tables"`
	Workflows    []string `json:"workflows"`
	Skills       []string `json:"skills"`
	ToneBlocks   []string `json:"tone_blocks"`
	KBDocuments  []string `json:"kb_documents,omitempty"`
	VFSTemplates []string `json:"vfs_templates,omitempty"`
	DemoSeeds    []string `json:"demo_seeds,omitempty"`
	HasBrand     bool     `json:"has_brand"`
	TotalAssets  int      `json:"total_assets"`
}

// Summary produces a normalized, sorted AssetsSummary from Assets.
func (a FitoutAssets) Summary() AssetsSummary {
	spaces := sortedNonEmptyCopy(a.Spaces)
	tables := sortedNonEmptyCopy(a.Tables)
	workflows := sortedNonEmptyCopy(a.Workflows)
	skills := sortedNonEmptyCopy(a.Skills)
	toneBlocks := sortedNonEmptyCopy(a.ToneBlocks)
	kbPaths := make([]string, 0, len(a.KBDocuments))
	for _, d := range a.KBDocuments {
		kbPaths = append(kbPaths, d.Path)
	}
	kbDocs := sortedNonEmptyCopy(kbPaths)
	tplPaths := make([]string, 0, len(a.VFSTemplates))
	for _, t := range a.VFSTemplates {
		tplPaths = append(tplPaths, t.Path)
	}
	vfsTpls := sortedNonEmptyCopy(tplPaths)
	seedPaths := make([]string, 0, len(a.DemoSeeds))
	for _, s := range a.DemoSeeds {
		seedPaths = append(seedPaths, s.Path)
	}
	demoSeeds := sortedNonEmptyCopy(seedPaths)

	hasBrand := len(a.Brand) > 0
	total := len(spaces) + len(tables) + len(workflows) + len(skills) + len(toneBlocks) + len(kbDocs) + len(vfsTpls) + len(demoSeeds)
	if hasBrand {
		total++
	}
	out := AssetsSummary{
		Spaces:      spaces,
		Tables:      tables,
		Workflows:   workflows,
		Skills:      skills,
		ToneBlocks:  toneBlocks,
		HasBrand:    hasBrand,
		TotalAssets: total,
	}
	if len(kbDocs) > 0 {
		out.KBDocuments = kbDocs
	}
	if len(vfsTpls) > 0 {
		out.VFSTemplates = vfsTpls
	}
	if len(demoSeeds) > 0 {
		out.DemoSeeds = demoSeeds
	}
	return out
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
	SchemaVersion             string                        `json:"schema_version"`
	Slug                      string                        `json:"slug"`
	Version                   string                        `json:"version"`
	Name                      LocalizedText                 `json:"name"`
	Description               LocalizedText                 `json:"description,omitempty"`
	RequiresCoreVersion       string                        `json:"requires_core_version,omitempty"`
	RequiredCapabilities      []string                      `json:"required_capabilities,omitempty"`
	RequiresPlugins           []string                      `json:"requires_plugins,omitempty"`
	RequiredEcosystemPackages []EcosystemPackageRequirement `json:"required_ecosystem_packages,omitempty"`
	StorageIsolation          string                        `json:"storage_isolation,omitempty"`
	SchemaName                string                        `json:"schema_name,omitempty"`
	DefaultsFile              string                        `json:"defaults_file,omitempty"`
	Defaults                  map[string]any                `json:"defaults,omitempty"`
	Ontology                  string                        `json:"ontology,omitempty"`
	Evals                     []string                      `json:"evals,omitempty"`
	Roles                     []FitoutRoleSpec              `json:"roles,omitempty"`
	RequiredSecrets           []RequiredSecretSpec          `json:"required_secrets,omitempty"`
	Assets                    FitoutAssets                  `json:"assets,omitempty"`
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
	// Accept camelCase aliases alongside canonical snake_case for registry/manifest parity.
	var camelProbe struct {
		RequiresPluginsCamel []string             `json:"requiresPlugins"`
		RequiredSecretsCamel []RequiredSecretSpec `json:"requiredSecrets"`
		AssetsCamel          struct {
			KBDocumentsCamel  []KBDocumentAsset  `json:"kbDocuments"`
			VFSTemplatesCamel []VFSTemplateAsset `json:"vfsTemplates"`
			DemoSeedsCamel    []DemoSeedAsset    `json:"demoSeeds"`
		} `json:"assets"`
	}
	if err := json.Unmarshal(raw, &camelProbe); err == nil {
		if len(camelProbe.RequiresPluginsCamel) > 0 {
			spec.RequiresPlugins = append(spec.RequiresPlugins, camelProbe.RequiresPluginsCamel...)
		}
		if len(camelProbe.RequiredSecretsCamel) > 0 && len(spec.RequiredSecrets) == 0 {
			spec.RequiredSecrets = camelProbe.RequiredSecretsCamel
		}
		if len(camelProbe.AssetsCamel.KBDocumentsCamel) > 0 && len(spec.Assets.KBDocuments) == 0 {
			spec.Assets.KBDocuments = camelProbe.AssetsCamel.KBDocumentsCamel
		}
		if len(camelProbe.AssetsCamel.VFSTemplatesCamel) > 0 && len(spec.Assets.VFSTemplates) == 0 {
			spec.Assets.VFSTemplates = camelProbe.AssetsCamel.VFSTemplatesCamel
		}
		if len(camelProbe.AssetsCamel.DemoSeedsCamel) > 0 && len(spec.Assets.DemoSeeds) == 0 {
			spec.Assets.DemoSeeds = camelProbe.AssetsCamel.DemoSeedsCamel
		}
	}
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	return &spec, nil
}

// Validate enforces schema_version, slug, semver, localized name, storage_isolation/schema_name,
// roles, required_secrets, and safe relative path constraints.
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
	if err := validateRolesAndSecrets(s); err != nil {
		return err
	}
	if err := validateExtendedAssetPaths(&s.Assets); err != nil {
		return err
	}
	if err := validateOntologySpecFields(s); err != nil {
		return err
	}
	return nil
}

var roleSlugPattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,62}$`)

func validateRolesAndSecrets(s *Spec) error {
	seenRoles := make(map[string]bool, len(s.Roles))
	for i := range s.Roles {
		slug := strings.ToLower(strings.TrimSpace(s.Roles[i].Slug))
		if !roleSlugPattern.MatchString(slug) {
			return fmt.Errorf("%w: roles[%d].slug %q is invalid", ErrInvalidSpec, i, s.Roles[i].Slug)
		}
		if seenRoles[slug] {
			return fmt.Errorf("%w: duplicate roles[%d].slug %q", ErrInvalidSpec, i, slug)
		}
		seenRoles[slug] = true
		s.Roles[i].Slug = slug

		base := strings.ToLower(strings.TrimSpace(s.Roles[i].BaseRole))
		if base == "" {
			base = "member"
		}
		switch base {
		case "member", "fde", "admin", "owner":
			s.Roles[i].BaseRole = base
		default:
			return fmt.Errorf("%w: roles[%d].base_role %q must be one of member|fde|admin|owner", ErrInvalidSpec, i, s.Roles[i].BaseRole)
		}
	}

	seenSecrets := make(map[string]bool, len(s.RequiredSecrets))
	for i := range s.RequiredSecrets {
		key := strings.TrimSpace(s.RequiredSecrets[i].Key)
		if key == "" || len(key) > 128 || strings.ContainsAny(key, " \t\r\n/\\") {
			return fmt.Errorf("%w: required_secrets[%d].key %q is invalid", ErrInvalidSpec, i, s.RequiredSecrets[i].Key)
		}
		if seenSecrets[key] {
			return fmt.Errorf("%w: duplicate required_secrets[%d].key %q", ErrInvalidSpec, i, key)
		}
		seenSecrets[key] = true
		s.RequiredSecrets[i].Key = key
	}
	return nil
}

func validateExtendedAssetPaths(a *FitoutAssets) error {
	if a == nil {
		return nil
	}
	for i := range a.KBDocuments {
		norm, err := ValidateArchivePath(a.KBDocuments[i].Path)
		if err != nil {
			return fmt.Errorf("%w: assets.kb_documents[%d]: %v", ErrInvalidSpec, i, err)
		}
		a.KBDocuments[i].Path = norm
		if tp := strings.TrimSpace(a.KBDocuments[i].TargetPath); tp != "" {
			normTP, tErr := ValidateArchivePath(tp)
			if tErr != nil {
				return fmt.Errorf("%w: assets.kb_documents[%d].target_path: %v", ErrInvalidSpec, i, tErr)
			}
			a.KBDocuments[i].TargetPath = normTP
		}
	}
	for i := range a.VFSTemplates {
		norm, err := ValidateArchivePath(a.VFSTemplates[i].Path)
		if err != nil {
			return fmt.Errorf("%w: assets.vfs_templates[%d]: %v", ErrInvalidSpec, i, err)
		}
		a.VFSTemplates[i].Path = norm
		if tp := strings.TrimSpace(a.VFSTemplates[i].TargetPath); tp != "" {
			normTP, tErr := ValidateArchivePath(tp)
			if tErr != nil {
				return fmt.Errorf("%w: assets.vfs_templates[%d].target_path: %v", ErrInvalidSpec, i, tErr)
			}
			a.VFSTemplates[i].TargetPath = normTP
		}
	}
	for i := range a.DemoSeeds {
		norm, err := ValidateArchivePath(a.DemoSeeds[i].Path)
		if err != nil {
			return fmt.Errorf("%w: assets.demo_seeds[%d]: %v", ErrInvalidSpec, i, err)
		}
		a.DemoSeeds[i].Path = norm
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
