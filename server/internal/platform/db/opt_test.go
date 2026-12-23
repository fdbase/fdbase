package db

import (
	"reflect"
	"strings"
	"testing"
)

func TestOptimizedSQLKitEdgeCases(t *testing.T) {
	// ValidateIdentifier edge cases.
	for _, bad := range []string{"", "1abc", "abc-def", strings.Repeat("a", 64)} {
		if err := ValidateIdentifier(bad); err == nil {
			t.Fatalf("ValidateIdentifier(%q) expected error", bad)
		}
	}
	if err := ValidateIdentifier("_valid_ident_123"); err != nil {
		t.Fatalf("ValidateIdentifier valid failed: %v", err)
	}

	// ValidateEmbeddingModel edge cases.
	for _, bad := range []string{"", "-lead", "bad model", "bad--comment", strings.Repeat("a", 129)} {
		if err := ValidateEmbeddingModel(bad); err == nil {
			t.Fatalf("ValidateEmbeddingModel(%q) expected error", bad)
		}
	}

	// SplitIdentifierTokens with Unicode non-ASCII segments exercising full rune boundary logic.
	got := SplitIdentifierTokens("__caféBar_ÜBERParser2Test_v3α")
	want := []string{"café", "bar", "über", "parser", "2", "test", "v", "3", "α"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("SplitIdentifierTokens unicode = %v, want %v", got, want)
	}
	if got := SplitIdentifierTokens("___"); len(got) != 0 {
		t.Fatalf("SplitIdentifierTokens separators-only = %v, want empty", got)
	}
}
