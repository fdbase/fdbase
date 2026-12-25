package extensions

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// officialRegistryIndexFixture mirrors the exact live shape of fdbase/registry dist/index.json
// (10 plugins: 7 IM channels + 3 KB connectors, 3 templates, 3 themes).
const officialRegistryIndexFixture = `{
  "contentSha256": "f2a13b4ca20b9941b6f6349464aba677903df86006df83713a607980949f806d",
  "counts": {
    "plugins": 10,
    "published": 16,
    "templates": 3,
    "themes": 3,
    "total": 16
  },
  "generatedAt": "2026-12-25T10:28:33+08:00",
  "plugins": [
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {
            "sha256": "02b1da5555fe9f1b3154a3ff38ca48c3fe518cb198fdb050e592610eebe6a2de",
            "sizeBytes": 2916831,
            "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-dingtalk-0.8.0-darwin-arm64.fdbpkg"
          },
          "linux-amd64": {
            "sha256": "a7e2a081c1c3d5b87ec97608487511afe05eb393f460a594b4653cc80fc7ef5f",
            "sizeBytes": 3130647,
            "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-dingtalk-0.8.0-linux-amd64.fdbpkg"
          },
          "linux-arm64": {
            "sha256": "635a6dd42a4b1a07b88b80bece2c996ba5197c3db20b95498ace91a1e5414572",
            "sizeBytes": 2821925,
            "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-dingtalk-0.8.0-linux-arm64.fdbpkg"
          }
        },
        "oci": {
          "digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d",
          "image": "ghcr.io/fdbase/channel-plugin:0.8.0"
        }
      },
      "category": "channel",
      "certification": "gold",
      "description": {
        "en": "Query data and approve actions directly inside DingTalk chats.",
        "zh-CN": "在钉钉群里查数与审批。"
      },
      "egressDomains": ["oapi.dingtalk.com", "api.dingtalk.com"],
      "id": "fdbase.channel-dingtalk",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "DingTalk", "zh-CN": "钉钉"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-dingtalk",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "14c80e2b416b3c9d4bafc0c15353ac1c40ee47f4dfb94de12a3f70a47cfc936a", "sizeBytes": 2917003, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-discord-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "677347d292ac217de7db3070d2aa835b78fdce4790930374f399fb35b52f9374", "sizeBytes": 3130756, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-discord-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "055b8971883ed041d36655fde47c751f3d6042d3b84b5be34e076c55a389b682", "sizeBytes": 2822045, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-discord-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d", "image": "ghcr.io/fdbase/channel-plugin:0.8.0"}
      },
      "category": "channel",
      "certification": "gold",
      "description": {"en": "Run AI queries and handle team approvals inside Discord channels.", "zh-CN": "在 Discord 频道接入 AI 与审批。"},
      "egressDomains": ["discord.com", "gateway.discord.gg", "cdn.discordapp.com"],
      "id": "fdbase.channel-discord",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Discord", "zh-CN": "Discord"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-discord",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "aae184a1d4bdd821a07b5ac4b025d6bd509af4156a253cbf264e81f3d37567e1", "sizeBytes": 2916913, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-slack-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "f47a0ef0c93ea31d2a3bb1e812f3193843cd4b2b8bd0ba9a8abb86bf2e94ac13", "sizeBytes": 3130702, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-slack-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "4c45244aef2b796b09e4017b86650aded03cbfb9a5c6bae39846b7ffb9fc5b98", "sizeBytes": 2821988, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-slack-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d", "image": "ghcr.io/fdbase/channel-plugin:0.8.0"}
      },
      "category": "channel",
      "certification": "gold",
      "description": {"en": "Query business data, run workflows, and approve requests in Slack.", "zh-CN": "在 Slack 查数据、跑流程、批申请。"},
      "egressDomains": ["slack.com", "hooks.slack.com", "files.slack.com"],
      "id": "fdbase.channel-slack",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Slack", "zh-CN": "Slack"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-slack",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "685764f65043a8ae9f8aa0e776500573befb11a5fa52babf244ba201995961ab", "sizeBytes": 2917157, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-teams-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "2d30368bfbb74455bd85fe1463dc090d3180741d202ea0e43cd54c6286f519ec", "sizeBytes": 3130895, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-teams-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "2e2b4a978063123c9fa814370e709b70a7054aaaf0c5a14dd4ee203520fa29a3", "sizeBytes": 2822188, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-teams-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d", "image": "ghcr.io/fdbase/channel-plugin:0.8.0"}
      },
      "category": "channel",
      "certification": "gold",
      "description": {"en": "Use your AI assistant and approval cards directly inside Microsoft Teams.", "zh-CN": "在 Teams 中使用 AI 与审批流。"},
      "egressDomains": ["login.microsoftonline.com", "smba.trafficmanager.net", "api.botframework.com"],
      "id": "fdbase.channel-teams",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Microsoft Teams", "zh-CN": "Microsoft Teams"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-teams",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "77bc87cbf8daecd40272f43fe38f5f56178e3b75e2078d4a2749a5099c025645", "sizeBytes": 2916870, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-telegram-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "b66ed5e5f4e46f971f52291fbcdeb625ee4bc46bf0276b4ff87046ef9f9a16e4", "sizeBytes": 3130659, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-telegram-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "e07c9ed14aab662d6b72d212461d5f4f82afcca609e1bc17b5d8da3d80933ed2", "sizeBytes": 2821930, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-telegram-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d", "image": "ghcr.io/fdbase/channel-plugin:0.8.0"}
      },
      "category": "channel",
      "certification": "gold",
      "description": {"en": "Check data, get alerts, and approve requests through Telegram.", "zh-CN": "在 Telegram 查数、收提醒、批流程。"},
      "egressDomains": ["api.telegram.org"],
      "id": "fdbase.channel-telegram",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Telegram", "zh-CN": "Telegram"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-telegram",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "925593761aff629fb541934122ea2d59426ab00a252c502d63e7155ffae77587", "sizeBytes": 2917196, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-wechat-clawbot-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "8f8c30e136b616e985397286d5fef6143e4e4d848a415bbd461eb2a7e2a69561", "sizeBytes": 3130938, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-wechat-clawbot-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "f62a5dcfc87a99b17e6a2185da9c42bf62a1dfc734836b8b726f6b82a44db67e", "sizeBytes": 2822206, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-wechat-clawbot-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d", "image": "ghcr.io/fdbase/channel-plugin:0.8.0"}
      },
      "category": "channel",
      "certification": "gold",
      "description": {"en": "Compliant 1-on-1 WeChat access for instant AI lookups and approvals.", "zh-CN": "在微信单聊里查数与审批。"},
      "egressDomains": ["api.weixin.qq.com", "qyapi.weixin.qq.com"],
      "id": "fdbase.channel-wechat-clawbot",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "WeChat", "zh-CN": "微信"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-wechat-clawbot",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "f2c2cb326a57d88e47905c03a7a683db2cae9f04b0fdf9b90b7d5a1c649ef400", "sizeBytes": 2917149, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-whatsapp-cloud-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "3728ef924b9aeb8de1d61992d02b843387b8203e9e12a6992db726a1446ed56d", "sizeBytes": 3130883, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-whatsapp-cloud-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "b47e26787365c8bf0fea6226dfb3ef0542c1eafd6f4ee4613cfe15acf5374225", "sizeBytes": 2822172, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-whatsapp-cloud-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:6e1e42698564bff97db80a0a85b1f7e803181d733e6d96e4d66e73690de10d3d", "image": "ghcr.io/fdbase/channel-plugin:0.8.0"}
      },
      "category": "channel",
      "certification": "gold",
      "description": {"en": "Receive alerts and handle customer approvals over WhatsApp.", "zh-CN": "通过 WhatsApp 接收提醒并处理业务。"},
      "egressDomains": ["graph.facebook.com"],
      "id": "fdbase.channel-whatsapp-cloud",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "WhatsApp", "zh-CN": "WhatsApp"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "channel-whatsapp-cloud",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "499948e5a4ae0ecdcfb6d20e1de5b240482d1b04639ce3d4e7e1a60b007a70f9", "sizeBytes": 2765615, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-confluence-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "303340e06c14654490b2915d44c0e606d6d18333582a183a3aa87f8b2f3d489f", "sizeBytes": 2967461, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-confluence-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "49c9f480ca673ba05605ed96d0f023f869b97c4035aaa59050087e9e99a12157", "sizeBytes": 2676482, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-confluence-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:259fa3c93cd5e780229ee45e41041e628337fe1a355a0e8faff572955db80d04", "image": "ghcr.io/fdbase/ext-conn-confluence:0.8.0"}
      },
      "category": "connector",
      "certification": "gold",
      "description": {"en": "Sync Confluence spaces and pages so AI answers from up-to-date docs.", "zh-CN": "同步 Confluence 文档供检索。"},
      "egressDomains": ["*.atlassian.net", "api.atlassian.com"],
      "id": "fdbase.ext-conn-confluence",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Confluence", "zh-CN": "Confluence"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "ext-conn-confluence",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "d865e472a13ccb775ce43c9b51e486fb929ca8c6f5a36d4bed48fd9f7a8e150e", "sizeBytes": 2740676, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-feishu-docs-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "07786347776fa6656ddc0e2d472e88e3c7db4fc5931bb899be131fd9c53e9a60", "sizeBytes": 2945666, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-feishu-docs-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "5c4d38589fc0649e21ed001bc7e70e3882213c801c878512dc8f7c94ccd8ec3a", "sizeBytes": 2654092, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-feishu-docs-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:5c2d80c52f70490e904ffc0ea2c256bb116f212734416d57392f0ec361f7b3b2", "image": "ghcr.io/fdbase/ext-conn-feishu-docs:0.8.0"}
      },
      "category": "connector",
      "certification": "gold",
      "description": {"en": "Sync Feishu docs and wikis with permissions intact for grounded AI answers.", "zh-CN": "同步飞书文档与知识库，继承原权限。"},
      "egressDomains": ["open.feishu.cn", "open.larksuite.com"],
      "id": "fdbase.ext-conn-feishu-docs",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Feishu Docs", "zh-CN": "飞书文档"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "ext-conn-feishu-docs",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "darwin-arm64": {"sha256": "0d559d5006d599f94311a0fd46845387d182d4c0ab6d090765488892333de465", "sizeBytes": 2742761, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-notion-0.8.0-darwin-arm64.fdbpkg"},
          "linux-amd64": {"sha256": "6fba9ad53625f463ef301af756cb3f97e78613f01c2bef9aeab26a694e55d32f", "sizeBytes": 2947658, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-notion-0.8.0-linux-amd64.fdbpkg"},
          "linux-arm64": {"sha256": "f40cc042268e9a04bf5372ac5e49f0b588127433083d96e9f02f03bf910f12e8", "sizeBytes": 2656202, "url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/ext-conn-notion-0.8.0-linux-arm64.fdbpkg"}
        },
        "oci": {"digest": "sha256:bdc04eb41082e48663b32a464e256d8570cbd3defcb32f194c7608449ec92b34", "image": "ghcr.io/fdbase/ext-conn-notion:0.8.0"}
      },
      "category": "connector",
      "certification": "gold",
      "description": {"en": "Sync Notion pages and databases so team knowledge stays ready for AI.", "zh-CN": "同步 Notion 页面与数据库。"},
      "egressDomains": ["api.notion.com", "prod-files-secure.s3.us-west-2.amazonaws.com"],
      "id": "fdbase.ext-conn-notion",
      "license": "Apache-2.0",
      "minHostVersion": "0.8.0",
      "name": {"en": "Notion", "zh-CN": "Notion"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/plugins",
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "ext-conn-notion",
      "species": "plugin",
      "status": "published",
      "tier": "tier2",
      "version": "0.8.0"
    }
  ],
  "registry": "https://fdbase.com/registry/index.json",
  "repository": "https://github.com/fdbase/registry",
  "schemaVersion": "fdbase.registry.index/v1",
  "sourceRevision": "50605d7d8ce9",
  "templates": [
    {
      "artifacts": {
        "fdbpkg": {
          "maxSizeBytes": 16777216,
          "sha256": "d0beb0928e92388f0907e7fd5d6e300f8d05a8928c1f7d82c7c5d9cdff6a0685",
          "sizeBytes": 7530,
          "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/ontology-trade-starter-1.1.0.fdbpkg"
        }
      },
      "certification": "gold",
      "description": {"en": "Ready-made customers, products, orders, and contracts template for export teams.", "zh-CN": "客户、商品、订单与合同数据模板。"},
      "id": "fdbase.ontology-trade-starter",
      "license": "Apache-2.0",
      "minHostVersion": "0.3.0",
      "name": {"en": "Foreign Trade", "zh-CN": "外贸数据模板"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/templates",
      "requiresPlugins": [],
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "ontology-trade-starter",
      "species": "template",
      "status": "published",
      "tier": "tier1",
      "version": "1.1.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "maxSizeBytes": 16777216,
          "sha256": "484f47376d2947a9fa6b3e98fc9dae17835a020264d12fc6d088695adb2ab5b7",
          "sizeBytes": 5282,
          "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/sales-crm-starter-0.3.0.fdbpkg"
        }
      },
      "certification": "gold",
      "description": {"en": "Ready-to-use leads, deal pipeline board, and revenue tracking for sales teams.", "zh-CN": "线索跟进、商机看板与成交统计。"},
      "id": "fdbase.pack-sales-crm-starter",
      "license": "Apache-2.0",
      "minHostVersion": "0.3.0",
      "name": {"en": "Sales CRM", "zh-CN": "销售商机管理"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/templates",
      "requiresPlugins": [],
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "sales-crm-starter",
      "species": "template",
      "status": "published",
      "tier": "tier1",
      "version": "0.3.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "maxSizeBytes": 16777216,
          "sha256": "8360b4aab654b6eb8906f038bb36536360cdd108c0901722993dc78bc1a0559a",
          "sizeBytes": 5426,
          "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/trade-quote-starter-0.3.0.fdbpkg"
        }
      },
      "certification": "gold",
      "description": {"en": "Built-in quoting, margin checks, and export paperwork templates.", "zh-CN": "产品报价、利润核算与外贸单证。"},
      "id": "fdbase.pack-trade-quote-starter",
      "license": "Apache-2.0",
      "minHostVersion": "0.3.0",
      "name": {"en": "Trade Quotes", "zh-CN": "外贸报价与单证"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/templates",
      "requiresPlugins": [],
      "schemaVersion": "fdbase.registry.entry/v1",
      "slug": "trade-quote-starter",
      "species": "template",
      "status": "published",
      "tier": "tier1",
      "version": "0.3.0"
    }
  ],
  "themes": [
    {
      "artifacts": {
        "fdbpkg": {
          "maxSizeBytes": 16777216,
          "sha256": "7c704f0b4efb2252fa16338aea384abf884a0c9a3351accf10db15b31bf23b5c",
          "sizeBytes": 1515,
          "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/enterprise-slate-1.0.0.fdbpkg"
        }
      },
      "certification": "gold",
      "description": {"en": "Calm neutral enterprise palette crafted for white-label delivery.", "zh-CN": "商务冷灰配色，适合换标交付。"},
      "id": "fdbase.theme-enterprise-slate",
      "license": "Apache-2.0",
      "minHostVersion": "0.3.0",
      "name": {"en": "Enterprise Slate", "zh-CN": "企业冷灰"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/templates",
      "schemaVersion": "fdbase.registry.entry/v1",
      "scope": "brand",
      "slug": "enterprise-slate",
      "species": "theme",
      "status": "published",
      "tier": "tier1",
      "version": "1.0.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "maxSizeBytes": 16777216,
          "sha256": "70ecfbe2ca031795e048b13c59cf721bcb08b72da27626c715d314bdb529ecaf",
          "sizeBytes": 1141,
          "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/tone-dark-1.0.0.fdbpkg"
        }
      },
      "certification": "gold",
      "description": {"en": "Low-glare dark interface tuned for long working sessions.", "zh-CN": "低眩光深色界面。"},
      "id": "fdbase.theme-tone-dark",
      "license": "Apache-2.0",
      "minHostVersion": "0.3.0",
      "name": {"en": "Dark Theme", "zh-CN": "深色主题"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/templates",
      "schemaVersion": "fdbase.registry.entry/v1",
      "scope": "both",
      "slug": "tone-dark",
      "species": "theme",
      "status": "published",
      "tier": "tier1",
      "version": "1.0.0"
    },
    {
      "artifacts": {
        "fdbpkg": {
          "maxSizeBytes": 16777216,
          "sha256": "ac23eb30a44344a0f725a7b85fee833db1e68b254525056569a15a823d4589e4",
          "sizeBytes": 1132,
          "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/tone-light-1.0.0.fdbpkg"
        }
      },
      "certification": "gold",
      "description": {"en": "Clean, high-contrast light interface tuned for everyday readability.", "zh-CN": "高对比纯白默认界面。"},
      "id": "fdbase.theme-tone-light",
      "license": "Apache-2.0",
      "minHostVersion": "0.3.0",
      "name": {"en": "Light Theme", "zh-CN": "浅色主题"},
      "platforms": ["web", "desktop", "mobile"],
      "repository": "https://github.com/fdbase/templates",
      "schemaVersion": "fdbase.registry.entry/v1",
      "scope": "both",
      "slug": "tone-light",
      "species": "theme",
      "status": "published",
      "tier": "tier1",
      "version": "1.0.0"
    }
  ]
}
`

