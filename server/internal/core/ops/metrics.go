package ops

import (
	"bufio"
	"context"
	"fmt"
	"math"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

const prometheusContentType = "text/plain; version=0.0.4; charset=utf-8"

var defaultDurationBuckets = []float64{
	0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
}

// UpdateMetricsProvider exposes low-cardinality build & update status metrics for /metrics.
type UpdateMetricsProvider interface {
	MetricsSnapshot() UpdateMetricsSnapshot
}

// UpdateMetricsSnapshot captures the 4 low-cardinality update observability metrics.
type UpdateMetricsSnapshot struct {
	Version              string
	Commit               string
	DeployMode           string
	ImageVariant         string
	Channel              string
	LatestVersion        string
	Urgency              string
	UpdateAvailable      bool
	CurrentVersionYanked bool
	LastSuccessUnix      int64
}

// MetricsConfig configures live metric sources for MetricsCollector.
// All fields are optional so the collector operates cleanly in unit tests and standalone mode.
type MetricsConfig struct {
	Pool          *pgxpool.Pool
	Admission     *memory.Admission
	DataDir       string
	StartedAt     time.Time
	Buckets       []float64
	RoutePattern  func(*http.Request) string
	UpdateMetrics UpdateMetricsProvider
	ExtraExposers []func() string
}

type httpReqKey struct {
	method string
	path   string
	status string
}

// MetricsCollector provides zero-dependency thread-safe Prometheus exposition metrics
// (counters, histograms, and live system/DB gauges) for FDBase Day-2 observability.
type MetricsCollector struct {
	pool      *pgxpool.Pool
	admission *memory.Admission
	dataDir       string
	startedAt     time.Time
	routePattern  func(*http.Request) string
	updateMetrics UpdateMetricsProvider
	extraExposers []func() string

	httpMu     sync.RWMutex
	httpCounts map[httpReqKey]*atomic.Int64

	buckets       []float64
	bucketCounts  []atomic.Int64
	histCount     atomic.Int64
	histSumBits   atomic.Uint64

	gatewayPromptTokens     atomic.Int64
	gatewayCompletionTokens atomic.Int64
	gatewayCachedTokens     atomic.Int64
	gatewayCostCents        atomic.Int64

	approvalsPending atomic.Int64
}

// NewMetricsCollector constructs a thread-safe Prometheus collector.
func NewMetricsCollector(cfg MetricsConfig) *MetricsCollector {
	started := cfg.StartedAt
	if started.IsZero() {
		started = time.Now().UTC()
	}
	buckets := cfg.Buckets
	if len(buckets) == 0 {
		buckets = append([]float64(nil), defaultDurationBuckets...)
	} else {
		buckets = append([]float64(nil), buckets...)
		sort.Float64s(buckets)
	}

	return &MetricsCollector{
		pool:         cfg.Pool,
		admission:    cfg.Admission,
		dataDir:       strings.TrimSpace(cfg.DataDir),
		startedAt:     started,
		routePattern:  cfg.RoutePattern,
		updateMetrics: cfg.UpdateMetrics,
		extraExposers: append([]func() string(nil), cfg.ExtraExposers...),
		httpCounts:    make(map[httpReqKey]*atomic.Int64),
		buckets:      buckets,
		bucketCounts: make([]atomic.Int64, len(buckets)),
	}
}

// UptimeSeconds returns elapsed seconds since collector startup.
func (c *MetricsCollector) UptimeSeconds() float64 {
	if c == nil {
		return 0
	}
	secs := time.Since(c.startedAt).Seconds()
	if secs < 0 {
		return 0
	}
	return secs
}

// RecordHTTPRequest records a single HTTP request count and duration observation.
func (c *MetricsCollector) RecordHTTPRequest(method, path string, status int, duration time.Duration) {
	if c == nil {
		return
	}
	if method == "" {
		method = http.MethodGet
	}
	if status <= 0 {
		status = http.StatusOK
	}
	normPath := normalizeMetricPath(path)
	key := httpReqKey{
		method: upperHTTPMethod(method),
		path:   normPath,
		status: fastHTTPStatusString(status),
	}

	c.httpMu.RLock()
	counter := c.httpCounts[key]
	c.httpMu.RUnlock()
	if counter == nil {
		c.httpMu.Lock()
		counter = c.httpCounts[key]
		if counter == nil {
			counter = &atomic.Int64{}
			c.httpCounts[key] = counter
		}
		c.httpMu.Unlock()
	}
	counter.Add(1)

	secs := duration.Seconds()
	if secs < 0 || math.IsNaN(secs) || math.IsInf(secs, 0) {
		secs = 0
	}
	for i, bound := range c.buckets {
		if secs <= bound {
			c.bucketCounts[i].Add(1)
		}
	}
	c.histCount.Add(1)
	if secs != 0 {
		for {
			oldBits := c.histSumBits.Load()
			newBits := math.Float64bits(math.Float64frombits(oldBits) + secs)
			if c.histSumBits.CompareAndSwap(oldBits, newBits) {
				break
			}
		}
	}
}

func upperHTTPMethod(method string) string {
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodHead, http.MethodOptions:
		return method
	default:
		return strings.ToUpper(method)
	}
}

