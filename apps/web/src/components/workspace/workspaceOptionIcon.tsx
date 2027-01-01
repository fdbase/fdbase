import type { ReactNode } from 'react';
import {
  BookOpen, Calendar, ClipboardCheck, Database, File, FileText, Folder,
  Layers, Puzzle, Scale, Sparkles, Table2, Target, Upload,
} from 'lucide-react';

const ICON_MAP = {
  'file-text': FileText, page: FileText, 'table-2': Table2, table: Table2,
  upload: Upload, file: File, paperclip: File, folder: Folder, calendar: Calendar,
  target: Target, scale: Scale, 'clipboard-check': ClipboardCheck,
  'book-open': BookOpen, database: Database, layers: Layers, sparkles: Sparkles,
} as const;

export function renderWorkspaceOptionIcon(iconName: string, size = 14): ReactNode {
  const Icon = ICON_MAP[iconName.trim().toLowerCase() as keyof typeof ICON_MAP] ?? Puzzle;
  return <Icon size={size} strokeWidth={1.75} />;
}
