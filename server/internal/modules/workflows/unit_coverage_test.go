package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestCatalogAndBuiltinTemplatesValidationAndDryRun(t *testing.T) {
	catalog := ListEventCatalog()
	if len(catalog) < 6 {
		t.Fatalf("expected at least 6 event catalog entries, got %d", len(catalog))
	}
	seenEvents := make(map[string]bool)
	for _, item := range catalog {
		if strings.TrimSpace(item.EventType) == "" || strings.TrimSpace(item.Category) == "" {
			t.Fatalf("event catalog item missing event_type or category: %+v", item)
		}
		if seenEvents[item.EventType] {
			t.Fatalf("duplicate event_type in catalog: %s", item.EventType)
		}
		seenEvents[item.EventType] = true
		if item.LabelZH == "" || item.LabelEN == "" || len(item.Fields) == 0 || len(item.FilterKeys) == 0 {
			t.Fatalf("incomplete event catalog item %s: %+v", item.EventType, item)
		}
		if !json.Valid(item.SamplePayload) {
			t.Fatalf("invalid sample_payload JSON for %s", item.EventType)
		}
	}

	templates := ListBuiltinTemplates()
	if len(templates) < 6 {
		t.Fatalf("expected at least 6 builtin templates, got %d", len(templates))
	}
	svc := NewService(nil, nil, nil)
	ctx := context.Background()
	seenTpls := make(map[string]bool)
	for _, tpl := range templates {
		if tpl.ID == "" || seenTpls[tpl.ID] {
			t.Fatalf("empty or duplicate template ID: %q", tpl.ID)
		}
		seenTpls[tpl.ID] = true
		if !IsValidTriggerType(tpl.TriggerType) {
			t.Fatalf("template %s has invalid trigger_type %q", tpl.ID, tpl.TriggerType)
		}
		if !json.Valid(tpl.TriggerConfig) || !json.Valid(tpl.SampleTriggerEvent) {
			t.Fatalf("template %s has invalid JSON config/sample", tpl.ID)
		}
		if err := validateSteps(tpl.Steps); err != nil {
			t.Fatalf("template %s failed validateSteps: %v", tpl.ID, err)
		}
		if tpl.Schedule != nil {
			if _, err := parseCronExpr(tpl.Schedule.CronExpr); err != nil {
				t.Fatalf("template %s has invalid schedule cron %q: %v", tpl.ID, tpl.Schedule.CronExpr, err)
			}
			if !IsValidMisfirePolicy(tpl.Schedule.MisfirePolicy) {
				t.Fatalf("template %s has invalid misfire policy %q", tpl.ID, tpl.Schedule.MisfirePolicy)
			}
		}

		// Every curated template must dry-run cleanly with its own sample payload.
		run, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			Name:         tpl.NameEN,
			TriggerType:  tpl.TriggerType,
			TriggerEvent: tpl.SampleTriggerEvent,
			Steps:        tpl.Steps,
		})
		if err != nil {
			t.Fatalf("DryRunDraft for template %s returned error: %v", tpl.ID, err)
		}
		if !run.IsDryRun || run.Status != RunStatusSucceeded {
			t.Fatalf("DryRunDraft for template %s expected succeeded dry-run, got status=%s err=%s", tpl.ID, run.Status, run.Error)
		}
		if len(run.Nodes) != len(tpl.Steps) {
			t.Fatalf("DryRunDraft for template %s expected %d nodes, got %d", tpl.ID, len(tpl.Steps), len(run.Nodes))
		}
	}
}

