export type NavKey =
  | "hub"
  | "dashboard"
  | "spaces"
  | "projects"
  | "tables"
  | "meetings"
  | "approvals"
  | "workflows"
  | "dev_studio"
  | "settings";

export type FdbNavigateHandler = (uri: string) => void;

export type FdbResourceKind =
  | "file"
  | "table"
  | "record"
  | "project"
  | "meeting"
  | "approval"
  | "workflow"
  | "conversation"
  | "space"
  | "app"
  | "code"
  | "issue"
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
}

const VALID_NAV_SLUGS: Record<string, NavKey> = {
  hub: "hub",
  spaces: "spaces",
  vault: "spaces",
  tables: "tables",
  projects: "projects",
  meetings: "meetings",
  approvals: "approvals",
  workflows: "workflows",
  automations: "workflows",
  dashboard: "dashboard",
  "dev-studio": "dev_studio",
  dev_studio: "dev_studio",
  settings: "settings",
};

const NAV_TO_SLUG: Record<NavKey, string> = {
  hub: "hub",
  spaces: "spaces",
  tables: "tables",
  projects: "projects",
  meetings: "meetings",
  approvals: "approvals",
  workflows: "workflows",
  dashboard: "dashboard",
  dev_studio: "dev-studio",
  settings: "settings",
};

const KNOWN_CANONICAL_PROVIDERS = new Set([
  "vfs",
  "kb",
  "tables",
  "projects",
  "meetings",
  "conversations",
  "chat",
  "workflows",
  "approvals",
  "devstudio",
  "apps",
  "git",
  "gitkb",
  "cloud",
  "cloudassets",
  "collab",
  "system",
]);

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
  const p = (provider ?? "").toLowerCase();
  const k = rawKind.toLowerCase();

  // Provider-disambiguated kinds (e.g. git/file -> code, ext:gitkb/blob -> code)
  if (
    (p === "git" || p === "gitkb" || p === "ext:gitkb" || p === "ext:git") &&
    (k === "file" || k === "blob" || k === "code")
  ) {
    return "code";
  }

  switch (k) {
    case "file":
    case "files":
    case "doc":
    case "docs":
    case "document":
    case "vault":
      return "file";
    case "table":
    case "tables":
      return "table";
    case "record":
    case "records":
    case "row":
      return "record";
    case "project":
    case "projects":
      return "project";
    case "meeting":
    case "meetings":
      return "meeting";
    case "approval":
    case "approvals":
      return "approval";
    case "workflow":
    case "workflows":
    case "automation":
    case "automations":
      return "workflow";
    case "conversation":
    case "conversations":
    case "chat":
    case "hub":
    case "session":
      return "conversation";
    case "space":
    case "spaces":
      return "space";
    case "app":
    case "apps":
    case "dev-studio":
    case "dev_studio":
    case "devstudio":
      return "app";
    case "code":
    case "git":
    case "repo":
    case "blob":
      return "code";
    case "issue":
    case "issues":
      return "issue";
    case "dashboard":
      return "dashboard";
    case "settings":
      return "settings";
    default:
      return "unknown";
  }
}

