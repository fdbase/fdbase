import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { humanizeApiError } from '../../api/client';
import { uploadKbFile } from '../../api/endpoints';
import type {
  ChatAttachmentInput,
  ChatAttachmentKind as ApiChatAttachmentKind,
  DocumentId,
  SpaceId,
} from '../../api/types';
import { classifyClipboardPaste } from './approvalCopy';
import { formatFileSize, type ChatAttachment, type ChatAttachmentKind } from './types';

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'go', 'java', 'kt', 'swift',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'sql', 'sh', 'bash', 'zsh',
  'yaml', 'yml', 'toml', 'json', 'xml', 'html', 'css', 'scss', 'md', 'mdx', 'txt', 'csv', 'env',
]);

const OFFICE_EXTENSIONS = new Set([
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf',
]);

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_SNIPPET_BYTES = 128 * 1024;
const MAX_SNIPPET_CHARS = 3600;

function getExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx < 0 || idx === filename.length - 1) return '';
  return filename.slice(idx + 1).toLowerCase();
}

export function classifyAttachmentKind(file: File): ChatAttachmentKind {
  const mime = (file.type || '').toLowerCase();
  const ext = getExtension(file.name);
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) {
    return 'image';
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (
    OFFICE_EXTENSIONS.has(ext) ||
    mime.includes('officedocument') ||
    mime.includes('msword') ||
    mime.includes('ms-excel')
  ) {
    return 'office';
  }
  if (CODE_EXTENSIONS.has(ext) || mime.startsWith('text/') || mime === 'application/json') {
    return 'code';
  }
  return 'file';
}

async function readOptionalTextSnippet(file: File, kind: ChatAttachmentKind): Promise<string | undefined> {
  if (kind !== 'code' || file.size > MAX_SNIPPET_BYTES) return undefined;
  try {
    const text = await file.text();
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    return trimmed.length > MAX_SNIPPET_CHARS
      ? `${trimmed.slice(0, MAX_SNIPPET_CHARS)}\n…（内容已截断）`
      : trimmed;
  } catch (err) {
    console.warn('[useChatAttachments] Failed to read text snippet:', err);
    return undefined;
  }
}

function toApiAttachmentKind(kind: ChatAttachmentKind): ApiChatAttachmentKind {
  if (kind === 'image' || kind === 'pdf' || kind === 'code') return kind;
  return 'document';
}

export function buildCanonicalWorkspaceRef(
  spaceId: SpaceId,
  resourceId: DocumentId,
  kind: 'page' | 'file' | 'table',
): string {
  return `fdb://${spaceId}/${kind}/${resourceId}`;
}

export interface PreparedAttachmentContext {
  readonly contextBlock: string;
  readonly uploadedDocIds: DocumentId[];
  readonly attachments: ChatAttachmentInput[];
  readonly workspaceRefs: string[];
  readonly failedUploads: readonly { readonly name: string; readonly reason: string }[];
}

export async function prepareChatAttachmentBatch(
  items: readonly ChatAttachment[],
  spaceId: SpaceId | null,
): Promise<PreparedAttachmentContext> {
  if (items.length === 0) {
    return {
      contextBlock: '',
      uploadedDocIds: [],
      attachments: [],
      workspaceRefs: [],
      failedUploads: [],
    };
  }
  const uploadedDocIds: DocumentId[] = [];
  const apiAttachments: ChatAttachmentInput[] = [];
  const workspaceRefs: string[] = [];
  const failedUploads: { readonly name: string; readonly reason: string }[] = [];
  const lines: string[] = [];

  for (const att of items) {
    let uploadedUri = '';
    let blobKey: string | null = null;
    if (spaceId) {
      try {
        const doc = await uploadKbFile(spaceId, att.file);
        uploadedDocIds.push(doc.id);
        blobKey = doc.blob_key ?? null;
        const refKind = doc.kind === 'markdown' ? 'page' : 'file';
        const fdbUri = buildCanonicalWorkspaceRef(spaceId, doc.id, refKind);
        workspaceRefs.push(fdbUri);
        uploadedUri = ` (${fdbUri})`;
      } catch (err) {
        failedUploads.push({
          name: att.name,
          reason: humanizeApiError(err),
        });
      }
    }
    apiAttachments.push({
      kind: toApiAttachmentKind(att.kind),
      name: att.name,
      mime_type: att.mimeType || null,
      size_bytes: att.sizeBytes,
      blob_key: blobKey,
      extracted_text: att.textSnippet ?? null,
    });
    const meta = `[附件: ${att.name} · ${formatFileSize(att.sizeBytes)}${uploadedUri}]`;
    if (att.textSnippet) {
      lines.push(`${meta}\n\`\`\`\n${att.textSnippet}\n\`\`\``);
    } else {
      lines.push(meta);
    }
  }

  return {
    contextBlock: lines.join('\n\n'),
    uploadedDocIds,
    attachments: apiAttachments,
    workspaceRefs,
    failedUploads,
  };
}

