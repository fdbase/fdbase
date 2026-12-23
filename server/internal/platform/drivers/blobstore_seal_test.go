package drivers

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLocalCASBlobStore_ConcurrentClose_NoRace(t *testing.T) {
	store, err := NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	ctx := context.Background()
	seedKey := CASBlobKey("org-race", "aabbccdd")
	if _, err := store.Put(ctx, seedKey, bytes.NewReader([]byte("seed")), 4, "text/plain"); err != nil {
		t.Fatalf("seed Put: %v", err)
	}

	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		id := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			k := CASBlobKey("org-race", fmt.Sprintf("%08x", id))
			for j := 0; j < 25; j++ {
				_ = store.EnsureReady(ctx)
				_, _ = store.Put(ctx, k, bytes.NewReader([]byte("payload-data")), 12, "text/plain")
				if rc, _, err := store.Get(ctx, seedKey); err == nil {
					_, _ = io.ReadAll(rc)
					_ = rc.Close()
				}
				_, _ = store.Stat(ctx, seedKey)
				_ = store.Delete(ctx, k)
			}
		}()
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		time.Sleep(1 * time.Millisecond)
		_ = store.Close()
		_ = store.Close() // idempotent second close
	}()

	close(start)
	wg.Wait()

	if err := store.EnsureReady(ctx); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("expected ErrStorageClosed after Close, got %v", err)
	}
	if _, err := store.Put(ctx, seedKey, bytes.NewReader([]byte("x")), 1, "text/plain"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("expected ErrStorageClosed on Put after Close, got %v", err)
	}
}

func TestComputeMultipartPartSize_ClampsBeforeTotalSizeCheck(t *testing.T) {
	for _, totalSize := range []int64{-1, 0, 1024} {
		got, err := computeMultipartPartSize(math.MaxInt64, totalSize)
		if err != nil {
			t.Fatalf("computeMultipartPartSize(MaxInt64, %d): %v", totalSize, err)
		}
		if got != MaxS3PartSizeBytes {
			t.Fatalf("computeMultipartPartSize(MaxInt64, %d) = %d, want %d", totalSize, got, MaxS3PartSizeBytes)
		}
	}

	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           "http://127.0.0.1:9000",
		Bucket:             "test",
		AccessKeyID:        "ak",
		SecretAccessKey:    "sk",
		MultipartPartBytes: math.MaxInt64,
		AllowLoopback:      true,
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	if store.partSizeBytes > MaxS3PartSizeBytes {
		t.Fatalf("partSizeBytes = %d exceeds MaxS3PartSizeBytes (%d)", store.partSizeBytes, MaxS3PartSizeBytes)
	}
}

func TestParseHTTPByteRange_RejectsPlusAndClampsOverflow(t *testing.T) {
	for _, bad := range []string{
		"bytes=+0-5",
		"bytes=0-+5",
		"bytes=-+5",
		"bytes=+10-",
	} {
		if _, _, _, err := parseHTTPByteRange(bad, 100); !errors.Is(err, ErrRangeNotSatisfiable) {
			t.Fatalf("expected ErrRangeNotSatisfiable for %q, got %v", bad, err)
		}
	}

	// Suffix overflow clamps to full representation [0, size-1].
	start, end, ok, err := parseHTTPByteRange("bytes=-99999999999999999999999999999", 100)
	if err != nil || !ok || start != 0 || end != 99 {
		t.Fatalf("suffix overflow: got (%d, %d, %v, %v), want (0, 99, true, nil)", start, end, ok, err)
	}

	// End overflow clamps to size-1.
	start, end, ok, err = parseHTTPByteRange("bytes=10-99999999999999999999999999999", 100)
	if err != nil || !ok || start != 10 || end != 99 {
		t.Fatalf("end overflow: got (%d, %d, %v, %v), want (10, 99, true, nil)", start, end, ok, err)
	}

	// Start overflow is unsatisfiable.
	if _, _, _, err := parseHTTPByteRange("bytes=99999999999999999999999999999-", 100); !errors.Is(err, ErrRangeNotSatisfiable) {
		t.Fatalf("expected ErrRangeNotSatisfiable for start overflow, got %v", err)
	}
}

