---
description: 官方闭源 Connect Hub 控制面（connect.fdbase.com）与开源 connect.cloud 客户端插件之间的权威 REST 交互契约（鉴权签名、10 组端点 Schema、错误码、Open Core 边界与 Discourse OIDC 隔离规范）；实现 connect.cloud、自研控制面兼容层或安全审计前必读。
---

# FDBase Connect Hub API 契约（`v1` · SSOT）

> **权威基线**：`https://connect.fdbase.com`（控制面）· **身份源**：`https://auth.fdbase.com`（Logto OIDC）· **数据面中继**：`wss://relay.fdbase.com`（同仓开源 `fdbase-relay`）
> **关联文档**：[ADR-0009](../adr/0009-remote-connect-and-pluggable-transports.md) · [DECISIONS.md](../DECISIONS.md) · 协议原语见 `server/crates/fdbase-connect-proto/src/wire.rs`

---

## 1. Open Core 边界与零信任不变量

### 1.1 开源与闭源切分

| 层级 | 许可证与归属 | 范围 | 切分理由 |
| :--- | :--- | :--- | :--- |
| **客户端与数据面** | **Apache-2.0（公开开源）** | `core.connect`、可卸载的 `connect.cloud` 客户端插件、`fdbase-connect-proto`、独立中继 `server/bins/fdbase-relay`、`deploy/relay/` | 全链路密码学、本地授权、外联清单与盲转发代码完全可审计；社区与企业可 30 秒自建零账号中继，零厂商锁定 |
| **官方控制面（Hub）** | **闭源托管服务** | `connect.fdbase.com` 通讯录 API、异地 SAS 门铃路由、多区 VPS 调度、反薅羊毛风控限流、持有 Apple/FCM 证书私钥的推送代理、Logto/Discourse 运维与配额计费 | 聚焦开箱即用托管体验与商业护城河，避免对社区承担复杂多区控制面自托管支持债 |

### 1.2 零信任硬不变量

1. **只作通讯录、门铃与票据签发器**：Hub 永不接触 E2EE 明文、永不持有 Host/Device 私钥，亦无法构造有效 Noise 握手或伪造本地批准。
2. **本机 L1 唯一权威**：PG17 `authorized_devices` 为唯一授权真源。Hub 只能缩短租期或下发吊销提示，**永远不能新增设备或提升 `scopes`**。
3. **人登录账号，机器只认主**：用户主 OIDC Session 仅驻留个人端（iOS / NSH / Web）；`fdbased` 本机仅保存自有 Ed25519/X25519 身份密钥与绑定单一 `host_id` 的受限 `host_claim_token`。
4. **安装即休眠**：未登录或已卸载 `connect.cloud` 时，客户端不得向本契约任何端点发起 DNS 查询或 HTTP 请求。

---

## 2. 公共认证、请求签名与错误规范

### 2.1 身份认证头（OIDC Bearer）

面向用户设备的端点必须携带 `auth.fdbase.com`（Logto）签发的短期 JWT：

```http
Authorization: Bearer <OIDC_ACCESS_TOKEN>
```

- **不可变主键**：Hub 强制以 OIDC `sub` 作为账号唯一主键，**严禁以可变 `email` 绑定主机或设备归属**。
- **邮箱强校验**：凡触发设备认主、异地门铃或免费官方中继签票的端点，Hub 必须验证 JWT 声明 `email_verified === true`（仅真实 OTP 验证后由 IdP 签发），否则返回 `403 email_not_verified`。

### 2.2 机器与设备请求签名（`FDBase-Sig`）

涉及主机状态变更、SAS 承诺/揭示/决断或绑定设备身份的请求，必须附带 Ed25519 请求签名（与 `fdbase-connect-proto` 完全一致）：

```http
FDBase-Sig: v=1,pk=<b64url_32B_ed25519_pub>,ts=<unix_seconds>,nonce=<8..128_url_safe>,sig=<b64url_64B_ed25519_sig>
```