function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (!dataTransfer.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

export function useChatAttachments(conversationId: string | null) {
  const [attachments, setAttachments] = useState<readonly ChatAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [dragState, setDragState] = useState<'idle' | 'over'>('idle');
  const dragDepthRef = useRef(0);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  const revokeAllPreviews = useCallback(() => {
    for (const url of previewUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    previewUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    revokeAllPreviews();
    setAttachments([]);
    setAttachmentNotice(null);
    setDragState('idle');
    dragDepthRef.current = 0;
  }, [conversationId, revokeAllPreviews]);

  useEffect(() => {
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setDragState('idle');
    };
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('blur', resetDrag);
    return () => {
      window.removeEventListener('dragend', resetDrag);
      window.removeEventListener('blur', resetDrag);
      revokeAllPreviews();
    };
  }, [revokeAllPreviews]);

  const addFiles = useCallback(async (fileList: FileList | readonly File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const oversized: string[] = [];
    const prepared: ChatAttachment[] = [];
    for (const file of incoming) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        oversized.push(file.name || '未命名文件');
        continue;
      }
      const kind = classifyAttachmentKind(file);
      let previewUrl: string | undefined;
      if (kind === 'image') {
        previewUrl = URL.createObjectURL(file);
        previewUrlsRef.current.add(previewUrl);
      }
      const textSnippet = await readOptionalTextSnippet(file, kind);
      prepared.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        name: file.name || `粘贴文件-${new Date().toLocaleTimeString()}`,
        sizeBytes: file.size,
        mimeType: file.type || 'application/octet-stream',
        kind,
        previewUrl,
        textSnippet,
      });
    }

    let droppedCount = 0;
    setAttachments((prev) => {
      const combined = [...prev, ...prepared];
      if (combined.length <= MAX_ATTACHMENTS) return combined;
      const dropped = combined.slice(MAX_ATTACHMENTS);
      droppedCount = dropped.length;
      for (const item of dropped) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
          previewUrlsRef.current.delete(item.previewUrl);
        }
      }
      return combined.slice(0, MAX_ATTACHMENTS);
    });

    const notices: string[] = [];
    if (oversized.length > 0) {
      notices.push(
        `已跳过超过 ${formatFileSize(MAX_ATTACHMENT_BYTES)} 上限的文件：${oversized.slice(0, 3).join('、')}${oversized.length > 3 ? ` 等 ${oversized.length} 个` : ''}`,
      );
    }
    if (droppedCount > 0) {
      notices.push(`单次最多附加 ${MAX_ATTACHMENTS} 个文件，已忽略超出部分的 ${droppedCount} 个文件。`);
    }
    if (notices.length > 0) {
      setAttachmentNotice(notices.join('；'));
    } else if (prepared.length > 0) {
      setAttachmentNotice(null);
    }
  }, []);

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => {
      const target = prev.find((a) => a.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((a) => a.id !== id);
    });
  }, []);

  const clearAttachments = useCallback(() => {
    revokeAllPreviews();
    setAttachments([]);
    setAttachmentNotice(null);
  }, [revokeAllPreviews]);

  const takeAttachmentsForQueue = useCallback((): readonly ChatAttachment[] => {
    const snapshot = [...attachments];
    revokeAllPreviews();
    setAttachments([]);
    setAttachmentNotice(null);
    return snapshot;
  }, [attachments, revokeAllPreviews]);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const clipboard = event.clipboardData;
      const items = clipboard?.items;
      if (!items || items.length === 0) return;
      const plainText = clipboard.getData('text/plain');
      const nonImageFiles: File[] = [];
      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (!file) continue;
          if ((file.type || item.type || '').toLowerCase().startsWith('image/')) {
            imageFiles.push(file);
          } else {
            nonImageFiles.push(file);
          }
        }
      }
      const pasteRoute = classifyClipboardPaste({
        hasImage: imageFiles.length > 0,
        hasPlainText: plainText.length > 0,
      });
      const acceptedFiles =
        pasteRoute === 'image' ? [...nonImageFiles, ...imageFiles] : nonImageFiles;
      if (acceptedFiles.length > 0) {
        event.preventDefault();
        void addFiles(acceptedFiles);
      }
    },
    [addFiles],
  );

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragState('over');
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer) && dragDepthRef.current === 0) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragState('idle');
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      dragDepthRef.current = 0;
      setDragState('idle');
      const files = event.dataTransfer?.files;
      if (files && files.length > 0) {
        void addFiles(files);
      }
    },
    [addFiles],
  );

  const prepareAttachmentsForSend = useCallback(
    async (spaceId: SpaceId | null): Promise<PreparedAttachmentContext> => {
      const prepared = await prepareChatAttachmentBatch(attachments, spaceId);
      if (prepared.failedUploads.length === 0) {
        clearAttachments();
      }
      return prepared;
    },
    [attachments, clearAttachments],
  );

  return {
    attachments,
    attachmentNotice,
    clearAttachmentNotice: () => setAttachmentNotice(null),
    isDragOver: dragState === 'over',
    addFiles,
    removeAttachment,
    clearAttachments,
    takeAttachmentsForQueue,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    prepareAttachmentsForSend,
  };
}
