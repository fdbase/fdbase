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

func (b ruleBitset) or(other ruleBitset) ruleBitset {
	return ruleBitset{b[0] | other[0], b[1] | other[1]}
}

func (b ruleBitset) and(other ruleBitset) ruleBitset {
	return ruleBitset{b[0] & other[0], b[1] & other[1]}
}

// asciiAhoCorasick is a compact, zero-allocation single-pass ASCII case-insensitive
// multi-pattern automaton that returns a 128-bit bitset of matching rule indices in O(len(s)).
type asciiAhoCorasick struct {
	next [][128]int32
	mask []ruleBitset
}

func buildASCIIAhoCorasick(ruleHints [][][]byte) *asciiAhoCorasick {
	ac := &asciiAhoCorasick{
		next: make([][128]int32, 1),
		mask: make([]ruleBitset, 1),
	}
	for ruleIdx, hints := range ruleHints {
		for _, h := range hints {
			cur := int32(0)
			for _, b := range h {
				if b >= 'A' && b <= 'Z' {
					b += 32
				}
				if b >= 128 {
					continue
				}
				nxt := ac.next[cur][b]
				if nxt == 0 {
					nxt = int32(len(ac.next))
					ac.next = append(ac.next, [128]int32{})
					ac.mask = append(ac.mask, ruleBitset{})
					ac.next[cur][b] = nxt
				}
				cur = nxt
			}
			ac.mask[cur].set(ruleIdx)
		}
	}
	// BFS to build failure links and complete DFA transitions for O(1) byte step.
	fail := make([]int32, len(ac.next))
	queue := make([]int32, 0, len(ac.next))
	for c := 0; c < 128; c++ {
		if nxt := ac.next[0][c]; nxt != 0 {
			queue = append(queue, nxt)
		}
	}
	for head := 0; head < len(queue); head++ {
		u := queue[head]
		f := fail[u]
		ac.mask[u] = ac.mask[u].or(ac.mask[f])
		for c := 0; c < 128; c++ {
			if v := ac.next[u][c]; v != 0 {
				fail[v] = ac.next[f][c]
				queue = append(queue, v)
			} else {
				ac.next[u][c] = ac.next[f][c]
			}
		}
	}
	return ac
}

// matchMask scans s in a single zero-alloc linear pass, folding ASCII A-Z -> a-z inline.
// Returns the 128-bit bitset of matched rules and whether any non-ASCII byte (>= 0x80) appeared.
func (ac *asciiAhoCorasick) matchMask(s string) (mask ruleBitset, hasNonASCII bool) {
	state := int32(0)
	next := ac.next
	masks := ac.mask
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b >= 128 {
			hasNonASCII = true
			state = 0
			continue
		}
		if b >= 'A' && b <= 'Z' {
			b += 32
		}
		state = next[state][b]
		mask = mask.or(masks[state])
	}
	return mask, hasNonASCII
}