func TestTypeValidatorsAndStepValidation(t *testing.T) {
	for _, valid := range []string{TriggerManual, TriggerSchedule, TriggerEvent, TriggerWebhook} {
		if !IsValidTriggerType(valid) {
			t.Fatalf("expected valid trigger type %q", valid)
		}
	}
	if IsValidTriggerType("invalid_trigger") {
		t.Fatalf("expected invalid_trigger to fail")
	}

	for _, valid := range []string{
		StepTypeNotify, StepTypeHTTPWebhook, StepTypeTableUpsert,
		StepTypeApprovalGate, StepTypeAgentPrompt, StepTypeCondition, StepTypeKBSearch,
	} {
		if !IsValidStepType(valid) {
			t.Fatalf("expected valid step type %q", valid)
		}
	}
	if IsValidStepType("unknown_step") {
		t.Fatalf("expected unknown_step to fail")
	}
	if IsValidMisfirePolicy("unknown") || !IsValidMisfirePolicy(MisfirePolicySkip) || !IsValidMisfirePolicy(MisfirePolicyFireOnce) {
		t.Fatalf("unexpected IsValidMisfirePolicy behavior")
	}

	if got, err := normalizeJSONObject("cfg", nil); err != nil || string(got) != "{}" {
		t.Fatalf("normalizeJSONObject(nil) = %q, %v", got, err)
	}
	if got, err := normalizeJSONObject("cfg", json.RawMessage("null")); err != nil || string(got) != "{}" {
		t.Fatalf("normalizeJSONObject(null) = %q, %v", got, err)
	}
	if _, err := normalizeJSONObject("cfg", json.RawMessage("{bad")); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad JSON, got %v", err)
	}

	if err := validateSteps([]WorkflowStep{{Type: "bogus"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bogus step type, got %v", err)
	}
	if err := validateSteps([]WorkflowStep{{Type: StepTypeNotify, Config: json.RawMessage("{broken")}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid step config JSON, got %v", err)
	}
}

func TestTemplateInterpolationAndConditionMatrix(t *testing.T) {
	// Empty & invalid JSON passthrough.
	sc := StepContext{
		OrgID:        "org-1",
		SpaceID:      "space-1",
		SpaceSlug:    "ops",
		WorkflowID:   "wf-1",
		WorkflowName: "Alert Flow",
		RunID:        "run-1",
		StepIndex:    2,
		Depth:        1,
		TriggerEvent: json.RawMessage(`{"amount":42.5,"flag":true,"items":["zero","one"],"nested":{"k":"v"},"empty_val":null}`),
		PreviousOutputs: map[string]json.RawMessage{
			"s1":  json.RawMessage(`{"count":7,"tags":["a","b"]}`),
			"bad": json.RawMessage(`not-json`),
		},
	}

	if got := InterpolateStepConfig(nil, sc); len(got) != 0 {
		t.Fatalf("expected nil passthrough, got %q", got)
	}
	badJSON := json.RawMessage(`{"a": "{{trigger.amount}"`)
	if got := InterpolateStepConfig(badJSON, sc); string(got) != string(badJSON) {
		t.Fatalf("expected invalid JSON passthrough, got %q", got)
	}

	// Native type preservation, array indexing, missing path -> "", embedded formatting for bool/float/object/array.
	rawCfg := json.RawMessage(`{
		"num": "{{trigger.amount}}",
		"boolVal": "{{trigger.flag}}",
		"arrElem": "{{trigger.items.1}}",
		"arrOOB": "{{trigger.items.9}}",
		"arrNonInt": "{{trigger.items.abc}}",
		"badLeaf": "{{trigger.flag.sub}}",
		"emptyPath": "{{ . }}",
		"missing": "{{trigger.no_such_field}}",
		"list": ["{{steps.s1.count}}", "{{space.slug}}", "static", 99],
		"embedded": "amt={{trigger.amount}} flag={{trigger.flag}} tags={{steps.s1.tags}} null={{trigger.empty_val}} missing={{trigger.nope}} nested={{trigger.nested}} wf={{workflow.name}} run={{run.id}}"
	}`)
	interp := InterpolateStepConfig(rawCfg, sc)
	var m map[string]any
	if err := json.Unmarshal(interp, &m); err != nil {
		t.Fatalf("unmarshal interpolated: %v", err)
	}
	if m["num"] != 42.5 {
		t.Fatalf("expected native float 42.5, got %#v", m["num"])
	}
	if m["boolVal"] != true {
		t.Fatalf("expected native bool true, got %#v", m["boolVal"])
	}
	if m["arrElem"] != "one" {
		t.Fatalf("expected array elem 'one', got %#v", m["arrElem"])
	}
	if m["arrOOB"] != "" || m["arrNonInt"] != "" || m["badLeaf"] != "" || m["emptyPath"] != "" || m["missing"] != "" {
		t.Fatalf("expected empty string on unresolvable paths, got %+v", m)
	}
	emb, _ := m["embedded"].(string)
	for _, want := range []string{"amt=42.5", "flag=true", `tags=["a","b"]`, "null= ", "missing= ", `nested={"k":"v"}`, "wf=Alert Flow", "run=run-1"} {
		if !strings.Contains(emb, want) {
			t.Fatalf("embedded string %q missing %q", emb, want)
		}
	}

	// stringifyTemplateValue direct checks across all switch arms.
	if stringifyTemplateValue(nil) != "" ||
		stringifyTemplateValue("hi") != "hi" ||
		stringifyTemplateValue(true) != "true" ||
		stringifyTemplateValue(float64(12.5)) != "12.5" ||
		stringifyTemplateValue(int(9)) != "9" ||
		stringifyTemplateValue(int64(100)) != "100" ||
		stringifyTemplateValue(map[string]int{"x": 1}) != `{"x":1}` {
		t.Fatalf("stringifyTemplateValue mismatch")
	}
	if stringifyTemplateValue(func() {}) == "" {
		t.Fatalf("expected fmt.Sprint fallback for unmarshalable type")
	}

	// resolveTemplatePath empty path.
	if _, ok := resolveTemplatePath(map[string]any{}, "   "); ok {
		t.Fatalf("expected empty path to return false")
	}

	// toFloat64 across all supported types.
	for _, tc := range []struct {
		in   any
		want float64
		ok   bool
	}{
		{float64(3.5), 3.5, true},
		{float32(2.5), 2.5, true},
		{int(4), 4, true},
		{int64(8), 8, true},
		{" 12.25 ", 12.25, true},
		{"   ", 0, false},
		{"abc", 0, false},
		{true, 0, false},
	} {
		got, ok := toFloat64(tc.in)
		if ok != tc.ok || (ok && got != tc.want) {
			t.Fatalf("toFloat64(%#v) = (%v, %v), want (%v, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}

	// isConditionValueEmpty & isConditionValueTruthy matrix.
	if !isConditionValueEmpty(nil) || !isConditionValueEmpty("  ") || !isConditionValueEmpty([]any{}) || !isConditionValueEmpty(map[string]any{}) {
		t.Fatalf("expected empty values to be empty")
	}
	if isConditionValueEmpty("x") || isConditionValueEmpty([]any{1}) || isConditionValueEmpty(map[string]any{"a": 1}) || isConditionValueEmpty(42) {
		t.Fatalf("expected non-empty values to be non-empty")
	}
	if isConditionValueTruthy(nil) ||
		isConditionValueTruthy(false) ||
		isConditionValueTruthy(float64(0)) ||
		isConditionValueTruthy(int(0)) ||
		isConditionValueTruthy(int64(0)) ||
		isConditionValueTruthy("") ||
		isConditionValueTruthy("false") ||
		isConditionValueTruthy("0") ||
		isConditionValueTruthy("NO") ||
		isConditionValueTruthy("null") ||
		isConditionValueTruthy("none") ||
		isConditionValueTruthy([]any{}) ||
		isConditionValueTruthy(map[string]any{}) {
		t.Fatalf("expected falsy values to return false")
	}
	if !isConditionValueTruthy(true) ||
		!isConditionValueTruthy(float64(1.2)) ||
		!isConditionValueTruthy(int(-1)) ||
		!isConditionValueTruthy(int64(5)) ||
		!isConditionValueTruthy("yes") ||
		!isConditionValueTruthy([]any{"a"}) ||
		!isConditionValueTruthy(map[string]any{"a": 1}) ||
		!isConditionValueTruthy(struct{ A int }{A: 1}) {
		t.Fatalf("expected truthy values to return true")
	}

	// compareConditionValues every operator including numeric and string fallbacks.
	cmpCases := []struct {
		left  any
		op    string
		right any
		want  bool
	}{
		{10, "equals", "10", true},
		{"abc", "==", "abc", true},
		{10, "neq", 20, true},
		{"Hello World", "contains", "world", true},
		{"Hello World", "contains", "", false},
		{"Hello World", "not_contains", "xyz", true},
		{"x", "not_empty", nil, true},
		{"", "empty", nil, true},
		{"yes", "truthy", nil, true},
		{"false", "falsy", nil, true},
		{10, "gt", 5, true},
		{"z", ">", "a", true},
		{10, "gte", 10, true},
		{"b", ">=", "b", true},
		{3, "lt", 5, true},
		{"a", "<", "b", true},
		{5, "lte", 5, true},
		{"a", "<=", "b", true},
	}
	for _, tc := range cmpCases {
		got, err := compareConditionValues(tc.left, tc.op, tc.right)
		if err != nil || got != tc.want {
			t.Fatalf("compareConditionValues(%v, %q, %v) = (%v, %v), want %v", tc.left, tc.op, tc.right, got, err, tc.want)
		}
	}
	if _, err := compareConditionValues("a", "invalid_op", "b"); err == nil {
		t.Fatalf("expected error for unsupported operator")
	}

	// parseConditionExpression all shorthand forms.
	exprCases := []struct {
		expr   string
		wantOp string
		wantL  string
		wantR  any
	}{
		{"", "truthy", "", nil},
		{"not_empty hello", "not_empty", "hello", nil},
		{"empty   ", "truthy", "empty", nil},
		{"empty val", "empty", "val", nil},
		{`"foo" not_contains 'bar'`, "not_contains", "foo", "bar"},
		{"foo contains bar", "contains", "foo", "bar"},
		{"a != b", "not_equals", "a", "b"},
		{"a == b", "equals", "a", "b"},
		{"5 >= 3", "gte", "5", "3"},
		{"3 <= 5", "lte", "3", "5"},
		{"5 > 3", "gt", "5", "3"},
		{"3 < 5", "lt", "3", "5"},
		{"'flag'", "truthy", "flag", nil},
	}
	for _, tc := range exprCases {
		l, op, r := parseConditionExpression(tc.expr)
		if op != tc.wantOp || l != tc.wantL || r != tc.wantR {
			t.Fatalf("parseConditionExpression(%q) = (%v, %q, %v), want (%v, %q, %v)", tc.expr, l, op, r, tc.wantL, tc.wantOp, tc.wantR)
		}
	}

	// evaluateConditionStep: implicit jump, continue, invalid on_false, invalid JSON, default truthy.
	res, err := evaluateConditionStep(json.RawMessage(`{"field":"no","jump_to_step_id":"s_end"}`))
	if err != nil || res.Matched || res.OnFalse != "jump" || res.JumpToStepID != "s_end" {
		t.Fatalf("unexpected implicit jump condition result: %+v err=%v", res, err)
	}
	if _, err := evaluateConditionStep(json.RawMessage(`{"field":"yes","on_false":"bogus_policy"}`)); err == nil {
		t.Fatalf("expected error on bogus on_false policy")
	}
	if _, err := evaluateConditionStep(json.RawMessage(`{bad-json`)); err == nil {
		t.Fatalf("expected error on invalid condition JSON")
	}
}

func TestDigestBufferFullLifecycle(t *testing.T) {
	// Nil safety.
	var nilBuf *DigestBuffer
	if nilBuf.Add(DigestItem{}, 0) != 0 || nilBuf.PendingCount("") != 0 || len(nilBuf.FlushAll()) != 0 || len(nilBuf.FlushExpired(time.Time{})) != 0 {
		t.Fatalf("nil DigestBuffer should be a safe no-op")
	}
	if _, ok := nilBuf.FlushUser("u1"); ok {
		t.Fatalf("nil FlushUser should return false")
	}
	if nilBuf.now().IsZero() {
		t.Fatalf("nil DigestBuffer.now should return current UTC time")
	}

	base := time.Date(2026, 6, 1, 9, 0, 0, 0, time.UTC)
	now := base
	buf := NewDigestBuffer(0) // defaults to 5m
	buf.nowFn = func() time.Time { return now }

	if buf.defaultWindow != 5*time.Minute {
		t.Fatalf("expected default 5m window, got %v", buf.defaultWindow)
	}

	// Add with empty recipient -> "default" and zero QueuedAt -> uses nowFn.
	if c := buf.Add(DigestItem{Title: "Single Alert", Body: "disk 90%"}, 2*time.Minute); c != 1 {
		t.Fatalf("expected count 1, got %d", c)
	}
	// Add two items for alice (one without title/body to test fallbacks).
	buf.Add(DigestItem{Recipient: "alice", Title: "Alert A", Body: "detail A"}, 10*time.Minute)
	buf.Add(DigestItem{Recipient: "alice", Title: "", Body: ""}, 10*time.Minute)
	// Add one for bob expiring earlier.
	buf.Add(DigestItem{Recipient: "bob", Title: "Bob Note", Body: ""}, 1*time.Minute)

	if buf.PendingCount("") != 4 || buf.PendingCount("alice") != 2 || buf.PendingCount("missing") != 0 {
		t.Fatalf("unexpected PendingCount: all=%d alice=%d missing=%d", buf.PendingCount(""), buf.PendingCount("alice"), buf.PendingCount("missing"))
	}

	// FlushUser for empty recipient drains "default" early -> WindowEnd clamped to flushedAt.
	now = base.Add(30 * time.Second)
	card, ok := buf.FlushUser("")
	if !ok || card.Recipient != "default" || card.Count != 1 || card.Title != "Single Alert" {
		t.Fatalf("unexpected FlushUser default card: %+v ok=%v", card, ok)
	}
	if !card.WindowEnd.Equal(now) {
		t.Fatalf("expected early flush WindowEnd=%s, got %s", now, card.WindowEnd)
	}
	if _, ok := buf.FlushUser("default"); ok {
		t.Fatalf("second FlushUser(default) should return false")
	}

	// FlushExpired at base+90s flushes bob (window 1m) but keeps alice (window 10m).
	now = base.Add(90 * time.Second)
	expired := buf.FlushExpired(time.Time{}) // zero uses buf.now()
	if len(expired) != 1 || expired[0].Recipient != "bob" {
		t.Fatalf("expected only bob expired, got %+v", expired)
	}
	if buf.PendingCount("") != 2 {
		t.Fatalf("expected alice's 2 items still pending, got %d", buf.PendingCount(""))
	}

	// FlushAll drains alice.
	all := buf.FlushAll()
	if len(all) != 1 || all[0].Recipient != "alice" || all[0].Count != 2 || !strings.Contains(all[0].Title, "2 notifications") || !strings.Contains(all[0].Summary, "2. Item 2") {
		t.Fatalf("unexpected alice digest card: %+v", all)
	}
	if len(buf.FlushAll()) != 0 {
		t.Fatalf("expected empty FlushAll after drain")
	}
}

func TestCronParserICSAndHelperEdgeCases(t *testing.T) {
	// Shorthand cron macros & steps & ranges & DOW=7 & Vixie DOM+DOW OR semantics.
	for _, expr := range []string{"@hourly", "@daily", "@midnight", "@weekly", "@monthly", "*/15 9-17/2 1,15 1-12 0,7", "0 0 ? * 1-5", "5/15 8 * * 1/2"} {
		if _, err := parseCronExpr(expr); err != nil {
			t.Fatalf("expected valid cron %q, got %v", expr, err)
		}
	}
	spec, err := parseCronExpr("0 9 15 * 1") // 15th OR Monday
	if err != nil {
		t.Fatalf("parseCronExpr failed: %v", err)
	}
	// 2026-06-15 is Monday; 2026-06-08 is Monday (not 15th); 2026-07-15 is Wednesday (15th); 2026-06-09 is Tuesday (neither).
	if !spec.matchesDay(time.Date(2026, 6, 8, 9, 0, 0, 0, time.UTC)) {
		t.Fatalf("expected Monday to match DOM+DOW OR")
	}
	if !spec.matchesDay(time.Date(2026, 7, 15, 9, 0, 0, 0, time.UTC)) {
		t.Fatalf("expected 15th to match DOM+DOW OR")
	}
	if spec.matchesDay(time.Date(2026, 6, 9, 9, 0, 0, 0, time.UTC)) {
		t.Fatalf("expected Tuesday 9th not to match")
	}

	// Invalid cron expressions covering every field error branch.
	for _, bad := range []string{
		"0 9 * *",           // wrong field count
		"60 9 * * *",        // minute OOB
		"0 24 * * *",        // hour OOB
		"0 9 0 * *",         // dom OOB
		"0 9 * 13 *",        // month OOB
		"0 9 * * 8",         // dow OOB
		"1,,2 9 * * *",      // empty list elem
		"*/0 9 * * *",       // invalid step <= 0
		"*/abc 9 * * *",     // non-int step
		"1-2-3 9 * * *",     // invalid range parts
		"a-5 9 * * *",       // bad range start
		"1-b 9 * * *",       // bad range end
		"5-2 9 * * *",       // inverted range
		"abc 9 * * *",       // non-int value
	} {
		if _, err := parseCronExpr(bad); !errors.Is(err, ErrInvalidCron) {
			t.Fatalf("expected ErrInvalidCron for %q, got %v", bad, err)
		}
	}

	// parseICSDate formats.
	if d, err := parseICSDate("20261001T000000Z"); err != nil || d.Format("2006-01-02") != "2026-10-01" {
		t.Fatalf("parseICSDate compact failed: %v %v", d, err)
	}
	if d, err := parseICSDate("2026-10-02"); err != nil || d.Format("2006-01-02") != "2026-10-02" {
		t.Fatalf("parseICSDate ISO failed: %v %v", d, err)
	}
	if _, err := parseICSDate("bad"); err == nil {
		t.Fatalf("expected parseICSDate error for bad input")
	}

	// ParseICSHolidays error paths & line unfolding & explicit flags.
	if _, err := ParseICSHolidays("   "); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty ICS, got %v", err)
	}
	if _, err := ParseICSHolidays("BEGIN:VCALENDAR\nEND:VCALENDAR"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ICS without VEVENT, got %v", err)
	}
	ics := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"BEGIN:VEVENT",
		"DTSTART;VALUE=DATE:20260701",
		"DTEND;VALUE=DATE:20260703",
		"SUMMARY:Company\\, Annual",
		" Retreat\\nDay",
		"MALFORMED_LINE_WITHOUT_COLON",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"DTSTART:20260704",
		"SUMMARY:Special Override",
		"X-IS-OFF-DAY:0",
		"END:VEVENT",
		"END:VCALENDAR",
	}, "\r\n")
	entries, err := ParseICSHolidays(ics)
	if err != nil {
		t.Fatalf("ParseICSHolidays failed: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 expanded entries, got %d: %+v", len(entries), entries)
	}
	if entries[0].Name != "Company, AnnualRetreat Day" || !entries[0].IsOffDay {
		t.Fatalf("unexpected unfolded entry[0]: %+v", entries[0])
	}
	if entries[2].Date != "2026-07-04" || entries[2].IsOffDay {
		t.Fatalf("expected explicit X-IS-OFF-DAY:0 -> IsOffDay=false, got %+v", entries[2])
	}

	// parseISODate empty & invalid.
	if _, err := parseISODate(""); err == nil {
		t.Fatalf("expected error for empty ISO date")
	}
	if _, err := parseISODate("2026/01/01"); err == nil {
		t.Fatalf("expected error for slash date")
	}

	// PreviewSchedule on nil-pool Service exercises weekday_default fallback and empty cron error.
	var nilSvc *Service
	if _, err := nilSvc.PreviewSchedule(context.Background(), "", SchedulePreviewInput{CronExpr: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on empty cron, got %v", err)
	}
	prev, err := nilSvc.PreviewSchedule(context.Background(), "", SchedulePreviewInput{
		CronExpr:     "0 9 * * 1-5",
		Timezone:     "",
		WorkdaysOnly: true,
		Count:        2,
	})
	if err != nil || !prev.Valid || len(prev.Occurrences) != 2 || prev.Occurrences[0].Source != "weekday_default" {
		t.Fatalf("unexpected nil-service PreviewSchedule: %+v err=%v", prev, err)
	}
}

func TestActionExecutorFuncsRetryHelpersAndTriggerFilters(t *testing.T) {
	ctx := context.Background()
	sc := StepContext{WorkflowID: "wf-1", RunID: "r-1"}
	noop := ActionExecutorFuncs{}
	if out, err := noop.Notify(ctx, sc, nil); err != nil || !strings.Contains(string(out), `"noop"`) {
		t.Fatalf("noop Notify: %s %v", out, err)
	}
	if out, err := noop.HTTPWebhook(ctx, sc, nil); err != nil || !strings.Contains(string(out), `"noop"`) {
		t.Fatalf("noop HTTPWebhook: %s %v", out, err)
	}
	if out, err := noop.TableUpsert(ctx, sc, nil); err != nil || !strings.Contains(string(out), `"noop"`) {
		t.Fatalf("noop TableUpsert: %s %v", out, err)
	}
	if id, out, err := noop.CreateApproval(ctx, sc, ApprovalCreateRequest{}); err != nil || id == "" || !strings.Contains(string(out), `"stub"`) {
		t.Fatalf("noop CreateApproval: id=%q out=%s err=%v", id, out, err)
	}
	if out, err := noop.AgentPrompt(ctx, sc, nil); err != nil || !strings.Contains(string(out), `"noop"`) {
		t.Fatalf("noop AgentPrompt: %s %v", out, err)
	}
	if out, err := noop.KBSearch(ctx, sc, nil); err != nil || out != nil {
		t.Fatalf("noop KBSearch: %s %v", out, err)
	}

	// Custom AgentPromptFunc & KBSearchFunc.
	custom := ActionExecutorFuncs{
		AgentPromptFunc: func(context.Context, StepContext, json.RawMessage) (json.RawMessage, error) {
			return json.RawMessage(`{"assistant_output":"custom-ai"}`), nil
		},
		KBSearchFunc: func(context.Context, StepContext, json.RawMessage) (json.RawMessage, error) {
			return json.RawMessage(`{"count":1}`), nil
		},
	}
	if out, err := custom.AgentPrompt(ctx, sc, nil); err != nil || !strings.Contains(string(out), "custom-ai") {
		t.Fatalf("custom AgentPrompt: %s %v", out, err)
	}
	if out, err := custom.KBSearch(ctx, sc, nil); err != nil || !strings.Contains(string(out), `"count":1`) {
		t.Fatalf("custom KBSearch: %s %v", out, err)
	}

	// Retry policy clamping & backoff bounds.
	r, d := resolveStepRetryPolicy(WorkflowStep{MaxRetries: 99, RetryBackoffMS: 99999}, nil)
	if r != 5 || d != 5*time.Second {
		t.Fatalf("expected clamped (5, 5s), got (%d, %v)", r, d)
	}
	r, d = resolveStepRetryPolicy(WorkflowStep{MaxRetries: -2, RetryBackoffMS: 0}, json.RawMessage(`{"max_retries":2,"retry_backoff_ms":250}`))
	if r != 2 || d != 250*time.Millisecond {
		t.Fatalf("expected from stepCfg (2, 250ms), got (%d, %v)", r, d)
	}
	r, d = resolveStepRetryPolicy(WorkflowStep{MaxRetries: -1}, nil)
	if r != 0 || d != 100*time.Millisecond {
		t.Fatalf("expected default (0, 100ms), got (%d, %v)", r, d)
	}
	if boundedRetryDelay(0, 1) != 100*time.Millisecond || boundedRetryDelay(2*time.Second, 4) != 5*time.Second || boundedRetryDelay(10*time.Second, 1) != 5*time.Second {
		t.Fatalf("unexpected boundedRetryDelay clamping")
	}

	// findStepIndexByID.
	steps := []WorkflowStep{{ID: "s0"}, {ID: "s1"}, {ID: "s2"}}
	if findStepIndexByID(steps, 0, "") != -1 || findStepIndexByID(steps, 1, "s0") != -1 || findStepIndexByID(steps, 1, "s2") != 2 || findStepIndexByID(steps, 0, "missing") != -1 {
		t.Fatalf("findStepIndexByID mismatch")
	}

	// parseDedupeWindow, extractStringField, extractIntField, unmarshalStepsSafe, marshalOutputsMap.
	if parseDedupeWindow(nil) != 0 ||
		parseDedupeWindow(json.RawMessage(`bad`)) != 0 ||
		parseDedupeWindow(json.RawMessage(`{"dedupe_window_seconds":"45"}`)) != 45*time.Second ||
		parseDedupeWindow(json.RawMessage(`{"dedupe_window":"2m"}`)) != 2*time.Minute ||
		parseDedupeWindow(json.RawMessage(`{"dedupe_window":30}`)) != 30*time.Second {
		t.Fatalf("parseDedupeWindow mismatch")
	}
	if extractStringField(nil, "k") != "" || extractStringField(json.RawMessage(`bad`), "k") != "" || extractStringField(json.RawMessage(`{"k":" v "}`), "k") != "v" {
		t.Fatalf("extractStringField mismatch")
	}
	if extractIntField(nil, "d") != 0 || extractIntField(json.RawMessage(`bad`), "d") != 0 || extractIntField(json.RawMessage(`{"d":2}`), "d") != 2 || extractIntField(json.RawMessage(`{"d":"2"}`), "d") != 0 {
		t.Fatalf("extractIntField mismatch")
	}
	if len(unmarshalStepsSafe(nil)) != 0 || len(unmarshalStepsSafe([]byte(`bad`))) != 0 {
		t.Fatalf("unmarshalStepsSafe mismatch")
	}
	if string(marshalOutputsMap(nil)) != "{}" || len(unmarshalOutputsMap(nil)) != 0 {
		t.Fatalf("outputs map helpers mismatch")
	}

	// matchTriggerFilters comprehensive matrix.
	if !matchTriggerFilters(nil, nil) || !matchTriggerFilters(json.RawMessage(`{}`), nil) || !matchTriggerFilters(json.RawMessage(`bad`), nil) {
		t.Fatalf("empty/invalid triggerConfig should match all events")
	}
	if !matchTriggerFilters(json.RawMessage(`{"table_slug":"orders"}`), json.RawMessage(`{"table_slug":"ORDERS"}`)) {
		t.Fatalf("expected case-insensitive table_slug match")
	}
	if !matchTriggerFilters(json.RawMessage(`{"table_slug":"tbl-123"}`), json.RawMessage(`{"table_id":"tbl-123"}`)) {
		t.Fatalf("expected table_id fallback match")
	}
	if matchTriggerFilters(json.RawMessage(`{"table_slug":"orders"}`), json.RawMessage(`{"table_slug":"users"}`)) {
		t.Fatalf("expected table_slug mismatch")
	}
	if !matchTriggerFilters(json.RawMessage(`{"path_prefix":"/inbox/"}`), json.RawMessage(`{"path":"inbox/report.md"}`)) {
		t.Fatalf("expected leading-slash normalized path_prefix match")
	}
	if !matchTriggerFilters(json.RawMessage(`{"path_prefix":"fdb://ops/"}`), json.RawMessage(`{"source_uri":"fdb://ops/doc/a.md"}`)) {
		t.Fatalf("expected source_uri fallback path_prefix match")
	}
	if matchTriggerFilters(json.RawMessage(`{"path_prefix":"inbox/"}`), json.RawMessage(`{"path":"archive/a.md"}`)) {
		t.Fatalf("expected path_prefix mismatch")
	}
	if !matchTriggerFilters(
		json.RawMessage(`{"match":{"table_slug":"tickets","path_prefix":"inbox/","fields.priority":"P0","ignored_empty":""}}`),
		json.RawMessage(`{"table_slug":"tickets","path":"inbox/x.md","fields":{"priority":"p0"}}`),
	) {
		t.Fatalf("expected match map with nested path to match")
	}
	if matchTriggerFilters(
		json.RawMessage(`{"match":{"fields.priority":"P0"}}`),
		json.RawMessage(`{"fields":{"priority":"P2"}}`),
	) {
		t.Fatalf("expected nested field value mismatch")
	}
	if matchTriggerFilters(
		json.RawMessage(`{"match":{"fields.missing":"P0"}}`),
		json.RawMessage(`{}`),
	) {
		t.Fatalf("expected missing field to not match")
	}
	if matchTriggerFilters(json.RawMessage(`{"match":{"table_slug":"a"}}`), json.RawMessage(`{"table_slug":"b"}`)) {
		t.Fatalf("expected match.table_slug mismatch")
	}
	if matchTriggerFilters(json.RawMessage(`{"match":{"path_prefix":"a/"}}`), json.RawMessage(`{"path":"b/"}`)) {
		t.Fatalf("expected match.path_prefix mismatch")
	}

	// ComputeWebhookSignature & EmbeddedMigrations.
	sig := ComputeWebhookSignature("whsec_test", "1700000000", []byte(`{"ok":true}`))
	if !strings.HasPrefix(sig, "v1=") || len(sig) != 3+64 {
		t.Fatalf("unexpected webhook signature format: %q", sig)
	}
	if migs := EmbeddedMigrations(); len(migs) == 0 {
		t.Fatalf("expected non-empty EmbeddedMigrations list")
	}
}

func TestDryRunDraftAllStepTypesAndConditionBranches(t *testing.T) {
	ctx := context.Background()

	// Nil service & validation errors.
	var nilSvc *Service
	if _, err := nilSvc.DryRunDraft(ctx, DryRunDraftInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil service, got %v", err)
	}
	svc := NewService(nil, nil, nil)
	if _, err := svc.DryRunDraft(ctx, DryRunDraftInput{Steps: []WorkflowStep{{Type: "bad"}}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad steps, got %v", err)
	}
	if _, err := svc.DryRunDraft(ctx, DryRunDraftInput{TriggerEvent: json.RawMessage("{bad")}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad trigger_event, got %v", err)
	}

	// Long prompt truncation (>220 chars) + all step types in one draft.
	longPrompt := strings.Repeat("A", 250)
	run, err := svc.DryRunDraft(ctx, DryRunDraftInput{
		TriggerEvent: json.RawMessage(`{"severity":"low"}`),
		Steps: []WorkflowStep{
			{ID: "kb", Type: StepTypeKBSearch, Config: json.RawMessage(`{"query":"test"}`)},
			{ID: "ai", Type: StepTypeAgentPrompt, Config: json.RawMessage(`{"prompt":"` + longPrompt + `"}`)},
			{ID: "ntf", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"hello"}`)},
			{ID: "wh", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"url":"https://example.com"}`)},
			{ID: "tbl", Type: StepTypeTableUpsert, Config: json.RawMessage(`{"table_slug":"t1"}`)},
			{ID: "apv", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"gate"}`)},
		},
	})
	if err != nil || run.Status != RunStatusSucceeded || len(run.Nodes) != 6 {
		t.Fatalf("all-step DryRunDraft failed: status=%s nodes=%d err=%v", run.Status, len(run.Nodes), err)
	}
	if !strings.Contains(string(run.Nodes[1].OutputJSON), "...") {
		t.Fatalf("expected truncated prompt_preview in agent_prompt dry run, got %s", run.Nodes[1].OutputJSON)
	}

	// Condition branches: skip_next, jump (found), jump (not found), stop, fail, invalid condition config.
	t.Run("condition jump found", func(t *testing.T) {
		r, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			TriggerEvent: json.RawMessage(`{"ok":false}`),
			Steps: []WorkflowStep{
				{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"field":"{{trigger.ok}}","operator":"truthy","on_false":"jump","jump_to_step_id":"target"}`)},
				{ID: "mid", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"skipped"}`)},
				{ID: "target", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"landed"}`)},
			},
		})
		if err != nil || r.Status != RunStatusSucceeded || len(r.Nodes) != 3 {
			t.Fatalf("jump found failed: %+v err=%v", r, err)
		}
		if r.Nodes[1].Status != NodeStatusSkipped || r.Nodes[2].Status != NodeStatusSucceeded {
			t.Fatalf("expected node[1]=skipped node[2]=succeeded, got %s / %s", r.Nodes[1].Status, r.Nodes[2].Status)
		}
	})

	t.Run("condition jump target missing skips remaining", func(t *testing.T) {
		r, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			TriggerEvent: json.RawMessage(`{"ok":false}`),
			Steps: []WorkflowStep{
				{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"field":"{{trigger.ok}}","operator":"truthy","on_false":"jump","jump_to_step_id":"nonexistent"}`)},
				{ID: "s1", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"a"}`)},
			},
		})
		if err != nil || r.Status != RunStatusSucceeded || len(r.Nodes) != 2 || r.Nodes[1].Status != NodeStatusSkipped {
			t.Fatalf("jump missing target failed: %+v err=%v", r, err)
		}
	})

	t.Run("condition skip_next and stop", func(t *testing.T) {
		r, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			TriggerEvent: json.RawMessage(`{"x":1}`),
			Steps: []WorkflowStep{
				{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"skip_next"}`)},
				{ID: "s1", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"skip me"}`)},
				{ID: "c2", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"stop"}`)},
				{ID: "s2", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"stopped"}`)},
			},
		})
		if err != nil || r.Status != RunStatusSucceeded || len(r.Nodes) != 4 {
			t.Fatalf("skip_next+stop failed: %+v err=%v", r, err)
		}
		if r.Nodes[1].Status != NodeStatusSkipped || r.Nodes[3].Status != NodeStatusSkipped {
			t.Fatalf("expected nodes 1 and 3 skipped, got %s and %s", r.Nodes[1].Status, r.Nodes[3].Status)
		}
	})

	t.Run("condition fail policy and invalid operator", func(t *testing.T) {
		r, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			Steps: []WorkflowStep{
				{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"fail"}`)},
			},
		})
		if err != nil || r.Status != RunStatusFailed || !strings.Contains(r.Error, "evaluated to false") {
			t.Fatalf("expected failed dry run on condition fail, got status=%s err=%q", r.Status, r.Error)
		}

		r2, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			Steps: []WorkflowStep{
				{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"field":"a","operator":"bad_op"}`)},
			},
		})
		if err != nil || r2.Status != RunStatusFailed || !strings.Contains(r2.Error, "unsupported operator") {
			t.Fatalf("expected failed dry run on bad operator, got status=%s err=%q", r2.Status, r2.Error)
		}
	})

	if _, err := svc.simulateStepDryRun(ctx, StepContext{}, WorkflowStep{Type: "unsupported"}, nil); err == nil {
		t.Fatalf("expected error on unsupported step type in simulateStepDryRun")
	}
}

