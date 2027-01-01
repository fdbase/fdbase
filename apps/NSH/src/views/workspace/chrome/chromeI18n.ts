/**
 * Bilingual copy helper for Workspace Page Chrome (Cover, Icon, Minimal Top Bar),
 * Block Side Handles / Action Menu, and Notion-style Table View Bar.
 * Kept local to `views/workspace/chrome/` so global `src/lib/i18n` stays untouched.
 */
import { resolvedLocale } from "../../../lib/i18n";

export interface ChromeCopy {
  // Top bar & status
  navigateBack: string;
  navigateForward: string;
  saved: string;
  saving: string;
  unsaved: string;
  lastEditedPrefix: string;
  copyLink: string;
  linkCopied: string;
  copyLinkFailed: string;
  pinPage: string;
  unpinPage: string;
  moreActions: string;
  outlineAndBacklinks: string;
  versionHistory: string;
  duplicate: string;
  randomCover: string;
  exportMarkdown: string;
  rename: string;
  delete: string;
  // Typography & width controls (W13)
  fullWidth: string;
  centeredWidth: string;
  fontSizeLabel: string;
  fontSizeSmall: string;
  fontSizeNormal: string;
  fontSizeLarge: string;
  // Cover & header hover actions
  addIcon: string;
  changeIcon: string;
  addCover: string;
  changeCover: string;
  repositionCover: string;
  repositionDone: string;
  repositionUp: string;
  repositionCenter: string;
  repositionDown: string;
  repositionHint: string;
  removeCover: string;
  // Cover picker
  coverTabGallery: string;
  coverTabGradient: string;
  coverTabCustom: string;
  coverRandomBtn: string;
  coverRemoveBtn: string;
  coverThemeAll: string;
  coverThemeLight: string;
  coverThemeDark: string;
  coverThemeBadgeLight: string;
  coverThemeBadgeDark: string;
  coverThemeBadgeBoth: string;
  coverCropLabel: string;
  coverCropDragHint: string;
  coverUploadLocal: string;
  coverUploadHint: string;
  coverUrlPlaceholder: string;
  coverApplyUrl: string;
  coverInvalidUrl: string;
  coverPresetDusk: string;
  coverPresetMist: string;
  coverPresetArch: string;
  coverPresetSage: string;
  coverPresetFjord: string;
  coverPresetSilk: string;
  gradDusk: string;
  gradMist: string;
  gradSlate: string;
  gradSage: string;
  gradLinen: string;
  gradFjord: string;
  gradClay: string;
  gradInk: string;
  // Icon picker
  iconTabEmoji: string;
  iconTabMono: string;
  iconRandomBtn: string;
  iconRemoveBtn: string;
  iconFilterPlaceholder: string;
  iconCatCommon: string;
  iconCatWork: string;
  iconCatNature: string;
  iconCatSymbols: string;
  // Block side handles & action menu
  blockAddBelow: string;
  blockOpenMenu: string;
  blockTurnInto: string;
  blockParagraph: string;
  blockH1: string;
  blockH2: string;
  blockH3: string;
  blockBullet: string;
  blockOrdered: string;
  blockTask: string;
  blockQuote: string;
  blockCode: string;
  blockDuplicate: string;
  blockMoveUp: string;
  blockMoveDown: string;
  blockDelete: string;
  // Table view bar & gallery
  tableSaveViewA11y: string;
  tableEmptyPreview: string;
}

