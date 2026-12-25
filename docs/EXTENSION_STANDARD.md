# FDBase 扩展开发说明

这篇文档写给想给 FDBase 做扩展的开发者（也包括我们自己维护官方扩展时照着做）。

只要按下面的目录结构放好文件，你的插件、业务模板或界面主题就能直接被系统识别，图标和说明文档也会自动同步到官网应用商店（`https://fdbase.com/extensions`）。

---

## 一、FDBase 支持哪几种扩展？

| 类型 | 对应目录 / 标识 | 用来做什么 | 例子 |
| :--- | :--- | :--- | :--- |
| **工具连接器** | `plugin` (`connector`) | 把公司现有的文档、网盘、CRM、ERP 数据同步进 FDBase，或把审批通过的结果写回去 | 飞书文档、Notion、Confluence、金蝶、Jira |
| **聊天与审批通道** | `plugin` (`channel`) | 让团队直接在常用的聊天软件里 @AI 查数据、收提醒、点卡片审批 | 钉钉、微信、Slack、Teams、Telegram、Discord、WhatsApp |
| **行业业务模板** | `template` | 一套配好的表格、流程、页面视图和 AI 使用说明，装上就能直接用，不含代码 | 外贸报价与单证、销售客户管理、外贸订单模板 |
| **界面主题** | `theme` | 一套配色和品牌外观配置，用来换皮肤或企业换标，不含脚本 | 浅色主题、深色主题、企业冷灰主题 |

### 几个基本约定

1. **一个工具做一个独立插件**：比如钉钉做一个，Slack 做一个，方便用户只装自己用得上的，升级也互不影响。
2. **联网和权限尽量透明**：插件需要访问哪些外部域名，就在配置里如实写出来；用户的密钥或 Token 标明为敏感项，由 FDBase 统一加密保存；模板和主题只放配置，不放可执行代码。
3. **带上图标和说明书**：每个扩展都附带一个正方形图标和一份面向普通用户的 `README`，这样上架到商店时，用户一眼就能看懂它是干什么的、怎么配。

---

## 二、标准目录结构

不管是**一个 GitHub 仓库放一个扩展**（第三方推荐这样建），还是**一个仓库里按子目录放多个扩展**（比如官方的 `fdbase/plugins` 和 `fdbase/templates`），每个扩展的目录都长这样：

```text
<slug>/                          # 扩展目录（或独立仓库根目录）
├── fdbase-extension.json        # 必填*：扩展的基本信息（名称、简介、版本、配置项、联网域名）
├── icon.svg                     # 必填：正方形应用图标（纯静态 SVG，直接显示在商店里）
├── README.md                    # 必填：英文使用说明（会自动显示在官网详情页）
├── README.zh-CN.md              # 推荐：中文使用说明（官网切到中文时显示）
├── screenshots/                 # 可选：最多 3 张截图（.webp 或 .png，每张 ≤ 500 KB）
└── ...                          # 扩展本身的文件：
                                 #   · 插件：Go / Rust / Node 等代码与测试
                                 #   · 模板：fitout.json、tables/、workflows/、tone-blocks.json、SKILL.md
                                 #   · 主题：theme.json（*主题直接用 theme.json，不需要 fdbase-extension.json）
```

### 1. 图标怎么画（`icon.svg`）

- 用正方形画布（推荐 `viewBox="0 0 48 48"`），带圆角背景底板（`rx="11"`），保证在浅色和深色界面里都清楚整齐。
- 文件不超过 `16 KiB`，纯静态 SVG。
- 不要在 SVG 里写 `<script>`、`<foreignObject>`、`on*=` 事件、`javascript:` 链接或外网图片链接，校验脚本会自动拦截。

### 2. 名称、简介和 README 怎么写

商店里的文字是给用产品的人看的，正常说话就行，不用堆技术名词。开发细节可以另建 `DEVELOPMENT.md` 或写在代码注释里。

- **`name`（名称）**：直接写产品名或业务名，中英文都要有（比如 `钉钉` / `DingTalk`、`外贸报价与单证` / `Trade Quotes`）。
- **`description`（一句话简介）**：显示在商店列表卡片上。中文控制在 36 字以内，英文控制在 90 字符以内，说清楚装了能干嘛就行。
- **`README.md` / `README.zh-CN.md`（详情页说明）**：直接按下面 3 段写，干净利落：

```markdown
# <名称>

<一句话说清楚它帮你解决什么问题。>

## 能做什么
- <使用场景 1>
- <使用场景 2>
- <使用场景 3>

## 怎么启用与配置
1. <第一步：在外部平台拿什么凭据，或在 FDBase 里点哪里开启>
2. <第二步：在 FDBase 后台填什么配置>
3. <第三步：怎么确认已经通了>

## 权限与联网说明
- **联网范围**：<完全本地不联网 / 只连接哪几个官方域名>
- **数据安全**：<密钥保存方式、权限或审批说明>
```

---

## 三、官方现成样板

官方现有的 16 个扩展都已经按这套结构整理好，开发自己的扩展时可以直接照着抄：

- **10 个插件**（7 个聊天通道 + 3 个文档连接器）：[`github.com/fdbase/plugins`](https://github.com/fdbase/plugins)
- **3 套业务模板 + 3 套界面主题**：[`github.com/fdbase/templates`](https://github.com/fdbase/templates)
- **商店目录索引**：[`github.com/fdbase/registry`](https://github.com/fdbase/registry)

底层通信协议和打包细节如果你开发代码插件时会用到，可以看 [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) 和 [FITOUT_STANDARD.md](FITOUT_STANDARD.md)。

---

## 四、怎么发布并上架到官网商店

1. **建好目录**：按上面的结构放好配置文件、`icon.svg`、`README.md`（以及可选的 `README.zh-CN.md`）和代码/模板文件。
2. **本地跑一遍检查**：
   - 插件：跑 `python3 scripts/validate_manifests.py`（官方仓）或 `fdbase-conformance manifest <slug>/fdbase-extension.json`。
   - 模板 / 主题：跑 `python3 scripts/validate_templates.py --check`。
3. **打包发 Release**：打成 `.fdbpkg` 安装包传到你的 GitHub Release，记下文件的 `sha256` 和文件大小（字节数）。
4. **给 `fdbase/registry` 提一个 PR**：在 `entries/<类型>/<slug>.json` 里加上你的扩展信息。检查通过合入后，商店列表 `https://fdbase.com/registry/index.json` 会自动更新，官网和客户端应用商店就会直接展示你的图标、简介和完整说明。
