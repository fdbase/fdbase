package supervisor

import (
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ErrForbiddenEnvLeak is returned if an environment variable key or value violates
// the control-plane secret boundary (e.g. .master.key or host DATABASE_URL).
var ErrForbiddenEnvLeak = errors.New("supervisor: forbidden control-plane secret in plugin environment")

var forbiddenPluginEnvKeys = map[string]struct{}{
	"FDBASE_MASTER_KEY":           {},
	"FDBASE_MASTER_KEY_PREV":      {},
	"DATABASE_URL":                {},
	"FDBASE_DATABASE_URL":         {},
	"DATABASE_DIRECT_URL":         {},
	"FDBASE_DATABASE_DIRECT_URL":  {},
	"FDBASE_DATA_DIR":             {},
	"FDBASE_S3_ACCESS_KEY":        {},
	"FDBASE_S3_ACCESS_KEY_ID":     {},
	"FDBASE_S3_SECRET_KEY":        {},
	"FDBASE_S3_SECRET_ACCESS_KEY": {},
	"FDBASE_CLUSTER_SECRET":       {},
	"FDBASE_SETUP_TOKEN":          {},
	"FDBASE_BOOTSTRAP_TOKEN":      {},
	"FDBASE_REFINERY_API_KEY":     {},
	"FDBASE_ASR_API_KEY":          {},
	"OPENAI_API_KEY":              {},
	"ANTHROPIC_API_KEY":           {},
	"MINIMAX_API_KEY":             {},
	"AWS_SECRET_ACCESS_KEY":       {},
	"AWS_SESSION_TOKEN":           {},
	"LD_PRELOAD":                  {},
	"LD_LIBRARY_PATH":             {},
	"DYLD_INSERT_LIBRARIES":       {},
	"DYLD_LIBRARY_PATH":           {},
}

// PluginEnvInput defines the strictly allowlisted, least-privilege environment inputs
// constructed for a single Tier 2 managed plugin process.
// os.Environ() is NEVER inherited.
type PluginEnvInput struct {
	Slug              string
	RuntimeDir        string
	DataDir           string
	TmpDir            string
	WireToken         string // Scoped `ext:manage:<slug>` token; memory-only.
	WireURL           string
	WireSocketPath    string
	ScopedDatabaseURL string // Scoped `role_app_<slug>` DSN; memory-only, only when app_schema is enabled.
	ExtraEnv          map[string]string

	// Host-side secret material checked strictly to guarantee zero accidental leakage.
	ForbiddenHostDatabaseURL string
	ForbiddenHostMasterKey   string
}

// BuildPluginEnv constructs a deterministic, sorted KEY=VALUE environment slice for a
// managed Tier 2 plugin subprocess without inheriting ANY ambient host environment.
func BuildPluginEnv(in PluginEnvInput) (map[string]string, []string, error) {
	env := map[string]string{
		"PATH":               "/usr/local/bin:/usr/bin:/bin",
		"LANG":               "C.UTF-8",
		PluginSlugEnvKey:     strings.TrimSpace(in.Slug),
		PluginDataDirEnvKey:  strings.TrimSpace(in.DataDir),
		"HOME":               strings.TrimSpace(in.RuntimeDir),
		"TMPDIR":             strings.TrimSpace(in.TmpDir),
	}
	if tok := strings.TrimSpace(in.WireToken); tok != "" {
		env[PluginWireTokenEnvKey] = tok
	}
	if u := strings.TrimSpace(in.WireURL); u != "" {
		env[PluginWireURLEnvKey] = u
		env[PluginWireEndpointEnvKey] = u
		if isWebSocketWireURL(u) {
			env[PluginWireTransportEnvKey] = string(extsdk.TransportReverseWS)
		}
	}
	if sock := strings.TrimSpace(in.WireSocketPath); sock != "" {
		env[PluginWireSocketEnvKey] = sock
		if _, hasEndpoint := env[PluginWireEndpointEnvKey]; !hasEndpoint {
			env[PluginWireEndpointEnvKey] = sock
		}
		if _, hasTransport := env[PluginWireTransportEnvKey]; !hasTransport {
			env[PluginWireTransportEnvKey] = string(extsdk.TransportUnixSocket)
		}
	}
	if dsn := strings.TrimSpace(in.ScopedDatabaseURL); dsn != "" {
		env[PluginDatabaseURLEnvKey] = dsn
	}

	// Merge optional caller-supplied extra variables after strict key hygiene checks.
	for rawKey, val := range in.ExtraEnv {
		key := strings.TrimSpace(rawKey)
		if key == "" || strings.ContainsAny(key, "=\x00\r\n") {
			return nil, nil, fmt.Errorf("%w: invalid env key %q", ErrForbiddenEnvLeak, rawKey)
		}
		if IsForbiddenPluginEnvKey(key) {
			return nil, nil, fmt.Errorf("%w: env key %q is blocked", ErrForbiddenEnvLeak, key)
		}
		// Never allow callers to overwrite supervisor-controlled security env keys.
		switch strings.ToUpper(key) {
		case PluginWireTokenEnvKey,
			PluginDatabaseURLEnvKey,
			PluginSlugEnvKey,
			PluginWireURLEnvKey,
			PluginWireEndpointEnvKey,
			PluginWireTransportEnvKey,
			PluginWireSocketEnvKey:
			return nil, nil, fmt.Errorf("%w: reserved supervisor env key %q cannot be overridden", ErrForbiddenEnvLeak, key)
		}
		env[key] = val
	}

	// Defense-in-depth value scan: reject any key whose value leaks the host DATABASE_URL,
	// host master key, or references `.master.key`.
	hostDSN := strings.TrimSpace(in.ForbiddenHostDatabaseURL)
	hostMasterKey := strings.TrimSpace(in.ForbiddenHostMasterKey)
	for k, v := range env {
		if IsForbiddenPluginEnvKey(k) {
			return nil, nil, fmt.Errorf("%w: env key %q is blocked", ErrForbiddenEnvLeak, k)
		}
		if strings.Contains(v, ".master.key") {
			return nil, nil, fmt.Errorf("%w: env %q references .master.key", ErrForbiddenEnvLeak, k)
		}
		if hostMasterKey != "" && strings.Contains(v, hostMasterKey) {
			return nil, nil, fmt.Errorf("%w: env %q leaks host master key", ErrForbiddenEnvLeak, k)
		}
		if hostDSN != "" && strings.Contains(v, hostDSN) {
			return nil, nil, fmt.Errorf("%w: env %q leaks host DATABASE_URL", ErrForbiddenEnvLeak, k)
		}
	}

	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	slice := make([]string, 0, len(keys))
	for _, k := range keys {
		slice = append(slice, k+"="+env[k])
	}
	return env, slice, nil
}

func isWebSocketWireURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	return (scheme == "ws" || scheme == "wss") && strings.TrimSpace(u.Host) != ""
}

// IsForbiddenPluginEnvKey reports whether key is strictly prohibited in managed plugin environments.
func IsForbiddenPluginEnvKey(key string) bool {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if upper == "" {
		return true
	}
	if _, banned := forbiddenPluginEnvKeys[upper]; banned {
		return true
	}
	if strings.Contains(upper, "MASTER_KEY") {
		return true
	}
	return false
}

// ScrubSecrets redacts any sensitive token or DSN values before surfacing errors in status or logs.
func ScrubSecrets(msg string, secrets ...string) string {
	out := msg
	for _, s := range secrets {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		out = strings.ReplaceAll(out, s, "[REDACTED]")
	}
	return out
}
