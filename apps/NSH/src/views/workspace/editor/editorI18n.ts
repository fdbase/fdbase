/**
 * Local bilingual copy helper for the NSH Document Editor (`PagesView` / `PageEditorCanvas`).
 * Keeps editor copy reactive to app & system locale without touching global `src/lib/i18n` files.
 */
import { resolvedLocale } from "../../../lib/i18n";

export interface EditorCopy {
  untitledDoc: string;
  createDocFailed: string;
  slashHeader: string;
  slashEmpty: string;
  slashHint: string;
  cmdH1: string;
  cmdH1Desc: string;
  cmdH2: string;
  cmdH2Desc: string;
  cmdH3: string;
  cmdH3Desc: string;
  cmdBullet: string;
  cmdBulletDesc: string;
  cmdOrdered: string;
  cmdOrderedDesc: string;
  cmdTask: string;
  cmdTaskDesc: string;
  cmdQuote: string;
  cmdQuoteDesc: string;
  cmdCode: string;
  cmdCodeDesc: string;
  cmdDivider: string;
  cmdDividerDesc: string;
  cmdTable: string;
  cmdTableDesc: string;
  cmdEmbedTable: string;
  cmdEmbedTableDesc: string;
  bubbleBold: string;
  bubbleItalic: string;
  bubbleStrike: string;
  bubbleCode: string;
  bubbleLink: string;
  bubbleUnlink: string;
  bubbleH1: string;
  bubbleH2: string;
  bubbleParagraph: string;
  bubbleLinkPlaceholder: string;
  bubbleLinkApply: string;
  bubbleLinkInvalid: string;
  wikiHeader: string;
  wikiEmpty: string;
  wikiCreatePrefix: string;
  wikiRootFolder: string;
  outlineJumpA11y: string;
  embedsSection: string;
  openEmbedA11y: string;
  pasteUploading: string;
  pasteUploaded: string;
  pasteFailed: string;
  pasteTooLarge: string;
  breadcrumbRoot: string;
  renameDocBtn: string;
  slashPlaceholderHint: string;
}

const ZH_CN: EditorCopy = {
  untitledDoc: "未命名文档",
  createDocFailed: "创建文档失败",
  slashHeader: "插入块",
  slashEmpty: "没有匹配的命令",
  slashHint: "↑↓ 选择 · ↵ 插入 · Esc 关闭",
  cmdH1: "标题 1",
  cmdH1Desc: "大号章节标题",
  cmdH2: "标题 2",
  cmdH2Desc: "中号小节标题",
  cmdH3: "标题 3",
  cmdH3Desc: "三级子标题",
  cmdBullet: "无序列表",
  cmdBulletDesc: "圆点条目列表",
  cmdOrdered: "有序列表",
  cmdOrderedDesc: "数字编号列表",
  cmdTask: "待办清单",
  cmdTaskDesc: "可勾选任务项",
  cmdQuote: "引用块",
  cmdQuoteDesc: "高亮引用摘录",
  cmdCode: "代码块",
  cmdCodeDesc: "等宽语法高亮代码",
  cmdDivider: "分割线",
  cmdDividerDesc: "水平视觉分隔",
  cmdTable: "表格",
  cmdTableDesc: "插入 3×3 Markdown 表格",
  cmdEmbedTable: "嵌入多维表",
  cmdEmbedTableDesc: "插入标准 fdb-embed 多维表块",
  bubbleBold: "加粗",
  bubbleItalic: "斜体",
  bubbleStrike: "删除线",
  bubbleCode: "行内代码",
  bubbleLink: "添加链接",
  bubbleUnlink: "取消链接",
  bubbleH1: "转为标题 1",
  bubbleH2: "转为标题 2",
  bubbleParagraph: "转为正文",
  bubbleLinkPlaceholder: "输入链接地址 (https://...)",
  bubbleLinkApply: "应用",
  bubbleLinkInvalid: "不支持该链接协议",
  wikiHeader: "双链页面",
  wikiEmpty: "当前空间暂无匹配页面",
  wikiCreatePrefix: "插入新双链",
  wikiRootFolder: "根目录",
  outlineJumpA11y: "定位到章节 {text}",
  embedsSection: "嵌入资源",
  openEmbedA11y: "打开嵌入资源 {uri}",
  pasteUploading: "正在上传粘贴的文件…",
  pasteUploaded: "已插入文件「{name}」",
  pasteFailed: "粘贴文件上传失败",
  pasteTooLarge: "文件过大，已跳过：{names}",
  breadcrumbRoot: "知识库",
  renameDocBtn: "重命名",
  slashPlaceholderHint: "开始写作，输入 / 插入块，输入 [[ 引用页面…",
};

const EN: EditorCopy = {
  untitledDoc: "Untitled",
  createDocFailed: "Failed to create document",
  slashHeader: "Insert block",
  slashEmpty: "No matching commands",
  slashHint: "↑↓ Select · ↵ Insert · Esc Close",
  cmdH1: "Heading 1",
  cmdH1Desc: "Large section heading",
  cmdH2: "Heading 2",
  cmdH2Desc: "Medium section heading",
  cmdH3: "Heading 3",
  cmdH3Desc: "Small subsection heading",
  cmdBullet: "Bullet list",
  cmdBulletDesc: "Simple bulleted list",
  cmdOrdered: "Numbered list",
  cmdOrderedDesc: "Ordered numeric list",
  cmdTask: "To-do list",
  cmdTaskDesc: "Checkable task items",
  cmdQuote: "Quote",
  cmdQuoteDesc: "Capture a blockquote",
  cmdCode: "Code block",
  cmdCodeDesc: "Syntax-highlighted code",
  cmdDivider: "Divider",
  cmdDividerDesc: "Horizontal separator",
  cmdTable: "Table",
  cmdTableDesc: "Insert 3×3 Markdown table",
  cmdEmbedTable: "Embed table",
  cmdEmbedTableDesc: "Insert standard fdb-embed block",
  bubbleBold: "Bold",
  bubbleItalic: "Italic",
  bubbleStrike: "Strikethrough",
  bubbleCode: "Inline code",
  bubbleLink: "Add link",
  bubbleUnlink: "Remove link",
  bubbleH1: "Turn into Heading 1",
  bubbleH2: "Turn into Heading 2",
  bubbleParagraph: "Turn into Paragraph",
  bubbleLinkPlaceholder: "Enter URL (https://...)",
  bubbleLinkApply: "Apply",
  bubbleLinkInvalid: "Unsupported link protocol",
  wikiHeader: "Link page",
  wikiEmpty: "No matching pages in space",
  wikiCreatePrefix: "Insert new link",
  wikiRootFolder: "Root",
  outlineJumpA11y: "Jump to heading {text}",
  embedsSection: "Embedded resources",
  openEmbedA11y: "Open embedded resource {uri}",
  pasteUploading: "Uploading pasted file…",
  pasteUploaded: "Inserted \"{name}\"",
  pasteFailed: "Failed to upload pasted file",
  pasteTooLarge: "Skipped oversized file(s): {names}",
  breadcrumbRoot: "Knowledge Base",
  renameDocBtn: "Rename",
  slashPlaceholderHint: "Start writing, type / for commands, or [[ to link a page…",
};

export function editorCopy(): EditorCopy {
  return resolvedLocale() === "en" ? EN : ZH_CN;
}

export function formatEditorText(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(params, k) ? params[k] : `{${k}}`,
  );
}
