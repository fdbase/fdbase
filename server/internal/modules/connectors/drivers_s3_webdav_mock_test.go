package connectors_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestMockERPDriver_GatedInProduction_EnabledInDevTest(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "mock-gate-"+uuid.NewString()[:6], "Mock Gate Space")

	// 1. Default production ServiceConfig (EnableMockERP=false) MUST reject mock_erp source creation
	//    both without plugin_slug AND with a plugin_slug bypass attempt.
	prodSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		EventBus:   tk.EventBus,
		Approvals:  tk.Approvals,
	})
	if _, err := prodSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "prod-mock-denied",
		Name:        "Prod Mock Denied",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "sales_orders",
	}); !errors.Is(err, connectors.ErrUnsupportedDriver) {
		t.Fatalf("expected ErrUnsupportedDriver for mock_erp in default production service, got %v", err)
	}
	if _, err := prodSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "prod-mock-sidecar-denied",
		Name:        "Prod Mock Sidecar Denied",
		Driver:      extsdk.ConnectorDriverMockERP,
		PluginSlug:  "ext-fake-sidecar",
		SourceTable: "sales_orders",
	}); !errors.Is(err, connectors.ErrUnsupportedDriver) {
		t.Fatalf("expected ErrUnsupportedDriver for mock_erp even with plugin_slug in production service, got %v", err)
	}

	// 2. Explicit dev/test ServiceConfig (EnableMockERP=true) registers MockERPDriver and allows create + sync.
	devSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		Approvals:     tk.Approvals,
		EnableMockERP: true,
	})
	src, err := devSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dev-mock-ok",
		Name:        "Dev Mock OK",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "customers",
	})
	if err != nil {
		t.Fatalf("expected CreateSource mock_erp to succeed with EnableMockERP=true, got %v", err)
	}
	run, err := devSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run.RowsUpserted != 3 {
		t.Fatalf("expected dev mock_erp sync to upsert 3 rows, got run=%+v err=%v", run, err)
	}

	// 3. Even if a mock_erp source row already exists in DB, a default production service MUST refuse to sync it.
	if _, err := prodSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	}); !errors.Is(err, connectors.ErrUnsupportedDriver) {
		t.Fatalf("expected prodSvc.TriggerSync on existing mock_erp row to fail with ErrUnsupportedDriver, got %v", err)
	}
}

