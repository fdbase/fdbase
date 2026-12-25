package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const maxConformanceFormulaNodes = 200

type formulaFuncArity struct {
	minArgs int
	maxArgs int // -1 means variadic
}

var conformanceFormulaFuncs = map[string]formulaFuncArity{
	"FX":       {3, 4},
	"ROUND":    {1, 2},
	"ABS":      {1, 1},
	"CEIL":     {1, 1},
	"FLOOR":    {1, 1},
	"MIN":      {1, -1},
	"MAX":      {1, -1},
	"SUM":      {1, -1},
	"AVG":      {1, -1},
	"COUNT":    {1, -1},
	"IF":       {3, 3},
	"COALESCE": {1, -1},
	"EMPTY":    {1, 1},
	"CONCAT":   {1, -1},
	"LEN":      {1, 1},
	"UPPER":    {1, 1},
	"LOWER":    {1, 1},
	"TRIM":     {1, 1},
	"CONTAINS": {2, 2},
	"REPLACE":  {3, 3},
	"LEFT":     {2, 2},
	"RIGHT":    {2, 2},
	"TODAY":    {0, 0},
	"NOW":      {0, 0},
	"DATEDIFF": {2, 3},
	"DATEADD":  {2, 3},
	"YEAR":     {1, 1},
	"MONTH":    {1, 1},
	"DAY":      {1, 1},
}

var conformanceValidFieldTypes = map[string]string{
	"text":          "text",
	"long_text":     "long_text",
	"number":        "number",
	"currency":      "currency",
	"percent":       "percent",
	"date":          "date",
	"datetime":      "datetime",
	"checkbox":      "checkbox",
	"single_select": "single_select",
	"multi_select":  "multi_select",
	"url":           "url",
	"email":         "email",
	"user":          "user",
	"attachment":    "attachment",
	"auto_number":   "auto_number",
	"link":          "link",
	"lookup":        "lookup",
	"rollup":        "rollup",
	"formula":       "formula",
	"ai":            "ai",
	// Compatibility aliases matching tables.NormalizeFieldType:
	"relation":     "link",
	"object_ref":   "link",
	"select":       "single_select",
	"string":       "text",
	"phone":        "text",
	"button":       "text",
	"json":         "long_text",
	"uri":          "url",
	"integer":      "number",
	"int":          "number",
	"float":        "number",
	"rating":       "number",
	"boolean":      "checkbox",
	"bool":         "checkbox",
	"created_time": "datetime",
	"updated_time": "datetime",
	"timestamp":    "datetime",
	"timestamptz":  "datetime",
	"created_by":   "user",
	"updated_by":   "user",
}

var conformanceValidViewKinds = map[string]bool{
	"grid":      true,
	"kanban":    true,
	"calendar":  true,
	"gallery":   true,
	"form":      true,
	"gantt":     true,
	"dashboard": true,
}

