package contracts

import (
	"reflect"
	"testing"
)

func TestSynergyBridgeContractsAndInvariants(t *testing.T) {
	// Verify all canonical token IDs are non-empty and unique.
	ids := []string{
		TokenIDThreadContextReader,
		TokenIDChannelCardPoster,
		TokenIDKBDocumentGateway,
		TokenIDAgentProfileProvisioner,
		TokenIDKBPathACLChecker,
		TokenIDKBCollectionLookup,
		TokenIDKBGapLookup,
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" {
			t.Fatal("synergy token ID must not be empty")
		}
		if seen[id] {
			t.Fatalf("duplicate synergy token ID %q", id)
		}
		seen[id] = true
	}
	if SynergyTokenVersion != "v2" {
		t.Fatalf("SynergyTokenVersion = %q, want v2", SynergyTokenVersion)
	}

	// Verify KBDocumentGateway intentionally omits ApplyPublishDecision so KB-1
	// retains exclusive ownership of kb:doc_publish / kb:doc_deprecate transitions.
	kbGwType := reflect.TypeOf((*KBDocumentGateway)(nil)).Elem()
	if _, forbidden := kbGwType.MethodByName("ApplyPublishDecision"); forbidden {
		t.Fatal("KBDocumentGateway must NOT expose ApplyPublishDecision (exclusive to KB-1 ApprovalHook)")
	}
	for _, required := range []string{"CreateDraftDocument", "SearchEffectiveKnowledge", "EnsureDeclarativeKBAsset"} {
		if _, ok := kbGwType.MethodByName(required); !ok {
			t.Fatalf("KBDocumentGateway missing required method %q", required)
		}
	}

	// Verify exact method signatures exist on the remaining 3 SPI interfaces.
	threadType := reflect.TypeOf((*ThreadContextReader)(nil)).Elem()
	for _, required := range []string{"ReadAuthorizedThread", "GetChannelAudience"} {
		if _, ok := threadType.MethodByName(required); !ok {
			t.Fatalf("ThreadContextReader missing required method %q", required)
		}
	}
	posterType := reflect.TypeOf((*ChannelCardPoster)(nil)).Elem()
	for _, required := range []string{"PostStructuredMessage", "UpdateApprovalCardState", "EnsureDeclarativeChannel"} {
		if _, ok := posterType.MethodByName(required); !ok {
			t.Fatalf("ChannelCardPoster missing required method %q", required)
		}
	}
	agentType := reflect.TypeOf((*AgentProfileProvisioner)(nil)).Elem()
	if _, ok := agentType.MethodByName("EnsureDeclarativeAgent"); !ok {
		t.Fatal("AgentProfileProvisioner missing required method EnsureDeclarativeAgent")
	}
}
