package ha

import (
	"bytes"
	"net/http"
	"strconv"
	"testing"
	"time"
)

func BenchmarkSignRequest(b *testing.B) {
	payload := []byte(`{"conversation_id":"conv-123","run_id":"run-456","reason":"user_cancelled"}`)
	now := time.Unix(1700000000, 0).UTC()
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		req, _ := http.NewRequest(http.MethodPost, "http://10.0.0.2:8080"+InternalRunCancelPath+"?v=1", bytes.NewReader(payload))
		SignRequest(req, "node-a", "cluster-shared-secret-value-32bytes", now)
	}
}

func BenchmarkVerifyRequest(b *testing.B) {
	payload := []byte(`{"conversation_id":"conv-123","run_id":"run-456","reason":"user_cancelled"}`)
	now := time.Unix(1700000000, 0).UTC()
	secret := "cluster-shared-secret-value-32bytes"

	// Pre-populate cache with a single fresh cache so we measure pure verify cost (and reset periodically).
	b.ReportAllocs()
	b.ResetTimer()
	i := 0
	for b.Loop() {
		i++
		if i%30000 == 0 {
			b.StopTimer()
			defaultReplayCache.mu.Lock()
			defaultReplayCache.entries = make(map[string]time.Time)
			defaultReplayCache.heap = nil
			defaultReplayCache.mu.Unlock()
			b.StartTimer()
		}
		req, _ := http.NewRequest(http.MethodPost, "http://10.0.0.2:8080"+InternalRunCancelPath, bytes.NewReader(payload))
		nonce := "0123456789abcdef" + strconv.Itoa(i)
		ts := "1700000000"
		bodyHash := sha256Hex(payload)
		req.Header.Set(HeaderClusterNode, "node-a")
		req.Header.Set(HeaderClusterTimestamp, ts)
		req.Header.Set(HeaderClusterNonce, nonce)
		req.Header.Set(HeaderClusterBodySHA256, bodyHash)
		req.Header.Set(HeaderClusterSig, computeRequestHMAC(req.Method, req.URL.Path, req.URL.RawQuery, "node-a", ts, nonce, bodyHash, secret))

		if _, ok := VerifyRequest(req, secret, now, DefaultSignatureMaxSkew); !ok {
			b.Fatal("verify failed")
		}
	}
}

func BenchmarkReplayCache_UnderLoad(b *testing.B) {
	now := time.Unix(1700000000, 0).UTC()
	ttl := 5 * time.Minute
	c := &clusterReplayCache{entries: make(map[string]time.Time, 8192)}
	for i := 0; i < 4096; i++ {
		c.checkAndRecord("seed-node\x001700000000\x00nonce-"+strconv.Itoa(i), now, ttl)
	}
	b.ReportAllocs()
	b.ResetTimer()
	i := 0
	for b.Loop() {
		i++
		if i%50000 == 0 {
			b.StopTimer()
			now = now.Add(ttl + time.Second)
			for j := 0; j < 4096; j++ {
				c.checkAndRecord("seed-node\x00"+strconv.Itoa(i)+"\x00nonce-"+strconv.Itoa(j), now, ttl)
			}
			b.StartTimer()
		}
		key := "node-a\x001700000000\x00req-" + strconv.Itoa(i)
		if !c.checkAndRecord(key, now, ttl) {
			b.Fatal("unexpected replay reject")
		}
	}
}