const ZH_CN: ChromeCopy = {
  navigateBack: "后退",
  navigateForward: "前进",
  saved: "已保存",
  saving: "保存中…",
  unsaved: "• 未保存",
  lastEditedPrefix: "已编辑",
  copyLink: "复制链接",
  linkCopied: "已复制页面链接",
  copyLinkFailed: "复制链接失败",
  pinPage: "加入收藏",
  unpinPage: "取消收藏",
  moreActions: "更多操作",
  outlineAndBacklinks: "大纲与反向链接",
  versionHistory: "版本历史",
  duplicate: "创建副本",
  randomCover: "随机封面",
  exportMarkdown: "导出 Markdown",
  rename: "重命名",
  delete: "删除",
  fullWidth: "宽幅页面",
  centeredWidth: "居中阅读",
  fontSizeLabel: "字号",
  fontSizeSmall: "小",
  fontSizeNormal: "标准",
  fontSizeLarge: "大",
  addIcon: "添加图标",
  changeIcon: "更改图标",
  addCover: "添加封面",
  changeCover: "更改封面",
  repositionCover: "调整位置",
  repositionDone: "完成",
  repositionUp: "上移",
  repositionCenter: "居中",
  repositionDown: "下移",
  repositionHint: "拖动或微调封面焦点位置",
  removeCover: "移除",
  coverTabGallery: "精选画廊",
  coverTabGradient: "克制渐变",
  coverTabCustom: "上传/链接",
  coverRandomBtn: "随机封面",
  coverRemoveBtn: "移除",
  coverThemeAll: "全部",
  coverThemeLight: "浅色推荐",
  coverThemeDark: "深色推荐",
  coverThemeBadgeLight: "浅色",
  coverThemeBadgeDark: "深色",
  coverThemeBadgeBoth: "通用",
  coverCropLabel: "垂直裁剪",
  coverCropDragHint: "上下拖动预览或滑动调节焦点",
  coverUploadLocal: "选择本地图片…",
  coverUploadHint: "支持 JPG、PNG、WebP 或粘贴图片链接",
  coverUrlPlaceholder: "粘贴图片 URL 或本地路径…",
  coverApplyUrl: "应用",
  coverInvalidUrl: "请输入有效的图片地址或本地路径",
  coverPresetDusk: "暮色地平",
  coverPresetMist: "晨雾山岚",
  coverPresetArch: "几何光影",
  coverPresetSage: "静谧鼠尾草",
  coverPresetFjord: "北欧峡湾",
  coverPresetSilk: "丝绸肌理",
  gradDusk: "暖暮",
  gradMist: "清岚",
  gradSlate: "青石",
  gradSage: "松雾",
  gradLinen: "亚麻",
  gradFjord: "深湾",
  gradClay: "陶土",
  gradInk: "墨韵",
  iconTabEmoji: "单色",
  iconTabMono: "单色图标",
  iconRandomBtn: "随机",
  iconRemoveBtn: "移除",
  iconFilterPlaceholder: "搜索图标…",
  iconCatCommon: "常用文档",
  iconCatWork: "项目研发",
  iconCatNature: "自然静物",
  iconCatSymbols: "标记符号",
  blockAddBelow: "在下方插入块",
  blockOpenMenu: "打开块操作菜单",
  blockTurnInto: "转换为",
  blockParagraph: "正文段落",
  blockH1: "标题 1",
  blockH2: "标题 2",
  blockH3: "标题 3",
  blockBullet: "无序列表",
  blockOrdered: "有序列表",
  blockTask: "待办清单",
  blockQuote: "引用块",
  blockCode: "代码块",
  blockDuplicate: "创建块副本",
  blockMoveUp: "上移块",
  blockMoveDown: "下移块",
  blockDelete: "删除块",
  tableSaveViewA11y: "保存当前视图",
  tableEmptyPreview: "点击查看完整内容",
};

