package main

// ruleBitset supports up to 128 rules without uint32 bitmask overflow (zero heap allocations).
type ruleBitset [2]uint64

func (b *ruleBitset) set(idx int) {
	if idx < 0 || idx >= 128 {
		return
	}
	b[idx/64] |= uint64(1) << uint(idx%64)
}

func (b ruleBitset) has(idx int) bool {
	if idx < 0 || idx >= 128 {
		return false
	}
	return b[idx/64]&(uint64(1)<<uint(idx%64)) != 0
}

func (b ruleBitset) isZero() bool {
	return b[0] == 0 && b[1] == 0
}

func (b ruleBitset) and(other ruleBitset) ruleBitset {
	return ruleBitset{b[0] & other[0], b[1] & other[1]}
}

type acByteSeq interface {
	~string | ~[]byte
}

// asciiAhoCorasick is a compact, zero-allocation single-pass branchless ASCII case-insensitive
// multi-pattern automaton that returns a 128-bit bitset of matching rule indices in O(len(s)).
// Uses [256]uint16 transitions with pre-folded A-Z -> a-z and 4-byte unrolled root-state fast skip.
type asciiAhoCorasick struct {
	next       [][256]uint16
	mask0      []uint64
	mask1      []uint64
	singleWord bool
}

func buildASCIIAhoCorasick(ruleHints [][][]byte) *asciiAhoCorasick {
	ac := &asciiAhoCorasick{
		next:       make([][256]uint16, 1),
		mask0:      make([]uint64, 1),
		mask1:      make([]uint64, 1),
		singleWord: len(ruleHints) <= 64,
	}
	for ruleIdx, hints := range ruleHints {
		var bit ruleBitset
		bit.set(ruleIdx)
		for _, h := range hints {
			cur := uint16(0)
			for _, b := range h {
				if b >= 'A' && b <= 'Z' {
					b += 32
				}
				if b >= 128 {
					continue
				}
				nxt := ac.next[cur][b]
				if nxt == 0 {
					nxt = uint16(len(ac.next))
					ac.next = append(ac.next, [256]uint16{})
					ac.mask0 = append(ac.mask0, 0)
					ac.mask1 = append(ac.mask1, 0)
					ac.next[cur][b] = nxt
				}
				cur = nxt
			}
			ac.mask0[cur] |= bit[0]
			ac.mask1[cur] |= bit[1]
		}
	}
	// BFS to build failure links and complete DFA transitions for O(1) byte step.
	fail := make([]uint16, len(ac.next))
	queue := make([]uint16, 0, len(ac.next))
	for c := 0; c < 128; c++ {
		if nxt := ac.next[0][c]; nxt != 0 {
			queue = append(queue, nxt)
		}
	}
	for head := 0; head < len(queue); head++ {
		u := queue[head]
		f := fail[u]
		ac.mask0[u] |= ac.mask0[f]
		ac.mask1[u] |= ac.mask1[f]
		for c := 0; c < 128; c++ {
			if v := ac.next[u][c]; v != 0 {
				fail[v] = ac.next[f][c]
				queue = append(queue, v)
			} else {
				ac.next[u][c] = ac.next[f][c]
			}
		}
	}
	// Pre-fold uppercase A-Z -> a-z; non-ASCII entries [128..255] remain 0 (reset to root).
	for u := range ac.next {
		for c := byte('A'); c <= 'Z'; c++ {
			ac.next[u][c] = ac.next[u][c+32]
		}
	}
	return ac
}

// matchMask scans s in a single zero-alloc linear pass with 4-byte unrolled root-state skipping.
func (ac *asciiAhoCorasick) matchMask(s string) (ruleBitset, bool) {
	return matchMaskSeq(ac, s)
}

// matchMaskBytes scans a byte slice directly with zero heap allocations (no string copy).
func (ac *asciiAhoCorasick) matchMaskBytes(data []byte) (ruleBitset, bool) {
	return matchMaskSeq(ac, data)
}

func matchMaskSeq[T acByteSeq](ac *asciiAhoCorasick, s T) (mask ruleBitset, hasNonASCII bool) {
	n := len(s)
	if n == 0 {
		return mask, false
	}
	next := ac.next
	root := &next[0]
	m0 := ac.mask0
	m1 := ac.mask1
	single := ac.singleWord
	var state uint16
	var nonASCII byte
	var lo, hi uint64

	for i := 0; i < n; {
		if state == 0 {
			for i+4 <= n {
				b0, b1, b2, b3 := s[i], s[i+1], s[i+2], s[i+3]
				nonASCII |= b0 | b1 | b2 | b3
				if root[b0]|root[b1]|root[b2]|root[b3] != 0 {
					break
				}
				i += 4
			}
			if i >= n {
				break
			}
		}
		b := s[i]
		nonASCII |= b
		state = next[state][b]
		lo |= m0[state]
		if !single {
			hi |= m1[state]
		}
		i++
	}
	mask[0] = lo
	mask[1] = hi
	return mask, nonASCII >= 0x80
}

// matchMaskBytesFoldNUL scans data treating NUL bytes (0x00) as spaces (' ') with zero allocations.
func (ac *asciiAhoCorasick) matchMaskBytesFoldNUL(data []byte) (mask ruleBitset, hasNonASCII bool) {
	next := ac.next
	m0 := ac.mask0
	m1 := ac.mask1
	single := ac.singleWord
	var state uint16
	var nonASCII byte
	var lo, hi uint64
	for _, b := range data {
		if b == 0 {
			b = ' '
		}
		nonASCII |= b
		state = next[state][b]
		lo |= m0[state]
		if !single {
			hi |= m1[state]
		}
	}
	mask[0] = lo
	mask[1] = hi
	return mask, nonASCII >= 0x80
}
