package workflows

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"go.yaml.in/yaml/v3"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

// MaxOpenAPISpecBytes caps accepted OpenAPI 3.x JSON/YAML payloads at 2 MiB.
const MaxOpenAPISpecBytes = 2 * 1024 * 1024

var (
	openAPIAllowedMethods = []string{"GET", "POST", "PUT", "PATCH", "DELETE"}
	openAPIPathParamRe    = regexp.MustCompile(`\{([a-zA-Z0-9_\-\.]+)\}`)
)

// OpenAPISecurityScheme describes a normalized security requirement from components.securitySchemes.
type OpenAPISecurityScheme struct {
	Name         string `json:"name"`
	Type         string `json:"type"` // apiKey | http | oauth2 | openIdConnect
	Scheme       string `json:"scheme,omitempty"`
	In           string `json:"in,omitempty"` // header | query | cookie
	HeaderName   string `json:"header_name,omitempty"`
	BearerFormat string `json:"bearer_format,omitempty"`
}

// OpenAPIToolSpec projects a single OpenAPI 3.x path operation into a standardized declarative
// HTTP tool specification consumable by Workflow v2 nodes and the node catalog.
type OpenAPIToolSpec struct {
	OperationID     string                  `json:"operation_id"`
	ToolName        string                  `json:"tool_name"`
	Method          string                  `json:"method"`
	PathTemplate    string                  `json:"path_template"`
	BaseURL         string                  `json:"base_url"`
	Summary         string                  `json:"summary,omitempty"`
	Description     string                  `json:"description,omitempty"`
	InputSchema     json.RawMessage         `json:"input_schema"`
	SecuritySchemes []OpenAPISecurityScheme `json:"security_schemes,omitempty"`
	PathParams      []string                `json:"path_params,omitempty"`
	QueryParams     []string                `json:"query_params,omitempty"`
	HeaderParams    []string                `json:"header_params,omitempty"`
	HasRequestBody  bool                    `json:"has_request_body,omitempty"`
}

// OpenAPIConnectorPreview holds parsed metadata and projected operations for an OpenAPI 3.x document.
type OpenAPIConnectorPreview struct {
	OpenAPIVersion  string                  `json:"openapi_version"`
	Title           string                  `json:"title"`
	Version         string                  `json:"version,omitempty"`
	Description     string                  `json:"description,omitempty"`
	BaseURL         string                  `json:"base_url"`
	SlugPrefix      string                  `json:"slug_prefix"`
	SecuritySchemes []OpenAPISecurityScheme `json:"security_schemes"`
	Operations      []OpenAPIToolSpec       `json:"operations"`
	Warnings        []string                `json:"warnings"`
}

