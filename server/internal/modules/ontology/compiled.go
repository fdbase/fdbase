package ontology

import (
	"container/list"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/expr-lang/expr/vm"

	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// DefaultSchemaCacheTTL bounds staleness in multi-replica deployments even if HA pub/sub drops a signal.
	DefaultSchemaCacheTTL = 30 * time.Second
	// DefaultSchemaCacheCapacity caps the number of compiled ontologies cached in process memory.
	DefaultSchemaCacheCapacity = 256
	// DefaultSchemaCacheMaxBytes caps the estimated heap footprint (~16 MiB) of cached compiled ontologies.
	DefaultSchemaCacheMaxBytes = 16 << 20
	// EventOntologySchemaChanged is the low-frequency platform/ha ControlSignal type
	// broadcast over PG LISTEN/NOTIFY whenever an ontology schema or L5 overlay mutates.
	EventOntologySchemaChanged = "ontology.schema.changed"
)

// SchemaInvalidationBus is the minimal platform/ha.ControlBus contract used to
// broadcast and receive cross-replica ontology schema cache invalidations.
type SchemaInvalidationBus interface {
	Publish(ctx context.Context, sig ha.ControlSignal) error
	Subscribe(eventType string, handler ha.SignalHandler) func()
}

type ontologyInvalidationPayload struct {
	SpaceID   string `json:"space_id,omitempty"`
	Namespace string `json:"namespace,omitempty"`
	Version   int    `json:"version,omitempty"`
	Checksum  string `json:"checksum,omitempty"`
	All       bool   `json:"all,omitempty"`
}

// CompiledFormula holds an AOT-compiled sandboxed formula property expression.
type CompiledFormula struct {
	Key  string
	Expr string
	Prog *vm.Program
	Err  error
}

// CompiledPropertyMask holds a pre-parsed PSP property mask AST and its principalOnly classification.
type CompiledPropertyMask struct {
	Def           extsdk.PropertyMaskDef
	AllowWhenAST  polNode
	AllowWhenErr  error
	PrincipalOnly bool
}

// CompiledObjectType holds immutable O(1) lookup tables, pre-parsed OSP/PSP ASTs, and pre-compiled formulas.
type CompiledObjectType struct {
	Def                    extsdk.ObjectTypeDef
	PropsByKey             map[string]extsdk.PropertyDef
	NumericProps           map[string]bool
	DefaultProps           []extsdk.PropertyDef
	Formulas               []CompiledFormula
	HasOSP                 bool
	RowFilterAST           polNode
	RowFilterErr           error
	RowFilterPrincipalOnly bool
	PropertyMasks          []CompiledPropertyMask
	PropertyMasksByProp    map[string][]int
}

// CompiledExpr holds a pre-compiled sandboxed action expression.
type CompiledExpr struct {
	Raw  string
	Prog *vm.Program
	Err  error
}

// CompiledValidation holds a pre-compiled ActionType precondition validation.
type CompiledValidation struct {
	Expr    string
	Message string
	Prog    *vm.Program
	Err     error
}

// CompiledPatchValue represents one compiled value in an ActionType patch/payload or link endpoint.
type CompiledPatchValue struct {
	IsExpr  bool
	Literal any
	Prog    *vm.Program
	Map     *CompiledPatchMap
}

// CompiledPatchEntry is one key-value pair in a CompiledPatchMap.
type CompiledPatchEntry struct {
	Key string
	Val CompiledPatchValue
}

// CompiledPatchMap stores pre-compiled patch/payload expressions as a slice for fast iteration.
type CompiledPatchMap struct {
	Entries []CompiledPatchEntry
}

// CompiledActionEffect stores pre-compiled expressions for one ActionType effect.
type CompiledActionEffect struct {
	Def      extsdk.ActionEffectDef
	Patch    *CompiledPatchMap
	Payload  *CompiledPatchMap
	FromExpr *CompiledPatchValue
	ToExpr   *CompiledPatchValue
}

// CompiledActionType holds an immutable AOT-compiled Kinetic ActionType execution plan.
type CompiledActionType struct {
	Def           extsdk.ActionTypeDef
	Validations   []CompiledValidation
	HITLCondition *CompiledExpr
	Effects       []CompiledActionEffect
}

