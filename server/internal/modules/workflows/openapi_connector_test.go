package workflows

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestParseOpenAPISpec_YAMLAndHTTPNodeGeneration(t *testing.T) {
	specYAML := `
openapi: "3.0.3"
info:
  title: Acme Billing API
  version: "2.1.0"
  description: Invoice & payment management
servers:
  - url: https://{env}.billing.example.com/v2/
    variables:
      env:
        default: api
security:
  - bearerAuth: []
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
      bearerFormat: JWT
  schemas:
    CreateInvoiceReq:
      type: object
      required: [customer_id, amount_cents]
      properties:
        customer_id:
          type: string
        amount_cents:
          type: integer
paths:
  /invoices/{invoiceId}:
    parameters:
      - name: invoiceId
        in: path
        required: true
        schema:
          type: string
    get:
      operationId: getInvoice
      summary: Fetch invoice by ID
      parameters:
        - name: expand
          in: query
          schema:
            type: string
        - name: X-Trace-Id
          in: header
          schema:
            type: string
        - name: Authorization
          in: header
          schema:
            type: string
  /invoices:
    post:
      operationId: createInvoice
      summary: Create a new invoice
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateInvoiceReq"
`

	preview, err := ParseOpenAPISpec([]byte(specYAML), "acme_billing")
	if err != nil {
		t.Fatalf("ParseOpenAPISpec(YAML) failed: %v", err)
	}
	if preview.OpenAPIVersion != "3.0.3" || preview.BaseURL != "https://api.billing.example.com/v2" {
		t.Fatalf("unexpected preview metadata: %+v", preview)
	}
	if len(preview.SecuritySchemes) != 1 || preview.SecuritySchemes[0].Name != "bearerAuth" {
		t.Fatalf("expected bearerAuth security scheme, got %+v", preview.SecuritySchemes)
	}
	if len(preview.Operations) != 2 {
		t.Fatalf("expected 2 operations, got %d: %+v", len(preview.Operations), preview.Operations)
	}

	var getOp, postOp OpenAPIToolSpec
	for _, op := range preview.Operations {
		if op.OperationID == "getInvoice" {
			getOp = op
		}
		if op.OperationID == "createInvoice" {
			postOp = op
		}
	}
	if getOp.ToolName != "openapi__acme_billing__getinvoice" || getOp.Method != "GET" {
		t.Fatalf("unexpected getInvoice tool spec: %+v", getOp)
	}
	if !json.Valid(getOp.InputSchema) || !strings.Contains(string(getOp.InputSchema), `"invoiceId"`) {
		t.Fatalf("invalid getInvoice input schema: %s", getOp.InputSchema)
	}
	if postOp.ToolName != "openapi__acme_billing__createinvoice" || !postOp.HasRequestBody {
		t.Fatalf("unexpected createInvoice tool spec: %+v", postOp)
	}

	// Build http_request node from GET operation and verify sensitive header stripped + path/query interpolation.
	node, err := BuildHTTPRequestNodeFromOpenAPI("fetch_inv", getOp, "cred-billing-1")
	if err != nil {
		t.Fatalf("BuildHTTPRequestNodeFromOpenAPI failed: %v", err)
	}
	if node.Type != NodeTypeHTTPRequest || node.Credentials["default"] != "cred-billing-1" {
		t.Fatalf("unexpected generated node: %+v", node)
	}
	var cfg map[string]any
	if err := json.Unmarshal(node.Config, &cfg); err != nil {
		t.Fatalf("unmarshal generated node config: %v", err)
	}
	if cfg["url"] != "https://api.billing.example.com/v2/invoices/{{trigger.invoiceId}}" {
		t.Fatalf("unexpected rendered url: %v", cfg["url"])
	}
	hdrs, _ := cfg["headers"].(map[string]any)
	if _, leaked := hdrs["Authorization"]; leaked {
		t.Fatalf("expected sensitive Authorization header excluded from static node headers: %+v", hdrs)
	}
	if hdrs["X-Trace-Id"] != "{{trigger.X-Trace-Id}}" {
		t.Fatalf("expected X-Trace-Id interpolated, got %+v", hdrs)
	}
}

func TestParseOpenAPISpec_JSON31AndSSRFBlocks(t *testing.T) {
	validJSON31 := `{
		"openapi": "3.1.0",
		"info": {"title": "CRM API", "version": "1.0.0"},
		"servers": [{"url": "https://crm.example.org/api"}],
		"paths": {
			"/contacts": {
				"delete": {
					"summary": "Delete contact"
				}
			}
		}
	}`
	prev, err := ParseOpenAPISpec([]byte(validJSON31), "")
	if err != nil {
		t.Fatalf("expected valid OpenAPI 3.1 JSON, got %v", err)
	}
	if len(prev.Operations) != 1 || prev.Operations[0].Method != "DELETE" || prev.Operations[0].OperationID != "delete_contacts" {
		t.Fatalf("unexpected fallback operation: %+v", prev.Operations)
	}

	// SSRF / internal / invalid URLs MUST all be rejected fail-closed.
	blockedURLs := []string{
		"http://127.0.0.1:8080/api",
		"http://localhost:3000/api",
		"http://169.254.169.254/latest/meta-data",
		"http://10.0.0.5/internal",
		"http://192.168.1.10/api",
		"https://metadata.google.internal/computeMetadata/v1",
		"https://service.internal/v1",
		"https://printer.local/api",
		"ftp://api.example.com/v1",
		"/relative/v1",
		"https://user:pass@api.example.com/v1",
	}
	for _, u := range blockedURLs {
		spec := `{"openapi":"3.0.0","info":{"title":"Bad"},"servers":[{"url":"` + u + `"}],"paths":{"/x":{"get":{}}}}`
		if _, err := ParseOpenAPISpec([]byte(spec), "bad"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected SSRF/invalid server URL %q to be rejected with ErrInvalidInput, got %v", u, err)
		}
	}

	// Reject Swagger 2.0 and > 2 MiB specs.
	if _, err := ParseOpenAPISpec([]byte(`{"swagger":"2.0","paths":{}}`), "old"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected Swagger 2.0 to fail with ErrInvalidInput, got %v", err)
	}
	if _, err := ParseOpenAPISpec(bytes.Repeat([]byte(" "), MaxOpenAPISpecBytes+1), "big"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected oversized OpenAPI spec to fail with ErrInvalidInput, got %v", err)
	}
}
