package aiwiring

import (
	"slices"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
)

func resolveProgressiveSkills(
	skills []devstudio.Skill,
	userPrompt string,
	policy *conversations.AgentPolicy,
) []conversations.SkillPrompt {
	if len(skills) == 0 {
		return nil
	}
	var boundSet map[string]struct{}
	if policy != nil && len(policy.SkillSlugs) > 0 {
		boundSet = make(map[string]struct{}, len(policy.SkillSlugs))
		for _, s := range policy.SkillSlugs {
			if norm := normalizeLowerTrim(s); norm != "" {
				boundSet[norm] = struct{}{}
			}
		}
	}
	promptLower := strings.ToLower(userPrompt)
	hasSlash := strings.IndexByte(promptLower, '/') >= 0
	var slashTokens []string
	var slashTokenSet map[string]struct{}
	if hasSlash {
		slashTokens, slashTokenSet = extractPromptSlashTokens(promptLower)
	}
	out := make([]conversations.SkillPrompt, 0, len(skills))

	for _, sk := range skills {
		if strings.TrimSpace(sk.ContentMD) == "" {
			continue
		}
		fm, body := manifest.ParseSkillFrontmatter(sk.ContentMD)
		name := strings.TrimSpace(sk.Name)
		if name == "" || name == sk.Slug {
			if fmName := strings.TrimSpace(fm.Name); fmName != "" {
				name = fmName
			} else {
				name = sk.Slug
			}
		}
		desc := strings.TrimSpace(sk.Description)
		if desc == "" {
			desc = strings.TrimSpace(fm.Description)
		}

		slugLower := normalizeLowerTrim(sk.Slug)
		activated := false
		if len(boundSet) > 0 {
			_, activated = boundSet[slugLower]
		}
		if !activated && hasSlash && slugLower != "" {
			if allSlugWordBytes(slugLower) {
				if slashTokenSet != nil {
					_, activated = slashTokenSet[slugLower]
				} else {
					activated = slices.Contains(slashTokens, slugLower)
				}
			} else {
				activated = matchesSkillSlashCommand(promptLower, slugLower)
			}
		}
		if !activated && promptLower != "" {
			for _, kw := range fm.Triggers {
				k := normalizeLowerTrim(kw)
				if k != "" && strings.Contains(promptLower, k) {
					activated = true
					break
				}
			}
		}

		sp := conversations.SkillPrompt{
			Slug:         sk.Slug,
			Name:         name,
			Description:  desc,
			Triggers:     fm.Triggers,
			AllowedTools: fm.AllowedTools,
			Activated:    activated,
		}
		if activated {
			if body != "" {
				sp.PromptMD = body
			} else {
				sp.PromptMD = sk.ContentMD
			}
		}
		out = append(out, sp)
	}
	return out
}

func extractPromptSlashTokens(promptLower string) ([]string, map[string]struct{}) {
	var tokens []string
	var tokenSet map[string]struct{}
	add := func(tok string) {
		if tok == "" {
			return
		}
		if tokenSet != nil {
			tokenSet[tok] = struct{}{}
			return
		}
		if slices.Contains(tokens, tok) {
			return
		}
		if len(tokens) >= 8 {
			tokenSet = make(map[string]struct{}, 16)
			for _, prev := range tokens {
				tokenSet[prev] = struct{}{}
			}
			tokenSet[tok] = struct{}{}
			return
		}
		tokens = append(tokens, tok)
	}

	n := len(promptLower)
	for i := 0; i < n; {
		off := strings.IndexByte(promptLower[i:], '/')
		if off < 0 {
			break
		}
		idx := i + off
		i = idx + 1
		if idx > 0 && isSlugWordByte(promptLower[idx-1]) {
			continue
		}
		start := idx + 1
		end := start
		for end < n && isSlugWordByte(promptLower[end]) {
			end++
		}
		if end > start {
			add(promptLower[start:end])
		}
		const skillPrefix = "skill:"
		if start+len(skillPrefix) < n && promptLower[start:start+len(skillPrefix)] == skillPrefix {
			sStart := start + len(skillPrefix)
			sEnd := sStart
			for sEnd < n && isSlugWordByte(promptLower[sEnd]) {
				sEnd++
			}
			if sEnd > sStart {
				add(promptLower[sStart:sEnd])
			}
		}
	}
	return tokens, tokenSet
}

func allSlugWordBytes(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isSlugWordByte(s[i]) {
			return false
		}
	}
	return true
}

func matchesSkillSlashCommand(promptLower, slugLower string) bool {
	if promptLower == "" || slugLower == "" {
		return false
	}
	return matchesSlashPrefixed(promptLower, "/", slugLower) || matchesSlashPrefixed(promptLower, "/skill:", slugLower)
}

func matchesSlashPrefixed(promptLower, prefix, slugLower string) bool {
	pLen := len(prefix)
	sLen := len(slugLower)
	need := pLen + sLen
	n := len(promptLower)
	if n < need {
		return false
	}
	for start := 0; start <= n-need; {
		off := strings.Index(promptLower[start:], prefix)
		if off < 0 {
			return false
		}
		idx := start + off
		start = idx + 1
		if idx+need > n {
			return false
		}
		if promptLower[idx+pLen:idx+need] != slugLower {
			continue
		}
		validStart := idx == 0 || !isSlugWordByte(promptLower[idx-1])
		end := idx + need
		validEnd := end == n || !isSlugWordByte(promptLower[end])
		if validStart && validEnd {
			return true
		}
	}
	return false
}

func isSlugWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
}
