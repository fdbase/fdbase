---
description: 实例级远程连接中枢（core.connect）、可卸载官方云连接插件、沙漏双协议（Noise_IK/AES-256-GCM + WS Binary Relay Wire v1）与社区可插拔连接驱动架构；设计或实现远程连接、中继、配对授权、OIDC 统一账号衔接或连接插件前必读。
---

# ADR-0009: 远程连接中枢（`core.connect`）、可卸载官方连接插件与连接层插件化

- **状态**：Proposed（已结合跨行业调研与仓内实码红队审校完成 v2 修订）
- **日期**：2027-01-02
- **适用范围**：`server/crates/{fdbase-core,fdbase-ext,fdbase-connect-proto,fdbase-server}`、`server/bins/fdbase-relay`、`plugins/`、`apps/{NSH,ios,web}/`、`docs/contracts/`
- **关联文档**：[DECISIONS.md](../DECISIONS.md)（`#24`）· [ADR-0002 插件宪法](0002-unified-workspace-and-plugin-constitution.md) · [ADR-0008 两层父子插件](0008-unified-agent-hub-and-parent-child-plugins.md) · [CODYNC_INTERACTION_PLAYBOOK.md](../CODYNC_INTERACTION_PLAYBOOK.md)

---

## 1. 背景与第一性原理

FDBase 是**开源、本地优先（Local-first）且允许完全自托管**的 AI 协作底座。远程连接必须同时平衡三组张力：

1. **开箱即用 vs 自托管主权**：新用户期望装完桌面端后 5 分钟内用手机扫码即可外网连回家里/办公室实例（免公网 IP、免域名反代、免装 VPN）；开源极客与企业内网用户则要求安装即静默、零厂商锁定、可彻底卸载官方外连并切换自建中继或第三方隧道。
2. **服务端连接彻底插件化 vs 客户端平台约束**：服务端（`fdbased`）可挂载任意社区连接插件，但 iOS（App Store 审核约束）与浏览器 Web 端无法动态加载第三方原生网络协议驱动，且浏览器存在 Mixed Content、PNA/LNA 与 WebCrypto 算法约束。
3. **统一邮箱账号与社区沉淀 vs 本机零信任边界**：官方提供邮箱 OIDC 登录能打通「开箱即用远程连接 + 设备通讯录 + 社区论坛 SSO」并防免费中继滥用，但官方服务器、论坛系统与第三方插件均不可拥有解密权限或越权授权能力。

### 六条架构铁律

1. **窄腰不变、通路自由**：主机身份、PG17 设备公钥表、端到端加密（E2EE）通道、QR/6 位 SAS 审批与权限作用域判定归 **L1 `core.connect` 不可卸载内核**；外网发现、隧道、中继、邮箱通讯录归 **L2 可独立开关与卸载的子插件**。
2. **本机永远是授权唯一权威**：中继、官方云与第三方连接插件只充当「通讯录、门铃与密文管道」，**只能缩短或吊销授权，永远不能新增设备或解密数据**；`FullRevoke` 必须由 Host 本地 L1 独立断流，不依赖外部配合。
3. **人登录账号，机器只认主（Claim）**：邮箱/OIDC 账号归个人端（iOS / NSH / Web / 社区论坛）；`fdbased` 本机仅保存自有身份私钥与受限认主凭据，**绝不保存用户邮箱密码或主账号 Session**。
4. **直连优先、盲中继兜底与路径透明**：Native 端走 4 档 1.5s 并行竞速（Tailscale > 过滤容器网桥后的 LAN/mDNS > Direct WSS > Relay），HTTPS Web 端走 2 档（CA 可信 Direct WSS > Relay）；全端明示当前路径，**绝不静默降级限速**。
5. **严守仓级 6 条底线**：保持纯 Rust 单二进制（`fdbased <= 26 MiB`）、PG17 唯一数据真源（零 SQLite、零 `aws-lc-rs`）、零前端 Wasm、三端密码学行为由共享黄金向量锁死。
6. **安装即休眠（Dormant-by-Default）与零强绑**：全新安装且未主动登录 `connect.cloud` 前，必须保持 **0 DNS 查询、0 出站连接、0 遥测**；支持进程级 `FDBASE_OFFLINE_ONLY=1`（Air-Gap）硬锁；**绝不因本地或自建功能索要邮箱**，卸载 `connect.cloud` 后 UI 入口与横幅彻底归零。

---

## 2. 实例级两层父子插件模型（`core.connect`）

