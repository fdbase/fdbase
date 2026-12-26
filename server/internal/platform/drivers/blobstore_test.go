package drivers

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLocalCASBlobStore_LifecycleAndSafety(t *testing.T) {
	ctx := context.Background()
	store, err := NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer store.Close()

	if err := store.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	key := CASBlobKey("org-123", "abcdef0123456789")
	if key != "blobs/org-123/ab/abcdef0123456789" {
		t.Fatalf("unexpected CASBlobKey: %q", key)
	}

	payload := []byte("0123456789-local-cas-blob")
	info, err := store.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "text/plain")
	if err != nil || info.SizeBytes != int64(len(payload)) {
		t.Fatalf("Put failed: info=%+v err=%v", info, err)
	}

	st, err := store.Stat(ctx, key)
	if err != nil || st.SizeBytes != int64(len(payload)) {
		t.Fatalf("Stat failed: st=%+v err=%v", st, err)
	}

	rc, _, err := store.Get(ctx, key)
	if err != nil {
		t.Fatalf("Get failed: %v", err)
	}
	got, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !bytes.Equal(got, payload) {
		t.Fatalf("Get content mismatch: %q", string(got))
	}

	rngRC, _, err := store.GetRange(ctx, key, 4, 6)
	if err != nil {
		t.Fatalf("GetRange failed: %v", err)
	}
	rngBytes, _ := io.ReadAll(rngRC)
	_ = rngRC.Close()
	if string(rngBytes) != "456789" {
		t.Fatalf("GetRange expected '456789', got %q", string(rngBytes))
	}

	if _, err := store.PresignGet(ctx, key, time.Minute); !errors.Is(err, ErrPresignUnavailable) {
		t.Fatalf("expected ErrPresignUnavailable, got %v", err)
	}

	if _, err := store.Put(ctx, "../escape.txt", bytes.NewReader([]byte("x")), 1, "text/plain"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for traversal, got %v", err)
	}

	if err := store.Delete(ctx, key); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if _, err := store.Stat(ctx, key); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("expected ErrBlobNotFound after delete, got %v", err)
	}
}