// CompiledOntology is an immutable AOT-compiled snapshot of an effective ontology schema.
type CompiledOntology struct {
	SpaceID        string
	Namespace      string
	Version        int
	Checksum       string
	UpdatedAt      time.Time
	Record         *OntologyRecord
	EstimatedBytes int64
	Objects        map[string]*CompiledObjectType
	Links          map[string]extsdk.LinkTypeDef
	Actions        map[string]*CompiledActionType
}

// CompileOntologyRecord AOT-compiles an OntologyRecord into an immutable CompiledOntology snapshot.
func CompileOntologyRecord(rec *OntologyRecord, rawBytes int64) *CompiledOntology {
	if rec == nil {
		return nil
	}
	cp := *rec
	co := compileOntologySchema(&cp.Effective)
	co.SpaceID = rec.SpaceID
	co.Namespace = rec.Namespace
	co.Version = rec.Version
	co.Checksum = rec.Checksum
	co.UpdatedAt = rec.UpdatedAt
	co.Record = &cp
	if rawBytes > 0 {
		est := rawBytes * 4
		if est < 4096 {
			est = 4096
		}
		co.EstimatedBytes = est
	}
	return co
}

// CompileOntologySchema AOT-compiles an effective OntologySchema directly (useful for unit tests and benchmarks).
func CompileOntologySchema(schema *extsdk.OntologySchema) *CompiledOntology {
	return compileOntologySchema(schema)
}

func compileOntologySchema(schema *extsdk.OntologySchema) *CompiledOntology {
	if schema == nil {
		return &CompiledOntology{
			Objects: make(map[string]*CompiledObjectType),
			Links:   make(map[string]extsdk.LinkTypeDef),
			Actions: make(map[string]*CompiledActionType),
		}
	}

	var estBytes int64 = 4096
	objs := make(map[string]*CompiledObjectType, len(schema.ObjectTypes))
	for _, od := range schema.ObjectTypes {
		cot := compileObjectType(od)
		objs[od.ID] = cot
		estBytes += 1024 + int64(len(od.Properties))*256 + int64(len(cot.Formulas))*1024 + int64(len(cot.PropertyMasks))*256
	}

	links := make(map[string]extsdk.LinkTypeDef, len(schema.LinkTypes))
	for _, lt := range schema.LinkTypes {
		links[lt.ID] = lt
		estBytes += 256
	}

	actions := make(map[string]*CompiledActionType, len(schema.ActionTypes))
	for _, act := range schema.ActionTypes {
		cat := compileActionType(act)
		actions[act.ID] = cat
		estBytes += 1024 + int64(len(act.Validations)+len(act.Effects))*1024
	}

	return &CompiledOntology{
		Namespace:      schema.Namespace,
		EstimatedBytes: estBytes,
		Objects:        objs,
		Links:          links,
		Actions:        actions,
	}
}

func compileObjectType(od extsdk.ObjectTypeDef) *CompiledObjectType {
	propsByKey := make(map[string]extsdk.PropertyDef, len(od.Properties))
	numericProps := make(map[string]bool)
	var defaultProps []extsdk.PropertyDef
	var formulas []CompiledFormula

	for _, pd := range od.Properties {
		propsByKey[pd.Key] = pd
		switch pd.Type {
		case extsdk.PropTypeNumber, extsdk.PropTypeInteger, extsdk.PropTypeCurrency, extsdk.PropTypePercent:
			numericProps[pd.Key] = true
		}
		if pd.Default != nil {
			defaultProps = append(defaultProps, pd)
		}
		if pd.Type == extsdk.PropTypeFormula && strings.TrimSpace(pd.Expr) != "" {
			prog, err := compileSandboxedFormulaExpr(pd.Expr)
			formulas = append(formulas, CompiledFormula{
				Key:  pd.Key,
				Expr: pd.Expr,
				Prog: prog,
				Err:  err,
			})
		}
	}

	cot := &CompiledObjectType{
		Def:          od,
		PropsByKey:   propsByKey,
		NumericProps: numericProps,
		DefaultProps: defaultProps,
		Formulas:     formulas,
	}

	if od.Policies != nil {
		if rf := strings.TrimSpace(od.Policies.RowFilter); rf != "" {
			cot.HasOSP = true
			astNode, err := parsePolicyAST(rf)
			if err != nil {
				cot.RowFilterErr = err
			} else {
				cot.RowFilterAST = astNode
				cot.RowFilterPrincipalOnly = !nodeReferencesObject(astNode)
			}
		}
		if len(od.Policies.PropertyMasks) > 0 {
			cot.PropertyMasks = make([]CompiledPropertyMask, len(od.Policies.PropertyMasks))
			cot.PropertyMasksByProp = make(map[string][]int, len(od.Policies.PropertyMasks))
			for i, m := range od.Policies.PropertyMasks {
				cm := CompiledPropertyMask{Def: m}
				if aw := strings.TrimSpace(m.AllowWhen); aw != "" {
					astNode, err := parsePolicyAST(aw)
					if err != nil {
						cm.AllowWhenErr = err
					} else {
						cm.AllowWhenAST = astNode
						cm.PrincipalOnly = !nodeReferencesObject(astNode)
					}
				} else {
					// Empty AllowWhen evaluates to true in EvalPolicyExpr.
					cm.PrincipalOnly = true
				}
				cot.PropertyMasks[i] = cm
				cot.PropertyMasksByProp[m.Property] = append(cot.PropertyMasksByProp[m.Property], i)
			}
		}
	}

	return cot
}

