# FDBase 扩展开发规范（Extension Standard v1）

> **一句话定位**：本规范定义 FDBase 生态（`github.com/fdbase` 与第三方开发者）中**插件、行业模板、界面主题**的统一项目结构、设计与安全约定、图标与文案规范，以及从 GitHub 仓库自动同步到应用商店（`https://fdbase.com/extensions`）的完整契约。
>
> 底层运行时协议与安全微核细则另见 [ADR-0005](adr/ADR-0005-four-species-extensibility-and-repo-topology.md)、[PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) 与 [FITOUT_STANDARD.md](FITOUT_STANDARD.md)。

---

## 一、适合做什么样的扩展

FDBase 应用商店面向真实业务用户（团队负责人、运营、销售、顾问与 IT 管理员），鼓励围绕具体业务场景构建清晰、独立、开箱即用的扩展。

### 1.1 四大核心品类

| 品类 | `species` | 解决什么问题 | 典型例子 |
| :--- | :--- | :--- | :--- |
| **常用工具连接器** | `plugin` (`category: "connector"`) | 把企业现有知识库、网盘、ERP、CRM 的数据与权限安全同步进 FDBase，或将审批后的结果可靠写回 | 飞书文档、Notion、Confluence、金蝶、用友、SAP、Jira |
| **聊天与审批通道** | `plugin` (`category: "channel"`) | 让员工在每天用的聊天软件里直接找 AI 查数、收提醒、点卡片审批 | 钉钉、微信、Slack、Microsoft Teams、Telegram、Discord、WhatsApp |
| **零代码行业模板** | `template` | 沉淀某个具体行业的表结构、流转规则、界面视图与 AI 助手操作规范，装上就能用 | 外贸报价与单证、销售商机管理、外贸业务数据模板、售后工单、工厂巡检 |
| **界面与白标主题** | `theme` | 纯声明式色彩与品牌令牌，改变界面氛围或作为企业换标底色，零脚本零风险 | 浅色主题、深色主题、企业冷灰主题 |

### 1.2 设计与安全约定

1. **单一职责（一物一插件）**：每个第三方平台或业务能力对应一个独立扩展（例如钉钉、Slack 各自独立），方便用户按需启用与单独升级。
2. **最小权限与安全边界**：仅声明实际需要访问的外联域名，密钥通过 `x-secret: true` 交由基座统一加密托管，遵循基座的权限过滤与审批机制；模板与主题保持纯声明式配置，不含可执行脚本。
3. **完整的商店展示信息**：每个上架扩展随仓附带应用图标 `icon.svg`、面向使用者的 `README.md`（推荐附 `README.zh-CN.md`）以及简明清晰的名称与简介。

---

## 二、标准 GitHub 项目结构（类似 Agent Skills）

无论你是**单仓单扩展**（推荐第三方开发者），还是**官方合集仓里的子目录**（如 `fdbase/plugins/<slug>`、`fdbase/templates/templates/<slug>`），**每个扩展目录必须严格遵循同一套自包含结构**：

```text
<slug>/                          # 独立 GitHub 仓库根目录，或合集仓一级子目录
├── fdbase-extension.json        # 【必填*】元数据清单（名称、人话简介、版本、配置项、联网权限）
├── icon.svg                     # 【必填】正方形应用图标（安全静态 SVG，商店直接展示）
├── README.md                    # 【必填】英文用户使用说明（同步渲染到官网详情页）
├── README.zh-CN.md              # 【推荐/官方必填】中文用户使用说明（官网切换中文时自动展示）
├── screenshots/                 # 【可选】最多 3 张真实运行截图（.webp / .png，≤ 500 KB/张）
└── ...                          # 扩展实现本体（按品类三选一）：
                                 #   · 插件（plugin）：Go / Rust / Node 源码与测试
                                 #   · 模板（template）：fitout.json / tables/ / workflows/ / tone-blocks.json / SKILL.md
                                 #   · 主题（theme）：theme.json（*注：主题用 theme.json 作为元数据清单）
```

