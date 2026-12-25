package connectors_test

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestMockERPDriver_DefaultDisabledAndExplicitDevFlag(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "mock-gate-"+uuid.NewString()[:6], "Mock Gate Space")

	// 1. Default production service (EnableMockERP == false) MUST reject mock_erp source creation
	//    both without plugin_slug and even if a caller supplies a plugin_slug.
	prodSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		Approvals:  tk.Approvals,
	})
	for _, pluginSlug := range []string{"", "fake-sidecar"} {
		_, err := prodSvc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        "prod-mock-" + pluginSlug,
			Name:        "Prod Mock ERP",
			Driver:      extsdk.ConnectorDriverMockERP,
			PluginSlug:  pluginSlug,
			SourceTable: "customers",
		})
		if !errors.Is(err, connectors.ErrUnsupportedDriver) {
			t.Fatalf("expected ErrUnsupportedDriver for mock_erp (plugin_slug=%q) on default prod service, got %v", pluginSlug, err)
		}
		if !strings.Contains(err.Error(), "FDBASE_CONNECTORS_ENABLE_MOCK_ERP") {
			t.Fatalf("expected error message to mention FDBASE_CONNECTORS_ENABLE_MOCK_ERP, got: %v", err)
		}
	}

	// 2. Explicit dev/test service (EnableMockERP == true) registers MockERPDriver and allows create + sync.
	devSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		Approvals:     tk.Approvals,
		EnableMockERP: true,
	})
	src, err := devSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dev-mock-erp",
		Name:        "Dev Mock ERP",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "customers",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource mock_erp with EnableMockERP=true: %v", err)
	}
	run, err := devSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	})
	if err != nil || run.RowsUpserted != 3 {
		t.Fatalf("TriggerSync on devSvc: run=%+v err=%v", run, err)
	}

	// 3. Even if a mock_erp row already exists in PG17, prodSvc MUST reject TriggerSync fail-closed.
	if _, err := prodSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	}); !errors.Is(err, connectors.ErrUnsupportedDriver) {
		t.Fatalf("expected ErrUnsupportedDriver when prodSvc syncs existing mock_erp row, got %v", err)
	}
}