现有两棵父子插件树（`core.workspace`、`core.agent`）属于 **Space 级业务能力**（左侧主导航）；远程连接属于 **Instance / Host 级基础设施能力**（针对整台 `fdbased` 生效）：

- **UI 归属**：统一收敛在 **「设置 → 远程连接」**，绝不在左侧主导航增设第三个业务容器，守住 [ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md) 的双父容器极简心智。
- **级联模型**：沿用严格两层（`depth <= 2`）与 `effective_enabled = parent.enabled && child.enabled`。关闭父开关 `core.connect` 时，所有子驱动立即级联停止外连，整机退回纯 `127.0.0.1`（保留子配置）。

### 2.1 父容器与子插件矩阵

| 插件 ID | 层级与作用域 | 内置与卸载策略 | 职责与心智边界 |
| :--- | :--- | :--- | :--- |
| **`core.connect`** | 父容器（Instance 级） | 内置不可卸载；可总开关关闭 | 持有 `identity.json`、PG17 `authorized_devices`、`Noise_IK/XX` E2EE 终端（优先 `0600` UDS / 回环密文口）、QR/SAS 审批、路由汇总与 `netcheck` 诊断 |
| **`connect.lan`** | 子插件（`parent = core.connect`） | 默认内置启用，可关闭 | `_fdbase._tcp` mDNS 广播 + 过滤 Docker/Podman/VM 容器网桥后的局域网 IP 枚举（iOS 须在 `Info.plist` 声明 `NSLocalNetworkUsageDescription` 与 `NSBonjourServices` 且仅前台首次触发） |
| **`connect.tailscale`** | 子插件（`parent = core.connect`） | 默认内置启用，可关闭 | 自动探测本机 Tailscale IP（`100.64.0.0/10`）与 MagicDNS，零配置纳入直连竞速 |
| **`connect.cloud`** | 子插件（`parent = core.connect`） | **官方默认内置（安装即休眠），支持一键停用与彻底卸载** | 邮箱 OIDC 登录、设备通讯录、异地 SAS 门铃、官方零知识中继（`relay.fdbase.com`）、24h 加密离线信箱与推送路由。**覆写 `relay_url`** = 保留 OIDC 通讯录/门铃 + 改走自建中继数据面；**卸载** = 清除认主缓存与全部云 UI 入口，**无损保留** PG17 `authorized_devices` 与其他直连/自建驱动 |
| **`connect.self_relay`** | 子插件（`parent = core.connect`） | 内置可选，默认关闭 | **零账号模式**：直接填自建 `fdbase-relay` URL + 一次性 `FDBase-Relay-Token` |
| **`connect.ssh`** | 桌面端管理扩展（NSH） | 桌面内置可选 | 仅桌面端读 `~/.ssh/config`，以 `0700` `ControlMaster auto` + `ExitOnForwardFailure=yes` + `ServerAliveInterval=15` + `ServerAliveCountMax=3` 建立 OpenSSH `-L` 隧道直连远端 VPS 回环 API，发凭证前核验监听端口 PID 归属及远端 `host_id`；**不做手机端 SSH** |
| **`ext.connect.*`** | 社区第三方子插件（`parent = core.connect`） | 社区按需安装/卸载（锁定 `PluginGrade::G3`） | 通过标准 `ConnectTransport` 能力槽对接 Cloudflare Tunnel、FRP、Ngrok、WireGuard 等自定义穿透方案 |

### 2.2 Headless Linux VPS 一等 CLI 链路

无 GUI 服务器不依赖桌面弹窗，提供三项标准 CLI 原语（严守铁律 #3，机器不存用户主 Session）：
- `fdbase connect claim`：通过 **OIDC Device Authorization Grant（RFC 8628）** 在终端输出短链、8 位码与 ASCII QR；用户在手机/浏览器确认后仅为主机签发绑定 `host_id` 的短期受限认主凭据。
- `fdbase connect pair`：输出一次性面对面配对 ASCII QR 与短码。
- `fdbase connect devices list | approve <req_id> --sas <6-digit> | revoke <device_id>`：纯终端完成 SAS 核对审批与即时撤权。

---

## 3. 沙漏双协议架构与分层路由竞速

