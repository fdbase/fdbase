package extsdk

import (
	"fmt"
	"net/url"
	"strings"
)

const (
	// MaxCallbackTokenBytes enforces the FDBase Channel Plugin Protocol hard limit.
	MaxCallbackTokenBytes = 32
)

// RuntimeTier represents the 4 progressive execution tiers of an FDBase extension.
type RuntimeTier string

const (
	TierDeclarative RuntimeTier = "declarative"
	TierInProcess   RuntimeTier = "in_process"
	TierSidecar     RuntimeTier = "sidecar"
	TierContainer   RuntimeTier = "container"
)

// TransportType defines how the microkernel communicates with an extension.
type TransportType string

const (
	TransportNone           TransportType = "none"
	TransportBuiltin        TransportType = "builtin"
	TransportReverseWS      TransportType = "reverse_ws"
	TransportHTTPWebhook    TransportType = "http_webhook"
	TransportStreamableHTTP TransportType = "streamable_http"
	TransportUnixSocket     TransportType = "unix_socket"
	TransportContainer      TransportType = "container"
)

// PGIsolationMode defines the PostgreSQL isolation level for an extension.
type PGIsolationMode string

const (
	IsolationNone            PGIsolationMode = "none"
	IsolationModuleNamespace PGIsolationMode = "module_namespace"
	IsolationAppSchema       PGIsolationMode = "app_schema"
	IsolationSeparateDB      PGIsolationMode = "separate_db"
)

// RiskLevel classifies tool execution risk (L0 read -> L3 mandatory HITL).
type RiskLevel string

const (
	RiskL0 RiskLevel = "L0"
	RiskL1 RiskLevel = "L1"
	RiskL2 RiskLevel = "L2"
	RiskL3 RiskLevel = "L3"
)

// Role constants matching FDBase RBAC hierarchy.
const (
	RoleOwner  = "owner"
	RoleAdmin  = "admin"
	RoleFDE    = "fde"
	RoleMember = "member"
	RoleViewer = "viewer"

	// RoleChannelPublic is the synthetic least-privilege role derived for @Agent
	// tool/ontology invocations inside space-wide public #channels (DECISIONS #20 / L2-06).
	RoleChannelPublic = "channel_public"
)

// RuntimeSpec describes how the extension runs and communicates with the microkernel.
type RuntimeSpec struct {
	Tier          RuntimeTier    `json:"tier" yaml:"tier"`
	Transport     TransportType  `json:"transport,omitempty" yaml:"transport,omitempty"`
	Endpoint      string         `json:"endpoint,omitempty" yaml:"endpoint,omitempty"`
	Healthcheck   string         `json:"healthcheck,omitempty" yaml:"healthcheck,omitempty"`
	RPCTimeoutSec int            `json:"rpcTimeoutSec,omitempty" yaml:"rpcTimeoutSec,omitempty"`
	RouteTimeouts map[string]int `json:"routeTimeouts,omitempty" yaml:"routeTimeouts,omitempty"`
}

// StorageSpec configures PostgreSQL storage isolation for stateful extensions/apps.
type StorageSpec struct {
	PGIsolation   PGIsolationMode `json:"pgIsolation" yaml:"pgIsolation"`
	SchemaName    string          `json:"schemaName,omitempty" yaml:"schemaName,omitempty"`
	MigrationsDir string          `json:"migrationsDir,omitempty" yaml:"migrationsDir,omitempty"`
}

// UIPanelContribution registers a right-hand resource preview panel routed by fdb:// URI pattern.
type UIPanelContribution struct {
	ID         string            `json:"id"`
	URIPattern string            `json:"uriPattern"`
	Entry      string            `json:"entry"`
	Title      map[string]string `json:"title,omitempty"`
}

// UIActionContribution registers a contextual action button targeting an fdb:// URI pattern.
type UIActionContribution struct {
	ID     string            `json:"id"`
	Target string            `json:"target"`
	Label  map[string]string `json:"label"`
	Icon   string            `json:"icon,omitempty"`
}

// EventHooks declares CloudEvents v1.0 domain events subscribed to and emitted by the extension.
type EventHooks struct {
	Subscribes []string `json:"subscribes,omitempty" yaml:"subscribes,omitempty"`
	Emits      []string `json:"emits,omitempty" yaml:"emits,omitempty"`
}

// Permissions declares the maximum capability envelope requested by the extension.
// Effective runtime permissions are always intersected with UserRBAC and SpaceGrants.
type Permissions struct {
	RequiredRole  string   `json:"requiredRole,omitempty" yaml:"requiredRole,omitempty"`
	Scopes        []string `json:"scopes,omitempty" yaml:"scopes,omitempty"`
	EgressDomains []string `json:"egressDomains,omitempty" yaml:"egressDomains,omitempty"`
}