func TestS3Driver_SSRF_Egress_AndPlaintextSecretProtection(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "s3-sec-"+uuid.NewString()[:6], "S3 Security Space")

	// Strict default production netsec.Policy{} (no loopback, no private LAN).
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{},
	})

	ssrfEndpoints := []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://127.0.0.1:9000",
		"http://localhost:9000",
		"http://10.0.0.5:9000",
		"http://192.168.1.20:9000",
	}
	for i, ep := range ssrfEndpoints {
		_, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        fmt.Sprintf("s3-ssrf-%d", i),
			Name:        "S3 SSRF",
			Driver:      extsdk.ConnectorDriverS3,
			SourceTable: "objects",
			Config: map[string]any{
				"endpoint": ep,
				"bucket":   "assets",
			},
		})
		if !errors.Is(err, connectors.ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for S3 endpoint %q, got %v", ep, err)
		}
	}

	// Egress domain mismatch MUST return ErrEgressDenied.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "s3-egress-deny",
		Name:          "S3 Egress Deny",
		Driver:        extsdk.ConnectorDriverS3,
		SourceTable:   "objects",
		EgressDomains: []string{"*.allowed.example.com"},
		Config: map[string]any{
			"endpoint": "https://s3.other.example.com",
			"bucket":   "assets",
		},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for S3 endpoint outside egress_domains, got %v", err)
	}

	// Plaintext secret_access_key / session_token in config MUST be rejected.
	for _, secretKey := range []string{"secret_access_key", "session_token"} {
		_, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        "s3-plain-" + secretKey,
			Name:        "S3 Plaintext Secret",
			Driver:      extsdk.ConnectorDriverS3,
			SourceTable: "objects",
			Config: map[string]any{
				"endpoint": "https://s3.example.com",
				"bucket":   "assets",
				secretKey:  "should-never-be-in-config",
			},
		})
		if !errors.Is(err, connectors.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for plaintext %q in config, got %v", secretKey, err)
		}
	}

	// Half-configured static credentials MUST fail with ErrInvalidInput.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "s3-half-creds",
		Name:        "S3 Half Creds",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint": "https://s3.example.com",
			"bucket":   "assets",
		},
		Secrets: map[string]string{
			"access_key_id": "AKIA_ONLY",
		},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for half-configured S3 credentials, got %v", err)
	}

	// Prefix traversal MUST fail.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "s3-bad-prefix",
		Name:        "S3 Bad Prefix",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint": "https://s3.example.com",
			"bucket":   "assets",
			"prefix":   "../secret",
		},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal prefix, got %v", err)
	}

	// Invalid S3 bucket names (path injection, URL delimiters, whitespace, control chars) MUST fail.
	invalidBuckets := []string{
		"foo/../admin",
		"foo/bar",
		"foo\\bar",
		"foo@evil.com",
		"foo?bar=1",
		"foo#frag",
		"bad bucket",
		".leadingdot",
		"trailingdot.",
		"ab",
	}
	for i, badBucket := range invalidBuckets {
		_, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        fmt.Sprintf("s3-bad-bucket-%d", i),
			Name:        "S3 Bad Bucket",
			Driver:      extsdk.ConnectorDriverS3,
			SourceTable: "objects",
			Config: map[string]any{
				"endpoint": "https://s3.example.com",
				"bucket":   badBucket,
			},
		})
		if !errors.Is(err, connectors.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for invalid S3 bucket %q, got %v", badBucket, err)
		}
	}

	// Virtual-hosted-style addressing dials <bucket>.<endpoint-host>: egress_domains MUST validate the virtual host!
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "s3-vhost-egress-deny",
		Name:          "S3 VHost Egress Deny",
		Driver:        extsdk.ConnectorDriverS3,
		SourceTable:   "objects",
		EgressDomains: []string{"s3.example.com"},
		Config: map[string]any{
			"endpoint":       "https://s3.example.com",
			"bucket":         "tenant-bucket",
			"use_path_style": false,
		},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for virtual-hosted S3 bucket outside egress_domains, got %v", err)
	}

	// Implicit virtual-hosted addressing on non-"s3." *.amazonaws.com endpoint MUST also validate virtual host!
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "s3-aws-vhost-deny",
		Name:          "S3 AWS VHost Deny",
		Driver:        extsdk.ConnectorDriverS3,
		SourceTable:   "objects",
		EgressDomains: []string{"custom.amazonaws.com"},
		Config: map[string]any{
			"endpoint": "https://custom.amazonaws.com",
			"bucket":   "tenant-bucket",
		},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for implicit virtual-hosted AWS S3 endpoint, got %v", err)
	}

	// Virtual-hosted S3 succeeds when wildcard egress_domains allows <bucket>.s3.example.com.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "s3-vhost-egress-allow",
		Name:          "S3 VHost Egress Allow",
		Driver:        extsdk.ConnectorDriverS3,
		SourceTable:   "objects",
		EgressDomains: []string{"s3.example.com", "*.s3.example.com"},
		Config: map[string]any{
			"endpoint":       "https://s3.example.com",
			"bucket":         "tenant-bucket",
			"use_path_style": false,
		},
	}); err != nil {
		t.Fatalf("expected virtual-hosted S3 source with matching wildcard egress_domains to succeed, got %v", err)
	}

	// Direct runtime driver SSRF check against IMDS.
	drv := connectors.NewS3Driver(netsec.Policy{})
	if _, err := drv.SyncBatch(ctx, &connectors.ConnectorSource{
		Slug:        "runtime-imds",
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint": "http://169.254.169.254",
			"bucket":   "meta",
		},
	}, nil, extsdk.Principal{}, extsdk.SyncBatchRequest{SourceTable: "objects", SyncMode: extsdk.SyncModeFullRefresh}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected runtime S3Driver ErrSSRFBlocked, got %v", err)
	}
}

