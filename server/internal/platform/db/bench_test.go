package db

import "testing"

func BenchmarkValidateIdentifier(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if err := ValidateIdentifier("knowledge_document_chunks_v2"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkValidateEmbeddingModel(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if err := ValidateEmbeddingModel("openai/text-embedding-3-small:v1"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSplitSearchQuery(b *testing.B) {
	q := "企业知识库 hybridSearch_v2 HTMLParser 文档检索 2026"
	b.ReportAllocs()
	for b.Loop() {
		_ = SplitSearchQuery(q)
	}
}

func BenchmarkBuilder(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		qb := NewBuilder()
		qb.WriteString("SELECT * FROM ")
		_ = qb.WriteIdent("document_chunks")
		qb.WriteString(" WHERE org_id = ").WriteArg("org-1").
			WriteString(" AND space_id = ").WriteArg("sp-1").
			WriteString(" AND embedding_model = ")
		_ = qb.WriteModelLiteral("openai/text-embedding-3-small")
		qb.WriteString(" LIMIT ").WriteArg(20)
		_, _ = qb.Build()
	}
}
