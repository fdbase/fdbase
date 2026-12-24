package kbconnectors

import (
	"testing"

	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestEffectiveEgressAllowlist_FailClosedOnEmptyManifest(t *testing.T) {
	// Empty manifest egressDomains MUST fail closed even if binding declares domains.
	got := effectiveEgressAllowlist(
		[]string{"evil.example.com", "open.feishu.cn"},
		extwire.RegisterParams{
			Manifest: &extsdk.ManifestV2{
				Permissions: extsdk.Permissions{EgressDomains: nil},
			},
		},
	)
	if len(got) != 0 {
		t.Fatalf("expected fail-closed empty allowlist when manifest egressDomains is empty, got %v", got)
	}

	// Nil manifest MUST also fail closed.
	gotNil := effectiveEgressAllowlist([]string{"open.feishu.cn"}, extwire.RegisterParams{})
	if len(gotNil) != 0 {
		t.Fatalf("expected fail-closed empty allowlist when manifest is nil, got %v", gotNil)
	}

	// Binding may narrow, never widen, manifest egressDomains.
	narrowed := effectiveEgressAllowlist(
		[]string{"acme.atlassian.net", "evil.example.com"},
		extwire.RegisterParams{
			Manifest: &extsdk.ManifestV2{
				Permissions: extsdk.Permissions{EgressDomains: []string{"*.atlassian.net"}},
			},
		},
	)
	if len(narrowed) != 1 || narrowed[0] != "acme.atlassian.net" {
		t.Fatalf("expected narrowed allowlist [acme.atlassian.net], got %v", narrowed)
	}

	// Regression (Audit P1): wildcard binding MUST NOT widen an exact manifest domain.
	widenedExact := effectiveEgressAllowlist(
		[]string{"*.api.notion.com"},
		extwire.RegisterParams{
			Manifest: &extsdk.ManifestV2{
				Permissions: extsdk.Permissions{EgressDomains: []string{"api.notion.com"}},
			},
		},
	)
	if len(widenedExact) != 0 {
		t.Fatalf("SECURITY: wildcard binding widened exact manifest host: got %v, want []", widenedExact)
	}
	if extsdk.MatchEgressHost("evil.api.notion.com", widenedExact) {
		t.Fatalf("SECURITY: evil.api.notion.com unexpectedly matched %v", widenedExact)
	}

	// Wildcard binding MUST NOT widen a narrower manifest wildcard either.
	widenedWild := effectiveEgressAllowlist(
		[]string{"*.atlassian.net"},
		extwire.RegisterParams{
			Manifest: &extsdk.ManifestV2{
				Permissions: extsdk.Permissions{EgressDomains: []string{"*.corp.atlassian.net"}},
			},
		},
	)
	if len(widenedWild) != 0 {
		t.Fatalf("SECURITY: broader wildcard binding widened narrower manifest wildcard: got %v, want []", widenedWild)
	}

	// Narrower wildcard binding under a broader manifest wildcard IS allowed.
	narrowWild := effectiveEgressAllowlist(
		[]string{"*.corp.atlassian.net", "*.atlassian.net"},
		extwire.RegisterParams{
			Manifest: &extsdk.ManifestV2{
				Permissions: extsdk.Permissions{EgressDomains: []string{"*.atlassian.net"}},
			},
		},
	)
	if len(narrowWild) != 2 || narrowWild[0] != "*.corp.atlassian.net" || narrowWild[1] != "*.atlassian.net" {
		t.Fatalf("expected [*.corp.atlassian.net *.atlassian.net], got %v", narrowWild)
	}
}

func TestValidateConfigAgainstSchema_RejectsPlaintextSecrets(t *testing.T) {
	schema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"workspace_id":      map[string]any{"type": "string"},
			"integration_token": map[string]any{"type": "string", "x-secret": true},
		},
	}
	if err := validateConfigAgainstSchema(map[string]any{"workspace_id": "ws-1"}, schema); err != nil {
		t.Fatalf("expected non-secret config to pass, got %v", err)
	}
	if err := validateConfigAgainstSchema(map[string]any{"integration_token": "secret_leak"}, schema); err == nil {
		t.Fatalf("SECURITY: expected plaintext x-secret field in config to be rejected")
	}
}