var httpStatusStrings [600]string

func init() {
	for i := 100; i < len(httpStatusStrings); i++ {
		httpStatusStrings[i] = strconv.Itoa(i)
	}
}

func fastHTTPStatusString(status int) string {
	if status >= 100 && status < len(httpStatusStrings) {
		return httpStatusStrings[status]
	}
	return strconv.Itoa(status)
}

// RecordGatewayUsage increments cumulative LLM token and cost counters.
func (c *MetricsCollector) RecordGatewayUsage(promptTokens, completionTokens, cachedTokens, costCents int64) {
	if c == nil {
		return
	}
	if promptTokens > 0 {
		c.gatewayPromptTokens.Add(promptTokens)
	}
	if completionTokens > 0 {
		c.gatewayCompletionTokens.Add(completionTokens)
	}
	if cachedTokens > 0 {
		c.gatewayCachedTokens.Add(cachedTokens)
	}
	if costCents > 0 {
		c.gatewayCostCents.Add(costCents)
	}
}

// SetApprovalsPending updates the fallback pending approvals gauge (used when no DB pool is attached).
func (c *MetricsCollector) SetApprovalsPending(n int64) {
	if c == nil {
		return
	}
	if n < 0 {
		n = 0
	}
	c.approvalsPending.Store(n)
}

// MiddlewareWithPattern wraps an http.Handler to record request counts and latencies
// using patternFn (when non-nil) to normalize route templates without coupling core/ops to a router framework.
func (c *MetricsCollector) MiddlewareWithPattern(patternFn func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if c == nil || next == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)

			routePath := r.URL.Path
			fn := patternFn
			if fn == nil {
				fn = c.routePattern
			}
			if fn != nil {
				if pattern := fn(r); pattern != "" {
					routePath = pattern
				}
			}
			c.RecordHTTPRequest(r.Method, routePath, rec.status, time.Since(start))
		})
	}
}

// Middleware wraps an http.Handler to record request counts and latencies without breaking
// streaming Flusher or WebSocket Hijacker upgrades.
func (c *MetricsCollector) Middleware(next http.Handler) http.Handler {
	return c.MiddlewareWithPattern(nil)(next)
}

// Handler returns an http.Handler serving Prometheus Text Exposition v0.0.4 metrics.
func (c *MetricsCollector) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := c.Render(r.Context())
		w.Header().Set("Content-Type", prometheusContentType)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(body))
	})
}