客户端永远只认 **2 种标准 WebSocket 形态（Direct WSS 与 Relay Wire v1）**，结合 **标准 HTTPS REST 承担低频无状态控制面**（OIDC 登录、中继短期凭证、多区清单、设备通讯录与健康探活），形成「**WSS over 443 做加密传输主干 + 内层 `req_id` 应用层多路复用现有 HTTP RPC / SSE 业务语义 + HTTP REST 做低频控制面**」的最佳实践分层；服务端连接插件仅负责把本机密文通道暴露成上述 WSS 形态之一，实现「服务端任意插件化 + 三端客户端零改动兼容」。

```mermaid
flowchart LR
    subgraph CLIENT["客户端（Native 4 档竞速 / HTTPS Web 2 档）"]
        RACE["RouteRacer 1.5s 竞速 + 5m 后台回切直连"] --> E2EE_C["E2EE Channel v1\nNoise_IK_25519_AESGCM_SHA256"]
    end

    subgraph DRIVERS["L2 可插拔连接子插件（可卸载 / 社区 G3 Sidecar）"]
        D_LAN["connect.lan / tailscale"]
        D_CLOUD["connect.cloud（官方休眠内置 · 可卸载）"]
        D_SELF["connect.self_relay（零账号自建）"]
        D_EXT["ext.connect.cloudflared / frp"]
    end

    subgraph CORE["L1 core.connect（不可旁路的安全窄腰）"]
        PORT["0600 UDS / 127.0.0.1:<e2ee_port>\n仅暴露密文通道口"] --> AUTH["PG17 设备公钥表 · 冻结 Scopes · 6 位 SAS"] --> API["FDBase HTTP RPC / SSE 事件总线"]
    end

    E2EE_C <-->|"Direct WSS 或 WS Binary Relay Wire v1"| D_LAN & D_CLOUD & D_SELF & D_EXT
    D_LAN & D_CLOUD & D_SELF & D_EXT <-->|"全程零明文接触"| PORT
```

### 3.1 客户端分层路由与诊断（修复实码 `RouteRacer.swift` 缺口）

- **Native 端（NSH / iOS）4 档竞速**：`Tailscale > LAN/mDNS > Direct WSS > Relay`（独立拆分 `relay` 档，不再与公网直连混淆）。
  - **防 Captive Portal 假阳性**：[RouteRacer.swift](../../apps/ios/Sources/FDBNetworking/RouteRacer.swift) 探活严禁仅判 HTTP `200..399`，必须校验响应或 E2EE 握手返回预期 `host_id` / 公钥；
  - **蜂窝网剪枝与 mDNS 流式注入**：`NWPath` 判定蜂窝网时直接跳过私网 LAN 候选（消除硬卡 1.5s）；mDNS 发现结果流式注入竞速组（消除 500ms 串行阻塞）；
  - **后台回切直连**：落入 Relay 后每 5 分钟低频探测直连（30s 滞回防抖），一旦回网自动热切回直连省官方带宽；iOS 退后台 15–30s 挂起 WS 改走 APNs 唤醒。
- **HTTPS Web 端（`apps/web`）2 档路由与静态远程壳**：公网 `https://` 受 Mixed Content + Chrome PNA/LNA 硬拦截，**直接跳过 LAN `ws://` 与 mDNS**，仅竞速 `CA 可信 Direct WSS > Relay`；本机 `http://127.0.0.1`/`localhost` 走回环；纯内网无证书场景引导使用 NSH/iOS 或 Tailscale HTTPS。官方可托管纯静态无状态 Web 壳（如 `app.fdbase.com`，绑定自定义域名免后端），**前置要求**在 Phase 2 前先将 `apps/web` 的 HTTP `fetch` / `EventSource` 收敛到统一薄 `Transport` 抽象层，便于无缝切入 E2EE WebSocket 复用通道。
- **透明诊断与外联审计**：顶栏/设置页展示**连接路径徽章**（`直连 · LAN` / `直连 · Tailscale` / `E2EE 中继 · 官方/自建` + RTT），设置页内置 **`netcheck` 诊断**与**外联端点透明清单**（`connect.cloud` 休眠或卸载时清单为空）。

### 3.2 协议 A：`FDBase E2EE Channel v1`（Noise + AES-256-GCM + 审批连续性）

