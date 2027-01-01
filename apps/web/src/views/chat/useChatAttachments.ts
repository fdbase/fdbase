import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { uploadKbFile } from '../../api/endpoints';
import type {
  ChatAttachmentInput,
  ChatAttachmentKind as ApiChatAttachmentKind,
  DocumentId,
  SpaceId,
} from '../../api/types';
import { formatFileSize, type ChatAttachment, type ChatAttachmentKind } from './types';

const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'rs',
  'py',
  'go',
  'java',
  'kt',
  'swift',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'sql',
  'sh',
  'bash',
  'zsh',
  'yaml',
  'yml',
  'toml',
  'json',
  'xml',
  'html',
  'css',
  'scss',
  'md',
  'mdx',
  'txt',
  'csv',
  'env',
]);

const OFFICE_EXTENSIONS = new Set([
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'rtf',
]);

const MAX_ATTACHMENTS = 8;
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
  if (OFFICE_EXTENSIONS.has(ext) || mime.includes('officedocument') || mime.includes('msword') || mime.includes('ms-excel')) {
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
  } catch {
    return undefined;
  }
}

function toApiAttachmentKind(kind: ChatAttachmentKind): ApiChatAttachmentKind {
  if (kind === 'image' || kind === 'pdf' || kind === 'code') return kind;
  return 'document';
}

export interface PreparedAttachmentContext {
  readonly contextBlock: string;
  readonly uploadedDocIds: DocumentId[];
  readonly attachments: ChatAttachmentInput[];
  readonly workspaceRefs: string[];
}

export function useChatAttachments(conversationId: string | null) {
  const [attachments, setAttachments] = useState<readonly ChatAttachment[]>([]);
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
    setDragState('idle');
    dragDepthRef.current = 0;
  }, [conversationId, revokeAllPreviews]);

  useEffect(() => {
    return () => {
      revokeAllPreviews();
    };
  }, [revokeAllPreviews]);

  const addFiles = useCallback(async (fileList: FileList | readonly File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const prepared: ChatAttachment[] = [];
    for (const file of incoming) {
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

    setAttachments((prev) => {
      const combined = [...prev, ...prepared];
      if (combined.length <= MAX_ATTACHMENTS) return combined;
      const dropped = combined.slice(MAX_ATTACHMENTS);
      for (const item of dropped) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
          previewUrlsRef.current.delete(item.previewUrl);
        }
      }
      return combined.slice(0, MAX_ATTACHMENTS);
    });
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
  }, [revokeAllPreviews]);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        void addFiles(files);
      }
    },
    [addFiles],
  );

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragState('over');
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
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
      if (attachments.length === 0) {
        return {
          contextBlock: '',
          uploadedDocIds: [],
          attachments: [],
          workspaceRefs: [],
        };
      }
      const uploadedDocIds: DocumentId[] = [];
      const apiAttachments: ChatAttachmentInput[] = [];
      const workspaceRefs: string[] = [];
      const lines: string[] = [];

      for (const att of attachments) {
        let uploadedUri = '';
        let blobKey: string | null = null;
        if (spaceId) {
          try {
            const doc = await uploadKbFile(spaceId, att.file);
            uploadedDocIds.push(doc.id);
            blobKey = doc.blob_key ?? null;
            const fdbUri = `fdb://${spaceId}/kb/doc/${doc.id}`;
            workspaceRefs.push(fdbUri);
            uploadedUri = ` (${fdbUri})`;
          } catch {
            // Graceful fallback: include attachment metadata & text snippet inline.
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

      clearAttachments();
      return {
        contextBlock: lines.join('\n\n'),
        uploadedDocIds,
        attachments: apiAttachments,
        workspaceRefs,
      };
    },
    [attachments, clearAttachments],
  );

  return {
    attachments,
    isDragOver: dragState === 'over',
    addFiles,
    removeAttachment,
    clearAttachments,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    prepareAttachmentsForSend,
  };
}
