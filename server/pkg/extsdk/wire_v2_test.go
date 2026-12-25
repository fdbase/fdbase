package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestToolSpecAndToolDefinitionEcosystemMetadata(t *testing.T) {
	validEco := []string{
		"",
		extsdk.EcosystemNative,
		extsdk.EcosystemOntology,
		extsdk.EcosystemMCP,
		extsdk.EcosystemOpenAPI,
		extsdk.EcosystemDify,
		extsdk.EcosystemActivepieces,
		extsdk.EcosystemN8N,
		extsdk.EcosystemN8NCommunity,
	}
	for _, eco := range validEco {
		spec := extsdk.ToolSpec{
			Name:        "dify__slack__send_message",
			Description: "Send Slack message",
			RiskLevel:   extsdk.RiskL1,
			Ecosystem:   eco,
			Category:    "messaging",
			CredentialSchema: map[string]any{
				"type": "oauth2",
			},
			DynamicOptions: []string{"channel_id"},
		}
		if err := spec.Validate(); err != nil {
			t.Fatalf("ecosystem %q expected valid, got %v", eco, err)
		}
		raw, err := json.Marshal(spec)
		if err != nil {
			t.Fatalf("marshal ToolSpec: %v", err)
		}
		var decoded extsdk.ToolSpec
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal ToolSpec: %v", err)
		}
		if decoded.Ecosystem != eco || decoded.Category != "messaging" || len(decoded.DynamicOptions) != 1 || decoded.DynamicOptions[0] != "channel_id" {
			t.Fatalf("round-trip mismatch: %+v", decoded)
		}
	}

	if err := (extsdk.ToolSpec{Name: "bad", Ecosystem: "unknown_eco"}).Validate(); err == nil {
		t.Fatal("expected invalid ecosystem to fail validation")
	}
	if err := (extsdk.ToolSpec{Name: "bad", DynamicOptions: []string{"  "}}).Validate(); err == nil {
		t.Fatal("expected blank dynamic_options entry to fail validation")
	}

	// Backward compatibility: legacy ToolDefinition still serializes cleanly without new fields,
	// and preserves new metadata when populated.
	legacy := extsdk.ToolDefinition{Name: "legacy_tool", Description: "old", RiskLevel: extsdk.RiskL0}
	rawLegacy, err := json.Marshal(legacy)
	if err != nil {
		t.Fatalf("marshal legacy ToolDefinition: %v", err)
	}
	if strings.Contains(string(rawLegacy), "ecosystem") || strings.Contains(string(rawLegacy), "credential_schema") {
		t.Fatalf("omitempty broken on legacy ToolDefinition: %s", rawLegacy)
	}

	extended := extsdk.ToolDefinition{
		Name:             "ap__notion__create_page",
		Description:      "Create Notion page",
		RiskLevel:        extsdk.RiskL1,
		Ecosystem:        extsdk.EcosystemActivepieces,
		Category:         "knowledge",
		CredentialSchema: map[string]any{"type": "api_key"},
		DynamicOptions:   []string{"database_id"},
	}
	rawExt, err := json.Marshal(extended)
	if err != nil {
		t.Fatalf("marshal extended ToolDefinition: %v", err)
	}
	var gotExt extsdk.ToolDefinition
	if err := json.Unmarshal(rawExt, &gotExt); err != nil {
		t.Fatalf("unmarshal extended ToolDefinition: %v", err)
	}
	if gotExt.Ecosystem != extsdk.EcosystemActivepieces || gotExt.Category != "knowledge" || len(gotExt.DynamicOptions) != 1 {
		t.Fatalf("ToolDefinition round-trip mismatch: %+v", gotExt)
	}
}