- **规范化签名原文（UTF-8）**：
  ```text
  fdbase-sig-v1\n{UPPER_METHOD}\n{lower_authority}\n{path_and_query}\n{ts}\n{nonce}\n{sha256_hex(raw_body)}
  ```
- **时间窗与防重放**：`|server_now - ts| <= 60s`（超窗返回 `401 sig_timestamp_out_of_window`）；服务端对 `(pk, nonce)` 去重缓存至少 `120s`（重复返回 `401 sig_replay_detected`）。
- **Host 头一致**：反向代理必须原样透传 `Host` 头以保证 `authority` 验签一致。

### 2.3 版本兼容头与统一错误信封

所有请求应附带 `X-FDBase-Protocol-Version: 1` 及 `X-FDBase-Client-Version`（或 `X-FDBase-Host-Version`）。版本低于地板时返回 `426 Upgrade Required`。

```json
{
  "error": {
    "code": "version_too_old",
    "message": "Client 0.9.0 is below minimum supported 1.0.0; please upgrade.",
    "min_version": "1.0.0",
    "retry_after_sec": null
  }
}
```

通用错误码：`invalid_request` (`400`)、`unauthorized` (`401`)、`sig_invalid` (`401`)、`sig_timestamp_out_of_window` (`401`)、`sig_replay_detected` (`401`)、`email_not_verified` (`403`)、`forbidden` (`403`)、`not_found` (`404`)、`conflict` (`409`)、`version_too_old` (`426`)、`rate_limited` (`429`)、`fair_use_quota_exceeded` (`429`)、`service_unavailable` (`503`)。

---

## 3. REST 端点契约总览

| # | 方法与路径 | 鉴权要求 | 职责 |
| :-: | :--- | :--- | :--- |
| 1 | `POST /v1/hosts/claim` | `FDBase-Sig`（Host）+ RFC 8628 `device_code` 或 `OIDC Bearer` | 主机认主绑定至用户 `sub`，签发主机受限凭据 |
| 2 | `GET /v1/hosts` | `OIDC Bearer` | 获取用户已认主的主机通讯录、在线态与路由摘要 |
| 3 | `DELETE /v1/hosts/{host_id}` | `OIDC Bearer` 或 `FDBase-Sig`（Host） | 解除主机认主并立即吊销云端中继票据 |
| 4 | `POST /v1/hosts/{host_id}/access-requests` | `OIDC Bearer` + `FDBase-Sig`（Device） | 新设备发起 Commit-then-Reveal 6 位 SAS 异地门铃 |
| 5 | `POST /v1/hosts/{host_id}/access-requests/{req_id}/nonce` | `FDBase-Sig`（Host）+ `Host-Claim` | Host 响应门铃并发布 `host_nonce_hex` |
| 6 | `POST /v1/access-requests/{req_id}/reveal` | `OIDC Bearer` + `FDBase-Sig`（Device） | Device 揭示 `device_nonce_hex` 与 Ed25519 私钥占有证明（PoP） |
| 7 | `POST /v1/hosts/{host_id}/access-requests/{req_id}/decision` | `FDBase-Sig`（Host）+ `Host-Claim` | Host 回传本地审批结果（`approved` / `aborted` / `denied`） |
| 8 | `POST /v1/relay/token` | `OIDC Bearer`（Device）或 `FDBase-Sig` + `Host-Claim`（Host） | 签发短期区域中继准入凭证（`FDBase-Relay-Token`） |
| 9 | `GET /v1/relays/regions` | 公开（建议附 `OIDC Bearer` 获取归属区提示） | 获取 Ed25519 签名的多区域 Home Relay 清单 |
| 10a | `POST /v1/devices/sign-out` | `OIDC Bearer`（可选 `FDBase-Sig`） | 区分 `daily_logout`（保密钥）与 `full_revoke`（全撤权） |
| 10b | `DELETE /v1/account` | 近期重认证 `OIDC Bearer` | App Store 5.1.1(v) 一键永久注销账号并级联吊销全部关联资源 |

