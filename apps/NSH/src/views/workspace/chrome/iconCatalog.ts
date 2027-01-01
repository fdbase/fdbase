/**
 * Curated monochrome linear ToneIcon catalog for the Workspace Icon Picker.
 * Organized into 5 semantic categories with bilingual (ZH/EN) search keywords.
 * Zero Emoji, zero raw Unicode glyphs.
 */
import type { ToneIconName } from "../../../ui/ToneIcon";

export type IconCategoryId = "documents" | "data" | "engineering" | "nature" | "markers";

export interface IconCatalogItem {
  id: ToneIconName;
  keywords: string;
}

export interface IconCategory {
  id: IconCategoryId;
  labelZh: string;
  labelEn: string;
  items: readonly IconCatalogItem[];
}

export const ICON_CATALOG: readonly IconCategory[] = [
  {
    id: "documents",
    labelZh: "文档",
    labelEn: "Docs",
    items: [
      { id: "file-text", keywords: "doc page document note article text 文档 页面 笔记 正文" },
      { id: "book-open", keywords: "book wiki handbook guide manual read 知识库 手册 指南 书籍" },
      { id: "file", keywords: "file blank page sheet 文件 空白页" },
      { id: "folder", keywords: "folder directory collection group 目录 文件夹 归档" },
      { id: "inbox", keywords: "inbox tray collect triage 收件箱 收集箱 待整理" },
      { id: "archive", keywords: "archive box storage history 归档 历史 封存" },
      { id: "bookmark", keywords: "bookmark save read later favorite 书签 收藏 标记" },
      { id: "paperclip", keywords: "attachment clip asset file 附件 关联" },
      { id: "message-square", keywords: "chat note comment meeting discuss 讨论 会议 纪要 评论" },
      { id: "image", keywords: "image photo gallery media cover 图片 画廊 封面 素材" },
    ],
  },
  {
    id: "data",
    labelZh: "数据",
    labelEn: "Data",
    items: [
      { id: "table-2", keywords: "table sheet grid spreadsheet database 多维表 表格 数据表" },
      { id: "database", keywords: "database storage pg sql warehouse 数据库 仓库 存储" },
      { id: "layout-dashboard", keywords: "dashboard overview metrics kpi board 仪表盘 看板 概览" },
      { id: "columns", keywords: "columns kanban board view layout 分栏 看板 视图" },
      { id: "layers", keywords: "layers stack architecture schema 层级 架构 模型" },
      { id: "sigma", keywords: "formula math sum metrics analytics 公式 统计 汇总 计算" },
      { id: "calendar", keywords: "calendar schedule date timeline plan 日历 日程 排期 计划" },
      { id: "clock", keywords: "clock time log history schedule 时间 工时 记录 进度" },
      { id: "check-square", keywords: "task todo checklist done okr 任务 清单 待办 检查" },
      { id: "package", keywords: "package release asset inventory 产物 资源 包 清单" },
    ],
  },
  {
    id: "engineering",
    labelZh: "研发",
    labelEn: "Dev",
    items: [
      { id: "code", keywords: "code script snippet dev program 代码 脚本 开发 编程" },
      { id: "terminal", keywords: "terminal cli shell console command 终端 命令行 控制台" },
      { id: "git-branch", keywords: "git branch version pr release 分支 版本 研发 合并" },
      { id: "cpu", keywords: "cpu compute hardware engine ai 算力 芯片 引擎 计算" },
      { id: "workflow", keywords: "workflow pipeline automation flow graph 工作流 流水线 自动化" },
      { id: "blocks", keywords: "blocks plugin module component system 插件 模块 组件 积木" },
      { id: "laptop", keywords: "laptop device local desktop client 设备 本机 桌面端" },
      { id: "sliders-horizontal", keywords: "sliders tuning parameters options 参数 调节 选项 策略" },
      { id: "settings", keywords: "settings config preferences gear 设置 配置 偏好 系统" },
      { id: "brain", keywords: "brain ai memory agent thinking 智能 记忆 模型 思考" },
    ],
  },
  {
    id: "nature",
    labelZh: "自然",
    labelEn: "Nature",
    items: [
      { id: "sun", keywords: "sun day light bright morning 太阳 晴朗 日间 晨光" },
      { id: "moon", keywords: "moon night calm sleep quiet 月亮 夜晚 静谧" },
      { id: "flame", keywords: "flame fire hot trend energy 火焰 热门 活力 重点" },
      { id: "globe", keywords: "globe world web earth network 地球 全球 网络 世界" },
      { id: "compass", keywords: "compass explore roadmap direction 指南针 探索 方向 路线图" },
      { id: "map-pin", keywords: "location map pin place travel 地点 坐标 位置 旅行" },
      { id: "sparkles", keywords: "sparkles magic highlight featured ai 灵感 精选 亮点 星光" },
      { id: "palette", keywords: "palette art design color studio 设计 调色板 美学 创作" },
      { id: "home", keywords: "home space personal life base 主页 空间 生活 基地" },
      { id: "store", keywords: "store market hub catalog shop 商店 市集 中心" },
    ],
  },
  {
    id: "markers",
    labelZh: "标志",
    labelEn: "Marks",
    items: [
      { id: "star", keywords: "star favorite featured top 星星 收藏 精选 标星" },
      { id: "heart", keywords: "heart like love health care 喜欢 收藏 健康 关注" },
      { id: "target", keywords: "target goal okr focus milestone 目标 靶心 聚焦 里程碑" },
      { id: "rocket", keywords: "rocket launch ship growth sprint 发布 启动 冲刺 增长" },
      { id: "lightbulb", keywords: "idea insight tip brainwave 灵感 想法 创意 洞察" },
      { id: "zap", keywords: "zap fast flash shortcut energy 闪电 快速 快捷 效率" },
      { id: "shield", keywords: "shield security guard compliance policy 安全 防护 合规 守卫" },
      { id: "tag", keywords: "tag label category topic 标签 分类 主题" },
      { id: "lock", keywords: "lock private secret vault permission 私密 锁定 权限 加密" },
      { id: "link", keywords: "link chain reference url 链接 引用 关联" },
    ],
  },
] as const;

export const CATALOG_ICON_NAMES: readonly ToneIconName[] = ICON_CATALOG.flatMap((category) =>
  category.items.map((item) => item.id),
);