// ResourceQuotaSpec declares cgroup/sandbox resource limits for out-of-process Tier 1.8 / Tier 2 / Tier D runtimes.
type ResourceQuotaSpec struct {
	CPUMillis      int `json:"cpuMillis,omitempty" yaml:"cpuMillis,omitempty"`
	MemoryMiB      int `json:"memoryMiB,omitempty" yaml:"memoryMiB,omitempty"`
	MaxPIDs        int `json:"maxPids,omitempty" yaml:"maxPids,omitempty"`
	IdleTimeoutSec int `json:"idleTimeoutSec,omitempty" yaml:"idleTimeoutSec,omitempty"`
}

func validateResourceQuotaSpec(r *ResourceQuotaSpec) error {
	if r == nil {
		return nil
	}
	if r.CPUMillis < 0 || r.CPUMillis > 64000 {
		return fmt.Errorf("resources.cpuMillis %d must be between 0 and 64000", r.CPUMillis)
	}
	if r.MemoryMiB < 0 || r.MemoryMiB > 65536 {
		return fmt.Errorf("resources.memoryMiB %d must be between 0 and 65536", r.MemoryMiB)
	}
	if r.MaxPIDs < 0 || r.MaxPIDs > 4096 {
		return fmt.Errorf("resources.maxPids %d must be between 0 and 4096", r.MaxPIDs)
	}
	if r.IdleTimeoutSec < 0 || r.IdleTimeoutSec > 86400 {
		return fmt.Errorf("resources.idleTimeoutSec %d must be between 0 and 86400", r.IdleTimeoutSec)
	}
	return nil
}

func validatePublicRoutes(routes []string) error {
	if len(routes) > 32 {
		return fmt.Errorf("publicRoutes count %d exceeds limit 32", len(routes))
	}
	seen := make(map[string]struct{}, len(routes))
	for i, raw := range routes {
		p := strings.TrimSpace(raw)
		if p == "" || len(p) > 256 || p[0] != '/' {
			return fmt.Errorf("publicRoutes[%d] %q must be a non-empty relative path starting with '/'", i, raw)
		}
		if strings.HasPrefix(p, "//") || strings.Contains(p, "//") || strings.Contains(p, "..") || strings.ContainsAny(p, " \t\r\n\\?#\x00") {
			return fmt.Errorf("publicRoutes[%d] %q contains forbidden characters or traversal", i, raw)
		}
		if _, dup := seen[p]; dup {
			return fmt.Errorf("publicRoutes[%d] duplicates route %q", i, p)
		}
		seen[p] = struct{}{}
	}
	return nil
}

// --- Zero-Allocation ASCII Validators (exact parity with canonical regexes) ---

func isBlank(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x80 {
			return strings.TrimSpace(s) == ""
		}
		if c != ' ' && c != '\t' && c != '\n' && c != '\r' && c != '\v' && c != '\f' {
			return false
		}
	}
	return true
}

// isValidExtID matches ^[a-z0-9][a-z0-9._-]{1,127}$ with zero allocations.
func isValidExtID(s string) bool {
	n := len(s)
	if n < 2 || n > 128 || !isLowerAlnum(s[0]) {
		return false
	}
	for i := 1; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// isValidExtSlug matches ^[a-z][a-z0-9-]{0,46}[a-z0-9]$|^[a-z]$ with zero allocations.
func isValidExtSlug(s string) bool {
	n := len(s)
	if n == 0 || n > 48 || !isLowerAlpha(s[0]) {
		return false
	}
	if n == 1 {
		return true
	}
	if !isLowerAlnum(s[n-1]) {
		return false
	}
	for i := 1; i < n-1; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '-' {
			return false
		}
	}
	return true
}

func isSemVerMetaChar(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '.' || c == '-'
}

// isValidSemVer matches ^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$.
func isValidSemVer(s string) bool {
	n := len(s)
	i := 0
	for part := 0; part < 3; part++ {
		if i >= n {
			return false
		}
		if s[i] == '0' {
			i++
		} else if s[i] >= '1' && s[i] <= '9' {
			i++
			for i < n && isDigit(s[i]) {
				i++
			}
		} else {
			return false
		}
		if part < 2 {
			if i >= n || s[i] != '.' {
				return false
			}
			i++
		}
	}
	if i == n {
		return true
	}
	if s[i] == '-' {
		i++
		start := i
		for i < n && isSemVerMetaChar(s[i]) {
			i++
		}
		if i == start {
			return false
		}
	}
	if i == n {
		return true
	}
	if s[i] == '+' {
		i++
		start := i
		for i < n && isSemVerMetaChar(s[i]) {
			i++
		}
		if i == start {
			return false
		}
	}
	return i == n
}

