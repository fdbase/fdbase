---
description: 外部认证浏览器 MCP 安全契约（SSOT）：20 个语义 @eN 工具与 10/10 读写分级、安全准入护栏、L1 HITL ask_user 接管流与交还前清密码框规范。
---

# FDBase 外部认证浏览器 MCP 安全契约（C14 · SSOT）

> **关联文档**：[CODYNC_INTERACTION_PLAYBOOK.md §7.2](../CODYNC_INTERACTION_PLAYBOOK.md) · [CODYNC_UX_POLISH_TASKS.md C14](../CODYNC_UX_POLISH_TASKS.md) · **本地守卫实现**：`apps/NSH/edge/crates/edge-core/src/browser_guard.rs`

## 1. 架构原则与红线

1. **解耦接入、不捆绑内核**：FDBase 绝不向 `fdbased` 或 NSH 捆绑 ~380 MiB 浏览器引擎，保持单二进制 `fdbased <= 26 MiB` 与零 SQLite 红线；浏览器能力通过受控外部认证 MCP Server 接入。
2. **语义 `@eN` 定位**：所有交互均以可访问性树生成的稳定语义引用（`@e1`、`@e2`、…）为唯一目标句柄，禁止依赖裸屏幕坐标或易漂移 DOM 路径。
3. **默认 Fail-Closed**：未在契约清单注册的工具名、非法 URL Scheme、无鉴权 loopback 调试端口、降级沙盒参数或只读会话下的写工具调用，一律在本地 `browser_guard` 确定性拦截。
4. **复用 L1 HITL 通道**：人类接管（登录、MFA、验证码、支付或二次确认）统一通过 `browser_ask_user` 映射至现有 L1 HITL 审批/决策通道（`WsPermissionRequestParams` / `approvals`），严禁旁路放行或自动代答。

---

## 2. 20 语义 `@eN` 工具清单与 10/10 读写分级

在 Plan 只读规划线程（`BrowserSessionMode::ReadOnlyPlan`）中，**仅保留以下 10 个只读工具**；10 个读写工具由 `browser_guard` 在执行前物理裁剪并确定性拒绝（错误码 `READ_ONLY_MODE_WRITE_BLOCKED`）。

### 2.1 只读工具（10 个 · `ReadOnly`）

| # | 工具名 | 核心参数 | 语义与安全约束 |
| :-: | :--- | :--- | :--- |
| 1 | `browser_navigate` | `url`, `wait_until?` | 导航至目标页；须通过 URL 守卫（禁 `file://`、禁无鉴权 loopback） |
| 2 | `browser_history` | `action: back\|forward\|reload` | 浏览历史只读导航，不修改页面输入状态 |
| 3 | `browser_snapshot` | `interactive_only?`, `max_nodes?` | 生成可访问性树与 `@eN` 语义索引；密码框值强制脱敏为 `••••` |
| 4 | `browser_read` | `ref: @eN`, `max_chars?` | 读取指定 `@eN` 节点或主文可见文本，绝不读取 `type="password"` 明文 |
| 5 | `browser_scroll` | `direction`, `amount?`, `ref?: @eN` | 视口或指定容器滚动 |
| 6 | `browser_wait` | `ref?: @eN`, `text?`, `timeout_ms` | 有界等待元素出现或状态就绪（上限 `30_000 ms`） |
| 7 | `browser_screenshot` | `ref?: @eN`, `full_page?` | 捕获当前视口或 `@eN` 节点图像（敏感输入框需遮罩） |
| 8 | `browser_tabs` | 无 | 只读列举已打开标签页的 `tab_id`、`title`、规范化 `origin` |
| 9 | `browser_downloads_list` | 无 | 只读查看下载队列元数据（文件名、字节数、状态），不触发落盘 |
| 10 | `browser_ask_user` | `reason`, `prompt`, `origin?`, `timeout_secs?` | 暂停自动化并经 L1 HITL 请求人类接管操作（默认 300s 超时回收） |

### 2.2 读写 / 副作用工具（10 个 · `Write`）

| # | 工具名 | 核心参数 | 语义与安全约束 |
| :-: | :--- | :--- | :--- |
| 11 | `browser_click` | `ref: @eN`, `button?` | 点击指定语义节点 |
| 12 | `browser_fill` | `ref: @eN`, `value` | 填充表单字段；禁止未经人类接管直接注入高敏密码字段 |
| 13 | `browser_select` | `ref: @eN`, `value\|label` | 选择下拉框选项 |
| 14 | `browser_type_text` | `ref?: @eN`, `text`, `submit?` | 模拟键入文本与可选回车 |
| 15 | `browser_evaluate` | `expression`, `timeout_ms?` | 受限页面脚本求值（高危，默认须 L1 HITL 审批） |
| 16 | `browser_upload` | `ref: @eN`, `path` | 文件上传；路径必过 `FolderTrustStore` 与敏感路径黑名单 |
| 17 | `browser_downloads_save` | `download_id`, `dest_dir` | 将下载文件落盘至授权目录（禁止路径穿越与覆盖敏感文件） |
| 18 | `browser_dialog` | `action: accept\|dismiss`, `prompt_text?` | 处理浏览器原生 `alert`/`confirm`/`prompt` |
| 19 | `browser_tab_manage` | `action: open\|switch\|focus`, `tab_id?`, `url?` | 新建/切换标签页；`open` 时 `url` 须过同一 URL 守卫 |
| 20 | `browser_close` | `tab_id?` | 关闭指定标签页或当前受管浏览器上下文 |

---

## 3. 安全准入护栏（`browser_guard` 确定性拦截）

所有外部浏览器 MCP 连接配置、启动参数及单次工具调用，必须通过 `edge-core::browser_guard` 四道强校验：