// Render formats all FDBase Prometheus metrics in standard text exposition v0.0.4 format.
func (c *MetricsCollector) Render(ctx context.Context) string {
	var b strings.Builder

	// 1. fdbase_http_requests_total
	b.WriteString("# HELP fdbase_http_requests_total Total number of HTTP requests handled by fdbased.\n")
	b.WriteString("# TYPE fdbase_http_requests_total counter\n")

	type reqSample struct {
		key httpReqKey
		val int64
	}
	c.httpMu.RLock()
	samples := make([]reqSample, 0, len(c.httpCounts))
	for k, v := range c.httpCounts {
		samples = append(samples, reqSample{key: k, val: v.Load()})
	}
	c.httpMu.RUnlock()
	sort.Slice(samples, func(i, j int) bool {
		if samples[i].key.path != samples[j].key.path {
			return samples[i].key.path < samples[j].key.path
		}
		if samples[i].key.method != samples[j].key.method {
			return samples[i].key.method < samples[j].key.method
		}
		return samples[i].key.status < samples[j].key.status
	})
	for _, s := range samples {
		fmt.Fprintf(&b, "fdbase_http_requests_total{method=\"%s\",path=\"%s\",status=\"%s\"} %d\n",
			escapePromLabel(s.key.method),
			escapePromLabel(s.key.path),
			escapePromLabel(s.key.status),
			s.val,
		)
	}

	// 2. fdbase_http_request_duration_seconds
	b.WriteString("# HELP fdbase_http_request_duration_seconds HTTP request latency distribution in seconds.\n")
	b.WriteString("# TYPE fdbase_http_request_duration_seconds histogram\n")
	totalCount := c.histCount.Load()
	for i, bound := range c.buckets {
		fmt.Fprintf(&b, "fdbase_http_request_duration_seconds_bucket{le=%q} %d\n",
			strconv.FormatFloat(bound, 'g', -1, 64),
			c.bucketCounts[i].Load(),
		)
	}
	fmt.Fprintf(&b, "fdbase_http_request_duration_seconds_bucket{le=\"+Inf\"} %d\n", totalCount)
	sumSecs := math.Float64frombits(c.histSumBits.Load())
	fmt.Fprintf(&b, "fdbase_http_request_duration_seconds_sum %s\n", formatPromFloat(sumSecs))
	fmt.Fprintf(&b, "fdbase_http_request_duration_seconds_count %d\n", totalCount)

	// 3 & 4. Gateway tokens and cost counters (atomic + best-effort PG floor).
	promptTokens := c.gatewayPromptTokens.Load()
	completionTokens := c.gatewayCompletionTokens.Load()
	cachedTokens := c.gatewayCachedTokens.Load()
	costCents := c.gatewayCostCents.Load()
	approvalsPending := c.approvalsPending.Load()

	if c.pool != nil {
		qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()

		var rollupCount, dbPrompt, dbCompletion, dbCached, dbCost int64
		haveDBUsage := false
		if err := c.pool.QueryRow(qctx, `
			SELECT
				COUNT(*)::bigint,
				COALESCE(SUM(prompt_tokens), 0)::bigint,
				COALESCE(SUM(completion_tokens), 0)::bigint,
				COALESCE(SUM(cached_tokens), 0)::bigint,
				COALESCE(SUM(cost_cents), 0)::bigint
			FROM llm_budget_rollups
			WHERE scope_type = 'org_total' AND period_key = 'all'
		`).Scan(&rollupCount, &dbPrompt, &dbCompletion, &dbCached, &dbCost); err == nil && rollupCount > 0 {
			haveDBUsage = true
		}
		if !haveDBUsage {
			if err := c.pool.QueryRow(qctx, `
				SELECT
					COALESCE(SUM(prompt_tokens), 0)::bigint,
					COALESCE(SUM(completion_tokens), 0)::bigint,
					COALESCE(SUM(cached_tokens), 0)::bigint,
					COALESCE(SUM(estimated_cost_cents), 0)::bigint
				FROM llm_usage_logs
			`).Scan(&dbPrompt, &dbCompletion, &dbCached, &dbCost); err == nil {
				haveDBUsage = true
			}
		}
		if haveDBUsage {
			if dbPrompt > promptTokens {
				promptTokens = dbPrompt
			}
			if dbCompletion > completionTokens {
				completionTokens = dbCompletion
			}
			if dbCached > cachedTokens {
				cachedTokens = dbCached
			}
			if dbCost > costCents {
				costCents = dbCost
			}
		}

		var dbPending int64
		if err := c.pool.QueryRow(qctx, `
			SELECT COUNT(*)::bigint
			FROM approval_requests
			WHERE status = 'pending'
			  AND (expires_at IS NULL OR expires_at > now())
		`).Scan(&dbPending); err == nil {
			approvalsPending = dbPending
		}
	}

	b.WriteString("# HELP fdbase_gateway_tokens_total Total LLM tokens processed by the model gateway.\n")
	b.WriteString("# TYPE fdbase_gateway_tokens_total counter\n")
	fmt.Fprintf(&b, "fdbase_gateway_tokens_total{kind=\"prompt\"} %d\n", promptTokens)
	fmt.Fprintf(&b, "fdbase_gateway_tokens_total{kind=\"completion\"} %d\n", completionTokens)
	fmt.Fprintf(&b, "fdbase_gateway_tokens_total{kind=\"cached\"} %d\n", cachedTokens)

	b.WriteString("# HELP fdbase_gateway_cost_cents_total Cumulative estimated LLM gateway cost in organization base currency cents.\n")
	b.WriteString("# TYPE fdbase_gateway_cost_cents_total counter\n")
	fmt.Fprintf(&b, "fdbase_gateway_cost_cents_total %d\n", costCents)

	// 5 & 6. Memory admission controller gauges.
	var memUsedMB, memBudgetMB int
	if c.admission != nil {
		snap := c.admission.Snapshot()
		memUsedMB = snap.UsedMB
		memBudgetMB = snap.TotalBudgetMB
	}
	b.WriteString("# HELP fdbase_memory_admission_used_mb Currently reserved heavy-workload memory in MiB.\n")
	b.WriteString("# TYPE fdbase_memory_admission_used_mb gauge\n")
	fmt.Fprintf(&b, "fdbase_memory_admission_used_mb %d\n", memUsedMB)

	b.WriteString("# HELP fdbase_memory_admission_budget_mb Total heavy-workload memory admission budget in MiB.\n")
	b.WriteString("# TYPE fdbase_memory_admission_budget_mb gauge\n")
	fmt.Fprintf(&b, "fdbase_memory_admission_budget_mb %d\n", memBudgetMB)

	// 7. Pending approvals gauge.
	b.WriteString("# HELP fdbase_approvals_pending Number of active pending HITL approval requests.\n")
	b.WriteString("# TYPE fdbase_approvals_pending gauge\n")
	fmt.Fprintf(&b, "fdbase_approvals_pending %d\n", approvalsPending)

	// 7b. Audit write failures counter.
	b.WriteString("# HELP fdbase_audit_write_failures_total Total failed audit_logs write attempts since process start.\n")
	b.WriteString("# TYPE fdbase_audit_write_failures_total counter\n")
	fmt.Fprintf(&b, "fdbase_audit_write_failures_total %d\n", AuditWriteFailureCount())

	// 8. Disk usage ratio gauge.
	diskRatio := 0.0
	if c.dataDir != "" {
		if wm, err := drivers.CheckDiskWatermark(c.dataDir); err == nil {
			diskRatio = wm.UsedPercent / 100.0
			if diskRatio < 0 {
				diskRatio = 0
			}
			if diskRatio > 1 {
				diskRatio = 1
			}
		}
	}
	b.WriteString("# HELP fdbase_disk_used_ratio Host filesystem utilization ratio (0.0 to 1.0) for FDBase data directory.\n")
	b.WriteString("# TYPE fdbase_disk_used_ratio gauge\n")
	fmt.Fprintf(&b, "fdbase_disk_used_ratio %s\n", formatPromFloat(diskRatio))

	// 9. Process uptime gauge.
	b.WriteString("# HELP fdbase_uptime_seconds Elapsed uptime of the fdbased control plane in seconds.\n")
	b.WriteString("# TYPE fdbase_uptime_seconds gauge\n")
	fmt.Fprintf(&b, "fdbase_uptime_seconds %s\n", formatPromFloat(c.UptimeSeconds()))

	// 10. Build & system update observability metrics (4 low-cardinality gauges).
	snap := UpdateMetricsSnapshot{
		Version:      config.Version,
		Commit:       config.Commit,
		DeployMode:   config.DetectDeployMode(),
		ImageVariant: config.ImageVariant,
		Channel:      config.DefaultUpdateChannel,
		Urgency:      "none",
	}
	if c.updateMetrics != nil {
		snap = c.updateMetrics.MetricsSnapshot()
	}
	writeUpdatePrometheusMetrics(&b, snap)
	for _, expose := range c.extraExposers {
		if expose == nil {
			continue
		}
		if extra := expose(); extra != "" {
			if !strings.HasSuffix(b.String(), "\n") {
				b.WriteByte('\n')
			}
			b.WriteString(extra)
			if !strings.HasSuffix(extra, "\n") {
				b.WriteByte('\n')
			}
		}
	}

	return b.String()
}

