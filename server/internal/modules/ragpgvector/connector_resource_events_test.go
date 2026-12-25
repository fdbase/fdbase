package ragpgvector

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestModule_ResourceUpsertedAndDeleted_ConnectorRAGBridge(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}

	sp1 := tk.CreateSpace(t, "rag-conn-sp1", "RAG Connector Space 1")
	sp2 := tk.CreateSpace(t, "rag-conn-sp2", "RAG Connector Space 2")

	blobStore, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}

	mod := NewModule(Config{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		EventBus:   tk.EventBus,
		BlobStore:  blobStore,
	})
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}
	t.Cleanup(func() { _ = mod.Stop(ctx) })

	// 1. Seed a standard VFS chunk to verify existing vfs indexing/search remains 100% intact.
	vfsURI := "fdb://" + sp1.Slug + "/vfs/file/handbook.md"
	if _, err := mod.Store().ReplaceSourceChunks(ctx, sp1.ID, "vfs", vfsURI, []contracts.ChunkRecord{
		{
			SpaceID:        sp1.ID,
			SourceProvider: "vfs",
			SourceKind:     "file",
			SourceURI:      vfsURI,
			ChunkIndex:     0,
			HeadingPath:    "Handbook",
			Content:        "VFS handbook explains orbital deployment checklist.",
		},
	}); err != nil {
		t.Fatalf("seed VFS chunk: %v", err)
	}

	// 2. Publish resource.upserted for a public-to-space Tencent Meeting doc and a user-restricted doc.
	putBlob := func(orgID, text string) string {
		b := []byte(text)
		sum := sha256.Sum256(b)
		key := drivers.CASBlobKey(orgID, hex.EncodeToString(sum[:]))
		if _, err := blobStore.Put(ctx, key, bytes.NewReader(b), int64(len(b)), "text/markdown"); err != nil {
			t.Fatalf("blobStore.Put: %v", err)
		}
		return key
	}

	aliceID := uuid.NewString()
	bobID := uuid.NewString()

	pubURI := "fdb://" + sp1.Slug + "/ext:ext-tencent-meeting/doc/rec-public"
	pubKey := putBlob(tk.Org.ID, "# Architecture Review\n\nWe decided to adopt QuantumBridge protocol for connector indexing.")
	pubPayload, _ := json.Marshal(extsdk.ConnectorResourceUpsertedPayload{
		URI:               pubURI,
		BindingID:         uuid.NewString(),
		SpaceID:           sp1.ID,
		SpaceSlug:         sp1.Slug,
		PluginSlug:        "ext-tencent-meeting",
		ExternalID:        "rec-public",
		ExternalRev:       "v1",
		Title:             "Architecture Review",
		RelPath:           "meetings/tencent/arch.md",
		BlobKey:           pubKey,
		MimeType:          "text/markdown",
		AllowedPrincipals: []string{"space:" + sp1.ID},
		SyncedAt:          time.Now().UTC(),
	})

	secURI := "fdb://" + sp1.Slug + "/ext:ext-tencent-meeting/doc/rec-alice-only"
	secKey := putBlob(tk.Org.ID, "# Compensation Review\n\nConfidential QuantumBridge executive bonus schedule.")
	secPayload, _ := json.Marshal(extsdk.ConnectorResourceUpsertedPayload{
		URI:               secURI,
		BindingID:         uuid.NewString(),
		SpaceID:           sp1.ID,
		SpaceSlug:         sp1.Slug,
		PluginSlug:        "ext-tencent-meeting",
		ExternalID:        "rec-alice-only",
		ExternalRev:       "v1",
		Title:             "Compensation Review",
		RelPath:           "meetings/tencent/comp.md",
		BlobKey:           secKey,
		MimeType:          "text/markdown",
		AllowedPrincipals: []string{"user:" + aliceID},
		SyncedAt:          time.Now().UTC(),
	})

	if err := mod.OnEvent(ctx, &extsdk.DomainEvent{
		ID:         "evt-pub",
		Type:       extsdk.EventResourceUpserted,
		OrgID:      tk.Org.ID,
		SpaceID:    sp1.ID,
		SubjectURI: pubURI,
		Data:       pubPayload,
	}); err != nil {
		t.Fatalf("OnEvent pub resource.upserted: %v", err)
	}
	if err := mod.OnEvent(ctx, &extsdk.DomainEvent{
		ID:         "evt-sec",
		Type:       extsdk.EventResourceUpserted,
		OrgID:      tk.Org.ID,
		SpaceID:    sp1.ID,
		SubjectURI: secURI,
		Data:       secPayload,
	}); err != nil {
		t.Fatalf("OnEvent sec resource.upserted: %v", err)
	}

	// 3. Alice (who has user:aliceID + space:sp1) sees BOTH public and Alice-only docs.
	aliceHits, err := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs:   []string{sp1.ID},
		AllowedPrincipals: []string{"space:" + sp1.ID, "user:" + aliceID},
		Query:             "QuantumBridge",
		TopK:              10,
	})
	if err != nil {
		t.Fatalf("Alice Search: %v", err)
	}
	if len(aliceHits) != 2 {
		t.Fatalf("Alice hits = %d, want 2: %+v", len(aliceHits), aliceHits)
	}

	// 4. Bob (and public #channel context ['space:sp1']) MUST see ONLY public doc (0 leakage of Alice's doc!).
	bobHits, err := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs:   []string{sp1.ID},
		AllowedPrincipals: []string{"space:" + sp1.ID, "user:" + bobID},
		Query:             "QuantumBridge",
		TopK:              10,
	})
	if err != nil {
		t.Fatalf("Bob Search: %v", err)
	}
	if len(bobHits) != 1 || bobHits[0].SourceURI != pubURI {
		t.Fatalf("SECURITY: Bob hits = %+v, want only %s", bobHits, pubURI)
	}

	// 5. Space 2 MUST see 0 results (strict space isolation).
	sp2Hits, err := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs:   []string{sp2.ID},
		AllowedPrincipals: []string{"space:" + sp2.ID, "user:" + aliceID},
		Query:             "QuantumBridge",
		TopK:              10,
	})
	if err != nil || len(sp2Hits) != 0 {
		t.Fatalf("SECURITY: Space 2 hits = %+v err=%v, want 0", sp2Hits, err)
	}

	// 6. Existing VFS search remains 100% intact with AllowedPrincipals set.
	vfsHits, err := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs:   []string{sp1.ID},
		AllowedPrincipals: []string{"space:" + sp1.ID, "user:" + bobID},
		Query:             "orbital deployment",
		TopK:              10,
	})
	if err != nil || len(vfsHits) != 1 || vfsHits[0].SourceURI != vfsURI {
		t.Fatalf("VFS search regression: hits=%+v err=%v", vfsHits, err)
	}

	// 7. Cross-org blob key MUST be rejected fail-closed.
	otherOrgKey := putBlob(uuid.NewString(), "Cross-tenant secret NebulaToken")
	crossURI := "fdb://" + sp1.Slug + "/ext:ext-tencent-meeting/doc/rec-cross-org"
	crossPayload, _ := json.Marshal(extsdk.ConnectorResourceUpsertedPayload{
		URI:               crossURI,
		SpaceID:           sp1.ID,
		PluginSlug:        "ext-tencent-meeting",
		ExternalID:        "rec-cross-org",
		BlobKey:           otherOrgKey,
		AllowedPrincipals: []string{"space:" + sp1.ID},
	})
	_ = mod.OnEvent(ctx, &extsdk.DomainEvent{
		ID:         "evt-cross",
		Type:       extsdk.EventResourceUpserted,
		OrgID:      tk.Org.ID,
		SpaceID:    sp1.ID,
		SubjectURI: crossURI,
		Data:       crossPayload,
	})
	crossHits, _ := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp1.ID},
		Query:           "NebulaToken",
		TopK:            5,
	})
	if len(crossHits) != 0 {
		t.Fatalf("SECURITY: cross-org blob key was indexed: %+v", crossHits)
	}

	// 7b. Empty OrgID MUST fail closed (never read from BlobStore).
	emptyOrgURI := "fdb://" + sp1.Slug + "/ext:ext-tencent-meeting/doc/rec-empty-org"
	emptyOrgKey := putBlob(tk.Org.ID, "EmptyOrgGuardSecret should never be read")
	emptyOrgPayload, _ := json.Marshal(extsdk.ConnectorResourceUpsertedPayload{
		URI:               emptyOrgURI,
		SpaceID:           sp1.ID,
		PluginSlug:        "ext-tencent-meeting",
		ExternalID:        "rec-empty-org",
		BlobKey:           emptyOrgKey,
		AllowedPrincipals: []string{"space:" + sp1.ID},
	})
	_ = mod.OnEvent(ctx, &extsdk.DomainEvent{
		ID:         "evt-empty-org",
		Type:       extsdk.EventResourceUpserted,
		OrgID:      "",
		SpaceID:    sp1.ID,
		SubjectURI: emptyOrgURI,
		Data:       emptyOrgPayload,
	})
	emptyOrgHits, _ := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp1.ID},
		Query:           "EmptyOrgGuardSecret",
		TopK:            5,
	})
	if len(emptyOrgHits) != 0 {
		t.Fatalf("SECURITY: empty OrgID bypassed blob_key tenant check: %+v", emptyOrgHits)
	}

	// 8. resource.deleted cleanly removes connector chunks.
	delPayload, _ := json.Marshal(extsdk.ConnectorResourceDeletedPayload{
		URI:        pubURI,
		SpaceID:    sp1.ID,
		PluginSlug: "ext-tencent-meeting",
		ExternalID: "rec-public",
	})
	if err := mod.OnEvent(ctx, &extsdk.DomainEvent{
		ID:         "evt-del",
		Type:       extsdk.EventResourceDeleted,
		OrgID:      tk.Org.ID,
		SpaceID:    sp1.ID,
		SubjectURI: pubURI,
		Data:       delPayload,
	}); err != nil {
		t.Fatalf("OnEvent resource.deleted: %v", err)
	}
	afterDel, err := mod.Store().Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs:   []string{sp1.ID},
		AllowedPrincipals: []string{"space:" + sp1.ID, "user:" + bobID},
		Query:             "QuantumBridge",
		TopK:              10,
	})
	if err != nil || len(afterDel) != 0 {
		t.Fatalf("expected 0 hits after resource.deleted, got %+v err=%v", afterDel, err)
	}
}