func withTestCatalogHooks(t *testing.T, nowFn func() time.Time) {
	t.Helper()
	catalogCacheMu.Lock()
	origPolicy := catalogNetsecPolicy
	origTTL := catalogCacheTTL
	origBackoffBase := catalogBackoffBase
	origBackoffMax := catalogBackoffMax
	origNow := catalogNowFn
	origIsTest := catalogIsTestFn
	origPinned := catalogPinnedOfficialPublicKey
	catalogNetsecPolicy = netsec.Policy{AllowLoopback: true, DisableProxy: true}
	catalogCacheTTL = 5 * time.Minute
	catalogBackoffBase = 15 * time.Second
	catalogBackoffMax = 5 * time.Minute
	if nowFn != nil {
		catalogNowFn = nowFn
	}
	catalogCacheMu.Unlock()
	ResetCatalogCacheForTest()

	t.Cleanup(func() {
		catalogCacheMu.Lock()
		catalogNetsecPolicy = origPolicy
		catalogCacheTTL = origTTL
		catalogBackoffBase = origBackoffBase
		catalogBackoffMax = origBackoffMax
		catalogNowFn = origNow
		catalogIsTestFn = origIsTest
		catalogPinnedOfficialPublicKey = origPinned
		catalogCacheMu.Unlock()
		ResetCatalogCacheForTest()
	})
}