func compileActionType(act extsdk.ActionTypeDef) *CompiledActionType {
	cat := &CompiledActionType{
		Def: act,
	}
	if len(act.Validations) > 0 {
		cat.Validations = make([]CompiledValidation, len(act.Validations))
		for i, v := range act.Validations {
			prog, err := compileActionExpr(v.Expr)
			cat.Validations[i] = CompiledValidation{
				Expr:    v.Expr,
				Message: v.Message,
				Prog:    prog,
				Err:     err,
			}
		}
	}
	if act.HITL != nil && strings.TrimSpace(act.HITL.RequireApprovalWhen) != "" {
		prog, err := compileActionExpr(act.HITL.RequireApprovalWhen)
		cat.HITLCondition = &CompiledExpr{
			Raw:  act.HITL.RequireApprovalWhen,
			Prog: prog,
			Err:  err,
		}
	}
	if len(act.Effects) > 0 {
		cat.Effects = make([]CompiledActionEffect, len(act.Effects))
		for i, eff := range act.Effects {
			ce := CompiledActionEffect{Def: eff}
			if len(eff.Patch) > 0 {
				ce.Patch = compilePatchMap(eff.Patch)
			}
			if len(eff.Payload) > 0 {
				ce.Payload = compilePatchMap(eff.Payload)
			}
			if eff.Kind == extsdk.EffectCreateLink || eff.Kind == extsdk.EffectDeleteLink {
				fromVal := compilePatchValue(eff.From)
				toVal := compilePatchValue(eff.To)
				ce.FromExpr = &fromVal
				ce.ToExpr = &toVal
			}
			cat.Effects[i] = ce
		}
	}
	return cat
}

func compilePatchMap(m map[string]any) *CompiledPatchMap {
	if len(m) == 0 {
		return nil
	}
	entries := make([]CompiledPatchEntry, 0, len(m))
	for k, v := range m {
		entries = append(entries, CompiledPatchEntry{
			Key: k,
			Val: compilePatchValue(v),
		})
	}
	return &CompiledPatchMap{Entries: entries}
}

func compilePatchValue(v any) CompiledPatchValue {
	switch tv := v.(type) {
	case string:
		trimmed := strings.TrimSpace(tv)
		exprText := ""
		if strings.HasPrefix(trimmed, "${") && strings.HasSuffix(trimmed, "}") && len(trimmed) > 3 {
			exprText = strings.TrimSpace(trimmed[2 : len(trimmed)-1])
		} else if strings.HasPrefix(trimmed, "params.") ||
			strings.HasPrefix(trimmed, "target.") ||
			strings.HasPrefix(trimmed, "projected.") ||
			strings.HasPrefix(trimmed, "principal.") {
			exprText = trimmed
		}
		if exprText != "" {
			if prog, err := compileActionExpr(exprText); err == nil && prog != nil {
				return CompiledPatchValue{
					IsExpr:  true,
					Literal: tv,
					Prog:    prog,
				}
			}
		}
		return CompiledPatchValue{Literal: tv}
	case map[string]any:
		return CompiledPatchValue{Map: compilePatchMap(tv)}
	default:
		return CompiledPatchValue{Literal: v}
	}
}