### 3.1 禁止非安全 Scheme（含 `file://`）
- 允许的导航协议：**仅限 `https://`**；若明确开启受控开发开关且存在强鉴权凭据，才允许访问已鉴权本地 `http://127.0.0.1` / `http://localhost` / `http://[::1]`。
- 硬拦截清单（`FORBIDDEN_URL_SCHEME`）：`file://`、`javascript:`、`data:`、`vbscript:`、`chrome://`、`chrome-extension://`、`edge://`、`about:`、`blob:`、`view-source:`、`ftp://`。
- 禁止内嵌 `userinfo`（如 `https://user:pass@host`）与控制字符。

### 3.2 禁止无鉴权 Loopback 调试端口
- 外部浏览器 MCP Server 若绑定于 `127.0.0.1`、`localhost` 或 `[::1]`：
  1. **必须**提供非空、长度 `>= 16` 字节的高熵鉴权令牌（如 `Authorization: Bearer <token>` 或 mTLS 客户端证书），严禁无鉴权明文监听；
  2. **严禁**直连裸露的 Chromium DevTools 调试端口（默认 `9222`/`9223`）或任何无鉴权本地 CDP Socket；
  3. 非 loopback 远端 MCP 端点必须使用 `https://`（TLS），严禁明文 `http://`。

### 3.3 禁止降级浏览器沙盒启动参数
启动或托管外部浏览器进程时，`validate_browser_launch_args` 硬拦截以下危险参数（`UNSAFE_BROWSER_LAUNCH_ARG`）：
- `--no-sandbox`、`--disable-setuid-sandbox`、`--disable-sandbox`
- `--disable-web-security`
- `--allow-file-access-from-files`、`--allow-universal-access-from-files`
- `--remote-allow-origins=*`
- `--remote-debugging-address=0.0.0.0`、`--remote-debugging-address=::`
- 任何未配对鉴权代理的 `--remote-debugging-port`

### 3.4 Plan 只读态隔离
- 当会话处于 `BrowserSessionMode::ReadOnlyPlan` 时，任何对 2.2 节中 10 个写工具的调用在进入 MCP 传输层之前直接拒绝（`READ_ONLY_MODE_WRITE_BLOCKED`），绝不依赖模型提示词约束。

---

## 4. `browser_ask_user` 人类接管与 L1 HITL 映射

当页面触发登录、MFA、CAPTCHA、高风险确认等场景时，Agent 调用 `browser_ask_user`：

1. **L1 HITL 承接**：`browser_guard` 将 `browser_ask_user` 映射为标准 `WsPermissionRequestParams`（`tool_name = "browser_ask_user"`，`risk_level = "high"`），附带规范化 `origin`、脱敏后的 `reason`/`prompt` 与接管超时时间，交由 NSH / Web / iOS 审批卡展示。
2. **禁止自动放行**：`browser_ask_user` 属于人类决策/接管事件，自动审批策略绝不代答。
3. **5 分钟无人看管超时回收**：
   - 默认接管超时为 **300 秒（5 分钟）**（可下调，但上限不得超过 300 秒）；
   - 超时后若人类未显式点击「已完成，交还 Agent」，运行时自动触发回收流程，并强制执行第 5 节的密码框清理与历史重置。

---

## 5. 交还控制权前清理规范（Fail-Closed）

无论是人类主动点击「交还控制权」，还是 5 分钟无人看管触发超时回收，**在控制权重新交回 Agent 之前**，受管浏览器上下文必须同步执行以下清理检查并回传 `HandoverCleanupReport`：

1. **清空全部标准密码框**：将当前文档内所有 `input[type="password"]` 的 `value` 置空并派发 `input`/`change` 事件清除框架内存状态。
2. **递归清空 Open Shadow Root**：深度遍历所有挂载了 `element.shadowRoot`（Open Shadow Root）的宿主节点，递归执行同样的密码框清空。
3. **清空「显示密码」明文切换框**：对当前为 `type="text"` 或无显式 `type` 的输入框，只要其 `name`、`id`、`autocomplete`、`aria-label` 或 `placeholder`（不区分大小写）包含以下敏感特征词之一：
   `password`、`passwd`、`pwd`、`passcode`、`secret`、`otp`、`totp`、`cvv`、`pin`、`token`、`api_key`、`apikey`
   必须同样清空其值，防止用户点击「小眼睛」后把明文密码残留在 DOM 中暴露给下一次 `browser_snapshot` / `browser_read`。
4. **重置 Tab 导航历史**：通过替换/新建干净目标页或清理中间跳转态，确保 `browser_history(back)` 无法退回登录表单、OAuth 回调带码页或中间凭据提交页。
5. **Fail-Closed 拒还红线**：
   - 若清理脚本执行异常、存在任意未能清空的密码框/敏感明文框（`remaining_sensitive_fields > 0`），或 Tab 历史未能完成重置（`history_reset == false`）：
   - **`browser_guard` 必须直接指令关闭该标签页（`CloseTabAndRejectHandover`）并拒绝归还控制权**，绝不允许带着残留凭据把页面交回 Agent。

---

## 6. 审计与验收要点

- [ ] 20 个语义 `@eN` 工具全量注册且 10 只读 / 10 读写无重叠、无遗漏。
- [ ] `file://`、无鉴权 loopback 端点、`--no-sandbox` 与 Plan 只读态写工具 100% 确定性拦截。
- [ ] `browser_ask_user` 完整映射 L1 HITL，超时上限锁定 `<= 300s`。
- [ ] 交还清理覆盖 `input[type="password"]`、Open Shadow Root 与 `password/passwd/pwd` 明文切换框；任意清理失败强制关闭标签页并拒还。
