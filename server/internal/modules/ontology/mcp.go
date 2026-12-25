package ontology

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// AttachPluginScope binds the Cordis plugin Scope to Service so every active Ontology
// namespace can fork a dedicated child Scope for Ontology-as-MCP dynamic tools.
// Disposing pluginScope atomically LIFO-disposes all dynamically registered tools.
func (s *Service) AttachPluginScope(scope *extruntime.Scope) {
	s.mu.Lock()
	s.pluginScope = scope
	s.mu.Unlock()
}

// SyncAllActiveNamespaceTools loads all active schemas from PG and registers their
// typed Ontology-as-MCP tools inside forked child Scopes.
func (s *Service) SyncAllActiveNamespaceTools(ctx context.Context) error {
	if s == nil || s.pool == nil {
		return nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT space_id::text, namespace, effective_schema_json
		FROM ontology_schemas
		WHERE status = 'active'
		ORDER BY space_id, namespace
	`)
	if err != nil {
		return err
	}
	defer rows.Close()

	_, _, spaces, _ := s.getGovBridges()
	for rows.Next() {
		var spaceID, ns string
		var effRaw []byte
		if err := rows.Scan(&spaceID, &ns, &effRaw); err != nil {
			return err
		}
		schema, err := extsdk.DecodeOntologyRaw(effRaw)
		if err != nil {
			continue
		}
		slug := "org-all"
		if spaces != nil {
			if sl, _, sErr := spaces.ResolveSpaceSlug(ctx, spaceID); sErr == nil && sl != "" {
				slug = sl
			}
		}
		s.syncNamespaceTools(spaceID, slug, schema)
	}
	return rows.Err()
}

// syncNamespaceTools atomically disposes the previous child Scope for (spaceID, namespace)
// and registers fresh typed MCP tools:
//   - `ontology_query_<ns>_<type>`
//   - `ontology_query_interface_<ns>_<iface>`
//   - `ontology_traverse_<ns>_<link>`
//   - `action_<ns>_<action>`
// Every tool enforces OSP row filtering, PSP field masking, and L1 HITL approvals before returning!
func (s *Service) syncNamespaceTools(spaceID, spaceSlug string, schema *extsdk.OntologySchema) {
	if s == nil || schema == nil {
		return
	}
	key := spaceID + ":" + schema.Namespace

	s.mu.Lock()
	parent := s.pluginScope
	if prev := s.nsScopes[key]; prev != nil {
		delete(s.nsScopes, key)
		s.mu.Unlock()
		_ = prev.Dispose(context.Background())
		s.mu.Lock()
		parent = s.pluginScope
	}
	if parent == nil || parent.Disposed() {
		s.mu.Unlock()
		return
	}
	child := parent.Fork("ontology:ns:"+schema.Namespace+":"+spaceID, extsdk.ScopeLevelSpace)
	s.nsScopes[key] = child
	s.mu.Unlock()

	ns := schema.Namespace
	defaultSpaceID := spaceID
	defaultSpaceSlug := spaceSlug

	batch := make([]extruntime.ToolRegistration, 0, len(schema.ObjectTypes)+len(schema.LinkTypes)+len(schema.ActionTypes))

	// 1. Register `ontology_query_<ns>_<type>` for each ObjectType.
	for _, objDef := range schema.ObjectTypes {
		ot := objDef
		toolName := fmt.Sprintf("ontology_query_%s_%s", ns, ot.ID)
		desc := ot.Description
		if desc == "" {
			desc = fmt.Sprintf("Query %s.%s ontology objects with OSP row security and PSP field masking.", ns, ot.ID)
		}
		spec := extsdk.ToolSpec{
			Name:        toolName,
			Title:       fmt.Sprintf("Query %s.%s", ns, ot.ID),
			Description: desc,
			PluginSlug:  ModuleSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: buildQueryToolInputSchema(ot),
		}
		batch = append(batch, extruntime.ToolRegistration{
			Spec: spec,
			Handler: func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return s.invokeQueryTool(ctx, defaultSpaceID, defaultSpaceSlug, ns, ot.ID, req)
			},
		})
	}

	// 1b. Register `ontology_query_interface_<ns>_<iface>` for each polymorphic Interface.
	for _, ifaceDef := range schema.Interfaces {
		iface := ifaceDef
		toolName := fmt.Sprintf("ontology_query_interface_%s_%s", ns, iface.ID)
		desc := iface.Description
		if desc == "" {
			desc = fmt.Sprintf("Polymorphically query all objects implementing interface %s.%s with per-source OSP row security and PSP field masking.", ns, iface.ID)
		}
		spec := extsdk.ToolSpec{
			Name:        toolName,
			Title:       fmt.Sprintf("Query Interface %s.%s", ns, iface.ID),
			Description: desc,
			PluginSlug:  ModuleSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: buildQueryInterfaceToolInputSchema(iface),
		}
		_, _ = child.RegisterToolE(spec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			return s.invokeQueryInterfaceTool(ctx, defaultSpaceID, defaultSpaceSlug, ns, iface.ID, req)
		})
	}

	// 2. Register `ontology_traverse_<ns>_<link>` for each LinkType.
	for _, linkDef := range schema.LinkTypes {
		lt := linkDef
		toolName := fmt.Sprintf("ontology_traverse_%s_%s", ns, lt.ID)
		desc := lt.Description
		if desc == "" {
			desc = fmt.Sprintf("Traverse typed link %s.%s (%s -> %s) with OSP/PSP security.", ns, lt.ID, lt.From, lt.To)
		}
		spec := extsdk.ToolSpec{
			Name:        toolName,
			Title:       fmt.Sprintf("Traverse %s.%s", ns, lt.ID),
			Description: desc,
			PluginSlug:  ModuleSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space_slug": map[string]any{"type": "string", "description": "Optional target space slug"},
					"from_ids": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": fmt.Sprintf("Source %s object IDs to traverse from", lt.From),
					},
					"limit": map[string]any{"type": "integer", "description": "Max target objects to return"},
				},
			},
		}
		batch = append(batch, extruntime.ToolRegistration{
			Spec: spec,
			Handler: func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return s.invokeTraverseTool(ctx, defaultSpaceID, defaultSpaceSlug, ns, lt.ID, req)
			},
		})
	}

	// 3. Register `action_<ns>_<action>` for each Kinetic ActionType.
	for _, actDef := range schema.ActionTypes {
		act := actDef
		toolName := fmt.Sprintf("action_%s_%s", ns, act.ID)
		desc := act.Description
		if desc == "" {
			desc = fmt.Sprintf("Execute governed Kinetic Action %s.%s (validates preconditions & enforces HITL approvals).", ns, act.ID)
		}
		spec := extsdk.ToolSpec{
			Name:        toolName,
			Title:       fmt.Sprintf("Action %s.%s", ns, act.ID),
			Description: desc,
			PluginSlug:  ModuleSlug,
			RiskLevel:   effectiveRiskLevel(act),
			ReadOnly:    false,
			InputSchema: buildActionToolInputSchema(act),
		}
		batch = append(batch, extruntime.ToolRegistration{
			Spec: spec,
			Handler: func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return s.invokeActionTool(ctx, defaultSpaceID, defaultSpaceSlug, ns, act.ID, req)
			},
		})
	}

	if _, err := child.RegisterToolBatchE(batch); errors.Is(err, extruntime.ErrToolConflict) {
		// Preserve partial registration behavior if a single tool name collides across spaces.
		for _, item := range batch {
			_, _ = child.RegisterToolE(item.Spec, item.Handler)
		}
	}
}

func (s *Service) disposeNamespaceTools(spaceID, namespace string) {
	key := spaceID + ":" + namespace
	s.mu.Lock()
	child := s.nsScopes[key]
	delete(s.nsScopes, key)
	s.mu.Unlock()
	if child != nil {
		_ = child.Dispose(context.Background())
	}
}

func (s *Service) disposeSpaceTools(spaceID string) {
	prefix := spaceID + ":"
	s.mu.Lock()
	var toDispose []*extruntime.Scope
	for k, sc := range s.nsScopes {
		if strings.HasPrefix(k, prefix) {
			toDispose = append(toDispose, sc)
			delete(s.nsScopes, k)
		}
	}
	s.mu.Unlock()
	for _, sc := range toDispose {
		_ = sc.Dispose(context.Background())
	}
}

func (s *Service) disposeAllNamespaceTools() {
	s.mu.Lock()
	toDispose := make([]*extruntime.Scope, 0, len(s.nsScopes))
	for k, sc := range s.nsScopes {
		toDispose = append(toDispose, sc)
		delete(s.nsScopes, k)
	}
	s.mu.Unlock()
	for _, sc := range toDispose {
		_ = sc.Dispose(context.Background())
	}
}

var privatePublicChannelAttrKeys = map[string]struct{}{
	"department":    {},
	"department_id": {},
	"clearance":     {},
	"regions":       {},
	"groups":        {},
	"roles":         {},
	"teams":         {},
	"email":         {},
	"user_id":       {},
	"role":          {},
}

func sanitizePublicChannelScopeAttrs(attrs map[string]any) map[string]any {
	if len(attrs) == 0 {
		return nil
	}
	clean := make(map[string]any, len(attrs))
	for k, v := range attrs {
		if _, banned := privatePublicChannelAttrKeys[strings.ToLower(strings.TrimSpace(k))]; banned {
			continue
		}
		clean[k] = v
	}
	return clean
}

func (s *Service) resolveMCPTargetSpace(ctx context.Context, defaultSpaceID, defaultSpaceSlug, argSpaceSlug, requiredPerm string, req extsdk.ToolInvocation) (spaceID, spaceSlug, orgID string, effectivePrincipal extsdk.Principal, err error) {
	isPublicChannel := extsdk.IsPublicChannelVisibility(req.ConversationVisibility)
	slug := strings.TrimSpace(argSpaceSlug)
	if slug == "" {
		slug = strings.TrimSpace(req.SpaceSlug)
	}
	_, _, spaces, _ := s.getGovBridges()
	spaceID = defaultSpaceID
	spaceSlug = defaultSpaceSlug
	orgID = req.Principal.OrgID

	if slug != "" && slug != defaultSpaceSlug {
		if isPublicChannel {
			return "", "", "", extsdk.Principal{}, fmt.Errorf("%w: cross-space access is forbidden in public channels", ErrForbidden)
		}
		if spaces == nil {
			return "", "", "", extsdk.Principal{}, fmt.Errorf("%w: space resolver unavailable", ErrForbidden)
		}
		id, rErr := spaces.ResolveSpaceBySlug(ctx, req.Principal.OrgID, slug)
		if rErr != nil {
			return "", "", "", extsdk.Principal{}, rErr
		}
		spaceID = id
		spaceSlug = slug
		if _, resolvedOrg, sErr := spaces.ResolveSpaceSlug(ctx, id); sErr == nil && resolvedOrg != "" {
			orgID = resolvedOrg
		}
	} else if orgID == "" && spaces != nil {
		if sl, oID, sErr := spaces.ResolveSpaceSlug(ctx, defaultSpaceID); sErr == nil {
			if spaceSlug == "" {
				spaceSlug = sl
			}
			orgID = oID
		}
	}

	if isPublicChannel && !strings.EqualFold(strings.TrimSpace(requiredPerm), "read") {
		return "", "", "", extsdk.Principal{}, fmt.Errorf("%w: mutating ontology actions are forbidden in public channels", ErrForbidden)
	}

	// Enforce Space ACL on EVERY MCP tool invocation (fail-closed cross-space IDOR protection).
	if spaces != nil {
		if err := spaces.CheckSpacePermission(ctx, req.Principal, spaceID, requiredPerm); err != nil {
			return "", "", "", extsdk.Principal{}, err
		}
	}

	effectivePrincipal = req.Principal
	if isPublicChannel {
		// Defense-in-depth (L2-06 / DECISIONS #20): even if a caller bypassed CompositeToolRegistry
		// and passed an elevated Principal with ConversationVisibility=="space", unconditionally
		// downgrade to channel_public and strip private attributes before executing OSP/PSP.
		var publicScopeAttrs map[string]any
		if req.Principal.IsPublicChannelPrincipal() {
			if pubSID, _ := req.Principal.Attr("public_space_id"); pubSID == spaceID && req.Principal.UserID == "space:"+spaceID {
				publicScopeAttrs = sanitizePublicChannelScopeAttrs(req.Principal.CloneAttrs())
			}
		}
		base := req.Principal
		if strings.TrimSpace(base.OrgID) == "" {
			base.OrgID = orgID
		}
		if strings.TrimSpace(base.SpaceSlug) == "" {
			base.SpaceSlug = spaceSlug
		}
		effectivePrincipal = extsdk.DerivePublicChannelPrincipal(base, spaceID, publicScopeAttrs)
	}
	return spaceID, spaceSlug, orgID, effectivePrincipal, nil
}

func (s *Service) invokeQueryTool(ctx context.Context, defaultSpaceID, defaultSpaceSlug, ns, objType string, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		SpaceSlug  string          `json:"space_slug,omitempty"`
		Filters    []FilterClause  `json:"filters,omitempty"`
		Sort       []SortSpec      `json:"sort,omitempty"`
		Aggregates []AggregateSpec `json:"aggregates,omitempty"`
		Limit      int             `json:"limit,omitempty"`
		Offset     int             `json:"offset,omitempty"`
	}
	if len(req.Arguments) > 0 {
		if err := json.Unmarshal(req.Arguments, &args); err != nil {
			return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
		}
	}
	spaceID, spaceSlug, _, principal, err := s.resolveMCPTargetSpace(ctx, defaultSpaceID, defaultSpaceSlug, args.SpaceSlug, "read", req)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	res, err := s.QueryObjects(ctx, spaceID, spaceSlug, principal, QueryObjectsInput{
		Namespace:  ns,
		ObjectType: objType,
		Filters:    args.Filters,
		Sort:       args.Sort,
		Aggregates: args.Aggregates,
		Limit:      args.Limit,
		Offset:     args.Offset,
	})
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	raw, _ := json.Marshal(res)
	return &extsdk.ToolResult{
		Content: string(raw),
		Data:    raw,
	}, nil
}

func (s *Service) invokeQueryInterfaceTool(ctx context.Context, defaultSpaceID, defaultSpaceSlug, ns, ifaceID string, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		SpaceSlug  string          `json:"space_slug,omitempty"`
		Filters    []FilterClause  `json:"filters,omitempty"`
		Sort       []SortSpec      `json:"sort,omitempty"`
		Aggregates []AggregateSpec `json:"aggregates,omitempty"`
		Limit      int             `json:"limit,omitempty"`
		Offset     int             `json:"offset,omitempty"`
	}
	if len(req.Arguments) > 0 {
		if err := json.Unmarshal(req.Arguments, &args); err != nil {
			return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
		}
	}
	spaceID, spaceSlug, _, principal, err := s.resolveMCPTargetSpace(ctx, defaultSpaceID, defaultSpaceSlug, args.SpaceSlug, "read", req)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	res, err := s.QueryInterface(ctx, spaceID, spaceSlug, principal, QueryInterfaceInput{
		Namespace:  ns,
		Interface:  ifaceID,
		Filters:    args.Filters,
		Sort:       args.Sort,
		Aggregates: args.Aggregates,
		Limit:      args.Limit,
		Offset:     args.Offset,
	})
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	raw, _ := json.Marshal(res)
	return &extsdk.ToolResult{
		Content: string(raw),
		Data:    raw,
	}, nil
}

func (s *Service) invokeTraverseTool(ctx context.Context, defaultSpaceID, defaultSpaceSlug, ns, linkType string, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		SpaceSlug string   `json:"space_slug,omitempty"`
		FromIDs   []string `json:"from_ids,omitempty"`
		Limit     int      `json:"limit,omitempty"`
	}
	if len(req.Arguments) > 0 {
		if err := json.Unmarshal(req.Arguments, &args); err != nil {
			return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
		}
	}
	spaceID, spaceSlug, _, principal, err := s.resolveMCPTargetSpace(ctx, defaultSpaceID, defaultSpaceSlug, args.SpaceSlug, "read", req)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	res, err := s.TraverseLinks(ctx, spaceID, spaceSlug, principal, TraverseLinksInput{
		Namespace: ns,
		LinkType:  linkType,
		FromIDs:   args.FromIDs,
		Limit:     args.Limit,
	})
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	raw, _ := json.Marshal(res)
	return &extsdk.ToolResult{
		Content: string(raw),
		Data:    raw,
	}, nil
}

func (s *Service) invokeActionTool(ctx context.Context, defaultSpaceID, defaultSpaceSlug, ns, actionType string, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	rawMap := map[string]any{}
	if len(req.Arguments) > 0 {
		if err := json.Unmarshal(req.Arguments, &rawMap); err != nil {
			return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
		}
	}
	argSpaceSlug, _ := rawMap["space_slug"].(string)
	dryRun, _ := rawMap["dry_run"].(bool)
	params := map[string]any{}
	if nested, ok := rawMap["parameters"].(map[string]any); ok {
		params = nested
	} else {
		for k, v := range rawMap {
			if k == "space_slug" || k == "dry_run" {
				continue
			}
			params[k] = v
		}
	}

	perm := "write"
	if dryRun {
		perm = "read"
	}
	spaceID, spaceSlug, orgID, principal, err := s.resolveMCPTargetSpace(ctx, defaultSpaceID, defaultSpaceSlug, argSpaceSlug, perm, req)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	res, err := s.ExecuteAction(ctx, orgID, spaceID, spaceSlug, principal, ActionExecuteInput{
		Namespace:  ns,
		ActionType: actionType,
		Parameters: params,
		DryRun:     dryRun,
	})
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	raw, _ := json.Marshal(res)
	return &extsdk.ToolResult{
		Content:    string(raw),
		Data:       raw,
		IsError:    res.Status == ActionStatusRejected || res.Status == ActionStatusFailed,
		NeedsHITL:  res.Status == ActionStatusPendingApproval,
		ApprovalID: res.ApprovalID,
	}, nil
}

func buildQueryToolInputSchema(ot extsdk.ObjectTypeDef) map[string]any {
	propKeys := make([]string, 0, len(ot.Properties))
	for _, p := range ot.Properties {
		propKeys = append(propKeys, p.Key)
	}
	return buildGenericQueryInputSchema(propKeys)
}

func buildQueryInterfaceToolInputSchema(iface extsdk.InterfaceDef) map[string]any {
	return buildGenericQueryInputSchema(iface.Properties)
}

func buildGenericQueryInputSchema(propKeys []string) map[string]any {
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"space_slug": map[string]any{"type": "string", "description": "Optional target space slug"},
			"filters": map[string]any{
				"type":        "array",
				"description": fmt.Sprintf("Filter predicates over properties (%s)", strings.Join(propKeys, ", ")),
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"property": map[string]any{"type": "string"},
						"op":       map[string]any{"type": "string", "enum": []string{"eq", "neq", "gt", "gte", "lt", "lte", "in", "contains"}},
						"value":    map[string]any{},
					},
					"required": []string{"property", "op", "value"},
				},
			},
			"sort": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"property": map[string]any{"type": "string"},
						"desc":     map[string]any{"type": "boolean"},
					},
				},
			},
			"aggregates": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"alias":    map[string]any{"type": "string"},
						"op":       map[string]any{"type": "string", "enum": []string{"count", "sum", "avg", "min", "max"}},
						"property": map[string]any{"type": "string"},
					},
				},
			},
			"limit":  map[string]any{"type": "integer"},
			"offset": map[string]any{"type": "integer"},
		},
	}
}

func buildActionToolInputSchema(act extsdk.ActionTypeDef) map[string]any {
	props := map[string]any{
		"space_slug": map[string]any{"type": "string", "description": "Optional target space slug"},
		"dry_run":    map[string]any{"type": "boolean", "description": "Preview staging diff without committing"},
	}
	var required []string
	for _, p := range act.Parameters {
		schemaType := "string"
		switch p.Type {
		case extsdk.ActionParamNumber, extsdk.ActionParamCurrency, extsdk.ActionParamPercent:
			schemaType = "number"
		case extsdk.ActionParamInteger:
			schemaType = "integer"
		case extsdk.ActionParamBoolean:
			schemaType = "boolean"
		case extsdk.ActionParamStringList:
			schemaType = "array"
		case extsdk.ActionParamJSON:
			schemaType = "object"
		}
		field := map[string]any{"type": schemaType}
		if p.Description != "" {
			field["description"] = p.Description
		} else if p.ObjectType != "" {
			field["description"] = fmt.Sprintf("Reference ID of %s object", p.ObjectType)
		}
		if schemaType == "array" {
			field["items"] = map[string]any{"type": "string"}
		}
		props[p.Name] = field
		if p.Required {
			required = append(required, p.Name)
		}
	}
	out := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		out["required"] = required
	}
	return out
}
