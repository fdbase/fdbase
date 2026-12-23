package ops

import (
	"strings"
	"testing"
	"time"
)

func TestHotPathOptimizations_OpsParity(t *testing.T) {
	if upperHTTPMethod("get") != "GET" || upperHTTPMethod("POST") != "POST" {
		t.Fatal("unexpected upperHTTPMethod")
	}
	if fastHTTPStatusString(200) != "200" || fastHTTPStatusString(429) != "429" || fastHTTPStatusString(999) != "999" {
		t.Fatal("unexpected fastHTTPStatusString")
	}
	if containsASCIIFold("abc", "") || containsASCIIFold("ab", "abc") || !containsASCIIFold("My BeArEr token", "bearer") {
		t.Fatal("unexpected containsASCIIFold")
	}
	redacted := RedactSensitiveText("gh=github_pat_1234567890abcd g=AIzaSy12345678901234567890 s=xoxb-123456789012 b=Basic dXNlcjpwYXNz bc=$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy")
	if strings.Contains(redacted, "github_pat_") || strings.Contains(redacted, "AIzaSy") || strings.Contains(redacted, "xoxb-") || strings.Contains(redacted, "dXNlcjpwYXNz") || strings.Contains(redacted, "$2a$10$") {
		t.Fatalf("expected all secrets redacted: %s", redacted)
	}
}

func BenchmarkNormalizeMetricPath(b *testing.B) {
	b.Run("StaticPath", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if got := normalizeMetricPath("/api/v1/spaces/list"); got != "/api/v1/spaces/list" {
				b.Fatalf("got %q", got)
			}
		}
	})
	b.Run("UUIDAndIntPath", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if got := normalizeMetricPath("/api/v1/spaces/550e8400-e29b-41d4-a716-446655440000/records/42"); got != "/api/v1/spaces/{id}/records/{num}" {
				b.Fatalf("got %q", got)
			}
		}
	})
}

func BenchmarkRecordHTTPRequest_Parallel(b *testing.B) {
	mc := NewMetricsCollector(MetricsConfig{})
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			mc.RecordHTTPRequest("GET", "/api/v1/spaces/{spaceId}/files", 200, 12*time.Millisecond)
		}
	})
}

func BenchmarkSanitizeCSVCell(b *testing.B) {
	b.Run("Clean", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			_ = SanitizeCSVCell("user.login.success")
		}
	})
	b.Run("Formula", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			_ = SanitizeCSVCell("  =CMD|' /C calc'!A0")
		}
	})
}

func BenchmarkSanitizeAuditMap(b *testing.B) {
	input := map[string]any{
		"action":      "space.member.updated",
		"space_name":  "Engineering Workspace",
		"role":        "admin",
		"actor_email": "alice@example.com",
		"api_key":     "sk-1234567890abcdef",
		"nested": map[string]any{
			"region": "us-east-1",
			"count":  42,
			"note":   "Updated space permissions cleanly",
		},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out := SanitizeAuditMap(input)
		if out["api_key"] != "[REDACTED]" {
			b.Fatal("expected redacted")
		}
	}
}

func BenchmarkRedactSensitiveText_Clean(b *testing.B) {
	sample := "Updated space permissions for Engineering Workspace (role=admin, members=12)"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if got := RedactSensitiveText(sample); got != sample {
			b.Fatalf("unexpected redaction: %q", got)
		}
	}
}
