package db

import (
	"errors"
	"strings"
	"testing"
)

func TestValidateAndQuoteIdentifier(t *testing.T) {
	valid := []string{"document_chunks", "idx_hnsw_1", "_private", "A1_b2"}
	for _, id := range valid {
		q, err := QuoteIdentifier(id)
		if err != nil {
			t.Fatalf("expected %q to be valid, got err: %v", id, err)
		}
		if q != `"`+id+`"` {
			t.Fatalf("unexpected quoted identifier: %q", q)
		}
	}

	invalid := []string{
		"",
		"1starts_with_digit",
		"has-hyphen",
		"has space",
		`bad"quote`,
		"a;DROP TABLE users;--",
		strings.Repeat("a", 64),
	}
	for _, id := range invalid {
		if err := ValidateIdentifier(id); !errors.Is(err, ErrInvalidIdentifier) {
			t.Fatalf("expected ErrInvalidIdentifier for %q, got %v", id, err)
		}
	}
}

func TestInlineEmbeddingModelLiteral(t *testing.T) {
	valid := []string{
		"bge-m3",
		"text-embedding-3-small",
		"openai/text-embedding-3-large",
		"qwen:embedding_v3.1",
	}
	for _, m := range valid {
		lit, err := InlineEmbeddingModelLiteral(m)
		if err != nil {
			t.Fatalf("expected model %q to be valid, got %v", m, err)
		}
		if lit != "'"+m+"'" {
			t.Fatalf("unexpected literal: %q", lit)
		}
	}

	invalid := []string{
		"",
		"bge-m3' OR '1'='1",
		"bge-m3; DROP TABLE document_chunks",
		"bge--comment",
		"bge/*comment*/",
		"model with space",
		"-leading-dash",
		`bad\slash`,
	}
	for _, m := range invalid {
		if _, err := InlineEmbeddingModelLiteral(m); !errors.Is(err, ErrInvalidEmbeddingModel) {
			t.Fatalf("expected ErrInvalidEmbeddingModel for %q, got %v", m, err)
		}
	}
	if err := ValidateEmbeddingDim(0); !errors.Is(err, ErrInvalidEmbeddingDim) {
		t.Fatalf("expected ErrInvalidEmbeddingDim for 0, got %v", err)
	}
	if err := ValidateEmbeddingDim(MaxEmbeddingDim + 1); !errors.Is(err, ErrInvalidEmbeddingDim) {
		t.Fatalf("expected ErrInvalidEmbeddingDim for >MaxEmbeddingDim, got %v", err)
	}
	if err := ValidateEmbeddingDim(1536); err != nil {
		t.Fatalf("expected valid dim 1536, got %v", err)
	}
}