// ParseOpenAPISpec parses an OpenAPI 3.0 or 3.1 JSON/YAML specification (<= 2 MiB),
// validates servers[0].url against the non-internal URL SSRF policy, and projects all
// GET/POST/PUT/PATCH/DELETE path operations into OpenAPIToolSpec records.
func ParseOpenAPISpec(raw []byte, slugPrefix string) (OpenAPIConnectorPreview, error) {
	preview := OpenAPIConnectorPreview{
		SecuritySchemes: []OpenAPISecurityScheme{},
		Operations:      []OpenAPIToolSpec{},
		Warnings:        []string{},
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return preview, fmt.Errorf("%w: openapi specification is empty", ErrInvalidInput)
	}
	if len(raw) > MaxOpenAPISpecBytes {
		return preview, fmt.Errorf("%w: openapi specification exceeds maximum size of %d bytes", ErrInvalidInput, MaxOpenAPISpecBytes)
	}

	root, err := decodeOpenAPIDocument(raw)
	if err != nil {
		return preview, fmt.Errorf("%w: invalid openapi json/yaml: %v", ErrInvalidInput, err)
	}

	version := strVal(root, "openapi")
	if !strings.HasPrefix(version, "3.") {
		return preview, fmt.Errorf("%w: unsupported openapi version %q (expected 3.0.x or 3.1.x)", ErrInvalidInput, version)
	}
	preview.OpenAPIVersion = version

	if info, ok := asMap(root["info"]); ok {
		preview.Title = strVal(info, "title")
		preview.Version = strVal(info, "version")
		preview.Description = strVal(info, "description")
	}
	if preview.Title == "" {
		preview.Title = "OpenAPI Connector"
	}

	baseURL, err := resolveAndValidateOpenAPIServerURL(root)
	if err != nil {
		return preview, err
	}
	preview.BaseURL = baseURL

	prefix := sanitizeSlugSegment(firstStr(slugPrefix, preview.Title, "api"))
	preview.SlugPrefix = prefix

	schemeMap, schemeList := parseOpenAPISecuritySchemes(root)
	preview.SecuritySchemes = schemeList
	globalSec := extractSecurityNames(root["security"])

	pathsMap, ok := asMap(root["paths"])
	if !ok || len(pathsMap) == 0 {
		return preview, fmt.Errorf("%w: openapi specification defines no paths", ErrInvalidInput)
	}

	pathKeys := make([]string, 0, len(pathsMap))
	for p := range pathsMap {
		pathKeys = append(pathKeys, p)
	}
	sort.Strings(pathKeys)

	seenToolNames := make(map[string]int)
	for _, pathTpl := range pathKeys {
		pathItem, ok := asMap(pathsMap[pathTpl])
		if !ok {
			continue
		}
		pathParams := extractOpenAPIParams(pathItem["parameters"], root)

		for _, method := range openAPIAllowedMethods {
			opMap, ok := asMap(pathItem[strings.ToLower(method)])
			if !ok {
				continue
			}

			opID := strVal(opMap, "operationId")
			if opID == "" {
				opID = strings.ToLower(method) + "_" + sanitizeSlugSegment(pathTpl)
			}
			toolName := fmt.Sprintf("openapi__%s__%s", prefix, sanitizeSlugSegment(opID))
			if cnt := seenToolNames[toolName]; cnt > 0 {
				toolName = fmt.Sprintf("%s_%d", toolName, cnt+1)
			}
			seenToolNames[toolName]++

			opParams := mergeOpenAPIParams(pathParams, extractOpenAPIParams(opMap["parameters"], root))
			schemaObj, pathNames, queryNames, headerNames, hasBody := buildOpenAPIOperationSchema(opParams, opMap["requestBody"], root)

			// Resolve effective security schemes (operation-level overrides document-level).
			var secNames []string
			if rawOpSec, hasOpSec := opMap["security"]; hasOpSec {
				secNames = extractSecurityNames(rawOpSec)
			} else {
				secNames = globalSec
			}
			opSchemes := make([]OpenAPISecurityScheme, 0, len(secNames))
			for _, sn := range secNames {
				if sch, exists := schemeMap[sn]; exists {
					opSchemes = append(opSchemes, sch)
				}
			}

			preview.Operations = append(preview.Operations, OpenAPIToolSpec{
				OperationID:     opID,
				ToolName:        toolName,
				Method:          method,
				PathTemplate:    pathTpl,
				BaseURL:         baseURL,
				Summary:         strVal(opMap, "summary"),
				Description:     strVal(opMap, "description"),
				InputSchema:     mustJSON(schemaObj),
				SecuritySchemes: opSchemes,
				PathParams:      pathNames,
				QueryParams:     queryNames,
				HeaderParams:    headerNames,
				HasRequestBody:  hasBody,
			})
		}
	}

	if len(preview.Operations) == 0 {
		preview.Warnings = append(preview.Warnings, "OpenAPI specification contains paths but no supported HTTP operations (GET/POST/PUT/PATCH/DELETE).")
	}
	return preview, nil
}