func TestWireV2PayloadRoundTripAndEventNamespaceValidation(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)

	payloads := []any{
		extsdk.WireEventEmitParams{
			EventType: "ext.ext-dify-runtime.webhook_received",
			SpaceID:   "sp-1",
			DedupeKey: "dk-1",
			Payload:   json.RawMessage(`{"hello":"world"}`),
		},
		extsdk.WireTriggerLifecycleParams{
			WorkflowID: "wf-1",
			TriggerID:  "trg-1",
			WebhookURL: "https://host.example/hooks/trg-1",
			Config:     map[string]any{"channel": "general"},
		},
		extsdk.WireTriggerPollParams{
			WorkflowID:  "wf-1",
			TriggerID:   "trg-1",
			CursorState: map[string]any{"since": "2026-01-01T00:00:00Z"},
			MaxEvents:   25,
		},
		extsdk.WireToolOptionsParams{
			ToolName:      "dify__slack__send",
			FieldName:     "channel_id",
			CurrentParams: map[string]any{"team": "eng"},
		},
		extsdk.WireHostKVParams{
			RunToken: "fdrt_v1.test.sig",
			Key:      "cursor",
			ValueB64: "aGVsbG8=",
			TTLSec:   3600,
		},
		extsdk.WireHostFileUploadInlineParams{
			RunToken:   "fdrt_v1.test.sig",
			Filename:   "report.pdf",
			MimeType:   "application/pdf",
			ContentB64: "JVBERi0xLjQ=",
		},
		extsdk.WireHostFilePresignParams{
			RunToken:  "fdrt_v1.test.sig",
			Filename:  "video.mp4",
			MimeType:  "video/mp4",
			SizeBytes: 10 << 20,
		},
		extsdk.WireHostFileCommitParams{
			RunToken: "fdrt_v1.test.sig",
			UploadID: "upl_1234",
		},
		extsdk.WireHostLLMInvokeParams{
			RunToken:  "fdrt_v1.test.sig",
			ModelHint: "fast",
			Messages:  []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}},
			MaxTokens: 256,
		},
		extsdk.WireHostCredentialRefreshParams{
			RunToken:     "fdrt_v1.test.sig",
			CredentialID: "cred-1",
		},
		extsdk.WireHostCredentialRefreshResult{
			CredentialID: "cred-1",
			AccessToken:  "ya29.short",
			TokenType:    "Bearer",
			ExpiresAt:    now.Add(time.Hour),
		},
	}

	for i, p := range payloads {
		raw, err := json.Marshal(p)
		if err != nil {
			t.Fatalf("payload[%d] marshal failed: %v", i, err)
		}
		if len(raw) == 0 || !json.Valid(raw) {
			t.Fatalf("payload[%d] produced invalid json: %s", i, raw)
		}
	}

	// Ensure WireHostCredentialRefreshResult never contains secret fields.
	credRaw, _ := json.Marshal(extsdk.WireHostCredentialRefreshResult{
		CredentialID: "cred-1",
		AccessToken:  "tok",
		TokenType:    "Bearer",
		ExpiresAt:    now,
	})
	if strings.Contains(string(credRaw), "client_secret") || strings.Contains(string(credRaw), "refresh_token") {
		t.Fatalf("credential refresh result must never expose client_secret/refresh_token: %s", credRaw)
	}

	// ValidateWireEventTypeForPlugin positive & negative vectors.
	if err := extsdk.ValidateWireEventTypeForPlugin("ext-dify-runtime", "ext.ext-dify-runtime.slack.message_created"); err != nil {
		t.Fatalf("expected valid event_type, got %v", err)
	}
	for _, bad := range []struct{ slug, ev string }{
		{"ext-dify-runtime", "ext.other-plugin.fired"},
		{"ext-dify-runtime", "approval.decided"},
		{"ext-dify-runtime", "core.auth.user_revoked"},
		{"ext-dify-runtime", "ext.ext-dify-runtime."},
		{"ext-dify-runtime", "ext.ext-dify-runtime.*"},
		{"ext-dify-runtime", "ext.ext-dify-runtime.a..b"},
		{"ext-dify-runtime", "ext.ext-dify-runtime.UPPER"},
		{"BAD_SLUG", "ext.BAD_SLUG.ev"},
	} {
		if err := extsdk.ValidateWireEventTypeForPlugin(bad.slug, bad.ev); err == nil {
			t.Errorf("expected ValidateWireEventTypeForPlugin(%q, %q) to fail", bad.slug, bad.ev)
		}
	}
}