1. **标准 Noise 握手与严格密钥分离（零 `aws-lc-rs`）**：
   - **对称加密统一 `AES-256-GCM`**：WebCrypto 原生支持 `Ed25519`、`X25519` 与 `AES-256-GCM`（`extractable: false`），但不支持 `ChaCha20-Poly1305`；且 `server/Cargo.toml` 已内置 `aes-gcm`、`ed25519-dalek`、`sha2`、`hmac`。统一选用 `AES-256-GCM` 兼顾三端零新增重依赖与硬件加速。
   - **握手模式**：已配对常规建连采用 **`Noise_IK_25519_AESGCM_SHA256`**（1-RTT 双向认证、密文隐藏客户端静态公钥、`prologue` 锁死 `b"fdbase-e2ee-v1" || suite_id || route_mode` 防降级，预留未来后量子 `v2` 升级位）；首次异地 SAS 配对采用 **`Noise_XX`**（用 `handshake_hash` 派生 SAS）；面对面 QR 将一次性 `code` 作为 PSK 升级 **`Noise_IKpsk2`**。Rust 侧使用纯 Rust `snow`（`default-features = false`）或 ~300 行确定性状态机。
   - **密钥分离**：严禁 Ed25519 转 X25519 复用；Host 与 Device 各持独立 Ed25519 签名键（`FDBase-Sig` / `acl` / 绑定静态 X25519）与 X25519 协商键。
   - **跨端黄金向量与版本兼容地板**：固化 `docs/contracts/fixtures/remote-channel-vectors.json`，Rust、iOS Swift 与 Web/NSH（纯 WebCrypto）共享断言；握手 `hello` 与 `fdbase-relay` 注册响应强制携带 `protocol_version`、`min_client_version` 与 `min_host_version`，版本过旧时展示清晰可读的升级引导（绝不静默死循环重连或仅抛底层错误码）。
   - **应用层多路复用与防队头阻塞（两级优先级调度）**：加密 WS 内层通过自增 `req_id` 并发承载现有 HTTP RPC 与 SSE 事件流（零业务重写），发送调度器实施**两级优先级队列**——**高优先级**（心跳 `ping`、审批决策、停止/打断指令、普通文本对话帧）可抢占**低优先级**（`<= 256 KiB` 附件/图片分片），避免单条 TCP/WS 下上传附件阻塞审批与停止按钮；超大文件（如上百 MB 录音）直连时走直连分片上传，走免费官方中继时明确提示限制并引导切直连或自建 `fdbase-relay`。
2. **主机身份防克隆与设备授权表（PG17）**：
   - `identity.json`（`0600`，不入 PG17 备份）预留 `kem_alg` 与旧钥签新钥的 `RotationCert`；PG17 新增 `host_identity_binding(host_id, host_pub_sha256, epoch)`，跨机恢复备份检测到本地密钥不匹配时进入受控恢复态；中继强制 `host_id` 单活并上报 `session_epoch` 冲突告警。
   - 将 [setup_sas.rs](../../server/crates/fdbase-server/src/routes/setup_sas.rs) 内存态落库为 `authorized_devices`（含 `device_pubkey`, `source`, `scopes`, `lease_until`, `revoked_at`），落实 `DailyLogout` vs `FullRevoke`；**冻结 `scopes` 枚举为 `read` / `chat` / `approve` / `admin.pairing`**，手机与 Web 默认不授予 `admin.pairing`；`platform = 'web'` 默认设短租期（如 `7d`）+ 严格 CSP + Dedicated Worker 隔离句柄。
   - **必修复现有 `setup_sas.rs` 4 项安全漏洞**：① `derive_sas_code` 强制绑定 `host_sign_pub`、`device_pubkey` 与 `grant_id`；② `approve()` 错码 1–3 次即置 `Aborted` 防爆破；③ `sas_commit` 按源 IP/账号限流防全局配额 DoS；④ `reveal` 严格校验 32B Ed25519 公钥并验证私钥占有证明（PoP）。
   - **防 Deep-Link / URL 劫持**：QR `code` TTL 缩至 2–3 分钟；[PairCodeURIValidator.swift](../../apps/ios/Sources/FDBSecurity/PairCodeURIValidator.swift) 迁至 `v=2` 仅放行带 `sk` 钉扎的 E2EE `ws://`；严禁凭未确认的 `fdb://pair` 或 URL 参数自动建连/发签名，必须先弹确认卡明示 `host_id` 指纹与中继域名；共享 Bearer Token 严格锁死本机 loopback（[local.rs](../../server/crates/fdbase-server/src/routes/local.rs)）。