func TestS3Driver_CreateSyncIncrementalAndWriteback_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	sp := tk.CreateSpace(t, "s3-ops-"+uuid.NewString()[:6], "S3 Ops Space")

	type fakeObj struct {
		key     string
		body    []byte
		etag    string
		modTime time.Time
	}
	var (
		mu          sync.Mutex
		sawSigV4    bool
		putCalls    int
		deleteCalls int
		objects     = map[string]fakeObj{
			"docs/a.txt": {
				key:     "docs/a.txt",
				body:    []byte("alpha"),
				etag:    `"etag-a-1"`,
				modTime: time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC),
			},
			"docs/b.txt": {
				key:     "docs/b.txt",
				body:    []byte("bravo-123"),
				etag:    `"etag-b-1"`,
				modTime: time.Date(2026, 3, 2, 10, 0, 0, 0, time.UTC),
			},
			"docs/c.txt": {
				key:     "docs/c.txt",
				body:    []byte("charlie"),
				etag:    `"etag-c-1"`,
				modTime: time.Date(2026, 3, 3, 10, 0, 0, 0, time.UTC),
			},
		}
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		if strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") && strings.Contains(auth, "AKIA_TEST_KEY/") {
			sawSigV4 = true
		}
		mu.Unlock()

		// Path-style requests: /<bucket> or /<bucket>/<key>
		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		parts := strings.SplitN(trimmed, "/", 2)
		bucket := parts[0]
		key := ""
		if len(parts) == 2 {
			key = parts[1]
		}
		if bucket != "enterprise-data" {
			http.Error(w, "NoSuchBucket", http.StatusNotFound)
			return
		}

		switch r.Method {
		case http.MethodGet:
			if r.URL.Query().Get("list-type") != "2" {
				http.Error(w, "unsupported GET", http.StatusBadRequest)
				return
			}
			prefix := r.URL.Query().Get("prefix")
			token := r.URL.Query().Get("continuation-token")

			mu.Lock()
			allKeys := make([]string, 0, len(objects))
			for k := range objects {
				if strings.HasPrefix(k, prefix) {
					allKeys = append(allKeys, k)
				}
			}
			// Sort lexicographically like S3.
			for i := 0; i < len(allKeys); i++ {
				for j := i + 1; j < len(allKeys); j++ {
					if allKeys[j] < allKeys[i] {
						allKeys[i], allKeys[j] = allKeys[j], allKeys[i]
					}
				}
			}
			start := 0
			if token == "page-2" && len(allKeys) > 2 {
				start = 2
			}
			end := start + 2
			isTruncated := false
			nextToken := ""
			if end < len(allKeys) {
				isTruncated = true
				nextToken = "page-2"
			} else {
				end = len(allKeys)
			}
			var sb strings.Builder
			sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?>`)
			sb.WriteString(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`)
			sb.WriteString(`<Name>` + bucket + `</Name>`)
			sb.WriteString(fmt.Sprintf(`<IsTruncated>%v</IsTruncated>`, isTruncated))
			if nextToken != "" {
				sb.WriteString(`<NextContinuationToken>` + nextToken + `</NextContinuationToken>`)
			}
			for _, k := range allKeys[start:end] {
				obj := objects[k]
				sb.WriteString(`<Contents>`)
				sb.WriteString(`<Key>` + obj.key + `</Key>`)
				sb.WriteString(`<LastModified>` + obj.modTime.UTC().Format(time.RFC3339) + `</LastModified>`)
				sb.WriteString(`<ETag>` + obj.etag + `</ETag>`)
				sb.WriteString(fmt.Sprintf(`<Size>%d</Size>`, len(obj.body)))
				sb.WriteString(`<StorageClass>STANDARD</StorageClass>`)
				sb.WriteString(`</Contents>`)
			}
			sb.WriteString(`</ListBucketResult>`)
			mu.Unlock()

			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(sb.String()))

		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			putCalls++
			objects[key] = fakeObj{
				key:     key,
				body:    body,
				etag:    `"etag-put-1"`,
				modTime: time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC),
			}
			mu.Unlock()
			w.Header().Set("ETag", `"etag-put-1"`)
			w.WriteHeader(http.StatusOK)

		case http.MethodDelete:
			mu.Lock()
			deleteCalls++
			delete(objects, key)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)

		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	svc := setupConnectorsService(t, tk, netsec.Policy{AllowLoopback: true}, nil)

	// 1. CreateSource for s3 WITHOUT plugin_slug.
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "rustfs-docs",
		Name:                "RustFS Docs Bucket",
		Driver:              extsdk.ConnectorDriverS3,
		SourceTable:         "s3_objects",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		CursorColumn:        "last_modified",
		SupportsWriteback:   true,
		WritebackOperations: []string{"put_object", "delete_object"},
		Config: map[string]any{
			"endpoint":       srv.URL,
			"bucket":         "enterprise-data",
			"prefix":         "docs",
			"region":         "us-east-1",
			"use_path_style": true,
			"access_key_id":  "AKIA_TEST_KEY",
		},
		Secrets: map[string]string{
			"secret_access_key": "SUPER_SECRET_S3_KEY_NEVER_LEAK",
		},
	})
	if err != nil {
		t.Fatalf("CreateSource s3: %v", err)
	}
	if !src.HasSecrets {
		t.Fatalf("expected HasSecrets=true on S3 source")
	}

	// Verify UpdateSource without re-passing secrets succeeds (decrypts stored secrets for validation).
	newName := "RustFS Docs Bucket Renamed"
	if _, err := svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{Name: &newName}); err != nil {
		t.Fatalf("UpdateSource s3 without secrets: %v", err)
	}

	// 2. Multi-page TriggerSync (2 pages -> 3 objects).
	run1, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   2,
	})
	if err != nil {
		t.Fatalf("TriggerSync s3 run1: %v", err)
	}
	if run1.Status != "succeeded" || run1.RowsFetched != 3 || run1.RowsUpserted != 3 {
		t.Fatalf("unexpected s3 run1: %+v", run1)
	}
	if run1.CursorAfter == nil || run1.CursorAfter.OpaqueToken != "" || !strings.HasPrefix(run1.CursorAfter.Value, "2026-03-03T10:00:00") {
		t.Fatalf("unexpected s3 cursor after run1: %+v", run1.CursorAfter)
	}
	mu.Lock()
	gotSigV4 := sawSigV4
	mu.Unlock()
	if !gotSigV4 {
		t.Fatalf("expected SigV4 Authorization header on S3 requests")
	}

	// Verify materialized projections & lineage.
	rows, total, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "rustfs-docs",
	})
	if err != nil || total != 3 || len(rows) != 3 {
		t.Fatalf("QueryProjections s3: total=%d len=%d err=%v", total, len(rows), err)
	}
	for _, r := range rows {
		if r.SourceSystem != "s3:rustfs-docs" || r.SourceETag == "" || r.SourceChecksum == "" {
			t.Fatalf("unexpected s3 projection lineage: %+v", r)
		}
	}

	// 3. Idempotent incremental sync -> 0 new rows.
	run2, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run2.RowsFetched != 0 || run2.RowsUpserted != 0 {
		t.Fatalf("expected 0 rows on idempotent s3 incremental run2, got run=%+v err=%v", run2, err)
	}

	// 4. Approval-gated Writeback: put_object -> incremental sync picks up new object -> delete_object.
	apPut := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "put_object")
	wbPut, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		ConnectorID:    src.ID,
		IdempotencyKey: "s3-put-1",
		Operation:      "put_object",
		ApprovalID:     apPut.ID,
		ActorID:        tk.Owner.User.ID,
		Payload: map[string]any{
			"key":            "report.txt",
			"content_base64": base64.StdEncoding.EncodeToString([]byte("hello s3 writeback")),
			"content_type":   "text/plain",
		},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback s3 put_object: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks s3 put: %v", err)
	}
	wbPutDone, err := svc.GetWriteback(ctx, tk.Org.ID, wbPut.ID)
	if err != nil || wbPutDone.Status != connectors.OutboxStatusSucceeded || wbPutDone.ExternalRef != "s3://enterprise-data/docs/report.txt" {
		t.Fatalf("expected succeeded s3 put_object writeback, got %+v err=%v", wbPutDone, err)
	}

	// Incremental sync now fetches the newly written object (LastModified 2026-03-10 > 2026-03-03).
	run3, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run3.RowsFetched != 1 || run3.RowsUpserted != 1 {
		t.Fatalf("expected 1 new object on incremental s3 run3, got run=%+v err=%v", run3, err)
	}

	// Delete writeback.
	apDel := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "delete_object")
	wbDel, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		ConnectorID:    src.ID,
		IdempotencyKey: "s3-del-1",
		Operation:      "delete_object",
		ApprovalID:     apDel.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"key": "report.txt"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback s3 delete_object: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks s3 delete: %v", err)
	}
	wbDelDone, err := svc.GetWriteback(ctx, tk.Org.ID, wbDel.ID)
	if err != nil || wbDelDone.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("expected succeeded s3 delete_object writeback, got %+v err=%v", wbDelDone, err)
	}
	mu.Lock()
	gotPut, gotDel := putCalls, deleteCalls
	mu.Unlock()
	if gotPut != 1 || gotDel != 1 {
		t.Fatalf("expected 1 PUT and 1 DELETE call on S3 server, got put=%d del=%d", gotPut, gotDel)
	}

	// Direct driver check: path traversal and unsupported op rejected non-retryably.
	s3Drv := connectors.NewS3Driver(netsec.Policy{AllowLoopback: true})
	if _, err := s3Drv.Writeback(ctx, src, map[string]string{"secret_access_key": "k"}, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "req-trav",
		ConnectorID: src.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "put_object",
		Payload:     map[string]any{"key": "../escape.txt", "content": "x"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for S3 key traversal, got %v", err)
	}
	if _, err := s3Drv.Writeback(ctx, src, map[string]string{"secret_access_key": "k"}, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "req-unsup",
		ConnectorID: src.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "copy_bucket",
		Payload:     map[string]any{"key": "a.txt"},
	}); !errors.Is(err, connectors.ErrWritebackUnsupported) {
		t.Fatalf("expected ErrWritebackUnsupported for unknown S3 op, got %v", err)
	}
}

