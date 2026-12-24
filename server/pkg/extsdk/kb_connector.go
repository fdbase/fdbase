package extsdk

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

// Canonical Layer 2 enterprise knowledge base connector profile and standard tool contracts.
// All connector RPCs run over existing ext/wire v2 primitives (tool.invoke, search.query,
// resource.resolve) without expanding the underlying JSON-RPC frame envelope.
const (
	// CapKBConnectorV1 is the capability token advertised in ManifestV2.Provides by
	// compliant external enterprise knowledge base connectors.
	CapKBConnectorV1 = "cap.kb.connector/v1"

	// CapabilityKBConnector is the wire v2 registration capability tag for KB connectors.
	CapabilityKBConnector = "kb.connector"

	// Standard ext/wire v2 tool names invoked via tool.invoke on cap.kb.connector/v1 peers.
	ToolConnectorSyncDelta   = "connector.sync_delta"
	ToolConnectorResolveACL  = "connector.resolve_acl"
	ToolConnectorHealthProbe = "connector.health_probe"

	// Canonical consumption modes for a KB connector binding.
	ConnectorSyncModeMirrorIndex   = "mirror_index"
	ConnectorSyncModeFederatedLive = "federated_live"

	// Canonical ACL mirroring strategies for projecting allowed_principals TEXT[].
	ConnectorACLMirrorIntersection   = "intersection"
	ConnectorACLMirrorSpaceOnly      = "space_only"
	ConnectorACLMirrorStrictExternal = "strict_external"

	// Canonical connector binding lifecycle statuses.
	ConnectorStatusPending        = "pending"
	ConnectorStatusReady          = "ready"
	ConnectorStatusSyncing        = "syncing"
	ConnectorStatusError          = "error"
	ConnectorStatusPaused         = "paused"
	ConnectorStatusReauthRequired = "reauth_required"

	// Canonical external principal prefixes.
	PrincipalPrefixUser    = "user:"
	PrincipalPrefixDept    = "dept:"
	PrincipalPrefixOrg     = "org:"
	PrincipalPrefixExtUser = "ext_user:"
	PrincipalPrefixExtDept = "ext_dept:"
	PrincipalPrefixEmail   = "email:"
)

// ConnectorAttachmentRef passes binary attachments out-of-band without Base64 inflation
// over ext/wire v2 frames (via fdb:// URIs, pre-signed HTTPS stream URLs, or UDS paths).
type ConnectorAttachmentRef struct {
	URI       string    `json:"uri,omitempty"`
	StreamURL string    `json:"stream_url,omitempty"`
	UDSPath   string    `json:"uds_path,omitempty"`
	Filename  string    `json:"filename,omitempty"`
	MimeType  string    `json:"mime_type,omitempty"`
	SizeBytes int64     `json:"size_bytes,omitempty"`
	SHA256    string    `json:"sha256,omitempty"`
	ExpiresAt time.Time `json:"expires_at,omitempty"`
}

