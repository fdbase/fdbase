package apibridge

import "testing"

func TestWorkspaceDecoupleBridges_NilSafety(t *testing.T) {
	if NewSkillCatalog(nil) != nil {
		t.Fatalf("expected nil SkillCatalog for nil service")
	}
}
