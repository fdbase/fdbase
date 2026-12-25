export type NavKey =
  | "hub"
  | "dashboard"
  | "spaces"
  | "ontology"
  | "projects"
  | "tables"
  | "meetings"
  | "calendar"
  | "approvals"
  | "workflows"
  | "dev_studio"
  | "settings"
  | (string & {});

export type FdbNavigateHandler = (uri: string) => void;

export type FdbResourceKind =
  | "file"
  | "table"
  | "record"
  | "project"
  | "meeting"
  | "calendar"
  | "event"
  | "approval"
  | "workflow"
  | "conversation"
  | "space"
  | "app"
  | "code"
  | "issue"
  | "ontology"
  | "connector"
  | "dashboard"
  | "settings"
  | "unknown";

export interface ParsedFdbUri {
  raw: string;
  spaceSlug: string;
  provider?: string;
  kind: FdbResourceKind;
  target: string;
  subTarget?: string;
  fragment?: string;
  params: Record<string, string>;
}

export interface HashRoute {
  nav: NavKey;
  spaceSlug?: string;
  target?: string;
  subTarget?: string;
  query?: Record<string, string>;
  /** Set when the leading hash slug did not match any registered or fallback nav yet (e.g. external plugin before ui-manifest loads). */
  unresolvedSlug?: string;
}

export interface NavigationRegistryResolver {
  resolveNavFromSlug: (slug: string) => NavKey | null;
  getSlugForNav: (nav: NavKey) => string;
  getHashFormatForNav: (nav: NavKey) => "standard" | "spaces" | "tables";
  resolveRouteForFdbUri: (parsed: ParsedFdbUri, fallbackSpaceSlug?: string) => HashRoute | null;
  getDefaultNav?: () => NavKey;
}

let activeNavigationResolver: NavigationRegistryResolver | null = null;

/**
 * Connects `lib/navigation.ts` to the live `ShellPluginRegistry` without introducing circular imports.
 * Returns a disposer for clean LIFO teardown in tests or hot reload.
 */
export function registerNavigationResolver(
  resolver: NavigationRegistryResolver | null,
): () => void {
  activeNavigationResolver = resolver;
  return () => {
    if (activeNavigationResolver === resolver) {
      activeNavigationResolver = null;
    }
  };
}

const FALLBACK_NAV_SLUGS: Record<string, NavKey> = {
  hub: "hub",
  spaces: "spaces",
  vault: "spaces",
  tables: "tables",
  ontology: "ontology",
  "data-foundation": "ontology",
  projects: "projects",
  meetings: "meetings",
  calendar: "calendar",
  approvals: "approvals",
  workflows: "workflows",
  automations: "workflows",
  dashboard: "dashboard",
  "dev-studio": "dev_studio",
  dev_studio: "dev_studio",
  settings: "settings",
};

const KNOWN_CANONICAL_PROVIDERS = new Set(
  "vfs,kb,tables,ontology,connectors,projects,meetings,calendar,conversations,chat,workflows,approvals,devstudio,apps,git,gitkb,cloud,cloudassets,collab,system".split(
    ",",
  ),
);

const GIT_PROVIDERS = new Set(["git", "gitkb", "ext:gitkb", "ext:git"]);
const THREE_SEGMENT_KINDS = new Set(
  "file,table,record,project,meeting,calendar,event,approval,workflow,conversation,app,space,code,blob,issue".split(
    ",",
  ),
);

const KIND_ALIASES: Record<string, FdbResourceKind> = {};
for (const [canonical, aliases] of [
  ["file", "file,files,doc,docs,document,vault"],
  ["table", "table,tables"],
  ["record", "record,records,row"],
  ["project", "project,projects"],
  ["meeting", "meeting,meetings"],
  ["calendar", "calendar,calendars"],
  ["event", "event,events"],
  ["approval", "approval,approvals"],
  ["workflow", "workflow,workflows,automation,automations"],
  ["conversation", "conversation,conversations,chat,hub,session"],
  ["space", "space,spaces"],
  ["app", "app,apps,dev-studio,dev_studio,devstudio"],
  ["code", "code,git,repo,blob"],
  ["issue", "issue,issues"],
  ["ontology", "ontology,object,objects,action,actions"],
  ["connector", "connector,connectors"],
  ["dashboard", "dashboard"],
  ["settings", "settings"],
] as const) {
  for (const alias of aliases.split(",")) {
    KIND_ALIASES[alias] = canonical;
  }
}

const DEFAULT_PROVIDER_FOR_KIND: Partial<Record<FdbResourceKind, string>> = {
  file: "vfs",
  space: "vfs",
  table: "tables",
  record: "tables",
  project: "projects",
  meeting: "meetings",
  calendar: "ext:calendar",
  event: "ext:calendar",
  approval: "approvals",
  workflow: "workflows",
  conversation: "conversations",
  app: "devstudio",
  ontology: "ontology",
  connector: "connectors",
  code: "git",
  issue: "git",
};

