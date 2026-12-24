package meetingswire

import (
	"context"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
)

func TestBuildAudioDeleter_NilAndEmpty(t *testing.T) {
	deleter := BuildAudioDeleter(nil)
	if err := deleter(context.Background(), "space-1", "file-1"); err != nil {
		t.Fatalf("nil vfs deleter returned error: %v", err)
	}
	if err := deleter(context.Background(), "space-1", "   "); err != nil {
		t.Fatalf("empty audioFileID deleter returned error: %v", err)
	}
}

func TestBuildASRResolver_Unconfigured(t *testing.T) {
	resolver := BuildASRResolver(nil)
	client, status, err := resolver(context.Background(), "org-1")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if client != nil || status.Configured || status.Source != "unconfigured" {
		t.Fatalf("expected unconfigured status, got client=%v status=%+v", client, status)
	}

	client, status, err = resolver(context.Background(), "   ")
	if err != nil || client != nil || status.Configured {
		t.Fatalf("expected unconfigured on empty orgID, got client=%v status=%+v err=%v", client, status, err)
	}
}

func TestBuildLLMEnhancer_NilStoreAndEmptyOrg(t *testing.T) {
	enhancer := BuildLLMEnhancer(nil)
	out, err := enhancer.Enhance(context.Background(), meetings.EnhanceRequest{
		Meeting: meetings.Meeting{OrgID: "org-1", Title: "Weekly Sync"},
	})
	if err != nil || out != nil {
		t.Fatalf("expected (nil, nil) on nil gwStore, got out=%+v err=%v", out, err)
	}

	out, err = enhancer.Enhance(context.Background(), meetings.EnhanceRequest{
		Meeting: meetings.Meeting{OrgID: "  "},
	})
	if err != nil || out != nil {
		t.Fatalf("expected (nil, nil) on blank OrgID, got out=%+v err=%v", out, err)
	}
}

func TestClipUTF8Runes(t *testing.T) {
	if got := clipUTF8Runes("hello", 0); got != "" {
		t.Fatalf("maxRunes=0: got %q, want empty", got)
	}
	if got := clipUTF8Runes("你好世界", 10); got != "你好世界" {
		t.Fatalf("within limit: got %q", got)
	}
	got := clipUTF8Runes("你好世界测试文本", 4)
	if !strings.HasPrefix(got, "你好世界") || !strings.Contains(got, "[truncated]") {
		t.Fatalf("unexpected clipped UTF-8 string: %q", got)
	}
}