func TestWebDAVDriver_SSRF_CrossOriginRedirect_AndPlaintextSecretProtection(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "dav-sec-"+uuid.NewString()[:6], "WebDAV Security Space")

	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{},
	})

	ssrfEndpoints := []string{
		"http://169.254.169.254/dav",
		"http://metadata.google.internal/dav",
		"http://127.0.0.1:8080/dav",
		"http://10.1.2.3/dav",
		"http://192.168.1.50/dav",
	}
	for i, ep := range ssrfEndpoints {
		_, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        fmt.Sprintf("dav-ssrf-%d", i),
			Name:        "DAV SSRF",
			Driver:      extsdk.ConnectorDriverWebDAV,
			SourceTable: "files",
			Config:      map[string]any{"endpoint": ep},
		})
		if !errors.Is(err, connectors.ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for WebDAV endpoint %q, got %v", ep, err)
		}
	}

	// Egress domain mismatch MUST return ErrEgressDenied.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "dav-egress-deny",
		Name:          "DAV Egress Deny",
		Driver:        extsdk.ConnectorDriverWebDAV,
		SourceTable:   "files",
		EgressDomains: []string{"dav.trusted.example.com"},
		Config:        map[string]any{"endpoint": "https://dav.untrusted.example.com/files"},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for WebDAV endpoint outside egress_domains, got %v", err)
	}

	// Plaintext password/basic_password/bearer_token in config MUST be rejected.
	for _, secretKey := range []string{"password", "basic_password", "bearer_token"} {
		_, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        "dav-plain-" + secretKey,
			Name:        "DAV Plaintext Secret",
			Driver:      extsdk.ConnectorDriverWebDAV,
			SourceTable: "files",
			Config: map[string]any{
				"endpoint": "https://dav.example.com/files",
				secretKey:  "should-not-be-plaintext",
			},
		})
		if !errors.Is(err, connectors.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for plaintext %q in WebDAV config, got %v", secretKey, err)
		}
	}

	// Path traversal in base_path MUST fail.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "dav-bad-path",
		Name:        "DAV Bad Path",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config: map[string]any{
			"endpoint":  "https://dav.example.com/files",
			"base_path": "../secrets",
		},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal base_path, got %v", err)
	}

	// Runtime cross-origin redirect to IMDS MUST be blocked with ErrSSRFBlocked.
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	}))
	defer redirSrv.Close()

	drv := connectors.NewWebDAVDriver(netsec.Policy{AllowLoopback: true})
	if _, err := drv.SyncBatch(ctx, &connectors.ConnectorSource{
		Slug:        "dav-redir",
		SourceTable: "files",
		Config:      map[string]any{"endpoint": redirSrv.URL},
	}, nil, extsdk.Principal{}, extsdk.SyncBatchRequest{SourceTable: "files", SyncMode: extsdk.SyncModeFullRefresh}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked on WebDAV redirect to IMDS, got %v", err)
	}
}