> **主机凭据头说明**：端点 5、7、8（Host 角色）除 `FDBase-Sig` 外，携带认主签发的 `X-FDBase-Host-Claim: <host_claim_token>`，绝不携带用户主 OIDC Token。

---

## 4. 端点详细 Schema 与状态码

### 4.1 `POST /v1/hosts/claim` — 主机认主（RFC 8628 / Host 签名）

支持桌面端（传 `Authorization: Bearer <OIDC>`）与 Headless VPS（传 RFC 8628 交换得到的 `rfc8628_device_code`）两种认主路径；两者均须携带 Host 自身 `FDBase-Sig` 证明私钥占有。

**Request**
```json
{
  "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "host_name": "mac-studio-home",
  "host_sign_pub_b64": "<b64url_32B_ed25519_pub>",
  "host_dh_pub_b64": "<b64url_32B_x25519_pub>",
  "host_version": "1.0.0",
  "preferred_region_id": "ap-hk-1",
  "rfc8628_device_code": null
}
```

**Response `201 Created`**（幂等重复认主同密钥返回 `200 OK`）
```json
{
  "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "owner_sub": "usr_01hxyz...",
  "host_claim_token": "fhc_live_...",
  "claim_expires_at": "2027-04-02T05:00:00Z",
  "home_relay_id": "ap-hk-1",
  "home_relay_ws_url": "wss://hk.relay.fdbase.com/v1/relay/host"
}
```

**错误码**：`400 invalid_host_key`、`401 device_code_pending`（RFC 8628 尚未确认）、`401 device_code_expired`、`403 email_not_verified`、`409 host_already_claimed_by_other`、`409 host_pubkey_mismatch`、`429 host_quota_exceeded`。

---

### 4.2 `GET /v1/hosts` — 查询用户主机通讯录

**Auth**：`Authorization: Bearer <OIDC>`（验证 `sub`）。

**Response `200 OK`**
```json
{
  "owner_sub": "usr_01hxyz...",
  "hosts": [
    {
      "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
      "host_name": "mac-studio-home",
      "host_sign_pub_b64": "<b64url_32B_ed25519_pub>",
      "host_dh_pub_b64": "<b64url_32B_x25519_pub>",
      "home_relay_id": "ap-hk-1",
      "home_relay_ws_url": "wss://hk.relay.fdbase.com/v1/relay/device/host_01j9x7k3m8v2p4q6r8s0t2w4y6",
      "online": true,
      "session_epoch": 12,
      "pending_approvals": 1,
      "host_version": "1.0.0",
      "advertised_routes": [
        { "kind": "direct_wss", "url": "wss://studio.example.com/e2ee", "priority": 30 }
      ],
      "last_seen_at": "2027-01-02T05:24:10Z"
    }
  ]
}
```

**错误码**：`401 unauthorized`、`403 email_not_verified`、`429 rate_limited`。

---

### 4.3 `DELETE /v1/hosts/{host_id}` — 解绑主机

用户端卸载主机或 Host 侧卸载 `connect.cloud` 时调用。Hub 立即吊销 `host_claim_token` 与该主机的官方中继票据，但**绝不影响 Host 本地 PG17 `authorized_devices`**。

**Response `200 OK`**
```json
{
  "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "unclaimed": true,
  "relay_tokens_revoked": true,
  "unclaimed_at": "2027-01-02T05:25:00Z"
}
```

**错误码**：`401 unauthorized`、`403 forbidden`、`404 host_not_found`。

---

### 4.4 `POST /v1/hosts/{host_id}/access-requests` — 发起异地 SAS 门铃（Commit）

新设备向已认主 Host 提交 Commit-then-Reveal 第一阶段承诺。`commitment_hex = sha256("fdbase:sas:commit:v1:" + device_pubkey_b64 + ":" + lower(device_nonce_hex))`。`requested_scopes` 仅允许冻结枚举 `["read", "chat", "approve", "admin.pairing"]`（移动端/Web 端默认不含 `admin.pairing`）。

