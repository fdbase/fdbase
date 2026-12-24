package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

type openAPIValidationStats struct {
	OpenAPIVersion string
	Title          string
	Version        string
	PathCount      int
	OperationCount int
	RefCount       int
	RequiredCount  int
	SecurityCount  int
}

var validOpenAPIHTTPMethods = map[string]bool{
	"get":     true,
	"put":     true,
	"post":    true,
	"delete":  true,
	"options": true,
	"head":    true,
	"patch":   true,
	"trace":   true,
}

var validOpenAPISecuritySchemeTypes = map[string]bool{
	"http":          true,
	"apiKey":        true,
	"oauth2":        true,
	"openIdConnect": true,
	"mutualTLS":     true,
}

func isOpenAPIHTTPMethod(method string) bool {
	switch method {
	case "get", "put", "post", "delete", "options", "head", "patch", "trace":
		return true
	}
	if len(method) < 3 || len(method) > 7 {
		return false
	}
	return validOpenAPIHTTPMethods[strings.ToLower(method)]
}

type openAPIOpRef struct {
	method string
	path   string
}

func runOpenAPIFileSuite(path, profile string) *Report {
	started := time.Now()
	normProfile, err := normalizeHostProfile(profile)
	if err != nil {
		normProfile = HostProfileFlagship
	}
	rep := newReport("openapi", "FDBase OpenAPI 3.1 Headless Contract", path)
	rep.Metadata["profile"] = normProfile

	data, readErr := os.ReadFile(path)
	if readErr != nil {
		rep.addCheck(CheckResult{
			ID:         "openapi.read",
			Category:   "openapi",
			Name:       "Read OpenAPI Specification",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("read openapi spec: %v", readErr),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeHost(started)
		return rep
	}

	rep.addCheck(runOpenAPIBytesCheck(data, normProfile))
	rep.finalizeHost(started)
	return rep
}

func runOpenAPIBytesCheck(body []byte, profile string) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "openapi.spec",
		Category: "openapi",
		Name:     "OpenAPI 3.1 Structural & Headless Contract",
		Required: true,
	}
	stats, err := validateOpenAPISpecBytes(body, profile)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = err.Error()
		return res
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("OpenAPI %s (%q v%s, %d paths, %d ops, %d refs, %d securitySchemes verified, %d/%d %s paths present)",
		stats.OpenAPIVersion, stats.Title, stats.Version, stats.PathCount, stats.OperationCount, stats.RefCount, stats.SecurityCount, stats.RequiredCount, stats.RequiredCount, profile)
	return res
}