// writeUpdatePrometheusMetrics formats the 4 low-cardinality FDBase update & build metrics.
func writeUpdatePrometheusMetrics(b *strings.Builder, snap UpdateMetricsSnapshot) {
	b.WriteString("# HELP fdbase_build_info Static build and deployment topology metadata for fdbased.\n")
	b.WriteString("# TYPE fdbase_build_info gauge\n")
	fmt.Fprintf(b, "fdbase_build_info{version=\"%s\",commit=\"%s\",deploy_mode=\"%s\",image_variant=\"%s\"} 1\n",
		escapePromLabel(snap.Version),
		escapePromLabel(snap.Commit),
		escapePromLabel(snap.DeployMode),
		escapePromLabel(snap.ImageVariant),
	)

	avail := 0
	if snap.UpdateAvailable {
		avail = 1
	}
	b.WriteString("# HELP fdbase_update_available Indicates whether a verified newer FDBase release is available (1=yes, 0=no).\n")
	b.WriteString("# TYPE fdbase_update_available gauge\n")
	fmt.Fprintf(b, "fdbase_update_available{channel=\"%s\",latest_version=\"%s\",urgency=\"%s\"} %d\n",
		escapePromLabel(snap.Channel),
		escapePromLabel(snap.LatestVersion),
		escapePromLabel(snap.Urgency),
		avail,
	)

	yanked := 0
	if snap.CurrentVersionYanked {
		yanked = 1
	}
	b.WriteString("# HELP fdbase_current_version_yanked Indicates whether the currently running version has been yanked (1=yes, 0=no).\n")
	b.WriteString("# TYPE fdbase_current_version_yanked gauge\n")
	fmt.Fprintf(b, "fdbase_current_version_yanked %d\n", yanked)

	b.WriteString("# HELP fdbase_update_check_last_success_timestamp_seconds Unix timestamp of the last verified release manifest check.\n")
	b.WriteString("# TYPE fdbase_update_check_last_success_timestamp_seconds gauge\n")
	fmt.Fprintf(b, "fdbase_update_check_last_success_timestamp_seconds %d\n", snap.LastSuccessUnix)
}