3. **Agent 远端审批连续性与在线诚实性**：
   - 无人在线时遵循显式 **`Ask Fallback`**（发加密推送挂起至可配 TTL，超时确定性 `expired/deny`，绝不永久挂死或静默放行）；移动端延迟批准执行前执行 **TOCTOU 二次复核**，任一端落定即通过 `rev`/CAS 撤销他端待审卡；
   - 活跃 Turn 期间主机可选持有 OS 防空闲休眠锁（`IOPMAssertion` / `systemd-inhibit`，空闲释放）；客户端明示「在线 / 休眠（已入 24h 信箱） / 回合终止」，杜绝幽灵会话；多机 Switcher 聚合各机在线态与待审批数。

### 3.3 协议 B：`FDBase Relay Wire v1`（独立轻量二进制 `fdbase-relay` + 离线信箱 + 加密推送）

中继以**同 Monorepo 独立极简二进制 `server/bins/fdbase-relay`** 实现（通过极薄共享协议库 `server/crates/fdbase-connect-proto` 与 `fdbased` 共享 Noise、帧编解码、签名与黄金测试向量，确保协议同提交原子联调零漂移），**零 PG17、零 `wasmtime`、零业务模块**（单文件 ~4–6 MiB / 独立轻量 Docker 镜像 ~10 MB，不侵占 `fdbased <= 26 MiB` 预算）。官方多区 VPS 中继节点与社区自托管运行完全同一份开源转发引擎：

1. **认证与防回滚**：`FDBase-Sig` 时间窗收紧至 **`±60s`** + 验签后分片 Nonce 缓存；`acl` 携带递增 `ver` 与 `expires_at` 并持久化防中继重启回滚旧白名单。
2. **双帧封装与防 OOM / HoL 背压**：
   - 控制信令（`register` / `acl` / `ready` / `presence` / `open` / `close` / `drain` / `mbox.*` / `ping`）走 **WS Text JSON**；
   - 密文业务载荷走 **WS Binary 帧**（定长头 `[1B ver/type][4B link_id][raw E2EE bytes]`，消灭 +33% Base64 膨胀）；
   - 强制 **per-link 有界发送队列（如 64 帧 / 1 MiB）**，队列满时仅踢出慢消费 `link`（`drop-link`），绝不反压拖死整条 Host 隧道或打 OOM；
   - 固定 **25s Ping / 10s Pong** 双向心跳（防 Nginx/ALB 60s 与 Cloudflare 100s 掐线）+ Host 侧 5s 墙上时钟跳跃 `Pulse` 唤醒重连。
3. **多区域 VPS Home Relay 与四层防滥用**：
   - 采用 **Tailscale Home DERP 单跳模型**（不做昂贵跨区 Mesh）：官方在多区域轻量 VPS（如香港/新加坡与欧美节点，固定包带宽、不按 WS 帧计费）部署开源同源码 `fdbase-relay`，发布签名区域清单；Host 启动测速选定最近 Home Relay 上报，Client 跨区一跳直达；滚动发布前下发 `drain` 帧令 Host 平滑切换新连接。
   - 免费官方中继实施四层护栏：① OIDC `email_verified: true` 短期凭证 + IP 频控；② 单 Host 并发 `link` 上限（如 16）；③ 单帧 `<= 256 KiB` + Token Bucket 限速；④ 月度公平使用软上限（触发即明确提示并引导切直连或 30s 自建 `fdbase-relay`）。
4. **24h 加密离线信箱（`mbox`）与端到端加密推送**：
   - `mbox.put` 每条消息强制生成全新临时 X25519 密钥对（HPKE 风格根除 Nonce 复用）+ AAD（绑定 `host_id`/`device_id`/`client_nonce`/`created_at`/`ttl_sec`）+ 设备内层 Ed25519 签名；PG17 持久化 `client_nonce` 至少 `48h`；中继 `8 MiB` 配额按 `device_id` 细分（如 `1 MiB/device`）。仅对敏感控制/信箱/推送帧做固定档填充，**严禁对 SSE 流式帧做全量 Bucket Padding**。
   - **APNs `sealed` 推送**：iOS NSE 经 App Group 仅读专属 Push 解密子密钥（隔离主私钥），妥善处理首次解锁前（BFU）兜底文案，单密文 `<= 2.5 KiB` 并缓存 256 个 `push_id` 防重放；**Web Push** 走 Host E2EE 内层 + `connect.cloud` RFC 8291 外层双层零知识。

---

## 4. 连接层插件化契约（`ConnectDriver` 与 `ManifestV2`）