// validateOpenAPISpecBytes verifies OpenAPI 3.1 required fields, securitySchemes,
// operation/response integrity, unique operationIds, declared {param} path parameters,
// zero broken internal JSON Pointer $refs (with RFC 6901 array indices & %XX decoding),
// and required Headless endpoints.
func validateOpenAPISpecBytes(body []byte, profile string) (openAPIValidationStats, error) {
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		return openAPIValidationStats{}, fmt.Errorf("invalid JSON: %w", err)
	}
	openapiVer, _ := doc["openapi"].(string)
	if !strings.HasPrefix(openapiVer, "3.1.") {
		return openAPIValidationStats{}, fmt.Errorf("expected OpenAPI 3.1.x, got %q", openapiVer)
	}
	infoObj, ok := doc["info"].(map[string]any)
	if !ok {
		return openAPIValidationStats{}, fmt.Errorf("OpenAPI info object is required")
	}
	title, _ := infoObj["title"].(string)
	version, _ := infoObj["version"].(string)
	if strings.TrimSpace(title) == "" || strings.TrimSpace(version) == "" {
		return openAPIValidationStats{}, fmt.Errorf("OpenAPI info.title and info.version are required")
	}

	secCount, secErr := validateOpenAPISecuritySchemes(doc)
	if secErr != nil {
		return openAPIValidationStats{}, secErr
	}

	pathsObj, ok := doc["paths"].(map[string]any)
	if !ok || len(pathsObj) == 0 {
		return openAPIValidationStats{}, fmt.Errorf("OpenAPI paths object is empty")
	}

	expectedPaths := requiredOpenAPIPaths
	if profile == HostProfileCore {
		expectedPaths = requiredCoreOpenAPIPaths
	}
	var missing []string
	for _, p := range expectedPaths {
		if _, exists := pathsObj[p]; !exists {
			missing = append(missing, p)
		}
	}
	if len(missing) > 0 {
		return openAPIValidationStats{}, fmt.Errorf("OpenAPI 3.1 missing %s profile paths: %s", profile, strings.Join(missing, ", "))
	}

	opCount := 0
	seenOpIDs := make(map[string]openAPIOpRef, len(pathsObj))
	for pathKey, rawItem := range pathsObj {
		if !strings.HasPrefix(pathKey, "/") {
			return openAPIValidationStats{}, fmt.Errorf("OpenAPI path %q must start with '/'", pathKey)
		}
		item, ok := rawItem.(map[string]any)
		if !ok {
			return openAPIValidationStats{}, fmt.Errorf("OpenAPI path %q must be a Path Item object", pathKey)
		}
		if _, hasRef := item["$ref"].(string); hasRef {
			continue
		}

		placeholders, phErr := extractPathPlaceholders(pathKey)
		if phErr != nil {
			return openAPIValidationStats{}, fmt.Errorf("OpenAPI path %q: %w", pathKey, phErr)
		}
		var itemPathParams map[string]bool
		if len(placeholders) > 0 {
			itemPathParams = collectPathParamNames(doc, item["parameters"])
		}

		pathOps := 0
		for methodKey, rawOp := range item {
			if !isOpenAPIHTTPMethod(methodKey) {
				continue
			}
			opObj, ok := rawOp.(map[string]any)
			if !ok {
				return openAPIValidationStats{}, fmt.Errorf("OpenAPI operation %s %s must be an object", strings.ToUpper(methodKey), pathKey)
			}
			responses, ok := opObj["responses"].(map[string]any)
			if !ok || len(responses) == 0 {
				return openAPIValidationStats{}, fmt.Errorf("OpenAPI operation %s %s missing non-empty responses", strings.ToUpper(methodKey), pathKey)
			}
			if opID, ok := opObj["operationId"].(string); ok {
				opID = strings.TrimSpace(opID)
				if opID != "" {
					if prev, dup := seenOpIDs[opID]; dup {
						return openAPIValidationStats{}, fmt.Errorf("duplicate OpenAPI operationId %q on %s %s and %s %s", opID, strings.ToUpper(prev.method), prev.path, strings.ToUpper(methodKey), pathKey)
					}
					seenOpIDs[opID] = openAPIOpRef{method: methodKey, path: pathKey}
				}
			}
			if len(placeholders) > 0 {
				opPathParams := collectPathParamNames(doc, opObj["parameters"])
				for _, ph := range placeholders {
					if !itemPathParams[ph] && !opPathParams[ph] {
						return openAPIValidationStats{}, fmt.Errorf("OpenAPI operation %s %s missing path parameter declaration for {%s}", strings.ToUpper(methodKey), pathKey, ph)
					}
				}
			}
			pathOps++
			opCount++
		}
		if pathOps == 0 {
			return openAPIValidationStats{}, fmt.Errorf("OpenAPI path %q defines zero HTTP operations", pathKey)
		}
	}

	verifiedRefs := make(map[string]struct{}, 64)
	refCount, refErr := verifyInternalJSONRefs(doc, doc, verifiedRefs)
	if refErr != nil {
		return openAPIValidationStats{}, refErr
	}

	return openAPIValidationStats{
		OpenAPIVersion: openapiVer,
		Title:          title,
		Version:        version,
		PathCount:      len(pathsObj),
		OperationCount: opCount,
		RefCount:       refCount,
		RequiredCount:  len(expectedPaths),
		SecurityCount:  secCount,
	}, nil
}

func validateOpenAPISecuritySchemes(doc map[string]any) (int, error) {
	components, ok := doc["components"].(map[string]any)
	if !ok {
		return 0, fmt.Errorf("OpenAPI components.securitySchemes is required")
	}
	schemes, ok := components["securitySchemes"].(map[string]any)
	if !ok || len(schemes) == 0 {
		return 0, fmt.Errorf("OpenAPI components.securitySchemes must define at least one authentication scheme")
	}
	validCount := 0
	for name, rawScheme := range schemes {
		if strings.TrimSpace(name) == "" {
			return 0, fmt.Errorf("OpenAPI securityScheme name must not be empty")
		}
		schemeObj, ok := rawScheme.(map[string]any)
		if !ok {
			return 0, fmt.Errorf("OpenAPI securityScheme %q must be an object", name)
		}
		if _, hasRef := schemeObj["$ref"].(string); hasRef {
			validCount++
			continue
		}
		typ, _ := schemeObj["type"].(string)
		if !validOpenAPISecuritySchemeTypes[typ] {
			return 0, fmt.Errorf("OpenAPI securityScheme %q has invalid type %q", name, typ)
		}
		if typ == "http" {
			if sc, _ := schemeObj["scheme"].(string); strings.TrimSpace(sc) == "" {
				return 0, fmt.Errorf("OpenAPI http securityScheme %q requires non-empty scheme", name)
			}
		}
		if typ == "apiKey" {
			inVal, _ := schemeObj["in"].(string)
			keyName, _ := schemeObj["name"].(string)
			if strings.TrimSpace(keyName) == "" || (inVal != "header" && inVal != "query" && inVal != "cookie") {
				return 0, fmt.Errorf("OpenAPI apiKey securityScheme %q requires name and in=header|query|cookie", name)
			}
		}
		validCount++
	}
	return validCount, nil
}