/**
 * Parses BOTH canonical 4-part `fdb://<space>/<provider>/<kind>/<resource-id>[#<anchor>]`
 * (per `server/pkg/extsdk/uri.go`) AND legacy 3-part `fdb://<space>/<kind>/<target>` URIs.
 *
 * Canonical 4-part examples:
 * - `fdb://org-all/vfs/file/sop/quote.md#p=2`
 * - `fdb://org-all/tables/table/tbl_123`
 * - `fdb://org-all/tables/record/tbl_123/rec_456`
 * - `fdb://org-all/projects/project/prj_1`
 * - `fdb://org-all/meetings/meeting/mtg_1#t=03:14`
 * - `fdb://org-all/ext:meetings/meeting/mtg_1#t=03:14`
 * - `fdb://org-all/approvals/approval/apr_1`
 * - `fdb://org-all/workflows/workflow/wf_1`
 * - `fdb://org-all/conversations/conversation/conv_1`
 * - `fdb://org-all/devstudio/app/app_1`
 *
 * Legacy 3-part examples:
 * - `fdb://org-all/file/sop/quote.md#p=2`
 * - `fdb://org-all/table/tbl_123/record/rec_456`
 * - `fdb://org-all/conversation?prompt=...`
 * - `fdb://org-all`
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
  if (segments.length === 1) {
    return {
      raw: trimmed,
      spaceSlug: first,
      kind: "space",
      target: first,
      fragment,
      params,
    };
  }

  // Handle shorthand `fdb://space/<slug>`
  if (first.toLowerCase() === "space" || first.toLowerCase() === "spaces") {
    const slug = safeDecode(segments[1]);
    return {
      raw: trimmed,
      spaceSlug: slug,
      kind: "space",
      target: slug,
      fragment,
      params,
    };
  }

  const spaceSlug = first;
  const seg1 = safeDecode(segments[1]);
  const seg2 = segments.length >= 3 ? safeDecode(segments[2]) : "";

  // Detect canonical 4-part URI: fdb://<space>/<provider>/<kind>/<resource-id...>
  // Also accept 3-part provider+kind with empty id (e.g. fdb://org-all/tables/table)
  let provider: string | undefined;
  let kind: FdbResourceKind;
  let tail: string[];

  if (
    segments.length >= 4 &&
    isCanonicalProviderSegment(seg1) &&
    normalizeKind(seg2, seg1) !== "unknown"
  ) {
    provider = seg1;
    kind = normalizeKind(seg2, seg1);
    tail = segments.slice(3).map(safeDecode);
  } else if (
    segments.length === 3 &&
    isCanonicalProviderSegment(seg1) &&
    normalizeKind(seg2, seg1) !== "unknown" &&
    // Guard against legacy 3-part `fdb://space/tables/<tableId>` where seg2 is a slug/id (not literal "table"/"record")
    [
      "file",
      "table",
      "record",
      "project",
      "meeting",
      "approval",
      "workflow",
      "conversation",
      "app",
      "space",
      "code",
      "blob",
      "issue",
    ].includes(seg2.toLowerCase())
  ) {
    provider = seg1;
    kind = normalizeKind(seg2, seg1);
    tail = [];
  } else {
    kind = normalizeKind(seg1);
    tail = segments.slice(2).map(safeDecode);
  }

  if (kind === "file" || kind === "code") {
    return {
      raw: trimmed,
      spaceSlug,
      provider,
      kind,
      target: tail.join("/"),
      fragment,
      params,
    };
  }

  if (kind === "table") {
    const tableTarget = tail[0] ?? "";
    let subTarget: string | undefined;
    if (
      tail[1] &&
      (tail[1] === "record" || tail[1] === "records" || tail[1] === "row") &&
      tail[2]
    ) {
      subTarget = tail[2];
    } else if (tail[1]) {
      subTarget = tail[1];
    }
    return {
      raw: trimmed,
      spaceSlug,
      provider,
      kind,
      target: tableTarget,
      subTarget,
      fragment,
      params,
    };
  }

  if (kind === "record") {
    return {
      raw: trimmed,
      spaceSlug,
      provider,
      kind: "table",
      target: tail[0] ?? "",
      subTarget: tail[1],
      fragment,
      params,
    };
  }

  return {
    raw: trimmed,
    spaceSlug,
    provider,
    kind,
    target: tail.join("/"),
    fragment,
    params,
  };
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
  switch (kind) {
    case "file":
    case "space":
      return "vfs";
    case "table":
    case "record":
      return "tables";
    case "project":
      return "projects";
    case "meeting":
      return "meetings";
    case "approval":
      return "approvals";
    case "workflow":
      return "workflows";
    case "conversation":
      return "conversations";
    case "app":
      return "devstudio";
    case "code":
    case "issue":
      return "git";
    default:
      return "system";
  }
}

/**
 * Builds a canonical 4-part `fdb://<space>/<provider>/<kind>/<resource-id>[#<anchor>]` URI
 * compatible with `server/pkg/extsdk/uri.go` and `GET /api/v1/resources/resolve`.
 */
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
    const kindSeg = kind === "code" ? "file" : "file";
    return encodedPath
      ? `fdb://${safeSpace}/${resolvedProvider}/${kindSeg}/${encodedPath}${cleanFragment}`
      : `fdb://${safeSpace}/${resolvedProvider}/${kindSeg}${cleanFragment}`;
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