在 `fdbase-ext`（[manifest.rs](../../server/crates/fdbase-ext/src/manifest.rs)）中引入一等能力槽 **`PluginCapabilitySlot::ConnectTransport`**（支持内置 `InProcess` 与外部 `Sidecar`），第三方连接插件一律锁定 **`PluginGrade::G3`**：

```rust
pub trait ConnectDriver: Send + Sync {
    /// 启动驱动；仅接收 L1 框架独立注入的 0600 UDS（或兼容外部隧道工具时的随机 loopback 密文口）
    fn start(&self, ctx: ConnectDriverContext) -> BoxFuture<'_, Result<(), AppError>>;
    /// 优雅排空并终止所有隧道子进程（联动父进程死亡信号防孤儿进程）
    fn stop(&self) -> BoxFuture<'_, Result<(), AppError>>;
    /// 返回当前可达路由 + 动态变更推送流（覆盖 DHCP 换 IP / 临时隧道域名更新）
    fn advertise_routes(&self) -> BoxFuture<'_, Result<Vec<AdvertisedRoute>, AppError>>;
    fn watch_routes(&self) -> BoxFuture<'_, Result<RouteChangeStream, AppError>>;
    fn status(&self) -> ConnectDriverStatus;
}
```

- **零信任与防 SSRF 硬边界**：
  - 不放宽 `manifest.rs` 的通用 `egress_domains` 私网封禁规则，仅由 L1 框架向 `ConnectDriverContext` 单独注入密文通道套接字；严禁将明文 `:8080` 暴露给插件。
  - L1 对第三方 `ext.connect.*` 上报的 `advertise_routes()` 强制仅放行匹配其声明 `egress_domains` 白名单的**公网 `wss://`**（拒绝 `127.0.0.1`、`169.254.169.254` 及私网段，防客户端竞速器沦为 SSRF 跳板；私网与 Tailscale 仅限内置驱动）。
  - 可选回调 `ConnectDoorbellSink` 实施按插件频控，并在审批 UI 显式标注来源插件 ID（如 `via ext.connect.xxx`），防冒充官方云；所有验签与解密由 L1 独立执行。

---

## 5. 统一邮箱 OIDC、社区论坛与开源/闭源边界

### 5.1 开源主仓 vs 闭源官方运营边界（Open Core 清晰切分）

参考 Home Assistant（开源本体与 `cloud` 客户端插件、闭源 Nabu Casa 后端）与 Tailscale（开源客户端与 `derper`、闭源中央控制面）的成熟范式：

- **公开开源主仓（透明可审计、零支持债）**：`fdbased` 主程序（含 `core.connect` 及可卸载的 **`connect.cloud` 客户端插件源码**）、`fdbase-connect-proto` 公开双协议与三端黄金向量、极简零账号自建中继 **`server/bins/fdbase-relay`**；其中 **`fdbase-connect-proto` 与 `fdbase-relay` 显式采用 Apache-2.0 许可证**（与 SDK/`plugins/` 对齐），消除社区开发第三方 `ext.connect.*` 插件及企业自建中继的法务顾虑。
- **官方闭源私有侧（专注托管体验与商业护城河）**：官方一体化纯 Rust 单二进制云端控制面（`fdbase-cloud`：`auth` 邮箱 OTP/OAuth/Ed25519 JWT/RFC 8628、`connect.fdbase.com` 设备通讯录/异地 SAS 门铃/多区域调度/反薅羊毛风控限流、`community.fdbase.com` 极简 PG17 原生社区及可经 `--enable-relay` 拆离的嵌入式 `fdbase-relay`）、持有 Apple/FCM 证书私钥的极简边缘推送代理与未来 Pro/Team 配额计费，不对社区承诺自托管支持。Phase 2 动工前须在 `docs/contracts/connect-hub-api.md` 固化开源 `connect.cloud` 与闭源控制面之间的 8–10 个 REST 交互契约（`claim`、`hosts`、`access-requests`、`relay/token`、`relays/regions` 等）。

### 5.2 统一邮箱认证、极简社区与官方云轻量化架构（账号统一、权限隔离）

复用既有 [oidc.rs](../../server/crates/fdbase-server/src/routes/oidc.rs) 生态，官方云侧最终收敛为**一体化纯 Rust 单二进制 `fdbase-cloud`**（共用单一 PostgreSQL 17 引擎，常驻总内存 **`< 200 MB`**，**零 Node.js 后端、零 Ruby/Discourse、零 Redis**），在保持开源客户端插件与 Apache-2.0 `fdbase-connect-proto` / `fdbase-relay` 完全不受影响的前提下，将运维复杂度压至最低：