func TestWebDAVDriver_CreateSyncRecursiveIncrementalAndWriteback_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	sp := tk.CreateSpace(t, "dav-ops-"+uuid.NewString()[:6], "WebDAV Ops Space")

	var (
		mu          sync.Mutex
		sawAuth     bool
		putPaths    []string
		mkdirPaths  []string
		deletePaths []string
		extraAdded  bool
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer dav-secret-token-xyz" {
			mu.Lock()
			sawAuth = true
			mu.Unlock()
		}

		switch r.Method {
		case "PROPFIND":
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			reqPath := strings.TrimSuffix(r.URL.Path, "/")
			switch reqPath {
			case "/dav/team":
				mu.Lock()
				includeExtra := extraAdded
				mu.Unlock()
				extraXML := ""
				if includeExtra {
					extraXML = `
  <d:response>
    <d:href>/dav/team/notes.md</d:href>
    <d:propstat>
      <d:prop>
        <d:getcontentlength>18</d:getcontentlength>
        <d:getcontenttype>text/markdown</d:getcontenttype>
        <d:getetag>"etag-notes-1"</d:getetag>
        <d:getlastmodified>Tue, 10 Mar 2026 12:00:00 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`
				}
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
    <d:href>/dav/team/readme.txt</d:href>
    <d:propstat>
      <d:prop>
        <d:getcontentlength>12</d:getcontentlength>
        <d:getcontenttype>text/plain</d:getcontenttype>
        <d:getetag>"etag-readme-1"</d:getetag>
        <d:getlastmodified>Sun, 01 Mar 2026 08:00:00 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/team/sub/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:getetag>"etag-sub-1"</d:getetag>
        <d:getlastmodified>Mon, 02 Mar 2026 08:00:00 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>` + extraXML + `
</d:multistatus>`))

			case "/dav/team/sub":
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/team/sub/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/team/sub/spec.pdf</d:href>
    <d:propstat>
      <d:prop>
        <d:getcontentlength>2048</d:getcontentlength>
        <d:getcontenttype>application/pdf</d:getcontenttype>
        <d:getetag>"etag-spec-1"</d:getetag>
        <d:getlastmodified>Tue, 03 Mar 2026 08:00:00 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`))

			default:
				http.Error(w, "Not Found", http.StatusNotFound)
			}

		case http.MethodPut:
			_, _ = io.ReadAll(r.Body)
			mu.Lock()
			putPaths = append(putPaths, r.URL.Path)
			extraAdded = true
			mu.Unlock()
			w.Header().Set("ETag", `"etag-put-dav"`)
			w.WriteHeader(http.StatusCreated)

		case "MKCOL":
			mu.Lock()
			mkdirPaths = append(mkdirPaths, r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)

		case http.MethodDelete:
			mu.Lock()
			deletePaths = append(deletePaths, r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)

		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	svc := setupConnectorsService(t, tk, netsec.Policy{AllowLoopback: true}, nil)

	// 1. CreateSource for webdav WITHOUT plugin_slug.
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "nextcloud-team",
		Name:                "Nextcloud Team Share",
		Driver:              extsdk.ConnectorDriverWebDAV,
		SourceTable:         "dav_files",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		CursorColumn:        "last_modified",
		SupportsWriteback:   true,
		WritebackOperations: []string{"put_file", "mkdir", "delete_file"},
		Config: map[string]any{
			"endpoint":  srv.URL + "/dav",
			"base_path": "team",
			"recursive": true,
		},
		Secrets: map[string]string{
			"bearer_token": "dav-secret-token-xyz",
		},
	})
	if err != nil {
		t.Fatalf("CreateSource webdav: %v", err)
	}

	// 2. Recursive multi-page sync (batch_size=2 across 3 entries: readme.txt, sub, sub/spec.pdf).
	run1, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   2,
	})
	if err != nil {
		t.Fatalf("TriggerSync webdav run1: %v", err)
	}
	if run1.Status != "succeeded" || run1.RowsFetched != 3 || run1.RowsUpserted != 3 {
		t.Fatalf("unexpected webdav run1: %+v", run1)
	}
	if run1.CursorAfter == nil || run1.CursorAfter.OpaqueToken != "" || !strings.HasPrefix(run1.CursorAfter.Value, "2026-03-03T08:00:00") {
		t.Fatalf("unexpected webdav cursor after run1: %+v", run1.CursorAfter)
	}
	mu.Lock()
	gotAuth := sawAuth
	mu.Unlock()
	if !gotAuth {
		t.Fatalf("expected Bearer Authorization header on WebDAV requests")
	}

	rows, total, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "nextcloud-team",
	})
	if err != nil || total != 3 || len(rows) != 3 {
		t.Fatalf("QueryProjections webdav: total=%d len=%d err=%v", total, len(rows), err)
	}
	for _, r := range rows {
		if r.SourceSystem != "webdav:nextcloud-team" || r.SourceETag == "" || r.SourceChecksum == "" {
			t.Fatalf("unexpected webdav projection lineage: %+v", r)
		}
	}

	// 3. Idempotent incremental sync -> 0 new rows.
	run2, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run2.RowsFetched != 0 || run2.RowsUpserted != 0 {
		t.Fatalf("expected 0 rows on idempotent webdav run2, got run=%+v err=%v", run2, err)
	}

	// 4. Approval-gated Writebacks: put_file, mkdir, delete_file.
	apPut := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "put_file")
	wbPut, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		ConnectorID:    src.ID,
		IdempotencyKey: "dav-put-1",
		Operation:      "put_file",
		ApprovalID:     apPut.ID,
		ActorID:        tk.Owner.User.ID,
		Payload: map[string]any{
			"path":         "notes.md",
			"content":      "# Hello WebDAV\n",
			"content_type": "text/markdown",
		},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback webdav put_file: %v", err)
	}
	apMkdir := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "mkdir")
	wbMkdir, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		ConnectorID:    src.ID,
		IdempotencyKey: "dav-mkdir-1",
		Operation:      "mkdir",
		ApprovalID:     apMkdir.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"path": "archive"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback webdav mkdir: %v", err)
	}
	apDel := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "delete_file")
	wbDel, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		ConnectorID:    src.ID,
		IdempotencyKey: "dav-del-1",
		Operation:      "delete_file",
		ApprovalID:     apDel.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"path": "notes.md"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback webdav delete_file: %v", err)
	}

	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks webdav: %v", err)
	}
	for _, id := range []string{wbPut.ID, wbMkdir.ID, wbDel.ID} {
		item, err := svc.GetWriteback(ctx, tk.Org.ID, id)
		if err != nil || item.Status != connectors.OutboxStatusSucceeded {
			t.Fatalf("expected succeeded webdav writeback %s, got %+v err=%v", id, item, err)
		}
	}

	// Incremental sync picks up the newly added notes.md (2026-03-10 > 2026-03-03).
	run3, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil || run3.RowsFetched != 1 || run3.RowsUpserted != 1 {
		t.Fatalf("expected 1 new entry on incremental webdav run3, got run=%+v err=%v", run3, err)
	}

	mu.Lock()
	gotPuts, gotMkdirs, gotDels := len(putPaths), len(mkdirPaths), len(deletePaths)
	mu.Unlock()
	if gotPuts != 1 || gotMkdirs != 1 || gotDels != 1 {
		t.Fatalf("expected 1 PUT, 1 MKCOL, 1 DELETE on WebDAV server, got put=%d mkdir=%d del=%d", gotPuts, gotMkdirs, gotDels)
	}

	// Direct driver check: path traversal and unsupported op rejected.
	davDrv := connectors.NewWebDAVDriver(netsec.Policy{AllowLoopback: true})
	if _, err := davDrv.Writeback(ctx, src, map[string]string{"bearer_token": "tok"}, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "dav-trav",
		ConnectorID: src.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "put_file",
		Payload:     map[string]any{"path": "../../etc/passwd", "content": "nope"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for WebDAV path traversal, got %v", err)
	}
	if _, err := davDrv.Writeback(ctx, src, map[string]string{"bearer_token": "tok"}, extsdk.Principal{}, extsdk.WritebackRequest{
		RequestID:   "dav-unsup",
		ConnectorID: src.ID,
		SpaceSlug:   sp.Slug,
		Operation:   "move_tree",
		Payload:     map[string]any{"path": "notes.md"},
	}); !errors.Is(err, connectors.ErrWritebackUnsupported) {
		t.Fatalf("expected ErrWritebackUnsupported for unknown WebDAV op, got %v", err)
	}
}

