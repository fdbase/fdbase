package wireclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// DispatchFrame executes a complete incoming wire v2 Frame, propagating Frame.Attachments
// and Frame.Traceparent into ctx before invoking Dispatch.
func (c *Client) DispatchFrame(ctx context.Context, frame Frame) (json.RawMessage, *RPCError) {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(frame.Attachments) > 0 {
		ctx = WithAttachments(ctx, frame.Attachments)
	}
	if frame.Traceparent != "" {
		ctx = WithTraceparent(ctx, frame.Traceparent)
	}
	return c.Dispatch(ctx, frame.Method, frame.Params)
}

// Dispatch executes a single wire v2 RPC method against the client's registered handlers.
// It is safe for concurrent use and can also be called directly in unit tests.
func (c *Client) Dispatch(ctx context.Context, method string, params json.RawMessage) (res json.RawMessage, rpcErr *RPCError) {
	defer func() {
		if r := recover(); r != nil {
			res = nil
			rpcErr = &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("handler panic: %v", r)}
		}
	}()

	switch method {
	case MethodPluginHealth:
		b, _ := json.Marshal(c.currentHealth(ctx))
		return b, nil

	case MethodToolList:
		b, _ := json.Marshal(c.Tools())
		return b, nil

	case MethodToolInvoke:
		var inv extsdk.ToolInvocation
		if err := json.Unmarshal(params, &inv); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid tool invocation: " + err.Error()}
		}
		c.mu.RLock()
		fn := c.toolHandlers[inv.ToolName]
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unknown tool %q", inv.ToolName)}
		}
		out, err := fn(ctx, inv)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodHTTPInvoke:
		c.mu.RLock()
		fn := c.httpHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req HTTPInvokeParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid http.invoke params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodSearchQuery:
		c.mu.RLock()
		fn := c.searchHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var sq SearchQueryParams
		if err := json.Unmarshal(params, &sq); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid search.query params: " + err.Error()}
		}
		out, err := fn(ctx, sq.Principal, sq.Query)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodResourceResolve:
		c.mu.RLock()
		fn := c.resourceHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var rr ResourceResolveParams
		if err := json.Unmarshal(params, &rr); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid resource.resolve params: " + err.Error()}
		}
		out, err := fn(ctx, rr.Principal, rr.URI)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodConnectorSyncBatch:
		c.mu.RLock()
		fn := c.connectorSyncBatchHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ConnectorSyncBatchParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.sync_batch params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Principal, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodConnectorWriteback:
		c.mu.RLock()
		fn := c.connectorWritebackHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ConnectorWritebackParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.writeback params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Principal, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodActionExecute:
		c.mu.RLock()
		fn := c.actionExecuteHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ActionExecuteParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid action.execute params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodCommandInvoke:
		var req CommandInvokeParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid command.invoke params: " + err.Error()}
		}
		c.mu.RLock()
		fn := c.commandHandlers[strings.TrimSpace(req.Command)]
		if fn == nil {
			fn = c.defaultCommand
		}
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unknown command %q", req.Command)}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodEventDeliver:
		c.mu.RLock()
		fn := c.eventHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var ed EventDeliverParams
		if err := json.Unmarshal(params, &ed); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid event.deliver params: " + err.Error()}
		}
		if err := fn(ctx, ed.Event); err != nil {
			return nil, toRPCError(err)
		}
		return json.RawMessage(`{"ok":true}`), nil

	case MethodOntologyQuery:
		c.mu.RLock()
		fn := c.ontologyQueryHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req OntologyQueryParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid ontology.query params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodOntologyGet:
		c.mu.RLock()
		fn := c.ontologyGetHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req OntologyGetParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid ontology.get params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodOntologyMutate:
		c.mu.RLock()
		fn := c.ontologyMutateHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req OntologyMutateParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid ontology.mutate params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodApprovalDecided:
		c.mu.RLock()
		fn := c.approvalDecidedHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ApprovalDecidedParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid approval.decided params: " + err.Error()}
		}
		if err := fn(ctx, req.Notification); err != nil {
			return nil, toRPCError(err)
		}
		return json.RawMessage(`{"ok":true}`), nil

	case MethodSpaceLifecycle:
		c.mu.RLock()
		fn := c.spaceLifecycleHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req SpaceLifecycleParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid space.lifecycle params: " + err.Error()}
		}
		if err := req.Event.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		if err := fn(ctx, req.Event); err != nil {
			return nil, toRPCError(err)
		}
		return json.RawMessage(`{"ok":true}`), nil

	case MethodConnectorDiscoverSchema:
		c.mu.RLock()
		fn := c.connectorDiscoverSchemaHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ConnectorDiscoverSchemaParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.discover_schema params: " + err.Error()}
		}
		secretsSnapshot := extsdk.CloneSecrets(req.Request.Secrets)
		defer func() {
			extsdk.ClearSecrets(req.Request.Secrets)
			extsdk.ClearSecrets(secretsSnapshot)
		}()
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: extsdk.ScrubSecrets(err.Error(), secretsSnapshot)}
		}
		out, err := fn(ctx, req.Principal, req.Request)
		if err != nil {
			return nil, scrubRPCError(toRPCError(err), secretsSnapshot)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: extsdk.ScrubSecrets(err.Error(), secretsSnapshot)}
		}
		return b, nil

	case MethodTriggerEnable:
		c.mu.RLock()
		fn := c.triggerEnableHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireTriggerLifecycleParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid trigger.enable params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodTriggerDisable:
		c.mu.RLock()
		fn := c.triggerDisableHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireTriggerLifecycleParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid trigger.disable params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodTriggerPoll:
		c.mu.RLock()
		fn := c.triggerPollHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireTriggerPollParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid trigger.poll params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodToolOptions:
		c.mu.RLock()
		fn := c.toolOptionsHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireToolOptionsParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid tool.options params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	default:
		c.mu.RLock()
		fn := c.rawHandlers[method]
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unsupported method %q", method)}
		}
		out, err := fn(ctx, params)
		if err != nil {
			return nil, toRPCError(err)
		}
		return out, nil
	}
}

func toRPCError(err error) *RPCError {
	if err == nil {
		return nil
	}
	var typed *RPCError
	if errors.As(err, &typed) {
		return typed
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return &RPCError{Code: CodeCanceled, Message: err.Error()}
	}
	return &RPCError{Code: CodeInternalError, Message: err.Error()}
}
