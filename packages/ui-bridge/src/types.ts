export type UiBridgeUiSlot =
  | 'context_action' | 'file_renderer' | 'table_view' | 'chat_artifact'
  | 'inspector' | 'standalone_page' | 'home_widget' | 'workspace_node' | 'editor_embed';

export type UiBridgeAllowedMethod =
  | 'bridge.hello' | 'theme.get' | 'context.get' | 'query.readonly'
  | 'nav.request' | 'action.emit' | 'hitl.proposeWrite' | 'ui.resize';

export interface UiBridgeThemeTokens {
  '--bg': string; '--surface': string; '--ink': string; '--ink-muted': string;
  '--border': string; '--accent': string; resolvedTheme: 'light' | 'dark';
  customTokens?: Record<string, string>;
}

export interface UiBridgeContext {
  spaceId: string; sourceUri: string; pluginId: string; slot: UiBridgeUiSlot;
}

export interface UiBridgeWriteProposal {
  proposalId: string; pluginId: string; slot: UiBridgeUiSlot; action: string;
  targetUri: string; summary: string; payload: unknown; createdAt: string;
}

export interface UiBridgeActionEvent {
  actionId: string; pluginId: string; slot: UiBridgeUiSlot; action: string;
  payload: unknown; sourceUri: string; timestamp: string;
}

export interface UiBridgeResizeReport { height: number; width?: number; }

export interface UiBridgeHandshakeInfo {
  protocolVersion: '2.0'; channelId?: string; guestVersion?: string;
  capabilities: readonly UiBridgeAllowedMethod[];
}

export interface UiBridgeRpcRequest {
  jsonrpc: '2.0'; id: string | number; method: string; params?: Record<string, unknown>;
}
export interface UiBridgeRpcError { code: number; message: string; data?: unknown; }
export interface UiBridgeRpcResponse {
  jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: UiBridgeRpcError;
}
export interface UiBridgeEvent {
  jsonrpc: '2.0'; method: 'theme.updated' | 'context.updated' | 'bridge.ready'; params: unknown;
}
export interface UiBridgeAuditEntry {
  id: string; method: string;
  status: 'ok' | 'forbidden' | 'not_found' | 'pending_hitl' | 'error';
  code?: number; detail: string; timestamp: string;
}

export interface BridgePostMessageTarget { postMessage(message: unknown, targetOrigin: string): void; }
export interface BridgeSandboxAttributeLike { readonly value: string; }
export interface BridgeIframeElementLike {
  readonly contentWindow: BridgePostMessageTarget | null;
  getAttribute?(name: string): string | null;
  readonly sandbox?: BridgeSandboxAttributeLike | string;
}
export interface BridgeMessageEventLike { readonly source: unknown; readonly origin: string; readonly data: unknown; }
export interface BridgeMessageHubLike {
  addEventListener(type: 'message', listener: (event: BridgeMessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: BridgeMessageEventLike) => void): void;
}

export type SafeCspAssetScheme = 'data:' | 'blob:';
export interface UiBridgeCspOptions {
  allowDataImages?: boolean; allowBlobImages?: boolean; allowDataFonts?: boolean;
  allowDataMedia?: boolean; allowInlineScripts?: boolean; allowInlineStyles?: boolean;
  extraImgSources?: readonly SafeCspAssetScheme[]; extraFontSources?: readonly SafeCspAssetScheme[];
}

export interface FdbpkgUiBundle {
  pluginId: string; version?: string; title?: string; entry?: string;
  files: Readonly<Record<string, string>>; summary?: string; fallbackMarkdown?: string;
}

export type SandboxArtifactKind = 'html' | 'svg';
export interface SandboxArtifactVersion {
  version: number; label?: string; kind: SandboxArtifactKind; content: string;
  createdAt: string; changeNote?: string; summary?: string; fallbackMarkdown?: string;
}
export interface SandboxArtifactDocument {
  artifactId: string; pluginId: string; title: string; activeVersion?: number;
  versions: readonly SandboxArtifactVersion[]; defaultSummary?: string; defaultFallbackMarkdown?: string;
}
export interface SandboxArtifactFallback {
  artifactId: string; pluginId: string; title: string; kind: SandboxArtifactKind;
  version: number; versionLabel: string; totalVersions: number; summary: string;
  markdown: string; createdAt: string; previewPolicy: 'zero-webview-markdown-fallback';
}

export interface WrapSandboxHtmlOptions {
  title?: string; csp?: UiBridgeCspOptions; channelId?: string;
  initialTheme?: UiBridgeThemeTokens; injectBridgeRuntime?: boolean; autoResize?: boolean;
}
export interface WrappedSandboxDocument {
  srcDoc: string; csp: string; sandbox: 'allow-scripts'; warnings: string[];
}
export interface RenderArtifactOptions extends WrapSandboxHtmlOptions { version?: number; }
export interface RenderedSandboxArtifact extends WrappedSandboxDocument {
  version: SandboxArtifactVersion; fallback: SandboxArtifactFallback;
}
