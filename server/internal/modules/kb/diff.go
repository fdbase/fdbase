package kb

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	myersDiffContextLines = 3
	myersMaxEditDistance  = 2000
	diffTruncatedSuffix   = "\n... [diff truncated]\n"
)

type diffOpKind uint8

const (
	diffOpEqual diffOpKind = iota
	diffOpDelete
	diffOpInsert
)

type diffOp struct {
	kind diffOpKind
	line string
	oldI int // 0-based index in oldLines (valid for Equal/Delete)
	newI int // 0-based index in newLines (valid for Equal/Insert)
}

// buildMyersUnifiedDiff produces a standard multi-hunk unified diff using the Myers O((N+M)D)
// shortest-edit-script algorithm with UTF-8 and line-boundary safe truncation.
func buildMyersUnifiedDiff(relPath string, oldVer, newVer int, oldText, newText string) (diffText string, summary string) {
	oldLines := splitLinesForDiff(oldText)
	newLines := splitLinesForDiff(newText)

	oldLabel := fmt.Sprintf("a/%s (v%d)", relPath, oldVer)
	if oldVer == 0 {
		oldLabel = "/dev/null"
	}

	// Trim common prefix and suffix before running Myers to minimize D on large documents.
	prefix := 0
	for prefix < len(oldLines) && prefix < len(newLines) && oldLines[prefix] == newLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(oldLines)-prefix && suffix < len(newLines)-prefix &&
		oldLines[len(oldLines)-1-suffix] == newLines[len(newLines)-1-suffix] {
		suffix++
	}

	midOld := oldLines[prefix : len(oldLines)-suffix]
	midNew := newLines[prefix : len(newLines)-suffix]

	midOps := computeMyersOps(midOld, midNew, prefix, prefix)

	var ops []diffOp
	ops = make([]diffOp, 0, prefix+len(midOps)+suffix)
	for i := 0; i < prefix; i++ {
		ops = append(ops, diffOp{kind: diffOpEqual, line: oldLines[i], oldI: i, newI: i})
	}
	ops = append(ops, midOps...)
	oldSufStart := len(oldLines) - suffix
	newSufStart := len(newLines) - suffix
	for i := 0; i < suffix; i++ {
		ops = append(ops, diffOp{kind: diffOpEqual, line: oldLines[oldSufStart+i], oldI: oldSufStart + i, newI: newSufStart + i})
	}

	added := 0
	removed := 0
	for _, op := range ops {
		switch op.kind {
		case diffOpInsert:
			added++
		case diffOpDelete:
			removed++
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "--- %s\n+++ b/%s (v%d)\n", oldLabel, relPath, newVer)

	// Group changed operations into unified hunks with myersDiffContextLines context.
	if added == 0 && removed == 0 {
		fmt.Fprintf(&b, "@@ -1,%d +1,%d @@\n", len(oldLines), len(newLines))
		ctxLimit := min(len(oldLines), myersDiffContextLines)
		for i := 0; i < ctxLimit; i++ {
			b.WriteByte(' ')
			b.WriteString(oldLines[i])
			b.WriteByte('\n')
		}
	} else {
		hunks := buildDiffHunks(ops, myersDiffContextLines)
		for _, h := range hunks {
			oldStart, oldCount, newStart, newCount := hunkHeaderRange(ops, h.start, h.end)
			fmt.Fprintf(&b, "@@ -%d,%d +%d,%d @@\n", oldStart, oldCount, newStart, newCount)
			for i := h.start; i < h.end; i++ {
				op := ops[i]
				switch op.kind {
				case diffOpEqual:
					b.WriteByte(' ')
				case diffOpDelete:
					b.WriteByte('-')
				case diffOpInsert:
					b.WriteByte('+')
				}
				b.WriteString(op.line)
				b.WriteByte('\n')
			}
			// Early exit once we already have more bytes than the cap to save CPU/RAM on huge diffs.
			if b.Len() > maxUnifiedDiffBytes+4096 {
				break
			}
		}
	}

	diffText = truncateDiffUTF8Safe(b.String(), maxUnifiedDiffBytes)
	if oldVer == 0 {
		summary = fmt.Sprintf("Initial publish of %s (v%d): +%d lines", relPath, newVer, added)
	} else {
		summary = fmt.Sprintf("Update %s (v%d -> v%d): +%d / -%d lines", relPath, oldVer, newVer, added, removed)
	}
	return diffText, summary
}

type diffHunkSpan struct {
	start int
	end   int
}

func buildDiffHunks(ops []diffOp, ctxLines int) []diffHunkSpan {
	var hunks []diffHunkSpan
	n := len(ops)
	i := 0
	for i < n {
		if ops[i].kind == diffOpEqual {
			i++
			continue
		}
		hStart := max(i-ctxLines, 0)
		hEnd := min(i+1+ctxLines, n)
		j := i + 1
		for j < n {
			if ops[j].kind != diffOpEqual {
				if j-ctxLines <= hEnd {
					hEnd = min(j+1+ctxLines, n)
				} else {
					break
				}
			}
			j++
		}
		hunks = append(hunks, diffHunkSpan{start: hStart, end: hEnd})
		i = j
	}
	return hunks
}

func hunkHeaderRange(ops []diffOp, start, end int) (oldStart, oldCount, newStart, newCount int) {
	oldFirst := -1
	newFirst := -1
	for i := start; i < end; i++ {
		switch ops[i].kind {
		case diffOpEqual:
			if oldFirst < 0 {
				oldFirst = ops[i].oldI
			}
			if newFirst < 0 {
				newFirst = ops[i].newI
			}
			oldCount++
			newCount++
		case diffOpDelete:
			if oldFirst < 0 {
				oldFirst = ops[i].oldI
			}
			oldCount++
		case diffOpInsert:
			if newFirst < 0 {
				newFirst = ops[i].newI
			}
			newCount++
		}
	}
	if oldCount == 0 {
		oldStart = 0
	} else if oldFirst >= 0 {
		oldStart = oldFirst + 1
	} else {
		oldStart = 1
	}
	if newCount == 0 {
		newStart = 0
	} else if newFirst >= 0 {
		newStart = newFirst + 1
	} else {
		newStart = 1
	}
	return oldStart, oldCount, newStart, newCount
}

// computeMyersOps computes the shortest edit script between a and b using Myers' algorithm,
// falling back to simple replace if edit distance exceeds myersMaxEditDistance.
func computeMyersOps(a, b []string, oldOffset, newOffset int) []diffOp {
	n := len(a)
	m := len(b)
	if n == 0 && m == 0 {
		return nil
	}
	if n == 0 {
		ops := make([]diffOp, m)
		for j, line := range b {
			ops[j] = diffOp{kind: diffOpInsert, line: line, newI: newOffset + j}
		}
		return ops
	}
	if m == 0 {
		ops := make([]diffOp, n)
		for i, line := range a {
			ops[i] = diffOp{kind: diffOpDelete, line: line, oldI: oldOffset + i}
		}
		return ops
	}

	maxD := n + m
	if maxD > myersMaxEditDistance {
		maxD = myersMaxEditDistance
	}
	offset := maxD
	v := make([]int, 2*maxD+1)
	trace := make([][]int, 0, min(maxD+1, 256))

	found := false
	for d := 0; d <= maxD; d++ {
		snap := make([]int, 2*d+1)
		copy(snap, v[offset-d:offset+d+1])
		trace = append(trace, snap)

		for k := -d; k <= d; k += 2 {
			var x int
			if k == -d || (k != d && v[offset+k-1] < v[offset+k+1]) {
				x = v[offset+k+1]
			} else {
				x = v[offset+k-1] + 1
			}
			y := x - k
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
			}
			v[offset+k] = x
			if x >= n && y >= m {
				found = true
				break
			}
		}
		if found {
			break
		}
	}

	if !found {
		// Bounded fallback for extreme divergence (> myersMaxEditDistance edits).
		ops := make([]diffOp, 0, n+m)
		for i, line := range a {
			ops = append(ops, diffOp{kind: diffOpDelete, line: line, oldI: oldOffset + i})
		}
		for j, line := range b {
			ops = append(ops, diffOp{kind: diffOpInsert, line: line, newI: newOffset + j})
		}
		return ops
	}

	// Backtrack from (n, m) to (0, 0).
	rev := make([]diffOp, 0, n+m)
	x, y := n, m
	for d := len(trace) - 1; d >= 0; d-- {
		snap := trace[d]
		k := x - y
		var prevK int
		if d == 0 {
			prevK = 0
		} else if k == -d || (k != d && snap[k-1+d] < snap[k+1+d]) {
			prevK = k + 1
		} else {
			prevK = k - 1
		}
		var prevX int
		if d > 0 {
			prevX = snap[prevK+d]
		}
		prevY := prevX - prevK

		for x > prevX && y > prevY {
			x--
			y--
			rev = append(rev, diffOp{kind: diffOpEqual, line: a[x], oldI: oldOffset + x, newI: newOffset + y})
		}
		if d > 0 {
			if x == prevX {
				y--
				rev = append(rev, diffOp{kind: diffOpInsert, line: b[y], newI: newOffset + y})
			} else {
				x--
				rev = append(rev, diffOp{kind: diffOpDelete, line: a[x], oldI: oldOffset + x})
			}
		}
	}

	// Reverse into forward order.
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

// truncateDiffUTF8Safe truncates diffText to at most maxBytes at a line boundary (or valid UTF-8
// rune boundary if a single line exceeds maxBytes) so multi-byte Chinese characters are never split.
func truncateDiffUTF8Safe(diffText string, maxBytes int) string {
	if len(diffText) <= maxBytes {
		return diffText
	}
	budget := maxBytes - len(diffTruncatedSuffix)
	if budget <= 0 {
		return diffTruncatedSuffix
	}
	// Prefer cutting cleanly at the last newline within budget.
	if nl := strings.LastIndexByte(diffText[:budget], '\n'); nl > 0 {
		return diffText[:nl] + diffTruncatedSuffix
	}
	// Fallback: cut at a valid UTF-8 rune boundary.
	cut := budget
	for cut > 0 && !utf8.RuneStart(diffText[cut]) {
		cut--
	}
	return diffText[:cut] + diffTruncatedSuffix
}

func splitLinesForDiff(s string) []string {
	if s == "" {
		return nil
	}
	normalized := strings.ReplaceAll(s, "\r\n", "\n")
	return strings.Split(strings.TrimSuffix(normalized, "\n"), "\n")
}
