package main

import (
	"encoding/json"
	"io"
	"strconv"
	"strings"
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

func (r *Report) finalizeFitout(started time.Time) {
	r.DurationMS = time.Since(started).Milliseconds()
	r.computeSummary()
	switch {
	case r.Summary.Failed > 0:
		r.Passed = false
		r.Certification = TierFail
		r.Badge = "FDBase Fit-Out Certified (Fail)"
	case r.Summary.Warned > 0:
		r.Passed = true
		r.Certification = TierSilver
		r.Badge = "FDBase Fit-Out Certified (Silver)"
	default:
		r.Passed = true
		r.Certification = TierGold
		r.Badge = "FDBase Fit-Out Certified (Gold)"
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

const tablePadSpaces = "                                                                "

func writePaddedCol(b *strings.Builder, s string, width int) {
	b.WriteString(s)
	pad := width - len(s)
	for pad > 0 {
		if pad > len(tablePadSpaces) {
			b.WriteString(tablePadSpaces)
			pad -= len(tablePadSpaces)
		} else {
			b.WriteString(tablePadSpaces[:pad])
			break
		}
	}
}

func writeReportTable(w io.Writer, rep *Report) {
	var b strings.Builder
	b.Grow(320 + len(rep.Checks)*96)
	var numBuf [24]byte

	b.WriteString("FDBase Conformance Report — ")
	b.WriteString(rep.Standard)
	b.WriteString(" (")
	b.WriteString(rep.Suite)
	b.WriteString(")\nTarget: ")
	b.WriteString(rep.Target)
	b.WriteString("\nResult: ")
	b.WriteString(rep.Badge)
	b.WriteString(" | Certification: ")
	b.WriteString(string(rep.Certification))
	b.WriteString(" | Duration: ")
	b.Write(strconv.AppendInt(numBuf[:0], rep.DurationMS, 10))
	b.WriteString("ms\n--------------------------------------------------------------------------------------------\n")

	statusW := len("STATUS")
	idW := len("CHECK ID")
	timeW := len("TIME")
	for _, c := range rep.Checks {
		if sw := len(statusBadgeUpper(c.Status)) + 2; sw > statusW {
			statusW = sw
		}
		if len(c.ID) > idW {
			idW = len(c.ID)
		}
		if tw := len(strconv.AppendInt(numBuf[:0], c.DurationMS, 10)) + 2; tw > timeW {
			timeW = tw
		}
	}
	statusW += 2
	idW += 2
	timeW += 2

	writePaddedCol(&b, "STATUS", statusW)
	writePaddedCol(&b, "CHECK ID", idW)
	writePaddedCol(&b, "TIME", timeW)
	b.WriteString("DETAIL\n")

	for _, c := range rep.Checks {
		badge := "[" + statusBadgeUpper(c.Status) + "]"
		timeStr := string(append(strconv.AppendInt(numBuf[:0], c.DurationMS, 10), 'm', 's'))
		writePaddedCol(&b, badge, statusW)
		writePaddedCol(&b, c.ID, idW)
		writePaddedCol(&b, timeStr, timeW)
		b.WriteString(collapseNewlines(strings.TrimSpace(c.Detail)))
		b.WriteByte('\n')
	}

	b.WriteString("--------------------------------------------------------------------------------------------\nSummary: ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Total), 10))
	b.WriteString(" total | ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Passed), 10))
	b.WriteString(" passed | ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Failed), 10))
	b.WriteString(" failed | ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Warned), 10))
	b.WriteString(" warnings\n")
	_, _ = io.WriteString(w, b.String())
}

// writeReportMarkdown emits a clean GitHub-flavored Markdown Gold/Silver/Fail certification report.
// Uses direct buffer writes (zero fmt.Fprintf interface boxing) on the hot path.
func writeReportMarkdown(w io.Writer, rep *Report) {
	var b strings.Builder
	b.Grow(320 + len(rep.Checks)*112)
	var numBuf [24]byte

	b.WriteString("# FDBase Conformance Report — ")
	b.WriteString(rep.Standard)
	b.WriteString("\n\n- **Suite**: `")
	b.WriteString(rep.Suite)
	b.WriteString("`\n- **Target**: `")
	b.WriteString(escapeMarkdownCode(rep.Target))
	b.WriteString("`\n- **Badge**: **")
	b.WriteString(rep.Badge)
	b.WriteString("**\n- **Certification**: `")
	b.WriteString(string(rep.Certification))
	b.WriteString("` (passed=")
	if rep.Passed {
		b.WriteString("true")
	} else {
		b.WriteString("false")
	}
	b.WriteString(")\n- **Summary**: ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Total), 10))
	b.WriteString(" total | ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Passed), 10))
	b.WriteString(" passed | ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Failed), 10))
	b.WriteString(" failed | ")
	b.Write(strconv.AppendInt(numBuf[:0], int64(rep.Summary.Warned), 10))
	b.WriteString(" warnings (")
	b.Write(strconv.AppendInt(numBuf[:0], rep.DurationMS, 10))
	b.WriteString("ms)\n\n| Status | Check ID | Category | Time | Detail |\n| :--- | :--- | :--- | ---: | :--- |\n")

	for _, c := range rep.Checks {
		b.WriteString("| `")
		b.WriteString(statusBadgeUpper(c.Status))
		b.WriteString("` | `")
		b.WriteString(c.ID)
		b.WriteString("` | `")
		b.WriteString(c.Category)
		b.WriteString("` | ")
		b.Write(strconv.AppendInt(numBuf[:0], c.DurationMS, 10))
		b.WriteString("ms | ")
		b.WriteString(escapeMarkdownCell(c.Detail))
		b.WriteString(" |\n")
	}
	_, _ = io.WriteString(w, b.String())
}

func statusBadgeUpper(s CheckStatus) string {
	switch s {
	case StatusPass:
		return "PASS"
	case StatusFail:
		return "FAIL"
	case StatusWarn:
		return "WARN"
	default:
		return strings.ToUpper(string(s))
	}
}

func collapseNewlines(s string) string {
	if strings.IndexByte(s, '\n') < 0 && strings.IndexByte(s, '\r') < 0 {
		return s
	}
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.ReplaceAll(s, "\r", " ")
}

func escapeMarkdownCell(s string) string {
	s = collapseNewlines(strings.TrimSpace(s))
	if strings.IndexByte(s, '|') >= 0 {
		s = strings.ReplaceAll(s, "|", `\|`)
	}
	return s
}

func escapeMarkdownCode(s string) string {
	if strings.IndexByte(s, '`') >= 0 {
		return strings.ReplaceAll(s, "`", "'")
	}
	return s
}