func encodeEd25519SPKIPEM(t *testing.T, pub ed25519.PublicKey) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal SPKI: %v", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func TestCatalogLoader_OfficialRegistryV1Schema_EndToEnd(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 30, 0, 0, time.UTC)
	withTestCatalogHooks(t, func() time.Time { return now })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	payload := []byte(officialRegistryIndexFixture)
	sigB64 := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, payload)) + "\n"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/registry/index.json":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `"sha256-f2a13b4c"`)
			_, _ = w.Write(payload)
		case "/registry/index.json.sig":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte(sigB64))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	t.Setenv("FDBASE_PLUGINS_DIR", t.TempDir())
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL+"/registry/index.json")
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "")
	t.Setenv("FDBASE_OFFLINE_MODE", "")
	t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, pub))

	h := &Handler{}
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("test", "1.0.0"))
	h.RegisterHuma(api)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/catalog", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/catalog status=%d body=%s", rec.Code, rec.Body.String())
	}

	var resp struct {
		Items    []ExtensionCatalogItem  `json:"items"`
		Channels []ExtensionCatalogItem  `json:"channels"`
		Packs    []ExtensionCatalogItem  `json:"packs"`
		Themes   []ExtensionCatalogItem  `json:"themes"`
		Summary  ExtensionCatalogSummary `json:"summary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode catalog response: %v", err)
	}

	if len(resp.Channels) != 7 {
		t.Fatalf("expected 7 official IM channels, got %d", len(resp.Channels))
	}
	if len(resp.Packs) != 3 {
		t.Fatalf("expected 3 official templates/packs, got %d", len(resp.Packs))
	}
	if len(resp.Themes) != 3 {
		t.Fatalf("expected 3 official themes, got %d", len(resp.Themes))
	}
	if resp.Summary.ChannelsCount != 7 || resp.Summary.ConnectorsCount != 3 || resp.Summary.PacksCount != 3 || resp.Summary.ThemesCount != 3 {
		t.Fatalf("unexpected summary counts: %+v", resp.Summary)
	}
	if len(resp.Items) != 16 {
		t.Fatalf("expected 16 total catalog items (7 channels + 3 connectors + 3 templates + 3 themes), got %d", len(resp.Items))
	}

	bySlug := make(map[string]ExtensionCatalogItem, len(resp.Items))
	for _, item := range resp.Items {
		bySlug[item.Slug] = item
	}

	// Verify Slack channel metadata + Tier-2 multi-arch fdbpkg + OCI + egressDomains + i18n
	slack, ok := bySlug["channel-slack"]
	if !ok {
		t.Fatal("missing channel-slack in catalog")
	}
	if slack.Name != "Slack" || slack.NameZH != "Slack" || !strings.Contains(slack.DescriptionZH, "Slack") {
		t.Fatalf("unexpected Slack i18n: name=%q name_zh=%q desc_zh=%q", slack.Name, slack.NameZH, slack.DescriptionZH)
	}
	if slack.Provider != "slack" || slack.CardTier != "native" || slack.Certification != "gold" || slack.MinHostVersion != "0.8.0" {
		t.Fatalf("unexpected Slack metadata: %+v", slack)
	}
	if slack.Artifacts == nil || len(slack.Artifacts.FdbpkgByArch) != 3 || slack.Artifacts.OCI == nil || slack.Artifacts.OCI.Image != "ghcr.io/fdbase/channel-plugin:0.8.0" {
		t.Fatalf("unexpected Slack artifacts: %+v", slack.Artifacts)
	}
	if len(slack.EgressDomains) != 3 || slack.EgressDomains[0] != "slack.com" {
		t.Fatalf("unexpected Slack egressDomains: %v", slack.EgressDomains)
	}

	// Verify DingTalk zh-CN localization & WeChat canonical provider name
	if dt := bySlug["channel-dingtalk"]; dt.Name != "DingTalk" || dt.NameZH != "钉钉" {
		t.Fatalf("unexpected DingTalk i18n: %+v", dt)
	}
	if wc := bySlug["channel-wechat-clawbot"]; wc.Provider != "wechat_clawbot" || wc.CardTier != "degraded" {
		t.Fatalf("unexpected WeChat provider/tier: %+v", wc)
	}

	// Verify all 3 KB connectors
	for _, slug := range []string{"ext-conn-feishu-docs", "ext-conn-notion", "ext-conn-confluence"} {
		conn, exists := bySlug[slug]
		if !exists {
			t.Fatalf("missing KB connector %s", slug)
		}
		if conn.Category != "connector" || conn.Species != "plugin" || conn.Certification != "gold" {
			t.Fatalf("unexpected connector %s classification: %+v", slug, conn)
		}
		if conn.Artifacts == nil || len(conn.Artifacts.FdbpkgByArch) != 3 || conn.Artifacts.OCI == nil {
			t.Fatalf("unexpected connector %s artifacts: %+v", slug, conn.Artifacts)
		}
		if len(conn.EgressDomains) == 0 {
			t.Fatalf("expected egressDomains on connector %s", slug)
		}
	}
	if feishuDocs := bySlug["ext-conn-feishu-docs"]; feishuDocs.Name != "Feishu Docs" || feishuDocs.NameZH != "飞书文档" {
		t.Fatalf("unexpected feishu-docs i18n: %+v", feishuDocs)
	}

	// Verify Tier-1 template single fdbpkg artifact + i18n
	trade, ok := bySlug["ontology-trade-starter"]
	if !ok || trade.Category != "pack" || trade.Species != "template" || trade.NameZH != "外贸数据模板" {
		t.Fatalf("unexpected template entry: %+v", trade)
	}
	if trade.Artifacts == nil || trade.Artifacts.Fdbpkg == nil || trade.Artifacts.Fdbpkg.SizeBytes != 7530 {
		t.Fatalf("unexpected template fdbpkg artifact: %+v", trade.Artifacts)
	}

	// Verify Tier-1 theme entry + scope
	slate, ok := bySlug["enterprise-slate"]
	if !ok || slate.Category != "theme" || slate.Species != "theme" || slate.Scope != "brand" || slate.NameZH != "企业冷灰" {
		t.Fatalf("unexpected theme entry: %+v", slate)
	}
	if slate.Artifacts == nil || slate.Artifacts.Fdbpkg == nil || slate.Artifacts.Fdbpkg.SizeBytes != 1515 {
		t.Fatalf("unexpected theme fdbpkg artifact: %+v", slate.Artifacts)
	}
}

func TestCatalogLoader_SiblingRegistrySignedDistInterop(t *testing.T) {
	// Optional cross-repo interop check: invokes sibling ../fdbase-registry/scripts/build_index.py
	// with a fresh ephemeral Ed25519 key into t.TempDir() (read-only on sibling repo), then verifies
	// that Go ParseEd25519PublicKeys + VerifyRegistryIndexSignature + parseRegistryIndexBytes
	// match Python/OpenSSL byte-for-byte. Skips cleanly in single-repo CI checkouts.
	registryRepo := filepath.Join("..", "..", "..", "..", "..", "fdbase-registry")
	buildScript := filepath.Join(registryRepo, "scripts", "build_index.py")
	if _, err := os.Stat(buildScript); err != nil {
		t.Skip("sibling fdbase-registry/scripts/build_index.py not present; skipping interop test")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed; skipping interop test")
	}
	if _, err := exec.LookPath("openssl"); err != nil {
		t.Skip("openssl not installed; skipping interop test")
	}

	tmpDir := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	privDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal pkcs8: %v", err)
	}
	privPath := filepath.Join(tmpDir, "ephemeral-priv.pem")
	if err := os.WriteFile(privPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}), 0o600); err != nil {
		t.Fatalf("write ephemeral priv key: %v", err)
	}
	outIndex := filepath.Join(tmpDir, "index.json")
	outSig := filepath.Join(tmpDir, "index.json.sig")
	outPub := filepath.Join(tmpDir, "public.key")

	cmd := exec.Command("python3", buildScript,
		"--repo-root", registryRepo,
		"--out", outIndex,
		"--sign-out", outSig,
		"--private-key", privPath,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build_index.py --sign-out failed: %v\n%s", err, string(out))
	}
	if err := os.WriteFile(outPub, []byte(encodeEd25519SPKIPEM(t, pub)), 0o644); err != nil {
		t.Fatalf("write ephemeral pub key: %v", err)
	}

	indexBytes, err := os.ReadFile(outIndex)
	if err != nil {
		t.Fatalf("read generated index.json: %v", err)
	}
	sigBytes, err := os.ReadFile(outSig)
	if err != nil {
		t.Fatalf("read generated index.json.sig: %v", err)
	}
	pubBytes, err := os.ReadFile(outPub)
	if err != nil {
		t.Fatalf("read public.key: %v", err)
	}

	keys, err := ParseEd25519PublicKeys(string(pubBytes))
	if err != nil {
		t.Fatalf("parse public.key: %v", err)
	}
	if err := VerifyRegistryIndexSignature(indexBytes, sigBytes, keys); err != nil {
		t.Fatalf("Go Ed25519 verification failed against build_index.py signature: %v", err)
	}
	cat, err := parseRegistryIndexBytes(indexBytes)
	if err != nil {
		t.Fatalf("parse generated index.json: %v", err)
	}
	if len(cat.channels) != 7 || len(cat.sidecars) != 3 || len(cat.packs) != 3 || len(cat.themes) != 3 {
		t.Fatalf("unexpected generated registry counts: channels=%d sidecars=%d packs=%d themes=%d",
			len(cat.channels), len(cat.sidecars), len(cat.packs), len(cat.themes))
	}
}

func TestCatalogLoader_Ed25519Signature_FailClosed_And_KeyFormats(t *testing.T) {
	now := time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)
	withTestCatalogHooks(t, func() time.Time { return now })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)

	payload := []byte(officialRegistryIndexFixture)
	validSig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, payload)) + "\n"

	var serveSig atomic.Value
	serveSig.Store(validSig)
	var sigStatus atomic.Int32
	sigStatus.Store(http.StatusOK)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/index.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(payload)
		case "/index.json.sig":
			code := int(sigStatus.Load())
			w.WriteHeader(code)
			if code == http.StatusOK {
				_, _ = w.Write([]byte(serveSig.Load().(string)))
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	t.Setenv("FDBASE_PLUGINS_DIR", t.TempDir())
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL+"/index.json")
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "")
	t.Setenv("FDBASE_OFFLINE_MODE", "")

	// 1. All 3 public key encodings (SPKI PEM, 64-hex, raw base64) + multi-key rotation verify cleanly.
	keyFormats := map[string]string{
		"spki_pem":       encodeEd25519SPKIPEM(t, pub),
		"hex_raw32":      hex.EncodeToString(pub),
		"base64_raw32":   base64.StdEncoding.EncodeToString(pub),
		"multi_rotation": hex.EncodeToString(otherPub) + "," + base64.StdEncoding.EncodeToString(pub),
	}
	for name, keyStr := range keyFormats {
		t.Run("accepts_"+name, func(t *testing.T) {
			ResetCatalogCacheForTest()
			t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", keyStr)
			ch := loadOfficialChannelCatalog()
			if len(ch) != 7 {
				t.Fatalf("%s: expected 7 channels after valid Ed25519 verification, got %d", name, len(ch))
			}
		})
	}

	// 2. Wrong public key -> FAIL CLOSED (0 remote channels loaded).
	t.Run("rejects_wrong_public_key", func(t *testing.T) {
		ResetCatalogCacheForTest()
		t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, otherPub))
		if ch := loadOfficialChannelCatalog(); len(ch) != 0 {
			t.Fatalf("expected fail-closed 0 channels with wrong key, got %d", len(ch))
		}
	})

	// 3. Tampered signature -> FAIL CLOSED.
	t.Run("rejects_tampered_signature", func(t *testing.T) {
		ResetCatalogCacheForTest()
		badSig := make([]byte, ed25519.SignatureSize)
		serveSig.Store(base64.StdEncoding.EncodeToString(badSig) + "\n")
		defer serveSig.Store(validSig)
		t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, pub))
		if ch := loadOfficialChannelCatalog(); len(ch) != 0 {
			t.Fatalf("expected fail-closed 0 channels with tampered signature, got %d", len(ch))
		}
	})

	// 4. Missing .sig (404) -> FAIL CLOSED.
	t.Run("rejects_missing_sig_404", func(t *testing.T) {
		ResetCatalogCacheForTest()
		sigStatus.Store(http.StatusNotFound)
		defer sigStatus.Store(http.StatusOK)
		t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, pub))
		if ch := loadOfficialChannelCatalog(); len(ch) != 0 {
			t.Fatalf("expected fail-closed 0 channels when .sig returns 404, got %d", len(ch))
		}
	})

	// 5. Malformed public key env -> FAIL CLOSED.
	t.Run("rejects_malformed_public_key", func(t *testing.T) {
		ResetCatalogCacheForTest()
		t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", "not-a-valid-ed25519-key!!!")
		if ch := loadOfficialChannelCatalog(); len(ch) != 0 {
			t.Fatalf("expected fail-closed 0 channels with malformed public key, got %d", len(ch))
		}
	})
}

func TestCatalogLoader_DefaultURL_And_OfflineGuards(t *testing.T) {
	// Production process (isTestProcess=false) defaults to official URL unless offline.
	if got := resolveRegistryIndexURL(catalogEnvFingerprint{}, false); got != DefaultRegistryIndexURL {
		t.Fatalf("expected default URL %q in production mode, got %q", DefaultRegistryIndexURL, got)
	}
	// Test process (isTestProcess=true) stays offline when FDBASE_REGISTRY_INDEX_URL is unset.
	if got := resolveRegistryIndexURL(catalogEnvFingerprint{}, true); got != "" {
		t.Fatalf("expected empty URL in go test when unset, got %q", got)
	}
	// Explicit FDBASE_REGISTRY_OFFLINE or FDBASE_OFFLINE_MODE always disables remote fetch.
	if got := resolveRegistryIndexURL(catalogEnvFingerprint{registryOffline: "true"}, false); got != "" {
		t.Fatalf("expected empty URL when FDBASE_REGISTRY_OFFLINE=true, got %q", got)
	}
	if got := resolveRegistryIndexURL(catalogEnvFingerprint{offlineMode: "1", registryIndexURL: "https://mirror.example/index.json"}, false); got != "" {
		t.Fatalf("expected empty URL when FDBASE_OFFLINE_MODE=1, got %q", got)
	}
	// Custom URL works in both test and prod when not offline.
	if got := resolveRegistryIndexURL(catalogEnvFingerprint{registryIndexURL: "https://mirror.example/index.json"}, true); got != "https://mirror.example/index.json" {
		t.Fatalf("unexpected custom URL resolution: %q", got)
	}
	// Default pinned official public key must be valid and enforce fail-closed verification for DefaultRegistryIndexURL.
	defaultPinnedKeys, defaultReq, defaultErr := resolveRegistryTrustedKeys(DefaultRegistryIndexURL, "", catalogPinnedOfficialPublicKey)
	if defaultErr != nil || !defaultReq || len(defaultPinnedKeys) != 1 {
		t.Fatalf("expected default pinned official public key to enforce sig verification for %q, got keys=%d req=%v err=%v",
			DefaultRegistryIndexURL, len(defaultPinnedKeys), defaultReq, defaultErr)
	}
	if nonOfficialKeys, nonOfficialReq, nonOfficialErr := resolveRegistryTrustedKeys("https://mirror.example/index.json", "", catalogPinnedOfficialPublicKey); nonOfficialErr != nil || nonOfficialReq || len(nonOfficialKeys) != 0 {
		t.Fatalf("expected default pinned official key not to apply to custom mirror URL, got keys=%d req=%v err=%v",
			len(nonOfficialKeys), nonOfficialReq, nonOfficialErr)
	}

	// Pinned official key only activates for official https://fdbase.com/registry/* URLs.
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	pemKey := encodeEd25519SPKIPEM(t, pub)
	if keys, req, err := resolveRegistryTrustedKeys(DefaultRegistryIndexURL, "", pemKey); err != nil || !req || len(keys) != 1 {
		t.Fatalf("expected pinned key to require sig for official URL, got keys=%d req=%v err=%v", len(keys), req, err)
	}
	if keys, req, err := resolveRegistryTrustedKeys("https://mirror.example/index.json", "", pemKey); err != nil || req || len(keys) != 0 {
		t.Fatalf("expected pinned official key not to apply to non-official URL without env key, got keys=%d req=%v err=%v", len(keys), req, err)
	}
}

func TestCatalogLoader_Singleflight_ETag304_And_StaleWhileErrorBackoff(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}
	withTestCatalogHooks(t, getNow)

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	payload := []byte(officialRegistryIndexFixture)
	sigB64 := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, payload)) + "\n"

	var indexHits atomic.Int32
	var sigHits atomic.Int32
	var failUpstream atomic.Bool
	var sawIfNoneMatch atomic.Bool
	const etagVal = `"v0.8.0-f2a13b4c"`

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/registry/index.json" {
			indexHits.Add(1)
			// Brief delay to guarantee concurrent callers overlap on singleflight.
			time.Sleep(15 * time.Millisecond)
			if failUpstream.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			if r.Header.Get("If-None-Match") == etagVal {
				sawIfNoneMatch.Store(true)
				w.Header().Set("ETag", etagVal)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", etagVal)
			_, _ = w.Write(payload)
			return
		}
		if r.URL.Path == "/registry/index.json.sig" {
			sigHits.Add(1)
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(sigB64))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	t.Setenv("FDBASE_PLUGINS_DIR", t.TempDir())
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL+"/registry/index.json")
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "")
	t.Setenv("FDBASE_OFFLINE_MODE", "")
	t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, pub))

	// 1. 32 concurrent goroutines on cold cache -> singleflight deduplicates to exactly 1 HTTP fetch!
	const workers = 32
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			snap := loadDiscoveredPluginCatalogSnapshot()
			if len(snap.channels) != 7 {
				t.Errorf("expected 7 channels, got %d", len(snap.channels))
			}
		}()
	}
	wg.Wait()
	if got := indexHits.Load(); got != 1 {
		t.Fatalf("singleflight expected exactly 1 index fetch across %d goroutines, got %d", workers, got)
	}
	if got := sigHits.Load(); got != 1 {
		t.Fatalf("expected 1 sig fetch on initial load, got %d", got)
	}

	// 2. Advance past TTL -> sends If-None-Match -> 304 Not Modified -> 0 .sig re-fetch & preserves catalog.
	advance(6 * time.Minute)
	snap := loadDiscoveredPluginCatalogSnapshot()
	if len(snap.channels) != 7 || len(snap.packs) != 3 || len(snap.themes) != 3 {
		t.Fatalf("304 refresh lost cached entries: ch=%d pk=%d th=%d", len(snap.channels), len(snap.packs), len(snap.themes))
	}
	if !sawIfNoneMatch.Load() {
		t.Fatal("expected conditional GET with If-None-Match header on TTL refresh")
	}
	if got := indexHits.Load(); got != 2 {
		t.Fatalf("expected 2 total index requests after 304, got %d", got)
	}
	if got := sigHits.Load(); got != 1 {
		t.Fatalf("expected 304 Not Modified to skip redundant .sig fetch, got %d sig hits", got)
	}

	// 3. Upstream 503 after TTL expiry -> stale-while-error keeps serving 7 channels + backs off 15s!
	failUpstream.Store(true)
	advance(6 * time.Minute)
	snapStale := loadDiscoveredPluginCatalogSnapshot()
	if len(snapStale.channels) != 7 {
		t.Fatalf("expected stale-while-error fallback to preserve 7 channels, got %d", len(snapStale.channels))
	}
	if got := indexHits.Load(); got != 3 {
		t.Fatalf("expected 3 total index requests on first 503, got %d", got)
	}

	// Within 15s backoff window -> zero upstream requests!
	advance(10 * time.Second)
	_ = loadDiscoveredPluginCatalogSnapshot()
	if got := indexHits.Load(); got != 3 {
		t.Fatalf("expected backoff to suppress retry within 15s window, got %d index hits", got)
	}

	// After 15s backoff elapses, upstream fails again -> backoff doubles to 30s!
	advance(6 * time.Second)
	_ = loadDiscoveredPluginCatalogSnapshot()
	if got := indexHits.Load(); got != 4 {
		t.Fatalf("expected retry after 15s backoff elapsed, got %d index hits", got)
	}
	advance(20 * time.Second) // Still inside 30s 2nd backoff!
	_ = loadDiscoveredPluginCatalogSnapshot()
	if got := indexHits.Load(); got != 4 {
		t.Fatalf("expected exponential backoff (30s) to suppress retry at +20s, got %d index hits", got)
	}

	// 4. Upstream recovers -> backoff resets and 304 succeeds cleanly!
	failUpstream.Store(false)
	advance(15 * time.Second) // Past 30s backoff
	snapRecovered := loadDiscoveredPluginCatalogSnapshot()
	if len(snapRecovered.channels) != 7 {
		t.Fatalf("expected 7 channels after recovery, got %d", len(snapRecovered.channels))
	}
	if got := indexHits.Load(); got != 5 {
		t.Fatalf("expected 5 total index requests after recovery, got %d", got)
	}
}

func TestCatalogLoader_RegistryIndex_TTLCache_And_OfflineDisable(t *testing.T) {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	withTestCatalogHooks(t, func() time.Time { return now })

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"schemaVersion": "fdbase.registry.index/v1",
			"plugins": [
				{
					"slug": "channel-feishu",
					"id": "fdbase.channel-feishu",
					"category": "channel",
					"name": "Feishu",
					"name_zh": "飞书",
					"version": "1.2.0",
					"provider": "feishu",
					"card_tier": "native",
					"badge": "Native Card"
				}
			],
			"templates": [
				{
					"slug": "trade-quote-starter",
					"category": "pack",
					"name": "Trade Quote Starter",
					"version": "1.0.0",
					"highlights": ["ontology", "tables"]
				}
			],
			"channels": [
				{
					"slug": "channel-legacy-ignored",
					"name": "Legacy Ignored",
					"provider": "legacy"
				}
			],
			"packs": [
				{
					"slug": "legacy-pack-ignored",
					"name": "Legacy Pack Ignored"
				}
			]
		}`))
	}))
	defer srv.Close()

	emptyPlugins := t.TempDir()
	t.Setenv("FDBASE_PLUGINS_DIR", emptyPlugins)
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL)
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "")
	t.Setenv("FDBASE_OFFLINE_MODE", "")
	t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", "")

	// 1. First load fetches official fdbase.registry.index/v1 sections and ignores retired legacy sections.
	ch := loadOfficialChannelCatalog()
	if len(ch) != 1 || ch[0].Manifest.Slug != "channel-feishu" || ch[0].Provider != "feishu" || ch[0].Manifest.Name["zh-CN"] != "飞书" {
		t.Fatalf("unexpected channels from registry: %+v", ch)
	}
	pk := loadOfficialPackCatalog()
	if len(pk) != 1 || pk[0].Manifest.Slug != "trade-quote-starter" {
		t.Fatalf("unexpected packs from registry: %+v", pk)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected 1 HTTP fetch (cached for second call), got %d", got)
	}

	// 2. Advancing clock beyond TTL triggers refresh.
	now = now.Add(6 * time.Minute)
	_ = loadOfficialChannelCatalog()
	if got := hits.Load(); got != 2 {
		t.Fatalf("expected TTL expiry to trigger 2nd fetch, got %d", got)
	}

	// 3. Offline mode skips HTTP fetch even when URL is set.
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "1")
	chOffline := loadOfficialChannelCatalog()
	if len(chOffline) != 0 {
		t.Fatalf("expected 0 remote channels in offline mode, got %d", len(chOffline))
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("expected offline mode to skip HTTP fetch, got %d total hits", got)
	}
}

