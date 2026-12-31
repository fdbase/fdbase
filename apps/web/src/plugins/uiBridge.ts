import type {
  UiBridgeAllowedMethod,
  UiBridgeAuditEntry,
  UiBridgeContext,
  UiBridgeEvent,
  UiBridgeRpcRequest,
  UiBridgeRpcResponse,
  UiBridgeThemeTokens,
  UiBridgeWriteProposal,
} from './types';

export const UI_BRIDGE_ERROR_FORBIDDEN = -32003;
export const UI_BRIDGE_ERROR_INVALID_PARAMS = -32602;
export const UI_BRIDGE_ERROR_METHOD_NOT_FOUND = -32601;
export const UI_BRIDGE_ERROR_INTERNAL = -32603;

const ALLOWLISTED_METHODS: ReadonlySet<string> = new Set<UiBridgeAllowedMethod>([
  'theme.get',
  'context.get',
  'query.readonly',
  'nav.request',
  'hitl.proposeWrite',
]);

const FORBIDDEN_EXACT_METHODS: ReadonlySet<string> = new Set<string>([
  'vault.read',
  'vault.write',
  'storage.get',
  'storage.set',
  'cookie.read',
  'dom.exec',
  'dom.eval',
  'shell.exec',
  'fs.read',
  'fs.write',
]);

const FORBIDDEN_METHOD_PREFIXES: readonly string[] = [
  'vault.',
  'storage.',
  'dom.',
  'cookie.',
  'secret.',
  'token.',
  'shell.',
  'fs.',
];

let proposalCounter = 0;

function nextProposalId(): string {
  proposalCounter += 1;
  return `hitl-${Date.now().toString(36)}-${proposalCounter}`;
}

function nextAuditId(): string {
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function isForbiddenMethod(method: string): boolean {
  if (FORBIDDEN_EXACT_METHODS.has(method)) return true;
  return FORBIDDEN_METHOD_PREFIXES.some((prefix) => method.startsWith(prefix));
}

function isRpcRequest(value: unknown): value is UiBridgeRpcRequest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const validId =
    typeof candidate.id === 'string' || typeof candidate.id === 'number';
  return (
    candidate.jsonrpc === '2.0' &&
    validId &&
    typeof candidate.method === 'string' &&
    candidate.method.length > 0
  );
}

export function resolveToneThemeTokens(): UiBridgeThemeTokens {
  const root = document.documentElement;
  const styles = window.getComputedStyle(root);
  const readVar = (name: string, fallbackName?: string): string => {
    const primary = styles.getPropertyValue(name).trim();
    if (primary) return primary;
    if (fallbackName) {
      return styles.getPropertyValue(fallbackName).trim();
    }
    return '';
  };

  const explicitTheme = root.dataset.theme;
  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const resolvedTheme: 'light' | 'dark' =
    explicitTheme === 'dark'
      ? 'dark'
      : explicitTheme === 'light'
        ? 'light'
        : prefersDark
          ? 'dark'
          : 'light';

  return {
    '--bg': readVar('--background'),
    '--surface': readVar('--surface'),
    '--ink': readVar('--text'),
    '--ink-muted': readVar('--secondary'),
    '--border': readVar('--border'),
    '--accent': readVar('--accent-fill', '--accent'),
    resolvedTheme,
  };
}

export interface CreateUiBridgeHostOptions {
  iframe: HTMLIFrameElement;
  context: UiBridgeContext;
  onReadonlyQuery?: (
    params: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onNavRequest?: (
    params: Record<string, unknown>,
  ) => Promise<{ accepted: boolean; target?: string }> | { accepted: boolean; target?: string };
  onProposeWrite: (proposal: UiBridgeWriteProposal) => void;
  onAuditEvent?: (entry: UiBridgeAuditEntry) => void;
}

export interface UiBridgeHostHandle {
  pushThemeUpdate: () => void;
  pushContextUpdate: (nextContext: UiBridgeContext) => void;
  destroy: () => void;
}

export function createUiBridgeHost(
  options: CreateUiBridgeHostOptions,
): UiBridgeHostHandle {
  let activeContext: UiBridgeContext = { ...options.context };
  let disposed = false;

  const postToSandbox = (payload: UiBridgeRpcResponse | UiBridgeEvent): void => {
    if (disposed) return;
    const targetWindow = options.iframe.contentWindow;
    if (!targetWindow) return;
    // Sandboxed srcDoc iframes have an opaque 'null' origin; event.source checks bind replies strictly.
    targetWindow.postMessage(payload, '*');
  };

  const emitAudit = (
    method: string,
    status: UiBridgeAuditEntry['status'],
    detail: string,
    code?: number,
  ): void => {
    options.onAuditEvent?.({
      id: nextAuditId(),
      method,
      status,
      code,
      detail,
      timestamp: new Date().toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    });
  };

  const handleMessage = (event: MessageEvent): void => {
    if (disposed) return;
    if (!options.iframe.contentWindow || event.source !== options.iframe.contentWindow) {
      return;
    }
    if (!isRpcRequest(event.data)) {
      return;
    }

    const request = event.data;
    const params =
      request.params && typeof request.params === 'object'
        ? request.params
        : {};

    if (!ALLOWLISTED_METHODS.has(request.method)) {
      if (isForbiddenMethod(request.method)) {
        emitAudit(
          request.method,
          'forbidden',
          `已拦截越权调用 ${request.method}`,
          UI_BRIDGE_ERROR_FORBIDDEN,
        );
        postToSandbox({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: UI_BRIDGE_ERROR_FORBIDDEN,
            message: `Forbidden: method "${request.method}" is blocked by @fdbase/ui-bridge security policy.`,
          },
        });
        return;
      }

      emitAudit(
        request.method,
        'not_found',
        `未知方法 ${request.method}`,
        UI_BRIDGE_ERROR_METHOD_NOT_FOUND,
      );
      postToSandbox({
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: UI_BRIDGE_ERROR_METHOD_NOT_FOUND,
          message: `Method not found: "${request.method}".`,
        },
      });
      return;
    }