func extractPathPlaceholders(pathKey string) ([]string, error) {
	var out []string
	rem := pathKey
	for len(rem) > 0 {
		open := strings.IndexByte(rem, '{')
		if open < 0 {
			if strings.IndexByte(rem, '}') >= 0 {
				return nil, fmt.Errorf("unmatched '}' in path template")
			}
			break
		}
		closeIdx := strings.IndexByte(rem[open+1:], '}')
		if closeIdx < 0 {
			return nil, fmt.Errorf("unclosed '{' in path template")
		}
		name := strings.TrimSpace(rem[open+1 : open+1+closeIdx])
		if name == "" || strings.ContainsAny(name, "{}/") {
			return nil, fmt.Errorf("invalid path parameter placeholder %q", name)
		}
		out = append(out, name)
		rem = rem[open+1+closeIdx+1:]
	}
	return out, nil
}

func collectPathParamNames(root map[string]any, rawParams any) map[string]bool {
	arr, ok := rawParams.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	var out map[string]bool
	for _, elem := range arr {
		m, ok := elem.(map[string]any)
		if !ok {
			continue
		}
		if ref, hasRef := m["$ref"].(string); hasRef && strings.HasPrefix(ref, "#/") {
			if resolved, ok := resolveJSONPointerValue(root, ref[2:]); ok {
				if rm, ok := resolved.(map[string]any); ok {
					m = rm
				}
			}
		}
		if inVal, _ := m["in"].(string); inVal == "path" {
			if name, _ := m["name"].(string); strings.TrimSpace(name) != "" {
				if out == nil {
					out = make(map[string]bool, len(arr))
				}
				out[strings.TrimSpace(name)] = true
			}
		}
	}
	return out
}

func verifyInternalJSONRefs(root map[string]any, node any, verified map[string]struct{}) (int, error) {
	switch cur := node.(type) {
	case map[string]any:
		count := 0
		for k, v := range cur {
			if k == "$ref" {
				if rawRef, ok := v.(string); ok {
					if strings.HasPrefix(rawRef, "#/") {
						if _, seen := verified[rawRef]; !seen {
							if !resolveJSONPointer(root, rawRef[2:]) {
								return 0, fmt.Errorf("broken OpenAPI $ref %q", rawRef)
							}
							verified[rawRef] = struct{}{}
						}
						count++
					} else if rawRef == "" || (strings.HasPrefix(rawRef, "#") && rawRef != "#") {
						return 0, fmt.Errorf("malformed OpenAPI $ref %q", rawRef)
					}
				}
				continue
			}
			n, err := verifyInternalJSONRefs(root, v, verified)
			if err != nil {
				return 0, err
			}
			count += n
		}
		return count, nil
	case []any:
		count := 0
		for _, v := range cur {
			n, err := verifyInternalJSONRefs(root, v, verified)
			if err != nil {
				return 0, err
			}
			count += n
		}
		return count, nil
	default:
		return 0, nil
	}
}

func resolveJSONPointer(root map[string]any, ptr string) bool {
	_, ok := resolveJSONPointerValue(root, ptr)
	return ok
}

// resolveJSONPointerValue evaluates an RFC 6901 URI fragment JSON Pointer against root,
// supporting %XX percent-decoding, ~1/~0 unescaping, object members, and array indices.
func resolveJSONPointerValue(root map[string]any, ptr string) (any, bool) {
	var cur any = root
	for {
		var token string
		idx := strings.IndexByte(ptr, '/')
		if idx >= 0 {
			token = ptr[:idx]
			ptr = ptr[idx+1:]
		} else {
			token = ptr
		}
		if strings.IndexByte(token, '%') >= 0 {
			decoded, err := url.PathUnescape(token)
			if err != nil {
				return nil, false
			}
			token = decoded
		}
		if strings.IndexByte(token, '~') >= 0 {
			token = strings.ReplaceAll(token, "~1", "/")
			token = strings.ReplaceAll(token, "~0", "~")
		}
		switch node := cur.(type) {
		case map[string]any:
			next, exists := node[token]
			if !exists {
				return nil, false
			}
			cur = next
		case []any:
			arrIdx, ok := parseRFC6901ArrayIndex(token)
			if !ok || arrIdx < 0 || arrIdx >= len(node) {
				return nil, false
			}
			cur = node[arrIdx]
		default:
			return nil, false
		}
		if idx < 0 {
			break
		}
	}
	return cur, true
}

func parseRFC6901ArrayIndex(token string) (int, bool) {
	if token == "" {
		return 0, false
	}
	if token == "0" {
		return 0, true
	}
	if token[0] < '1' || token[0] > '9' {
		return 0, false
	}
	for i := 1; i < len(token); i++ {
		if token[i] < '0' || token[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(token)
	if err != nil {
		return 0, false
	}
	return n, true
}
