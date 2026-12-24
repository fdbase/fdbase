package extsdk_test

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type parityVectorSuite struct {
	StandardUISlots          []string `json:"standard_ui_slots"`
	NonStandardUISlots       []string `json:"non_standard_ui_slots"`
	StandardToneBlockTypes   []string `json:"standard_tone_block_types"`
	DisallowedToneBlockTypes []string `json:"disallowed_tone_block_types"`
	StandardToneChartTypes   []string `json:"standard_tone_chart_types"`
	AllowedEntryOrigins      []string `json:"allowed_entry_origins"`
	EntryURLCases            []struct {
		URL   string `json:"url"`
		Valid bool   `json:"valid"`
	} `json:"entry_url_cases"`
	FDBURICases []struct {
		URI   string `json:"uri"`
		Valid bool   `json:"valid"`
	} `json:"fdb_uri_cases"`
	OntologyURICases []struct {
		URI   string `json:"uri"`
		Valid bool   `json:"valid"`
	} `json:"ontology_uri_cases"`
	ActionURICases []struct {
		URI   string `json:"uri"`
		Valid bool   `json:"valid"`
	} `json:"action_uri_cases"`
	ToneIRCases []struct {
		Name  string         `json:"name"`
		Doc   map[string]any `json:"doc"`
		Valid bool           `json:"valid"`
	} `json:"tone_ir_cases"`
}

func TestSharedGoTSParityVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata_parity_vectors.json")
	if err != nil {
		t.Fatalf("read shared parity vectors: %v", err)
	}
	var suite parityVectorSuite
	if err := json.Unmarshal(raw, &suite); err != nil {
		t.Fatalf("parse shared parity vectors: %v", err)
	}

	gotSlots := extsdk.StandardUISlots()
	if len(gotSlots) != len(suite.StandardUISlots) {
		t.Fatalf("StandardUISlots len=%d want=%d", len(gotSlots), len(suite.StandardUISlots))
	}
	for i, s := range suite.StandardUISlots {
		if gotSlots[i] != s || !extsdk.IsStandardUISlot(s) {
			t.Errorf("slot[%d] = %q, want %q", i, gotSlots[i], s)
		}
	}
	for _, s := range suite.NonStandardUISlots {
		if extsdk.IsStandardUISlot(s) {
			t.Errorf("IsStandardUISlot(%q) = true, want false", s)
		}
	}

	gotBlocks := extsdk.StandardToneBlockTypes()
	if len(gotBlocks) != len(suite.StandardToneBlockTypes) {
		t.Fatalf("StandardToneBlockTypes len=%d want=%d", len(gotBlocks), len(suite.StandardToneBlockTypes))
	}
	for i, bt := range suite.StandardToneBlockTypes {
		if gotBlocks[i] != bt || !extsdk.IsAllowedToneBlockType(bt) {
			t.Errorf("block[%d] = %q, want %q", i, gotBlocks[i], bt)
		}
	}
	for _, bt := range suite.DisallowedToneBlockTypes {
		if extsdk.IsAllowedToneBlockType(bt) {
			t.Errorf("IsAllowedToneBlockType(%q) = true, want false", bt)
		}
	}

	gotCharts := extsdk.StandardToneChartTypes()
	if len(gotCharts) != len(suite.StandardToneChartTypes) {
		t.Fatalf("StandardToneChartTypes len=%d want=%d", len(gotCharts), len(suite.StandardToneChartTypes))
	}
	for i, ct := range suite.StandardToneChartTypes {
		if gotCharts[i] != ct || !extsdk.IsValidToneChartType(ct) {
			t.Errorf("chart[%d] = %q, want %q", i, gotCharts[i], ct)
		}
	}

	for _, tc := range suite.EntryURLCases {
		_, ok := extsdk.ValidateUIEntryURL(tc.URL, suite.AllowedEntryOrigins...)
		if ok != tc.Valid {
			t.Errorf("ValidateUIEntryURL(%q) = %v, want %v", tc.URL, ok, tc.Valid)
		}
	}

	for _, tc := range suite.FDBURICases {
		_, err := extsdk.ParseURI(tc.URI)
		if (err == nil) != tc.Valid {
			t.Errorf("ParseURI(%q) valid=%v (err=%v), want %v", tc.URI, err == nil, err, tc.Valid)
		}
	}

	for _, tc := range suite.OntologyURICases {
		_, err := extsdk.ParseOntologyURI(tc.URI)
		if (err == nil) != tc.Valid || extsdk.IsValidOntologyURI(tc.URI) != tc.Valid {
			t.Errorf("ParseOntologyURI(%q) valid=%v (err=%v), want %v", tc.URI, err == nil, err, tc.Valid)
		}
	}

	for _, tc := range suite.ActionURICases {
		_, err := extsdk.ParseActionURI(tc.URI)
		if (err == nil) != tc.Valid || extsdk.IsValidActionURI(tc.URI) != tc.Valid {
			t.Errorf("ParseActionURI(%q) valid=%v (err=%v), want %v", tc.URI, err == nil, err, tc.Valid)
		}
	}

	for _, tc := range suite.ToneIRCases {
		_, err := extsdk.ValidateToneIRProps(tc.Doc)
		if (err == nil) != tc.Valid {
			t.Errorf("ValidateToneIRProps(%s) valid=%v (err=%v), want %v", tc.Name, err == nil, err, tc.Valid)
		}
		rawDoc, mErr := json.Marshal(tc.Doc)
		if mErr != nil {
			t.Fatalf("marshal tone_ir_case %s: %v", tc.Name, mErr)
		}
		_, docErr := extsdk.ValidateToneIRDocument(rawDoc)
		if (docErr == nil) != tc.Valid {
			t.Errorf("ValidateToneIRDocument(%s) valid=%v (err=%v), want %v", tc.Name, docErr == nil, docErr, tc.Valid)
		}
	}
}