**Auth**：`Authorization: Bearer <OIDC>` + `FDBase-Sig`（`pk` 必须等于 `device_pubkey_b64`）。

**Request**
```json
{
  "device_name": "iPhone 16 Pro",
  "platform": "ios",
  "device_pubkey_b64": "<b64url_32B_ed25519_pub>",
  "device_dh_pub_b64": "<b64url_32B_x25519_pub>",
  "commitment_hex": "<64_hex_sha256>",
  "requested_scopes": ["read", "chat", "approve"]
}
```

**Response `201 Created`**
```json
{
  "req_id": "ar_01j9x8a1b2c3d4e5f6g7h8j9k0",
  "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "state": "pending_host_nonce",
  "expires_at": "2027-01-02T05:28:00Z"
}
```

**错误码**：`400 invalid_commitment`、`400 invalid_scope`、`401 sig_pubkey_mismatch`、`403 host_not_owned`、`404 host_not_found`、`409 host_offline_doorbell_unavailable`、`429 sas_rate_limited`（默认 5 次/60s/源）。

---

### 4.5 `POST /v1/hosts/{host_id}/access-requests/{req_id}/nonce` — Host 发布随机挑战

Host L1 校验本地限流与状态后，向 Hub 提交 32 字节随机 `host_nonce_hex` 与绑定该请求的 `grant_id`。

**Auth**：`FDBase-Sig`（Host 公钥）+ `X-FDBase-Host-Claim`。

**Request**
```json
{
  "grant_id": "550e8400-e29b-41d4-a716-446655440000",
  "host_sign_pub_b64": "<b64url_32B_ed25519_pub>",
  "host_nonce_hex": "<64_hex_random>"
}
```

**Response `200 OK`**
```json
{
  "req_id": "ar_01j9x8a1b2c3d4e5f6g7h8j9k0",
  "grant_id": "550e8400-e29b-41d4-a716-446655440000",
  "state": "committed",
  "expires_at": "2027-01-02T05:28:00Z"
}
```

**错误码**：`400 invalid_nonce`、`401 sig_invalid`、`404 request_not_found`、`409 invalid_state_transition`、`410 request_expired`。

---

### 4.6 `POST /v1/access-requests/{req_id}/reveal` — Device 揭示 Nonce 与私钥 PoP

Device 收到 `host_nonce_hex` 后，揭示 `device_nonce_hex` 并提交 Ed25519 私钥占有证明 `pop_signature_b64`（签名原文：`fdbase:sas:pop:v1:{host_sign_pub_b64}:{grant_id}:{device_pubkey_b64}:{lower(device_nonce_hex)}:{host_nonce_hex}`）。双方据此独立计算 6 位 SAS 码（绑定 `host_sign_pub_b64`、`device_pubkey_b64`、`grant_id` 与双方 nonce）。

**Auth**：`Authorization: Bearer <OIDC>` + `FDBase-Sig`（Device 公钥）。

**Request**
```json
{
  "device_pubkey_b64": "<b64url_32B_ed25519_pub>",
  "device_nonce_hex": "<64_hex_random>",
  "pop_signature_b64": "<b64url_64B_ed25519_sig>"
}
```

**Response `200 OK`**
```json
{
  "req_id": "ar_01j9x8a1b2c3d4e5f6g7h8j9k0",
  "grant_id": "550e8400-e29b-41d4-a716-446655440000",
  "state": "revealed",
  "host_sign_pub_b64": "<b64url_32B_ed25519_pub>",
  "host_nonce_hex": "<64_hex_random>"
}
```

**错误码**：`400 commitment_mismatch`、`400 pop_signature_invalid`、`403 forbidden`、`404 request_not_found`、`409 invalid_state_transition`、`410 request_expired`。

---

### 4.7 `POST /v1/hosts/{host_id}/access-requests/{req_id}/decision` — Host 回传审批决断

