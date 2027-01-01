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
  cmdCallout: string;
  cmdCalloutDesc: string;
  cmdToggle: string;
  cmdToggleDesc: string;
  cmdMath: string;
  cmdMathDesc: string;
  cmdMermaid: string;
  cmdMermaidDesc: string;
  cmdEmbedLive: string;
  cmdEmbedLiveDesc: string;
  blockCallout: string;
  blockToggle: string;
  blockDragHint: string;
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
  bubbleAskAi: string;
  aiActionPolish: string;
  aiActionShorten: string;
  aiActionExpand: string;
  aiActionTranslate: string;
  aiActionExtractTasks: string;
  aiGenerating: string;
  aiFailed: string;
  aiReplace: string;
  aiInsertBelow: string;
  aiDiscard: string;
  aiOriginalLabel: string;
  aiSuggestedLabel: string;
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
  // W4 EmptyPageStarter
  starterPrompt: string;
  starterTable: string;
  starterUpload: string;
  starterTemplate: string;
  starterTemplatesHeading: string;
  starterTemplateMeeting: string;
  starterTemplatePrd: string;
  starterTemplateWeekly: string;
  tplMeetingTitle: string;
  tplMeetingDesc: string;
  tplSpecTitle: string;
  tplSpecDesc: string;
  tplWeeklyTitle: string;
  tplWeeklyDesc: string;
  // W17 ImageLightboxModal
  imageLightboxTitle: string;
  imageAlignLabel: string;
  imageAlignLeft: string;
  imageAlignCenter: string;
  imageAlignRight: string;
  imageWidthLabel: string;
  imageCaptionLabel: string;
  imageCaptionPlaceholder: string;
  imageZoomIn: string;
  imageZoomOut: string;
  imageZoomReset: string;
  imageApply: string;
  imageCancel: string;
  // W18 PageVersionHistoryModal
  versionHistoryTitle: string;
  versionHistoryLoading: string;
  versionHistoryEmpty: string;
  versionHistoryError: string;
  versionHistoryRetry: string;
  versionHistoryRestore: string;
  versionHistoryRestoring: string;
  versionHistoryDiffSubtitle: string;
  versionHistorySplit: string;
  versionHistoryUnified: string;
  versionHistoryChars: string;
  versionHistorySelectHint: string;
  // W25/W26 EmbedNodeView
  embedOpenFull: string;
  embedTableSearchPlaceholder: string;
  embedTableNoMatches: string;
  embedTableEmpty: string;
  embedTableRowsCount: string;
  embedFileOriginal: string;
  embedFileRefinery: string;
  embedFileNoSummary: string;
  embedFileNoPreview: string;
  embedLockedPluginTitle: string;
  embedLockedPluginDesc: string;
  embedLockedUnauthTitle: string;
  embedLockedUnauthDesc: string;
  embedEnablePlugin: string;
  embedCalendarUpcoming: string;
  embedCalendarLive: string;
  embedCalendarEnded: string;
  embedMeetingSummary: string;
  embedActionItems: string;
  embedUnsupported: string;
}

