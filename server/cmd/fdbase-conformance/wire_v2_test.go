package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestWireV2ConformanceCLI(t *testing.T) {
	t.Run("json output passes all 9 wire_v2 checks", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), []string{"wire", "--json"}, cliEnv{stdout: &stdout, stderr: &stderr})
		if code != exitPass {
			t.Fatalf("expected exit 0, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
		}
		var rep Report
		if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
			t.Fatalf("decode wire report JSON: %v", err)
		}
		if !rep.Passed || rep.Suite != "wire" || rep.Certification != TierPass {
			t.Fatalf("unexpected wire report status: passed=%v suite=%q cert=%q", rep.Passed, rep.Suite, rep.Certification)
		}
		wantIDs := []string{
			"wire_v2.primitives_catalog",
			"wire_v2.event_emit",
			"wire_v2.trigger_lifecycle",
			"wire_v2.tool_options",
			"wire_v2.host_kv",
			"wire_v2.host_file_inline",
			"wire_v2.host_file_twophase",
			"wire_v2.host_llm_invoke",
			"wire_v2.host_credential_refresh",
		}
		if len(rep.Checks) != len(wantIDs) {
			t.Fatalf("expected %d checks, got %d: %+v", len(wantIDs), len(rep.Checks), rep.Checks)
		}
		gotByID := make(map[string]CheckResult, len(rep.Checks))
		for _, c := range rep.Checks {
			gotByID[c.ID] = c
		}
		for _, id := range wantIDs {
			c, ok := gotByID[id]
			if !ok {
				t.Errorf("missing expected wire_v2 check %q", id)
				continue
			}
			if c.Status != StatusPass {
				t.Errorf("check %q status=%q detail=%q", id, c.Status, c.Detail)
			}
		}
		if gotMethods, ok := rep.Metadata["ecosystem_methods_count"].(float64); !ok || int(gotMethods) != len(extsdk.WireV2EcosystemMethods()) {
			t.Fatalf("unexpected ecosystem_methods_count metadata: %+v", rep.Metadata)
		}
	})

	t.Run("table and markdown output", func(t *testing.T) {
		var tableOut, mdOut, stderr bytes.Buffer
		if code := run(context.Background(), []string{"wire"}, cliEnv{stdout: &tableOut, stderr: &stderr}); code != exitPass {
			t.Fatalf("table wire run failed: code=%d stderr=%s", code, stderr.String())
		}
		if !strings.Contains(tableOut.String(), "FDBase Wire v2 Compatible") || !strings.Contains(tableOut.String(), "wire_v2.host_credential_refresh") {
			t.Fatalf("unexpected table output:\n%s", tableOut.String())
		}

		if code := run(context.Background(), []string{"--md", "wire"}, cliEnv{stdout: &mdOut, stderr: &stderr}); code != exitPass {
			t.Fatalf("markdown wire run failed: code=%d stderr=%s", code, stderr.String())
		}
		if !strings.Contains(mdOut.String(), "# FDBase Conformance Report") || !strings.Contains(mdOut.String(), "`wire_v2.host_file_inline`") {
			t.Fatalf("unexpected markdown output:\n%s", mdOut.String())
		}
	})

	t.Run("global json flag, help, and unexpected positional arg", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		if code := run(context.Background(), []string{"--json", "wire"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitPass {
			t.Fatalf("global --json wire failed: code=%d", code)
		}
		stdout.Reset()
		stderr.Reset()
		if code := run(context.Background(), []string{"wire", "--help"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitPass {
			t.Fatalf("wire --help expected exit 0, got %d", code)
		}
		if code := run(context.Background(), []string{"wire", "extra-arg"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitFail {
			t.Fatalf("wire with unexpected positional arg expected exit 1, got %d", code)
		}
		if code := run(context.Background(), []string{"wire", "--unknown-flag"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitFail {
			t.Fatalf("wire with unknown flag expected exit 1, got %d", code)
		}
	})
}

func TestHostSuiteIncludesWireV2EcosystemContract(t *testing.T) {
	ts := startMockHost(t, defaultMockHostOptions())
	defer ts.Close()

	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"host", "--url", ts.URL, "--token", "fdb_test_token_123", "--json"}, cliEnv{
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: ts.Client(),
	})
	if code != exitPass {
		t.Fatalf("host suite failed: code=%d stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	var rep Report
	if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
		t.Fatalf("decode host report: %v", err)
	}
	found := false
	for _, c := range rep.Checks {
		if c.ID == "protocol.wire_v2_ecosystem" {
			found = true
			if c.Status != StatusPass {
				t.Fatalf("protocol.wire_v2_ecosystem expected pass, got %q: %s", c.Status, c.Detail)
			}
		}
	}
	if !found {
		t.Fatalf("host suite report missing protocol.wire_v2_ecosystem check")
	}
}

func TestWireV2AdversarialNegativeVectors(t *testing.T) {
	tokens := wireV2StandardTokens()
	now := time.Now().UTC().Truncate(time.Second)

	t.Run("event.emit rejects namespace spoofing and recursion storm", func(t *testing.T) {
		emits := []string{"ext.ext-alpha.*"}
		if err := validateWireEventEmitVector("ext-alpha", emits, tokens, extsdk.WireEventEmitParams{
			EventType: "ext.ext-beta.stolen",
			RunToken:  "tok-org1-sp1-all",
		}); err == nil {
			t.Fatal("expected cross-plugin event_type to fail")
		}
		if err := validateWireEventEmitVector("ext-alpha", emits, tokens, extsdk.WireEventEmitParams{
			EventType: "ext.ext-alpha.loop",
			Depth:     extsdk.WireMaxEventDepth,
			RunToken:  "tok-org1-sp1-all",
		}); err == nil {
			t.Fatal("expected depth == WireMaxEventDepth to fail")
		}
	})

	t.Run("host.kv enforces 1 MiB ceiling and tenant/space isolation", func(t *testing.T) {
		h := newConformanceKVHarness(tokens)
		oversized := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("x"), extsdk.WireMaxKVValueBytes+1))
		if _, err := h.set("ext-alpha", extsdk.WireHostKVParams{
			RunToken: "tok-org1-sp1-all",
			Key:      "huge",
			ValueB64: oversized,
		}); err == nil {
			t.Fatal("expected > 1 MiB KV payload to be rejected")
		}
		if _, err := h.set("ext-alpha", extsdk.WireHostKVParams{
			RunToken: "tok-org1-sp1-all",
			Key:      "secret",
			ValueB64: base64.StdEncoding.EncodeToString([]byte("org1-only")),
		}); err != nil {
			t.Fatalf("owner kv.set failed: %v", err)
		}
		got, err := h.get("ext-alpha", extsdk.WireHostKVParams{
			RunToken: "tok-org2-sp1-all",
			Key:      "secret",
		})
		if err != nil || got.Found {
			t.Fatalf("expected org-2 not to see org-1 KV entry; got=%+v err=%v", got, err)
		}
	})

	t.Run("host.file.upload_inline enforces 4 MiB cap and path safety", func(t *testing.T) {
		over4M := base64.StdEncoding.EncodeToString(make([]byte, extsdk.WireMaxInlineFileBytes+1))
		if _, err := validateWireFileInlineVector("ext-alpha", tokens, extsdk.WireHostFileUploadInlineParams{
			RunToken:   "tok-org1-sp1-all",
			Filename:   "huge.bin",
			MimeType:   "application/octet-stream",
			ContentB64: over4M,
		}); err == nil {
			t.Fatal("expected > 4 MiB inline upload to be rejected")
		}
		if _, err := validateWireFileInlineVector("ext-alpha", tokens, extsdk.WireHostFileUploadInlineParams{
			RunToken:   "tok-org1-sp1-all",
			Filename:   "../../etc/shadow",
			MimeType:   "text/plain",
			ContentB64: base64.StdEncoding.EncodeToString([]byte("x")),
		}); err == nil {
			t.Fatal("expected traversal filename to be rejected")
		}
	})

	t.Run("host.llm.invoke rejects missing permission and depth overflow", func(t *testing.T) {
		req := extsdk.WireHostLLMInvokeParams{
			RunToken: "tok-org1-sp1-all",
			Messages: []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}},
		}
		if err := validateWireHostLLMVector([]string{"host:kv"}, tokens, req); err == nil {
			t.Fatal("expected plugin without model:llm permission to be rejected")
		}
		req.Depth = extsdk.WireMaxEventDepth
		if err := validateWireHostLLMVector([]string{"model:llm"}, tokens, req); err == nil {
			t.Fatal("expected depth overflow to be rejected")
		}
	})

	t.Run("host.credential.refresh rejects leaked secrets, empty scopes, and cross-org access", func(t *testing.T) {
		owners := map[string]string{"cred-1": "org-1"}
		if _, _, err := validateWireCredentialRefreshRequest(tokens, owners, extsdk.WireHostCredentialRefreshParams{
			RunToken:     "tok-empty-scopes",
			CredentialID: "cred-1",
		}); err == nil {
			t.Fatal("expected empty-scope run_token to fail-closed")
		}
		if _, _, err := validateWireCredentialRefreshRequest(tokens, owners, extsdk.WireHostCredentialRefreshParams{
			RunToken:     "tok-org2-sp1-all",
			CredentialID: "cred-1",
		}); err == nil {
			t.Fatal("expected cross-org credential refresh to be rejected")
		}
		leaked := `{"access_token":"tok","refresh_token":"secret-rt","expires_at":"` + now.Add(time.Minute).Format(time.RFC3339) + `"}`
		if err := validateWireCredentialRefreshResponse([]byte(leaked), now); err == nil {
			t.Fatal("expected leaked refresh_token to be rejected")
		}
	})
}
