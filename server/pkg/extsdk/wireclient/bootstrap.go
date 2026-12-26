package wireclient

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// SidecarBootstrapPath is the canonical host endpoint for zero-secret sidecar credential provisioning.
const SidecarBootstrapPath = "/api/v1/ext/wire/bootstrap"

// SidecarBootstrapMaxSkew bounds acceptable clock skew on HMAC-signed bootstrap requests.
const SidecarBootstrapMaxSkew = 5 * time.Minute

// ComputeSidecarBootstrapHMAC computes the canonical hex-encoded HMAC-SHA256 signature over
// `fdbase-sidecar-bootstrap-v1\n<slug>\n<timestamp>\n<nonce>\n<sha256(bodyBytes)>`.
func ComputeSidecarBootstrapHMAC(secret, slug, timestamp, nonce string, bodyBytes []byte) string {
	bodySum := sha256.Sum256(bodyBytes)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("fdbase-sidecar-bootstrap-v1\n"))
	mac.Write([]byte(strings.TrimSpace(slug)))
	mac.Write([]byte("\n"))
	mac.Write([]byte(strings.TrimSpace(timestamp)))
	mac.Write([]byte("\n"))
	mac.Write([]byte(strings.TrimSpace(nonce)))
	mac.Write([]byte("\n"))
	mac.Write([]byte(hex.EncodeToString(bodySum[:])))
	return hex.EncodeToString(mac.Sum(nil))
}

// VerifySidecarBootstrapHMAC performs constant-time verification of a sidecar bootstrap signature.
func VerifySidecarBootstrapHMAC(secret, slug, timestamp, nonce string, bodyBytes []byte, providedHexSig string) bool {
	if strings.TrimSpace(secret) == "" || strings.TrimSpace(slug) == "" ||
		strings.TrimSpace(timestamp) == "" || strings.TrimSpace(nonce) == "" {
		return false
	}
	expectedHex := ComputeSidecarBootstrapHMAC(secret, slug, timestamp, nonce, bodyBytes)
	expected, err1 := hex.DecodeString(expectedHex)
	provided, err2 := hex.DecodeString(strings.TrimSpace(providedHexSig))
	if err1 != nil || err2 != nil || len(expected) != len(provided) {
		return false
	}
	return hmac.Equal(expected, provided)
}

// BootstrapSidecar exchanges a single shared `FDBASE_SIDECAR_BOOTSTRAP_SECRET` plus the sidecar's
// ManifestV2 for a freshly provisioned least-privilege `ext:manage:<slug>` Wire token and optional
// `ScopedDatabaseURL` via `POST /api/v1/ext/wire/bootstrap`.
func BootstrapSidecar(
	ctx context.Context,
	hostBaseURL string,
	bootstrapSecret string,
	manifest *extsdk.ManifestV2,
	httpClient *http.Client,
) (*SidecarBootstrapResponse, error) {
	base := strings.TrimRight(strings.TrimSpace(hostBaseURL), "/")
	if base == "" {
		return nil, errors.New("wireclient/bootstrap: host base URL is required")
	}
	secret := strings.TrimSpace(bootstrapSecret)
	if secret == "" {
		return nil, errors.New("wireclient/bootstrap: bootstrap secret is required")
	}
	if manifest == nil {
		return nil, errors.New("wireclient/bootstrap: manifest is required")
	}
	if err := manifest.Validate(); err != nil {
		return nil, fmt.Errorf("wireclient/bootstrap: invalid manifest: %w", err)
	}
	if ctx == nil {
		ctx = context.Background()
	}

	payload := SidecarBootstrapRequest{
		Slug:     manifest.Slug,
		Manifest: manifest,
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("wireclient/bootstrap: marshal request: %w", err)
	}

	var nonceRaw [16]byte
	if _, err := rand.Read(nonceRaw[:]); err != nil {
		return nil, fmt.Errorf("wireclient/bootstrap: generate nonce: %w", err)
	}
	nonce := hex.EncodeToString(nonceRaw[:])
	ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
	sig := ComputeSidecarBootstrapHMAC(secret, manifest.Slug, ts, nonce, bodyBytes)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+SidecarBootstrapPath, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, fmt.Errorf("wireclient/bootstrap: build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderSidecarBootstrapTS, ts)
	req.Header.Set(HeaderSidecarBootstrapNonce, nonce)
	req.Header.Set(HeaderSidecarBootstrapSig, sig)

	cli := httpClient
	if cli == nil {
		cli = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := cli.Do(req)
	if err != nil {
		return nil, fmt.Errorf("wireclient/bootstrap: POST %s: %w", SidecarBootstrapPath, err)
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("wireclient/bootstrap: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	var out SidecarBootstrapResponse
	if err := json.Unmarshal(respBody, &out); err != nil {
		return nil, fmt.Errorf("wireclient/bootstrap: decode response: %w", err)
	}
	return &out, nil
}