func TestSplitSearchQueryCJKAndCodeIdentifiers(t *testing.T) {
	t.Run("pure CJK produces 2-grams in SimpleTerms and empty EnglishTerms", func(t *testing.T) {
		parts := SplitSearchQuery("外贸报价单毛利率")
		if parts.EnglishTerms != "" {
			t.Fatalf("expected empty EnglishTerms for pure CJK, got %q", parts.EnglishTerms)
		}
		want := "外贸 贸报 报价 价单 单毛 毛利 利率"
		if parts.SimpleTerms != want {
			t.Fatalf("SimpleTerms = %q, want %q", parts.SimpleTerms, want)
		}
	})

	t.Run("single CJK char preserved as 1-gram", func(t *testing.T) {
		parts := SplitSearchQuery("表")
		if parts.SimpleTerms != "表" || parts.EnglishTerms != "" {
			t.Fatalf("unexpected parts: %+v", parts)
		}
	})

	t.Run("mixed CJK + English + camelCase/snake_case code identifiers", func(t *testing.T) {
		parts := SplitSearchQuery("查询 getUserName 和 order_total_cents 发票 Invoice")
		// CJK 2-grams: 查询, 和, 发票
		for _, mustHave := range []string{"查询", "发票", "get", "user", "name", "getusername", "order", "total", "cents", "order_total_cents"} {
			if !strings.Contains(" "+parts.SimpleTerms+" ", " "+mustHave+" ") {
				t.Fatalf("SimpleTerms %q missing %q", parts.SimpleTerms, mustHave)
			}
		}
		// English branch MUST NOT contain any CJK characters!
		for _, r := range parts.EnglishTerms {
			if isCJKRune(r) {
				t.Fatalf("EnglishTerms %q must not contain CJK rune %q", parts.EnglishTerms, r)
			}
		}
		for _, mustHave := range []string{"get", "user", "name", "order", "total", "cents", "invoice"} {
			if !strings.Contains(" "+parts.EnglishTerms+" ", " "+mustHave+" ") {
				t.Fatalf("EnglishTerms %q missing %q", parts.EnglishTerms, mustHave)
			}
		}
	})

	t.Run("punctuation and SQL injection characters sanitized safely", func(t *testing.T) {
		parts := SplitSearchQuery("foo & bar | !baz: 'DROP TABLE'")
		if strings.ContainsAny(parts.EnglishTerms, "&|!':;") {
			t.Fatalf("unsafe tsquery operators leaked into EnglishTerms: %q", parts.EnglishTerms)
		}
		if parts.EnglishTerms != "foo bar baz drop table" {
			t.Fatalf("unexpected EnglishTerms: %q", parts.EnglishTerms)
		}
	})

	t.Run("empty or whitespace only", func(t *testing.T) {
		parts := SplitSearchQuery("   \t\n  ")
		if !parts.IsEmpty() {
			t.Fatalf("expected IsEmpty() == true, got %+v", parts)
		}
	})

	t.Run("caps chunk tokens at MaxChunkTokens", func(t *testing.T) {
		hugeCJK := strings.Repeat("开放底座", 1000) // 4000 runes -> 3999 2-grams before cap
		grams := BuildCJK2Grams(hugeCJK)
		if len(grams) > MaxChunkTokens {
			t.Fatalf("BuildCJK2Grams exceeded MaxChunkTokens: %d > %d", len(grams), MaxChunkTokens)
		}
	})
}

func TestSplitIdentifierTokens(t *testing.T) {
	cases := map[string][]string{
		"getUserName":      {"get", "user", "name"},
		"HTMLParser":       {"html", "parser"},
		"snake_case_name":  {"snake", "case", "name"},
		"kebab-case-field": {"kebab", "case", "field"},
		"v2ApiKey":         {"v", "2", "api", "key"},
	}
	for input, want := range cases {
		got := SplitIdentifierTokens(input)
		if strings.Join(got, ",") != strings.Join(want, ",") {
			t.Fatalf("SplitIdentifierTokens(%q) = %v, want %v", input, got, want)
		}
	}
}

func TestBuilder(t *testing.T) {
	b := NewBuilder()
	b.WriteString("SELECT ")
	if err := b.WriteIdent("space_id"); err != nil {
		t.Fatalf("WriteIdent: %v", err)
	}
	b.WriteString(" FROM ")
	if err := b.WriteIdent("document_chunks"); err != nil {
		t.Fatalf("WriteIdent: %v", err)
	}
	b.WriteString(" WHERE embedding_model = ")
	if err := b.WriteModelLiteral("bge-m3"); err != nil {
		t.Fatalf("WriteModelLiteral: %v", err)
	}
	b.WriteString(" AND space_id = ")
	b.WriteArg("00000000-0000-0000-0000-000000000001")

	sqlStr, args := b.Build()
	wantSQL := `SELECT "space_id" FROM "document_chunks" WHERE embedding_model = 'bge-m3' AND space_id = $1`
	if sqlStr != wantSQL {
		t.Fatalf("SQL = %q, want %q", sqlStr, wantSQL)
	}
	if len(args) != 1 || args[0] != "00000000-0000-0000-0000-000000000001" {
		t.Fatalf("unexpected args: %v", args)
	}
}
