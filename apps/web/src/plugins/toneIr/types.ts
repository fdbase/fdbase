export type ToneIRCoreBlockType =
  | 'AppPage' | 'SplitMasterDetail' | 'TabsContainer' | 'PropertyDrawer'
  | 'MetricStrip' | 'ChartBlock' | 'DataGridBlock' | 'KanbanBlock'
  | 'FilterBarBlock' | 'FormBlock' | 'DiffReviewBlock' | 'ApprovalActionCard'
  | 'ExportDocButton' | 'RunAgentButton';
export type ToneIRInquiryBlockType =
  | 'ThinkingStreamBlock' | 'QuestionCardBlock' | 'VisualContextBlock' | 'BranchNavigatorBlock';
export type ToneIRBlockType = ToneIRCoreBlockType | ToneIRInquiryBlockType;
export type ToneIRChartType =
  | 'LineArea' | 'Bar' | 'Combo' | 'Donut' | 'Funnel' | 'Heatmap' | 'MatrixHeatmap' | 'RadialGauge' | 'BreakdownBar';
export type QuestionInputMode = 'single_select' | 'multi_select' | 'scale' | 'rank' | 'short_text';

export interface ToneIRColumn { field_key: string; label: string; }
export interface ToneIRMetricSpec { field_key: string; aggregate: string; label: string; }
export interface ToneIRChartPoint { label: string; value: number; secondary?: number; }
export interface ToneIRChartSpec { chart_type: ToneIRChartType | string; data?: ToneIRChartPoint[]; }
export interface ToneIRInquiryOption { id: string; label: string; description?: string; recommended?: boolean; tradeoff?: string; }
export interface ToneIRValidationIssue { path: string; code: string; message: string; }
export interface ToneIRValidationResult { valid: boolean; issues: ToneIRValidationIssue[]; blockCount: number; maxDepth: number; }

export interface ToneIRAction {
  action_uri?: string; target?: string; emit_event?: string;
  requires_approval?: boolean; approval_id?: string; context_fields?: string[];
  params?: Record<string, unknown>; submit_label?: string; format?: string; paper_size?: 'A4' | 'Letter' | string;
}

export interface ToneIRBlock {
  id?: string; type: string; title?: string; description?: string; riskLevel?: string; scope?: string[];
  binding?: { ontology_uri?: string; source?: string; metrics?: ToneIRMetricSpec[] };
  chart?: ToneIRChartSpec; action?: ToneIRAction; items?: Array<Record<string, unknown>>;
  columns?: ToneIRColumn[]; rows?: unknown[][]; props?: Record<string, unknown>; children?: ToneIRBlock[];
}

export interface ToneIRDocument {
  schema_version: 'tone.blocks/v1' | 'tone.blocks/v2' | string;
  title?: string; description?: string; root?: ToneIRBlock; blocks?: ToneIRBlock[];
}

export interface ToneIRActionDispatchEvent {
  blockId: string; action?: ToneIRAction; emitEvent?: string; actionUri?: string;
  payload: Record<string, unknown>; requiresApproval: boolean; approvalId?: string; decision?: 'approve' | 'reject';
}
