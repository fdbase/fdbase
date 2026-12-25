package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// publishRecordUpsertedEvent emits the backward-compatible `base.record.upserted` CloudEvent
// enriched with before_diff, after_diff, changed_fields, actor_type, actor_id, and batch_id.
func (s *Store) publishRecordUpsertedEvent(
	ctx context.Context,
	tbl Table,
	rec Record,
	actor Actor,
	beforeDiff map[string]any,
	afterDiff map[string]any,
	batchID string,
) {
	if s == nil || s.bus == nil {
		return
	}
	spaceSlug := s.resolveSpaceSlug(ctx, tbl.SpaceID, "")
	subjectSpace := spaceSlug
	if subjectSpace == "" {
		subjectSpace = tbl.SpaceID
	}
	subjectTable := strings.TrimSpace(tbl.Slug)
	if subjectTable == "" {
		subjectTable = tbl.ID
	}
	op := "update"
	if rec.DataVersion <= 1 {
		op = "create"
	}
	title := ""
	if rec.Data != nil {
		for _, k := range []string{"title", "name"} {
			if v, ok := rec.Data[k].(string); ok && strings.TrimSpace(v) != "" {
				title = strings.TrimSpace(v)
				break
			}
		}
	}

	changedFields := collectSortedChangedFields(beforeDiff, afterDiff)
	actorType := normalizeRecordActorType(actor.Type)
	if strings.TrimSpace(actor.Type) == "" && strings.TrimSpace(rec.UpdatedByType) != "" {
		actorType = normalizeRecordActorType(rec.UpdatedByType)
	}
	actorID := strings.TrimSpace(actor.ID)
	if actorID == "" {
		actorID = strings.TrimSpace(rec.UpdatedBy)
	}

	evPayload := extsdk.BaseRecordUpsertedPayload{
		TableID:       tbl.ID,
		TableSlug:     tbl.Slug,
		SpaceID:       tbl.SpaceID,
		SpaceSlug:     spaceSlug,
		RecordID:      rec.ID,
		Title:         title,
		Op:            op,
		Fields:        rec.Data,
		Data:          rec.Data,
		BeforeDiff:    beforeDiff,
		AfterDiff:     afterDiff,
		ChangedFields: changedFields,
		ActorType:     actorType,
		ActorID:       actorID,
		BatchID:       strings.TrimSpace(batchID),
		AutoNumber:    rec.AutoNumber,
		DataVersion:   rec.DataVersion,
	}
	raw := marshalBoundedRecordEvent(evPayload)
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/tables",
		Type:        extsdk.EventBaseRecordUpserted,
		OrgID:       tbl.OrgID,
		SpaceID:     tbl.SpaceID,
		SubjectURI:  fmt.Sprintf("fdb://%s/tables/record/%s/%s", subjectSpace, subjectTable, rec.ID),
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

// publishRecordDeletedEvent emits `base.record.deleted` (`extsdk.EventBaseRecordDeleted`) when a
// record is soft-deleted via SoftDeleteRecord or BulkRecords(action=delete).
func (s *Store) publishRecordDeletedEvent(
	ctx context.Context,
	tbl Table,
	deletedRec Record,
	actor Actor,
	batchID string,
) {
	if s == nil || s.bus == nil {
		return
	}
	spaceSlug := s.resolveSpaceSlug(ctx, tbl.SpaceID, "")
	subjectSpace := spaceSlug
	if subjectSpace == "" {
		subjectSpace = tbl.SpaceID
	}
	subjectTable := strings.TrimSpace(tbl.Slug)
	if subjectTable == "" {
		subjectTable = tbl.ID
	}
	payloadObj := extsdk.BaseRecordDeletedPayload{
		TableID:     tbl.ID,
		TableSlug:   tbl.Slug,
		SpaceID:     tbl.SpaceID,
		SpaceSlug:   spaceSlug,
		RecordID:    deletedRec.ID,
		AutoNumber:  deletedRec.AutoNumber,
		DataVersion: deletedRec.DataVersion + 1,
		BeforeData:  deletedRec.Data,
		ActorType:   normalizeRecordActorType(actor.Type),
		ActorID:     strings.TrimSpace(actor.ID),
		BatchID:     strings.TrimSpace(batchID),
	}
	raw, _ := json.Marshal(payloadObj)
	if len(raw) >= extsdk.MaxEventDataBytes {
		payloadObj.BeforeData = nil
		raw, _ = json.Marshal(payloadObj)
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/tables",
		Type:        extsdk.EventBaseRecordDeleted,
		OrgID:       tbl.OrgID,
		SpaceID:     tbl.SpaceID,
		SubjectURI:  fmt.Sprintf("fdb://%s/tables/record/%s/%s", subjectSpace, subjectTable, deletedRec.ID),
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

// publishFieldSchemaChangedEvent emits `extsdk.EventBaseFieldSchemaChanged` so downstream
// subscribers (such as modules/ontology implicit ObjectType projection) stay synchronized.
func (s *Store) publishFieldSchemaChangedEvent(
	ctx context.Context,
	tbl Table,
	f Field,
	action string,
) {
	if s == nil || s.bus == nil {
		return
	}
	spaceSlug := s.resolveSpaceSlug(ctx, tbl.SpaceID, "")
	subjectSpace := spaceSlug
	if subjectSpace == "" {
		subjectSpace = tbl.SpaceID
	}
	subjectTable := strings.TrimSpace(tbl.Slug)
	if subjectTable == "" {
		subjectTable = tbl.ID
	}
	actorID := ""
	if p, ok := PrincipalFromContext(ctx); ok {
		actorID = strings.TrimSpace(p.UserID)
	}
	raw, _ := json.Marshal(extsdk.BaseFieldSchemaChangedPayload{
		TableID:   tbl.ID,
		TableSlug: tbl.Slug,
		SpaceID:   tbl.SpaceID,
		SpaceSlug: spaceSlug,
		FieldID:   f.ID,
		FieldKey:  f.FieldKey,
		FieldType: f.Type,
		Action:    action,
		ActorID:   actorID,
	})
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/tables",
		Type:        extsdk.EventBaseFieldSchemaChanged,
		OrgID:       tbl.OrgID,
		SpaceID:     tbl.SpaceID,
		SubjectURI:  fmt.Sprintf("fdb://%s/tables/field/%s/%s", subjectSpace, subjectTable, f.FieldKey),
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

func collectSortedChangedFields(beforeDiff, afterDiff map[string]any) []string {
	if len(beforeDiff) == 0 && len(afterDiff) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(beforeDiff)+len(afterDiff))
	for k := range beforeDiff {
		seen[k] = struct{}{}
	}
	for k := range afterDiff {
		seen[k] = struct{}{}
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func marshalBoundedRecordEvent(p extsdk.BaseRecordUpsertedPayload) []byte {
	raw, _ := json.Marshal(p)
	if len(raw) < extsdk.MaxEventDataBytes {
		return raw
	}
	// Trim redundant full maps while preserving changed_fields/diffs within PG NOTIFY/EventBus bounds.
	p.Fields = nil
	raw, _ = json.Marshal(p)
	if len(raw) < extsdk.MaxEventDataBytes {
		return raw
	}
	p.Data = nil
	raw, _ = json.Marshal(p)
	if len(raw) < extsdk.MaxEventDataBytes {
		return raw
	}
	p.BeforeDiff = nil
	p.AfterDiff = nil
	raw, _ = json.Marshal(p)
	return raw
}