const FALLBACK_KIND_TO_NAV: Partial<Record<FdbResourceKind, NavKey>> = {
  space: "spaces",
  file: "spaces",
  code: "spaces",
  table: "tables",
  record: "tables",
  project: "projects",
  issue: "projects",
  meeting: "meetings",
  calendar: "calendar",
  event: "calendar",
  approval: "approvals",
  workflow: "workflows",
  conversation: "hub",
  app: "dev_studio",
  ontology: "ontology",
  connector: "ontology",
  dashboard: "dashboard",
  settings: "settings",
};

function isCanonicalProviderSegment(seg: string): boolean {
  const lower = seg.toLowerCase();
  return KNOWN_CANONICAL_PROVIDERS.has(lower) || lower.startsWith("ext:");
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseKeyValuePairs(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  for (const part of input.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      out[safeDecode(part)] = "1";
    } else {
      const k = safeDecode(part.slice(0, eqIdx));
      const v = safeDecode(part.slice(eqIdx + 1));
      if (k) out[k] = v;
    }
  }
  return out;
}

function normalizeKind(rawKind: string, provider?: string): FdbResourceKind {
  const k = rawKind.toLowerCase();
  // Provider-disambiguated kinds (e.g. git/file -> code, ext:gitkb/blob -> code)
  if (
    provider &&
    GIT_PROVIDERS.has(provider.toLowerCase()) &&
    (k === "file" || k === "blob" || k === "code")
  ) {
    return "code";
  }
  return KIND_ALIASES[k] ?? "unknown";
}

/**
 * Parses BOTH canonical 4-part `fdb://<space>/<provider>/<kind>/<resource-id>[#<anchor>]`
 * (per `server/pkg/extsdk/uri.go`) AND legacy 3-part `fdb://<space>/<kind>/<target>` URIs.
 */
export function parseFdbUri(uri: string): ParsedFdbUri | null {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith("fdb://")) return null;

  let rest = trimmed.slice("fdb://".length);
  let fragment: string | undefined;
  let queryStr = "";

  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1) {
    fragment = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }

  const queryIdx = rest.indexOf("?");
  if (queryIdx !== -1) {
    queryStr = rest.slice(queryIdx + 1);
    rest = rest.slice(0, queryIdx);
  }

  const params: Record<string, string> = {
    ...parseKeyValuePairs(queryStr),
    ...(fragment ? parseKeyValuePairs(fragment) : {}),
  };

  const segments = rest
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg.length > 0);

  if (segments.length === 0) return null;

  const first = safeDecode(segments[0]);
  const mk = (
    kind: FdbResourceKind,
    target: string,
    extra?: { spaceSlug?: string; provider?: string; subTarget?: string },
  ): ParsedFdbUri => ({
    raw: trimmed,
    spaceSlug: extra?.spaceSlug ?? first,
    ...(extra?.provider ? { provider: extra.provider } : {}),
    kind,
    target,
    ...(extra?.subTarget !== undefined ? { subTarget: extra.subTarget } : {}),
    fragment,
    params,
  });

  if (segments.length === 1) return mk("space", first);

  // Handle shorthand `fdb://space/<slug>`
  if (first.toLowerCase() === "space" || first.toLowerCase() === "spaces") {
    const slug = safeDecode(segments[1]);
    return mk("space", slug, { spaceSlug: slug });
  }

  const seg1 = safeDecode(segments[1]);
  const seg2 = segments.length >= 3 ? safeDecode(segments[2]) : "";

  let provider: string | undefined;
  let kind: FdbResourceKind;
  let tail: string[];

  if (
    segments.length >= 4 &&
    isCanonicalProviderSegment(seg1) &&
    (normalizeKind(seg2, seg1) !== "unknown" || seg1.toLowerCase().startsWith("ext:"))
  ) {
    provider = seg1;
    kind = normalizeKind(seg2, seg1);
    tail = segments.slice(3).map(safeDecode);
  } else if (
    segments.length === 3 &&
    isCanonicalProviderSegment(seg1) &&
    normalizeKind(seg2, seg1) !== "unknown" &&
    THREE_SEGMENT_KINDS.has(seg2.toLowerCase())
  ) {
    provider = seg1;
    kind = normalizeKind(seg2, seg1);
    tail = [];
  } else {
    kind = normalizeKind(seg1);
    tail = segments.slice(2).map(safeDecode);
  }

  if (kind === "table") {
    const subTarget =
      tail[1] && (tail[1] === "record" || tail[1] === "records" || tail[1] === "row") && tail[2]
        ? tail[2]
        : tail[1];
    return mk(kind, tail[0] ?? "", { provider, subTarget });
  }

  if (kind === "record") {
    return mk("table", tail[0] ?? "", { provider, subTarget: tail[1] });
  }

  return mk(kind, tail.join("/"), { provider });
}