// BuildHTTPRequestConfigFromOpenAPI generates a ready-to-use Workflow v2 `http_request` node config
// JSON payload from a selected OpenAPIToolSpec and optional Vault credential ID.
func BuildHTTPRequestConfigFromOpenAPI(spec OpenAPIToolSpec, credentialID string) (json.RawMessage, error) {
	if _, err := validateOpenAPIBaseURL(spec.BaseURL); err != nil {
		return nil, err
	}
	method := strings.ToUpper(strings.TrimSpace(spec.Method))
	switch method {
	case "GET", "POST", "PUT", "PATCH", "DELETE":
	default:
		return nil, fmt.Errorf("%w: unsupported HTTP method %q", ErrInvalidInput, spec.Method)
	}

	base := strings.TrimRight(strings.TrimSpace(spec.BaseURL), "/")
	pathTpl := strings.TrimSpace(spec.PathTemplate)
	if pathTpl != "" && !strings.HasPrefix(pathTpl, "/") {
		pathTpl = "/" + pathTpl
	}
	renderedPath := openAPIPathParamRe.ReplaceAllString(pathTpl, "{{trigger.$1}}")

	cfg := map[string]any{
		"method":                method,
		"url":                   base + renderedPath,
		"timeout_seconds":       30,
		"_openapi_operation_id": spec.OperationID,
		"_openapi_tool_name":    spec.ToolName,
		"_ecosystem":            "openapi",
	}

	if len(spec.QueryParams) > 0 {
		qp := make(map[string]string, len(spec.QueryParams))
		for _, k := range spec.QueryParams {
			qp[k] = fmt.Sprintf("{{trigger.%s}}", k)
		}
		cfg["query_params"] = qp
	}

	headers := map[string]string{}
	for _, h := range spec.HeaderParams {
		if isSensitiveDifyHTTPHeader(h) {
			continue
		}
		headers[h] = fmt.Sprintf("{{trigger.%s}}", h)
	}
	if spec.HasRequestBody {
		headers["Content-Type"] = "application/json"
		cfg["body"] = "{{trigger.body}}"
	}
	if len(headers) > 0 {
		cfg["headers"] = headers
	}
	if cid := strings.TrimSpace(credentialID); cid != "" {
		cfg["credential_id"] = cid
	}
	return mustJSON(cfg), nil
}

// BuildHTTPRequestNodeFromOpenAPI constructs a validated WorkflowNode of type `http_request`
// directly from an OpenAPIToolSpec so callers can insert it into a Workflow v2 DAG.
func BuildHTTPRequestNodeFromOpenAPI(nodeID string, spec OpenAPIToolSpec, credentialID string) (WorkflowNode, error) {
	cfg, err := BuildHTTPRequestConfigFromOpenAPI(spec, credentialID)
	if err != nil {
		return WorkflowNode{}, err
	}
	id := strings.TrimSpace(nodeID)
	if id == "" {
		id = sanitizeSlugSegment(firstStr(spec.OperationID, spec.ToolName, "openapi_http"))
	}
	name := firstStr(spec.Summary, spec.OperationID, spec.Method+" "+spec.PathTemplate)
	node := WorkflowNode{
		ID:     id,
		Type:   NodeTypeHTTPRequest,
		Name:   name,
		Config: cfg,
	}
	if cid := strings.TrimSpace(credentialID); cid != "" {
		node.Credentials = map[string]string{"default": cid}
	}
	return node, nil
}

func decodeOpenAPIDocument(raw []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '{' {
		var m map[string]any
		if err := json.Unmarshal(trimmed, &m); err != nil {
			return nil, err
		}
		if m == nil {
			return nil, fmt.Errorf("root document must be an object")
		}
		return m, nil
	}
	var rawYAML any
	if err := yaml.Unmarshal(raw, &rawYAML); err != nil {
		return nil, err
	}
	norm := normalizeYAMLValue(rawYAML)
	m, ok := norm.(map[string]any)
	if !ok || m == nil {
		return nil, fmt.Errorf("root document must be an object")
	}
	return m, nil
}

