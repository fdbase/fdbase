package textutil

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// EstimateTokens computes a fast, zero-allocation, UTF-8-aware conservative token
// estimate for mixed ASCII/Latin and CJK text.
// Empty or whitespace-only strings return 0; all other non-empty strings return >= 1.
func EstimateTokens(text string) int {
	if text == "" {
		return 0
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return 0
	}
	var cjkCount, otherBytes int
	for _, r := range trimmed {
		if unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) {
			cjkCount++
		} else {
			n := utf8.RuneLen(r)
			if n < 1 {
				n = 1
			}
			otherBytes += n
		}
	}
	// ~1.33 CJK runes/token (~0.75 tokens/rune) and ~4 ASCII/other bytes/token.
	tokens := (cjkCount*3+3)/4 + (otherBytes+3)/4
	if tokens < 1 {
		return 1
	}
	return tokens
}