const ZH_CN: EditorCopy = {
  untitledDoc: "未命名文档",
  createDocFailed: "创建文档失败",
  slashHeader: "插入块",
  slashEmpty: "没有匹配的命令",
  slashHint: "选择 · 回车插入 · Esc 关闭",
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
  cmdCallout: "提示框",
  cmdCalloutDesc: "强调提醒、说明或注意事项",
  cmdToggle: "折叠块",
  cmdToggleDesc: "可展开与收起的详情内容",
  cmdMath: "数学公式",
  cmdMathDesc: "块级 LaTeX 公式（行内支持 $...$）",
  cmdMermaid: "Mermaid 流程图",
  cmdMermaidDesc: "绘制流程图、时序图与状态图",
  cmdEmbedLive: "实时嵌入卡片",
  cmdEmbedLiveDesc: "嵌入多维表、文件或日程活卡片",
  blockCallout: "提示框",
  blockToggle: "折叠块",
  blockDragHint: "拖动排序，点击打开菜单",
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
  bubbleAskAi: "问 AI",
  aiActionPolish: "润色",
  aiActionShorten: "精简",
  aiActionExpand: "扩写",
  aiActionTranslate: "翻译",
  aiActionExtractTasks: "提待办",
  aiGenerating: "正在生成…",
  aiFailed: "AI 生成失败，请稍后重试",
  aiReplace: "替换",
  aiInsertBelow: "插入下方",
  aiDiscard: "放弃",
  aiOriginalLabel: "原文",
  aiSuggestedLabel: "建议",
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
  starterPrompt: "直接写作，或转换为",
  starterTable: "多维表格",
  starterUpload: "上传文件",
  starterTemplate: "套用模板",
  starterTemplatesHeading: "选择一个起步模板",
  starterTemplateMeeting: "会议纪要模板",
  starterTemplatePrd: "需求文档模板",
  starterTemplateWeekly: "周报模板",
  tplMeetingTitle: "会议纪要",
  tplMeetingDesc: "参会人、议程讨论、核心结论与跟进待办",
  tplSpecTitle: "项目规格",
  tplSpecDesc: "背景目标、方案边界、里程碑与风险清单",
  tplWeeklyTitle: "周报复盘",
  tplWeeklyDesc: "本周进展、关键指标、阻塞问题与下周计划",
  imageLightboxTitle: "图片预览与排版",
  imageAlignLabel: "对齐",
  imageAlignLeft: "左对齐",
  imageAlignCenter: "居中",
  imageAlignRight: "右对齐",
  imageWidthLabel: "宽度",
  imageCaptionLabel: "图注",
  imageCaptionPlaceholder: "输入图片说明…",
  imageZoomIn: "放大",
  imageZoomOut: "缩小",
  imageZoomReset: "还原缩放",
  imageApply: "应用排版",
  imageCancel: "取消",
  versionHistoryTitle: "版本历史",
  versionHistoryLoading: "正在加载历史版本…",
  versionHistoryEmpty: "暂无历史快照，编辑并保存文档后将自动留存版本。",
  versionHistoryError: "加载版本历史失败",
  versionHistoryRetry: "重试",
  versionHistoryRestore: "恢复此版本",
  versionHistoryRestoring: "恢复中…",
  versionHistoryDiffSubtitle: "对比当前正文与所选快照",
  versionHistorySplit: "分栏对比",
  versionHistoryUnified: "合并对比",
  versionHistoryChars: "{count} 字",
  versionHistorySelectHint: "选择左侧版本查看变更对比",
  embedOpenFull: "打开完整视图",
  embedTableSearchPlaceholder: "快速筛选记录…",
  embedTableNoMatches: "未找到匹配的记录",
  embedTableEmpty: "暂无记录",
  embedTableRowsCount: "{count} 条",
  embedFileOriginal: "原件预览",
  embedFileRefinery: "Refinery 摘要",
  embedFileNoSummary: "暂未生成 Refinery 结构化摘要",
  embedFileNoPreview: "点击右上角打开原件查看完整内容",
  embedLockedPluginTitle: "相关子插件已停用",
  embedLockedPluginDesc: "启用该知识子插件后即可在此内联交互，原数据已安全保留。",
  embedLockedUnauthTitle: "无权访问此嵌入资源",
  embedLockedUnauthDesc: "当前账号缺少查看权限，请联系空间管理员授权。",
  embedEnablePlugin: "启用插件",
  embedCalendarUpcoming: "即将开始",
  embedCalendarLive: "进行中",
  embedCalendarEnded: "已结束",
  embedMeetingSummary: "会议要点",
  embedActionItems: "行动项",
  embedUnsupported: "未识别的嵌入卡片类型",
};

