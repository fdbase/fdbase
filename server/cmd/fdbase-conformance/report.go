package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
)

// CheckStatus represents the outcome of a single conformance check.
type CheckStatus string

const (
	StatusPass CheckStatus = "pass"
	StatusFail CheckStatus = "fail"
	StatusWarn CheckStatus = "warn"
)

// CertificationTier represents the certification grade emitted by fdbase-conformance.
type CertificationTier string

const (
	TierPass   CertificationTier = "Pass"
	TierGold   CertificationTier = "Gold"
	TierSilver CertificationTier = "Silver"
	TierFail   CertificationTier = "Fail"
)

// CheckResult records the outcome of one named conformance assertion.
type CheckResult struct {
	ID         string      `json:"id"`
	Category   string      `json:"category"`
	Name       string      `json:"name"`
	Status     CheckStatus `json:"status"`
	Required   bool        `json:"required"`
	Detail     string      `json:"detail,omitempty"`
	DurationMS int64       `json:"duration_ms"`
}

// ReportSummary aggregates check counts for a conformance run.
type ReportSummary struct {
	Total  int `json:"total"`
	Passed int `json:"passed"`
	Failed int `json:"failed"`
	Warned int `json:"warned"`
}

// Report is the machine-readable and human-renderable output of fdbase-conformance.
type Report struct {
	Tool          string            `json:"tool"`
	ToolVersion   string            `json:"tool_version"`
	Suite         string            `json:"suite"`
	Standard      string            `json:"standard"`
	Target        string            `json:"target"`
	Passed        bool              `json:"passed"`
	Certification CertificationTier `json:"certification"`
	Badge         string            `json:"badge"`
	Timestamp     string            `json:"timestamp"`
	DurationMS    int64             `json:"duration_ms"`
	Summary       ReportSummary     `json:"summary"`
	Metadata      map[string]any    `json:"metadata,omitempty"`
	Checks        []CheckResult     `json:"checks"`
}

func newReport(suite, standard, target string) *Report {
	return &Report{
		Tool:        "fdbase-conformance",
		ToolVersion: config.Version,
		Suite:       suite,
		Standard:    standard,
		Target:      target,
		Timestamp:   time.Now().UTC().Format(time.RFC3339),
		Metadata:    make(map[string]any),
		Checks:      make([]CheckResult, 0, 12),
	}
}

func (r *Report) addCheck(c CheckResult) {
	r.Checks = append(r.Checks, c)
}

func (r *Report) finalizeHost(started time.Time) {
	r.DurationMS = time.Since(started).Milliseconds()
	r.computeSummary()
	if r.Summary.Failed == 0 {
		r.Passed = true
		r.Certification = TierPass
		r.Badge = "FDBase Compatible"
	} else {
		r.Passed = false
		r.Certification = TierFail
		r.Badge = "Not Certified (Failed)"
	}
}

func (r *Report) finalizeManifest(started time.Time) {
	r.DurationMS = time.Since(started).Milliseconds()
	r.computeSummary()
	switch {
	case r.Summary.Failed > 0:
		r.Passed = false
		r.Certification = TierFail
		r.Badge = "Works with FDBase (Fail)"
	case r.Summary.Warned > 0:
		r.Passed = true
		r.Certification = TierSilver
		r.Badge = "Works with FDBase (Silver)"
	default:
		r.Passed = true
		r.Certification = TierGold
		r.Badge = "Works with FDBase (Gold)"
	}
}

func (r *Report) computeSummary() {
	var s ReportSummary
	s.Total = len(r.Checks)
	for _, c := range r.Checks {
		switch c.Status {
		case StatusPass:
			s.Passed++
		case StatusFail:
			s.Failed++
		case StatusWarn:
			s.Warned++
		}
	}
	r.Summary = s
}

func writeReportJSON(w io.Writer, rep *Report) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(rep)
}

func writeReportTable(w io.Writer, rep *Report) {
	fmt.Fprintf(w, "FDBase Conformance Report — %s (%s)\n", rep.Standard, rep.Suite)
	fmt.Fprintf(w, "Target: %s\n", rep.Target)
	fmt.Fprintf(w, "Result: %s | Certification: %s | Duration: %dms\n", rep.Badge, rep.Certification, rep.DurationMS)
	fmt.Fprintln(w, strings.Repeat("-", 92))

	tw := tabwriter.NewWriter(w, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "STATUS\tCHECK ID\tTIME\tDETAIL")
	for _, c := range rep.Checks {
		badge := strings.ToUpper(string(c.Status))
		detail := strings.ReplaceAll(strings.TrimSpace(c.Detail), "\n", " ")
		fmt.Fprintf(tw, "[%s]\t%s\t%dms\t%s\n", badge, c.ID, c.DurationMS, detail)
	}
	_ = tw.Flush()

	fmt.Fprintln(w, strings.Repeat("-", 92))
	fmt.Fprintf(w, "Summary: %d total | %d passed | %d failed | %d warnings\n",
		rep.Summary.Total, rep.Summary.Passed, rep.Summary.Failed, rep.Summary.Warned)
}