用户在 Host GUI 或 Headless CLI（`fdbase connect devices approve <req_id> --sas <6-digit>`）核对 6 位 SAS 码后，由 Host L1 写入 PG17 `authorized_devices` 并将终态同步回 Hub 通知等待中的设备。SAS 错码即焚（`aborted`）。

**Auth**：`FDBase-Sig`（Host 公钥）+ `X-FDBase-Host-Claim`。

**Request**
```json
{
  "decision": "approved",
  "device_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "device_key_fingerprint": "sha256:9f86d081...",
  "granted_scopes": ["read", "chat", "approve"],
  "lease_until": null,
  "abort_reason": null
}
```

**Response `200 OK`**
```json
{
  "req_id": "ar_01j9x8a1b2c3d4e5f6g7h8j9k0",
  "state": "approved",
  "decided_at": "2027-01-02T05:26:12Z"
}
```

**错误码**：`400 invalid_decision`、`401 sig_invalid`、`404 request_not_found`、`409 already_decided`、`410 request_expired`。

---

### 4.8 `POST /v1/relay/token` — 签发短期官方中继票据

为 `connect.cloud` 的 Host 隧道或 Device 建连签发短期 `FDBase-Relay-Token`（TTL 5–15 分钟，绑定 `sub`、`host_id`、`role` 与目标 `region_id`）。中继仍会校验两端 `FDBase-Sig` 与 Host 签名的 `SignedAcl`，故本票据仅用于防薅羊毛与配额门禁，**不具备越权访问能力**。

**Auth**：Device 传 `OIDC Bearer` + `FDBase-Sig`；Host 传 `X-FDBase-Host-Claim` + `FDBase-Sig`。

**Request**
```json
{
  "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "role": "device",
  "region_id": "ap-hk-1"
}
```

**Response `200 OK`**
```json
{
  "relay_token": "frt_v1_...",
  "region_id": "ap-hk-1",
  "ws_url": "wss://hk.relay.fdbase.com/v1/relay/device/host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "expires_at": "2027-01-02T05:40:00Z",
  "limits": {
    "max_frame_bytes": 262144,
    "max_links_per_host": 16,
    "monthly_fair_use_gib": 50,
    "used_gib": 4.2
  }
}
```

**错误码**：`401 unauthorized`、`403 email_not_verified`、`403 host_not_owned`、`404 region_not_found`、`429 fair_use_quota_exceeded`（响应体包含自建 `fdbase-relay` 引导，绝不静默限速降级）。

---

### 4.9 `GET /v1/relays/regions` — 签名 Home Relay 多区域清单

返回官方多区域开源 `fdbase-relay` 节点清单，并附带 Hub 固定离线签发公钥的 Ed25519 签名（防 DNS/MITM 篡改中继列表）。Host 启动测速 `health_url` 后选择最近区域作为 Home Relay。

**Response `200 OK`**
```json
{
  "manifest_version": 1,
  "issued_at": 1798867200,
  "expires_at": 1798953600,
  "min_client_version": "1.0.0",
  "min_host_version": "1.0.0",
  "regions": [
    {
      "region_id": "ap-hk-1",
      "display_name": "Hong Kong",
      "host_ws_url": "wss://hk.relay.fdbase.com/v1/relay/host",
      "device_ws_base_url": "wss://hk.relay.fdbase.com/v1/relay/device",
      "health_url": "https://hk.relay.fdbase.com/v1/health",
      "weight": 100,
      "draining": false
    },
    {
      "region_id": "us-west-1",
      "display_name": "US West",
      "host_ws_url": "wss://usw.relay.fdbase.com/v1/relay/host",
      "device_ws_base_url": "wss://usw.relay.fdbase.com/v1/relay/device",
      "health_url": "https://usw.relay.fdbase.com/v1/health",
      "weight": 100,
      "draining": false
    }
  ],
  "key_id": "hub-manifest-2027-01",
  "manifest_sig": "<b64url_64B_ed25519_sig_over_canonical_json>"
}
```