const EN: EditorCopy = {
  untitledDoc: "Untitled",
  createDocFailed: "Failed to create document",
  slashHeader: "Insert block",
  slashEmpty: "No matching commands",
  slashHint: "Select · Enter to insert · Esc to close",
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
  cmdEmbedTableDesc: "Insert standard fdb-embed table block",
  cmdCallout: "Callout",
  cmdCalloutDesc: "Highlight a note, tip, or warning",
  cmdToggle: "Toggle block",
  cmdToggleDesc: "Collapsible details section",
  cmdMath: "Math equation",
  cmdMathDesc: "Display LaTeX block (inline $...$ supported)",
  cmdMermaid: "Mermaid diagram",
  cmdMermaidDesc: "Flowchart, sequence, or state diagram",
  cmdEmbedLive: "Live embed",
  cmdEmbedLiveDesc: "Embed interactive table, file, or meeting card",
  blockCallout: "Callout",
  blockToggle: "Toggle",
  blockDragHint: "Drag to reorder, click to open menu",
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
  bubbleAskAi: "Ask AI",
  aiActionPolish: "Polish",
  aiActionShorten: "Shorten",
  aiActionExpand: "Expand",
  aiActionTranslate: "Translate",
  aiActionExtractTasks: "Extract tasks",
  aiGenerating: "Generating…",
  aiFailed: "AI request failed. Please try again.",
  aiReplace: "Replace",
  aiInsertBelow: "Insert below",
  aiDiscard: "Discard",
  aiOriginalLabel: "Original",
  aiSuggestedLabel: "Suggested",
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
  starterPrompt: "Start writing, or start with",
  starterTable: "Database table",
  starterUpload: "Upload file",
  starterTemplate: "Use template",
  starterTemplatesHeading: "Choose a starter template",
  starterTemplateMeeting: "Meeting notes",
  starterTemplatePrd: "PRD template",
  starterTemplateWeekly: "Weekly update",
  tplMeetingTitle: "Meeting notes",
  tplMeetingDesc: "Attendees, agenda, decisions, and action items",
  tplSpecTitle: "Project spec",
  tplSpecDesc: "Context, goals, architecture, milestones, and risks",
  tplWeeklyTitle: "Weekly review",
  tplWeeklyDesc: "Wins, key metrics, blockers, and next week plan",
  imageLightboxTitle: "Image preview & layout",
  imageAlignLabel: "Align",
  imageAlignLeft: "Left",
  imageAlignCenter: "Center",
  imageAlignRight: "Right",
  imageWidthLabel: "Width",
  imageCaptionLabel: "Caption",
  imageCaptionPlaceholder: "Add an image caption…",
  imageZoomIn: "Zoom in",
  imageZoomOut: "Zoom out",
  imageZoomReset: "Reset zoom",
  imageApply: "Apply layout",
  imageCancel: "Cancel",
  versionHistoryTitle: "Version history",
  versionHistoryLoading: "Loading versions…",
  versionHistoryEmpty: "No snapshots yet. Versions are saved automatically as you edit.",
  versionHistoryError: "Failed to load version history",
  versionHistoryRetry: "Retry",
  versionHistoryRestore: "Restore this version",
  versionHistoryRestoring: "Restoring…",
  versionHistoryDiffSubtitle: "Comparing current content with selected snapshot",
  versionHistorySplit: "Split",
  versionHistoryUnified: "Unified",
  versionHistoryChars: "{count} chars",
  versionHistorySelectHint: "Select a version on the left to preview changes",
  embedOpenFull: "Open full view",
  embedTableSearchPlaceholder: "Filter rows…",
  embedTableNoMatches: "No matching records",
  embedTableEmpty: "No records yet",
  embedTableRowsCount: "{count} rows",
  embedFileOriginal: "Original preview",
  embedFileRefinery: "Refinery summary",
  embedFileNoSummary: "Refinery structured summary is not available yet",
  embedFileNoPreview: "Open the original file to view full content",
  embedLockedPluginTitle: "Plugin disabled",
  embedLockedPluginDesc: "Enable this knowledge plugin to interact inline. Your data remains safe.",
  embedLockedUnauthTitle: "Access restricted",
  embedLockedUnauthDesc: "Your account does not have permission to view this embedded resource.",
  embedEnablePlugin: "Enable plugin",
  embedCalendarUpcoming: "Upcoming",
  embedCalendarLive: "Live",
  embedCalendarEnded: "Ended",
  embedMeetingSummary: "Highlights",
  embedActionItems: "Action items",
  embedUnsupported: "Unsupported embed card",
};

export function editorCopy(): EditorCopy {
  return resolvedLocale() === "en" ? EN : ZH_CN;
}

export function formatEditorText(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(params, k) ? params[k] : `{${k}}`,
  );
}
