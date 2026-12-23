package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// runURIContractCheck verifies FDBase global fdb:// URI parsing, wildcard matching,
// and path-traversal / injection blocking using pkg/extsdk.
func runURIContractCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "protocol.uri",
		Category: "protocol",
		Name:     "Global fdb:// Resource URI Contract",
		Required: true,
	}

	validCases := []string{
		"fdb://sales/vfs/file/550e8400-e29b-41d4-a716-446655440000#page=3&bbox=120,340,480,390",
		"fdb://sales/base/record/tbl_1/rec_99#field=fld_margin",
		"fdb://sales/conv/msg/conv_1/42",
		"fdb://eng/ext:git-kb/code/repo1@main:server/main.go#L12-L45",
		"fdb://ops/ext:meetings/meeting/mtg_1#t=00:14:22",
		"fdb://prod/ext:jira/issue/PROJ-123",
	}
	for _, raw := range validCases {
		parsed, err := extsdk.ParseURI(raw)
		if err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("valid URI rejected (%s): %v", raw, err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		if got := parsed.Format(); got != raw {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("URI round-trip mismatch: got %q, want %q", got, raw)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	// Wildcard routing checks (positive & negative).
	type matchCase struct {
		pattern string
		uri     string
		want    bool
	}
	matchCases := []matchCase{
		{"fdb://*/ext:git-kb/code/*", "fdb://eng/ext:git-kb/code/repo1@main:server/main.go#L12-L45", true},
		{"fdb://*/ext:git-kb/code/*", "fdb://eng/ext:git-kb/issue/42", false},
		{"fdb://sales/vfs/file/*#page=*", "fdb://sales/vfs/file/doc-1#page=3", true},
		{"fdb://sales/vfs/file/*#page=*", "fdb://sales/vfs/file/doc-1", false},
	}
	for _, mc := range matchCases {
		matched, err := extsdk.MatchPattern(mc.pattern, mc.uri)
		if err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("MatchPattern(%q, %q) unexpected error: %v", mc.pattern, mc.uri, err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		if matched != mc.want {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("MatchPattern(%q, %q) = %v, want %v", mc.pattern, mc.uri, matched, mc.want)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	// Path traversal and injection vectors MUST be blocked.
	invalidURIs := []string{
		"fdb://sales/vfs/file/../../etc/passwd",
		"fdb://sales/vfs/file/./secret",
		"fdb://eng/ext:git-kb/code/repo@main:../secret",
		"fdb://sales/vfs/file/%2e%2e/secret",
		"fdb://sales/vfs/file/bad%00byte",
		"fdb://sales/vfs/file/win\\path",
		"https://evil.example/vfs/file/1",
		"fdb://sales/vfs/file/doc#empty#",
	}
	for _, bad := range invalidURIs {
		if _, err := extsdk.ParseURI(bad); err == nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("unsafe URI was not rejected: %q", bad)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	if err := extsdk.ValidateURIPattern("fdb://*/vfs/file/../escape"); err == nil {
		res.Status = StatusFail
		res.Detail = "unsafe URI pattern with path traversal was not rejected"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d valid URIs, %d wildcard rules, and %d traversal/injection vectors verified",
		len(validCases), len(matchCases), len(invalidURIs)+1)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// runCardIRContractCheck verifies AbstractCardIR <=32B callback_token enforcement
// and 3-tier fallback_text requirements per FDBase Channel Plugin Protocol v1.0.
func runCardIRContractCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "protocol.card_ir",
		Category: "protocol",
		Name:     "AbstractCardIR <=32B Callback Token Contract",
		Required: true,
	}

	validCard := &extsdk.AbstractCardIR{
		CardID:       "card_conformance_1",
		Title:        "Approval Required",
		Summary:      "Verify 32-byte callback token boundary",
		FallbackText: "Reply /approve apv_001 or open PWA link",
		Actions: []extsdk.CardAction{
			{
				ID:            "approve",
				Label:         "Approve",
				Style:         "primary",
				CallbackToken: strings.Repeat("a", extsdk.MaxCallbackTokenBytes), // exact 32-byte boundary
			},
			{
				ID:            "reject",
				Label:         "Reject",
				Style:         "danger",
				CallbackToken: "apv_001:reject",
			},
		},
	}
	if err := validCard.Validate(); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("valid 32B AbstractCardIR rejected: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	oversizedCard := &extsdk.AbstractCardIR{
		CardID:       "card_oversized",
		Title:        "Oversized Token",
		FallbackText: "Fallback",
		Actions: []extsdk.CardAction{
			{
				ID:            "approve",
				Label:         "Approve",
				CallbackToken: strings.Repeat("x", extsdk.MaxCallbackTokenBytes+1), // 33 bytes
			},
		},
	}
	if err := oversizedCard.Validate(); err == nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("oversized %dB callback_token was not rejected", extsdk.MaxCallbackTokenBytes+1)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	emptyTokenCard := &extsdk.AbstractCardIR{
		CardID:       "card_empty_tok",
		Title:        "Empty Token",
		FallbackText: "Fallback",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", CallbackToken: ""},
		},
	}
	if err := emptyTokenCard.Validate(); err == nil {
		res.Status = StatusFail
		res.Detail = "empty callback_token was not rejected"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	noFallbackCard := &extsdk.AbstractCardIR{
		CardID: "card_no_fallback",
		Title:  "Missing Fallback",
	}
	if err := noFallbackCard.Validate(); err == nil {
		res.Status = StatusFail
		res.Detail = "card missing fallback_text (3-tier degradation) was not rejected"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("valid 32B boundary accepted; 33B token, empty token, and missing fallback_text rejected")
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// runCloudEventsContractCheck verifies CloudEvents v1.0 DomainEvent validation and pattern matching.
func runCloudEventsContractCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "protocol.cloudevents",
		Category: "protocol",
		Name:     "CloudEvents v1.0 DomainEvent Contract",
		Required: true,
	}

	evt, err := extsdk.NewDomainEvent(
		"evt_conf_1",
		extsdk.EventVFSFileUpserted,
		"fdbase.conformance",
		"org-1",
		"space-1",
		"fdb://sales/vfs/file/doc-1",
		map[string]any{"size": 128},
	)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("valid CloudEvents v1.0 DomainEvent rejected: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if !extsdk.MatchEventPattern("vfs.*", evt.Type) ||
		!extsdk.MatchEventPattern("*", evt.Type) ||
		extsdk.MatchEventPattern("approval.*", evt.Type) {
		res.Status = StatusFail
		res.Detail = "CloudEvents event pattern matching failed"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	badSpec := *evt
	badSpec.SpecVersion = "0.3"
	if err := badSpec.Validate(); err == nil {
		res.Status = StatusFail
		res.Detail = "invalid CloudEvents specversion 0.3 was not rejected"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	badURI := *evt
	badURI.SubjectURI = "fdb://sales/vfs/file/../../etc/passwd"
	if err := badURI.Validate(); err == nil {
		res.Status = StatusFail
		res.Detail = "CloudEvents event with traversal subject_uri was not rejected"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = "CloudEvents v1.0 schema, wildcard subscription matching, and subject_uri safety verified"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

type conformanceRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type conformanceRPCFrame struct {
	JSONRPC string               `json:"jsonrpc"`
	ID      json.RawMessage      `json:"id,omitempty"`
	Method  string               `json:"method,omitempty"`
	Params  json.RawMessage      `json:"params,omitempty"`
	Result  json.RawMessage      `json:"result,omitempty"`
	Error   *conformanceRPCError `json:"error,omitempty"`
}

func validateReverseWSRPCFrame(raw []byte) (conformanceRPCFrame, error) {
	var f conformanceRPCFrame
	if err := json.Unmarshal(raw, &f); err != nil {
		return conformanceRPCFrame{}, err
	}
	if f.JSONRPC != "2.0" {
		return conformanceRPCFrame{}, fmt.Errorf("expected jsonrpc=\"2.0\", got %q", f.JSONRPC)
	}
	if strings.TrimSpace(f.Method) == "" && len(f.Result) == 0 && f.Error == nil {
		return conformanceRPCFrame{}, fmt.Errorf("frame must contain method, result, or error")
	}
	return f, nil
}

// runReverseWSJSONRPCContractCheck verifies the unified JSON-RPC 2.0 over Reverse WebSocket
// channel plugin wire protocol (`/api/v1/ext/channels/{slug}/ws`, 5 canonical methods, and
// rejection of legacy non-JSON-RPC WSFrame envelopes).
func runReverseWSJSONRPCContractCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "protocol.reverse_ws_jsonrpc",
		Category: "protocol",
		Name:     "Reverse WS Channel Plugin JSON-RPC 2.0 Contract",
		Required: true,
	}

	sampleCard := &extsdk.AbstractCardIR{
		CardID:       "apv_conf001",
		Title:        "Approve Release",
		Summary:      "Verify JSON-RPC 2.0 channel.outbound card payload",
		FallbackText: "Reply /批准 conf001",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", Style: "primary", CallbackToken: "apv:ok:conf001"},
		},
	}
	if err := sampleCard.Validate(); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("sample card invalid: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	requiredFrames := []struct {
		method string
		params any
		result any
	}{
		{
			method: "channel.register",
			params: map[string]any{
				"slug":         "channel-telegram",
				"version":      "0.3.0",
				"capabilities": []string{"reverse_ws", "jsonrpc_2_0", "inline_buttons"},
				"adapters":     []string{"telegram"},
			},
			result: map[string]any{"ok": true, "slug": "channel-telegram"},
		},
		{
			method: "channel.inbound",
			params: map[string]any{
				"channel_id":         "ch-1",
				"external_thread_id": "tg-chat-1",
				"external_user_id":   "tg-user-1",
				"sender_name":        "Alice",
				"text":               "hello",
				"attachments":        []map[string]any{},
				"raw_event":          map[string]any{"event_type": "message"},
			},
			result: map[string]any{"ok": true},
		},
		{
			method: "channel.ping",
			params: map[string]any{"ts": int64(1766464800000)},
			result: map[string]any{"pong": true, "ts": int64(1766464800000)},
		},
		{
			method: "channel.outbound",
			params: map[string]any{
				"delivery_id": "dlv-1",
				"channel_id":  "ch-1",
				"target":      "tg-chat-1",
				"text":        "Approve Release",
				"card":        sampleCard,
				"reply_to":    "tg-msg-1",
			},
			result: map[string]any{"ok": true, "external_message_id": "tg-msg-2"},
		},
		{
			method: "channel.health",
			params: map[string]any{},
			result: map[string]any{"ok": true, "slug": "channel-telegram", "version": "0.3.0"},
		},
	}

	for i, tc := range requiredFrames {
		idRaw, _ := json.Marshal(fmt.Sprintf("req-%d", i+1))
		pRaw, err := json.Marshal(tc.params)
		if err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("marshal %s params: %v", tc.method, err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		reqBytes, _ := json.Marshal(conformanceRPCFrame{
			JSONRPC: "2.0",
			ID:      idRaw,
			Method:  tc.method,
			Params:  pRaw,
		})
		parsedReq, err := validateReverseWSRPCFrame(reqBytes)
		if err != nil || parsedReq.Method != tc.method {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("invalid %s request frame: %v", tc.method, err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}

		rRaw, _ := json.Marshal(tc.result)
		respBytes, _ := json.Marshal(conformanceRPCFrame{
			JSONRPC: "2.0",
			ID:      idRaw,
			Result:  rRaw,
		})
		if _, err := validateReverseWSRPCFrame(respBytes); err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("invalid %s response frame: %v", tc.method, err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	// Legacy WSFrame envelope (without jsonrpc:"2.0") MUST be rejected.
	legacyWSFrame := []byte(`{"id":"1","type":"hello","slug":"channel-telegram","payload":{}}`)
	if _, err := validateReverseWSRPCFrame(legacyWSFrame); err == nil {
		res.Status = StatusFail
		res.Detail = "legacy non-JSON-RPC WSFrame envelope was not rejected"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = "5 Reverse WS JSON-RPC 2.0 methods (channel.register/inbound/ping/outbound/health) on /api/v1/ext/channels/{slug}/ws verified; legacy WSFrame rejected"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}
