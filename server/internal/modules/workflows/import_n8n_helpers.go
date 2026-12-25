package workflows

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

var (
	n8nMustacheRe     = regexp.MustCompile(`\{\{([\s\S]*?)\}\}`)
	n8nSimpleJSONRe   = regexp.MustCompile(`^\$json(?:\.([a-zA-Z0-9_]+)|\[['"]([^'"]+)['"]\])+$`)
	n8nNodeRefRe      = regexp.MustCompile(`^\$\(\s*['"]([^'"]+)['"]\s*\)\.(?:item|first\(\)|last\(\))\.json((?:\.[a-zA-Z0-9_]+|\[['"][^'"]+['"]\])*)$`)
	n8nLegacyNodeRe   = regexp.MustCompile(`^\$node\[['"]([^'"]+)['"]\]\.json((?:\.[a-zA-Z0-9_]+|\[['"][^'"]+['"]\])*)$`)
	n8nPathSegmentRe  = regexp.MustCompile(`\.([a-zA-Z0-9_]+)|\[['"]([^'"]+)['"]\]`)
	n8nBracketCleanRe = regexp.MustCompile(`\[['"]([^'"]+)['"]\]`)
)

// ConvertN8nExpression translates common n8n expressions (`={{ $json.foo.bar }}`,
// `={{ $('NodeA').item.json.x }}`, `={{ $node["NodeA"].json.x }}`) into FDBase v2 interpolation
// (`{{trigger.foo.bar}}`, `{{nodes.<id>.x}}`). Complex JavaScript expressions are preserved
// verbatim and flagged with complex=true so callers can emit migration warnings.
func ConvertN8nExpression(raw string, nodeNameToID map[string]string) (string, bool) {
	if !strings.HasPrefix(raw, "=") {
		return raw, false
	}
	body := strings.TrimPrefix(raw, "=")
	if !strings.Contains(body, "{{") {
		return raw, true
	}

	hasComplex := false
	converted := n8nMustacheRe.ReplaceAllStringFunc(body, func(match string) string {
		inner := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(match, "{{"), "}}"))
		if inner == "" {
			return match
		}
		if inner == "$json" {
			return "{{trigger}}"
		}
		if n8nSimpleJSONRe.MatchString(inner) {
			path := extractN8nPropPath(strings.TrimPrefix(inner, "$json"))
			if path != "" {
				return "{{trigger." + path + "}}"
			}
		}
		if m := n8nNodeRefRe.FindStringSubmatch(inner); len(m) == 3 {
			nodeID := resolveN8nNodeRef(m[1], nodeNameToID)
			path := extractN8nPropPath(m[2])
			if path == "" {
				return "{{nodes." + nodeID + "}}"
			}
			return "{{nodes." + nodeID + "." + path + "}}"
		}
		if m := n8nLegacyNodeRe.FindStringSubmatch(inner); len(m) == 3 {
			nodeID := resolveN8nNodeRef(m[1], nodeNameToID)
			path := extractN8nPropPath(m[2])
			if path == "" {
				return "{{nodes." + nodeID + "}}"
			}
			return "{{nodes." + nodeID + "." + path + "}}"
		}
		hasComplex = true
		return match
	})

	if hasComplex {
		return raw, true
	}
	return converted, false
}

func resolveN8nNodeRef(name string, nodeNameToID map[string]string) string {
	if nodeNameToID != nil {
		if id, ok := nodeNameToID[strings.TrimSpace(name)]; ok && id != "" {
			return id
		}
	}
	return sanitizeSlugSegment(name)
}

func extractN8nPropPath(tail string) string {
	if tail == "" {
		return ""
	}
	matches := n8nPathSegmentRe.FindAllStringSubmatch(tail, -1)
	parts := make([]string, 0, len(matches))
	for _, m := range matches {
		if m[1] != "" {
			parts = append(parts, m[1])
		} else if m[2] != "" {
			parts = append(parts, m[2])
		}
	}
	return strings.Join(parts, ".")
}