// --- Expression Compilation & Pooled VM Execution ---

var actionVMPool = sync.Pool{
	New: func() any {
		return &vm.VM{MemoryBudget: maxActionVMBudget}
	},
}

func compileSandboxedFormulaExpr(expression string) (*vm.Program, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" || len(trimmed) > extsdk.MaxOntologyExprLength {
		return nil, fmt.Errorf("%w: invalid formula expression length", ErrInvalidInput)
	}
	tree, err := parser.Parse(trimmed)
	if err != nil {
		return nil, err
	}
	vis := &strictSandboxASTVisitor{}
	ast.Walk(&tree.Node, vis)
	if vis.forbidden != "" {
		return nil, fmt.Errorf("%w: %s forbidden in sandbox", ErrPolicyViolation, vis.forbidden)
	}
	if vis.nodes > maxActionExprAST {
		return nil, fmt.Errorf("%w: expression exceeds max AST nodes", ErrPolicyViolation)
	}
	return expr.Compile(
		trimmed,
		expr.DisableAllBuiltins(),
		expr.MaxNodes(maxActionExprAST),
		expr.AllowUndefinedVariables(),
	)
}

func compileActionExpr(expression string) (*vm.Program, error) {
	if err := extsdk.ValidateOntologyActionExpr(expression); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrPolicyViolation, err)
	}
	trimmed := strings.TrimSpace(expression)
	tree, err := parser.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	vis := &strictSandboxASTVisitor{}
	ast.Walk(&tree.Node, vis)
	if vis.forbidden != "" {
		return nil, fmt.Errorf("%w: %s is forbidden in action sandbox", ErrPolicyViolation, vis.forbidden)
	}
	if vis.nodes > maxActionExprAST {
		return nil, fmt.Errorf("%w: action expression exceeds max %d AST nodes", ErrPolicyViolation, maxActionExprAST)
	}
	prog, err := expr.Compile(
		trimmed,
		expr.DisableAllBuiltins(),
		expr.MaxNodes(maxActionExprAST),
		expr.AllowUndefinedVariables(),
	)
	if err != nil {
		return nil, fmt.Errorf("%w: compile action expression: %v", ErrInvalidInput, err)
	}
	return prog, nil
}

func runCompiledExpr(prog *vm.Program, env map[string]any) (any, error) {
	if prog == nil {
		return nil, fmt.Errorf("%w: nil compiled expression", ErrInvalidInput)
	}
	machine := actionVMPool.Get().(*vm.VM)
	machine.MemoryBudget = maxActionVMBudget
	res, err := machine.Run(prog, env)
	if cap(machine.Stack) <= 64 && cap(machine.Variables) <= 64 && cap(machine.Scopes) <= 64 {
		if len(machine.Stack) > 0 {
			clear(machine.Stack)
			machine.Stack = machine.Stack[:0]
		}
		if len(machine.Scopes) > 0 {
			clear(machine.Scopes)
			machine.Scopes = machine.Scopes[:0]
		}
		if len(machine.Variables) > 0 {
			clear(machine.Variables)
		}
		actionVMPool.Put(machine)
	}
	return res, err
}

// --- Bounded LRU CompiledOntology Cache with HA Invalidation ---

type cachedOntologyEntry struct {
	key      string
	spaceID  string
	compiled *CompiledOntology
	cachedAt time.Time
}

type compiledSchemaCache struct {
	ttl      time.Duration
	capacity int
	maxBytes int64
	now      func() time.Time

	mu         sync.Mutex
	items      map[string]*list.Element
	lru        *list.List
	totalBytes int64
	haBus      SchemaInvalidationBus
	haUnsub    func()
}

func newCompiledSchemaCache(ttl time.Duration, capacity int, maxBytes int64) *compiledSchemaCache {
	if capacity <= 0 {
		capacity = DefaultSchemaCacheCapacity
	}
	if maxBytes <= 0 {
		maxBytes = DefaultSchemaCacheMaxBytes
	}
	return &compiledSchemaCache{
		ttl:      ttl,
		capacity: capacity,
		maxBytes: maxBytes,
		now:      func() time.Time { return time.Now().UTC() },
		items:    make(map[string]*list.Element),
		lru:      list.New(),
	}
}