type statusRecorder struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wroteHeader {
		r.status = code
		r.wroteHeader = true
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if !r.wroteHeader {
		r.wroteHeader = true
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(b)
}

// Unwrap exposes the underlying ResponseWriter for http.ResponseController.
func (r *statusRecorder) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}

// Flush preserves SSE streaming flush semantics.
func (r *statusRecorder) Flush() {
	if !r.wroteHeader {
		r.wroteHeader = true
		r.status = http.StatusOK
	}
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack preserves WebSocket connection upgrade semantics.
func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := r.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("ops: underlying response writer does not support hijacking")
	}
	return h.Hijack()
}

// normalizeMetricPath prevents unbounded cardinality by replacing UUID and integer path segments
// when no router template pattern is available.
func normalizeMetricPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return "/"
	}
	if idx := strings.IndexByte(p, '?'); idx >= 0 {
		p = p[:idx]
	}
	if strings.IndexByte(p, '{') >= 0 && strings.IndexByte(p, '}') >= 0 {
		return p
	}
	var sb strings.Builder
	written := 0
	pos := 0
	n := len(p)
	for pos < n {
		slash := strings.IndexByte(p[pos:], '/')
		var end int
		if slash < 0 {
			end = n
		} else {
			end = pos + slash
		}
		seg := p[pos:end]
		if len(seg) > 0 {
			var repl string
			if len(seg) >= 32 {
				if _, err := uuid.Parse(seg); err == nil {
					repl = "{id}"
				}
			}
			if repl == "" && isAllDigits(seg) {
				repl = "{num}"
			}
			if repl != "" {
				if written == 0 {
					sb.Grow(n)
				}
				sb.WriteString(p[written:pos])
				sb.WriteString(repl)
				written = end
			}
		}
		if slash < 0 {
			break
		}
		pos = end + 1
	}
	if written == 0 {
		return p
	}
	sb.WriteString(p[written:])
	return sb.String()
}

func isAllDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return len(s) > 0
}

func escapePromLabel(v string) string {
	v = strings.ReplaceAll(v, "\\", "\\\\")
	v = strings.ReplaceAll(v, "\n", "\\n")
	v = strings.ReplaceAll(v, "\"", "\\\"")
	return v
}

func formatPromFloat(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "0"
	}
	return strconv.FormatFloat(v, 'f', 6, 64)
}