// isValidSchemaName matches ^[a-z][a-z0-9_]{1,62}$ with zero allocations.
func isValidSchemaName(s string) bool {
	n := len(s)
	if n < 2 || n > 63 || !isLowerAlpha(s[0]) {
		return false
	}
	for i := 1; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' {
			return false
		}
	}
	return true
}

// isValidEventName matches ^[a-z][a-z0-9._-]*(\.\*)?$ (when allowWildcard is false, rejects trailing .*).
func isValidEventName(s string, allowWildcard bool) bool {
	n := len(s)
	if n == 0 || !isLowerAlpha(s[0]) {
		return false
	}
	end := n
	if n >= 2 && s[n-2] == '.' && s[n-1] == '*' {
		if !allowWildcard {
			return false
		}
		end = n - 2
	}
	for i := 1; i < end; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// isValidScopeName matches ^[a-z][a-z0-9_-]*:[a-z][a-z0-9_:-]*$ with zero allocations.
func isValidScopeName(s string) bool {
	n := len(s)
	if n < 3 || !isLowerAlpha(s[0]) {
		return false
	}
	i := 1
	for i < n && s[i] != ':' {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' && c != '-' {
			return false
		}
		i++
	}
	if i >= n-1 || s[i] != ':' {
		return false
	}
	i++
	if !isLowerAlpha(s[i]) {
		return false
	}
	for i++; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' && c != ':' && c != '-' {
			return false
		}
	}
	return true
}

func isPermissiveInProcessLicense(lic string) bool {
	switch lic {
	case "Apache-2.0", "MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0":
		return true
	default:
		return false
	}
}

func validateI18nMap(field string, vals map[string]string) error {
	if len(vals) == 0 {
		return fmt.Errorf("%s must define at least one locale entry", field)
	}
	hasNonEmpty := false
	for locale, text := range vals {
		if isBlank(locale) {
			return fmt.Errorf("%s contains empty locale key", field)
		}
		if !isBlank(text) {
			hasNonEmpty = true
		}
	}
	if !hasNonEmpty {
		return fmt.Errorf("%s must contain at least one non-empty localized value", field)
	}
	return nil
}

func validateRuntimeSpec(license string, rt *RuntimeSpec) error {
	switch rt.Tier {
	case TierDeclarative:
		if rt.Transport != "" && rt.Transport != TransportNone {
			return fmt.Errorf("declarative tier cannot use transport %q", rt.Transport)
		}
	case TierInProcess:
		if !isPermissiveInProcessLicense(license) {
			return fmt.Errorf("in_process tier requires permissive license (Apache-2.0/MIT/BSD/ISC/MPL-2.0), got %q", license)
		}
		if rt.Transport != "" && rt.Transport != TransportBuiltin {
			return fmt.Errorf("in_process tier must use builtin transport, got %q", rt.Transport)
		}
	case TierSidecar:
		switch rt.Transport {
		case TransportReverseWS, TransportHTTPWebhook, TransportStreamableHTTP, TransportUnixSocket:
		default:
			return fmt.Errorf("sidecar tier requires transport reverse_ws|http_webhook|streamable_http|unix_socket, got %q", rt.Transport)
		}
	case TierContainer:
		switch rt.Transport {
		case TransportContainer, TransportHTTPWebhook, TransportStreamableHTTP, TransportReverseWS:
		default:
			return fmt.Errorf("container tier requires transport container|http_webhook|streamable_http|reverse_ws, got %q", rt.Transport)
		}
	default:
		return fmt.Errorf("invalid runtime tier %q", rt.Tier)
	}

	if rt.Endpoint != "" {
		u, err := url.Parse(rt.Endpoint)
		if err != nil || u.Scheme == "" {
			return fmt.Errorf("invalid runtime endpoint %q", rt.Endpoint)
		}
		switch strings.ToLower(u.Scheme) {
		case "http", "https", "ws", "wss":
			if strings.TrimSpace(u.Hostname()) == "" {
				return fmt.Errorf("runtime endpoint %q requires a non-empty host", rt.Endpoint)
			}
		case "unix":
			if strings.TrimSpace(u.Path) == "" || strings.Contains(u.Path, "..") {
				return fmt.Errorf("unix runtime endpoint %q requires a non-empty socket path", rt.Endpoint)
			}
		default:
			return fmt.Errorf("unsupported runtime endpoint scheme %q", u.Scheme)
		}
	}
	if rt.Healthcheck != "" && rt.Healthcheck[0] != '/' {
		return fmt.Errorf("runtime healthcheck %q must start with '/'", rt.Healthcheck)
	}
	if rt.RPCTimeoutSec < 0 || rt.RPCTimeoutSec > 3600 {
		return fmt.Errorf("runtime rpcTimeoutSec %d must be between 0 and 3600", rt.RPCTimeoutSec)
	}
	for routePattern, sec := range rt.RouteTimeouts {
		trimmed := strings.TrimSpace(routePattern)
		if trimmed == "" || trimmed[0] != '/' {
			return fmt.Errorf("runtime routeTimeouts key %q must start with '/'", routePattern)
		}
		if sec <= 0 || sec > 3600 {
			return fmt.Errorf("runtime routeTimeouts[%q]=%d must be between 1 and 3600 seconds", routePattern, sec)
		}
	}
	return nil
}