func schemaCacheKey(spaceID, namespace string) string {
	return strings.TrimSpace(spaceID) + ":" + strings.TrimSpace(namespace)
}

func (c *compiledSchemaCache) enabled() bool {
	return c != nil && c.ttl > 0 && c.capacity > 0
}

func (c *compiledSchemaCache) Get(spaceID, namespace string) (*CompiledOntology, bool) {
	if !c.enabled() {
		return nil, false
	}
	key := schemaCacheKey(spaceID, namespace)
	if key == ":" {
		return nil, false
	}
	now := c.now()

	c.mu.Lock()
	defer c.mu.Unlock()

	el, ok := c.items[key]
	if !ok {
		return nil, false
	}
	entry := el.Value.(*cachedOntologyEntry)
	if now.Sub(entry.cachedAt) >= c.ttl {
		c.removeElementLocked(el)
		return nil, false
	}
	c.lru.MoveToFront(el)
	return entry.compiled, true
}

func (c *compiledSchemaCache) Put(spaceID, namespace string, compiled *CompiledOntology) {
	if !c.enabled() || compiled == nil {
		return
	}
	sp := strings.TrimSpace(spaceID)
	ns := strings.TrimSpace(namespace)
	if sp == "" || ns == "" {
		return
	}
	if c.maxBytes > 0 && compiled.EstimatedBytes > c.maxBytes {
		// Entry alone exceeds cache byte budget; skip caching while ensuring no stale copy lingers.
		c.invalidateLocal(sp, ns)
		return
	}
	key := sp + ":" + ns
	now := c.now()

	c.mu.Lock()
	defer c.mu.Unlock()

	if el, ok := c.items[key]; ok {
		entry := el.Value.(*cachedOntologyEntry)
		c.totalBytes -= entry.compiled.EstimatedBytes
		entry.compiled = compiled
		entry.cachedAt = now
		c.totalBytes += compiled.EstimatedBytes
		c.lru.MoveToFront(el)
		c.evictOverflowLocked()
		return
	}

	c.evictForAdditionLocked(compiled.EstimatedBytes)
	el := c.lru.PushFront(&cachedOntologyEntry{
		key:      key,
		spaceID:  sp,
		compiled: compiled,
		cachedAt: now,
	})
	c.items[key] = el
	c.totalBytes += compiled.EstimatedBytes
}

func (c *compiledSchemaCache) PutAndBroadcast(spaceID, namespace string, compiled *CompiledOntology) {
	if c == nil {
		return
	}
	if compiled != nil {
		c.Put(spaceID, namespace, compiled)
		c.broadcastInvalidation(ontologyInvalidationPayload{
			SpaceID:   strings.TrimSpace(spaceID),
			Namespace: strings.TrimSpace(namespace),
			Version:   compiled.Version,
			Checksum:  compiled.Checksum,
		})
	} else {
		c.Invalidate(spaceID, namespace)
	}
}

func (c *compiledSchemaCache) Invalidate(spaceID, namespace string) {
	if c == nil {
		return
	}
	sp := strings.TrimSpace(spaceID)
	ns := strings.TrimSpace(namespace)
	if sp == "" || ns == "" {
		return
	}
	c.invalidateLocal(sp, ns)
	c.broadcastInvalidation(ontologyInvalidationPayload{
		SpaceID:   sp,
		Namespace: ns,
	})
}

func (c *compiledSchemaCache) InvalidateSpace(spaceID string) {
	if c == nil {
		return
	}
	sp := strings.TrimSpace(spaceID)
	if sp == "" {
		return
	}
	c.invalidateSpaceLocal(sp)
	c.broadcastInvalidation(ontologyInvalidationPayload{SpaceID: sp})
}

func (c *compiledSchemaCache) InvalidateAll() {
	if c == nil {
		return
	}
	c.invalidateAllLocal()
	c.broadcastInvalidation(ontologyInvalidationPayload{All: true})
}