const EN: ChromeCopy = {
  navigateBack: "Back",
  navigateForward: "Forward",
  saved: "Saved",
  saving: "Saving…",
  unsaved: "• Unsaved",
  lastEditedPrefix: "Edited",
  copyLink: "Copy link",
  linkCopied: "Page link copied",
  copyLinkFailed: "Failed to copy link",
  pinPage: "Add to favorites",
  unpinPage: "Remove from favorites",
  moreActions: "More actions",
  outlineAndBacklinks: "Outline & backlinks",
  versionHistory: "Version history",
  duplicate: "Duplicate",
  randomCover: "Random cover",
  exportMarkdown: "Export Markdown",
  rename: "Rename",
  delete: "Delete",
  fullWidth: "Full width",
  centeredWidth: "Centered",
  fontSizeLabel: "Font size",
  fontSizeSmall: "Small",
  fontSizeNormal: "Default",
  fontSizeLarge: "Large",
  addIcon: "Add icon",
  changeIcon: "Change icon",
  addCover: "Add cover",
  changeCover: "Change cover",
  repositionCover: "Reposition",
  repositionDone: "Done",
  repositionUp: "Up",
  repositionCenter: "Center",
  repositionDown: "Down",
  repositionHint: "Adjust cover focal position",
  removeCover: "Remove",
  coverTabGallery: "Gallery",
  coverTabGradient: "Gradients",
  coverTabCustom: "Upload / Link",
  coverRandomBtn: "Random cover",
  coverRemoveBtn: "Remove",
  coverThemeAll: "All",
  coverThemeLight: "Light",
  coverThemeDark: "Dark",
  coverThemeBadgeLight: "Light",
  coverThemeBadgeDark: "Dark",
  coverThemeBadgeBoth: "Both",
  coverCropLabel: "Vertical crop",
  coverCropDragHint: "Drag preview vertically or slide to adjust focal point",
  coverUploadLocal: "Choose local image…",
  coverUploadHint: "Supports JPG, PNG, WebP or paste an image URL",
  coverUrlPlaceholder: "Paste image URL or local file path…",
  coverApplyUrl: "Apply",
  coverInvalidUrl: "Enter a valid image URL or local path",
  coverPresetDusk: "Dusk Horizon",
  coverPresetMist: "Morning Mist",
  coverPresetArch: "Architectural",
  coverPresetSage: "Quiet Sage",
  coverPresetFjord: "Nordic Fjord",
  coverPresetSilk: "Warm Silk",
  gradDusk: "Dusk",
  gradMist: "Mist",
  gradSlate: "Slate",
  gradSage: "Sage",
  gradLinen: "Linen",
  gradFjord: "Fjord",
  gradClay: "Clay",
  gradInk: "Ink",
  iconTabEmoji: "Icons",
  iconTabMono: "Monochrome",
  iconRandomBtn: "Random",
  iconRemoveBtn: "Remove",
  iconFilterPlaceholder: "Filter icons…",
  iconCatCommon: "Common",
  iconCatWork: "Workspace",
  iconCatNature: "Calm",
  iconCatSymbols: "Markers",
  blockAddBelow: "Insert block below",
  blockOpenMenu: "Block actions",
  blockTurnInto: "Turn into",
  blockParagraph: "Paragraph",
  blockH1: "Heading 1",
  blockH2: "Heading 2",
  blockH3: "Heading 3",
  blockBullet: "Bullet list",
  blockOrdered: "Numbered list",
  blockTask: "To-do list",
  blockQuote: "Quote",
  blockCode: "Code block",
  blockDuplicate: "Duplicate block",
  blockMoveUp: "Move up",
  blockMoveDown: "Move down",
  blockDelete: "Delete block",
  tableSaveViewA11y: "Save current view",
  tableEmptyPreview: "Open to edit details",
};

export function chromeCopy(): ChromeCopy {
  return resolvedLocale() === "en" ? EN : ZH_CN;
}

/** Formats an ISO timestamp as compact `MM-DD HH:mm` for the quiet 46px top bar. */
export function formatChromeTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Formats the concise single-segment top bar save status (W7):
 * - saving -> `保存中…` / `Saving…`
 * - dirty  -> `• 未保存` / `• Unsaved`
 * - saved  -> `已编辑 MM-DD HH:mm` (or `已保存` when no valid timestamp)
 * - unset  -> `已编辑 MM-DD HH:mm` (or empty string when no valid timestamp)
 */
export function formatChromeSaveStatus(
  saveStatus: "saved" | "dirty" | "saving" | undefined,
  updatedAt: string | null | undefined,
): string {
  const copy = chromeCopy();
  if (saveStatus === "saving") return copy.saving;
  if (saveStatus === "dirty") return copy.unsaved;
  const formatted = formatChromeTimestamp(updatedAt);
  if (saveStatus === "saved") {
    return formatted ? `${copy.lastEditedPrefix} ${formatted}` : copy.saved;
  }
  return formatted ? `${copy.lastEditedPrefix} ${formatted}` : "";
}
