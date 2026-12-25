package apibridge_test

import (
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
)

func TestAPIBridgeConstructors_ReturnUntypedNilForNilServices(t *testing.T) {
	if got := apibridge.NewKBVFS(nil); got != nil {
		t.Fatalf("NewKBVFS(nil) = %#v, want nil", got)
	}
	if got := apibridge.NewKBSearch(nil); got != nil {
		t.Fatalf("NewKBSearch(nil) = %#v, want nil", got)
	}
	if got := apibridge.NewTables(nil); got != nil {
		t.Fatalf("NewTables(nil) = %#v, want nil", got)
	}
	if got := apibridge.NewWorkflowExport(nil); got != nil {
		t.Fatalf("NewWorkflowExport(nil) = %#v, want nil", got)
	}
	if got := apibridge.NewProjects(nil); got != nil {
		t.Fatalf("NewProjects(nil) = %#v, want nil", got)
	}
	if got := apibridge.NewRoomConversations(nil); got != nil {
		t.Fatalf("NewRoomConversations(nil) = %#v, want nil", got)
	}
	if got := apibridge.NewAgentProfiles(nil); got != nil {
		t.Fatalf("NewAgentProfiles(nil) = %#v, want nil", got)
	}
}
