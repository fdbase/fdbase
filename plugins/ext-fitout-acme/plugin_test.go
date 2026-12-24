package main

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestAcmeFitoutPlugin_ManifestHTTPAndTool(t *testing.T) {
	p, err := NewAcmeFitoutPlugin(Config{
		Slug:       "acme-fitout",
		Version:    "1.1.0",
		SchemaName: "app_acme_fitout",
		Transport:  "reverse_ws",
		Endpoint:   "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
	})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	if err := p.ManifestV2().Validate(); err != nil {
		t.Fatalf("ManifestV2.Validate: %v", err)
	}

	ctx := context.Background()

	// HTTP GET /ping
	pingRes := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodGet, Path: "/ping"})
	if pingRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /ping, got %d: %s", pingRes.StatusCode, pingRes.Body)
	}

	// HTTP POST /records
	postRes := p.handleHTTP(ctx, wireHTTPInvokeParams{
		Method: http.MethodPost,
		Path:   "/records",
		Body:   json.RawMessage(`{"title":"Q4 Enterprise Deal","stage":"qualified"}`),
	})
	if postRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 on POST /records, got %d: %s", postRes.StatusCode, postRes.Body)
	}

	// Tool acme_fitout_summary sees 1 record.
	invRaw, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "acme_fitout_summary"})
	resRaw, rpcErr := p.dispatch(ctx, methodToolInvoke, invRaw)
	if rpcErr != nil {
		t.Fatalf("tool.invoke failed: %v", rpcErr)
	}
	var tr extsdk.ToolResult
	if err := json.Unmarshal(resRaw, &tr); err != nil {
		t.Fatalf("decode tool result: %v", err)
	}
	if tr.Content != "schema=app_acme_fitout records=1" {
		t.Fatalf("unexpected tool result content: %q", tr.Content)
	}
}