func n8nGraphCanReach(adj map[string][]string, start, target string) bool {
	if start == target {
		return true
	}
	visited := map[string]bool{start: true}
	queue := []string{start}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, nxt := range adj[cur] {
			if nxt == target {
				return true
			}
			if !visited[nxt] {
				visited[nxt] = true
				queue = append(queue, nxt)
			}
		}
	}
	return false
}

func mapN8nSourceHandle(src WorkflowNode, outIdx, totalOutputs int, switchCases []string) string {
	hasErrBranch := src.ErrorPolicy != nil && src.ErrorPolicy.Strategy == ErrorStrategyRouteErrorEdge
	switch src.Type {
	case NodeTypeIfElse:
		if outIdx == 0 {
			return "true"
		}
		if outIdx == 1 {
			return "false"
		}
		if hasErrBranch {
			return "error"
		}
		return "false"
	case NodeTypeSwitch:
		if outIdx < len(switchCases) {
			return "case_" + switchCases[outIdx]
		}
		if hasErrBranch && outIdx == totalOutputs-1 && totalOutputs > len(switchCases)+1 {
			return "error"
		}
		return "default"
	case NodeTypeIteration:
		if outIdx == 0 {
			return "done"
		}
		return "default"
	default:
		if hasErrBranch && outIdx > 0 {
			return "error"
		}
		return "default"
	}
}

func splitN8nNodeType(raw string) (pkgName, shortName string) {
	if idx := strings.LastIndex(raw, "."); idx > 0 {
		return raw[:idx], raw[idx+1:]
	}
	return "", raw
}

func isN8nStickyNote(rawType string) bool {
	_, short := splitN8nNodeType(strings.TrimSpace(rawType))
	return strings.EqualFold(short, "stickyNote")
}

func isN8nCommunityPackage(pkgName string) bool {
	low := strings.ToLower(strings.TrimSpace(pkgName))
	if low == "" || low == "n8n-nodes-base" || strings.HasPrefix(low, "@n8n/") {
		return false
	}
	return strings.HasPrefix(low, "n8n-nodes-") || strings.Contains(low, "/n8n-nodes-")
}

func inferN8nCredentialKind(credType string) string {
	low := strings.ToLower(strings.TrimSpace(credType))
	switch {
	case strings.Contains(low, "oauth2"):
		return CredentialKindOAuth2
	case strings.Contains(low, "bearer"):
		return CredentialKindHTTPBearer
	case strings.Contains(low, "basic"):
		return CredentialKindBasic
	case strings.Contains(low, "apikey") || strings.Contains(low, "headerauth"):
		return CredentialKindAPIKey
	default:
		return CredentialKindN8NCommunity
	}
}

func parseN8nRetry(nn n8nNode) *RetryPolicy {
	if !nn.RetryOnFail {
		return nil
	}
	maxRetries := nn.MaxTries - 1
	if maxRetries < 1 {
		maxRetries = 1
	}
	if maxRetries > 5 {
		maxRetries = 5
	}
	backoff := nn.WaitBetweenTries
	if backoff < 0 {
		backoff = 0
	}
	if backoff > 60000 {
		backoff = 60000
	}
	return &RetryPolicy{MaxRetries: maxRetries, BackoffMS: backoff}
}

func parseN8nErrorPolicy(nn n8nNode) *ErrorPolicy {
	switch strings.ToLower(strings.TrimSpace(nn.OnError)) {
	case "continueerroroutput":
		return &ErrorPolicy{Strategy: ErrorStrategyRouteErrorEdge}
	case "continueregularoutput":
		return &ErrorPolicy{Strategy: ErrorStrategyContinueDefault}
	}
	if nn.ContinueOnFail {
		return &ErrorPolicy{Strategy: ErrorStrategyContinueDefault}
	}
	return nil
}

func convertN8nMapRecursive(m map[string]any, nameToID map[string]string, complexOut *[]string, depth int) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = convertN8nValRecursive(v, nameToID, complexOut, depth+1)
	}
	return out
}

