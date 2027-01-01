/**
 * Lightweight DOM shim for running React 19 `createRoot` + `act` hook and
 * component lifecycle tests in Vitest's Node environment without external
 * DOM packages.
 */

export interface MiniNode {
  nodeType: number;
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  ownerDocument: MiniDocument | null;
  parentNode: MiniNode | null;
  childNodes: MiniNode[];
  firstChild: MiniNode | null;
  lastChild: MiniNode | null;
  nextSibling: MiniNode | null;
  previousSibling: MiniNode | null;
  nodeValue: string | null;
  textContent: string;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attributes: Map<string, string>;
  appendChild: (child: MiniNode) => MiniNode;
  insertBefore: (child: MiniNode, before: MiniNode | null) => MiniNode;
  removeChild: (child: MiniNode) => MiniNode;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  getAttribute: (k: string) => string | null;
  contains: (target: MiniNode | null) => boolean;
  addEventListener: () => void;
  removeEventListener: () => void;
  dispatchEvent: () => boolean;
}

export interface MiniDocument {
  nodeType: number;
  nodeName: string;
  defaultView: unknown;
  activeElement: MiniNode | null;
  documentElement: MiniNode;
  body: MiniNode;
  createElement: (tag: string) => MiniNode;
  createElementNS: (_ns: string, tag: string) => MiniNode;
  createTextNode: (text: string) => MiniNode;
  createComment: (text: string) => MiniNode;
  addEventListener: () => void;
  removeEventListener: () => void;
}

function linkSiblings(parent: MiniNode) {
  parent.firstChild = parent.childNodes[0] ?? null;
  parent.lastChild = parent.childNodes[parent.childNodes.length - 1] ?? null;
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    parent.childNodes[i].previousSibling = i > 0 ? parent.childNodes[i - 1] : null;
    parent.childNodes[i].nextSibling =
      i + 1 < parent.childNodes.length ? parent.childNodes[i + 1] : null;
  }
}

function createMiniNode(
  ownerDocument: MiniDocument | null,
  nodeType: number,
  nodeName: string,
  nodeValue: string | null = null,
): MiniNode {
  const node: MiniNode = {
    nodeType,
    nodeName,
    tagName: nodeType === 1 ? nodeName.toUpperCase() : undefined,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument,
    parentNode: null,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    nextSibling: null,
    previousSibling: null,
    nodeValue,
    textContent: nodeValue ?? '',
    style: {},
    dataset: {},
    attributes: new Map<string, string>(),
    appendChild(child: MiniNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = node;
      node.childNodes.push(child);
      linkSiblings(node);
      return child;
    },
    insertBefore(child: MiniNode, before: MiniNode | null) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = node;
      const idx = before ? node.childNodes.indexOf(before) : -1;
      if (idx >= 0) {
        node.childNodes.splice(idx, 0, child);
      } else {
        node.childNodes.push(child);
      }
      linkSiblings(node);
      return child;
    },
    removeChild(child: MiniNode) {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) {
        node.childNodes.splice(idx, 1);
        child.parentNode = null;
        child.previousSibling = null;
        child.nextSibling = null;
        linkSiblings(node);
      }
      return child;
    },
    setAttribute(k: string, v: string) {
      node.attributes.set(k, v);
    },
    removeAttribute(k: string) {
      node.attributes.delete(k);
    },
    getAttribute(k: string) {
      return node.attributes.get(k) ?? null;
    },
    contains(target: MiniNode | null) {
      let cur: MiniNode | null = target;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  return node;
}

class StubHTMLElement {}
class StubHTMLIFrameElement extends StubHTMLElement {}

export function installMiniDom(): { container: HTMLElement; teardown: () => void } {
  const prevGlobal = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT,
  };

  const doc: MiniDocument = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null,
    activeElement: null,
    documentElement: null as unknown as MiniNode,
    body: null as unknown as MiniNode,
    createElement(tag: string) {
      return createMiniNode(doc, 1, tag.toUpperCase());
    },
    createElementNS(_ns: string, tag: string) {
      return createMiniNode(doc, 1, tag.toUpperCase());
    },
    createTextNode(text: string) {
      return createMiniNode(doc, 3, '#text', text);
    },
    createComment(text: string) {
      return createMiniNode(doc, 8, '#comment', text);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  doc.documentElement = createMiniNode(doc, 1, 'HTML');
  doc.body = createMiniNode(doc, 1, 'BODY');
  doc.documentElement.appendChild(doc.body);
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const raf = (cb: FrameRequestCallback): number =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const caf = (id: number) => {
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  };

  const win = {
    document: doc,
    HTMLElement: StubHTMLElement,
    HTMLIFrameElement: StubHTMLIFrameElement,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  Object.defineProperty(globalThis, 'window', {
    value: win,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: doc,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'HTMLElement', {
    value: StubHTMLElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'HTMLIFrameElement', {
    value: StubHTMLIFrameElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: raf,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    value: caf,
    configurable: true,
    writable: true,
  });
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    container: container as unknown as HTMLElement,
    teardown: () => {
      Object.defineProperty(globalThis, 'window', {
        value: prevGlobal.window,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: prevGlobal.document,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'HTMLElement', {
        value: prevGlobal.HTMLElement,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'HTMLIFrameElement', {
        value: prevGlobal.HTMLIFrameElement,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'requestAnimationFrame', {
        value: prevGlobal.requestAnimationFrame,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'cancelAnimationFrame', {
        value: prevGlobal.cancelAnimationFrame,
        configurable: true,
        writable: true,
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
        prevGlobal.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}