export function parseHashRoute(hash: string): HashRoute {
  const cleaned = hash.replace(/^#\/?/, "").trim();
  if (!cleaned) return { nav: "hub" };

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

  if (segments.length === 0) return { nav: "hub", query };

  const nav = VALID_NAV_SLUGS[segments[0].toLowerCase()];
  if (!nav) return { nav: "hub", query };

  if (nav === "spaces") {
    const spaceSlug = segments[1];
    const target = segments.length > 2 ? segments.slice(2).join("/") : undefined;
    return { nav, spaceSlug, target, query };
  }

  const querySpace = query?.space?.trim() || undefined;
  let cleanQuery = query;
  if (query && "space" in query) {
    const restQuery = { ...query };
    delete restQuery.space;
    cleanQuery = Object.keys(restQuery).length > 0 ? restQuery : undefined;
  }

  if (nav === "tables") {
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

export function serializeHashRoute(route: HashRoute): string {
  const baseSlug = NAV_TO_SLUG[route.nav] ?? "hub";
  const parts: string[] = [baseSlug];

  if (route.nav === "spaces") {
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
  } else if (route.nav === "tables") {
    if (route.target) {
      parts.push(encodeURIComponent(route.target));
      if (route.subTarget) {
        parts.push(encodeURIComponent(route.subTarget));
      }
    }
  } else if (route.target) {
    parts.push(encodeURIComponent(route.target));
  }

  let hash = `#/${parts.join("/")}`;
  const mergedQuery: Record<string, string> = { ...route.query };
  if (
    route.nav !== "spaces" &&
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

export function fdbUriToHashRoute(uri: string, fallbackSpaceSlug?: string): HashRoute | null {
  const parsed = parseFdbUri(uri);
  if (!parsed) return null;

  const query = Object.keys(parsed.params).length > 0 ? parsed.params : undefined;
  const spaceSlug = parsed.spaceSlug || fallbackSpaceSlug;

  switch (parsed.kind) {
    case "space":
      return { nav: "spaces", spaceSlug, query };
    case "file":
      return { nav: "spaces", spaceSlug, target: parsed.target || undefined, query };
    case "code":
      return {
        nav: "spaces",
        spaceSlug,
        target: parsed.target || undefined,
        query: { ...query, tab: "git" },
      };
    case "table":
    case "record":
      return {
        nav: "tables",
        spaceSlug,
        target: parsed.target || undefined,
        subTarget: parsed.subTarget,
        query,
      };
    case "project":
      return { nav: "projects", spaceSlug, target: parsed.target || undefined, query };
    case "meeting":
      return { nav: "meetings", spaceSlug, target: parsed.target || undefined, query };
    case "approval":
      return { nav: "approvals", spaceSlug, target: parsed.target || undefined, query };
    case "workflow":
      return { nav: "workflows", spaceSlug, target: parsed.target || undefined, query };
    case "conversation":
      return { nav: "hub", spaceSlug, target: parsed.target || undefined, query };
    case "app":
      return { nav: "dev_studio", spaceSlug, target: parsed.target || undefined, query };
    case "issue":
      return { nav: "projects", spaceSlug, target: parsed.target || undefined, query };
    case "dashboard":
      return { nav: "dashboard", spaceSlug, query };
    case "settings":
      return { nav: "settings", spaceSlug, target: parsed.target || undefined, query };
    default:
      return { nav: "spaces", spaceSlug, target: parsed.target || undefined, query };
  }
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