func (c *compiledSchemaCache) AttachHABroadcaster(bus SchemaInvalidationBus) func() {
	if c == nil {
		return func() {}
	}
	c.mu.Lock()
	if c.haUnsub != nil {
		prev := c.haUnsub
		c.haUnsub = nil
		c.haBus = nil
		c.mu.Unlock()
		prev()
		c.mu.Lock()
	}
	if bus == nil {
		c.mu.Unlock()
		return func() {}
	}
	c.haBus = bus
	unsub := bus.Subscribe(EventOntologySchemaChanged, c.handleRemoteInvalidation)
	c.haUnsub = unsub
	c.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			if unsub != nil {
				unsub()
			}
			c.mu.Lock()
			if c.haBus == bus {
				c.haBus = nil
				c.haUnsub = nil
			}
			c.mu.Unlock()
		})
	}
}

func (c *compiledSchemaCache) handleRemoteInvalidation(_ context.Context, sig ha.ControlSignal) {
	if c == nil || len(sig.Data) == 0 {
		return
	}
	var payload ontologyInvalidationPayload
	if err := json.Unmarshal(sig.Data, &payload); err != nil {
		return
	}
	if payload.All {
		c.invalidateAllLocal()
		return
	}
	sp := strings.TrimSpace(payload.SpaceID)
	ns := strings.TrimSpace(payload.Namespace)
	if sp != "" && ns != "" {
		c.mu.Lock()
		if el, ok := c.items[sp+":"+ns]; ok {
			entry := el.Value.(*cachedOntologyEntry)
			// Skip self-echo when cached revision & checksum already match the broadcast.
			if payload.Checksum == "" || entry.compiled.Checksum != payload.Checksum || entry.compiled.Version < payload.Version {
				c.removeElementLocked(el)
			}
		}
		c.mu.Unlock()
		return
	}
	if sp != "" {
		c.invalidateSpaceLocal(sp)
	}
}

func (c *compiledSchemaCache) broadcastInvalidation(payload ontologyInvalidationPayload) {
	if c == nil {
		return
	}
	c.mu.Lock()
	bus := c.haBus
	c.mu.Unlock()
	if bus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = bus.Publish(ctx, ha.ControlSignal{
		Type: EventOntologySchemaChanged,
		Data: raw,
	})
}

func (c *compiledSchemaCache) invalidateLocal(spaceID, namespace string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[spaceID+":"+namespace]; ok {
		c.removeElementLocked(el)
	}
}

func (c *compiledSchemaCache) invalidateSpaceLocal(spaceID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for el := c.lru.Front(); el != nil; {
		next := el.Next()
		entry := el.Value.(*cachedOntologyEntry)
		if entry.spaceID == spaceID {
			c.removeElementLocked(el)
		}
		el = next
	}
}

func (c *compiledSchemaCache) invalidateAllLocal() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = make(map[string]*list.Element)
	c.lru.Init()
	c.totalBytes = 0
}

func (c *compiledSchemaCache) removeElementLocked(el *list.Element) {
	if el == nil {
		return
	}
	entry := el.Value.(*cachedOntologyEntry)
	c.lru.Remove(el)
	delete(c.items, entry.key)
	c.totalBytes -= entry.compiled.EstimatedBytes
	if c.totalBytes < 0 {
		c.totalBytes = 0
	}
}

func (c *compiledSchemaCache) evictForAdditionLocked(addBytes int64) {
	for c.lru.Len() >= c.capacity || (c.maxBytes > 0 && c.totalBytes+addBytes > c.maxBytes && c.lru.Len() > 0) {
		back := c.lru.Back()
		if back == nil {
			break
		}
		c.removeElementLocked(back)
	}
}

func (c *compiledSchemaCache) evictOverflowLocked() {
	for c.lru.Len() > c.capacity || (c.maxBytes > 0 && c.totalBytes > c.maxBytes && c.lru.Len() > 1) {
		back := c.lru.Back()
		if back == nil {
			break
		}
		c.removeElementLocked(back)
	}
}

func (c *compiledSchemaCache) stats() (entries int, bytes int64) {
	if c == nil {
		return 0, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lru.Len(), c.totalBytes
}

func cloneOntologyRecordShallow(rec *OntologyRecord) *OntologyRecord {
	if rec == nil {
		return nil
	}
	cp := *rec
	if len(rec.OverriddenKeys) > 0 {
		cp.OverriddenKeys = append([]string(nil), rec.OverriddenKeys...)
	}
	if rec.TenantOverlay != nil {
		cp.TenantOverlay = cloneMapShallow(rec.TenantOverlay)
	}
	return &cp
}
