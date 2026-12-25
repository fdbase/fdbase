package workflowexec

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestQueryExternalDifyKB_SuccessAndPayloadContract(t *testing.T) {
	const secretKey = "dify-ext-secret-99887766"

	var gotPath, gotAuth string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"records": [
				{
					"content": "Refunds are processed within 5 business days.",
					"score": 0.91,
					"title": "Refund Policy",
					"metadata": { "source": "handbook.md" }
				}
			]
		}`))
	}))
	defer srv.Close()

	res, err := QueryExternalDifyKB(context.Background(), ExternalDifyKBRequest{
		Endpoint:    srv.URL,
		APIKey:      secretKey,
		KnowledgeID: "kb-finance",
		Query:       "refund SLA",
		RetrievalSetting: &ExternalDifyRetrievalSetting{
			TopK:           3,
			ScoreThreshold: 0.6,
		},
		AllowPrivate: true,
	})
	if err != nil {
		t.Fatalf("QueryExternalDifyKB failed: %v", err)
	}
	if gotPath != "/retrieval" {
		t.Fatalf("expected /retrieval path, got %q", gotPath)
	}
	if gotAuth != "Bearer "+secretKey {
		t.Fatalf("expected Bearer auth header, got %q", gotAuth)
	}
	if gotBody["knowledge_id"] != "kb-finance" || gotBody["query"] != "refund SLA" {
		t.Fatalf("unexpected request body: %+v", gotBody)
	}
	if len(res.Records) != 1 || res.Records[0].Title != "Refund Policy" || res.Records[0].Score != 0.91 {
		t.Fatalf("unexpected retrieval records: %+v", res.Records)
	}
}

func TestQueryExternalDifyKB_SSRFBlockedAndBearerRedacted(t *testing.T) {
	// 1. SSRF block on loopback / IMDS when AllowPrivate is false (default).
	for _, blockedURL := range []string{
		"http://127.0.0.1:8080",
		"http://169.254.169.254/latest/meta-data",
		"http://localhost:9000",
	} {
		_, err := QueryExternalDifyKB(context.Background(), ExternalDifyKBRequest{
			Endpoint:     blockedURL,
			APIKey:       "sk-ssrf-test-1234",
			KnowledgeID:  "kb-1",
			Query:        "test",
			AllowPrivate: false,
		})
		if err == nil {
			t.Fatalf("SECURITY: SSRF URL %q was NOT blocked by QueryExternalDifyKB", blockedURL)
		}
	}

	// 2. Bearer token redaction when remote echoes token in error body.
	const secretKey = "sk-never-leak-token-abc123"
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error_code":1002,"error_msg":"Invalid token ` + secretKey + `"}`))
	}))
	defer errSrv.Close()

	_, err := QueryExternalDifyKB(context.Background(), ExternalDifyKBRequest{
		Endpoint:     errSrv.URL + "/retrieval",
		APIKey:       secretKey,
		KnowledgeID:  "kb-1",
		Query:        "test",
		AllowPrivate: true,
	})
	if err == nil {
		t.Fatal("expected error on 403 remote response")
	}
	if strings.Contains(err.Error(), secretKey) {
		t.Fatalf("SECURITY: error leaked plaintext API key: %v", err)
	}
	if !strings.Contains(err.Error(), "error_code=1002") || !strings.Contains(err.Error(), "[REDACTED]") {
		t.Fatalf("expected redacted Dify error_code=1002, got: %v", err)
	}

	// 3. Response size cap protection (> 2 MiB rejected).
	bigSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"records":[{"content":"` + strings.Repeat("a", maxExternalDifyKBResponseSize+64) + `"}]}`))
	}))
	defer bigSrv.Close()

	_, err = QueryExternalDifyKB(context.Background(), ExternalDifyKBRequest{
		Endpoint:     bigSrv.URL,
		APIKey:       secretKey,
		KnowledgeID:  "kb-1",
		Query:        "big",
		AllowPrivate: true,
	})
	if err == nil || !strings.Contains(err.Error(), "exceeds maximum allowed size") {
		t.Fatalf("expected oversized response error, got %v", err)
	}
}