func convertN8nValRecursive(v any, nameToID map[string]string, complexOut *[]string, depth int) any {
	if depth >= maxDifyConvertDepth {
		return v
	}
	switch tv := v.(type) {
	case string:
		conv, isComplex := ConvertN8nExpression(tv, nameToID)
		if isComplex {
			*complexOut = append(*complexOut, tv)
		}
		return conv
	case []any:
		out := make([]any, len(tv))
		for i, item := range tv {
			out[i] = convertN8nValRecursive(item, nameToID, complexOut, depth+1)
		}
		return out
	case map[string]any:
		return convertN8nMapRecursive(tv, nameToID, complexOut, depth)
	default:
		return v
	}
}

func extractN8nCronExpr(params map[string]any) string {
	if c := strVal(params, "cronExpression"); c != "" {
		return c
	}
	if rule, ok := asMap(params["rule"]); ok {
		if intervals, ok := rule["interval"].([]any); ok {
			for _, item := range intervals {
				if im, ok := asMap(item); ok {
					if expr := strVal(im, "expression"); expr != "" {
						return expr
					}
				}
			}
		}
	}
	return ""
}

func compileN8nIfExpr(params map[string]any) string {
	conds, ok := asMap(params["conditions"])
	if !ok {
		return "true"
	}
	joiner := " && "
	if strings.EqualFold(strVal(conds, "combinator"), "or") || strings.EqualFold(strVal(params, "combineOperation"), "any") {
		joiner = " || "
	}
	list, ok := conds["conditions"].([]any)
	if !ok || len(list) == 0 {
		return "true"
	}
	parts := make([]string, 0, len(list))
	for _, item := range list {
		cm, ok := asMap(item)
		if !ok {
			continue
		}
		lhs := formatN8nOperandExpr(cm["leftValue"])
		rhs := formatN8nOperandExpr(cm["rightValue"])
		opName := "equals"
		if opMap, ok := asMap(cm["operator"]); ok {
			opName = strings.ToLower(firstStr(strVal(opMap, "operation"), "equals"))
		}
		parts = append(parts, buildN8nComparisonExpr(lhs, opName, rhs))
	}
	if len(parts) == 0 {
		return "true"
	}
	return strings.Join(parts, joiner)
}

func formatN8nOperandExpr(v any) string {
	if s, ok := v.(string); ok {
		trimmed := strings.TrimSpace(s)
		if strings.HasPrefix(trimmed, "{{") && strings.HasSuffix(trimmed, "}}") {
			inner := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(trimmed, "{{"), "}}"))
			if inner != "" && !strings.ContainsAny(inner, " \t\n;()") {
				return n8nBracketCleanRe.ReplaceAllString(inner, ".$1")
			}
		}
	}
	return formatExprLiteral(v)
}

func buildN8nComparisonExpr(lhs, op, rhs string) string {
	switch op {
	case "equals", "equal":
		return fmt.Sprintf("(%s == %s)", lhs, rhs)
	case "notEquals", "notequals", "notEqual":
		return fmt.Sprintf("(%s != %s)", lhs, rhs)
	case "gt", "larger":
		return fmt.Sprintf("(float(%s) > float(%s))", lhs, rhs)
	case "gte", "largerEqual":
		return fmt.Sprintf("(float(%s) >= float(%s))", lhs, rhs)
	case "lt", "smaller":
		return fmt.Sprintf("(float(%s) < float(%s))", lhs, rhs)
	case "lte", "smallerEqual":
		return fmt.Sprintf("(float(%s) <= float(%s))", lhs, rhs)
	case "contains":
		return fmt.Sprintf("includes(%s, %s)", lhs, rhs)
	case "empty":
		return fmt.Sprintf("isEmpty(%s)", lhs)
	case "notEmpty", "notempty":
		return fmt.Sprintf("!isEmpty(%s)", lhs)
	default:
		return fmt.Sprintf("(%s == %s)", lhs, rhs)
	}
}

