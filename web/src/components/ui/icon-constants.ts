/* @tone-ui-primitive */

export const TONE_ICON_STROKE = 1.5;

export const TONE_ICON_SIZES = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
  xl: 24,
} as const;

export type ToneIconSize = keyof typeof TONE_ICON_SIZES;
export type ToneIconWeight = "outline" | "duotone" | "filled";

export interface ToneNativeIconEntry {
  web: string;
  sfSymbol: string;
  materialSymbol: string;
}

export const TONE_NATIVE_ICON_MAP = {
  search: { web: "Search", sfSymbol: "magnifyingglass", materialSymbol: "search" },
  bell: { web: "Bell", sfSymbol: "bell", materialSymbol: "notifications" },
  trash: { web: "Trash2", sfSymbol: "trash", materialSymbol: "delete" },
  send: { web: "Send", sfSymbol: "paperplane", materialSymbol: "send" },
  settings: { web: "Settings", sfSymbol: "gearshape", materialSymbol: "settings" },
  refresh: { web: "RefreshCw", sfSymbol: "arrow.clockwise", materialSymbol: "refresh" },
  check: { web: "Check", sfSymbol: "checkmark", materialSymbol: "check" },
  copy: { web: "Copy", sfSymbol: "doc.on.doc", materialSymbol: "content_copy" },
  /** @deprecated Avoid decorative sparkles icons in Tone UI; prefer `cpu` or `layers`. */
  sparkles: { web: "Cpu", sfSymbol: "cpu", materialSymbol: "memory" },
  "sun-moon": { web: "SunMoon", sfSymbol: "circle.lefthalf.filled", materialSymbol: "contrast" },
  lock: { web: "Lock", sfSymbol: "lock", materialSymbol: "lock" },
  menu: { web: "Menu", sfSymbol: "line.3.horizontal", materialSymbol: "menu" },
  heart: { web: "Heart", sfSymbol: "heart", materialSymbol: "favorite" },
  bookmark: { web: "Bookmark", sfSymbol: "bookmark", materialSymbol: "bookmark" },
  folder: { web: "Folder", sfSymbol: "folder", materialSymbol: "folder" },
  terminal: { web: "Terminal", sfSymbol: "terminal", materialSymbol: "terminal" },
  download: { web: "Download", sfSymbol: "arrow.down.to.line", materialSymbol: "download" },
  upload: { web: "Upload", sfSymbol: "arrow.up.to.line", materialSymbol: "upload" },
  eye: { web: "Eye", sfSymbol: "eye", materialSymbol: "visibility" },
  zap: { web: "Zap", sfSymbol: "bolt", materialSymbol: "bolt" },
  shield: { web: "ShieldCheck", sfSymbol: "checkmark.shield", materialSymbol: "verified_user" },
  plus: { web: "Plus", sfSymbol: "plus", materialSymbol: "add" },
  "arrow-right": { web: "ArrowRight", sfSymbol: "arrow.right", materialSymbol: "arrow_forward" },
  layers: { web: "Layers", sfSymbol: "square.3.layers.3d", materialSymbol: "layers" },
  close: { web: "X", sfSymbol: "xmark", materialSymbol: "close" },
  "chevron-down": { web: "ChevronDown", sfSymbol: "chevron.down", materialSymbol: "expand_more" },
  "chevron-right": {
    web: "ChevronRight",
    sfSymbol: "chevron.right",
    materialSymbol: "chevron_right",
  },
  info: { web: "Info", sfSymbol: "info.circle", materialSymbol: "info" },
  warning: {
    web: "AlertTriangle",
    sfSymbol: "exclamationmark.triangle",
    materialSymbol: "warning",
  },
  error: { web: "AlertCircle", sfSymbol: "xmark.circle", materialSymbol: "error" },
  success: { web: "CheckCircle2", sfSymbol: "checkmark.circle", materialSymbol: "check_circle" },
  calendar: { web: "Calendar", sfSymbol: "calendar", materialSymbol: "calendar_today" },
  cpu: { web: "Cpu", sfSymbol: "cpu", materialSymbol: "memory" },
  link: { web: "Link2", sfSymbol: "link", materialSymbol: "link" },
  pause: { web: "Pause", sfSymbol: "pause", materialSymbol: "pause" },
  clock: { web: "Clock", sfSymbol: "clock", materialSymbol: "schedule" },
  sliders: { web: "SlidersHorizontal", sfSymbol: "slider.horizontal.3", materialSymbol: "tune" },
  "arrow-up-right": {
    web: "ArrowUpRight",
    sfSymbol: "arrow.up.right",
    materialSymbol: "north_east",
  },
  "arrow-down-right": {
    web: "ArrowDownRight",
    sfSymbol: "arrow.down.right",
    materialSymbol: "south_east",
  },
  "file-text": { web: "FileText", sfSymbol: "doc.text", materialSymbol: "description" },
  plug: { web: "Plug", sfSymbol: "powerplug", materialSymbol: "extension" },
  "x-circle": { web: "XCircle", sfSymbol: "xmark.circle", materialSymbol: "cancel" },
} as const satisfies Record<string, ToneNativeIconEntry>;

export type ToneNativeIconKey = keyof typeof TONE_NATIVE_ICON_MAP;
