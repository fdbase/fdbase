package ontology

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func wireRecordToBacking(r extsdk.WireOntologyRecord) BackingRecord {
	props := cloneMapShallow(r.Properties)
	return BackingRecord{
		ID:         r.ID,
		BackingURI: r.BackingURI,
		Properties: props,
		Lineage:    r.Lineage,
		UpdatedAt:  r.UpdatedAt,
	}
}

func (s *Service) queryWireProviderRecords(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	objDef extsdk.ObjectTypeDef,
	filters []FilterClause,
	sorts []SortSpec,
) ([]BackingRecord, error) {
	wireObj := s.getWireObjectBackend()
	if wireObj == nil {
		return nil, fmt.Errorf("%w: wire_provider backend is not connected", ErrBackingUnavailable)
	}
	pluginSlug := objDef.Backing.ResolvedPluginSlug()
	resType := objDef.Backing.ResolvedResourceType()
	if pluginSlug == "" || resType == "" {
		return nil, fmt.Errorf("%w: wire_provider objectType %q missing pluginSlug/resourceType", ErrInvalidInput, objDef.ID)
	}

	wireFilters := make([]extsdk.WireOntologyFilter, 0, len(filters))
	for _, f := range filters {
		wireFilters = append(wireFilters, extsdk.WireOntologyFilter{
			Property: f.Property,
			Op:       f.Op,
			Value:    f.Value,
		})
	}
	wireSorts := make([]extsdk.WireOntologySort, 0, len(sorts))
	for _, sp := range sorts {
		wireSorts = append(wireSorts, extsdk.WireOntologySort{
			Property: sp.Property,
			Desc:     sp.Desc,
		})
	}

	resp, err := wireObj.QueryWireObjects(ctx, pluginSlug, extsdk.OntologyQueryRequest{
		SpaceID:      spaceID,
		SpaceSlug:    spaceSlug,
		Namespace:    namespace,
		ObjectType:   objDef.ID,
		ResourceType: resType,
		Principal:    principal,
		Filters:      wireFilters,
		Sort:         wireSorts,
	})
	if err != nil {
		return nil, err
	}
	if resp == nil || len(resp.Records) == 0 {
		return []BackingRecord{}, nil
	}
	out := make([]BackingRecord, 0, len(resp.Records))
	for _, rec := range resp.Records {
		out = append(out, wireRecordToBacking(rec))
	}
	return out, nil
}

func (s *Service) getWireProviderRecord(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	objDef extsdk.ObjectTypeDef,
	objectID string,
) (*BackingRecord, error) {
	wireObj := s.getWireObjectBackend()
	if wireObj == nil {
		return nil, fmt.Errorf("%w: wire_provider backend is not connected", ErrBackingUnavailable)
	}
	pluginSlug := objDef.Backing.ResolvedPluginSlug()
	resType := objDef.Backing.ResolvedResourceType()
	if pluginSlug == "" || resType == "" {
		return nil, fmt.Errorf("%w: wire_provider objectType %q missing pluginSlug/resourceType", ErrInvalidInput, objDef.ID)
	}

	resp, err := wireObj.GetWireObject(ctx, pluginSlug, extsdk.OntologyGetRequest{
		SpaceID:      spaceID,
		SpaceSlug:    spaceSlug,
		Namespace:    namespace,
		ObjectType:   objDef.ID,
		ResourceType: resType,
		ObjectID:     objectID,
		Principal:    principal,
	})
	if err != nil {
		return nil, err
	}
	if resp == nil || !resp.Found || resp.Record == nil {
		return nil, fmt.Errorf("%w: object %q not found", ErrNotFound, objectID)
	}
	br := wireRecordToBacking(*resp.Record)
	return &br, nil
}