export interface BuildFdbUriInput {
  spaceSlug: string;
  kind: FdbResourceKind;
  target?: string;
  subTarget?: string;
  fragment?: string;
  provider?: string;
}

function defaultProviderForKind(kind: FdbResourceKind): string {
  return DEFAULT_PROVIDER_FOR_KIND[kind] ?? "system";
}

export function buildFdbUri({
  spaceSlug,
  kind,
  target,
  subTarget,
  fragment,
  provider,
}: BuildFdbUriInput): string {
  const safeSpace = encodeURIComponent(spaceSlug.trim() || "org-all");
  const cleanFragment = fragment ? `#${fragment.replace(/^#/, "")}` : "";

  if (kind === "space") {
    return `fdb://${safeSpace}${cleanFragment}`;
  }
  if (kind === "dashboard" || kind === "settings") {
    const cleanTarget = (target ?? "").replace(/^\/+/, "");
    return cleanTarget
      ? `fdb://${safeSpace}/system/${kind}/${encodeURIComponent(cleanTarget)}${cleanFragment}`
      : `fdb://${safeSpace}/${kind}${cleanFragment}`;
  }

  const resolvedProvider = provider || defaultProviderForKind(kind);
  const cleanTarget = (target ?? "").replace(/^\/+/, "");

  if (kind === "file" || kind === "code") {
    const encodedPath = cleanTarget
      .split("/")
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join("/");
    return encodedPath
      ? `fdb://${safeSpace}/${resolvedProvider}/file/${encodedPath}${cleanFragment}`
      : `fdb://${safeSpace}/${resolvedProvider}/file${cleanFragment}`;
  }

  if ((kind === "table" && subTarget) || kind === "record") {
    if (cleanTarget && subTarget) {
      return `fdb://${safeSpace}/tables/record/${encodeURIComponent(cleanTarget)}/${encodeURIComponent(subTarget)}${cleanFragment}`;
    }
    return cleanTarget
      ? `fdb://${safeSpace}/tables/record/${encodeURIComponent(cleanTarget)}${cleanFragment}`
      : `fdb://${safeSpace}/tables/record${cleanFragment}`;
  }

  if (!cleanTarget) {
    return `fdb://${safeSpace}/${kind}${cleanFragment}`;
  }

  return `fdb://${safeSpace}/${resolvedProvider}/${kind}/${encodeURIComponent(cleanTarget)}${cleanFragment}`;
}

function resolveDefaultNav(resolver?: NavigationRegistryResolver | null): NavKey {
  return (resolver ?? activeNavigationResolver)?.getDefaultNav?.() ?? "hub";
}

function resolveHashFormat(
  nav: NavKey,
  resolver?: NavigationRegistryResolver | null,
): "standard" | "spaces" | "tables" {
  return (
    (resolver ?? activeNavigationResolver)?.getHashFormatForNav(nav) ??
    (nav === "spaces" ? "spaces" : nav === "tables" ? "tables" : "standard")
  );
}

