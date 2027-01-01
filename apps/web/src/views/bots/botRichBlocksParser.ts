export interface HarnessStatusBlock {
  readonly routing_mode: string;
  readonly harness?: string | null;
  readonly compute_node_id?: string | null;
  readonly node_online: boolean;
  readonly fallback_to_cloud?: boolean;
  readonly message: string;
}

export interface DiffPatchFileItem {
  readonly path: string;
  readonly diff: string;
  readonly language?: string | null;
  readonly worktree_id?: string | null;
  readonly added: number;
  readonly deleted: number;
}

export interface DiffPatchBlock {
  readonly patches: readonly DiffPatchFileItem[];
  readonly node_slug?: string | null;
  readonly harness?: string | null;
  readonly summary?: string | null;
}

const HARNESS_STATUS_FENCE_RE = /```harness_status[ \t]*\r?\n([\s\S]*?)```/gi;
const DIFF_PATCH_FENCE_RE = /```diff_patch[ \t]*\r?\n([\s\S]*?)```/gi;

export function formatHarnessRoutingLabel(routingMode: string): string {
  const norm = routingMode.trim().toLowerCase();
  if (norm === 'local_ready') return '本机就绪';
  if (norm === 'fallback_to_cloud') return '已回退云端';
  if (norm === 'local_unavailable') return '本机离线';
  if (norm === 'cloud_only') return '云端执行';
  return routingMode.trim() || '执行状态';
}

function defaultHarnessStatusMessage(routingMode: string, nodeSlug?: string | null): string {
  const norm = routingMode.trim().toLowerCase();
  const nodeLabel = nodeSlug ? `「${nodeSlug}」` : '';
  if (norm === 'local_ready') return `本地算力节点${nodeLabel}在线并已就绪。`;
  if (norm === 'fallback_to_cloud') return `本地算力节点${nodeLabel}当前离线，已自动降级为云端执行。`;
  if (norm === 'local_unavailable') return `本地算力节点${nodeLabel}当前离线，且未开启云端回退。`;
  if (norm === 'cloud_only') return '当前运行在云端默认执行引擎。';
  return '执行路由状态已更新。';
}

function parseSingleHarnessStatus(body: string): HarnessStatusBlock | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const routingMode =
        typeof obj.routing_mode === 'string' && obj.routing_mode.trim()
          ? obj.routing_mode.trim()
          : 'unknown';
      const computeNodeId =
        typeof obj.compute_node_id === 'string' && obj.compute_node_id.trim()
          ? obj.compute_node_id.trim()
          : typeof obj.node_slug === 'string' && obj.node_slug.trim()
            ? obj.node_slug.trim()
            : null;
      const harness =
        typeof obj.harness === 'string' && obj.harness.trim() ? obj.harness.trim() : null;
      const rawMessage =
        typeof obj.message === 'string' && obj.message.trim()
          ? obj.message.trim()
          : typeof obj.status_message === 'string' && obj.status_message.trim()
            ? obj.status_message.trim()
            : defaultHarnessStatusMessage(routingMode, computeNodeId);
      return {
        routing_mode: routingMode,
        harness,
        compute_node_id: computeNodeId,
        node_online: Boolean(obj.node_online),
        fallback_to_cloud:
          typeof obj.fallback_to_cloud === 'boolean' ? obj.fallback_to_cloud : undefined,
        message: rawMessage,
      };
    }
  } catch {
    // Fall back to plain notice so raw JSON/malformed fence is never exposed.
  }
  return {
    routing_mode: 'unknown',
    node_online: false,
    message: trimmed,
  };
}

function stripDuplicateStatusEcho(content: string, blocks: readonly HarnessStatusBlock[]): string {
  let working = content.trim();
  for (const block of blocks) {
    const msg = block.message.trim();
    if (!msg) continue;
    const quotedPrefix = `> ${msg}`;
    if (working === msg || working === quotedPrefix) {
      working = '';
      continue;
    }
    if (working.startsWith(`${quotedPrefix}\n`)) {
      working = working.slice(quotedPrefix.length).trim();
    } else if (working.startsWith(`${msg}\n`)) {
      working = working.slice(msg.length).trim();
    }
  }
  return working;
}