var (
	conformanceFieldKeyRe         = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)
	conformanceSemVerConstraintRe = regexp.MustCompile(`^(?:>=|<=|>|<|=|\^|~)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)
)

type fitoutTableDef struct {
	Slug   string `json:"slug"`
	Name   string `json:"name"`
	Fields []struct {
		FieldKey string          `json:"field_key"`
		Key      string          `json:"key"`
		Name     string          `json:"name"`
		Type     string          `json:"type"`
		Options  json.RawMessage `json:"options"`
	} `json:"fields"`
	Views []struct {
		Slug string `json:"slug"`
		Name string `json:"name"`
		Type string `json:"type"`
		Kind string `json:"kind"`
	} `json:"views"`
}

type fitoutSpecCoreVersion struct {
	RequiresCoreVersion string `json:"requires_core_version"`
}

func validateRequiresCoreVersionConstraint(raw, enforceHostVersion string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fmt.Errorf("requires_core_version must be a non-empty SemVer constraint")
	}
	normalized := strings.ReplaceAll(trimmed, ",", " ")
	tokens := strings.Fields(normalized)
	if len(tokens) == 0 {
		return fmt.Errorf("requires_core_version %q is empty", raw)
	}
	for _, tok := range tokens {
		if tok == "*" {
			continue
		}
		if !conformanceSemVerConstraintRe.MatchString(tok) {
			return fmt.Errorf("invalid requires_core_version constraint token %q", tok)
		}
	}
	if hostVer := strings.TrimSpace(enforceHostVersion); hostVer != "" && trimmed != "*" {
		if err := extsdk.ValidateHostSDKRange(hostVer, trimmed); err != nil {
			return fmt.Errorf("requires_core_version %q incompatible with host core version %q: %v", trimmed, hostVer, err)
		}
	}
	return nil
}

// checkFitoutTablesAndCoreVersion validates fitout.json requires_core_version syntax (and optional
// host version compatibility), and for every tables/*.json validates field types, the 7 canonical
// view kinds, and every formula field's expression syntax and whitelisted function arities (including FX 3..4 args).
func checkFitoutTablesAndCoreVersion(bundleDir, enforceCoreVersion string) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.tables_contract",
		Category: "tables",
		Name:     "Fit-Out Tables Formula Engine, 7 Views & Core Version Contract",
		Required: true,
	}

	var findings []fitoutFinding
	checkedCoreVersion := false

	// 1. Validate fitout.json requires_core_version when present.
	fitoutPath := filepath.Join(bundleDir, "fitout.json")
	if rawSpec, err := os.ReadFile(fitoutPath); err == nil {
		var rawObj map[string]any
		if uErr := json.Unmarshal(rawSpec, &rawObj); uErr == nil && rawObj != nil {
			if rawVal, exists := rawObj["requires_core_version"]; exists && rawVal != nil {
				checkedCoreVersion = true
				s, ok := rawVal.(string)
				if !ok {
					findings = append(findings, fitoutFinding{
						RuleID: "CORE-VER-001",
						File:   "fitout.json",
						Detail: "requires_core_version must be a string",
					})
				} else if vErr := validateRequiresCoreVersionConstraint(s, enforceCoreVersion); vErr != nil {
					findings = append(findings, fitoutFinding{
						RuleID: "CORE-VER-002",
						File:   "fitout.json",
						Detail: vErr.Error(),
					})
				}
			}
		}
	}

	// 2. Scan tables/*.json.
	tablesDir := filepath.Join(bundleDir, "tables")
	tableCount := 0
	formulaCount := 0
	viewCount := 0

	if entries, err := os.ReadDir(tablesDir); err == nil {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".json") {
				names = append(names, e.Name())
			}
		}
		sort.Strings(names)

		for _, name := range names {
			tableCount++
			rel := filepath.ToSlash(filepath.Join("tables", name))
			raw, readErr := os.ReadFile(filepath.Join(tablesDir, name))
			if readErr != nil {
				findings = append(findings, fitoutFinding{
					RuleID: "TBL-READ-001",
					File:   rel,
					Detail: readErr.Error(),
				})
				continue
			}
			var tbl fitoutTableDef
			if uErr := json.Unmarshal(raw, &tbl); uErr != nil {
				findings = append(findings, fitoutFinding{
					RuleID: "TBL-JSON-001",
					File:   rel,
					Detail: fmt.Sprintf("invalid table JSON: %v", uErr),
				})
				continue
			}

			declaredFields := make(map[string]bool, len(tbl.Fields))
			for i, f := range tbl.Fields {
				fk := strings.TrimSpace(f.FieldKey)
				if fk == "" {
					fk = strings.TrimSpace(f.Key)
				}
				if !conformanceFieldKeyRe.MatchString(fk) {
					findings = append(findings, fitoutFinding{
						RuleID: "TBL-FIELD-001",
						File:   rel,
						Detail: fmt.Sprintf("fields[%d] invalid field_key %q", i, fk),
					})
				} else {
					declaredFields[fk] = true
				}
				rawType := strings.ToLower(strings.TrimSpace(f.Type))
				normType, ok := conformanceValidFieldTypes[rawType]
				if !ok {
					findings = append(findings, fitoutFinding{
						RuleID: "TBL-FIELD-002",
						File:   rel,
						Detail: fmt.Sprintf("field %q uses unsupported type %q", fk, f.Type),
					})
					continue
				}
				if normType == "formula" {
					formulaCount++
					exprStr := extractTableFormulaExpr(f.Options)
					if exprStr == "" {
						findings = append(findings, fitoutFinding{
							RuleID: "TBL-FORMULA-001",
							File:   rel,
							Detail: fmt.Sprintf("formula field %q missing options.expression", fk),
						})
					} else {
						refs, fErr := validateConformanceFormula(exprStr)
						if fErr != nil {
							findings = append(findings, fitoutFinding{
								RuleID: "TBL-FORMULA-002",
								File:   rel,
								Detail: fmt.Sprintf("formula field %q invalid expression: %v", fk, fErr),
							})
						} else {
							// Collect field-reference checks after all fields are indexed below.
							_ = refs
						}
					}
				}
			}

			// Verify formula fld_* references resolve to declared fields in the same table.
			for _, f := range tbl.Fields {
				if conformanceValidFieldTypes[strings.ToLower(strings.TrimSpace(f.Type))] != "formula" {
					continue
				}
				exprStr := extractTableFormulaExpr(f.Options)
				if exprStr == "" {
					continue
				}
				refs, fErr := validateConformanceFormula(exprStr)
				if fErr != nil {
					continue
				}
				for _, ref := range refs {
					if strings.HasPrefix(ref, "fld_") && !declaredFields[ref] {
						findings = append(findings, fitoutFinding{
							RuleID: "TBL-FORMULA-003",
							File:   rel,
							Detail: fmt.Sprintf("formula field %q references undeclared field %q", f.FieldKey, ref),
						})
					}
				}
			}

			// Validate views enum against the 7 canonical table view kinds.
			for i, v := range tbl.Views {
				viewCount++
				vk := strings.ToLower(strings.TrimSpace(v.Type))
				if vk == "" {
					vk = strings.ToLower(strings.TrimSpace(v.Kind))
				}
				if !conformanceValidViewKinds[vk] {
					findings = append(findings, fitoutFinding{
						RuleID: "TBL-VIEW-001",
						File:   rel,
						Detail: fmt.Sprintf("views[%d](%s) uses unsupported view kind %q (allowed: grid, kanban, calendar, gallery, form, gantt, dashboard)", i, v.Slug, vk),
					})
				}
			}
		}
	}

	if len(findings) > 0 {
		res.Status = StatusFail
		res.Detail = formatFitoutFindings("table/formula contract violation(s)", findings)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	if tableCount == 0 {
		if checkedCoreVersion {
			res.Detail = "fitout.json requires_core_version verified; no tables/*.json present"
		} else {
			res.Detail = "no tables/*.json present (optional)"
		}
	} else {
		res.Detail = fmt.Sprintf("%d table schema(s), %d formula expression(s), and %d view(s) verified against FDBase formula & 7-view contract", tableCount, formulaCount, viewCount)
	}
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func extractTableFormulaExpr(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var opts map[string]any
	if err := json.Unmarshal(raw, &opts); err != nil || opts == nil {
		return ""
	}
	for _, k := range []string{"expression", "formula"} {
		if val, ok := opts[k]; ok {
			if s, ok := val.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					return trimmed
				}
			}
		}
	}
	return ""
}

// --- Pure-stdlib Recursive-Descent Formula Sandbox Parser & Arity Validator ---
// Mirrors server/internal/modules/tables/formula.go grammar, AST node cap (200),
// whitelisted 29 business functions, and exact arity constraints (including FX 3..4 args).

type fTokKind int

const (
	fTokEOF fTokKind = iota
	fTokIdent
	fTokNumber
	fTokString
	fTokLParen
	fTokRParen
	fTokLBracket
	fTokRBracket
	fTokComma
	fTokQuestion
	fTokColon
	fTokDot
	fTokOp
)

type fToken struct {
	kind fTokKind
	val  string
	pos  int
}

func tokenizeFormula(src string) ([]fToken, error) {
	var toks []fToken
	i := 0
	n := len(src)
	for i < n {
		c := src[i]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
			i++
			continue
		}
		start := i
		switch c {
		case '(':
			toks = append(toks, fToken{fTokLParen, "(", start})
			i++
		case ')':
			toks = append(toks, fToken{fTokRParen, ")", start})
			i++
		case '[':
			toks = append(toks, fToken{fTokLBracket, "[", start})
			i++
		case ']':
			toks = append(toks, fToken{fTokRBracket, "]", start})
			i++
		case ',':
			toks = append(toks, fToken{fTokComma, ",", start})
			i++
		case '?':
			toks = append(toks, fToken{fTokQuestion, "?", start})
			i++
		case ':':
			toks = append(toks, fToken{fTokColon, ":", start})
			i++
		case '.':
			toks = append(toks, fToken{fTokDot, ".", start})
			i++
		case '"', '\'':
			quote := c
			i++
			var sb strings.Builder
			closed := false
			for i < n {
				ch := src[i]
				if ch == '\\' && i+1 < n {
					sb.WriteByte(src[i+1])
					i += 2
					continue
				}
				if ch == quote {
					closed = true
					i++
					break
				}
				sb.WriteByte(ch)
				i++
			}
			if !closed {
				return nil, fmt.Errorf("unterminated string literal at pos %d", start)
			}
			toks = append(toks, fToken{fTokString, sb.String(), start})
		case '+', '-', '*', '/', '%':
			toks = append(toks, fToken{fTokOp, string(c), start})
			i++
		case '!', '=', '<', '>':
			if i+1 < n && src[i+1] == '=' {
				toks = append(toks, fToken{fTokOp, src[i : i+2], start})
				i += 2
			} else if c == '=' {
				return nil, fmt.Errorf("unexpected '=' at pos %d (use '==' for equality)", start)
			} else {
				toks = append(toks, fToken{fTokOp, string(c), start})
				i++
			}
		case '&', '|':
			if i+1 < n && src[i+1] == c {
				toks = append(toks, fToken{fTokOp, src[i : i+2], start})
				i += 2
			} else {
				return nil, fmt.Errorf("unexpected operator %q at pos %d", string(c), start)
			}
		default:
			if c >= '0' && c <= '9' {
				i++
				seenDot := false
				for i < n {
					if src[i] >= '0' && src[i] <= '9' {
						i++
					} else if src[i] == '.' && !seenDot {
						seenDot = true
						i++
					} else {
						break
					}
				}
				toks = append(toks, fToken{fTokNumber, src[start:i], start})
			} else if c == '_' || unicode.IsLetter(rune(c)) {
				i++
				for i < n && (src[i] == '_' || unicode.IsLetter(rune(src[i])) || (src[i] >= '0' && src[i] <= '9')) {
					i++
				}
				toks = append(toks, fToken{fTokIdent, src[start:i], start})
			} else {
				return nil, fmt.Errorf("unexpected character %q at pos %d", string(c), start)
			}
		}
	}
	toks = append(toks, fToken{fTokEOF, "", n})
	return toks, nil
}

type formulaParser struct {
	toks   []fToken
	pos    int
	nodes  int
	idents map[string]struct{}
}

func (p *formulaParser) cur() fToken { return p.toks[p.pos] }
func (p *formulaParser) bump()       { p.pos++ }

func (p *formulaParser) countNode() error {
	p.nodes++
	if p.nodes > maxConformanceFormulaNodes {
		return fmt.Errorf("formula exceeds max AST node budget (%d)", maxConformanceFormulaNodes)
	}
	return nil
}

func validateConformanceFormula(expression string) ([]string, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return nil, fmt.Errorf("empty formula expression")
	}
	toks, err := tokenizeFormula(trimmed)
	if err != nil {
		return nil, err
	}
	p := &formulaParser{
		toks:   toks,
		idents: make(map[string]struct{}),
	}
	if err := p.parseTernary(); err != nil {
		return nil, err
	}
	if p.cur().kind != fTokEOF {
		return nil, fmt.Errorf("unexpected token %q at pos %d", p.cur().val, p.cur().pos)
	}
	out := make([]string, 0, len(p.idents))
	for id := range p.idents {
		out = append(out, id)
	}
	sort.Strings(out)
	return out, nil
}

func (p *formulaParser) parseTernary() error {
	if err := p.parseOr(); err != nil {
		return err
	}
	if p.cur().kind == fTokQuestion {
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		if err := p.parseTernary(); err != nil {
			return err
		}
		if p.cur().kind != fTokColon {
			return fmt.Errorf("expected ':' in ternary expression at pos %d", p.cur().pos)
		}
		p.bump()
		if err := p.parseTernary(); err != nil {
			return err
		}
	}
	return nil
}

func (p *formulaParser) parseOr() error {
	if err := p.parseAnd(); err != nil {
		return err
	}
	for p.cur().kind == fTokOp && p.cur().val == "||" {
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		if err := p.parseAnd(); err != nil {
			return err
		}
	}
	return nil
}

func (p *formulaParser) parseAnd() error {
	if err := p.parseComparison(); err != nil {
		return err
	}
	for p.cur().kind == fTokOp && p.cur().val == "&&" {
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		if err := p.parseComparison(); err != nil {
			return err
		}
	}
	return nil
}

func (p *formulaParser) parseComparison() error {
	if err := p.parseAdditive(); err != nil {
		return err
	}
	for p.cur().kind == fTokOp {
		switch p.cur().val {
		case "==", "!=", "<", "<=", ">", ">=":
			if err := p.countNode(); err != nil {
				return err
			}
			p.bump()
			if err := p.parseAdditive(); err != nil {
				return err
			}
		default:
			return nil
		}
	}
	return nil
}

func (p *formulaParser) parseAdditive() error {
	if err := p.parseMultiplicative(); err != nil {
		return err
	}
	for p.cur().kind == fTokOp && (p.cur().val == "+" || p.cur().val == "-") {
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		if err := p.parseMultiplicative(); err != nil {
			return err
		}
	}
	return nil
}

func (p *formulaParser) parseMultiplicative() error {
	if err := p.parseUnary(); err != nil {
		return err
	}
	for p.cur().kind == fTokOp && (p.cur().val == "*" || p.cur().val == "/" || p.cur().val == "%") {
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		if err := p.parseUnary(); err != nil {
			return err
		}
	}
	return nil
}

func (p *formulaParser) parseUnary() error {
	if p.cur().kind == fTokOp && (p.cur().val == "!" || p.cur().val == "-" || p.cur().val == "+") {
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		return p.parseUnary()
	}
	return p.parsePrimary()
}

func (p *formulaParser) parsePrimary() error {
	tok := p.cur()
	switch tok.kind {
	case fTokNumber, fTokString:
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		return nil
	case fTokLParen:
		p.bump()
		if err := p.parseTernary(); err != nil {
			return err
		}
		if p.cur().kind != fTokRParen {
			return fmt.Errorf("missing closing ')' at pos %d", p.cur().pos)
		}
		p.bump()
		return nil
	case fTokLBracket:
		if err := p.countNode(); err != nil {
			return err
		}
		p.bump()
		if p.cur().kind != fTokRBracket {
			for {
				if err := p.parseTernary(); err != nil {
					return err
				}
				if p.cur().kind == fTokComma {
					p.bump()
					continue
				}
				break
			}
		}
		if p.cur().kind != fTokRBracket {
			return fmt.Errorf("missing closing ']' at pos %d", p.cur().pos)
		}
		p.bump()
		return nil
	case fTokIdent:
		if err := p.countNode(); err != nil {
			return err
		}
		name := tok.val
		p.bump()
		// Method calls (e.g. a.b()) are strictly forbidden in formula sandbox.
		if p.cur().kind == fTokDot {
			return fmt.Errorf("member/method access %q is forbidden in formula sandbox", name+".")
		}
		if p.cur().kind == fTokLParen {
			arity, allowed := conformanceFormulaFuncs[name]
			if !allowed {
				return fmt.Errorf("function %q is forbidden or unknown in formula sandbox", name)
			}
			p.bump() // consume '('
			argCount := 0
			if p.cur().kind != fTokRParen {
				for {
					if err := p.parseTernary(); err != nil {
						return err
					}
					argCount++
					if p.cur().kind == fTokComma {
						p.bump()
						continue
					}
					break
				}
			}
			if p.cur().kind != fTokRParen {
				return fmt.Errorf("missing closing ')' for function %s() at pos %d", name, p.cur().pos)
			}
			p.bump()
			if argCount < arity.minArgs || (arity.maxArgs >= 0 && argCount > arity.maxArgs) {
				if arity.maxArgs < 0 {
					return fmt.Errorf("%s() expects at least %d argument(s), got %d", name, arity.minArgs, argCount)
				}
				if arity.minArgs == arity.maxArgs {
					return fmt.Errorf("%s() expects %d argument(s), got %d", name, arity.minArgs, argCount)
				}
				return fmt.Errorf("%s() expects %d..%d arguments, got %d", name, arity.minArgs, arity.maxArgs, argCount)
			}
			return nil
		}
		if name != "true" && name != "false" && name != "nil" {
			p.idents[name] = struct{}{}
		}
		return nil
	default:
		return fmt.Errorf("unexpected token %q at pos %d", tok.val, tok.pos)
	}
}
