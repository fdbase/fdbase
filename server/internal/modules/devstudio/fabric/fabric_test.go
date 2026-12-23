package fabric

import (
	"crypto/sha256"
	"crypto/subtle"
	"strings"
	"testing"
)

func TestNodeValidators(t *testing.T) {
	for _, k := range []string{NodeKindEmbedded, NodeKindServer, NodeKindDesktopLocal, NodeKindRemoteGPU, NodeKindK8s} {
		if !IsValidNodeKind(k) {
			t.Errorf("expected valid node kind %q", k)
		}
	}
	if IsValidNodeKind("invalid") {
		t.Errorf("expected invalid node kind rejected")
	}

	for _, d := range []string{RuntimeDriverProcess, RuntimeDriverDocker, RuntimeDriverPodman, RuntimeDriverRunsc, RuntimeDriverK8s} {
		if !IsValidRuntimeDriver(d) {
			t.Errorf("expected valid runtime driver %q", d)
		}
	}
	if IsValidRuntimeDriver("qemu") {
		t.Errorf("expected unsupported runtime driver rejected")
	}

	for _, st := range []string{NodeStatusOnline, NodeStatusDraining, NodeStatusOffline} {
		if !IsValidNodeStatus(st) {
			t.Errorf("expected valid node status %q", st)
		}
	}
	if IsValidNodeStatus("unknown") {
		t.Errorf("expected invalid node status rejected")
	}

	for _, tr := range []string{NodeTransportHeartbeatOnly, NodeTransportReverseWS, NodeTransportNetmeshHTTP} {
		if !IsValidNodeTransport(tr) {
			t.Errorf("expected valid transport %q", tr)
		}
	}
	if IsValidNodeTransport("carrier_pigeon") {
		t.Errorf("expected invalid transport rejected")
	}
}

func TestGenerateNodeTokenAndHelpers(t *testing.T) {
	raw, hash, err := generateNodeToken()
	if err != nil {
		t.Fatalf("generateNodeToken failed: %v", err)
	}
	if !strings.HasPrefix(raw, NodeTokenPrefix) {
		t.Fatalf("expected prefix %q, got %q", NodeTokenPrefix, raw)
	}
	if len(hash) != sha256.Size {
		t.Fatalf("expected 32-byte sha256 hash, got %d", len(hash))
	}
	want := sha256.Sum256([]byte(raw))
	if subtle.ConstantTimeCompare(hash, want[:]) != 1 {
		t.Fatalf("returned hash does not match SHA-256 of raw token")
	}

	if !isAdminOrOwnerRole("ADMIN") || !isAdminOrOwnerRole(" owner ") || isAdminOrOwnerRole("member") {
		t.Fatalf("unexpected isAdminOrOwnerRole behavior")
	}
	if err := validateResourceSlug("alice-mac-01"); err != nil {
		t.Fatalf("expected valid slug, got %v", err)
	}
	if err := validateResourceSlug("bad--slug"); err == nil {
		t.Fatalf("expected double-dash slug rejected")
	}
}