func normalizeYAMLValue(v any) any {
	switch tv := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(tv))
		for k, val := range tv {
			out[k] = normalizeYAMLValue(val)
		}
		return out
	case map[any]any:
		out := make(map[string]any, len(tv))
		for k, val := range tv {
			out[fmt.Sprintf("%v", k)] = normalizeYAMLValue(val)
		}
		return out
	case []any:
		out := make([]any, len(tv))
		for i, item := range tv {
			out[i] = normalizeYAMLValue(item)
		}
		return out
	default:
		return v
	}
}

func resolveAndValidateOpenAPIServerURL(root map[string]any) (string, error) {
	servers, ok := root["servers"].([]any)
	if !ok || len(servers) == 0 {
		return "", fmt.Errorf("%w: openapi specification must declare servers[0].url", ErrInvalidInput)
	}
	first, ok := asMap(servers[0])
	if !ok {
		return "", fmt.Errorf("%w: servers[0] must be an object", ErrInvalidInput)
	}
	rawURL := strVal(first, "url")
	if vars, ok := asMap(first["variables"]); ok {
		for varName, varSpec := range vars {
			if vm, ok := asMap(varSpec); ok {
				if def := strVal(vm, "default"); def != "" {
					rawURL = strings.ReplaceAll(rawURL, "{"+varName+"}", def)
				}
			}
		}
	}
	u, err := validateOpenAPIBaseURL(rawURL)
	if err != nil {
		return "", err
	}
	return strings.TrimRight(u.String(), "/"), nil
}

func validateOpenAPIBaseURL(rawURL string) (*url.URL, error) {
	u, err := (netsec.Policy{}).ValidateURL(rawURL)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid or disallowed servers[0].url %q: %v", ErrInvalidInput, rawURL, err)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") || strings.HasSuffix(host, ".localhost") {
		return nil, fmt.Errorf("%w: internal/local server host %q is disallowed by SSRF policy", ErrInvalidInput, host)
	}
	return u, nil
}

func parseOpenAPISecuritySchemes(root map[string]any) (map[string]OpenAPISecurityScheme, []OpenAPISecurityScheme) {
	outMap := make(map[string]OpenAPISecurityScheme)
	outList := make([]OpenAPISecurityScheme, 0)
	comps, ok := asMap(root["components"])
	if !ok {
		return outMap, outList
	}
	schemes, ok := asMap(comps["securitySchemes"])
	if !ok {
		return outMap, outList
	}
	names := make([]string, 0, len(schemes))
	for name := range schemes {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		sm, ok := asMap(schemes[name])
		if !ok {
			continue
		}
		item := OpenAPISecurityScheme{
			Name:         name,
			Type:         strVal(sm, "type"),
			Scheme:       strVal(sm, "scheme"),
			In:           strVal(sm, "in"),
			HeaderName:   strVal(sm, "name"),
			BearerFormat: strVal(sm, "bearerFormat"),
		}
		outMap[name] = item
		outList = append(outList, item)
	}
	return outMap, outList
}

func extractSecurityNames(raw any) []string {
	list, ok := raw.([]any)
	if !ok {
		return nil
	}
	seen := map[string]bool{}
	names := make([]string, 0)
	for _, item := range list {
		m, ok := asMap(item)
		if !ok {
			continue
		}
		for k := range m {
			if !seen[k] {
				seen[k] = true
				names = append(names, k)
			}
		}
	}
	sort.Strings(names)
	return names
}

type openAPIParamSpec struct {
	Name        string
	In          string
	Required    bool
	Description string
	Schema      map[string]any
}

func extractOpenAPIParams(raw any, root map[string]any) []openAPIParamSpec {
	list, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := make([]openAPIParamSpec, 0, len(list))
	for _, item := range list {
		m, ok := asMap(item)
		if !ok {
			continue
		}
		m = resolveOpenAPIRef(m, root, 0)
		name := strVal(m, "name")
		inLoc := strings.ToLower(strVal(m, "in"))
		if name == "" || inLoc == "" {
			continue
		}
		sch, _ := asMap(m["schema"])
		if sch != nil {
			sch = resolveOpenAPIRef(sch, root, 0)
		} else {
			sch = map[string]any{"type": "string"}
		}
		out = append(out, openAPIParamSpec{
			Name:        name,
			In:          inLoc,
			Required:    boolVal(m["required"]) || inLoc == "path",
			Description: strVal(m, "description"),
			Schema:      sch,
		})
	}
	return out
}