export function parseHarnessStatusBlocks(raw: string): {
  readonly cleanContent: string;
  readonly harnessStatuses: HarnessStatusBlock[];
} {
  if (!raw || !/```harness_status/i.test(raw)) {
    return { cleanContent: raw, harnessStatuses: [] };
  }
  const harnessStatuses: HarnessStatusBlock[] = [];
  const stripped = raw
    .replace(HARNESS_STATUS_FENCE_RE, (_full, body: string) => {
      const parsed = parseSingleHarnessStatus(body);
      if (parsed) harnessStatuses.push(parsed);
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    cleanContent: stripDuplicateStatusEcho(stripped, harnessStatuses),
    harnessStatuses,
  };
}

export function countDiffPatchStats(diff: string): { readonly added: number; readonly deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) deleted += 1;
  }
  return { added, deleted };
}

function extractUnifiedDiffPath(section: string): string {
  for (const line of section.split(/\r?\n/)) {
    const gitMatch = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (gitMatch?.[1]?.trim()) return gitMatch[1].trim();
    const plusMatch = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (plusMatch?.[1]?.trim() && plusMatch[1].trim() !== '/dev/null') {
      return plusMatch[1].trim();
    }
  }
  return 'workspace.patch';
}

function splitUnifiedDiffPatches(raw: string): DiffPatchFileItem[] {
  const lines = raw.split(/\r?\n/);
  const hasMarkers = lines.some(
    (l) =>
      l.startsWith('diff --git ') ||
      l.startsWith('@@ ') ||
      l.startsWith('+++ ') ||
      l.startsWith('--- '),
  );
  if (!hasMarkers) return [];

  const chunks: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.startsWith('diff --git ') && current.length > 0) {
      chunks.push(current.join('\n').trim());
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) chunks.push(current.join('\n').trim());

  return chunks
    .filter(Boolean)
    .map((chunk) => {
      const stats = countDiffPatchStats(chunk);
      return {
        path: extractUnifiedDiffPath(chunk),
        diff: chunk,
        added: stats.added,
        deleted: stats.deleted,
      };
    });
}

export function parseDiffPatchBlockContent(raw: string): DiffPatchBlock | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const rec = Array.isArray(parsed) ? null : (parsed as Record<string, unknown>);
        const rawList = Array.isArray(parsed)
          ? parsed
          : Array.isArray(rec?.diff_patches)
            ? (rec.diff_patches as unknown[])
            : Array.isArray(rec?.patches)
              ? (rec.patches as unknown[])
              : rec && typeof rec.diff === 'string'
                ? [rec]
                : [];
        const patches: DiffPatchFileItem[] = [];
        for (const item of rawList) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          const diff = typeof obj.diff === 'string' ? obj.diff : '';
          if (!diff.trim()) continue;
          const filePath =
            typeof obj.path === 'string' && obj.path.trim()
              ? obj.path.trim()
              : extractUnifiedDiffPath(diff);
          const stats = countDiffPatchStats(diff);
          patches.push({
            path: filePath,
            diff,
            language: typeof obj.language === 'string' ? obj.language : null,
            worktree_id: typeof obj.worktree_id === 'string' ? obj.worktree_id : null,
            added: stats.added,
            deleted: stats.deleted,
          });
        }
        if (patches.length > 0) {
          return {
            patches,
            node_slug: typeof rec?.node_slug === 'string' ? rec.node_slug : null,
            harness: typeof rec?.harness === 'string' ? rec.harness : null,
            summary: typeof rec?.summary === 'string' ? rec.summary : null,
          };
        }
      }
    } catch {
      // Fall through to raw unified diff parser.
    }
  }

  const unified = splitUnifiedDiffPatches(trimmed);
  if (unified.length === 0) return null;
  return { patches: unified };
}

export function parseDiffPatchBlocks(raw: string): {
  readonly cleanContent: string;
  readonly diffPatches: DiffPatchBlock[];
} {
  if (!raw || !/```diff_patch/i.test(raw)) {
    return { cleanContent: raw, diffPatches: [] };
  }
  const diffPatches: DiffPatchBlock[] = [];
  const cleanContent = raw
    .replace(DIFF_PATCH_FENCE_RE, (full, body: string) => {
      const parsed = parseDiffPatchBlockContent(body);
      if (parsed && parsed.patches.length > 0) {
        diffPatches.push(parsed);
        return '';
      }
      return full;
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { cleanContent, diffPatches };
}

export async function copyRichText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document === 'undefined') return;
  const helper = document.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.className = 'bots-sr-copy-helper';
  document.body.appendChild(helper);
  helper.select();
  document.execCommand('copy');
  document.body.removeChild(helper);
}
