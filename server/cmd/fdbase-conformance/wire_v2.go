package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	wireV2MaxPresignFileBytes = int64(100 << 20) // 100 MiB presign ceiling
	wireV2MaxLLMMaxTokensCap  = 32768
	wireV2MaxKVKeyLen         = 384
	wireV2MaxKVScopeKeyLen    = 128
)

// wireV2TokenClaims models the verified RunToken identity & policy claims used by conformance vectors.
type wireV2TokenClaims struct {
	RunID   string
	OrgID   string
	UserID  string
	SpaceID string
	Scopes  []string
	Depth   int
}

func runWireCommand(args []string, globalJSON, globalMD bool, env cliEnv) int {
	fs := flag.NewFlagSet("wire", flag.ContinueOnError)
	fs.SetOutput(env.stderr)

	var jsonOut, mdOut bool
	fs.BoolVar(&jsonOut, "json", globalJSON, "Emit machine-readable JSON conformance report")
	fs.BoolVar(&mdOut, "markdown", globalMD, "Emit Markdown certification report")
	fs.BoolVar(&mdOut, "md", globalMD, "Alias for --markdown")

	normalizedArgs := reorderFlagsFirst(args, nil)
	if err := fs.Parse(normalizedArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitPass
		}
		return exitFail
	}
	if globalJSON {
		jsonOut = true
	}
	if globalMD {
		mdOut = true
	}
	if fs.NArg() != 0 {
		fmt.Fprintln(env.stderr, "error: wire takes no positional arguments: fdbase-conformance wire [--json|--markdown]")
		return exitFail
	}

	rep := runWireV2Suite()
	return emitReport(env, rep, jsonOut, mdOut)
}

func runWireV2Suite() *Report {
	started := time.Now()
	rep := newReport("wire", "FDBase Wire v2 Ecosystem & Host-RPC", "fdbase.wire/v2")
	methods := extsdk.WireV2EcosystemMethods()
	rep.Metadata["protocol_version"] = "fdbase.wire/v2"
	rep.Metadata["ecosystem_methods_count"] = len(methods)
	rep.Metadata["ecosystem_methods"] = methods

	rep.addCheck(runWireV2PrimitivesCatalogCheck())
	rep.addCheck(runWireV2EventEmitCheck())
	rep.addCheck(runWireV2TriggerLifecycleCheck())
	rep.addCheck(runWireV2ToolOptionsCheck())
	rep.addCheck(runWireV2HostKVCheck())
	rep.addCheck(runWireV2HostFileInlineCheck())
	rep.addCheck(runWireV2HostFileTwoPhaseCheck())
	rep.addCheck(runWireV2HostLLMInvokeCheck())
	rep.addCheck(runWireV2HostCredentialRefreshCheck())

	finalizeWireV2Report(rep, started)
	return rep
}

func finalizeWireV2Report(rep *Report, started time.Time) {
	rep.DurationMS = time.Since(started).Milliseconds()
	rep.computeSummary()
	if rep.Summary.Failed == 0 {
		rep.Passed = true
		rep.Certification = TierPass
		rep.Badge = "FDBase Wire v2 Compatible"
	} else {
		rep.Passed = false
		rep.Certification = TierFail
		rep.Badge = "Not Certified (Failed)"
	}
}