func TestS3BlobStore_AutoBucket_Multipart_Range_AndPresign(t *testing.T) {
	const bucket = "fdbase-auto"

	type mpUpload struct {
		parts map[int][]byte
	}
	var (
		mu              sync.Mutex
		bucketExists    bool
		objects         = make(map[string][]byte)
		uploads         = make(map[string]*mpUpload)
		uploadSeq       int
		createBucketCnt atomic.Int32
		multipartCreate atomic.Int32
		multipartParts  atomic.Int32
		multipartDone   atomic.Int32
		multipartAbort  atomic.Int32
		failPartNum     atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		q := r.URL.Query()

		// Bucket-level HEAD / PUT
		if trimmed == bucket || trimmed == bucket+"/" {
			mu.Lock()
			exists := bucketExists
			mu.Unlock()
			switch r.Method {
			case http.MethodHead:
				if !exists {
					http.NotFound(w, r)
					return
				}
				w.WriteHeader(http.StatusOK)
				return
			case http.MethodPut:
				mu.Lock()
				bucketExists = true
				mu.Unlock()
				createBucketCnt.Add(1)
				w.WriteHeader(http.StatusOK)
				return
			}
		}

		if !strings.HasPrefix(trimmed, bucket+"/") {
			http.NotFound(w, r)
			return
		}
		key := strings.TrimPrefix(trimmed, bucket+"/")

		switch r.Method {
		case http.MethodPost:
			if _, ok := q["uploads"]; ok {
				multipartCreate.Add(1)
				mu.Lock()
				uploadSeq++
				uid := fmt.Sprintf("u-%d", uploadSeq)
				uploads[uid] = &mpUpload{parts: make(map[int][]byte)}
				mu.Unlock()
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>%s</Bucket><Key>%s</Key><UploadId>%s</UploadId></InitiateMultipartUploadResult>`, bucket, key, uid)
				return
			}
			if uid := q.Get("uploadId"); uid != "" {
				var comp struct {
					Parts []struct {
						PartNumber int    `xml:"PartNumber"`
						ETag       string `xml:"ETag"`
					} `xml:"Part"`
				}
				_ = xml.Unmarshal(body, &comp)
				sort.Slice(comp.Parts, func(i, j int) bool { return comp.Parts[i].PartNumber < comp.Parts[j].PartNumber })
				mu.Lock()
				up := uploads[uid]
				var merged bytes.Buffer
				for _, p := range comp.Parts {
					merged.Write(up.parts[p.PartNumber])
				}
				objects[key] = merged.Bytes()
				delete(uploads, uid)
				mu.Unlock()
				multipartDone.Add(1)
				sum := md5.Sum(merged.Bytes())
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"%s-%d"</ETag></CompleteMultipartUploadResult>`, hex.EncodeToString(sum[:]), len(comp.Parts))
				return
			}

		case http.MethodPut:
			if uid := q.Get("uploadId"); uid != "" {
				pn, _ := strconv.Atoi(q.Get("partNumber"))
				multipartParts.Add(1)
				if int32(pn) == failPartNum.Load() {
					http.Error(w, "boom", http.StatusInternalServerError)
					return
				}
				mu.Lock()
				uploads[uid].parts[pn] = append([]byte(nil), body...)
				mu.Unlock()
				sum := md5.Sum(body)
				w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
				w.WriteHeader(http.StatusOK)
				return
			}
			mu.Lock()
			objects[key] = append([]byte(nil), body...)
			mu.Unlock()
			sum := md5.Sum(body)
			w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodHead:
			mu.Lock()
			data, ok := objects[key]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodGet:
			mu.Lock()
			data, ok := objects[key]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
				var start, end int
				_, _ = fmt.Sscanf(strings.TrimPrefix(rng, "bytes="), "%d-%d", &start, &end)
				if end >= len(data) {
					end = len(data) - 1
				}
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(data[start : end+1])
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			return

		case http.MethodDelete:
			if uid := q.Get("uploadId"); uid != "" {
				multipartAbort.Add(1)
				mu.Lock()
				delete(uploads, uid)
				mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
				return
			}
			mu.Lock()
			delete(objects, key)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	defer srv.Close()

	ctx := context.Background()

	// 1. Default L0 mode (no PublicEndpoint): EnsureReady auto-creates bucket, Presign unavailable.
	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           srv.URL,
		Bucket:             bucket,
		AccessKeyID:        "rustfsadmin",
		SecretAccessKey:    "rustfsadmin",
		UsePathStyle:       true,
		MultipartPartBytes: 64,
		AllowLoopback:      true,
		HTTPClient:         srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	if err := store.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady auto-create failed: %v", err)
	}
	if createBucketCnt.Load() != 1 {
		t.Fatalf("expected 1 CreateBucket call, got %d", createBucketCnt.Load())
	}
	// Second EnsureReady hits existing bucket without re-creating.
	if err := store.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady idempotent failed: %v", err)
	}
	if createBucketCnt.Load() != 1 {
		t.Fatalf("expected CreateBucket still 1, got %d", createBucketCnt.Load())
	}

	// Small object -> PutObject fast path.
	smallKey := CASBlobKey("org-1", "11223344")
	if _, err := store.Put(ctx, smallKey, bytes.NewReader([]byte("small-rustfs")), 12, "text/plain"); err != nil {
		t.Fatalf("small Put failed: %v", err)
	}
	if multipartCreate.Load() != 0 {
		t.Fatalf("expected 0 multipart creates for small object")
	}

	// Large streaming object -> automatic S3 Multipart Upload.
	bigKey := CASBlobKey("org-1", "aabbccdd")
	bigPayload := bytes.Repeat([]byte("R"), 200) // 3*64 + 8 = 4 parts
	info, err := store.Put(ctx, bigKey, bytes.NewReader(bigPayload), -1, "application/octet-stream")
	if err != nil || info.SizeBytes != 200 {
		t.Fatalf("big Put failed: info=%+v err=%v", info, err)
	}
	if multipartCreate.Load() != 1 || multipartParts.Load() != 4 || multipartDone.Load() != 1 {
		t.Fatalf("unexpected multipart counts: create=%d parts=%d done=%d",
			multipartCreate.Load(), multipartParts.Load(), multipartDone.Load())
	}

	// Range read.
	rngRC, _, err := store.GetRange(ctx, smallKey, 0, 5)
	if err != nil {
		t.Fatalf("GetRange failed: %v", err)
	}
	rngData, _ := io.ReadAll(rngRC)
	_ = rngRC.Close()
	if string(rngData) != "small" {
		t.Fatalf("expected 'small', got %q", string(rngData))
	}

	// Presign disabled in L0 mode.
	if _, err := store.PresignGet(ctx, smallKey, time.Minute); !errors.Is(err, ErrPresignUnavailable) {
		t.Fatalf("expected ErrPresignUnavailable without PublicEndpoint, got %v", err)
	}

	// Simulated part failure triggers automatic AbortMultipartUpload.
	failPartNum.Store(2)
	if _, err := store.Put(ctx, CASBlobKey("org-1", "deadbeef"), bytes.NewReader(bytes.Repeat([]byte("X"), 150)), -1, "application/octet-stream"); err == nil {
		t.Fatalf("expected Put failure on part 2 error")
	}
	if multipartAbort.Load() != 1 {
		t.Fatalf("expected automatic AbortMultipartUpload, got %d", multipartAbort.Load())
	}

	// 2. L2 mode (with PublicEndpoint): generates valid presigned URLs.
	pubStore, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        srv.URL,
		PublicEndpoint:  "https://files.fdbase.example.com",
		Bucket:          bucket,
		AccessKeyID:     "rustfsadmin",
		SecretAccessKey: "rustfsadmin",
		UsePathStyle:    true,
		AllowLoopback:   true,
		HTTPClient:      srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore public: %v", err)
	}
	getURL, err := pubStore.PresignGet(ctx, smallKey, 5*time.Minute)
	if err != nil || !strings.HasPrefix(getURL, "https://files.fdbase.example.com/") || !strings.Contains(getURL, "X-Amz-Signature=") {
		t.Fatalf("unexpected presigned GET URL: %q err=%v", getURL, err)
	}
	putURL, err := pubStore.PresignPut(ctx, smallKey, "text/plain", 5*time.Minute)
	if err != nil || !strings.HasPrefix(putURL, "https://files.fdbase.example.com/") || !strings.Contains(putURL, "X-Amz-Signature=") {
		t.Fatalf("unexpected presigned PUT URL: %q err=%v", putURL, err)
	}
}

