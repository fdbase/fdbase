package main

import (
	"encoding/json"
	"fmt"
	"os"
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
	res.Detail = fmt.Sprintf("OpenAPI %s (%q v%s, %d paths, %d ops, %d refs verified, %d/%d %s paths present)",
		stats.OpenAPIVersion, stats.Title, stats.Version, stats.PathCount, stats.OperationCount, stats.RefCount, stats.RequiredCount, stats.RequiredCount, profile)
	return res
}

// validateOpenAPISpecBytes verifies OpenAPI 3.1 required fields, operation/response
// integrity, zero broken internal JSON Pointer $refs, and required Headless endpoints.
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
		pathOps := 0
		for methodKey, rawOp := range item {
			if !validOpenAPIHTTPMethods[strings.ToLower(methodKey)] {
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
			pathOps++
			opCount++
		}
		if pathOps == 0 {
			return openAPIValidationStats{}, fmt.Errorf("OpenAPI path %q defines zero HTTP operations", pathKey)
		}
	}

	refCount, refErr := verifyInternalJSONRefs(doc, doc)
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
	}, nil
}

func verifyInternalJSONRefs(root map[string]any, node any) (int, error) {
	switch cur := node.(type) {
	case map[string]any:
		count := 0
		if rawRef, ok := cur["$ref"].(string); ok {
			if strings.HasPrefix(rawRef, "#/") {
				if !resolveJSONPointer(root, rawRef[2:]) {
					return 0, fmt.Errorf("broken OpenAPI $ref %q", rawRef)
				}
				count++
			} else if rawRef == "" || (strings.HasPrefix(rawRef, "#") && rawRef != "#") {
				return 0, fmt.Errorf("malformed OpenAPI $ref %q", rawRef)
			}
		}
		for k, v := range cur {
			if k == "$ref" {
				continue
			}
			n, err := verifyInternalJSONRefs(root, v)
			if err != nil {
				return 0, err
			}
			count += n
		}
		return count, nil
	case []any:
		count := 0
		for _, v := range cur {
			n, err := verifyInternalJSONRefs(root, v)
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
	var cur any = root
	for len(ptr) > 0 {
		var token string
		if idx := strings.IndexByte(ptr, '/'); idx >= 0 {
			token = ptr[:idx]
			ptr = ptr[idx+1:]
		} else {
			token = ptr
			ptr = ""
		}
		if strings.IndexByte(token, '~') >= 0 {
			token = strings.ReplaceAll(token, "~1", "/")
			token = strings.ReplaceAll(token, "~0", "~")
		}
		m, ok := cur.(map[string]any)
		if !ok {
			return false
		}
		next, exists := m[token]
		if !exists {
			return false
		}
		cur = next
	}
	return true
}