func TestS3Driver_NativeRegistration_SSRF_Pagination_IncrementalSync_AndWriteback(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "s3-native-"+uuid.NewString()[:6], "S3 Native Space")

	const (
		accessKey = "AKIAFDBASES3TEST01"
		secretKey = "s3-vault-secret-never-leak-424242"
		bucket    = "enterprise-docs"
	)

	type s3Obj struct {
		body         []byte
		etag         string
		lastModified time.Time
		contentType  string
	}
	var (
		mu      sync.Mutex
		objects = map[string]s3Obj{
			"reports/q1.pdf": {
				body:         []byte("q1-report-bytes"),
				etag:         "etag-q1-v1",
				lastModified: time.Date(2026, 2, 1, 10, 0, 0, 0, time.UTC),
				contentType:  "application/pdf",
			},
			"reports/q2.pdf": {
				body:         []byte("q2-report-bytes"),
				etag:         "etag-q2-v1",
				lastModified: time.Date(2026, 2, 2, 12, 30, 0, 0, time.UTC),
				contentType:  "application/pdf",
			},
		}
		listCalls   atomic.Int32
		authHeaders atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify AWS SigV4 Authorization header carries the Vault accessKey (never empty).
		authHdr := r.Header.Get("Authorization")
		if !strings.HasPrefix(authHdr, "AWS4-HMAC-SHA256 Credential="+accessKey+"/") {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`<Error><Code>AccessDenied</Code><Message>bad sigv4 credential</Message></Error>`))
			return
		}
		authHeaders.Add(1)

		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		if (trimmed == bucket || trimmed == bucket+"/") && r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
			listCalls.Add(1)
			token := r.URL.Query().Get("continuation-token")
			w.Header().Set("Content-Type", "application/xml")
			mu.Lock()
			defer mu.Unlock()

			// Serve deterministic 2-page ListObjectsV2 response.
			if token == "" {
				q1 := objects["reports/q1.pdf"]
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <Prefix>reports/</Prefix>
  <KeyCount>1</KeyCount>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok-page-2</NextContinuationToken>
  <Contents>
    <Key>reports/q1.pdf</Key>
    <LastModified>%s</LastModified>
    <ETag>"%s"</ETag>
    <Size>%d</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
</ListBucketResult>`, bucket, q1.lastModified.Format(time.RFC3339), q1.etag, len(q1.body))
				return
			}
			if token == "tok-page-2" {
				var itemsBuf strings.Builder
				for _, k := range []string{"reports/q2.pdf", "reports/q3.pdf"} {
					obj, ok := objects[k]
					if !ok {
						continue
					}
					fmt.Fprintf(&itemsBuf, `
  <Contents>
    <Key>%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"%s"</ETag>
    <Size>%d</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>`, k, obj.lastModified.Format(time.RFC3339), obj.etag, len(obj.body))
				}
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>%s</Name>
  <Prefix>reports/</Prefix>
  <IsTruncated>false</IsTruncated>%s
</ListBucketResult>`, bucket, itemsBuf.String())
				return
			}
		}

		if !strings.HasPrefix(trimmed, bucket+"/") {
			http.NotFound(w, r)
			return
		}
		key := strings.TrimPrefix(trimmed, bucket+"/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			objects[key] = s3Obj{
				body:         body,
				etag:         "etag-put-1",
				lastModified: time.Date(2026, 2, 5, 15, 0, 0, 0, time.UTC),
				contentType:  r.Header.Get("Content-Type"),
			}
			mu.Unlock()
			w.Header().Set("ETag", `"etag-put-1"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			mu.Lock()
			delete(objects, key)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Strict default production policy MUST block IMDS and loopback S3 endpoints at CreateSource.
	strictSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		NetsecPolicy: netsec.Policy{},
	})
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "s3-imds",
		Name:        "S3 IMDS",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config:      map[string]any{"endpoint": "http://169.254.169.254", "bucket": bucket},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for IMDS S3 endpoint, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "s3-loopback",
		Name:        "S3 Loopback",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config:      map[string]any{"endpoint": srv.URL, "bucket": bucket},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for loopback S3 endpoint under strict policy, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "s3-egress-denied",
		Name:          "S3 Egress Denied",
		Driver:        extsdk.ConnectorDriverS3,
		SourceTable:   "objects",
		EgressDomains: []string{"s3.us-east-1.amazonaws.com"},
		Config:        map[string]any{"endpoint": "https://evil.example.com", "bucket": bucket},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for S3 endpoint outside egress_domains, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "s3-plaintext-secret",
		Name:        "S3 Plaintext Secret",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint":          "https://s3.us-east-1.amazonaws.com",
			"bucket":            bucket,
			"secret_access_key": "must-fail",
		},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for plaintext secret_access_key in S3 config, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "s3-bad-prefix",
		Name:        "S3 Bad Prefix",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint": "https://s3.us-east-1.amazonaws.com",
			"bucket":   bucket,
			"prefix":   "../escape",
		},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal prefix in S3 config, got %v", err)
	}

	// 2. Service allowing loopback connects natively to S3 WITHOUT plugin_slug.
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		NetsecPolicy: netsec.Policy{AllowLoopback: true},
		RetryBase:    10 * time.Millisecond,
		RetryMax:     50 * time.Millisecond,
	})
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "rustfs-reports",
		Name:                "RustFS Reports",
		Driver:              extsdk.ConnectorDriverS3,
		SourceTable:         "s3_objects",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		SupportsWriteback:   true,
		WritebackOperations: []string{"put_object", "delete_object"},
		Config: map[string]any{
			"endpoint":       srv.URL,
			"bucket":         bucket,
			"prefix":         "reports/",
			"region":         "us-east-1",
			"use_path_style": true,
		},
		Secrets: map[string]string{
			"access_key_id":     accessKey,
			"secret_access_key": secretKey,
		},
	})
	if err != nil {
		t.Fatalf("CreateSource native s3 without plugin_slug failed: %v", err)
	}

	// Run 1: multi-page ListObjectsV2 syncs both q1.pdf (page 1) and q2.pdf (page 2).
	run1, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   1,
	})
	if err != nil {
		t.Fatalf("S3 TriggerSync run1: %v", err)
	}
	if run1.Status != "succeeded" || run1.RowsFetched != 2 || run1.RowsUpserted != 2 {
		t.Fatalf("unexpected S3 run1 stats: %+v", run1)
	}
	if listCalls.Load() != 2 {
		t.Fatalf("expected 2 paginated ListObjectsV2 calls, got %d", listCalls.Load())
	}
	if run1.CursorAfter == nil || run1.CursorAfter.Value != "2026-02-02T12:30:00Z" || run1.CursorAfter.OpaqueToken != "" {
		t.Fatalf("expected finalized watermark cursor without opaque token, got %+v", run1.CursorAfter)
	}

	rows, total, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "rustfs-reports",
	})
	if err != nil || total != 2 || len(rows) != 2 {
		t.Fatalf("QueryProjections after S3 run1: total=%d len=%d err=%v", total, len(rows), err)
	}
	for _, r := range rows {
		if r.SourceSystem != "s3:rustfs-reports" || r.SourceETag == "" || r.Payload["bucket"] != bucket {
			t.Fatalf("unexpected S3 projection row: %+v", r)
		}
	}

	// Run 2: incremental sync with no new objects fetches 0 records and upserts 0.
	run2, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run2.RowsFetched != 0 || run2.RowsUpserted != 0 {
		t.Fatalf("expected 0 fetched/upserted on unchanged S3 incremental run2, got run=%+v err=%v", run2, err)
	}

	// Add a newer object q3.pdf -> Run 3 fetches ONLY q3.pdf!
	mu.Lock()
	objects["reports/q3.pdf"] = s3Obj{
		body:         []byte("q3-report-bytes"),
		etag:         "etag-q3-v1",
		lastModified: time.Date(2026, 2, 3, 9, 0, 0, 0, time.UTC),
		contentType:  "application/pdf",
	}
	mu.Unlock()
	run3, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run3.RowsFetched != 1 || run3.RowsUpserted != 1 {
		t.Fatalf("expected 1 new object on S3 incremental run3, got run=%+v err=%v", run3, err)
	}

	// 3. Approval-gated Writeback: put_object (base64) and delete_object.
	apPut := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "put_object")
	putWB, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "s3-put-1",
		Operation:      "put_object",
		ApprovalID:     apPut.ID,
		ActorID:        tk.Owner.User.ID,
		Payload: map[string]any{
			"rel_path":       "summary.txt",
			"content_base64": base64.StdEncoding.EncodeToString([]byte("hello-s3-writeback")),
			"content_type":   "text/plain",
		},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback s3 put_object: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks s3 put_object: %v", err)
	}
	putDone, err := svc.GetWriteback(ctx, tk.Org.ID, putWB.ID)
	if err != nil || putDone.Status != connectors.OutboxStatusSucceeded || putDone.ExternalRef != "reports/summary.txt" {
		t.Fatalf("expected succeeded s3 put_object writeback, got %+v err=%v", putDone, err)
	}
	mu.Lock()
	storedObj, exists := objects["reports/summary.txt"]
	mu.Unlock()
	if !exists || !bytes.Equal(storedObj.body, []byte("hello-s3-writeback")) {
		t.Fatalf("expected S3 object reports/summary.txt to be written, got exists=%v body=%q", exists, string(storedObj.body))
	}

	apDel := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "delete_object")
	delWB, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "s3-del-1",
		Operation:      "delete_object",
		ApprovalID:     apDel.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"rel_path": "summary.txt"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback s3 delete_object: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks s3 delete_object: %v", err)
	}
	delDone, err := svc.GetWriteback(ctx, tk.Org.ID, delWB.ID)
	if err != nil || delDone.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("expected succeeded s3 delete_object writeback, got %+v err=%v", delDone, err)
	}
	mu.Lock()
	_, stillExists := objects["reports/summary.txt"]
	mu.Unlock()
	if stillExists {
		t.Fatalf("expected reports/summary.txt to be deleted from S3 mock")
	}
	if authHeaders.Load() == 0 {
		t.Fatalf("expected SigV4-authenticated S3 requests")
	}
}

func TestWebDAVDriver_NativeRegistration_SSRF_PROPFIND_RecursiveSync_AndWriteback(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "webdav-native-"+uuid.NewString()[:6], "WebDAV Native Space")

	const (
		davUser = "dav-bot"
		davPass = "dav-vault-secret-998877"
	)

	var (
		mu      sync.Mutex
		files   = map[string][]byte{"/dav/root/spec.txt": []byte("spec-v1")}
		dirs    = map[string]bool{"/dav/root/nested": true}
		putETag = `"dav-put-etag-1"`
	)
	files["/dav/root/nested/guide.md"] = []byte("# Guide")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != davUser || p != davPass {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method {
		case "PROPFIND":
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			switch strings.TrimSuffix(r.URL.Path, "/") {
			case "/dav/root":
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/root/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/root/nested/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:getlastmodified>Thu, 05 Feb 2026 08:00:00 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/root/spec.txt</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"dav-spec-1"</d:getetag>
        <d:getcontentlength>7</d:getcontentlength>
        <d:getlastmodified>Thu, 05 Feb 2026 09:00:00 GMT</d:getlastmodified>
        <d:getcontenttype>text/plain</d:getcontenttype>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`))
			case "/dav/root/nested":
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/root/nested/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/root/nested/guide.md</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"dav-guide-1"</d:getetag>
        <d:getcontentlength>7</d:getcontentlength>
        <d:getlastmodified>Thu, 05 Feb 2026 10:00:00 GMT</d:getlastmodified>
        <d:getcontenttype>text/markdown</d:getcontenttype>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`))
			default:
				http.NotFound(w, r)
			}
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			files[r.URL.Path] = body
			mu.Unlock()
			w.Header().Set("ETag", putETag)
			w.WriteHeader(http.StatusCreated)
		case "MKCOL":
			mu.Lock()
			dirs[strings.TrimSuffix(r.URL.Path, "/")] = true
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
		case http.MethodDelete:
			mu.Lock()
			delete(files, r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Strict SSRF & egress validation at CreateSource.
	strictSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		NetsecPolicy: netsec.Policy{},
	})
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dav-imds",
		Name:        "WebDAV IMDS",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config:      map[string]any{"endpoint": "http://169.254.169.254/dav"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for IMDS WebDAV endpoint, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dav-loopback",
		Name:        "WebDAV Loopback",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config:      map[string]any{"endpoint": srv.URL + "/dav"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for loopback WebDAV endpoint, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dav-traversal",
		Name:        "WebDAV Traversal",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config:      map[string]any{"endpoint": "https://dav.example.com", "base_path": "../etc"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal base_path, got %v", err)
	}

	// 2. Native WebDAV registration & recursive PROPFIND sync WITHOUT plugin_slug.
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		NetsecPolicy: netsec.Policy{AllowLoopback: true},
		RetryBase:    10 * time.Millisecond,
		RetryMax:     50 * time.Millisecond,
	})
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "nextcloud-dav",
		Name:                "Nextcloud WebDAV",
		Driver:              extsdk.ConnectorDriverWebDAV,
		SourceTable:         "dav_files",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		SupportsWriteback:   true,
		WritebackOperations: []string{"put_file", "mkdir", "delete_file"},
		Config: map[string]any{
			"endpoint":  srv.URL + "/dav",
			"base_path": "root",
			"recursive": true,
		},
		Secrets: map[string]string{
			"username": davUser,
			"password": davPass,
		},
	})
	if err != nil {
		t.Fatalf("CreateSource native webdav without plugin_slug failed: %v", err)
	}

	// Sync with BatchSize=2 to exercise pagination across 3 entries (nested, nested/guide.md, spec.txt).
	run1, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   2,
	})
	if err != nil {
		t.Fatalf("WebDAV TriggerSync run1: %v", err)
	}
	if run1.Status != "succeeded" || run1.RowsFetched != 3 || run1.RowsUpserted != 3 {
		t.Fatalf("unexpected WebDAV run1 stats: %+v", run1)
	}

	rows, total, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "nextcloud-dav",
	})
	if err != nil || total != 3 || len(rows) != 3 {
		t.Fatalf("QueryProjections after WebDAV run1: total=%d len=%d err=%v", total, len(rows), err)
	}
	foundNested := false
	for _, r := range rows {
		if r.SourceSystem != "webdav:nextcloud-dav" {
			t.Fatalf("unexpected source_system: %q", r.SourceSystem)
		}
		if r.SourcePK == "nested/guide.md" {
			foundNested = true
			if r.SourceETag != "dav-guide-1" || r.Payload["mime_type"] != "text/markdown" {
				t.Fatalf("unexpected nested WebDAV row metadata: %+v", r)
			}
		}
	}
	if !foundNested {
		t.Fatalf("expected recursive sync to discover nested/guide.md, got rows=%+v", rows)
	}

	// Incremental run 2 with unchanged timestamps fetches 0 rows.
	run2, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run2.RowsFetched != 0 || run2.RowsUpserted != 0 {
		t.Fatalf("expected 0 fetched/upserted on unchanged WebDAV incremental run2, got run=%+v err=%v", run2, err)
	}

	// 3. Approval-gated Writeback: mkdir, put_file, delete_file.
	apMkdir := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "mkdir")
	mkdirWB, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "dav-mkdir-1",
		Operation:      "mkdir",
		ApprovalID:     apMkdir.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"path": "exports"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback webdav mkdir: %v", err)
	}
	apPut := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "put_file")
	putWB, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "dav-put-1",
		Operation:      "put_file",
		ApprovalID:     apPut.ID,
		ActorID:        tk.Owner.User.ID,
		Payload: map[string]any{
			"path":         "exports/out.txt",
			"content":      "hello-webdav-writeback",
			"content_type": "text/plain",
		},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback webdav put_file: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks webdav: %v", err)
	}
	mkdirDone, err := svc.GetWriteback(ctx, tk.Org.ID, mkdirWB.ID)
	if err != nil || mkdirDone.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("expected succeeded webdav mkdir writeback, got %+v err=%v", mkdirDone, err)
	}
	putDone, err := svc.GetWriteback(ctx, tk.Org.ID, putWB.ID)
	if err != nil || putDone.Status != connectors.OutboxStatusSucceeded || putDone.ExternalRef != "exports/out.txt" {
		t.Fatalf("expected succeeded webdav put_file writeback, got %+v err=%v", putDone, err)
	}
	mu.Lock()
	putBytes := files["/dav/root/exports/out.txt"]
	dirMade := dirs["/dav/root/exports"]
	mu.Unlock()
	if !dirMade || string(putBytes) != "hello-webdav-writeback" {
		t.Fatalf("expected WebDAV mkdir+put on mock server, got dirMade=%v body=%q", dirMade, string(putBytes))
	}

	apDel := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "delete_file")
	delWB, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "dav-del-1",
		Operation:      "delete_file",
		ApprovalID:     apDel.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"path": "exports/out.txt"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback webdav delete_file: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks webdav delete: %v", err)
	}
	delDone, err := svc.GetWriteback(ctx, tk.Org.ID, delWB.ID)
	if err != nil || delDone.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("expected succeeded webdav delete_file writeback, got %+v err=%v", delDone, err)
	}
	mu.Lock()
	_, stillThere := files["/dav/root/exports/out.txt"]
	mu.Unlock()
	if stillThere {
		t.Fatalf("expected /dav/root/exports/out.txt to be deleted")
	}
}

func TestWebDAVDriver_CrossOriginRedirectBlockedByNetsec(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "webdav-redir-"+uuid.NewString()[:6], "WebDAV Redirect Space")

	// Mock server that redirects PROPFIND to IMDS / another host.
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	}))
	defer redirSrv.Close()

	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{AllowLoopback: true},
	})
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dav-redir",
		Name:        "WebDAV Redirect",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config:      map[string]any{"endpoint": redirSrv.URL + "/dav"},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	if _, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked on WebDAV cross-origin/IMDS redirect, got %v", err)
	}
}

func TestS3AndWebDAVDrivers_EdgeCases_BearerAuth_PathTraversal_UpdateSSRF(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "s3dav-edge-"+uuid.NewString()[:6], "S3 WebDAV Edge Space")

	// 1. S3Driver unit edge cases: missing secrets, path traversal, unsupported writeback op.
	s3Drv := connectors.NewS3Driver(netsec.Policy{AllowLoopback: true})
	s3Src := &connectors.ConnectorSource{
		ID:          uuid.NewString(),
		Slug:        "edge-s3",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config:      map[string]any{"endpoint": "http://127.0.0.1:9999", "bucket": "docs"},
	}
	if _, err := s3Drv.SyncBatch(ctx, s3Src, nil, extsdk.Principal{}, extsdk.SyncBatchRequest{
		ConnectorID: s3Src.ID, SpaceSlug: sp.Slug, SourceTable: "objects", SyncMode: extsdk.SyncModeFullRefresh,
	}); !errors.Is(err, connectors.ErrInvalidInput) || connectors.IsRetryableDriverError(err) {
		t.Fatalf("expected non-retryable ErrInvalidInput when S3 secrets missing, got err=%v retryable=%v", err, connectors.IsRetryableDriverError(err))
	}
	s3Secrets := map[string]string{"access_key_id": "AK", "secret_access_key": "SK"}
	if _, err := s3Drv.Writeback(ctx, s3Src, s3Secrets, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID: "req-1", ConnectorID: s3Src.ID, SpaceSlug: sp.Slug, Operation: "drop_bucket",
	}); !errors.Is(err, connectors.ErrWritebackUnsupported) {
		t.Fatalf("expected ErrWritebackUnsupported for unsupported S3 op, got %v", err)
	}
	if _, err := s3Drv.Writeback(ctx, s3Src, s3Secrets, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID: "req-2", ConnectorID: s3Src.ID, SpaceSlug: sp.Slug, Operation: "put_object",
		Payload: map[string]any{"rel_path": "../../etc/passwd", "content": "nope"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for S3 path traversal, got %v", err)
	}

	// 2. WebDAVDriver Bearer auth + unsupported op + path traversal.
	const bearerTok = "dav-bearer-token-abc123"
	davSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+bearerTok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(http.StatusMultiStatus)
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/readme.md</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"b-etag-1"</d:getetag>
        <d:getcontentlength>5</d:getcontentlength>
        <d:getlastmodified>Thu, 05 Feb 2026 11:00:00 GMT</d:getlastmodified>
        <d:getcontenttype>text/markdown</d:getcontenttype>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`))
	}))
	defer davSrv.Close()

	davDrv := connectors.NewWebDAVDriver(netsec.Policy{AllowLoopback: true})
	davSrc := &connectors.ConnectorSource{
		ID:          uuid.NewString(),
		Slug:        "edge-dav",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config:      map[string]any{"endpoint": davSrv.URL + "/dav"},
	}
	davResp, err := davDrv.SyncBatch(ctx, davSrc, map[string]string{"bearer_token": bearerTok}, extsdk.Principal{}, extsdk.SyncBatchRequest{
		ConnectorID: davSrc.ID, SpaceSlug: sp.Slug, SourceTable: "files", SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil || len(davResp.Records) != 1 || davResp.Records[0].SourcePK != "readme.md" {
		t.Fatalf("expected 1 record with WebDAV bearer auth, got resp=%+v err=%v", davResp, err)
	}
	if _, err := davDrv.Writeback(ctx, davSrc, map[string]string{"bearer_token": bearerTok}, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID: "dav-req-1", ConnectorID: davSrc.ID, SpaceSlug: sp.Slug, Operation: "rename_all",
	}); !errors.Is(err, connectors.ErrWritebackUnsupported) {
		t.Fatalf("expected ErrWritebackUnsupported for unsupported WebDAV op, got %v", err)
	}
	if _, err := davDrv.Writeback(ctx, davSrc, map[string]string{"bearer_token": bearerTok}, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID: "dav-req-2", ConnectorID: davSrc.ID, SpaceSlug: sp.Slug, Operation: "put_file",
		Payload: map[string]any{"path": "../escape.txt", "content": "nope"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for WebDAV path traversal, got %v", err)
	}

	// 3. UpdateSource MUST also re-enforce SSRF policy for both S3 and WebDAV sources.
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{},
	})
	createdS3, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "upd-s3", Name: "Update S3",
		Driver: extsdk.ConnectorDriverS3, SourceTable: "objects",
		Config: map[string]any{"endpoint": "https://s3.us-east-1.amazonaws.com", "bucket": "bkt"},
	})
	if err != nil {
		t.Fatalf("CreateSource upd-s3: %v", err)
	}
	if _, err := svc.UpdateSource(ctx, tk.Org.ID, createdS3.ID, connectors.UpdateSourceInput{
		Config: map[string]any{"endpoint": "http://169.254.169.254", "bucket": "bkt"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected UpdateSource to block IMDS endpoint on S3 source, got %v", err)
	}

	createdDAV, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "upd-dav", Name: "Update DAV",
		Driver: extsdk.ConnectorDriverWebDAV, SourceTable: "files",
		Config: map[string]any{"endpoint": "https://dav.example.com/files"},
	})
	if err != nil {
		t.Fatalf("CreateSource upd-dav: %v", err)
	}
	if _, err := svc.UpdateSource(ctx, tk.Org.ID, createdDAV.ID, connectors.UpdateSourceInput{
		Config: map[string]any{"endpoint": "http://127.0.0.1:8080/dav"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected UpdateSource to block loopback endpoint on WebDAV source, got %v", err)
	}
}

func TestS3PrefixConfinement_BucketCharset_VirtualHostEgress_AndWebDAVIfMatch412(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "s3dav-sec-"+uuid.NewString()[:6], "S3 WebDAV Security Space")

	// 1. S3 writeback prefix confinement: direct "key" MUST NOT escape configured prefix.
	var s3PutKeys []string
	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			s3PutKeys = append(s3PutKeys, r.URL.Path)
			w.Header().Set("ETag", `"ok-etag"`)
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer s3Srv.Close()

	s3Drv := connectors.NewS3Driver(netsec.Policy{AllowLoopback: true})
	scopedS3Src := &connectors.ConnectorSource{
		ID:          uuid.NewString(),
		Slug:        "prefix-s3",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint":       s3Srv.URL,
			"bucket":         "tenant-bucket",
			"prefix":         "reports/",
			"use_path_style": true,
		},
	}
	s3Secrets := map[string]string{"access_key_id": "AK", "secret_access_key": "SK"}

	for _, badKey := range []string{"other-tenant/secret.pdf", "reports_other/secret.pdf", "reports"} {
		if _, err := s3Drv.Writeback(ctx, scopedS3Src, s3Secrets, extsdk.Principal{}, extsdk.WritebackRequest{
			RequestID:   "escape-" + badKey,
			ConnectorID: scopedS3Src.ID,
			SpaceSlug:   sp.Slug,
			Operation:   "put_object",
			Payload:     map[string]any{"key": badKey, "content": "pwn"},
		}); !errors.Is(err, connectors.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for out-of-prefix S3 key %q, got %v", badKey, err)
		}
		if _, err := s3Drv.Writeback(ctx, scopedS3Src, s3Secrets, extsdk.Principal{}, extsdk.WritebackRequest{
			RequestID:   "del-escape-" + badKey,
			ConnectorID: scopedS3Src.ID,
			SpaceSlug:   sp.Slug,
			Operation:   "delete_object",
			Payload:     map[string]any{"key": badKey},
		}); !errors.Is(err, connectors.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for out-of-prefix S3 delete key %q, got %v", badKey, err)
		}
	}
	// In-prefix direct key MUST succeed.
	if resp, err := s3Drv.Writeback(ctx, scopedS3Src, s3Secrets, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "allowed-in-prefix",
		ConnectorID: scopedS3Src.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "put_object",
		Payload:     map[string]any{"key": "reports/inside.txt", "content": "ok"},
	}); err != nil || resp.ExternalRef != "reports/inside.txt" {
		t.Fatalf("expected in-prefix S3 direct key to succeed, got resp=%+v err=%v", resp, err)
	}
	if len(s3PutKeys) != 1 || s3PutKeys[0] != "/tenant-bucket/reports/inside.txt" {
		t.Fatalf("unexpected S3 PUT paths: %v", s3PutKeys)
	}

	// 2. S3 bucket charset & virtual-hosted egress_domains validation.
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{},
	})
	for _, badBucket := range []string{"bad@host", "bad:9000", "bad?q=1", "bad#frag", "BAD_UPPER", "ab", "a..b", "a.-b"} {
		if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "bkt-" + uuid.NewString()[:6], Name: "Bad Bucket",
			Driver: extsdk.ConnectorDriverS3, SourceTable: "objects",
			Config: map[string]any{"endpoint": "https://s3.us-east-1.amazonaws.com", "bucket": badBucket},
		}); !errors.Is(err, connectors.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for invalid S3 bucket %q, got %v", badBucket, err)
		}
	}
	// Virtual-hosted style (use_path_style=false) MUST validate <bucket>.<endpoint-host> against egress_domains.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "vhost-denied", Name: "VHost Denied",
		Driver: extsdk.ConnectorDriverS3, SourceTable: "objects",
		EgressDomains: []string{"s3.us-east-1.amazonaws.com"},
		Config: map[string]any{
			"endpoint":       "https://s3.us-east-1.amazonaws.com",
			"bucket":         "corp-bucket",
			"use_path_style": false,
		},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for virtual-hosted S3 bucket outside egress_domains, got %v", err)
	}
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "vhost-allowed", Name: "VHost Allowed",
		Driver: extsdk.ConnectorDriverS3, SourceTable: "objects",
		EgressDomains: []string{"s3.us-east-1.amazonaws.com", "*.s3.us-east-1.amazonaws.com"},
		Config: map[string]any{
			"endpoint":       "https://s3.us-east-1.amazonaws.com",
			"bucket":         "corp-bucket",
			"use_path_style": false,
		},
	}); err != nil {
		t.Fatalf("expected virtual-hosted S3 source matching wildcard egress_domains to succeed, got %v", err)
	}

	// 3. WebDAV If-Match ETag forwarding on PUT/DELETE + 412 -> ErrStaleETag + malicious PROPFIND name filtering.
	var (
		seenPutIfMatch string
		seenDelIfMatch string
	)
	davSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			seenPutIfMatch = r.Header.Get("If-Match")
			if seenPutIfMatch != `"etag-live-1"` {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			w.Header().Set("ETag", `"etag-live-2"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			seenDelIfMatch = r.Header.Get("If-Match")
			if seenDelIfMatch != `"etag-live-2"` {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case "PROPFIND":
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/good.txt</d:href>
    <d:propstat><d:prop><d:getetag>"e1"</d:getetag><d:getcontentlength>4</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/bad%5Cname.txt</d:href>
    <d:propstat><d:prop><d:getetag>"e2"</d:getetag><d:getcontentlength>4</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer davSrv.Close()

	davDrv := connectors.NewWebDAVDriver(netsec.Policy{AllowLoopback: true})
	davSrc := &connectors.ConnectorSource{
		ID:          uuid.NewString(),
		Slug:        "dav-ifmatch",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config:      map[string]any{"endpoint": davSrv.URL + "/dav"},
	}

	// Stale IfMatchETag on PUT -> HTTP 412 -> ErrStaleETag (non-retryable).
	if _, err := davDrv.Writeback(ctx, davSrc, nil, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "dav-put-stale",
		ConnectorID: davSrc.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "put_file",
		IfMatchETag: "etag-old",
		Payload:     map[string]any{"path": "doc.txt", "content": "v2"},
	}); !errors.Is(err, connectors.ErrStaleETag) || connectors.IsRetryableDriverError(err) {
		t.Fatalf("expected non-retryable ErrStaleETag on WebDAV PUT 412, got err=%v retryable=%v", err, connectors.IsRetryableDriverError(err))
	}
	if seenPutIfMatch != `"etag-old"` {
		t.Fatalf("expected If-Match header \"etag-old\" on WebDAV PUT, got %q", seenPutIfMatch)
	}

	// Matching IfMatchETag on PUT -> succeeds with new ETag.
	putResp, err := davDrv.Writeback(ctx, davSrc, nil, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "dav-put-ok",
		ConnectorID: davSrc.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "put_file",
		IfMatchETag: "etag-live-1",
		Payload:     map[string]any{"path": "doc.txt", "content": "v2"},
	})
	if err != nil || putResp.NewETag != "etag-live-2" {
		t.Fatalf("expected WebDAV PUT with matching If-Match to succeed, got resp=%+v err=%v", putResp, err)
	}

	// Stale IfMatchETag on DELETE -> HTTP 412 -> ErrStaleETag.
	if _, err := davDrv.Writeback(ctx, davSrc, nil, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "dav-del-stale",
		ConnectorID: davSrc.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "delete_file",
		IfMatchETag: "etag-wrong",
		Payload:     map[string]any{"path": "doc.txt"},
	}); !errors.Is(err, connectors.ErrStaleETag) {
		t.Fatalf("expected ErrStaleETag on WebDAV DELETE 412, got %v", err)
	}
	if seenDelIfMatch != `"etag-wrong"` {
		t.Fatalf("expected If-Match header \"etag-wrong\" on WebDAV DELETE, got %q", seenDelIfMatch)
	}

	// Malicious PROPFIND backslash name is skipped while valid good.txt is projected.
	listResp, err := davDrv.SyncBatch(ctx, davSrc, nil, extsdk.Principal{}, extsdk.SyncBatchRequest{
		ConnectorID: davSrc.ID,
		SpaceSlug:   sp.Slug,
		SourceTable: "files",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil || len(listResp.Records) != 1 || listResp.Records[0].SourcePK != "good.txt" {
		t.Fatalf("expected malicious PROPFIND name skipped and only good.txt returned, got resp=%+v err=%v", listResp, err)
	}
}
