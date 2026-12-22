package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	keychainServiceName = "io.fdbase.fdbase"
)

type storedCredentialEntry struct {
	Token     string `json:"token"`
	TokenID   string `json:"token_id,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

type credentialsFilePayload struct {
	DefaultURL string                           `json:"default_url,omitempty"`
	Entries    map[string]storedCredentialEntry `json:"entries,omitempty"`
}

// canonicalOrigin normalizes an http/https URL into scheme://host[:port] omitting default ports
// (80 for http, 443 for https) so Desktop Keychain accounts and CLI lookups always match.
func canonicalOrigin(rawURL string) string {
	s := strings.TrimSpace(rawURL)
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return strings.TrimRight(s, "/")
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return strings.TrimRight(s, "/")
	}
	host := strings.ToLower(strings.TrimSpace(u.Host))
	if h, p, splitErr := net.SplitHostPort(host); splitErr == nil {
		if (scheme == "http" && p == "80") || (scheme == "https" && p == "443") {
			if strings.Contains(h, ":") {
				host = "[" + h + "]"
			} else {
				host = h
			}
		}
	}
	return scheme + "://" + host
}

func resolveHomeDir(getenv func(string) string) string {
	if getenv != nil {
		if h := strings.TrimSpace(getenv("HOME")); h != "" {
			return h
		}
		if h := strings.TrimSpace(getenv("USERPROFILE")); h != "" {
			return h
		}
	}
	return ""
}

func credentialsFilePath(getenv func(string) string) string {
	home := resolveHomeDir(getenv)
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".fdbase", "credentials.json")
}

// loadCredentialsFile reads ~/.fdbase/credentials.json after enforcing 0600 permissions on Unix.
// Accepts both structured `{default_url, entries: {<origin>: {token}}}` and flat `{<origin>: {token}}`.
func loadCredentialsFile(getenv func(string) string) (credentialsFilePayload, error) {
	out := credentialsFilePayload{
		Entries: make(map[string]storedCredentialEntry),
	}
	path := credentialsFilePath(getenv)
	if path == "" {
		return out, nil
	}
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil
		}
		return out, err
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return out, fmt.Errorf("credentials file %s has unsafe mode %04o; run: chmod 600 %s", path, info.Mode().Perm(), path)
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return out, err
	}

	var structured credentialsFilePayload
	if json.Unmarshal(raw, &structured) == nil && (len(structured.Entries) > 0 || structured.DefaultURL != "") {
		if structured.Entries == nil {
			structured.Entries = make(map[string]storedCredentialEntry)
		}
		return structured, nil
	}

	var flat map[string]storedCredentialEntry
	if json.Unmarshal(raw, &flat) == nil {
		for k, v := range flat {
			if strings.TrimSpace(v.Token) != "" {
				out.Entries[canonicalOrigin(k)] = v
			}
		}
	}
	return out, nil
}

func writeCredentialsFile(getenv func(string) string, payload credentialsFilePayload) error {
	path := credentialsFilePath(getenv)
	if path == "" {
		return errors.New("cannot resolve HOME directory for ~/.fdbase/credentials.json")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	if payload.Entries == nil {
		payload.Entries = make(map[string]storedCredentialEntry)
	}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')

	tmpPath := path + ".tmp"
	if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
		return fmt.Errorf("write %s: %w", tmpPath, err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(tmpPath, 0o600)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("rename %s: %w", path, err)
	}
	return nil
}

func readDefaultCredentialURL(getenv func(string) string) string {
	payload, err := loadCredentialsFile(getenv)
	if err != nil {
		return ""
	}
	candidate := strings.TrimSpace(payload.DefaultURL)
	if candidate == "" {
		return ""
	}
	u, err := url.Parse(candidate)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return strings.TrimRight(candidate, "/")
}

func keychainEnabled(getenv func(string) string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	if getenv != nil && strings.TrimSpace(getenv("FDBASE_DISABLE_KEYCHAIN")) != "" {
		return false
	}
	return true
}

func findKeychainToken(origin string) (string, bool) {
	if origin == "" {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "security", "find-generic-password", "-s", keychainServiceName, "-a", origin, "-w").Output()
	if err != nil {
		return "", false
	}
	tok := strings.TrimSpace(string(out))
	if tok == "" {
		return "", false
	}
	return tok, true
}

func saveKeychainToken(origin, token string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "security", "add-generic-password", "-U", "-s", keychainServiceName, "-a", origin, "-w", token)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("macos keychain write failed: %v (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func deleteKeychainToken(origin string) {
	if origin == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = exec.CommandContext(ctx, "security", "delete-generic-password", "-s", keychainServiceName, "-a", origin).Run()
}

// resolveTokenForOrigin resolves credentials in strict precedence order:
// --token > FDBASE_RUN_TOKEN_FILE > FDBASE_RUN_TOKEN > FDBASE_API_TOKEN/FDBASE_TOKEN >
// macOS Keychain (io.fdbase.fdbase / <canonical_origin>) > ~/.fdbase/credentials.json (0600).
func resolveTokenForOrigin(override, gatewayURL string, getenv func(string) string) (string, string, error) {
	if tok, src, err := resolveTokenWithOverride(override, getenv); err != nil || tok != "" {
		return tok, src, err
	}
	origin := canonicalOrigin(gatewayURL)
	if origin == "" {
		return "", "none", nil
	}

	if keychainEnabled(getenv) {
		if tok, ok := findKeychainToken(origin); ok {
			return tok, "keychain", nil
		}
	}

	creds, err := loadCredentialsFile(getenv)
	if err != nil {
		return "", "credentials_file", err
	}
	if entry, ok := creds.Entries[origin]; ok && strings.TrimSpace(entry.Token) != "" {
		return strings.TrimSpace(entry.Token), "credentials_file", nil
	}
	trimmed := strings.TrimRight(strings.TrimSpace(gatewayURL), "/")
	if entry, ok := creds.Entries[trimmed]; ok && strings.TrimSpace(entry.Token) != "" {
		return strings.TrimSpace(entry.Token), "credentials_file", nil
	}
	return "", "none", nil
}

func saveOriginCredential(origin, token, tokenID string, getenv func(string) string) (string, error) {
	origin = canonicalOrigin(origin)
	if origin == "" {
		return "", errors.New("valid gateway origin is required")
	}
	if keychainEnabled(getenv) {
		if err := saveKeychainToken(origin, token); err == nil {
			// Also record default_url (without plaintext token) so subsequent CLI calls know the active URL.
			if creds, lErr := loadCredentialsFile(getenv); lErr == nil {
				creds.DefaultURL = origin
				delete(creds.Entries, origin)
				_ = writeCredentialsFile(getenv, creds)
			}
			return "keychain", nil
		}
	}
	creds, err := loadCredentialsFile(getenv)
	if err != nil {
		return "", err
	}
	creds.DefaultURL = origin
	creds.Entries[origin] = storedCredentialEntry{
		Token:     token,
		TokenID:   tokenID,
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := writeCredentialsFile(getenv, creds); err != nil {
		return "", err
	}
	return "credentials_file", nil
}

func deleteOriginCredential(origin string, getenv func(string) string) error {
	origin = canonicalOrigin(origin)
	if origin == "" {
		return nil
	}
	if keychainEnabled(getenv) {
		deleteKeychainToken(origin)
	}
	creds, err := loadCredentialsFile(getenv)
	if err != nil {
		return err
	}
	delete(creds.Entries, origin)
	if canonicalOrigin(creds.DefaultURL) == origin {
		creds.DefaultURL = ""
	}
	if path := credentialsFilePath(getenv); path != "" {
		if _, statErr := os.Stat(path); statErr == nil {
			return writeCredentialsFile(getenv, creds)
		}
	}
	return nil
}

func cmdLogin(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	tokenStdin := fs.Bool("token-stdin", false, "Read PAT (fdb_...) from stdin")
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	origin := canonicalOrigin(opts.gatewayURL)
	if origin == "" {
		writeErrJSON(env.stderr, "valid --url is required (e.g. https://fdbase.example.com)")
		return ExitBadArgs
	}

	rawToken := strings.TrimSpace(opts.token)
	if *tokenStdin {
		inReader := env.stdin
		if inReader == nil {
			inReader = os.Stdin
		}
		line, rErr := bufio.NewReader(inReader).ReadString('\n')
		if rErr != nil && !errors.Is(rErr, io.EOF) {
			writeErrJSON(env.stderr, fmt.Sprintf("read token from stdin: %v", rErr))
			return ExitBadArgs
		}
		rawToken = strings.TrimSpace(line)
	}

	if rawToken == "" {
		writeErrJSON(env.stderr, fmt.Sprintf("provide a personal access token via --token-stdin (create one at %s/settings)", origin))
		return ExitBadArgs
	}

	status, body, reqErr := performRequest(ctx, env, http.MethodGet, origin+"/api/v1/auth/me", rawToken, nil)
	if reqErr != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("verify token against %s: %v", origin, reqErr))
		return ExitServerError
	}
	if status != http.StatusOK {
		writeErrJSON(env.stderr, fmt.Sprintf("authentication failed (HTTP %d): %s", status, truncateString(strings.TrimSpace(string(body)), 200)))
		return mapHTTPStatusToExitCode(status)
	}

	var meResp map[string]any
	_ = json.Unmarshal(body, &meResp)

	storedIn, saveErr := saveOriginCredential(origin, rawToken, "", env.getenv)
	if saveErr != nil {
		writeErrJSON(env.stderr, saveErr.Error())
		return ExitServerError
	}

	return emitJSON(env, map[string]any{
		"ok":          true,
		"gateway_url": origin,
		"stored_in":   storedIn,
		"user":        meResp["user"],
		"org":         meResp["org"],
	}, ExitOK)
}

func cmdWhoami(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("whoami", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	origin := canonicalOrigin(opts.gatewayURL)
	tok, src, tokErr := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
	if tokErr != nil {
		writeErrJSON(env.stderr, tokErr.Error())
		return ExitForbidden
	}

	status, body, reqErr := performRequest(ctx, env, http.MethodGet, opts.gatewayURL+"/api/v1/auth/me", tok, nil)
	if reqErr != nil {
		writeErrJSON(env.stderr, reqErr.Error())
		return ExitServerError
	}
	if status != http.StatusOK {
		return emitHTTPResult(env, opts, "json", status, body, nil)
	}

	var meResp map[string]any
	_ = json.Unmarshal(body, &meResp)
	if meResp == nil {
		meResp = map[string]any{}
	}
	meResp["gateway_url"] = origin
	meResp["token_source"] = src
	return emitJSON(env, meResp, ExitOK)
}

func cmdLogout(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("logout", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	origin := canonicalOrigin(opts.gatewayURL)
	tok, _, _ := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
	revokedRemote := false
	if tok != "" {
		status, _, reqErr := performRequest(ctx, env, http.MethodDelete, opts.gatewayURL+"/api/v1/auth/tokens/current", tok, nil)
		if reqErr == nil && (status == http.StatusOK || status == http.StatusNoContent) {
			revokedRemote = true
		}
	}

	if err := deleteOriginCredential(origin, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	return emitJSON(env, map[string]any{
		"ok":             true,
		"gateway_url":    origin,
		"revoked_remote": revokedRemote,
	}, ExitOK)
}