    void (async () => {
      try {
        switch (request.method as UiBridgeAllowedMethod) {
          case 'theme.get': {
            const tokens = resolveToneThemeTokens();
            emitAudit(
              'theme.get',
              'ok',
              `已下发 ${tokens.resolvedTheme === 'dark' ? '深色' : '浅色'} Tone UI 令牌`,
            );
            postToSandbox({
              jsonrpc: '2.0',
              id: request.id,
              result: tokens,
            });
            return;
          }

          case 'context.get': {
            const snapshot: UiBridgeContext = {
              spaceId: activeContext.spaceId,
              sourceUri: activeContext.sourceUri,
              pluginId: activeContext.pluginId,
              slot: activeContext.slot,
            };
            emitAudit(
              'context.get',
              'ok',
              `已返回只读上下文 ${snapshot.sourceUri}`,
            );
            postToSandbox({
              jsonrpc: '2.0',
              id: request.id,
              result: snapshot,
            });
            return;
          }

          case 'query.readonly': {
            const result = options.onReadonlyQuery
              ? await options.onReadonlyQuery(params)
              : { rows: [], rbacFiltered: true };
            emitAudit('query.readonly', 'ok', '已执行 RBAC 过滤只读查询');
            postToSandbox({
              jsonrpc: '2.0',
              id: request.id,
              result,
            });
            return;
          }

          case 'nav.request': {
            const target =
              typeof params.target === 'string' ? params.target : '';
            const outcome = options.onNavRequest
              ? await options.onNavRequest(params)
              : { accepted: Boolean(target), target };
            emitAudit(
              'nav.request',
              'ok',
              target ? `受控导航请求：${target}` : '受控导航请求已处理',
            );
            postToSandbox({
              jsonrpc: '2.0',
              id: request.id,
              result: outcome,
            });
            return;
          }

          case 'hitl.proposeWrite': {
            const action =
              typeof params.action === 'string' && params.action.trim()
                ? params.action.trim()
                : 'write.propose';
            const targetUri =
              typeof params.targetUri === 'string' && params.targetUri.trim()
                ? params.targetUri.trim()
                : activeContext.sourceUri;
            const summary =
              typeof params.summary === 'string' && params.summary.trim()
                ? params.summary.trim()
                : '插件提交了一项待审批的写操作提案';

            const proposalId = nextProposalId();
            const proposal: UiBridgeWriteProposal = {
              proposalId,
              pluginId: activeContext.pluginId,
              slot: activeContext.slot,
              action,
              targetUri,
              summary,
              payload: params.payload ?? params,
              createdAt: new Date().toISOString(),
            };

            options.onProposeWrite(proposal);
            emitAudit(
              'hitl.proposeWrite',
              'pending_hitl',
              `已拦截写操作并转入 HITL 审批 (${proposalId})`,
            );
            postToSandbox({
              jsonrpc: '2.0',
              id: request.id,
              result: {
                status: 'pending_hitl_approval',
                proposalId,
              },
            });
            return;
          }
        }
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Internal bridge error';
        emitAudit(
          request.method,
          'error',
          message,
          UI_BRIDGE_ERROR_INTERNAL,
        );
        postToSandbox({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: UI_BRIDGE_ERROR_INTERNAL,
            message,
          },
        });
      }
    })();
  };

  window.addEventListener('message', handleMessage);

  return {
    pushThemeUpdate() {
      const tokens = resolveToneThemeTokens();
      postToSandbox({
        jsonrpc: '2.0',
        method: 'theme.updated',
        params: tokens,
      });
    },
    pushContextUpdate(nextContext: UiBridgeContext) {
      activeContext = { ...nextContext };
      postToSandbox({
        jsonrpc: '2.0',
        method: 'context.updated',
        params: activeContext,
      });
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      window.removeEventListener('message', handleMessage);
    },
  };
}
