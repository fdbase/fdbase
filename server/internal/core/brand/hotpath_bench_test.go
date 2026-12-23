package brand

import (
	"bytes"
	"testing"
)

func TestInjectHTMLWithNonce_CaseInsensitiveHeadAndNoTitle(t *testing.T) {
	cfg := DefaultConfig()
	nonce := "dGVzdG5vbmNlMTIzNDU2Nw"

	upperFallback := []byte(`<!doctype html><html><HEAD><META charset="utf-8"><TITLE>Old</TITLE></HEAD><body></body></html>`)
	out := InjectHTMLWithNonce(cfg, upperFallback, "en", nonce)
	if bytes.Contains(out, []byte("<TITLE>Old</TITLE>")) {
		t.Fatalf("expected uppercase <TITLE> to be stripped: %s", out)
	}
	if !bytes.Contains(out, []byte(`nonce="`+nonce+`"`)) || !bytes.Contains(out, []byte("</HEAD>")) {
		t.Fatalf("expected nonce injection before </HEAD>: %s", out)
	}

	noTitle := []byte(`<html><head><!--FDBASE_BRAND--></head><body></body></html>`)
	out2 := InjectHTMLWithNonce(cfg, noTitle, "zh-CN", nonce)
	if !bytes.Contains(out2, []byte("<title>FDBase</title>")) {
		t.Fatalf("expected title injected: %s", out2)
	}
	if indexASCIIFoldBytes([]byte("abc"), nil) != -1 || indexASCIIFoldBytes([]byte("a"), []byte("ab")) != -1 {
		t.Fatal("unexpected indexASCIIFoldBytes edge result")
	}
}

func BenchmarkInjectHTMLWithNonce(b *testing.B) {
	cfg := DefaultConfig()
	markerHTML := []byte(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>FDBase</title><!--FDBASE_BRAND--><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>`)
	fallbackHTML := []byte(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>FDBase</title><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"></div></body></html>`)
	nonce := "dGVzdG5vbmNlMTIzNDU2Nw"

	b.Run("WithMarker", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			out := InjectHTMLWithNonce(cfg, markerHTML, "zh-CN", nonce)
			if len(out) == 0 {
				b.Fatal("empty output")
			}
		}
	})

	b.Run("FallbackHead", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			out := InjectHTMLWithNonce(cfg, fallbackHTML, "en-US", nonce)
			if len(out) == 0 {
				b.Fatal("empty output")
			}
		}
	})
}