- **身份源（`auth.fdbase.com` · 内置 `auth` 模块）**：纯 Rust 实现 Email 6 位 OTP、GitHub/Google OAuth（PKCE S256）、Ed25519 EdDSA JWT（`/.well-known/jwks.json` 与 `/.well-known/openid-configuration`）及 Headless 主机认主 **Device Code（RFC 8628）**，无需部署重型外部 IdP（替代原 Logto 方案）。
- **连接控制面（`connect.fdbase.com` · 内置 `hub` 模块）与可拆离中继（`relay.fdbase.com`）**：完整实现 `connect-hub-api.md` 10 组 REST 端点；默认支持 `--enable-relay=true|false` 开关内嵌同源码 Apache-2.0 `fdbase-relay`，初期单机运行、扩容期零重构拆离至多区独立边缘 VPS；低频 APNs/FCM 盲推送代理仍独立部署于极简边缘 Worker（AES-256-GCM 密封票据 + `mutable-content: 1`，永不接触明文）。
- **极简社区与问答（`community.fdbase.com` · 内置 `community` 模块）**：基于 PG17 原生 `tsvector` 全文检索与服务端 Markdown XSS 净化构建轻量讨论/问答与投票功能，内嵌静态编译前端资源（运行期零 Node.js），彻底替代 ~2.5 GB 的 Ruby/Discourse 与 Redis。
- **隐私与隔离契约（化解账号关联顾虑）**：
  1. **封禁爆炸半径隔离**：`community` 模块的禁言/封禁仅作用于社区发帖、回复与投票权限，**绝不反向吊销** `auth` 登录或 `connect.cloud` 中继/通讯录权限；
  2. **公开身份匿名化与双向可选**：社区公开接口仅暴露与邮箱无关的匿名 `handle`（严禁泄露用户 `email` 及任何主机/中继元数据），并保留独立 GitHub OAuth 登录（不强迫社区用户开通 `connect.cloud`）；首次授权页明示社区版主无法查看本机实例与中继元数据；
  3. **强安全校验**：跨模块严格绑定不可变 `sub`（非可变 `email`），仅在真实邮箱 OTP 验证后签发 `email_verified: true`（严禁无校验硬编码防账号接管）。
- **上线运营与平台合规前置清单**：
  1. **OTP 邮件送达率**：`auth` 邮箱验证码与社区通知严禁依赖 VPS 自建 SMTP，须接入专业发信服务（如 Resend / AWS SES / Postmark）并配齐域名 `SPF + DKIM + DMARC`；
  2. **Apple App Store 合规**：iOS 端内置 `connect.cloud` 登录时，须严格满足 Guideline 5.1.1(v) 在 App 内提供「一键永久注销账号」入口（调用 `DELETE /v1/account` 原子注销账号并级联吊销全部主机、设备与中继票据），同时在登录页保留醒目「跳过登录 / 仅本地使用」入口；提前配置 App Group、APNs Auth Key（`.p8`）及 `NSLocalNetworkUsageDescription`；
  3. **网络与域名可达性**：所有对外域名（`auth`/`connect`/`relay`/`push`/`app`/`community`）均绑定独立自定义域名（避开 `*.workers.dev`/`*.pages.dev`），亚洲区 `fdbase-relay` 优先选用对大陆直连稳定的香港/新加坡/日本线路 VPS。

---

## 6. 明确不采纳项与分阶段验收门禁

### 6.1 战略取舍（明确不采纳）

| 候选方案 | 裁决 | 核心理由 |
| :--- | :--- | :--- |
| 内置 QUIC / `iroh` / `libp2p` / `tsnet` | 不采纳 | 跨境 UDP QoS 丢包、企业网封 UDP、WebTransport 兼容差，且冲击 `<= 26 MiB` 单二进制与零 `aws-lc-rs` 红线 |
| Cloudflare Workers + DO 跑官方高频数据面中继 | 不采纳 | 入站 WS 按帧计费在 LLM SSE 流式输出下账单易失控、大陆延迟高，且破坏“官方与自建同源码纯 Rust `fdbase-relay`”原则（低频 APNs 推送代理可单独选用免费层 Worker） |
| Phase 2 强上后量子 `x-wing` / 32-OPK 离线池 | 暂缓/裁剪 | WebCrypto 无原生 ML-KEM（`prologue` 留 `v2` 位即可）；每包临时 X25519 + AAD + 内层签名对 24h 信箱已足够安全 |
| 强制邮箱解锁本地功能 / 静默限速降级 | 明确禁止 | 违背本地优先与开源信任底线 |