func TestS3BlobStore_EnsureReady_LocationConstraint(t *testing.T) {
	for _, tc := range []struct {
		region     string
		wantSubstr string
		forbid     string
	}{
		{region: "eu-west-1", wantSubstr: "<LocationConstraint>eu-west-1</LocationConstraint>"},
		{region: "us-east-1", forbid: "LocationConstraint"},
	} {
		t.Run(tc.region, func(t *testing.T) {
			var createBody string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				switch r.Method {
				case http.MethodHead:
					http.NotFound(w, r)
				case http.MethodPut:
					createBody = string(body)
					w.WriteHeader(http.StatusOK)
				default:
					w.WriteHeader(http.StatusMethodNotAllowed)
				}
			}))
			defer srv.Close()

			store, err := NewS3BlobStore(S3BlobStoreConfig{
				Endpoint:        srv.URL,
				Region:          tc.region,
				Bucket:          "loc-test",
				AccessKeyID:     "ak",
				SecretAccessKey: "sk",
				UsePathStyle:    true,
				AllowLoopback:   true,
				HTTPClient:      srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewS3BlobStore: %v", err)
			}
			if err := store.EnsureReady(context.Background()); err != nil {
				t.Fatalf("EnsureReady: %v", err)
			}
			if tc.wantSubstr != "" && !strings.Contains(createBody, tc.wantSubstr) {
				t.Fatalf("CreateBucket body %q missing %q", createBody, tc.wantSubstr)
			}
			if tc.forbid != "" && strings.Contains(createBody, tc.forbid) {
				t.Fatalf("CreateBucket body %q unexpectedly contained %q", createBody, tc.forbid)
			}
		})
	}
}

type partialFailReader struct {
	chunks [][]byte
	idx    int
	err    error
}

func (r *partialFailReader) Read(p []byte) (int, error) {
	if r.idx < len(r.chunks) {
		n := copy(p, r.chunks[r.idx])
		r.idx++
		if r.idx == len(r.chunks) {
			return n, r.err
		}
		return n, nil
	}
	return 0, r.err
}

func TestS3BlobStore_MultipartReadErrBeforeUploadPart(t *testing.T) {
	var uploadParts atomic.Int32
	var aborts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		q := r.URL.Query()
		switch r.Method {
		case http.MethodPost:
			if _, ok := q["uploads"]; ok {
				w.Header().Set("Content-Type", "application/xml")
				_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>b</Bucket><Key>k</Key><UploadId>u-1</UploadId></InitiateMultipartUploadResult>`)
				return
			}
		case http.MethodPut:
			if q.Get("uploadId") != "" {
				uploadParts.Add(1)
				w.Header().Set("ETag", `"etag"`)
				w.WriteHeader(http.StatusOK)
				return
			}
		case http.MethodDelete:
			if q.Get("uploadId") != "" {
				aborts.Add(1)
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           srv.URL,
		Bucket:             "b",
		AccessKeyID:        "ak",
		SecretAccessKey:    "sk",
		UsePathStyle:       true,
		MultipartPartBytes: 64,
		AllowLoopback:      true,
		HTTPClient:         srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}

	readBoom := errors.New("disk read failed")
	r := &partialFailReader{
		chunks: [][]byte{
			bytes.Repeat([]byte("A"), 65), // fills part 1 (64) + 1 spill byte
			bytes.Repeat([]byte("B"), 10), // partial read for part 2 accompanied by readBoom
		},
		err: readBoom,
	}
	_, err = store.Put(context.Background(), "blobs/org/aa/aabb", r, -1, "application/octet-stream")
	if !errors.Is(err, readBoom) {
		t.Fatalf("expected readBoom error, got %v", err)
	}
	if uploadParts.Load() != 1 {
		t.Fatalf("expected only part 1 uploaded before readErr abort, got %d UploadPart calls", uploadParts.Load())
	}
	if aborts.Load() != 1 {
		t.Fatalf("expected 1 AbortMultipartUpload, got %d", aborts.Load())
	}
}

func TestS3BlobStore_PresignHonorsCancelledContext(t *testing.T) {
	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        "https://s3.example.com",
		PublicEndpoint:  "https://files.example.com",
		Bucket:          "b",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := store.PresignGet(ctx, "blobs/org/aa/aabb", time.Minute); !errors.Is(err, context.Canceled) {
		t.Fatalf("PresignGet expected context.Canceled, got %v", err)
	}
	if _, err := store.PresignPut(ctx, "blobs/org/aa/aabb", "text/plain", time.Minute); !errors.Is(err, context.Canceled) {
		t.Fatalf("PresignPut expected context.Canceled, got %v", err)
	}
}
