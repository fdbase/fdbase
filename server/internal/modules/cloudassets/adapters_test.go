package cloudassets

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
)

func TestEndpointSSRFGuard(t *testing.T) {
	cases := []struct {
		name          string
		url           string
		allowLoopback bool
		allowPrivate  bool
		wantErr       error
	}{
		{"metadata ip blocked always", "http://169.254.169.254/latest/meta-data/", true, true, ErrSSRFBlocked},
		{"metadata host blocked always", "http://metadata.google.internal/computeMetadata/v1/", true, true, ErrSSRFBlocked},
		{"file scheme blocked", "file:///etc/passwd", true, true, ErrSSRFBlocked},
		{"loopback ip blocked by default", "http://127.0.0.1:9000", false, false, ErrSSRFBlocked},
		{"localhost blocked by default", "http://localhost:9000", false, false, ErrSSRFBlocked},
		{"private RFC1918 blocked by default", "http://10.0.0.5:9000", false, false, ErrSSRFBlocked},
		{"loopback allowed when opted in", "http://127.0.0.1:9000", true, false, nil},
		{"private allowed when opted in", "http://192.168.1.50:9000", false, true, nil},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := validateEndpointURL(tc.url, endpointSSRFOptions{
				AllowLoopback:   tc.allowLoopback,
				AllowPrivateLAN: tc.allowPrivate,
			})
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("expected nil error for %q, got %v", tc.url, err)
				}
			} else if !errors.Is(err, tc.wantErr) {
				t.Fatalf("expected error %v for %q, got %v", tc.wantErr, tc.url, err)
			}
		})
	}
}

