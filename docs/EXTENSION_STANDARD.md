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

## 三、官方现成样板（67+ 扩展目录）

官方扩展已按统一目录协议和 `extsdk v0.12` 规范整理完毕，开发自己的扩展时可以直接参考：

- **52+ 款官方代码插件**（10 个 IM/邮件通道 + 11 个知识库/云盘/PM 连接器 + 6 个 Office 预览与工具边车 + 13 个 L2 业务应用 + 4 个协同文档/白板插件 + Tier 1.5 `plugin-tables-pro` + Tier D 运行时）：[`github.com/fdbase/plugins`](https://github.com/fdbase/plugins)（48+ 款）与 [`github.com/fdbase/workspace-suite`](https://github.com/fdbase/workspace-suite)（4 款办公套件）
- **12 套行业业务模板 + 3 套界面主题**：[`github.com/fdbase/templates`](https://github.com/fdbase/templates)
- **商店目录索引与预制组合（Preset）**：[`github.com/fdbase/registry`](https://github.com/fdbase/registry)

底层通信协议和打包细节可参见 [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) 和 [FITOUT_STANDARD.md](FITOUT_STANDARD.md)。

---

## 四、v0.12 现代插件开发底座（百倍提效与零信任隔离）

1. **纯 Apache-2.0 `extsdk v0.12` 工具箱（零 `pgx`、零内部包耦合）**：
   - `extsdk/wireclient`：默认断线指数退避重连、透传 `Frame.Attachments` 与 W3C `traceparent`、内置全部强类型 Host-RPC（`event.emit`、`host.kv.*`、`host.vault.*`、`host.file.*`、`host.llm.invoke`、`host.credential.refresh`、`host.db.*`、`host.ontology.*`、`host.cas.put_stream`）与 `CASClient`。
   - `extsdk/netsec`：支持 `CONNECT` 代理隧道豁免且严格防私网/IMDS/DNS-Rebinding 的 `SafeDialContext`，以及绑定 `FDBaseInternalURL` 源、禁用跨域重定向的 `VFSStreamClient`。
   - `extsdk/connkit`：`singleflight` OAuth2 令牌缓存、自适应租户 QPS 限流与 `Retry-After`、固定快照升序 Keyset 游标引擎（带回看窗口）、TTL + 可写字段 SHA-256 `AntiLoopGuard`（替代永久正文标签）、HITL `ApprovalID` 幂等守卫与流式 CAS 附件上传器。
   - `extsdk/appkit`：面向 L2 业务应用的零 `pgx` 托管数据面——经 Wire v2 `host.db.{query,exec,tx_batch}` 复用宿主 `AppPlanePool`（内核强制 `SET LOCAL ROLE role_app_<slug>` + `ENABLE/FORCE ROW LEVEL SECURITY`），内置声明式 `ontology.yaml` 加载器与 SQL 迁移 RLS 静态门禁。
   - `extsdk/channelkit`：统一 IM 通道 Wire v2 运行时封装（内置 `<=32B` 回调令牌校验与 `netsec` 出网防护）。
2. **Tone IR v2（`tone.blocks/v2`）**：在 14 种原生组件与 9 种图表基础上新增声明式 `data_query`（绑定 `ontology://` 或同源插件路由）与 `action_submit`（绑定 `action://` 或同源插件路由），让业务应用一份 JSON 在 Web、Desktop、iOS、Android 四端原生 60fps 渲染。
3. **Tier 1.8 进程外 Wasm 沙盒（`fdbase-wasm-worker`）**：面向无状态 Webhook 归一化器与轻量适配器，运行于独立降权进程（UID `10002`，绝不进入 UID `10001` 主进程），基于 `wazero`（`CGO_ENABLED=0`）提供 AOT 编译缓存、`<=16 MiB` 线性内存硬顶、`WithCloseOnContextDone` CPU 超时熔断、零环境文件/网络权限，仅通过宿主注入的 `fdbase_netsec.http_request` 严格按 `egressDomains` 出网。
4. **TUF-Lite 离线分级 Ed25519 信任链**：`.fdbpkg` 采用确定性 PAX 归档，强制包含 `package.json`（`{os, arch, entrypoint}`）、扁平 `checksums.json` 与 `signature.ed25519`，支持离线 `root.json`（分离 `tier15-first-party` / `tier2-official` / `vendor` 角色）与 `revocations.json` 秒级吊销，100% 适配内网气隙环境。

---

## 五、一体化 `fdbase ext` 开发者工作流与上架

1. **初始化脚手架**：`fdbase ext init <slug> --kind connector|channel|app|wasm` 一键生成含 `fdbase-extension.json`、`icon.svg`、双语 `README` 与 `main.go`（以及 `app` 类型的 RLS 合规 SQL 迁移）的 Gold 达标目录。
2. **毫秒级本地联调（零 PG / 零 Docker）**：`fdbase ext dev <dir> --cmd "./<bin>"` 启动内存态 Wire v2 UDS/WS Mock 宿主（内置 `host.kv`、临时目录 CAS、RBAC 角色实时切换、模拟 `netsec` 出网白名单、Tone IR 实时预览、`/apps/<slug>` 代理与 `<300ms` 文件热重载）。
3. **统一合规门禁**：`fdbase ext conformance <dir|fdbase-extension.json|file.fdbpkg>` 或 `fdbase-conformance manifest <slug>/fdbase-extension.json`（底层共用单一 Go 引擎 `server/pkg/extconformance`，强制全量插件 `egressDomains` SSRF/IMDS 检查、递归 `x-secret` 硬失败、`icon.svg` XSS/16KiB 检查与 `.fdbpkg` 校验）。
4. **确定性打包、签名与离线验签**：
   - 生成密钥与 TUF-Lite 信任根：`fdbase ext keygen --out-priv signing.key --out-pub signing.pub --tuf-root root.json --revocations revocations.json`
   - 打包并签名：`fdbase ext pack <dir> --out <slug>.fdbpkg --os linux --arch amd64 --entrypoint bin/<slug> --sign-key signing.key --require-signature`（或对既有包补签：`fdbase ext sign <slug>.fdbpkg --sign-key signing.key`）
   - 离线验签：`fdbase ext verify <slug>.fdbpkg --tuf-root root.json --cold-root-pub signing.pub --revocations revocations.json --require-signature`
5. **生成商店注册条目并提 PR**：运行 `fdbase ext registry-sync <dir> --pkg <slug>.fdbpkg --oci <ref> --out entries/plugins/<slug>.json`，向 `fdbase/registry` 提交 PR 合入后，商店列表 `https://fdbase.com/registry/index.json` 与应用商店即自动同步展示。
