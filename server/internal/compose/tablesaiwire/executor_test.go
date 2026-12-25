package tablesaiwire

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
)

func TestGatewayExecutor_SuccessJSONAndPlainText(t *testing.T) {
	t.Run("structured json output", func(t *testing.T) {
		var captured gateway.ChatRequest
		exec := NewGatewayExecutor(nil, WithChatCompletionFunc(func(_ context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error) {
			captured = req
			return gateway.ChatResponse{
				Content: `{"value":"Enterprise Tier","confidence":0.94,"citations":[{"field_key":"notes","quote":"500 seats annual contract"}]}`,
				Usage:   gateway.ChatUsage{Model: "gpt-4o-mini"},
			}, nil
		}))

		resp, err := exec.ExecuteAIField(context.Background(), tables.AIFieldExecutionRequest{
			OrgID:   "org-1",
			SpaceID: "space-1",
			UserID:  "user-1",
			TableSchema: tables.TableWithSchema{
				Table: tables.Table{Name: "Accounts"},
			},
			Field:        tables.Field{FieldKey: "ai_tier", Name: "AI Tier", Type: tables.FieldTypeAI},
			RecordID:     "rec-1",
			RowData:      map[string]any{"notes": "500 seats annual contract"},
			Prompt:       "Classify account tier",
			SourceFields: []string{"notes"},
			ModelAlias:   "fast",
		})
		if err != nil {
			t.Fatalf("ExecuteAIField: %v", err)
		}
		if captured.Source != "table_ai_column" || captured.ModelAlias != "fast" || !captured.JSONMode {
			t.Fatalf("unexpected gateway request: %+v", captured)
		}
		if resp.Value != "Enterprise Tier" {
			t.Fatalf("expected 'Enterprise Tier', got %#v", resp.Value)
		}
		if resp.Model != "gpt-4o-mini" {
			t.Fatalf("expected model gpt-4o-mini, got %q", resp.Model)
		}
		if resp.Confidence != 0.94 {
			t.Fatalf("expected confidence 0.94, got %v", resp.Confidence)
		}
		if len(resp.Citations) != 1 || resp.Citations[0].FieldKey != "notes" {
			t.Fatalf("unexpected citations: %+v", resp.Citations)
		}
		if len(resp.PromptHash) != 64 {
			t.Fatalf("expected sha256 prompt hash, got %q", resp.PromptHash)
		}
	})

	t.Run("plain text fallback", func(t *testing.T) {
		exec := NewGatewayExecutor(nil, WithChatCompletionFunc(func(_ context.Context, _ gateway.ChatRequest) (gateway.ChatResponse, error) {
			return gateway.ChatResponse{
				Content: "Summary of deal",
				Usage:   gateway.ChatUsage{Model: "claude-sonnet"},
			}, nil
		}))
		resp, err := exec.ExecuteAIField(context.Background(), tables.AIFieldExecutionRequest{
			Field:        tables.Field{FieldKey: "ai_summary", Name: "Summary", Type: tables.FieldTypeAI},
			RowData:      map[string]any{"title": "Acme"},
			Prompt:       "Summarize",
			SourceFields: []string{"title"},
		})
		if err != nil {
			t.Fatalf("ExecuteAIField plain text: %v", err)
		}
		if resp.Value != "Summary of deal" || resp.Model != "claude-sonnet" || resp.Confidence != 0.75 {
			t.Fatalf("unexpected plain text response: %+v", resp)
		}
	})
}

func TestGatewayExecutor_UnconfiguredProviderReturnsStructuredError(t *testing.T) {
	// 1. Nil store and nil chatFn -> ErrAIProviderNotConfigured
	execNil := NewGatewayExecutor(nil)
	_, err := execNil.ExecuteAIField(context.Background(), tables.AIFieldExecutionRequest{
		Field:  tables.Field{FieldKey: "ai_summary", Type: tables.FieldTypeAI},
		Prompt: "Summarize",
	})
	if !errors.Is(err, tables.ErrAIProviderNotConfigured) {
		t.Fatalf("expected ErrAIProviderNotConfigured for nil store, got %v", err)
	}

	// 2. Gateway returns ErrNoUsableModel -> wrapped ErrAIProviderNotConfigured (never fabricates fake result)
	execNoModel := NewGatewayExecutor(nil, WithChatCompletionFunc(func(_ context.Context, _ gateway.ChatRequest) (gateway.ChatResponse, error) {
		return gateway.ChatResponse{}, gateway.ErrNoUsableModel
	}))
	_, err = execNoModel.ExecuteAIField(context.Background(), tables.AIFieldExecutionRequest{
		Field:  tables.Field{FieldKey: "ai_summary", Type: tables.FieldTypeAI},
		Prompt: "Summarize",
	})
	if !errors.Is(err, tables.ErrAIProviderNotConfigured) {
		t.Fatalf("expected ErrAIProviderNotConfigured for ErrNoUsableModel, got %v", err)
	}

	// 3. Generic upstream error is NOT misclassified as unconfigured
	execUpstream := NewGatewayExecutor(nil, WithChatCompletionFunc(func(_ context.Context, _ gateway.ChatRequest) (gateway.ChatResponse, error) {
		return gateway.ChatResponse{}, errors.New("upstream 502 bad gateway")
	}))
	_, err = execUpstream.ExecuteAIField(context.Background(), tables.AIFieldExecutionRequest{
		Field:  tables.Field{FieldKey: "ai_summary", Type: tables.FieldTypeAI},
		Prompt: "Summarize",
	})
	if err == nil || errors.Is(err, tables.ErrAIProviderNotConfigured) || !strings.Contains(err.Error(), "502") {
		t.Fatalf("expected raw upstream error, got %v", err)
	}
}

func TestAttachGatewayExecutor_AttachAndCleanup(t *testing.T) {
	store := tables.NewStore(nil)
	gw := &gateway.Store{}

	cleanup := AttachGatewayExecutor(store, gw)
	if store.AIFieldExecutor() == nil {
		t.Fatal("expected AIFieldExecutor attached to store")
	}
	if err := cleanup(context.Background()); err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	if store.AIFieldExecutor() != nil {
		t.Fatal("expected AIFieldExecutor detached after cleanup")
	}
}
