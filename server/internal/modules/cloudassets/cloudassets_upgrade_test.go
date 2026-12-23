package cloudassets

import (
	"context"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
)

func TestPG17CloudAssetsOnFileSyncedHook(t *testing.T) {
	fx := openCloudTestPG(t)
	ctx := context.Background()

	var hooked []FileSyncedEvent
	svc := NewService(ServiceConfig{
		Pool:          fx.pool,
		Vault:         fx.vault,
		VFSFileWriter: kb.NewPGCloudFileWriter(fx.pool),
		OnFileSynced: func(_ context.Context, evt FileSyncedEvent) {
			hooked = append(hooked, evt)
		},
	})

	store, err := svc.BindStore(ctx, BindStoreInput{
		OrgID:    fx.orgID,
		SpaceID:  fx.spaceID,
		Name:     "Hook Test S3",
		Provider: ProviderS3,
		RootRef:  "s3://hook-bucket/docs",
	})
	if err != nil {
		t.Fatalf("BindStore failed: %v", err)
	}

	if _, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{
			ExternalID:  "ext-doc-1",
			RelPath:     "handbook/onboarding.md",
			MimeType:    "text/markdown",
			SizeBytes:   128,
			ExternalRev: "rev-1",
			SHA256:      "aaa111",
		},
	}); err != nil {
		t.Fatalf("SyncDelta added failed: %v", err)
	}
	if len(hooked) != 1 || hooked[0].Action != "added" || hooked[0].RelPath != "handbook/onboarding.md" {
		t.Fatalf("expected 1 added hook event, got %+v", hooked)
	}

	// Update rev -> triggers "updated" hook event.
	if _, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{
			ExternalID:  "ext-doc-1",
			RelPath:     "handbook/onboarding.md",
			MimeType:    "text/markdown",
			SizeBytes:   256,
			ExternalRev: "rev-2",
			SHA256:      "bbb222",
		},
	}); err != nil {
		t.Fatalf("SyncDelta updated failed: %v", err)
	}
	if len(hooked) != 2 || hooked[1].Action != "updated" {
		t.Fatalf("expected second hook event action=updated, got %+v", hooked)
	}
}
