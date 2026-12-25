import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import type * as ApprovalDetailPaneMod from "../components/approvals/ApprovalDetailPane.tsx";
import type * as ApprovalDiffViewerMod from "../components/approvals/ApprovalDiffViewer.tsx";
import type * as I18nMod from "../lib/i18n.tsx";
import type { EnrichedApprovalItem } from "../lib/api-gov-ops.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("Approvals Tone AI adoption", () => {
  let server: ViteDevServer;
  let i18nMod: typeof I18nMod;
  let approvalDetailMod: typeof ApprovalDetailPaneMod;
  let approvalDiffMod: typeof ApprovalDiffViewerMod;

  before(async () => {
    server = await createTestViteServer(WEB_ROOT);
    [i18nMod, approvalDetailMod, approvalDiffMod] = (await Promise.all([
      server.ssrLoadModule("/src/lib/i18n.tsx"),
      server.ssrLoadModule("/src/components/approvals/ApprovalDetailPane.tsx"),
      server.ssrLoadModule("/src/components/approvals/ApprovalDiffViewer.tsx"),
    ])) as [typeof I18nMod, typeof ApprovalDetailPaneMod, typeof ApprovalDiffViewerMod];
    await Promise.all([i18nMod.loadLocaleDict("zh-CN"), i18nMod.loadLocaleDict("en")]);
  });

  after(async () => {
    await server?.close();
  });

  it("renders ApprovalDetailPane with ToneApprovalCard and ApprovalDiffViewer with ToneInlineReview", () => {
    const sampleApproval: EnrichedApprovalItem = {
      id: "apr-1",
      org_id: "org-1",
      space_id: "sp-1",
      space_slug: "sales",
      kind: "tool_l3",
      title: "Update Q4 floor price",
      risk_level: "high",
      status: "pending",
      requested_by_name: "Pricing Bot",
      created_at: "2026-12-23T00:00:00Z",
      updated_at: "2026-12-23T00:00:00Z",
      payload: {
        before: { floor_price: "$120", margin_pct: "24%" },
        after: { floor_price: "$135", margin_pct: "28%" },
      },
      context_summary: {
        customer: "Northwind",
        table_slug: "quotes",
      },
    };

    const diffHtml = renderToStaticMarkup(
      React.createElement(approvalDiffMod.ApprovalDiffViewer, {
        item: sampleApproval,
        isZh: false,
      }),
    );
    assert.match(diffHtml, /data-slot="tone-inline-review"/);
    assert.match(diffHtml, /<del[^>]*>120<\/del>/);
    assert.match(diffHtml, /<ins[^>]*>135<\/ins>/);

    const detailHtml = renderToStaticMarkup(
      React.createElement(
        i18nMod.I18nProvider,
        { initialLocale: "en" },
        React.createElement(approvalDetailMod.ApprovalDetailPane, {
          item: sampleApproval,
          spaces: [
            {
              id: "sp-1",
              slug: "sales",
              name: "Sales",
              kind: "department",
              description: "",
              mount_path: "",
            },
          ],
          locale: "en-US",
          isZh: false,
          canDecide: true,
          noteValue: "",
          onNoteChange: () => {},
          submitting: false,
          batchBusy: false,
          onDecide: () => {},
          onCancel: () => {},
        }),
      ),
    );
    assert.match(detailHtml, /data-slot="tone-approval-card"/);
    assert.match(detailHtml, /data-slot="tone-inline-review"/);
  });
});