func TestS3BlobStore_ListBlobs_PaginatedPrefixStripAndDelete(t *testing.T) {
	ctx := context.Background()
	const (
		bucket      = "fdbase-list-test"
		storePrefix = "env-prod/"
	)
	k1 := CASBlobKey("org-1", strings.Repeat("a", 64))
	k2 := CASBlobKey("org-1", strings.Repeat("b", 64))
	mod1 := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	mod2 := time.Date(2026, 12, 25, 9, 30, 0, 0, time.UTC)

	var (
		listCalls   int
		deletedPath string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
			listCalls++
			if gotPrefix := r.URL.Query().Get("prefix"); gotPrefix != storePrefix+"blobs/" {
				t.Errorf("unexpected S3 prefix: got %q, want %q", gotPrefix, storePrefix+"blobs/")
			}
			w.Header().Set("Content-Type", "application/xml")
			if r.URL.Query().Get("continuation-token") == "" {
				_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <Prefix>%sblobs/</Prefix>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok-2</NextContinuationToken>
  <Contents>
    <Key>%sblobs/</Key>
    <LastModified>%s</LastModified>
    <ETag>"dir-marker"</ETag>
    <Size>0</Size>
  </Contents>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-1"</ETag>
    <Size>128</Size>
  </Contents>
</ListBucketResult>`, bucket, storePrefix, storePrefix, mod1.Format(time.RFC3339), storePrefix, k1, mod1.Format(time.RFC3339))
				return
			}
			_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <Prefix>%sblobs/</Prefix>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-2"</ETag>
    <Size>256</Size>
  </Contents>
</ListBucketResult>`, bucket, storePrefix, storePrefix, k2, mod2.Format(time.RFC3339))
			return
		}
		if r.Method == http.MethodDelete {
			deletedPath = strings.TrimPrefix(r.URL.Path, "/"+bucket+"/")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        srv.URL,
		Bucket:          bucket,
		Prefix:          "env-prod",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
		UsePathStyle:    true,
		AllowLoopback:   true,
		HTTPClient:      srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}

	items, err := store.ListBlobs(ctx, "blobs/")
	if err != nil {
		t.Fatalf("ListBlobs: %v", err)
	}
	if listCalls != 2 {
		t.Fatalf("expected 2 paginated ListObjectsV2 calls, got %d", listCalls)
	}
	if len(items) != 2 {
		t.Fatalf("expected 2 non-directory items, got %+v", items)
	}
	if items[0].Key != k1 || items[0].SizeBytes != 128 || items[0].ETag != "etag-1" || !items[0].ModTime.Equal(mod1) {
		t.Fatalf("unexpected item[0]: %+v", items[0])
	}
	if items[1].Key != k2 || items[1].SizeBytes != 256 || items[1].ETag != "etag-2" || !items[1].ModTime.Equal(mod2) {
		t.Fatalf("unexpected item[1]: %+v", items[1])
	}

	if err := store.Delete(ctx, items[0].Key); err != nil {
		t.Fatalf("Delete listed key: %v", err)
	}
	if deletedPath != storePrefix+k1 {
		t.Fatalf("unexpected deleted S3 key: got %q, want %q", deletedPath, storePrefix+k1)
	}
}