func TestModuleNilGuardsAndLifecycleWithoutDB(t *testing.T) {
	ctx := context.Background()

	var nilMod *Module
	nilMod.SetMigrationPool(nil)
	if nilMod.Service() != nil {
		t.Fatalf("nilMod.Service() expected nil")
	}
	if err := nilMod.Init(ctx, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nilMod.Init expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Start(ctx); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nilMod.Start expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Stop(ctx); err != nil {
		t.Fatalf("nilMod.Stop expected nil, got %v", err)
	}
	if h := nilMod.Health(ctx); h.Healthy || h.State != "unhealthy" {
		t.Fatalf("nilMod.Health expected unhealthy, got %+v", h)
	}
	if err := nilMod.OnEvent(ctx, &extsdk.DomainEvent{}); err != nil {
		t.Fatalf("nilMod.OnEvent expected nil, got %v", err)
	}
	nilMod.dispatchEventAsync(ctx, nil)

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	mod := NewModule(nil, nil, bus)
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("skip_migrate Init failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "stopped" {
		t.Fatalf("expected healthy stopped before Start, got %+v", h)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	// Second Start is idempotent.
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("idempotent Start failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("expected healthy ready after Start, got %+v", h)
	}
	// nil ctx Stop path.
	if err := mod.Stop(nil); err != nil {
		t.Fatalf("Stop(nil) failed: %v", err)
	}

	// Nil service guards on Service methods.
	var nilSvc *Service
	nilSvc.SetVault(nil)
	nilSvc.SetChunkIndex(nil)
	if nilSvc.resolveChunkIndex() != nil || nilSvc.Digest() != nil {
		t.Fatalf("nilSvc helpers should return nil")
	}
	if cards, err := nilSvc.FlushDigests(ctx, false); err != nil || len(cards) != 0 {
		t.Fatalf("nilSvc FlushDigests expected empty, got %v %v", cards, err)
	}
	if exists, err := nilSvc.HasSpaceWorkflows(ctx, "any"); err != nil || exists {
		t.Fatalf("nilSvc HasSpaceWorkflows expected false, got %v %v", exists, err)
	}
	if err := nilSvc.HandleDomainEvent(ctx, nil); err != nil {
		t.Fatalf("nilSvc HandleDomainEvent expected nil, got %v", err)
	}
	nilSvc.markRunFailedBestEffort(ctx, WorkflowRun{}, nil, "err")
	nilSvc.publishRunEvent(ctx, "evt", Workflow{}, WorkflowRun{})
}