func buildN8nSwitchCases(params map[string]any) ([]map[string]any, []string) {
	cases := make([]map[string]any, 0)
	caseIDs := make([]string, 0)
	rulesMap, ok := asMap(params["rules"])
	if !ok {
		return cases, caseIDs
	}
	rawList, _ := rulesMap["values"].([]any)
	if len(rawList) == 0 {
		rawList, _ = rulesMap["rules"].([]any)
	}
	for i, item := range rawList {
		rm, ok := asMap(item)
		if !ok {
			continue
		}
		cid := sanitizeSlugSegment(firstStr(strVal(rm, "outputKey"), fmt.Sprintf("%d", i+1)))
		expr := compileN8nIfExpr(map[string]any{"conditions": rm["conditions"]})
		entry := map[string]any{"id": cid, "expr": expr}
		if val, exists := rm["value2"]; exists {
			entry["value"] = val
		}
		cases = append(cases, entry)
		caseIDs = append(caseIDs, cid)
	}
	return cases, caseIDs
}

func extractN8nSetValues(params map[string]any) map[string]any {
	out := map[string]any{}
	if am, ok := asMap(params["assignments"]); ok {
		if list, ok := am["assignments"].([]any); ok {
			for _, item := range list {
				if row, ok := asMap(item); ok {
					if name := strVal(row, "name"); name != "" {
						out[name] = row["value"]
					}
				}
			}
		}
	}
	if vm, ok := asMap(params["values"]); ok {
		for _, bucket := range []string{"string", "number", "boolean"} {
			if list, ok := vm[bucket].([]any); ok {
				for _, item := range list {
					if row, ok := asMap(item); ok {
						if name := strVal(row, "name"); name != "" {
							out[name] = row["value"]
						}
					}
				}
			}
		}
	}
	return out
}

func computeN8nWaitSeconds(params map[string]any) int {
	amount := intVal(params["amount"])
	if amount <= 0 {
		return 0
	}
	switch strings.ToLower(strVal(params, "unit")) {
	case "minutes":
		return amount * 60
	case "hours":
		return amount * 3600
	case "days":
		return amount * 86400
	default:
		return amount
	}
}

func buildN8nHTTPConfig(params map[string]any) (map[string]any, []string) {
	cfg := map[string]any{
		"method": strings.ToUpper(firstStr(strVal(params, "method"), strVal(params, "requestMethod"), "GET")),
		"url":    strVal(params, "url"),
	}
	var redacted []string
	hdrs := map[string]string{}
	if hp, ok := asMap(params["headerParameters"]); ok {
		if list, ok := hp["parameters"].([]any); ok {
			for _, item := range list {
				if row, ok := asMap(item); ok {
					k, v := strVal(row, "name"), strVal(row, "value")
					if k == "" {
						continue
					}
					if isSensitiveDifyHTTPHeader(k) && v != "" && !strings.Contains(v, "{{") {
						redacted = append(redacted, k)
						continue
					}
					hdrs[k] = v
				}
			}
		}
	}
	sort.Strings(redacted)
	if len(hdrs) > 0 {
		cfg["headers"] = hdrs
	}
	if qp, ok := asMap(params["queryParameters"]); ok {
		if list, ok := qp["parameters"].([]any); ok {
			qmap := map[string]string{}
			for _, item := range list {
				if row, ok := asMap(item); ok {
					if k := strVal(row, "name"); k != "" {
						qmap[k] = strVal(row, "value")
					}
				}
			}
			if len(qmap) > 0 {
				cfg["query_params"] = qmap
			}
		}
	}
	if jb, ok := params["jsonBody"]; ok && jb != nil {
		if s, isStr := jb.(string); isStr && json.Valid([]byte(s)) {
			cfg["body"] = json.RawMessage(s)
		} else {
			cfg["body"] = jb
		}
	} else if bp, ok := asMap(params["bodyParameters"]); ok {
		if list, ok := bp["parameters"].([]any); ok {
			bmap := map[string]any{}
			for _, item := range list {
				if row, ok := asMap(item); ok {
					if k := strVal(row, "name"); k != "" {
						bmap[k] = row["value"]
					}
				}
			}
			if len(bmap) > 0 {
				cfg["body"] = bmap
			}
		}
	}
	return cfg, redacted
}

func truncateWarnSample(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
