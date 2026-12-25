package extsdk

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

const redactedPlaceholder = "[REDACTED]"

var (
	reBearerSecret = regexp.MustCompile(`(?i)\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}`)
	rePrefixedKey  = regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr|github_pat|lin_api|sk|pk|fdb|whsec|xoxb|xoxp|xoxa|ATATT3x)[A-Za-z0-9_-]{8,}\b`)
	reQuerySecret  = regexp.MustCompile(`(?i)([?&](?:token|access_token|api_key|apikey|secret|password|passwd|auth|key|signature|sig)=)([^&\s#]+)`)
)

// CloneSecrets returns a shallow copy of secrets (or nil if empty) so transient
// per-RPC credential maps can be zeroed immediately after dispatch.
func CloneSecrets(secrets map[string]string) map[string]string {
	if len(secrets) == 0 {
		return nil
	}
	out := make(map[string]string, len(secrets))
	for k, v := range secrets {
		if strings.TrimSpace(k) == "" {
			continue
		}
		out[k] = v
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// ClearSecrets zeroes and removes all entries from a transient in-memory secrets map.
func ClearSecrets(secrets map[string]string) {
	for k := range secrets {
		secrets[k] = ""
		delete(secrets, k)
	}
}

// ScrubSecrets redacts any known secret values as well as common credential patterns
// (Bearer/Basic tokens, prefixed API keys, and sensitive URL query parameters) from msg.
func ScrubSecrets(msg string, secrets map[string]string) string {
	if msg == "" {
		return msg
	}
	out := redactSecretURLQueries(msg)
	out = reBearerSecret.ReplaceAllString(out, "$1 "+redactedPlaceholder)
	out = rePrefixedKey.ReplaceAllString(out, redactedPlaceholder)
	for _, val := range secrets {
		if len(val) >= 4 {
			out = strings.ReplaceAll(out, val, redactedPlaceholder)
			if esc := url.QueryEscape(val); esc != "" && esc != val {
				out = strings.ReplaceAll(out, esc, redactedPlaceholder)
			}
		}
	}
	return out
}

// ScrubSecretMap returns a deep-copied map with all string values scrubbed against
// known secrets and common credential patterns.
func ScrubSecretMap(in map[string]any, secrets map[string]string) map[string]any {
	if in == nil {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = scrubSecretValue(v, secrets, 0)
	}
	return out
}

func scrubSecretValue(v any, secrets map[string]string, depth int) any {
	if v == nil || depth > 16 {
		return v
	}
	switch val := v.(type) {
	case string:
		return ScrubSecrets(val, secrets)
	case map[string]any:
		cp := make(map[string]any, len(val))
		for k, child := range val {
			cp[k] = scrubSecretValue(child, secrets, depth+1)
		}
		return cp
	case []any:
		cp := make([]any, len(val))
		for i, child := range val {
			cp[i] = scrubSecretValue(child, secrets, depth+1)
		}
		return cp
	case []string:
		cp := make([]string, len(val))
		for i, child := range val {
			cp[i] = ScrubSecrets(child, secrets)
		}
		return cp
	default:
		return v
	}
}

func redactSecretURLQueries(s string) string {
	return reQuerySecret.ReplaceAllString(s, "$1"+redactedPlaceholder)
}

func redactedSecretKeysSummary(secrets map[string]string) string {
	if len(secrets) == 0 {
		return "none"
	}
	return fmt.Sprintf("[REDACTED:%d keys]", len(secrets))
}
