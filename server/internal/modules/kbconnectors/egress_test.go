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
}