// mutateObjectBacking applies a governed `mutate_object` effect against either `native_table`
// or `wire_provider` (via `ontology.mutate`).
func (s *Service) mutateObjectBacking(
	ctx context.Context,
	spaceID, spaceSlug, namespace, execID, approvalID string,
	effIdx int,
	objDef extsdk.ObjectTypeDef,
	principal extsdk.Principal,
	objectID string,
	patch map[string]any,
) (string, error) {
	nativeTbl, _, _, _, _ := s.getBackends()
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		if nativeTbl == nil {
			return "", fmt.Errorf("%w: mutate_object requires native_table backend for %q", ErrBackingUnavailable, objDef.ID)
		}
		updated, err := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, objectID, patch)
		if err != nil {
			return "", err
		}
		if updated != nil && updated.ID != "" {
			return updated.ID, nil
		}
		return objectID, nil

	case extsdk.BackingKindWireProvider:
		wireObj := s.getWireObjectBackend()
		if wireObj == nil {
			return "", fmt.Errorf("%w: mutate_object requires wire_provider backend for %q", ErrBackingUnavailable, objDef.ID)
		}
		resp, err := wireObj.MutateWireObject(ctx, objDef.Backing.ResolvedPluginSlug(), extsdk.OntologyMutateRequest{
			SpaceID:        spaceID,
			SpaceSlug:      spaceSlug,
			Namespace:      namespace,
			ObjectType:     objDef.ID,
			ResourceType:   objDef.Backing.ResolvedResourceType(),
			Operation:      extsdk.OntologyMutateUpdate,
			ObjectID:       objectID,
			Patch:          patch,
			IdempotencyKey: fmt.Sprintf("%s:%d", execID, effIdx),
			ApprovalID:     approvalID,
			ExecutionID:    execID,
			Principal:      principal,
		})
		if err != nil {
			return "", err
		}
		if resp != nil {
			if strings.TrimSpace(resp.ObjectID) != "" {
				return strings.TrimSpace(resp.ObjectID), nil
			}
			if resp.Record != nil && strings.TrimSpace(resp.Record.ID) != "" {
				return strings.TrimSpace(resp.Record.ID), nil
			}
		}
		return objectID, nil

	default:
		return "", fmt.Errorf("%w: mutate_object unsupported for backing kind %q on %q", ErrBackingUnavailable, objDef.Backing.Kind, objDef.ID)
	}
}

// createObjectBacking applies a governed `create_object` effect against either `native_table`
// or `wire_provider` (via `ontology.mutate`).
func (s *Service) createObjectBacking(
	ctx context.Context,
	spaceID, spaceSlug, namespace, execID, approvalID string,
	effIdx int,
	objDef extsdk.ObjectTypeDef,
	principal extsdk.Principal,
	objectID string,
	patch map[string]any,
) (string, error) {
	nativeTbl, _, _, _, _ := s.getBackends()
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		if nativeTbl == nil {
			return "", fmt.Errorf("%w: create_object requires native_table backend for %q", ErrBackingUnavailable, objDef.ID)
		}
		created, err := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, objectID, patch)
		if err != nil {
			return "", err
		}
		if created != nil && created.ID != "" {
			return created.ID, nil
		}
		return objectID, nil

	case extsdk.BackingKindWireProvider:
		wireObj := s.getWireObjectBackend()
		if wireObj == nil {
			return "", fmt.Errorf("%w: create_object requires wire_provider backend for %q", ErrBackingUnavailable, objDef.ID)
		}
		resp, err := wireObj.MutateWireObject(ctx, objDef.Backing.ResolvedPluginSlug(), extsdk.OntologyMutateRequest{
			SpaceID:        spaceID,
			SpaceSlug:      spaceSlug,
			Namespace:      namespace,
			ObjectType:     objDef.ID,
			ResourceType:   objDef.Backing.ResolvedResourceType(),
			Operation:      extsdk.OntologyMutateCreate,
			ObjectID:       objectID,
			Patch:          patch,
			IdempotencyKey: fmt.Sprintf("%s:%d", execID, effIdx),
			ApprovalID:     approvalID,
			ExecutionID:    execID,
			Principal:      principal,
		})
		if err != nil {
			return "", err
		}
		if resp != nil {
			if strings.TrimSpace(resp.ObjectID) != "" {
				return strings.TrimSpace(resp.ObjectID), nil
			}
			if resp.Record != nil && strings.TrimSpace(resp.Record.ID) != "" {
				return strings.TrimSpace(resp.Record.ID), nil
			}
		}
		return objectID, nil

	default:
		return "", fmt.Errorf("%w: create_object unsupported for backing kind %q on %q", ErrBackingUnavailable, objDef.Backing.Kind, objDef.ID)
	}
}

