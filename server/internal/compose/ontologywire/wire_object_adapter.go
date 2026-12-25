package ontologywire

import (
	"context"
	"errors"
	"fmt"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// WireObjectAdapter adapts *extwire.Hub to ontology.WireObjectBackend (`CapWireObjectBackend`).
// It forwards `ontology.query`, `ontology.get`, and `ontology.mutate` calls over ext/wire v2
// and translates offline peers into ontology.ErrBackingUnavailable so modules/ontology never
// imports internal/ext/wire.
type WireObjectAdapter struct {
	Hub *extwire.Hub
}

var _ ontology.WireObjectBackend = (*WireObjectAdapter)(nil)

func (a *WireObjectAdapter) QueryWireObjects(
	ctx context.Context,
	pluginSlug string,
	req extsdk.OntologyQueryRequest,
) (*extsdk.OntologyQueryResponse, error) {
	if a == nil || a.Hub == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	resp, err := a.Hub.QueryOntology(ctx, pluginSlug, req)
	if err != nil {
		if errors.Is(err, extwire.ErrPluginOffline) {
			return nil, fmt.Errorf("%w: %v", ontology.ErrBackingUnavailable, err)
		}
		return nil, err
	}
	return resp, nil
}

func (a *WireObjectAdapter) GetWireObject(
	ctx context.Context,
	pluginSlug string,
	req extsdk.OntologyGetRequest,
) (*extsdk.OntologyGetResponse, error) {
	if a == nil || a.Hub == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	resp, err := a.Hub.GetOntologyObject(ctx, pluginSlug, req)
	if err != nil {
		if errors.Is(err, extwire.ErrPluginOffline) {
			return nil, fmt.Errorf("%w: %v", ontology.ErrBackingUnavailable, err)
		}
		return nil, err
	}
	return resp, nil
}

func (a *WireObjectAdapter) MutateWireObject(
	ctx context.Context,
	pluginSlug string,
	req extsdk.OntologyMutateRequest,
) (*extsdk.OntologyMutateResponse, error) {
	if a == nil || a.Hub == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	resp, err := a.Hub.MutateOntologyObject(ctx, pluginSlug, req)
	if err != nil {
		if errors.Is(err, extwire.ErrPluginOffline) {
			return nil, fmt.Errorf("%w: %v", ontology.ErrBackingUnavailable, err)
		}
		return nil, err
	}
	return resp, nil
}

// QueryWireObjects lets WireAdapter satisfy ontology.WireObjectBackend seamlessly alongside WireActionExecutor.
func (a *WireAdapter) QueryWireObjects(ctx context.Context, pluginSlug string, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error) {
	if a == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	return (&WireObjectAdapter{Hub: a.Hub}).QueryWireObjects(ctx, pluginSlug, req)
}

// GetWireObject lets WireAdapter satisfy ontology.WireObjectBackend seamlessly alongside WireActionExecutor.
func (a *WireAdapter) GetWireObject(ctx context.Context, pluginSlug string, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error) {
	if a == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	return (&WireObjectAdapter{Hub: a.Hub}).GetWireObject(ctx, pluginSlug, req)
}

// MutateWireObject lets WireAdapter satisfy ontology.WireObjectBackend seamlessly alongside WireActionExecutor.
func (a *WireAdapter) MutateWireObject(ctx context.Context, pluginSlug string, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error) {
	if a == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	return (&WireObjectAdapter{Hub: a.Hub}).MutateWireObject(ctx, pluginSlug, req)
}

// ProvideWireObjectBackend provides ontology.CapWireObjectBackend on Cordis Scope s backed by hub.
func ProvideWireObjectBackend(s *extruntime.Scope, hub *extwire.Hub) {
	if s == nil || hub == nil {
		return
	}
	extruntime.Provide(s, ontology.CapWireObjectBackend, ontology.WireObjectBackend(&WireObjectAdapter{Hub: hub}))
}

// InterfaceQuerierAdapter adapts *ontology.Service to contracts.OntologyInterfaceQuerier
// so sibling L3 modules (such as mod-projects) can polymorphically query Ontology Interfaces
// through Cordis Token[T] with zero cross-module Go imports.
type InterfaceQuerierAdapter struct {
	Ontology *ontology.Service
}

var _ contracts.OntologyInterfaceQuerier = (*InterfaceQuerierAdapter)(nil)

func (a *InterfaceQuerierAdapter) QueryInterface(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	query contracts.OntologyInterfaceQuery,
) ([]contracts.OntologyInterfaceItem, error) {
	if a == nil || a.Ontology == nil {
		return nil, nil
	}
	filters := make([]ontology.FilterClause, 0, len(query.Filters))
	for _, f := range query.Filters {
		filters = append(filters, ontology.FilterClause{
			Property: f.Property,
			Op:       f.Op,
			Value:    f.Value,
		})
	}
	res, err := a.Ontology.QueryInterface(ctx, spaceID, spaceSlug, principal, ontology.QueryInterfaceInput{
		Namespace: query.Namespace,
		Interface: query.Interface,
		Filters:   filters,
		Limit:     query.Limit,
	})
	if err != nil {
		return nil, err
	}
	if res == nil || len(res.Items) == 0 {
		return []contracts.OntologyInterfaceItem{}, nil
	}
	out := make([]contracts.OntologyInterfaceItem, 0, len(res.Items))
	for _, it := range res.Items {
		props := make(map[string]any, len(it.Properties))
		for k, v := range it.Properties {
			props[k] = v
		}
		out = append(out, contracts.OntologyInterfaceItem{
			URI:         it.URI,
			OntologyURI: it.OntologyURI,
			Namespace:   it.Namespace,
			ObjectType:  it.ObjectType,
			ID:          it.ID,
			Title:       it.Title,
			BackingKind: string(it.BackingKind),
			Properties:  props,
			UpdatedAt:   it.UpdatedAt,
		})
	}
	return out, nil
}
