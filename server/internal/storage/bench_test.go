package storage

import (
	"context"
	"testing"
)

func BenchmarkValidateSlug(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if err := ValidateSlug("engineering-knowledge-base-2026"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkActiveSpaceHooks(b *testing.B) {
	s := NewPostgresStore(nil)
	s.RegisterSpaceInUseGuard("kb", func(context.Context, string) (bool, error) { return false, nil })
	s.RegisterSpaceInUseGuard("tables", func(context.Context, string) (bool, error) { return false, nil })
	s.RegisterSpaceDeleteHook("kb", func(context.Context, string, string) error { return nil })
	s.RegisterSpaceDeleteHook("tables", func(context.Context, string, string) error { return nil })

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		guards := s.activeSpaceInUseGuards()
		hooks := s.activeSpaceDeleteHooks()
		if len(guards) != 2 || len(hooks) != 2 {
			b.Fatal("unexpected count")
		}
	}
}
