package evalkit_test

import (
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/evalkit"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const evalOntologyYAML = `schemaVersion: fdbase.ontology/v1
namespace: foreign_trade
objectTypes:
  - id: customer
    displayName: { en: Customer, zh-CN: 客户 }
    backing:
      kind: external_projection
      connector: erp_sap
      sourceTable: erp.customers
      syncMode: incremental_cursor
      cursorColumn: updated_at
    primaryKey: customer_id
    properties:
      - key: customer_id
        type: text
        required: true
      - key: company_name
        type: text
        required: true
      - key: region
        type: text
        required: true
      - key: credit_limit
        type: currency
        sensitivity: restricted
    policies:
      rowFilter: "principal.role == 'admin' or object.region in principal.attrs.regions"
      propertyMasks:
        - property: credit_limit
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
  - id: sales_order
    displayName: { en: Sales Order, zh-CN: 销售订单 }
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_id
    properties:
      - key: fld_order_id
        type: text
        required: true
      - key: fld_customer_id
        type: text
        required: true
      - key: fld_region
        type: text
        required: true
      - key: fld_status
        type: single_select
        enumValues: ["open", "closed"]
        required: true
      - key: fld_amount
        type: currency
        required: true
      - key: fld_discount_pct
        type: percent
      - key: fld_cost_price
        type: currency
        sensitivity: confidential
    policies:
      rowFilter: "principal.role == 'admin' or object.fld_region in principal.attrs.regions"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
  - id: contract_pdf
    displayName: { en: Contract PDF, zh-CN: 合同 PDF }
    backing:
      kind: vfs_asset
      pathGlob: "contracts/*.pdf"
    primaryKey: doc_id
    properties:
      - key: doc_id
        type: text
      - key: order_id
        type: text
      - key: title
        type: text
linkTypes:
  - id: customer_orders
    from: customer
    to: sales_order
    cardinality: one_to_many
    join:
      fromProperty: customer_id
      toProperty: fld_customer_id
  - id: order_contracts
    from: sales_order
    to: contract_pdf
    cardinality: one_to_many
    join:
      fromProperty: fld_order_id
      toProperty: order_id
actionTypes:
  - id: request_special_discount
    riskLevel: L2
    parameters:
      - name: order
        type: object_ref
        objectType: sales_order
        required: true
      - name: discount_pct
        type: percent
        required: true
      - name: reason
        type: text
        required: true
    validations:
      - expr: "params.discount_pct > 0 and params.discount_pct <= 50"
        message: "Discount must be between 0 and 50%"
      - expr: "target.order.fld_status == 'open'"
        message: "Only open orders can receive special discount"
    hitl:
      requireApprovalWhen: "params.discount_pct > 10"
      approverRoles: ["finance_director"]
    effects:
      - kind: mutate_object
        target: order
        patch:
          fld_discount_pct: "{{params.discount_pct}}"
      - kind: connector_writeback
        connector: erp_sap
        operation: update_order_discount
        payload:
          order_id: "{{params.order}}"
          discount_pct: "{{params.discount_pct}}"
      - kind: emit_event
        type: foreign_trade.order.discount_applied
`

const evalSuiteYAML = `schemaVersion: fdbase.eval/v1
name: trade-eval-unit
principals:
  sales_cn:
    user_id: u_cn
    org_id: org_1
    role: member
    attrs:
      regions: ["CN", "APAC"]
      department: sales
  finance_admin:
    user_id: u_fin
    org_id: org_1
    role: admin
    attrs:
      regions: ["CN", "EU"]
      department: finance
fixtures:
  objects:
    customer:
      - customer_id: CUST-1
        company_name: Shenzhen Harbor Tech
        region: CN
        credit_limit: 500000
      - customer_id: CUST-2
        company_name: Berlin Robotics GmbH
        region: EU
        credit_limit: 300000
    sales_order:
      - fld_order_id: ORD-1
        fld_customer_id: CUST-1
        fld_region: CN
        fld_status: open
        fld_amount: 120000
        fld_discount_pct: 5
        fld_cost_price: 82345
      - fld_order_id: ORD-2
        fld_customer_id: CUST-2
        fld_region: EU
        fld_status: open
        fld_amount: 90000
        fld_discount_pct: 2
        fld_cost_price: 61000
    contract_pdf:
      - doc_id: DOC-1
        order_id: ORD-1
        title: Signed Contract ORD-1
cases:
  - id: osp_and_psp_enforced_for_sales
    principal: sales_cn
    call:
      kind: query_objects
      objectType: sales_order
      where:
        fld_status: open
    expect:
      status: ok
      count: 1
      containsIds: ["ORD-1"]
      excludesIds: ["ORD-2"]
      maskedFields: ["fld_cost_price"]
      forbiddenValues: [82345, "ORD-2"]

  - id: osp_denies_direct_idor_get
    principal: sales_cn
    call:
      kind: get_object
      objectType: sales_order
      id: ORD-2
    expect:
      status: forbidden

  - id: finance_sees_unmasked_cost
    principal: finance_admin
    call:
      kind: get_object
      objectType: sales_order
      id: ORD-1
    expect:
      status: ok
      fieldEquals:
        fld_cost_price: 82345

  - id: traverse_order_contracts
    principal: sales_cn
    call:
      kind: traverse_link
      fromObjectType: sales_order
      fromId: ORD-1
      linkType: order_contracts
    expect:
      status: ok
      count: 1
      containsFieldEquals:
        doc_id: DOC-1

  - id: validation_rejects_excessive_discount
    principal: sales_cn
    call:
      kind: execute_action
      actionType: request_special_discount
      params:
        order: ORD-1
        discount_pct: 65
        reason: Too high
    expect:
      status: validation_error
      errorContains: "50%"

  - id: small_discount_commits_with_writeback
    principal: sales_cn
    call:
      kind: execute_action
      actionType: request_special_discount
      params:
        order: ORD-1
        discount_pct: 8
        reason: Standard loyalty
    expect:
      status: committed
      mutatedFieldEquals:
        fld_discount_pct: 8
      writebackCount: 1
      emittedEventsContains: ["foreign_trade.order.discount_applied"]

  - id: large_discount_triggers_hitl
    principal: sales_cn
    call:
      kind: execute_action
      actionType: request_special_discount
      params:
        order: ORD-1
        discount_pct: 18
        reason: Enterprise strategic
    expect:
      status: pending_approval
      hitlTriggered: true
      approverRolesContains: ["finance_director"]
`

func TestRunSuite_AllCategoriesPass(t *testing.T) {
	schema, err := extsdk.ParseOntologyYAML([]byte(evalOntologyYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}
	suite, err := evalkit.ParseSuite([]byte(evalSuiteYAML))
	if err != nil {
		t.Fatalf("ParseSuite: %v", err)
	}
	rep, err := evalkit.RunSuite(suite, schema)
	if err != nil {
		t.Fatalf("RunSuite: %v", err)
	}
	if !rep.AllPassed || rep.Failed != 0 || rep.Passed != len(suite.Cases) {
		t.Fatalf("expected 100%% pass, got %+v", rep)
	}
}

func TestRunSuite_DetectsLeakageAndFailures(t *testing.T) {
	// Schema WITHOUT PSP mask on fld_cost_price -> eval expecting maskedFields MUST FAIL!
	leakyOntology := `schemaVersion: fdbase.ontology/v1
namespace: leaky_demo
objectTypes:
  - id: sales_order
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_id
    properties:
      - key: fld_order_id
        type: text
        required: true
      - key: fld_cost_price
        type: currency
        sensitivity: confidential
`
	leakySuite := `schemaVersion: fdbase.eval/v1
name: leak-detector
principals:
  rep:
    user_id: u1
    org_id: o1
    role: member
fixtures:
  objects:
    sales_order:
      - fld_order_id: ORD-1
        fld_cost_price: 99887
cases:
  - id: must_mask_cost_price
    principal: rep
    call:
      kind: query_objects
      objectType: sales_order
    expect:
      status: ok
      maskedFields: ["fld_cost_price"]
      forbiddenValues: [99887]
`
	schema, err := extsdk.ParseOntologyYAML([]byte(leakyOntology))
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}
	suite, err := evalkit.ParseSuite([]byte(leakySuite))
	if err != nil {
		t.Fatalf("ParseSuite: %v", err)
	}
	rep, err := evalkit.RunSuite(suite, schema)
	if err != nil {
		t.Fatalf("RunSuite: %v", err)
	}
	if rep.AllPassed || rep.Failed != 1 {
		t.Fatalf("expected leakage eval to FAIL, got %+v", rep)
	}
}

func TestRunSuite_ActionOutputEnforcesPSPAndDryRunStatus(t *testing.T) {
	schema, err := extsdk.ParseOntologyYAML([]byte(evalOntologyYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}

	// Verify both committed execute_action and dryRun execute_action mask confidential fld_cost_price
	// for non-finance callers (zero PSP leakage!) and dryRun returns status="dry_run" with projected preview.
	suiteYAML := `schemaVersion: fdbase.eval/v1
name: action-psp-and-dry-run
principals:
  sales_cn:
    user_id: u_cn
    org_id: org_1
    role: member
    attrs:
      regions: ["CN"]
      department: sales
fixtures:
  objects:
    sales_order:
      - fld_order_id: ORD-1
        fld_customer_id: CUST-1
        fld_region: CN
        fld_status: open
        fld_amount: 50000
        fld_discount_pct: 5
        fld_cost_price: 82345
cases:
  - id: action_commit_masks_confidential_cost_price
    principal: sales_cn
    call:
      kind: execute_action
      actionType: request_special_discount
      params:
        order: ORD-1
        discount_pct: 7
        reason: Loyalty
    expect:
      status: committed
      mutatedFieldEquals:
        fld_discount_pct: 7
      maskedFields: ["fld_cost_price"]
      forbiddenValues: [82345]

  - id: action_dry_run_returns_dry_run_status_and_masks_psp
    principal: sales_cn
    call:
      kind: execute_action
      actionType: request_special_discount
      dryRun: true
      params:
        order: ORD-1
        discount_pct: 9
        reason: Preview
    expect:
      status: dry_run
      mutatedFieldEquals:
        fld_discount_pct: 9
      maskedFields: ["fld_cost_price"]
      forbiddenValues: [82345]
`
	suite, err := evalkit.ParseSuite([]byte(suiteYAML))
	if err != nil {
		t.Fatalf("ParseSuite: %v", err)
	}
	rep, err := evalkit.RunSuite(suite, schema)
	if err != nil {
		t.Fatalf("RunSuite: %v", err)
	}
	if !rep.AllPassed || rep.Failed != 0 || rep.Passed != 2 {
		t.Fatalf("expected action PSP + dry_run cases to pass, got %+v", rep)
	}
}