### 6.2 分阶段实施路线（每切片 `<= 1,500` 行，独立 Worktree）

| 阶段 | 核心交付切片 | 闭环效果 |
| :--- | :--- | :--- |
| **Phase 1 · 内核骨架、SAS 修复与直连/SSH** | ① 修复 `setup_sas.rs` 4 项安全漏洞并落库 PG17 `authorized_devices` + `host_identity_binding`；② `core.connect` 实例级父子注册、设置页总面板与 `FDBASE_OFFLINE_ONLY=1`；③ `connect.lan`（`_fdbase._tcp` mDNS + 容器网桥过滤）+ `connect.tailscale` + `RouteRacer.swift` 修复（Captive Portal 校验/蜂窝剪枝/5m 回切）；④ Headless CLI（`claim`/`pair`/`devices`）；⑤ NSH `connect.ssh`（`ControlMaster` + PID/`host_id` 校验） | 局域网/Tailscale 零配置安全直连；VPS 纯终端配对与桌面端零暴露端口管理 |
| **Phase 2 · Noise E2EE、零知识中继与官方可卸载插件** | ① `fdbase-connect-proto` 实现 `Noise_IK_25519_AESGCM_SHA256` / `Noise_XX` / `Noise_IKpsk2` + 三端黄金向量 `remote-channel-vectors.json`；② 同仓独立轻量二进制 `server/bins/fdbase-relay`（零 PG17、WS Binary + per-link `drop-link` + 25s 心跳 + 多区 Home Relay + `drain`）；③ 官方 `connect.cloud`（安装即休眠、可卸载、接一体化纯 Rust `fdbase-cloud` 的 `auth`/`hub` 与官方 `relay.fdbase.com`、支持 `relay_url` 覆写）+ `connect.self_relay`；④ Native 4 档与 HTTPS Web 2 档路由及 `netcheck`/路径徽章 | 新用户邮箱登录 5 分钟外网直连本机；极客 30 秒单镜像自建 `fdbase-relay` 或一键卸载零外连 |
| **Phase 3 · 离线闭环、社区连接插件与极简社区上线** | ① 24h 加密离线信箱（每包临时 X25519 + 48h `client_nonce` 去重）+ APNs `sealed`（极简边缘 Push Worker + NSE 专属子密钥/BFU 兜底）+ Web Push 双层零知识；② Agent 远端审批连续性（`Ask Fallback` / TOCTOU 复核 / 跨端 CAS 取消 / 防休眠锁）；③ `ManifestV2` 正式开放 G3 Sidecar `ConnectTransport` 与 `ext.connect.cloudflare-tunnel` 参考示例；④ 一体化纯 Rust `fdbase-cloud` 内置 PG17 `community` 模块上线（零 Ruby/Discourse/Redis，与 `auth`/`hub` 共享不可变 `sub` 且封禁严格隔离） | 合盖不丢消息、锁屏私密预览、社区自由扩展穿透驱动、统一账号串联轻量社区 |

### 6.3 验收红线（必须实证通过）

1. **单二进制与零禁区依赖**：`cargo tree` 严禁出现 `sqlite`/`libsqlite3`/`aws-lc-rs`，Release `fdbased <= 26 MiB`。
2. **安装即休眠与彻底卸载**：全新首启未登录、关闭 `core.connect` 或卸载 `connect.cloud` 时，抓包与单测断言 **0 DNS / 0 官方外联**，且已配对设备与本地/自建路由无损。
3. **三端纯 WebCrypto 黄金向量全绿**：Rust、iOS Swift 与 Chrome/Safari/Firefox 纯 WebCrypto 全部通过 `remote-channel-vectors.json`。
4. **配对与撤权红队门禁**：SAS 错码即焚、跨主机反射拦截、未确认 `fdb://pair` 拒连；`FullRevoke` 须在 `<= 3s` 内由 Host L1 独立断流；`DailyLogout` 保密钥免重配。
5. **插件零信任与中继抗压门禁**：恶意 `ConnectDriver` 注入 `169.254.169.254`/`127.0.0.1` 路由被 L1 拒绝；离线信箱重放/篡改/撤权投递全部拦截；慢消费者压测触发 `drop-link` 而不阻塞 Host 主隧道。