// runWireV2EcosystemContractCheck executes the full offline Wire v2 ecosystem & Host-RPC
// conformance vector suite and summarizes it as a single required protocol check for `host`.
func runWireV2EcosystemContractCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "protocol.wire_v2_ecosystem",
		Category: "protocol",
		Name:     "Wire v2 Ecosystem & Host-RPC Primitives Contract",
		Required: true,
	}
	sub := runWireV2Suite()
	if !sub.Passed {
		for _, c := range sub.Checks {
			if c.Status == StatusFail {
				return failContractCheck(res, start, "%s failed: %s", c.ID, c.Detail)
			}
		}
		return failContractCheck(res, start, "wire v2 ecosystem suite failed")
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("all %d Wire v2 checks passed (%d primitives + security/tenant/size negative vectors verified)",
		sub.Summary.Passed, len(extsdk.WireV2EcosystemMethods()))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func wireV2HasScope(scopes []string, required string) bool {
	if required == "" {
		return true
	}
	if len(scopes) == 0 {
		return false
	}
	for _, s := range scopes {
		s = strings.TrimSpace(s)
		if s == "*" || s == required {
			return true
		}
		if strings.HasSuffix(s, ":*") && strings.HasPrefix(required, s[:len(s)-1]) {
			return true
		}
	}
	return false
}

func wireV2VerifyTokenScope(tokens map[string]wireV2TokenClaims, runToken, reqSpaceID, requiredScope string) (wireV2TokenClaims, string, error) {
	tok := strings.TrimSpace(runToken)
	if tok == "" {
		return wireV2TokenClaims{}, "", errors.New("run_token is required")
	}
	claims, ok := tokens[tok]
	if !ok {
		return wireV2TokenClaims{}, "", errors.New("invalid run_token")
	}
	claims.OrgID = strings.TrimSpace(claims.OrgID)
	claims.SpaceID = strings.TrimSpace(claims.SpaceID)
	if claims.OrgID == "" {
		return wireV2TokenClaims{}, "", errors.New("run_token missing org_id")
	}
	if !wireV2HasScope(claims.Scopes, requiredScope) {
		return wireV2TokenClaims{}, "", fmt.Errorf("run_token lacks required scope %q", requiredScope)
	}
	reqSpace := strings.TrimSpace(reqSpaceID)
	if reqSpace != "" && claims.SpaceID != "" && reqSpace != claims.SpaceID {
		return wireV2TokenClaims{}, "", errors.New("space_id does not match run_token scope")
	}
	effSpace := claims.SpaceID
	if effSpace == "" {
		effSpace = reqSpace
	}
	return claims, effSpace, nil
}

func wireV2StandardTokens() map[string]wireV2TokenClaims {
	return map[string]wireV2TokenClaims{
		"tok-org1-sp1-all": {
			RunID:   "run-1",
			OrgID:   "org-1",
			UserID:  "user-1",
			SpaceID: "space-1",
			Scopes:  []string{"host:*", "event:emit"},
		},
		"tok-org1-sp2-all": {
			RunID:   "run-2",
			OrgID:   "org-1",
			UserID:  "user-1",
			SpaceID: "space-2",
			Scopes:  []string{"host:*", "event:emit"},
		},
		"tok-org2-sp1-all": {
			RunID:   "run-3",
			OrgID:   "org-2",
			UserID:  "user-2",
			SpaceID: "space-1",
			Scopes:  []string{"host:*", "event:emit"},
		},
		"tok-kv-only": {
			RunID:   "run-4",
			OrgID:   "org-1",
			UserID:  "user-1",
			SpaceID: "space-1",
			Scopes:  []string{"host:kv"},
		},
		"tok-deep": {
			RunID:   "run-5",
			OrgID:   "org-1",
			UserID:  "user-1",
			SpaceID: "space-1",
			Scopes:  []string{"*"},
			Depth:   extsdk.WireMaxEventDepth,
		},
		"tok-no-org": {
			RunID:   "run-6",
			OrgID:   "",
			SpaceID: "space-1",
			Scopes:  []string{"*"},
		},
		"tok-empty-scopes": {
			RunID:   "run-7",
			OrgID:   "org-1",
			UserID:  "user-1",
			SpaceID: "space-1",
			Scopes:  nil,
		},
		"tok-org1-no-space": {
			RunID:   "run-8",
			OrgID:   "org-1",
			UserID:  "user-1",
			SpaceID: "",
			Scopes:  []string{"host:*", "event:emit"},
		},
	}
}

// --- Check 1: Canonical 13-Method Catalog & JSON-RPC 2.0 Frame Invariants ---

func runWireV2PrimitivesCatalogCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.primitives_catalog",
		Category: "wire_v2",
		Name:     "Wire v2 Canonical 13-Primitive Catalog & JSON-RPC 2.0 Framing",
		Required: true,
	}

	expected := []string{
		extsdk.WireMethodEventEmit,
		extsdk.WireMethodTriggerEnable,
		extsdk.WireMethodTriggerDisable,
		extsdk.WireMethodTriggerPoll,
		extsdk.WireMethodToolOptions,
		extsdk.WireMethodHostKVGet,
		extsdk.WireMethodHostKVSet,
		extsdk.WireMethodHostKVDelete,
		extsdk.WireMethodHostFileUploadInline,
		extsdk.WireMethodHostFilePresignUpload,
		extsdk.WireMethodHostFileCommit,
		extsdk.WireMethodHostLLMInvoke,
		extsdk.WireMethodHostCredentialRefresh,
	}
	got := extsdk.WireV2EcosystemMethods()
	if len(got) != len(expected) {
		return failContractCheck(res, start, "WireV2EcosystemMethods() returned %d methods, want %d", len(got), len(expected))
	}
	seen := make(map[string]bool, len(got))
	for _, m := range got {
		if seen[m] {
			return failContractCheck(res, start, "duplicate method %q in WireV2EcosystemMethods()", m)
		}
		seen[m] = true
	}
	for _, want := range expected {
		if !seen[want] {
			return failContractCheck(res, start, "WireV2EcosystemMethods() missing required primitive %q", want)
		}
	}

	// Verify JSON-RPC 2.0 request/response envelope round-trip for every canonical primitive.
	for i, method := range expected {
		idRaw, _ := json.Marshal(i + 1)
		reqBytes, err := json.Marshal(conformanceRPCFrame{
			JSONRPC: "2.0",
			ID:      idRaw,
			Method:  method,
			Params:  json.RawMessage(`{}`),
		})
		if err != nil {
			return failContractCheck(res, start, "marshal request frame for %s: %v", method, err)
		}
		parsedReq, err := validateReverseWSRPCFrame(reqBytes)
		if err != nil || parsedReq.Method != method {
			return failContractCheck(res, start, "validate request frame for %s failed: %v", method, err)
		}
		respBytes, err := json.Marshal(conformanceRPCFrame{
			JSONRPC: "2.0",
			ID:      idRaw,
			Result:  json.RawMessage(`{"ok":true}`),
		})
		if err != nil {
			return failContractCheck(res, start, "marshal response frame for %s: %v", method, err)
		}
		if _, err := validateReverseWSRPCFrame(respBytes); err != nil {
			return failContractCheck(res, start, "validate response frame for %s failed: %v", method, err)
		}
	}

	// Negative frame vectors MUST be rejected.
	badFrames := []string{
		`{"id":1,"method":"event.emit","params":{}}`,
		`{"jsonrpc":"1.0","id":1,"method":"event.emit","params":{}}`,
		`{"jsonrpc":"2.0","id":1}`,
		`{not-json`,
	}
	for _, raw := range badFrames {
		if _, err := validateReverseWSRPCFrame([]byte(raw)); err == nil {
			return failContractCheck(res, start, "malformed wire frame was not rejected: %s", raw)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d canonical Wire v2 primitives and %d negative JSON-RPC 2.0 frame vectors verified", len(expected), len(badFrames))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 2: event.emit ---

func validateWireEventEmitVector(slug string, declaredEmits []string, tokens map[string]wireV2TokenClaims, p extsdk.WireEventEmitParams) error {
	if err := extsdk.ValidateWireEventTypeForPlugin(slug, p.EventType); err != nil {
		return err
	}
	if len(declaredEmits) > 0 {
		allowed := false
		for _, pat := range declaredEmits {
			if extsdk.MatchEventPattern(strings.TrimSpace(pat), p.EventType) {
				allowed = true
				break
			}
		}
		if !allowed {
			return fmt.Errorf("event_type %q is not declared in manifest events.emits", p.EventType)
		}
	}
	if p.Depth < 0 || p.Depth >= extsdk.WireMaxEventDepth {
		return fmt.Errorf("event depth %d exceeds max_depth %d", p.Depth, extsdk.WireMaxEventDepth)
	}
	if len(p.Payload) > 0 && !json.Valid(p.Payload) {
		return errors.New("event payload must be valid JSON")
	}
	if uri := strings.TrimSpace(p.SubjectURI); uri != "" {
		if _, err := extsdk.ParseURI(uri); err != nil {
			return fmt.Errorf("invalid subject_uri: %w", err)
		}
	}
	if strings.TrimSpace(p.RunToken) != "" {
		claims, _, err := wireV2VerifyTokenScope(tokens, p.RunToken, p.SpaceID, "event:emit")
		if err != nil {
			return err
		}
		if org := strings.TrimSpace(p.OrgID); org != "" && org != claims.OrgID {
			return errors.New("org_id does not match run_token")
		}
		effDepth := p.Depth
		if claims.Depth > effDepth {
			effDepth = claims.Depth
		}
		if effDepth >= extsdk.WireMaxEventDepth {
			return fmt.Errorf("effective depth %d exceeds max_depth %d", effDepth, extsdk.WireMaxEventDepth)
		}
	}
	return nil
}

func runWireV2EventEmitCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.event_emit",
		Category: "wire_v2",
		Name:     "event.emit Namespace, Manifest Policy, Depth & Tenant Isolation",
		Required: true,
	}

	const slug = "ext-dify-runtime"
	emits := []string{"ext.ext-dify-runtime.webhook_received", "ext.ext-dify-runtime.slack.*"}
	tokens := wireV2StandardTokens()

	// Positive vectors (depth 0..WireMaxEventDepth-1 + valid subject_uri + token scope).
	positives := []extsdk.WireEventEmitParams{
		{
			EventType:  "ext.ext-dify-runtime.webhook_received",
			OrgID:      "org-1",
			SpaceID:    "space-1",
			SubjectURI: "fdb://space-1/ext:ext-dify-runtime/hook/hk-1",
			DedupeKey:  "dk-1",
			Depth:      0,
			Payload:    json.RawMessage(`{"channel":"general"}`),
			RunToken:   "tok-org1-sp1-all",
		},
		{
			EventType: "ext.ext-dify-runtime.slack.message_created",
			Depth:     extsdk.WireMaxEventDepth - 1,
			Payload:   json.RawMessage(`{"id":"msg-1"}`),
			RunToken:  "tok-org1-sp1-all",
		},
	}
	for i, p := range positives {
		if err := validateWireEventEmitVector(slug, emits, tokens, p); err != nil {
			return failContractCheck(res, start, "valid event.emit vector[%d] rejected: %v", i, err)
		}
		raw, err := json.Marshal(p)
		if err != nil {
			return failContractCheck(res, start, "marshal event.emit vector[%d]: %v", i, err)
		}
		var roundTrip extsdk.WireEventEmitParams
		if err := json.Unmarshal(raw, &roundTrip); err != nil || roundTrip.EventType != p.EventType {
			return failContractCheck(res, start, "round-trip event.emit vector[%d] failed", i)
		}
	}
	ackRaw, _ := json.Marshal(extsdk.WireEventEmitResult{
		Accepted:  true,
		EventID:   "evt_conf_01",
		EventType: positives[0].EventType,
		EmittedAt: time.Now().UTC(),
	})
	var ack extsdk.WireEventEmitResult
	if err := json.Unmarshal(ackRaw, &ack); err != nil || !ack.Accepted || ack.EventID == "" {
		return failContractCheck(res, start, "WireEventEmitResult round-trip failed")
	}

	// Negative vectors: namespace spoofing, undeclared emit, anti-storm depth, cross-tenant, traversal URI.
	negatives := []struct {
		name   string
		params extsdk.WireEventEmitParams
	}{
		{"cross-plugin spoofing", extsdk.WireEventEmitParams{EventType: "ext.other-plugin.hijack", RunToken: "tok-org1-sp1-all"}},
		{"core event spoofing", extsdk.WireEventEmitParams{EventType: "approval.decided", RunToken: "tok-org1-sp1-all"}},
		{"core auth spoofing", extsdk.WireEventEmitParams{EventType: "core.auth.user_revoked", RunToken: "tok-org1-sp1-all"}},
		{"empty suffix", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime."}},
		{"wildcard suffix", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.*"}},
		{"double dot suffix", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.a..b"}},
		{"uppercase suffix", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.UPPER"}},
		{"overlong event_type", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime." + strings.Repeat("a", 120)}},
		{"undeclared manifest emit", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.undeclared", RunToken: "tok-org1-sp1-all"}},
		{"negative depth", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", Depth: -1}},
		{"max_depth reached", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", Depth: extsdk.WireMaxEventDepth}},
		{"token depth reached", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", RunToken: "tok-deep"}},
		{"cross-org spoofing", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", OrgID: "org-2", RunToken: "tok-org1-sp1-all"}},
		{"cross-space spoofing", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", SpaceID: "space-2", RunToken: "tok-org1-sp1-all"}},
		{"missing event:emit scope", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", RunToken: "tok-kv-only"}},
		{"empty scopes fail-closed", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", RunToken: "tok-empty-scopes"}},
		{"traversal subject_uri", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", SubjectURI: "fdb://space-1/vfs/file/../../etc/passwd"}},
		{"invalid json payload", extsdk.WireEventEmitParams{EventType: "ext.ext-dify-runtime.webhook_received", Payload: json.RawMessage(`{bad`)}},
	}
	for _, tc := range negatives {
		if err := validateWireEventEmitVector(slug, emits, tokens, tc.params); err == nil {
			return failContractCheck(res, start, "negative event.emit vector %q was not rejected", tc.name)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d valid event.emit vectors accepted; %d security/depth/tenant negative vectors rejected", len(positives), len(negatives))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 3: trigger.{enable,disable,poll} ---

func validateWireTriggerLifecycleVector(p extsdk.WireTriggerLifecycleParams) error {
	if strings.TrimSpace(p.WorkflowID) == "" || strings.TrimSpace(p.TriggerID) == "" {
		return errors.New("workflow_id and trigger_id are required")
	}
	if wh := strings.TrimSpace(p.WebhookURL); wh != "" {
		u, err := url.Parse(wh)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return fmt.Errorf("invalid webhook_url %q: must be http(s) URL", wh)
		}
	}
	return nil
}

func validateWireTriggerPollVector(slug string, p extsdk.WireTriggerPollParams, out extsdk.WireTriggerPollResult) error {
	if strings.TrimSpace(p.WorkflowID) == "" || strings.TrimSpace(p.TriggerID) == "" {
		return errors.New("workflow_id and trigger_id are required")
	}
	if p.MaxEvents < 0 {
		return errors.New("max_events must be >= 0")
	}
	for i, ev := range out.Events {
		if err := extsdk.ValidateWireEventTypeForPlugin(slug, ev.EventType); err != nil {
			return fmt.Errorf("events[%d]: %w", i, err)
		}
		if uri := strings.TrimSpace(ev.SubjectURI); uri != "" {
			if _, err := extsdk.ParseURI(uri); err != nil {
				return fmt.Errorf("events[%d].subject_uri: %w", i, err)
			}
		}
		if len(ev.Payload) > 0 && !json.Valid(ev.Payload) {
			return fmt.Errorf("events[%d].payload: invalid json", i)
		}
	}
	return nil
}

func runWireV2TriggerLifecycleCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.trigger_lifecycle",
		Category: "wire_v2",
		Name:     "trigger.{enable,disable,poll} Lifecycle & Polled Event Namespace Contract",
		Required: true,
	}

	const slug = "ext-dify-runtime"
	now := time.Now().UTC().Truncate(time.Second)

	enableParams := extsdk.WireTriggerLifecycleParams{
		WorkflowID:  "wf-101",
		TriggerID:   "trg-001",
		TriggerName: "slack_message",
		OrgID:       "org-1",
		SpaceID:     "space-1",
		WebhookURL:  "https://host.example/api/v1/workflows/hooks/trg-001",
		Config:      map[string]any{"channel": "C01"},
	}
	if err := validateWireTriggerLifecycleVector(enableParams); err != nil {
		return failContractCheck(res, start, "valid trigger.enable rejected: %v", err)
	}
	disableParams := extsdk.WireTriggerLifecycleParams{WorkflowID: "wf-101", TriggerID: "trg-001"}
	if err := validateWireTriggerLifecycleVector(disableParams); err != nil {
		return failContractCheck(res, start, "valid trigger.disable rejected: %v", err)
	}
	lifeRaw, _ := json.Marshal(extsdk.WireTriggerLifecycleResult{
		OK:             true,
		TriggerID:      "trg-001",
		SubscriptionID: "sub-001",
		State:          map[string]any{"cursor": "0"},
	})
	var lifeRes extsdk.WireTriggerLifecycleResult
	if err := json.Unmarshal(lifeRaw, &lifeRes); err != nil || !lifeRes.OK || lifeRes.SubscriptionID != "sub-001" {
		return failContractCheck(res, start, "WireTriggerLifecycleResult round-trip failed")
	}

	pollParams := extsdk.WireTriggerPollParams{
		WorkflowID:  "wf-101",
		TriggerID:   "trg-002",
		CursorState: map[string]any{"since": "2026-01-01T00:00:00Z"},
		MaxEvents:   50,
	}
	pollRes := extsdk.WireTriggerPollResult{
		Events: []extsdk.WireTriggerPollEvent{
			{
				EventType:  "ext.ext-dify-runtime.rss_item",
				DedupeKey:  "rss-42",
				SubjectURI: "fdb://space-1/ext:ext-dify-runtime/item/42",
				OccurredAt: &now,
				Payload:    json.RawMessage(`{"title":"Update"}`),
			},
		},
		NextCursor: map[string]any{"since": "2026-01-02T00:00:00Z"},
		HasMore:    false,
	}
	if err := validateWireTriggerPollVector(slug, pollParams, pollRes); err != nil {
		return failContractCheck(res, start, "valid trigger.poll rejected: %v", err)
	}
	pollRaw, _ := json.Marshal(pollRes)
	var pollDecoded extsdk.WireTriggerPollResult
	if err := json.Unmarshal(pollRaw, &pollDecoded); err != nil || len(pollDecoded.Events) != 1 {
		return failContractCheck(res, start, "WireTriggerPollResult round-trip failed")
	}

	// Negative vectors.
	badLifecycle := []struct {
		name string
		p    extsdk.WireTriggerLifecycleParams
	}{
		{"missing workflow_id", extsdk.WireTriggerLifecycleParams{TriggerID: "trg-1"}},
		{"missing trigger_id", extsdk.WireTriggerLifecycleParams{WorkflowID: "wf-1"}},
		{"javascript webhook_url", extsdk.WireTriggerLifecycleParams{WorkflowID: "wf-1", TriggerID: "trg-1", WebhookURL: "javascript:alert(1)"}},
		{"file webhook_url", extsdk.WireTriggerLifecycleParams{WorkflowID: "wf-1", TriggerID: "trg-1", WebhookURL: "file:///etc/passwd"}},
	}
	for _, tc := range badLifecycle {
		if err := validateWireTriggerLifecycleVector(tc.p); err == nil {
			return failContractCheck(res, start, "negative trigger lifecycle vector %q was not rejected", tc.name)
		}
	}

	badPolls := []struct {
		name string
		p    extsdk.WireTriggerPollParams
		out  extsdk.WireTriggerPollResult
	}{
		{"missing workflow_id", extsdk.WireTriggerPollParams{TriggerID: "trg-1"}, extsdk.WireTriggerPollResult{}},
		{"negative max_events", extsdk.WireTriggerPollParams{WorkflowID: "wf-1", TriggerID: "trg-1", MaxEvents: -5}, extsdk.WireTriggerPollResult{}},
		{"cross-plugin polled event", pollParams, extsdk.WireTriggerPollResult{Events: []extsdk.WireTriggerPollEvent{{EventType: "ext.other-plugin.hijack"}}}},
		{"core event spoof in poll", pollParams, extsdk.WireTriggerPollResult{Events: []extsdk.WireTriggerPollEvent{{EventType: "approval.decided"}}}},
		{"traversal subject_uri in poll", pollParams, extsdk.WireTriggerPollResult{Events: []extsdk.WireTriggerPollEvent{{EventType: "ext.ext-dify-runtime.rss_item", SubjectURI: "fdb://space-1/vfs/file/../../etc/passwd"}}}},
		{"invalid payload json in poll", pollParams, extsdk.WireTriggerPollResult{Events: []extsdk.WireTriggerPollEvent{{EventType: "ext.ext-dify-runtime.rss_item", Payload: json.RawMessage(`{bad`)}}}},
	}
	for _, tc := range badPolls {
		if err := validateWireTriggerPollVector(slug, tc.p, tc.out); err == nil {
			return failContractCheck(res, start, "negative trigger.poll vector %q was not rejected", tc.name)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("trigger.{enable,disable,poll} contracts verified; %d negative lifecycle/poll vectors rejected", len(badLifecycle)+len(badPolls))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 4: tool.options & Ecosystem Metadata ---

func validateWireToolOptionsVector(p extsdk.WireToolOptionsParams, out extsdk.WireToolOptionsResult) error {
	if strings.TrimSpace(p.ToolName) == "" || strings.TrimSpace(p.FieldName) == "" {
		return errors.New("tool_name and field_name are required")
	}
	for i, opt := range out.Options {
		if strings.TrimSpace(opt.Label) == "" || strings.TrimSpace(opt.Value) == "" {
			return fmt.Errorf("options[%d] requires non-empty label and value", i)
		}
	}
	return nil
}

func runWireV2ToolOptionsCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.tool_options",
		Category: "wire_v2",
		Name:     "tool.options Dynamic Dropdown & ToolSpec Ecosystem Metadata",
		Required: true,
	}

	params := extsdk.WireToolOptionsParams{
		ToolName:      "dify__slack__send_message",
		FieldName:     "channel_id",
		CurrentParams: map[string]any{"workspace": "eng"},
		Search:        "gen",
		Principal:     extsdk.Principal{UserID: "user-1", OrgID: "org-1", Role: extsdk.RoleMember},
	}
	out := extsdk.WireToolOptionsResult{
		Options:    []extsdk.WireToolOptionItem{{Label: "#general", Value: "C01", Description: "Team channel"}},
		NextCursor: "cur_2",
		HasMore:    true,
	}
	if err := validateWireToolOptionsVector(params, out); err != nil {
		return failContractCheck(res, start, "valid tool.options vector rejected: %v", err)
	}
	rawOut, _ := json.Marshal(out)
	var decodedOut extsdk.WireToolOptionsResult
	if err := json.Unmarshal(rawOut, &decodedOut); err != nil || len(decodedOut.Options) != 1 || decodedOut.Options[0].Value != "C01" {
		return failContractCheck(res, start, "WireToolOptionsResult round-trip failed")
	}

	// Verify all 8 standard ecosystem tags + backward-compatible ToolDefinition omitempty.
	ecosystems := []string{
		extsdk.EcosystemNative,
		extsdk.EcosystemOntology,
		extsdk.EcosystemMCP,
		extsdk.EcosystemOpenAPI,
		extsdk.EcosystemDify,
		extsdk.EcosystemActivepieces,
		extsdk.EcosystemN8N,
		extsdk.EcosystemN8NCommunity,
	}
	for _, eco := range ecosystems {
		spec := extsdk.ToolSpec{
			Name:             "eco_tool_" + eco,
			Description:      "Conformance tool",
			RiskLevel:        extsdk.RiskL1,
			Ecosystem:        eco,
			Category:         "automation",
			CredentialSchema: map[string]any{"type": "oauth2"},
			DynamicOptions:   []string{"target_id"},
		}
		if err := spec.Validate(); err != nil {
			return failContractCheck(res, start, "ToolSpec ecosystem %q rejected: %v", eco, err)
		}
	}
	legacyDef, _ := json.Marshal(extsdk.ToolDefinition{Name: "legacy_tool", Description: "legacy", RiskLevel: extsdk.RiskL0})
	if strings.Contains(string(legacyDef), "ecosystem") || strings.Contains(string(legacyDef), "dynamic_options") {
		return failContractCheck(res, start, "ToolDefinition omitempty regression on legacy fields")
	}

	// Negative vectors.
	if err := validateWireToolOptionsVector(extsdk.WireToolOptionsParams{FieldName: "channel_id"}, out); err == nil {
		return failContractCheck(res, start, "tool.options missing tool_name was not rejected")
	}
	if err := validateWireToolOptionsVector(extsdk.WireToolOptionsParams{ToolName: "slack_send"}, out); err == nil {
		return failContractCheck(res, start, "tool.options missing field_name was not rejected")
	}
	if err := validateWireToolOptionsVector(params, extsdk.WireToolOptionsResult{Options: []extsdk.WireToolOptionItem{{Label: "OnlyLabel"}}}); err == nil {
		return failContractCheck(res, start, "tool.options item missing value was not rejected")
	}
	if err := (extsdk.ToolSpec{Name: "bad_eco", Ecosystem: "unregistered_eco"}).Validate(); err == nil {
		return failContractCheck(res, start, "unknown ToolSpec ecosystem was not rejected")
	}
	if err := (extsdk.ToolSpec{Name: "blank_dyn", DynamicOptions: []string{"  "}}).Validate(); err == nil {
		return failContractCheck(res, start, "blank ToolSpec dynamic_options entry was not rejected")
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("tool.options + %d ToolSpec ecosystems verified; 5 negative vectors rejected", len(ecosystems))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}