### 2.1 `icon.svg` 图标规范（应用商店统一质感）

- **尺寸与画布**：必须为正方形 `viewBox`（推荐 `viewBox="0 0 48 48"` 或 `0 0 64 64`），自带 48×48 圆角背景底板（`rx="11"`），保证在浅色与深色模式下都清晰、对齐、有完整 App Icon 质感。
- **体积上限**：`<= 16 KiB`，纯 UTF-8 文本 SVG。
- **安全红线（CI 强制拦截）**：严禁包含 `<script>`、`<foreignObject>`、任何 `on*=` 事件属性、`javascript:` URI、或外部 `<image href="http...">` 引用。

### 2.2 双层文案规范

商店里的文字面向实际使用者，底层工程实现细节留在代码注释或单独的 `DEVELOPMENT.md` 中即可：

1. **清单里的 `name` 与 `description`（列表卡片用）**
   - 必须提供 `en` 与 `zh-CN` 双语。
   - `name`：直接写产品或业务名称（如 `钉钉` / `DingTalk`、`飞书文档` / `Feishu Docs`、`外贸报价与单证` / `Trade Quotes`）。
   - `description`：**一句话讲清能干什么**（中文建议 `<= 36 字`，英文建议 `<= 90 字符`），避免使用内部协议术语（如 `Tier C`、`ext/wire v2`、`Reverse WebSocket`、`OKLCH`、`RFC 7396`、`L1 Tone IR` 等）。
2. **`README.md` 与 `README.zh-CN.md`（详情页说明书，同步到官网）**
   - 推荐采用简洁的 3 段结构，直奔主题：
     ```markdown
     # <应用名称>

     <一句话说明它帮你解决什么问题。>

     ## 能做什么
     - <具体使用场景 1>
     - <具体使用场景 2>
     - <具体使用场景 3>

     ## 怎么启用与配置
     1. <第一步：在外部平台获取什么凭据 / 或在 FDBase 中开启>
     2. <第二步：在 FDBase 后台填入什么配置>
     3. <第三步：验证生效方式>

     ## 权限与联网说明
     - **联网范围**：<不联网 / 仅连接哪些官方域名>
     - **数据安全**：<密钥托管方式、权限继承或审批说明>
     ```

---

## 三、官方打样仓库（直接参考）

官方所有 16 个扩展均已 100% 按本标准整理并受 CI 门禁守护，开发者可直接照抄：

- **代码插件样板（10 个）**：[`github.com/fdbase/plugins`](https://github.com/fdbase/plugins)（含 7 个独立聊天通道 + 3 个知识库连接器，全部带 `icon.svg` + `README.md` + `README.zh-CN.md` + 人话清单）
- **零代码模板与主题样板（6 个）**：[`github.com/fdbase/templates`](https://github.com/fdbase/templates)（含 3 套行业模板 + 3 套界面主题，零可执行代码，全配 `icon.svg` + 中英 `README`）
- **官方应用商店索引**：[`github.com/fdbase/registry`](https://github.com/fdbase/registry)

---

## 四、从开发到自动上架官网的 4 步流程

1. **按标准建目录**：参照上述结构补齐清单、`icon.svg`、`README.md`（及可选 `README.zh-CN.md`）与实现代码/配置。
2. **本地一键自检**：
   - 插件运行 `fdbase-conformance manifest <slug>/fdbase-extension.json`（及插件仓 `python3 scripts/validate_manifests.py`）。
   - 模板/主题运行 `python3 scripts/validate_templates.py --check`。
3. **发布版本制品**：在你的 GitHub Release 发布对应 `.fdbpkg` 安装包并记录 `sha256` 与 `sizeBytes`。
4. **提交 PR 到 `fdbase/registry`**：新增 `entries/<species>s/<slug>.json`。CI 自动校验 Schema、安全白名单与制品哈希；合入后自动发布签名索引至 `https://fdbase.com/registry/index.json`，官网 `fdbase.com/extensions` 与客户端内应用商店同步展示图标、一句话简介与完整 README 详情页。