func TestS3Driver_SubsecondIncrementalWatermark_NotSkipped(t *testing.T) {
	ctx := context.Background()

	// Serve one object at 10:00:00.000Z and one at 10:00:00.500Z in the same second.
	// With naive RFC3339Nano lexical comparison, "...10:00:00.5Z" <= "...10:00:00Z" ('.' < 'Z')
	// would wrongly drop the sub-second update!
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>subsec-bucket</Name>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>a-zero.txt</Key>
    <LastModified>2026-03-01T10:00:00Z</LastModified>
    <ETag>"etag-0"</ETag>
    <Size>5</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
  <Contents>
    <Key>b-half.txt</Key>
    <LastModified>2026-03-01T10:00:00.5Z</LastModified>
    <ETag>"etag-5"</ETag>
    <Size>6</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
</ListBucketResult>`))
	}))
	defer srv.Close()

	drv := connectors.NewS3Driver(netsec.Policy{AllowLoopback: true})
	src := &connectors.ConnectorSource{
		Slug:         "subsec-s3",
		SourceTable:  "objects",
		CursorColumn: "last_modified",
		Config: map[string]any{
			"endpoint":       srv.URL,
			"bucket":         "subsec-bucket",
			"use_path_style": true,
		},
	}

	// Cursor watermark is the whole-second RFC3339 string without fractional digits.
	resp, err := drv.SyncBatch(ctx, src, nil, extsdk.Principal{}, extsdk.SyncBatchRequest{
		ConnectorID: "conn-subsec",
		SpaceSlug:   "sp-subsec",
		SourceTable: "objects",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		Cursor: &extsdk.SyncCursor{
			Column: "last_modified",
			Value:  "2026-03-01T10:00:00Z",
		},
	})
	if err != nil {
		t.Fatalf("SyncBatch subsec S3: %v", err)
	}
	if len(resp.Records) != 1 || resp.Records[0].SourcePK != "b-half.txt" {
		t.Fatalf("expected only b-half.txt (.5Z > .0Z), got %+v", resp.Records)
	}
	if resp.NextCursor == nil || resp.NextCursor.Value != "2026-03-01T10:00:00.500000000Z" {
		t.Fatalf("expected NextCursor fixed-width 2026-03-01T10:00:00.500000000Z, got %+v", resp.NextCursor)
	}

	// Second incremental pass with the returned watermark MUST skip both objects (0 records).
	resp2, err := drv.SyncBatch(ctx, src, nil, extsdk.Principal{}, extsdk.SyncBatchRequest{
		ConnectorID: "conn-subsec",
		SpaceSlug:   "sp-subsec",
		SourceTable: "objects",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		Cursor:      resp.NextCursor,
	})
	if err != nil {
		t.Fatalf("SyncBatch subsec S3 pass 2: %v", err)
	}
	if len(resp2.Records) != 0 {
		t.Fatalf("expected 0 records on second incremental pass, got %+v", resp2.Records)
	}
}