**错误码**：`304 Not Modified`（支持 `ETag`）、`503 service_unavailable`。

---

### 4.10a `POST /v1/devices/sign-out` — 设备登出与全面撤权

明确区分日常登出（`daily_logout`）与失窃/永久撤权（`full_revoke`），与 Host 侧 `DeviceExitMode` 语义对齐：

- `daily_logout`：注销 Hub OIDC Refresh Token 与当前中继票据，**保留本地设备公私钥**，次日重登免重新扫码/SAS。
- `full_revoke`：销毁 Hub 会话与推送注册，并向目标 Host 下发高优撤销提示；Host L1 仍保证 `<= 3s` 内独立断流并更新 `SignedAcl`。

**Auth**：`Authorization: Bearer <OIDC>`（可选附带 `FDBase-Sig`）。

**Request**
```json
{
  "device_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "host_id": "host_01j9x7k3m8v2p4q6r8s0t2w4y6",
  "mode": "daily_logout"
}
```

**Response `200 OK`**
```json
{
  "device_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "mode": "daily_logout",
  "hub_session_revoked": true,
  "relay_tokens_revoked": true,
  "push_registration_cleared": false,
  "device_key_retained": true
}
```

**错误码**：`400 invalid_mode`、`401 unauthorized`、`404 device_not_found`。

---

### 4.10b `DELETE /v1/account` — 一键永久注销账号（App Store 5.1.1(v)）

为满足 Apple App Store Guideline 5.1.1(v) 合规要求，iOS / NSH / Web 客户端均须提供「一键永久注销账号」入口并调用本端点。要求 OIDC JWT 中 `auth_time` 距当前 `<= 300s`（近期强认证），防止旧 Token 误触发。

**Auth**：`Authorization: Bearer <RECENT_OIDC_TOKEN>`。

**Request**
```json
{
  "confirmation": "DELETE_ACCOUNT",
  "revoke_all_hosts": true
}
```

**Response `200 OK`**（如 IdP 异步清理尚未完全收敛则返回 `202 Accepted`）
```json
{
  "owner_sub": "usr_01hxyz...",
  "revocation_receipt_id": "rcpt_01j9x9z8y7...",
  "deleted": {
    "hub_account": true,
    "host_claims_revoked": 2,
    "relay_tokens_revoked": true,
    "mbox_envelopes_purged": true,
    "push_tokens_purged": true,
    "idp_user_deleted": true
  },
  "deleted_at": "2027-01-02T05:30:00Z"
}
```

**错误码**：`400 confirmation_required`、`401 recent_reauth_required`（需先完成近 5 分钟内重认证）、`401 unauthorized`、`503 idp_deletion_retryable`。

---

## 5. Discourse OIDC SSO 隔离规范（`community.fdbase.com`）

官方社区论坛复用 `auth.fdbase.com`（Logto）的 `discourse-openid-connect` 插件，实现「一处登录、权限硬隔离」：

1. **封禁爆炸半径隔离**：Discourse 内的禁言、封号或信任等级调整仅作用于论坛数据库，**严禁反向触发** Logto 停号、`connect.cloud` 撤权或 `relay.fdbase.com` 限流。
2. **身份匿名与双向可选**：论坛允许自由设定与邮箱无关的公开 Handle，并保留独立 GitHub OAuth 登录；用户可仅参与论坛而不开通 `connect.cloud`，亦可在本地/自托管使用 FDBase 而零账号登录。
3. **零元数据穿透**：Discourse OAuth Client 仅授予 `openid profile email` 最小 Scope，**无任何 `connect:*` 权限**；论坛管理员与版主无法查询用户已认主 `host_id`、中继区域、在线态或设备清单。
4. **不可变主键与 Consent 透明**：Discourse 严格以 OIDC `sub` 关联外部身份且要求 `email_verified: true`；首次授权 Consent 页须明示「论坛不会获取您的本机实例地址、设备公钥或对话数据」。
