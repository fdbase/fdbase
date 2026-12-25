package contracts

import (
	"testing"
	"time"
)

func TestClampScopedFileTicketTTL(t *testing.T) {
	cases := []struct {
		in   int
		want time.Duration
	}{
		{0, 5 * time.Minute},
		{-10, 5 * time.Minute},
		{1, 30 * time.Second},
		{30, 30 * time.Second},
		{120, 120 * time.Second},
		{900, 900 * time.Second},
		{3600, 900 * time.Second},
	}
	for _, tc := range cases {
		if got := ClampScopedFileTicketTTL(tc.in); got != tc.want {
			t.Errorf("ClampScopedFileTicketTTL(%d) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestIsMeetingsInternalPath(t *testing.T) {
	positives := []string{
		".meetings",
		".meetings/",
		".meetings/abc/audio/call.ogg",
		"/.meetings/abc/audio/call.wav",
		`\.meetings\abc\audio.wav`,
	}
	for _, p := range positives {
		if !IsMeetingsInternalPath(p) {
			t.Errorf("expected IsMeetingsInternalPath(%q) = true", p)
		}
	}
	negatives := []string{
		"",
		"meetings/notes.md",
		"docs/.meetings/notes.md",
		".meetings-archive/a.wav",
	}
	for _, p := range negatives {
		if IsMeetingsInternalPath(p) {
			t.Errorf("expected IsMeetingsInternalPath(%q) = false", p)
		}
	}
}