export function parseHashRoute(
  hash: string,
  resolver?: NavigationRegistryResolver | null,
): HashRoute {
  const effectiveResolver = resolver ?? activeNavigationResolver;
  const cleaned = hash.replace(/^#\/?/, "").trim();
  if (!cleaned) return { nav: resolveDefaultNav(effectiveResolver) };

  let pathPart = cleaned;
  let query: Record<string, string> | undefined;

  const qIdx = cleaned.indexOf("?");
  if (qIdx !== -1) {
    pathPart = cleaned.slice(0, qIdx);
    const parsedQuery = parseKeyValuePairs(cleaned.slice(qIdx + 1));
    if (Object.keys(parsedQuery).length > 0) {
      query = parsedQuery;
    }
  }

  const segments = pathPart
    .split("/")
    .filter((s) => s.length > 0)
    .map(safeDecode);

  if (segments.length === 0) return { nav: resolveDefaultNav(effectiveResolver), query };

  const rawSlug = segments[0].toLowerCase();
  const nav = effectiveResolver?.resolveNavFromSlug(rawSlug) ?? FALLBACK_NAV_SLUGS[rawSlug] ?? null;

  const querySpace = query?.space?.trim() || undefined;
  let cleanQuery = query;
  if (query && "space" in query) {
    const restQuery = { ...query };
    delete restQuery.space;
    cleanQuery = Object.keys(restQuery).length > 0 ? restQuery : undefined;
  }

  if (!nav) {
    return {
      nav: resolveDefaultNav(effectiveResolver),
      unresolvedSlug: rawSlug,
      ...(querySpace ? { spaceSlug: querySpace } : {}),
      ...(segments.length > 1 ? { target: segments.slice(1).join("/") } : {}),
      ...(cleanQuery ? { query: cleanQuery } : {}),
    };
  }

  const format = resolveHashFormat(nav, effectiveResolver);

  if (format === "spaces") {
    const spaceSlug = segments[1];
    const target = segments.length > 2 ? segments.slice(2).join("/") : undefined;
    return { nav, spaceSlug, target, query };
  }

  if (format === "tables") {
    return {
      nav,
      spaceSlug: querySpace,
      target: segments[1],
      subTarget: segments[2],
      query: cleanQuery,
    };
  }

  return {
    nav,
    spaceSlug: querySpace,
    target: segments.length > 1 ? segments.slice(1).join("/") : undefined,
    query: cleanQuery,
  };
}

export function serializeHashRoute(
  route: HashRoute,
  resolver?: NavigationRegistryResolver | null,
): string {
  const effectiveResolver = resolver ?? activeNavigationResolver;
  const baseSlug =
    effectiveResolver?.getSlugForNav(route.nav) ??
    (route.nav === "dev_studio" ? "dev-studio" : route.nav || resolveDefaultNav(effectiveResolver));
  const format = resolveHashFormat(route.nav, effectiveResolver);
  const parts: string[] = [baseSlug];

  if (format === "spaces") {
    if (route.spaceSlug) {
      parts.push(encodeURIComponent(route.spaceSlug));
      if (route.target) {
        const encodedPath = route.target
          .replace(/^\/+/, "")
          .split("/")
          .filter(Boolean)
          .map((seg) => encodeURIComponent(seg))
          .join("/");
        if (encodedPath) parts.push(encodedPath);
      }
    }
  } else if (format === "tables") {
    if (route.target) {
      parts.push(encodeURIComponent(route.target));
      if (route.subTarget) {
        parts.push(encodeURIComponent(route.subTarget));
      }
    }
  } else if (route.target) {
    const encodedPath = route.target
      .replace(/^\/+/, "")
      .split("/")
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    if (encodedPath) parts.push(encodedPath);
    if (route.subTarget) {
      parts.push(encodeURIComponent(route.subTarget));
    }
  }

  let hash = `#/${parts.join("/")}`;
  const mergedQuery: Record<string, string> = { ...route.query };
  if (
    format !== "spaces" &&
    route.spaceSlug &&
    route.spaceSlug !== "org-all" &&
    !mergedQuery.space
  ) {
    mergedQuery.space = route.spaceSlug;
  }
  if (Object.keys(mergedQuery).length > 0) {
    const qs = Object.entries(mergedQuery)
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    if (qs) hash += `?${qs}`;
  }
  return hash;
}

export function fdbUriToHashRoute(
  uri: string,
  fallbackSpaceSlug?: string,
  resolver?: NavigationRegistryResolver | null,
): HashRoute | null {
  const parsed = parseFdbUri(uri);
  if (!parsed) return null;

  // Prefer dynamic ShellPluginRegistry route slots when registered
  const dynamicRoute = (resolver ?? activeNavigationResolver)?.resolveRouteForFdbUri(
    parsed,
    fallbackSpaceSlug,
  );
  if (dynamicRoute) return dynamicRoute;

  const query = Object.keys(parsed.params).length > 0 ? parsed.params : undefined;
  const spaceSlug = parsed.spaceSlug || fallbackSpaceSlug;
  const nav = FALLBACK_KIND_TO_NAV[parsed.kind] ?? "spaces";
  if (parsed.kind === "space" || parsed.kind === "dashboard") {
    return { nav, spaceSlug, query };
  }
  const target = parsed.target || undefined;
  if (parsed.kind === "code") {
    return { nav, spaceSlug, target, query: { ...query, tab: "git" } };
  }
  if (parsed.kind === "table" || parsed.kind === "record") {
    return { nav, spaceSlug, target, subTarget: parsed.subTarget, query };
  }
  return { nav, spaceSlug, target, query };
}

export function formatFdbUriLabel(uri: string): string {
  const parsed = parseFdbUri(uri);
  if (!parsed) return uri;
  if (parsed.kind === "space") return parsed.spaceSlug;
  if (!parsed.target) return `${parsed.spaceSlug}/${parsed.kind}`;
  const segments = parsed.target.split("/").filter(Boolean);
  const leaf = segments[segments.length - 1] ?? parsed.target;
  const base = parsed.subTarget ? `${leaf}/${parsed.subTarget}` : leaf;
  return parsed.fragment ? `${base}#${parsed.fragment}` : base;
}