func TestS3Adapter_SigV4_ListDelta_Stat_RangeRead_ResumableWrite_TestConnection(t *testing.T) {
	const (
		accessKey = "AKIAFDBASETEST01"
		secretKey = "super-secret-rustfs-key-987654321"
		region    = "us-east-1"
		bucket    = "fdbase-bucket"
	)

	var (
		mu      sync.Mutex
		objects = map[string][]byte{
			"vault/alpha.txt": []byte("0123456789abcdef"),
			"vault/beta.md":   []byte("# Beta Doc"),
		}
		sigVerifiedCount atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if err := VerifyS3SigV4(r, body, accessKey, secretKey, region); err != nil {
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		sigVerifiedCount.Add(1)

		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		if trimmed == bucket || trimmed == bucket+"/" {
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
				return
			}
			if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
				token := r.URL.Query().Get("continuation-token")
				w.Header().Set("Content-Type", "application/xml")
				if token == "" {
					fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <Prefix>vault/</Prefix>
  <KeyCount>1</KeyCount>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>page-2-tok</NextContinuationToken>
  <Contents>
    <Key>vault/alpha.txt</Key>
    <LastModified>2026-12-17T06:00:00.000Z</LastModified>
    <ETag>"etag-alpha-1"</ETag>
    <Size>16</Size>
  </Contents>
</ListBucketResult>`, bucket)
					return
				}
				if token == "page-2-tok" {
					fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <Prefix>vault/</Prefix>
  <KeyCount>1</KeyCount>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>vault/beta.md</Key>
    <LastModified>2026-12-17T06:10:00.000Z</LastModified>
    <ETag>"etag-beta-1"</ETag>
    <Size>10</Size>
  </Contents>
</ListBucketResult>`, bucket)
					return
				}
			}
		}

		if !strings.HasPrefix(trimmed, bucket+"/") {
			http.NotFound(w, r)
			return
		}
		key := strings.TrimPrefix(trimmed, bucket+"/")

		switch r.Method {
		case http.MethodHead:
			mu.Lock()
			data, ok := objects[key]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			sum := md5.Sum(data)
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Last-Modified", "Thu, 17 Dec 2026 06:00:00 GMT")
			w.WriteHeader(http.StatusOK)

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
				if start >= len(data) {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				if end >= len(data) {
					end = len(data) - 1
				}
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(data[start : end+1])
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)

		case http.MethodPut:
			mu.Lock()
			objects[key] = append([]byte(nil), body...)
			mu.Unlock()
			sum := md5.Sum(body)
			w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
			w.WriteHeader(http.StatusOK)

		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	// Verify SSRF rejects loopback when AllowLoopback=false.
	if _, err := NewS3Adapter(S3Config{
		Endpoint:        srv.URL,
		AccessKeyID:     accessKey,
		SecretAccessKey: secretKey,
	}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for loopback without AllowLoopback, got %v", err)
	}

	pathStyle := true
	adapter, err := NewS3Adapter(S3Config{
		Endpoint:        srv.URL,
		Region:          region,
		AccessKeyID:     accessKey,
		SecretAccessKey: secretKey,
		UsePathStyle:    &pathStyle,
		AllowLoopback:   true,
		HTTPClient:      srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3Adapter failed: %v", err)
	}

	ctx := context.Background()
	rootRef := "s3://" + bucket + "/vault"

	// 1. TestConnection (HEAD bucket).
	connRes, err := adapter.TestConnection(ctx, rootRef)
	if err != nil || !connRes.OK || connRes.Provider != ProviderS3 {
		t.Fatalf("S3 TestConnection failed: res=%+v err=%v", connRes, err)
	}

	// 2. ListDelta pagination with continuation-token.
	page1, err := adapter.ListDelta(ctx, rootRef, nil)
	if err != nil {
		t.Fatalf("S3 ListDelta page1 failed: %v", err)
	}
	if !page1.HasMore || len(page1.Items) != 1 || page1.Items[0].RelPath != "alpha.txt" || page1.Items[0].ExternalRev != "etag-alpha-1" {
		t.Fatalf("unexpected S3 page1: %+v", page1)
	}
	page2, err := adapter.ListDelta(ctx, rootRef, page1.NextCursor)
	if err != nil {
		t.Fatalf("S3 ListDelta page2 failed: %v", err)
	}
	if page2.HasMore || len(page2.Items) != 1 || page2.Items[0].RelPath != "beta.md" {
		t.Fatalf("unexpected S3 page2: %+v", page2)
	}

	// 3. Stat + RangeRead.
	st, err := adapter.Stat(ctx, rootRef, "vault/alpha.txt")
	if err != nil || st.SizeBytes != 16 || st.RelPath != "alpha.txt" {
		t.Fatalf("S3 Stat failed: st=%+v err=%v", st, err)
	}
	slice, err := adapter.RangeRead(ctx, rootRef, "vault/alpha.txt", 4, 6)
	if err != nil || string(slice) != "456789" {
		t.Fatalf("S3 RangeRead expected '456789', got %q err=%v", string(slice), err)
	}

	// 4. Multi-chunk ResumableWrite + ETag verification + read-back.
	p1, err := adapter.ResumableWrite(ctx, rootRef, ResumableWriteRequest{
		RelPath:     "uploads/hello.txt",
		MimeType:    "text/plain",
		ChunkOffset: 0,
		Data:        []byte("hello "),
		Final:       false,
	})
	if err != nil || p1.Completed {
		t.Fatalf("S3 ResumableWrite part 1 failed: %+v err=%v", p1, err)
	}
	p2, err := adapter.ResumableWrite(ctx, rootRef, ResumableWriteRequest{
		UploadSessionID: p1.UploadSessionID,
		RelPath:         "uploads/hello.txt",
		ChunkOffset:     6,
		Data:            []byte("rustfs!"),
		Final:           true,
	})
	if err != nil || !p2.Completed || p2.SizeBytes != 13 || p2.ExternalID != "vault/uploads/hello.txt" {
		t.Fatalf("S3 ResumableWrite part 2 failed: %+v err=%v", p2, err)
	}
	gotUpload, err := adapter.RangeRead(ctx, rootRef, p2.ExternalID, 0, 0)
	if err != nil || string(gotUpload) != "hello rustfs!" {
		t.Fatalf("S3 uploaded read-back failed: %q err=%v", string(gotUpload), err)
	}

	// 5. ExportNative unsupported on S3.
	if _, err := adapter.ExportNative(ctx, rootRef, p2.ExternalID, "pdf"); !errors.Is(err, ErrUnsupportedExport) {
		t.Fatalf("expected ErrUnsupportedExport for S3, got %v", err)
	}

	// 6. Verify virtual-hosted-style URL generation & SigV4 signing via aws-sdk-go-v2.
	vhostStyle := false
	var capturedVHostReq *http.Request
	vhostClient := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			capturedVHostReq = req.Clone(req.Context())
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader("ok")),
				Request:    req,
			}, nil
		}),
	}
	vhostAdapter, err := NewS3Adapter(S3Config{
		Endpoint:        "https://s3.us-east-1.amazonaws.com",
		Region:          region,
		AccessKeyID:     accessKey,
		SecretAccessKey: secretKey,
		UsePathStyle:    &vhostStyle,
		HTTPClient:      vhostClient,
		lookupIP: func(context.Context, string) ([]net.IP, error) {
			return []net.IP{net.ParseIP("52.216.0.1")}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewS3Adapter vhost failed: %v", err)
	}
	if _, err := vhostAdapter.Stat(ctx, "my-bucket", "dir/file.txt"); err != nil {
		t.Fatalf("vhostAdapter Stat failed: %v", err)
	}
	if capturedVHostReq == nil || capturedVHostReq.URL.Scheme != "https" ||
		capturedVHostReq.URL.Host != "my-bucket.s3.us-east-1.amazonaws.com" ||
		capturedVHostReq.URL.Path != "/dir/file.txt" {
		t.Fatalf("unexpected vhost request URL: %v", capturedVHostReq)
	}
	if err := VerifyS3SigV4(capturedVHostReq, nil, accessKey, secretKey, region); err != nil {
		t.Fatalf("vhost SigV4 verification failed: %v", err)
	}

	if sigVerifiedCount.Load() < 6 {
		t.Fatalf("expected >= 6 SigV4-verified requests, got %d", sigVerifiedCount.Load())
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestWebDAVAdapter_PROPFIND_Stat_RangeRead_Put_TestConnection(t *testing.T) {
	const (
		davUser = "fdbase-dav"
		davPass = "dav-secret-pass"
	)

	var (
		mu    sync.Mutex
		files = map[string][]byte{
			"/dav/team/report.txt": []byte("abcdefghij0123456789"),
		}
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != davUser || p != davPass {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		switch r.Method {
		case "PROPFIND":
			depth := r.Header.Get("Depth")
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			if depth == "0" {
				if r.URL.Path == "/dav/team/" || r.URL.Path == "/dav/team" {
					w.WriteHeader(http.StatusMultiStatus)
					_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/team/</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
</D:multistatus>`))
					return
				}
				mu.Lock()
				data, exists := files[r.URL.Path]
				mu.Unlock()
				if !exists {
					http.NotFound(w, r)
					return
				}
				w.WriteHeader(http.StatusMultiStatus)
				fmt.Fprintf(w, `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>%s</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"dav-etag-1"</d:getetag>
        <d:getcontentlength>%d</d:getcontentlength>
        <d:getlastmodified>Thu, 17 Dec 2026 07:05:00 GMT</d:getlastmodified>
        <d:getcontenttype>text/plain</d:getcontenttype>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`, r.URL.Path, len(data))
				return
			}
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/team/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/team/subdir/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:getlastmodified>Thu, 17 Dec 2026 07:00:00 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/team/report.txt</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"dav-etag-1"</d:getetag>
        <d:getcontentlength>20</d:getcontentlength>
        <d:getlastmodified>Thu, 17 Dec 2026 07:05:00 GMT</d:getlastmodified>
        <d:getcontenttype>text/plain</d:getcontenttype>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`))

		case http.MethodHead:
			mu.Lock()
			data, exists := files[r.URL.Path]
			mu.Unlock()
			if !exists {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.Header().Set("ETag", `"dav-etag-1"`)
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Last-Modified", "Thu, 17 Dec 2026 07:05:00 GMT")
			w.WriteHeader(http.StatusOK)

		case http.MethodGet:
			mu.Lock()
			data, exists := files[r.URL.Path]
			mu.Unlock()
			if !exists {
				http.NotFound(w, r)
				return
			}
			if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
				var start, end int
				_, _ = fmt.Sscanf(strings.TrimPrefix(rng, "bytes="), "%d-%d", &start, &end)
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(data[start : end+1])
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)

		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			files[r.URL.Path] = body
			mu.Unlock()
			w.Header().Set("ETag", `"dav-put-rev2"`)
			w.WriteHeader(http.StatusCreated)

		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	// Verify SSRF rejects loopback when AllowLoopback=false.
	if _, err := NewWebDAVAdapter(WebDAVConfig{
		Endpoint: srv.URL + "/dav",
		Username: davUser,
		Password: davPass,
	}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for WebDAV loopback without AllowLoopback, got %v", err)
	}

	adapter, err := NewWebDAVAdapter(WebDAVConfig{
		Endpoint:      srv.URL + "/dav",
		Username:      davUser,
		Password:      davPass,
		AllowLoopback: true,
		HTTPClient:    srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewWebDAVAdapter failed: %v", err)
	}

	ctx := context.Background()
	res, err := adapter.TestConnection(ctx, "/team")
	if err != nil || !res.OK {
		t.Fatalf("WebDAV TestConnection failed: res=%+v err=%v", res, err)
	}

	page, err := adapter.ListDelta(ctx, "/team", nil)
	if err != nil {
		t.Fatalf("WebDAV ListDelta failed: %v", err)
	}
	if len(page.Items) != 2 {
		t.Fatalf("expected 2 DAV items (subdir + report.txt), got %+v", page.Items)
	}
	var foundDir, foundFile bool
	for _, it := range page.Items {
		if it.RelPath == "subdir" && it.IsDir {
			foundDir = true
		}
		if it.RelPath == "report.txt" && !it.IsDir && it.ExternalRev == "dav-etag-1" && it.SizeBytes == 20 {
			foundFile = true
		}
	}
	if !foundDir || !foundFile {
		t.Fatalf("unexpected DAV items: %+v", page.Items)
	}

	st, err := adapter.Stat(ctx, "/team", "report.txt")
	if err != nil || st.ExternalRev != "dav-etag-1" || st.SizeBytes != 20 {
		t.Fatalf("WebDAV Stat failed: st=%+v err=%v", st, err)
	}
	chunk, err := adapter.RangeRead(ctx, "/team", "report.txt", 10, 5)
	if err != nil || string(chunk) != "01234" {
		t.Fatalf("WebDAV RangeRead expected '01234', got %q err=%v", string(chunk), err)
	}

	wr, err := adapter.ResumableWrite(ctx, "/team", ResumableWriteRequest{
		RelPath:  "notes/new.md",
		MimeType: "text/markdown",
		Data:     []byte("# WebDAV Upload"),
		Final:    true,
	})
	if err != nil || !wr.Completed || wr.ExternalRev != "dav-put-rev2" {
		t.Fatalf("WebDAV ResumableWrite failed: wr=%+v err=%v", wr, err)
	}
	readBack, err := adapter.RangeRead(ctx, "/team", "notes/new.md", 0, 0)
	if err != nil || string(readBack) != "# WebDAV Upload" {
		t.Fatalf("WebDAV read-back failed: %q err=%v", string(readBack), err)
	}

	// Verify multi-chunk disk-spooled WriteStream upload (no whole-file RAM buffering).
	c1, err := adapter.ResumableWrite(ctx, "/team", ResumableWriteRequest{
		RelPath:     "stream/chunked.bin",
		MimeType:    "application/octet-stream",
		ChunkOffset: 0,
		Data:        []byte("streamed-part-1|"),
		Final:       false,
	})
	if err != nil || c1.Completed || c1.SizeBytes != 16 {
		t.Fatalf("WebDAV chunk 1 failed: c1=%+v err=%v", c1, err)
	}
	c2, err := adapter.ResumableWrite(ctx, "/team", ResumableWriteRequest{
		UploadSessionID: c1.UploadSessionID,
		RelPath:         "stream/chunked.bin",
		ChunkOffset:     16,
		Data:            []byte("streamed-part-2"),
		Final:           true,
	})
	if err != nil || !c2.Completed || c2.SizeBytes != 31 || c2.ExternalRev != "dav-put-rev2" {
		t.Fatalf("WebDAV chunk 2 failed: c2=%+v err=%v", c2, err)
	}
	chunkedBack, err := adapter.RangeRead(ctx, "/team", "stream/chunked.bin", 0, 0)
	if err != nil || string(chunkedBack) != "streamed-part-1|streamed-part-2" {
		t.Fatalf("WebDAV chunked read-back failed: %q err=%v", string(chunkedBack), err)
	}
}

func TestGDriveAdapter_OAuth2Refresh_Changes_Range_Export(t *testing.T) {
	var tokenCalls atomic.Int32
	fakeNow := time.Date(2026, 12, 17, 8, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" && r.Method == http.MethodPost {
			_ = r.ParseForm()
			if r.FormValue("grant_type") != "refresh_token" || r.FormValue("refresh_token") != "rt-google-secret" {
				http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
				return
			}
			n := tokenCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": fmt.Sprintf("ya29.token-%d", n),
				"expires_in":   3600,
				"token_type":   "Bearer",
			})
			return
		}

		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ya29.token-") {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		switch r.URL.Path {
		case "/drive/v3/about":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user": map[string]any{"emailAddress": "ops@fdbase.dev", "displayName": "Ops"},
			})
		case "/drive/v3/changes/startPageToken":
			_ = json.NewEncoder(w).Encode(map[string]any{"startPageToken": "10"})
		case "/drive/v3/changes":
			if r.URL.Query().Get("pageToken") != "10" {
				http.Error(w, "bad token", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"newStartPageToken": "11",
				"changes": []map[string]any{
					{
						"fileId":  "gd-file-1",
						"removed": false,
						"file": map[string]any{
							"id":           "gd-file-1",
							"name":         "proposal.gdoc",
							"mimeType":     "application/vnd.google-apps.document",
							"size":         "0",
							"version":      "7",
							"modifiedTime": "2026-12-17T08:00:00Z",
						},
					},
					{
						"fileId":  "gd-deleted-2",
						"removed": true,
					},
				},
			})
		case "/drive/v3/files/gd-bin-1":
			if r.URL.Query().Get("alt") == "media" {
				data := []byte("GOOGLE_DRIVE_BINARY_CONTENT")
				if rng := r.Header.Get("Range"); rng == "bytes=7-11" {
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(data[7:12])
					return
				}
				_, _ = w.Write(data)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":           "gd-bin-1",
				"name":         "archive.bin",
				"mimeType":     "application/octet-stream",
				"size":         "27",
				"version":      "3",
				"modifiedTime": "2026-12-17T08:00:00Z",
			})
		case "/drive/v3/files/gd-file-1/export":
			if r.URL.Query().Get("mimeType") != "application/pdf" {
				http.Error(w, "wrong mime", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte("%PDF-1.7 Google Doc Export"))
		case "/upload/drive/v3/files":
			body, _ := io.ReadAll(r.Body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":      "gd-uploaded-9",
				"version": "1",
				"size":    fmt.Sprintf("%d", len(body)),
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	adapter, err := NewGDriveAdapter(GDriveConfig{
		ClientID:      "gid-123",
		ClientSecret:  "gsec-456",
		RefreshToken:  "rt-google-secret",
		TokenURL:      srv.URL + "/token",
		APIBaseURL:    srv.URL + "/drive/v3",
		UploadBaseURL: srv.URL + "/upload/drive/v3",
		AllowLoopback: true,
		HTTPClient:    srv.Client(),
		Now:           nowFn,
	})
	if err != nil {
		t.Fatalf("NewGDriveAdapter failed: %v", err)
	}

	ctx := context.Background()
	res, err := adapter.TestConnection(ctx, "root")
	if err != nil || !res.OK || !strings.Contains(res.Message, "ops@fdbase.dev") {
		t.Fatalf("GDrive TestConnection failed: res=%+v err=%v", res, err)
	}
	page, err := adapter.ListDelta(ctx, "root", nil)
	if err != nil || len(page.Items) != 2 || page.Items[0].NativeKind != "gdoc" || !page.Items[1].Deleted {
		t.Fatalf("GDrive ListDelta unexpected: page=%+v err=%v", page, err)
	}
	if page.NextCursor["page_token"] != "11" {
		t.Fatalf("expected next page_token=11, got %+v", page.NextCursor)
	}

	part, err := adapter.RangeRead(ctx, "root", "gd-bin-1", 7, 5)
	if err != nil || string(part) != "DRIVE" {
		t.Fatalf("GDrive RangeRead expected 'DRIVE', got %q err=%v", string(part), err)
	}
	exp, err := adapter.ExportNative(ctx, "root", "gd-file-1", "pdf")
	if err != nil || exp.MimeType != "application/pdf" || !strings.Contains(string(exp.Data), "%PDF-1.7") {
		t.Fatalf("GDrive ExportNative failed: exp=%+v err=%v", exp, err)
	}
	up, err := adapter.ResumableWrite(ctx, "root", ResumableWriteRequest{
		RelPath: "deck.pdf",
		Data:    []byte("pdf-bytes"),
		Final:   true,
	})
	if err != nil || !up.Completed || up.ExternalID != "gd-uploaded-9" {
		t.Fatalf("GDrive ResumableWrite failed: up=%+v err=%v", up, err)
	}

	// Token should have been cached across all 5 calls above!
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected 1 cached OAuth2 token exchange, got %d", got)
	}

	// Advance clock past expiry and verify automatic refresh.
	clockMu.Lock()
	fakeNow = fakeNow.Add(2 * time.Hour)
	clockMu.Unlock()
	if _, err := adapter.Stat(ctx, "root", "gd-bin-1"); err != nil {
		t.Fatalf("GDrive Stat after refresh failed: %v", err)
	}
	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("expected 2 OAuth2 token exchanges after expiry, got %d", got)
	}
}

func TestFeishuDriveAdapter_Token_List_Download_Upload_Export(t *testing.T) {
	var tokenCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/open-apis/auth/v3/tenant_access_token/internal" {
			tokenCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":                0,
				"msg":                 "ok",
				"tenant_access_token": "t-feishu-drive-tok",
				"expire":              7200,
			})
			return
		}
		if r.Header.Get("Authorization") != "Bearer t-feishu-drive-tok" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		switch r.URL.Path {
		case "/open-apis/drive/v1/files":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "success",
				"data": map[string]any{
					"files": []map[string]any{
						{
							"token":         "fld-file-1",
							"name":          "roadmap.docx",
							"type":          "docx",
							"parent_token":  "fld-root",
							"modified_time": "1765958400",
							"size":          1024,
						},
					},
					"has_more":        false,
					"next_page_token": "",
				},
			})
		case "/open-apis/drive/v1/metas/batch_query":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "success",
				"data": map[string]any{
					"metas": []map[string]any{
						{
							"doc_token":          "fld-file-1",
							"doc_type":           "docx",
							"title":              "roadmap.docx",
							"latest_modify_time": "1765958400",
							"size":               1024,
						},
					},
				},
			})
		case "/open-apis/drive/v1/medias/fld-file-1/download":
			payload := []byte("FEISHU_DRIVE_DATA_BLOCK")
			if r.Header.Get("Range") == "bytes=7-11" {
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(payload[7:12])
				return
			}
			_, _ = w.Write(payload)
		case "/open-apis/drive/v1/files/upload_all":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "success",
				"data": map[string]any{"file_token": "fs-up-tok-1"},
			})
		case "/open-apis/drive/v1/export_tasks":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"ticket": "ticket-1"},
			})
		case "/open-apis/drive/v1/export_tasks/ticket-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"result": map[string]any{"file_token": "exp-file-1", "job_status": 0},
				},
			})
		case "/open-apis/drive/v1/export_tasks/file/exp-file-1/download":
			_, _ = w.Write([]byte("%PDF-1.7 Feishu Export"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	adapter, err := NewFeishuDriveAdapter(FeishuDriveConfig{
		AppID:         "cli_test_app",
		AppSecret:     "sec_test_app",
		APIBaseURL:    srv.URL,
		AllowLoopback: true,
		HTTPClient:    srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewFeishuDriveAdapter failed: %v", err)
	}

	ctx := context.Background()
	res, err := adapter.TestConnection(ctx, "fld-root")
	if err != nil || !res.OK {
		t.Fatalf("FeishuDrive TestConnection failed: res=%+v err=%v", res, err)
	}
	page, err := adapter.ListDelta(ctx, "fld-root", nil)
	if err != nil || len(page.Items) != 1 || page.Items[0].NativeKind != "feishu_docx" {
		t.Fatalf("FeishuDrive ListDelta failed: page=%+v err=%v", page, err)
	}
	st, err := adapter.Stat(ctx, "fld-root", "fld-file-1")
	if err != nil || st.RelPath != "roadmap.docx" {
		t.Fatalf("FeishuDrive Stat failed: st=%+v err=%v", st, err)
	}
	part, err := adapter.RangeRead(ctx, "fld-root", "fld-file-1", 7, 5)
	if err != nil || string(part) != "DRIVE" {
		t.Fatalf("FeishuDrive RangeRead expected 'DRIVE', got %q err=%v", string(part), err)
	}
	up, err := adapter.ResumableWrite(ctx, "fld-root", ResumableWriteRequest{
		RelPath: "specs/design.md",
		Data:    []byte("# Spec"),
		Final:   true,
	})
	if err != nil || !up.Completed || up.ExternalID != "fs-up-tok-1" {
		t.Fatalf("FeishuDrive ResumableWrite failed: up=%+v err=%v", up, err)
	}
	exp, err := adapter.ExportNative(ctx, "fld-root", "fld-file-1", "pdf")
	if err != nil || !bytes.Contains(exp.Data, []byte("Feishu Export")) {
		t.Fatalf("FeishuDrive ExportNative failed: exp=%+v err=%v", exp, err)
	}
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected 1 cached Feishu tenant_access_token call, got %d", got)
	}
}

func TestService_TestConnection_AndAutoFactoryFromVault_PG17(t *testing.T) {
	fx := openCloudTestPG(t)
	ctx := context.Background()

	const (
		ak     = "AKIAPG17AUTO01"
		sk     = "ultra-secret-vault-s3-key-never-leak"
		bucket = "pg-test-bucket"
	)

	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if err := VerifyS3SigV4(r, body, ak, sk, "us-east-1"); err != nil {
			http.Error(w, "sigv4 failed", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
			w.Header().Set("Content-Type", "application/xml")
			fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>docs/live-s3.md</Key>
    <LastModified>2026-12-17T07:30:00.000Z</LastModified>
    <ETag>"live-etag-1"</ETag>
    <Size>42</Size>
  </Contents>
</ListBucketResult>`, bucket)
			return
		}
		http.NotFound(w, r)
	}))
	defer s3Srv.Close()

	// Notice: NO RegisterAdapter call! Service must automatically decrypt Vault credentials and build S3Adapter.
	svc := NewService(ServiceConfig{
		Pool:          fx.pool,
		Vault:         fx.vault,
		VFSFileWriter: kb.NewPGCloudFileWriter(fx.pool),
		AdapterOptions: AdapterFactoryOptions{
			AllowLoopback: true,
			HTTPClient:    s3Srv.Client(),
		},
	})

	credsJSON, _ := json.Marshal(map[string]any{
		"endpoint":          s3Srv.URL,
		"region":            "us-east-1",
		"access_key_id":     ak,
		"secret_access_key": sk,
		"use_path_style":    true,
	})

	store, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:     fx.localSpaceID,
		Slug:        "real-s3-auto",
		Name:        "Real S3 Auto Factory",
		Provider:    ProviderS3,
		Role:        RolePrimary,
		RootRef:     "s3://" + bucket,
		Credentials: string(credsJSON),
		CreatedBy:   fx.userID,
	})
	if err != nil {
		t.Fatalf("BindStore failed: %v", err)
	}

	// 1. TestConnection decrypts credentials, runs HEAD bucket with SigV4, and NEVER leaks plaintext secrets.
	connRes, err := svc.TestConnection(ctx, store.ID)
	if err != nil || !connRes.OK || connRes.StoreID != store.ID || connRes.Provider != ProviderS3 {
		t.Fatalf("Service.TestConnection failed: res=%+v err=%v", connRes, err)
	}
	rawResult, _ := json.Marshal(connRes)
	if strings.Contains(string(rawResult), sk) || strings.Contains(string(rawResult), ak) {
		t.Fatalf("ConnectionTestResult leaked credential material: %s", string(rawResult))
	}

	// 2. SyncStore automatically resolves the real S3Adapter via Vault decryption and syncs docs/live-s3.md!
	run, err := svc.SyncStore(ctx, store.ID, TriggerManual)
	if err != nil || run.Status != SyncRunSucceeded || run.Stats.Added != 1 {
		t.Fatalf("Service.SyncStore via auto S3Adapter failed: run=%+v err=%v", run, err)
	}
}
