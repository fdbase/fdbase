package drivers

import (
	"bytes"
	"context"
	"io"
	"testing"
)

func BenchmarkCASBlobKey(b *testing.B) {
	digest := "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	b.ReportAllocs()
	for b.Loop() {
		_ = CASBlobKey("00000000-0000-0000-0000-000000000010", digest)
	}
}

func BenchmarkSanitizeRelPath(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if _, err := sanitizeRelPath("blobs/00000000-0000-0000-0000-000000000010/e3/e3b0c44298fc1c149afbf4c8996fb924", false); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkLocalCASBlobStore_PutGet(b *testing.B) {
	store, err := NewLocalCASBlobStore(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	defer store.Close()

	ctx := context.Background()
	payload := bytes.Repeat([]byte("fdbase-cas-blob-benchmark-payload-"), 128) // ~4.3 KiB
	key := CASBlobKey("00000000-0000-0000-0000-000000000010", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := store.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "application/octet-stream"); err != nil {
			b.Fatal(err)
		}
		rc, _, err := store.Get(ctx, key)
		if err != nil {
			b.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, rc)
		_ = rc.Close()
	}
}

func BenchmarkMemoryEventBus_Publish(b *testing.B) {
	bus := NewMemoryEventBus()
	defer bus.Close()

	for i := 0; i < 8; i++ {
		_, _ = bus.Subscribe("space.*", func(context.Context, Event) {})
	}
	ctx := context.Background()
	evt := Event{
		SpecVersion: CloudEventsSpecVersion,
		ID:          "evt-1",
		Type:        "space.updated",
		Source:      "/spaces",
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := bus.Publish(ctx, evt); err != nil {
			b.Fatal(err)
		}
	}
}