func mergeOpenAPIParams(base, override []openAPIParamSpec) []openAPIParamSpec {
	idx := make(map[string]int, len(base)+len(override))
	out := make([]openAPIParamSpec, 0, len(base)+len(override))
	for _, p := range base {
		k := p.In + ":" + p.Name
		idx[k] = len(out)
		out = append(out, p)
	}
	for _, p := range override {
		k := p.In + ":" + p.Name
		if pos, exists := idx[k]; exists {
			out[pos] = p
		} else {
			idx[k] = len(out)
			out = append(out, p)
		}
	}
	return out
}

func buildOpenAPIOperationSchema(
	params []openAPIParamSpec,
	rawReqBody any,
	root map[string]any,
) (schema map[string]any, pathParams, queryParams, headerParams []string, hasBody bool) {
	props := map[string]any{}
	required := make([]string, 0)

	for _, p := range params {
		switch p.In {
		case "path":
			pathParams = append(pathParams, p.Name)
		case "query":
			queryParams = append(queryParams, p.Name)
		case "header":
			headerParams = append(headerParams, p.Name)
		default:
			continue
		}
		prop := cloneOpenAPISchemaShallow(p.Schema)
		if p.Description != "" && prop["description"] == nil {
			prop["description"] = p.Description
		}
		prop["x-in"] = p.In
		props[p.Name] = prop
		if p.Required {
			required = append(required, p.Name)
		}
	}

	if rbMap, ok := asMap(rawReqBody); ok {
		rbMap = resolveOpenAPIRef(rbMap, root, 0)
		if content, ok := asMap(rbMap["content"]); ok {
			var bodySchema map[string]any
			for _, ct := range []string{"application/json", "application/merge-patch+json", "*/*"} {
				if mt, ok := asMap(content[ct]); ok {
					if sch, ok := asMap(mt["schema"]); ok {
						bodySchema = resolveOpenAPIRef(sch, root, 0)
						break
					}
				}
			}
			if bodySchema != nil {
				hasBody = true
				props["body"] = cloneOpenAPISchemaShallow(bodySchema)
				if boolVal(rbMap["required"]) {
					required = append(required, "body")
				}
			}
		}
	}

	sort.Strings(pathParams)
	sort.Strings(queryParams)
	sort.Strings(headerParams)
	sort.Strings(required)

	schema = map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema, pathParams, queryParams, headerParams, hasBody
}

func resolveOpenAPIRef(m map[string]any, root map[string]any, depth int) map[string]any {
	if m == nil || depth >= 8 {
		return m
	}
	ref := strVal(m, "$ref")
	if !strings.HasPrefix(ref, "#/") {
		return m
	}
	parts := strings.Split(strings.TrimPrefix(ref, "#/"), "/")
	var cur any = root
	for _, seg := range parts {
		seg = strings.ReplaceAll(strings.ReplaceAll(seg, "~1", "/"), "~0", "~")
		cm, ok := asMap(cur)
		if !ok {
			return m
		}
		cur = cm[seg]
	}
	if target, ok := asMap(cur); ok {
		return resolveOpenAPIRef(target, root, depth+1)
	}
	return m
}

func cloneOpenAPISchemaShallow(src map[string]any) map[string]any {
	out := make(map[string]any, len(src)+1)
	for k, v := range src {
		out[k] = v
	}
	if _, hasType := out["type"]; !hasType {
		if _, hasProps := out["properties"]; hasProps {
			out["type"] = "object"
		} else {
			out["type"] = "string"
		}
	}
	return out
}
