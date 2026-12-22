package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCLI_LoginWhoamiLogoutAndCredentialsFile(t *testing.T) {
	var revoked bool
	var lastAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuth = r.Header.Get("Authorization")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/auth/me":
			if lastAuth != "Bearer fdb_test_pat_12345" {
				http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user":        map[string]any{"id": "u-1", "username": "alice", "role": "owner"},
				"org":         map[string]any{"id": "o-1", "name": "Acme"},
				"auth_method": "bearer",
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/auth/tokens/current":
			if lastAuth != "Bearer fdb_test_pat_12345" {
				http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			revoked = true
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"deleted": "tok-1"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	homeDir := t.TempDir()
	baseEnv := map[string]string{
		"HOME":                   homeDir,
		"FDBASE_DISABLE_KEYCHAIN": "1",
	}

	// 1. fdbase login --url <srv> --token-stdin
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"login", "--url", srv.URL, "--token-stdin"}, cliEnv{
		getenv:     mapEnv(baseEnv),
		stdin:      strings.NewReader("fdb_test_pat_12345\n"),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	})
	if code != ExitOK {
		t.Fatalf("login exit=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}
	credPath := filepath.Join(homeDir, ".fdbase", "credentials.json")
	info, err := os.Stat(credPath)
	if err != nil {
		t.Fatalf("expected credentials.json to exist: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected credentials.json perm 0600, got %04o", info.Mode().Perm())
	}

	// 2. fdbase whoami without passing --url or --token resolves both from credentials.json
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"whoami"}, cliEnv{
		getenv:     mapEnv(baseEnv),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	})
	if code != ExitOK {
		t.Fatalf("whoami exit=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}
	var whoami map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &whoami); err != nil {
		t.Fatalf("unmarshal whoami: %v", err)
	}
	if whoami["token_source"] != "credentials_file" {
		t.Fatalf("expected token_source=credentials_file, got %v", whoami["token_source"])
	}

	// 3. Unsafe permissions (0644) on credentials.json must be rejected on Unix.
	if runtime.GOOS != "windows" {
		if err := os.Chmod(credPath, 0o644); err != nil {
			t.Fatal(err)
		}
		_, _, permErr := resolveTokenForOrigin("", srv.URL, mapEnv(baseEnv))
		if permErr == nil || !strings.Contains(permErr.Error(), "chmod 600") {
			t.Fatalf("expected unsafe mode error on 0644 credentials.json, got %v", permErr)
		}
		if err := os.Chmod(credPath, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 4. desktop-active.json URL resolution picks up matching token for that canonical origin.
	desktopActive := filepath.Join(homeDir, ".fdbase", "desktop-active.json")
	if err := os.WriteFile(desktopActive, []byte(`{"server_url":"`+srv.URL+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	resolvedURL := resolveGatewayURL("", mapEnv(baseEnv))
	if resolvedURL != srv.URL {
		t.Fatalf("expected desktop-active url %s, got %s", srv.URL, resolvedURL)
	}
	tok, src, err := resolveTokenForOrigin("", resolvedURL, mapEnv(baseEnv))
	if err != nil || tok != "fdb_test_pat_12345" || src != "credentials_file" {
		t.Fatalf("expected origin-matched token from credentials_file, got tok=%q src=%q err=%v", tok, src, err)
	}

	// 5. fdbase logout revokes remote PAT and removes local credential.
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"logout", "--url", srv.URL}, cliEnv{
		getenv:     mapEnv(baseEnv),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	})
	if code != ExitOK || !revoked {
		t.Fatalf("logout exit=%d revoked=%v stderr=%s stdout=%s", code, revoked, stderr.String(), stdout.String())
	}
	tokAfter, srcAfter, err := resolveTokenForOrigin("", srv.URL, mapEnv(baseEnv))
	if err != nil || tokAfter != "" || srcAfter != "none" {
		t.Fatalf("expected empty token after logout, got tok=%q src=%q err=%v", tokAfter, srcAfter, err)
	}
}