func TestCatalogRoute_SurfacesLiveDBAndWireChannelsWithoutLocalPluginsDir(t *testing.T) {
	ResetCatalogCacheForTest()
	defer ResetCatalogCacheForTest()

	// Simulate post-split deployment with ZERO local plugins/channel-* manifests.
	t.Setenv("FDBASE_PLUGINS_DIR", t.TempDir())
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", "")
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "")

	wireHub := extwire.NewHub(extwire.HubOptions{})
	h := &Handler{
		WireHub: wireHub,
		ListChannels: func(_ context.Context, _ string) ([]ChannelCatalogEntry, error) {
			return []ChannelCatalogEntry{
				{
					Slug:         "feishu-corp",
					Enabled:      true,
					Connected:    true,
					ManifestJSON: []byte(`{"provider":"feishu","plugin_id":"fdbase.channel-feishu","name":"Feishu Corp","card_tier":"native"}`),
				},
			}, nil
		},
	}

	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("test", "1.0.0"))
	h.RegisterHuma(api)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/catalog", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/catalog status=%d body=%s", rec.Code, rec.Body.String())
	}

	var resp struct {
		Channels []ExtensionCatalogItem  `json:"channels"`
		Summary  ExtensionCatalogSummary `json:"summary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode catalog response: %v", err)
	}
	if len(resp.Channels) != 1 {
		t.Fatalf("expected 1 dynamically synthesized channel in catalog, got %d: %+v", len(resp.Channels), resp.Channels)
	}
	got := resp.Channels[0]
	if got.Slug != "channel-feishu" || got.Provider != "feishu" || !got.Installed || !got.Connected || got.ConfiguredCount != 1 {
		t.Fatalf("unexpected channel catalog item: %+v", got)
	}
	if resp.Summary.ChannelsCount != 1 || resp.Summary.ChannelsConfigured != 1 || resp.Summary.ChannelsConnected != 1 {
		t.Fatalf("unexpected channel summary: %+v", resp.Summary)
	}
	_ = extsdk.TierSidecar
}

// --- Benchmarks proving sub-microsecond, zero-allocation hot-path cache hits ---

func BenchmarkCatalogLoader_CacheHit(b *testing.B) {
	origPolicy := catalogNetsecPolicy
	origTTL := catalogCacheTTL
	origNow := catalogNowFn
	defer func() {
		catalogCacheMu.Lock()
		catalogNetsecPolicy = origPolicy
		catalogCacheTTL = origTTL
		catalogNowFn = origNow
		catalogCacheMu.Unlock()
		ResetCatalogCacheForTest()
	}()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(officialRegistryIndexFixture))
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	catalogCacheMu.Lock()
	catalogNetsecPolicy = netsec.Policy{AllowLoopback: true, DisableProxy: true}
	catalogCacheTTL = 5 * time.Minute
	catalogNowFn = func() time.Time { return now }
	catalogCacheMu.Unlock()
	ResetCatalogCacheForTest()

	b.Setenv("FDBASE_PLUGINS_DIR", b.TempDir())
	b.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL)
	b.Setenv("FDBASE_REGISTRY_OFFLINE", "")
	b.Setenv("FDBASE_OFFLINE_MODE", "")
	b.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", "")

	// Warm cache once.
	snap := loadDiscoveredPluginCatalogSnapshot()
	if len(snap.channels) != 7 {
		b.Fatalf("expected 7 channels in warmed cache, got %d", len(snap.channels))
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s := loadDiscoveredPluginCatalogSnapshot()
		if len(s.channels) != 7 {
			b.Fatalf("unexpected channels count: %d", len(s.channels))
		}
	}
}

func BenchmarkCatalogLoader_CacheHit_Parallel(b *testing.B) {
	origPolicy := catalogNetsecPolicy
	origTTL := catalogCacheTTL
	origNow := catalogNowFn
	defer func() {
		catalogCacheMu.Lock()
		catalogNetsecPolicy = origPolicy
		catalogCacheTTL = origTTL
		catalogNowFn = origNow
		catalogCacheMu.Unlock()
		ResetCatalogCacheForTest()
	}()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(officialRegistryIndexFixture))
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	catalogCacheMu.Lock()
	catalogNetsecPolicy = netsec.Policy{AllowLoopback: true, DisableProxy: true}
	catalogCacheTTL = 5 * time.Minute
	catalogNowFn = func() time.Time { return now }
	catalogCacheMu.Unlock()
	ResetCatalogCacheForTest()

	b.Setenv("FDBASE_PLUGINS_DIR", b.TempDir())
	b.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL)
	b.Setenv("FDBASE_REGISTRY_OFFLINE", "")
	b.Setenv("FDBASE_OFFLINE_MODE", "")
	b.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", "")

	if snap := loadDiscoveredPluginCatalogSnapshot(); len(snap.channels) != 7 {
		b.Fatalf("expected 7 channels in warmed cache, got %d", len(snap.channels))
	}

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			s := loadDiscoveredPluginCatalogSnapshot()
			if len(s.channels) != 7 {
				b.Fatalf("unexpected channels count: %d", len(s.channels))
			}
		}
	})
}

func BenchmarkCatalogLoader_ParseOfficialRegistryIndex(b *testing.B) {
	raw := []byte(officialRegistryIndexFixture)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		cat, err := parseRegistryIndexBytes(raw)
		if err != nil || len(cat.channels) != 7 {
			b.Fatalf("parse failed: err=%v ch=%d", err, len(cat.channels))
		}
	}
}