// deleteObjectBacking applies a governed `delete_object` effect against either `native_table`
// or `wire_provider` (via `ontology.mutate`).
func (s *Service) deleteObjectBacking(
	ctx context.Context,
	spaceID, spaceSlug, namespace, execID, approvalID string,
	effIdx int,
	objDef extsdk.ObjectTypeDef,
	principal extsdk.Principal,
	objectID string,
) error {
	nativeTbl, _, _, _, _ := s.getBackends()
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		if nativeTbl == nil {
			return fmt.Errorf("%w: delete_object requires native_table backend for %q", ErrBackingUnavailable, objDef.ID)
		}
		return nativeTbl.DeleteTableRow(ctx, spaceID, objDef.Backing.TableSlug, objectID, principal)

	case extsdk.BackingKindWireProvider:
		wireObj := s.getWireObjectBackend()
		if wireObj == nil {
			return fmt.Errorf("%w: delete_object requires wire_provider backend for %q", ErrBackingUnavailable, objDef.ID)
		}
		_, err := wireObj.MutateWireObject(ctx, objDef.Backing.ResolvedPluginSlug(), extsdk.OntologyMutateRequest{
			SpaceID:        spaceID,
			SpaceSlug:      spaceSlug,
			Namespace:      namespace,
			ObjectType:     objDef.ID,
			ResourceType:   objDef.Backing.ResolvedResourceType(),
			Operation:      extsdk.OntologyMutateDelete,
			ObjectID:       objectID,
			IdempotencyKey: fmt.Sprintf("%s:%d", execID, effIdx),
			ApprovalID:     approvalID,
			ExecutionID:    execID,
			Principal:      principal,
		})
		return err

	default:
		return fmt.Errorf("%w: delete_object unsupported for backing kind %q on %q", ErrBackingUnavailable, objDef.Backing.Kind, objDef.ID)
	}
}

func (s *Service) rollbackObjectSnapshot(
	ctx context.Context,
	spaceID, spaceSlug, namespace string,
	objDef extsdk.ObjectTypeDef,
	principal extsdk.Principal,
	snap StagingDiffItem,
) error {
	switch snap.Kind {
	case extsdk.EffectMutateObject:
		if len(snap.Before) == 0 {
			return nil
		}
		if objDef.Backing.Kind != extsdk.BackingKindNativeTable && objDef.Backing.Kind != extsdk.BackingKindWireProvider {
			return nil
		}
		_, err := s.mutateObjectBacking(ctx, spaceID, spaceSlug, namespace, "rollback", "", snap.Index, objDef, principal, snap.ObjectID, sanitizeRestoreProps(snap.Before))
		return err
	case extsdk.EffectCreateObject:
		if objDef.Backing.Kind != extsdk.BackingKindNativeTable && objDef.Backing.Kind != extsdk.BackingKindWireProvider {
			return nil
		}
		err := s.deleteObjectBacking(ctx, spaceID, spaceSlug, namespace, "rollback", "", snap.Index, objDef, principal, snap.ObjectID)
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		return err
	case extsdk.EffectDeleteObject:
		if len(snap.Before) == 0 {
			return nil
		}
		if objDef.Backing.Kind != extsdk.BackingKindNativeTable && objDef.Backing.Kind != extsdk.BackingKindWireProvider {
			return nil
		}
		restoreData := sanitizeRestoreProps(snap.Before)
		if objDef.Backing.Kind == extsdk.BackingKindWireProvider {
			_, err := s.createObjectBacking(ctx, spaceID, spaceSlug, namespace, "rollback", "", snap.Index, objDef, principal, snap.ObjectID, restoreData)
			return err
		}
		nativeTbl, _, _, _, _ := s.getBackends()
		if nativeTbl == nil {
			return nil
		}
		if _, err := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, snap.ObjectID, restoreData); err != nil {
			if errors.Is(err, ErrNotFound) && snap.ObjectID != "" {
				_, recreateErr := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, "", restoreData)
				return recreateErr
			}
			return err
		}
		return nil
	default:
		return nil
	}
}