func validateStorageSpec(st *StorageSpec) error {
	if st == nil {
		return nil
	}
	switch st.PGIsolation {
	case IsolationNone, IsolationModuleNamespace, IsolationAppSchema, IsolationSeparateDB:
	default:
		return fmt.Errorf("invalid storage pgIsolation %q", st.PGIsolation)
	}
	if st.SchemaName != "" {
		if !isValidSchemaName(st.SchemaName) {
			return fmt.Errorf("invalid storage schemaName %q", st.SchemaName)
		}
		if st.PGIsolation == IsolationAppSchema && !strings.HasPrefix(st.SchemaName, "app_") {
			return fmt.Errorf("app_schema isolation requires schemaName prefixed with 'app_', got %q", st.SchemaName)
		}
	}
	if strings.Contains(st.MigrationsDir, "..") {
		return fmt.Errorf("storage migrationsDir %q must not contain path traversal", st.MigrationsDir)
	}
	return nil
}

func validateEventHooks(ev *EventHooks) error {
	if ev == nil {
		return nil
	}
	for i, evt := range ev.Subscribes {
		if evt != "*" && !isValidEventName(evt, true) {
			return fmt.Errorf("events.subscribes[%d] %q is invalid", i, evt)
		}
	}
	for i, evt := range ev.Emits {
		if !isValidEventName(evt, false) {
			return fmt.Errorf("events.emits[%d] %q must be a concrete event type", i, evt)
		}
	}
	return nil
}

func validatePermissionsSpec(p *Permissions) error {
	if p.RequiredRole != "" {
		if !IsValidRole(p.RequiredRole) {
			return fmt.Errorf("permissions.requiredRole %q is invalid", p.RequiredRole)
		}
	}
	for i, scope := range p.Scopes {
		if !isValidScopeName(scope) {
			return fmt.Errorf("permissions.scopes[%d] %q is invalid", i, scope)
		}
	}
	for i, domain := range p.EgressDomains {
		if !isValidEgressDomain(domain) {
			return fmt.Errorf("permissions.egressDomains[%d] %q is invalid", i, domain)
		}
	}
	return nil
}

// IsValidRole reports whether role is one of owner|admin|fde|member|viewer.
func IsValidRole(role string) bool {
	switch role {
	case RoleOwner, RoleAdmin, RoleFDE, RoleMember, RoleViewer:
		return true
	default:
		return false
	}
}

func isValidDomainLabelASCII(s string) bool {
	n := len(s)
	if n == 0 || n > 63 {
		return false
	}
	if !isLowerAlnum(asciiLower(s[0])) || !isLowerAlnum(asciiLower(s[n-1])) {
		return false
	}
	for i := 1; i < n-1; i++ {
		c := asciiLower(s[i])
		if !isLowerAlnum(c) && c != '-' {
			return false
		}
	}
	return true
}

func isValidEgressDomain(domain string) bool {
	d := strings.TrimSpace(domain)
	if d == "" || d == "*" {
		return false
	}
	if strings.HasPrefix(d, "*.") {
		d = d[2:]
	}
	labelCount := 0
	rem := d
	for {
		var label string
		if idx := strings.IndexByte(rem, '.'); idx >= 0 {
			label = rem[:idx]
			rem = rem[idx+1:]
		} else {
			label = rem
			rem = ""
		}
		if !isValidDomainLabelASCII(label) {
			return false
		}
		labelCount++
		if rem == "" {
			if len(d) > 0 && d[len(d)-1] == '.' {
				return false
			}
			break
		}
	}
	return labelCount >= 2
}