// Validate enforces zero-Base64 out-of-band attachment hygiene and path safety.
func (a ConnectorAttachmentRef) Validate() error {
	uri := strings.TrimSpace(a.URI)
	streamURL := strings.TrimSpace(a.StreamURL)
	udsPath := strings.TrimSpace(a.UDSPath)

	if uri == "" && streamURL == "" && udsPath == "" {
		return errors.New("attachment ref requires at least one of uri, stream_url, or uds_path")
	}
	if a.SizeBytes < 0 {
		return fmt.Errorf("attachment size_bytes %d must not be negative", a.SizeBytes)
	}
	if uri != "" {
		if strings.HasPrefix(strings.ToLower(uri), "data:") {
			return errors.New("attachment uri forbids inline data/base64 payloads; use stream_url or fdb:// URI")
		}
		if _, err := ParseURI(uri); err != nil {
			return fmt.Errorf("invalid attachment fdb:// uri: %w", err)
		}
	}
	if streamURL != "" {
		lower := strings.ToLower(streamURL)
		if strings.HasPrefix(lower, "data:") {
			return errors.New("attachment stream_url forbids inline data/base64 payloads")
		}
		u, err := url.Parse(streamURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || strings.TrimSpace(u.Hostname()) == "" {
			return fmt.Errorf("invalid attachment stream_url %q: expected http(s) URL with host", streamURL)
		}
		if u.User != nil {
			return errors.New("attachment stream_url must not embed credentials in userinfo")
		}
	}
	if udsPath != "" {
		if strings.Contains(udsPath, "..") || strings.ContainsRune(udsPath, 0) {
			return fmt.Errorf("invalid attachment uds_path %q: path traversal forbidden", udsPath)
		}
	}
	if strings.Contains(a.Filename, "..") || strings.ContainsAny(a.Filename, `/\`) {
		return fmt.Errorf("invalid attachment filename %q", a.Filename)
	}
	return nil
}

// ExternalDocDelta represents a single created or updated external knowledge document
// yielded by `connector.sync_delta`.
type ExternalDocDelta struct {
	ExternalID      string                   `json:"external_id"`
	ExternalRev     string                   `json:"external_rev,omitempty"`
	Title           string                   `json:"title"`
	RelPath         string                   `json:"rel_path,omitempty"`
	ExternalURL     string                   `json:"external_url,omitempty"`
	ContentMarkdown string                   `json:"content_markdown,omitempty"`
	MimeType        string                   `json:"mime_type,omitempty"`
	Attachments     []ConnectorAttachmentRef `json:"attachments,omitempty"`
	ACLPrincipals   []string                 `json:"acl_principals,omitempty"`
	Metadata        map[string]any           `json:"metadata,omitempty"`
	UpdatedAt       time.Time                `json:"updated_at,omitempty"`
}

// Validate checks structural and security invariants of an ExternalDocDelta.
func (d ExternalDocDelta) Validate() error {
	id := strings.TrimSpace(d.ExternalID)
	if id == "" {
		return errors.New("external_doc_delta.external_id is required")
	}
	if err := validateResourceID(id); err != nil {
		return fmt.Errorf("external_doc_delta.external_id invalid: %w", err)
	}
	if strings.Contains(d.RelPath, "..") || strings.ContainsRune(d.RelPath, '\\') {
		return fmt.Errorf("external_doc_delta.rel_path %q must not contain path traversal", d.RelPath)
	}
	if rawURL := strings.TrimSpace(d.ExternalURL); rawURL != "" {
		u, err := url.Parse(rawURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || strings.TrimSpace(u.Hostname()) == "" {
			return fmt.Errorf("external_doc_delta.external_url %q must be a valid http(s) URL", d.ExternalURL)
		}
	}
	for i, att := range d.Attachments {
		if err := att.Validate(); err != nil {
			return fmt.Errorf("external_doc_delta.attachments[%d]: %w", i, err)
		}
	}
	return nil
}

// ConnectorSyncDeltaInput is the canonical input payload for `connector.sync_delta`.
type ConnectorSyncDeltaInput struct {
	BindingID string            `json:"binding_id"`
	SpaceSlug string            `json:"space_slug"`
	RootRef   string            `json:"root_ref"`
	Cursor    string            `json:"cursor,omitempty"`
	Limit     int               `json:"limit,omitempty"`
	Config    map[string]any    `json:"config,omitempty"`
	Secrets   map[string]string `json:"secrets,omitempty"`
}

// Validate checks required fields on ConnectorSyncDeltaInput.
func (in ConnectorSyncDeltaInput) Validate() error {
	if isBlank(in.BindingID) {
		return errors.New("connector.sync_delta: binding_id is required")
	}
	if !isValidSpaceSegment(strings.TrimSpace(in.SpaceSlug)) {
		return fmt.Errorf("connector.sync_delta: invalid space_slug %q", in.SpaceSlug)
	}
	if isBlank(in.RootRef) {
		return errors.New("connector.sync_delta: root_ref is required")
	}
	if in.Limit < 0 || in.Limit > 1000 {
		return fmt.Errorf("connector.sync_delta: limit %d out of range [0, 1000]", in.Limit)
	}
	return nil
}

// Redacted returns a shallow copy with all secret values replaced by "[REDACTED]" for safe logging.
func (in ConnectorSyncDeltaInput) Redacted() ConnectorSyncDeltaInput {
	cp := in
	cp.Secrets = redactStringMap(in.Secrets)
	return cp
}

// ConnectorSyncDeltaOutput is the canonical output payload for `connector.sync_delta`.
type ConnectorSyncDeltaOutput struct {
	Items              []ExternalDocDelta `json:"items"`
	DeletedExternalIDs []string           `json:"deleted_external_ids,omitempty"`
	NextCursor         string             `json:"next_cursor,omitempty"`
	HasMore            bool               `json:"has_more,omitempty"`
}

// Validate checks every delta item and deleted ID in ConnectorSyncDeltaOutput.
func (out ConnectorSyncDeltaOutput) Validate() error {
	for i, item := range out.Items {
		if err := item.Validate(); err != nil {
			return fmt.Errorf("items[%d]: %w", i, err)
		}
	}
	for i, delID := range out.DeletedExternalIDs {
		if err := validateResourceID(strings.TrimSpace(delID)); err != nil {
			return fmt.Errorf("deleted_external_ids[%d]: %w", i, err)
		}
	}
	return nil
}

// ExternalACLSubjectMapping maps an external user or department principal onto FDBase
// identity keys (`user_identities` / `departments` / email) for ACL intersection.
type ExternalACLSubjectMapping struct {
	ExternalPrincipal string `json:"external_principal"`
	SubjectType       string `json:"subject_type"` // "user" | "department"
	Provider          string `json:"provider,omitempty"`
	TenantKey         string `json:"tenant_key,omitempty"`
	ExternalID        string `json:"external_id"`
	Email             string `json:"email,omitempty"`
	DisplayName       string `json:"display_name,omitempty"`
}

// Validate verifies required fields on ExternalACLSubjectMapping.
func (m ExternalACLSubjectMapping) Validate() error {
	if isBlank(m.ExternalPrincipal) {
		return errors.New("acl mapping external_principal is required")
	}
	switch strings.ToLower(strings.TrimSpace(m.SubjectType)) {
	case "user", "department":
	default:
		return fmt.Errorf("acl mapping subject_type %q must be 'user' or 'department'", m.SubjectType)
	}
	if isBlank(m.ExternalID) && isBlank(m.Email) {
		return errors.New("acl mapping requires external_id or email")
	}
	return nil
}

// ConnectorResolveACLInput is the canonical input payload for `connector.resolve_acl`.
type ConnectorResolveACLInput struct {
	BindingID          string            `json:"binding_id"`
	SpaceSlug          string            `json:"space_slug"`
	RootRef            string            `json:"root_ref,omitempty"`
	ExternalPrincipals []string          `json:"external_principals,omitempty"`
	Cursor             string            `json:"cursor,omitempty"`
	Limit              int               `json:"limit,omitempty"`
	Config             map[string]any    `json:"config,omitempty"`
	Secrets            map[string]string `json:"secrets,omitempty"`
}

// Redacted returns a shallow copy with secret values scrubbed.
func (in ConnectorResolveACLInput) Redacted() ConnectorResolveACLInput {
	cp := in
	cp.Secrets = redactStringMap(in.Secrets)
	return cp
}

// ConnectorResolveACLOutput is the canonical output payload for `connector.resolve_acl`.
type ConnectorResolveACLOutput struct {
	Mappings   []ExternalACLSubjectMapping `json:"mappings"`
	NextCursor string                      `json:"next_cursor,omitempty"`
	HasMore    bool                        `json:"has_more,omitempty"`
}

// Validate checks every ACL subject mapping in ConnectorResolveACLOutput.
func (out ConnectorResolveACLOutput) Validate() error {
	for i, m := range out.Mappings {
		if err := m.Validate(); err != nil {
			return fmt.Errorf("mappings[%d]: %w", i, err)
		}
	}
	return nil
}

// ConnectorHealthProbeInput is the canonical input payload for `connector.health_probe`.
type ConnectorHealthProbeInput struct {
	BindingID string            `json:"binding_id,omitempty"`
	SpaceSlug string            `json:"space_slug,omitempty"`
	RootRef   string            `json:"root_ref,omitempty"`
	Config    map[string]any    `json:"config,omitempty"`
	Secrets   map[string]string `json:"secrets,omitempty"`
}

// Redacted returns a shallow copy with secret values scrubbed.
func (in ConnectorHealthProbeInput) Redacted() ConnectorHealthProbeInput {
	cp := in
	cp.Secrets = redactStringMap(in.Secrets)
	return cp
}

// ConnectorHealthProbeOutput is the canonical output payload for `connector.health_probe`.
type ConnectorHealthProbeOutput struct {
	OK                 bool       `json:"ok"`
	Status             string     `json:"status"` // "ready" | "degraded" | "reauth_required" | "error"
	ReauthRequired     bool       `json:"reauth_required,omitempty"`
	RateLimitRemaining int        `json:"rate_limit_remaining,omitempty"`
	RateLimitResetAt   *time.Time `json:"rate_limit_reset_at,omitempty"`
	WebhookActive      bool       `json:"webhook_active,omitempty"`
	Message            string     `json:"message,omitempty"`
	CheckedAt          time.Time  `json:"checked_at"`
}

// ConnectorResourceUpsertedPayload is the canonical Layer 2 CloudEvents payload emitted on
// `resource.upserted` when an external document is mirrored to BlobStore.
// Downstream plugins (ext-refinery, ext-rag-pgvector) consume it unidirectionally without
// cross-brick SQL or touching space_files.
type ConnectorResourceUpsertedPayload struct {
	URI               string         `json:"uri"`
	BindingID         string         `json:"binding_id"`
	SpaceID           string         `json:"space_id"`
	SpaceSlug         string         `json:"space_slug"`
	PluginSlug        string         `json:"plugin_slug"`
	ExternalID        string         `json:"external_id"`
	ExternalRev       string         `json:"external_rev,omitempty"`
	Title             string         `json:"title"`
	RelPath           string         `json:"rel_path,omitempty"`
	ExternalURL       string         `json:"external_url,omitempty"`
	BlobKey           string         `json:"blob_key"`
	MimeType          string         `json:"mime_type,omitempty"`
	AllowedPrincipals []string       `json:"allowed_principals"`
	Metadata          map[string]any `json:"metadata,omitempty"`
	SyncedAt          time.Time      `json:"synced_at"`
}

// ConnectorResourceDeletedPayload is the canonical Layer 2 CloudEvents payload emitted on
// `resource.deleted` when an external document tombstone is processed.
type ConnectorResourceDeletedPayload struct {
	URI        string    `json:"uri"`
	BindingID  string    `json:"binding_id"`
	SpaceID    string    `json:"space_id"`
	SpaceSlug  string    `json:"space_slug"`
	PluginSlug string    `json:"plugin_slug"`
	ExternalID string    `json:"external_id"`
	DeletedAt  time.Time `json:"deleted_at"`
}

// FormatConnectorDocURI builds and validates the canonical fdb:// URI for an external KB document:
//
//	fdb://<space>/ext:<connector_slug>/doc/<external_id>
func FormatConnectorDocURI(spaceSlug, connectorSlug, externalID string) (string, error) {
	u := ResourceURI{
		Space:      strings.TrimSpace(spaceSlug),
		Provider:   "ext:" + strings.TrimSpace(connectorSlug),
		Kind:       "doc",
		ResourceID: strings.TrimSpace(externalID),
	}
	return u.FormatValidated()
}

// HasCapability reports whether m advertises capToken in ManifestV2.Provides.
func (m *ManifestV2) HasCapability(capToken string) bool {
	if m == nil {
		return false
	}
	target := strings.TrimSpace(capToken)
	for _, p := range m.Provides {
		if p == target {
			return true
		}
	}
	return false
}

// ValidateConnectorManifest enforces cap.kb.connector/v1 profile requirements on a ManifestV2:
//   - Passes base ManifestV2.Validate()
//   - Advertises "cap.kb.connector/v1" in Provides
//   - Declares at least one valid non-wildcard egress domain in permissions.egressDomains
//   - Marks every secret-like configSchema property with "x-secret": true
func ValidateConnectorManifest(m *ManifestV2) error {
	if err := m.Validate(); err != nil {
		return err
	}
	if !m.HasCapability(CapKBConnectorV1) {
		return fmt.Errorf("connector manifest %q must declare %q in provides", m.Slug, CapKBConnectorV1)
	}
	if len(m.Permissions.EgressDomains) == 0 {
		return fmt.Errorf("connector manifest %q must declare permissions.egressDomains allowlist", m.Slug)
	}
	for i, d := range m.Permissions.EgressDomains {
		if err := ValidateEgressDomainPattern(d); err != nil {
			return fmt.Errorf("connector manifest %q permissions.egressDomains[%d]: %w", m.Slug, i, err)
		}
	}
	if err := validateConfigSchemaSecretAnnotations(m.ConfigSchema); err != nil {
		return fmt.Errorf("connector manifest %q: %w", m.Slug, err)
	}
	return nil
}

// ValidateEgressDomainPattern checks that a single egress domain allowlist entry is safe
// (exact hostname like "open.feishu.cn" or single-level wildcard "*.atlassian.net",
// forbidding bare "*", schemes/paths, and IP literals).
func ValidateEgressDomainPattern(pattern string) error {
	p := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(pattern), "."))
	if p == "" {
		return errors.New("egress domain must not be empty")
	}
	if p == "*" || p == "*.*" {
		return fmt.Errorf("egress domain %q is too permissive", pattern)
	}
	if strings.ContainsAny(p, " /\\:@?#") {
		return fmt.Errorf("egress domain %q must be a bare hostname or *.suffix", pattern)
	}
	checkHost := p
	if strings.HasPrefix(p, "*.") {
		checkHost = p[2:]
		if strings.Contains(checkHost, "*") || !strings.Contains(checkHost, ".") {
			return fmt.Errorf("wildcard egress domain %q must target a concrete suffix (e.g. *.example.com)", pattern)
		}
	} else if strings.Contains(p, "*") {
		return fmt.Errorf("invalid wildcard placement in egress domain %q", pattern)
	}
	if _, err := netip.ParseAddr(checkHost); err == nil {
		return fmt.Errorf("egress domain %q must not be a raw IP literal", pattern)
	}
	if checkHost == "localhost" || strings.HasSuffix(checkHost, ".localhost") ||
		checkHost == "metadata.google.internal" || checkHost == "metadata.goog" {
		return fmt.Errorf("egress domain %q targets forbidden local/metadata host", pattern)
	}
	return nil
}

// MatchEgressHost reports whether host matches at least one pattern in allowlist.
// Raw IP literals and empty allowlists are always rejected (fail-closed).
func MatchEgressHost(host string, allowlist []string) bool {
	if len(allowlist) == 0 {
		return false
	}
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" {
		return false
	}
	if _, err := netip.ParseAddr(h); err == nil {
		return false
	}
	for _, raw := range allowlist {
		pat := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
		if pat == "" || ValidateEgressDomainPattern(pat) != nil {
			continue
		}
		if strings.HasPrefix(pat, "*.") {
			suffix := pat[1:] // ".atlassian.net"
			if len(h) > len(suffix) && strings.HasSuffix(h, suffix) {
				return true
			}
			continue
		}
		if h == pat {
			return true
		}
	}
	return false
}

// ConnectorToolSpecs returns the 3 canonical cap.kb.connector/v1 ToolSpecs for a connector plugin.
func ConnectorToolSpecs(pluginSlug string) []ToolSpec {
	return []ToolSpec{
		{
			Name:           ToolConnectorSyncDelta,
			Title:          "Connector Incremental Sync Delta",
			Description:    "Fetch incremental external knowledge document changes, tombstones, AttachmentRefs, and external ACL principals.",
			PluginSlug:     pluginSlug,
			RiskLevel:      RiskL0,
			ReadOnly:       true,
			RequiredScopes: []string{"space:read"},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"binding_id", "space_slug", "root_ref"},
				"properties": map[string]any{
					"binding_id": map[string]any{"type": "string"},
					"space_slug": map[string]any{"type": "string"},
					"root_ref":   map[string]any{"type": "string"},
					"cursor":     map[string]any{"type": "string"},
					"limit":      map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:           ToolConnectorResolveACL,
			Title:          "Connector External ACL Resolution",
			Description:    "Resolve external users and departments into FDBase user_identities and departments mapping deltas.",
			PluginSlug:     pluginSlug,
			RiskLevel:      RiskL0,
			ReadOnly:       true,
			RequiredScopes: []string{"space:read"},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"binding_id", "space_slug"},
				"properties": map[string]any{
					"binding_id":          map[string]any{"type": "string"},
					"space_slug":          map[string]any{"type": "string"},
					"root_ref":            map[string]any{"type": "string"},
					"external_principals": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"cursor":              map[string]any{"type": "string"},
					"limit":               map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:           ToolConnectorHealthProbe,
			Title:          "Connector Health & Token Probe",
			Description:    "Probe connector token validity, rate-limit budget, and webhook subscription status.",
			PluginSlug:     pluginSlug,
			RiskLevel:      RiskL0,
			ReadOnly:       true,
			RequiredScopes: []string{"space:read"},
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"binding_id": map[string]any{"type": "string"},
					"space_slug": map[string]any{"type": "string"},
					"root_ref":   map[string]any{"type": "string"},
				},
			},
		},
	}
}

var connectorSecretHints = [...]string{
	"secret", "token", "password", "passwd", "api_key", "apikey", "private_key", "access_key",
}

func validateConfigSchemaSecretAnnotations(schema map[string]any) error {
	if len(schema) == 0 {
		return nil
	}
	props, ok := schema["properties"].(map[string]any)
	if !ok {
		return nil
	}
	for fieldName, rawDef := range props {
		lower := strings.ToLower(strings.TrimSpace(fieldName))
		looksSecret := false
		for _, hint := range connectorSecretHints {
			if strings.Contains(lower, hint) {
				looksSecret = true
				break
			}
		}
		if !looksSecret {
			continue
		}
		def, ok := rawDef.(map[string]any)
		if !ok {
			return fmt.Errorf("configSchema property %q must declare \"x-secret\": true", fieldName)
		}
		isSec, _ := def["x-secret"].(bool)
		if !isSec {
			return fmt.Errorf("configSchema secret-like property %q must declare \"x-secret\": true", fieldName)
		}
	}
	return nil
}

func redactStringMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k := range in {
		out[k] = "[REDACTED]"
	}
	return out
}
