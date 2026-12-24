import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_ROOT, "src", relPath), "utf8");
}

describe("Web Shell, Auth, Hub, Approvals, Settings & Fit-Out Tone UI v1.3 11-principle guards", () => {
  it("P0-01: AccountSecurityView and RuntimesPairedNodesSection avoid boxed icon wrappers next to titles", () => {
    const acct = readSrc("components/AccountSecurityView.tsx");
    const runtimes = readSrc("components/settings/runtimes/RuntimesPairedNodesSection.tsx");

    assert.equal(
      /inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-\[var\(--tone-radius-md\)\]/.test(
        acct,
      ),
      false,
      "AccountSecurityView should use bare icons aligned on the row rail instead of 32x32 boxed wrappers",
    );
    assert.equal(
      /inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-\[var\(--tone-radius-md\)\]/.test(
        runtimes,
      ),
      false,
      "RuntimesPairedNodesSection should render bare EcosystemLogo aligned with ProviderLogo rows",
    );
  });

  it("P0-04: Zero translucent /opacity surface modifiers and zero nested bordered cards in Fit-Out & Upgrade Console", () => {
    const palette = readSrc("components/CommandPalette.tsx");
    const approvals = readSrc("components/ApprovalsView.tsx");
    const timeline = readSrc("components/hub/ToolCallTimeline.tsx");
    const fitoutCenter = readSrc("components/fitout/FitoutCenterTab.tsx");
    const fitoutPlan = readSrc("components/fitout/FitoutPlanPreview.tsx");
    const upgradeConsole = readSrc(
      "components/settings/system-version/SystemUpgradeConsoleSection.tsx",
    );

    assert.equal(/bg-\[var\(--tone-[^\]]+\)\]\/\d+/.test(palette), false);
    assert.equal(/bg-\[var\(--tone-[^\]]+\)\]\/\d+/.test(approvals), false);
    assert.equal(/bg-\[var\(--tone-[^\]]+\)\]\/\d+/.test(timeline), false);
    assert.equal((fitoutCenter.match(/surface=\{false\}/g) ?? []).length >= 2, true);
    assert.equal(fitoutPlan.includes("<ToneCard"), false);
    assert.equal(
      /overflow-y-auto rounded-\[var\(--tone-radius-md\)\] border border-\[var\(--tone-border\)\]/.test(
        upgradeConsole,
      ),
      false,
    );
  });

  it("P0-05: Single primary CTA discipline across LoginView, ChannelListCard, FitoutCenterTab & SystemUpgradeConsoleSection", () => {
    const login = readSrc("components/LoginView.tsx");
    const channels = readSrc("components/settings/channels/ChannelListCard.tsx");
    const fitoutOverlay = readSrc("components/fitout/FitoutOverlayInspector.tsx");
    const upgradeConsole = readSrc(
      "components/settings/system-version/SystemUpgradeConsoleSection.tsx",
    );

    // Login manual OIDC fallback button must be secondary so it never competes with main Sign In CTA
    assert.match(login, /onClick=\{\(\) => void handleRedeemManualOidcCode\(\)\}/);
    assert.equal((login.match(/variant="primary"/g) ?? []).length, 2); // 1 per mutually-exclusive tab (password vs pair_code)

    // Channels footer add-plugin button demotes to secondary when empty state owns primary CTA
    assert.match(channels, /variant=\{channels\.length === 0 \? "secondary" : "primary"\}/);

    // FitoutOverlayInspector patch button stays secondary below primary Import Fit-Out CTA
    assert.equal(fitoutOverlay.includes('variant="primary"'), false);

    // SystemUpgradeConsoleSection demotes Apply button when Reload Page alert owns primary CTA
    assert.match(upgradeConsole, /variant=\{bootChangedVersion \? "secondary" : "primary"\}/);
  });

  it("P0-07 / P1-09 / P1-11: Honest copy, tabular metrics, WCAG AA warning ink, CJK IME preventDefault & focus rings", () => {
    const login = readSrc("components/LoginView.tsx");
    const gatewayCore = readSrc("components/settings/gateway/GatewayCoreForm.tsx");
    const toneShared = readSrc("shell/tone-blocks-shared.ts");
    const toneInteractive = readSrc("shell/tone-blocks-interactive.tsx");
    const channels = readSrc("components/settings/channels/ChannelListCard.tsx");

    // WCAG AA warning ink on text (never raw --tone-warning on light ground text)
    assert.equal(login.includes("text-[var(--tone-warning)]"), false);
    assert.match(login, /text-\[var\(--tone-warning-ink\)\]/);
    assert.equal(gatewayCore.includes("text-[var(--tone-warning)]"), false);
    assert.match(gatewayCore, /text-\[var\(--tone-warning-ink\)\]/);

    // CJK IME Enter guard calls preventDefault in LoginView form
    assert.match(
      login,
      /if \(e\.key === "Enter" && isImeComposing\(e\)\) \{\s*e\.preventDefault\(\);/,
    );

    // L1 Tone Blocks buttons include .tone-focus, mobile inputs >= 16px (text-base sm:text-xs), and tabular numerals
    assert.match(toneShared, /tabButton:\s*"tone-focus/);
    assert.match(toneShared, /actionButton:\s*"tone-focus/);
    assert.match(toneShared, /primaryButton:\s*"tone-focus/);
    assert.match(toneShared, /dangerButton:\s*"tone-focus/);
    assert.match(toneShared, /text-base text-\[var\(--tone-ink\)\].*sm:text-xs/);
    assert.match(toneInteractive, /"Submit Form"/);
    assert.match(toneInteractive, /tone-tabular px-3 py-2/);

    // Channel health badges avoid raw "OK" / "ERR" jargon
    assert.equal(channels.includes('ck.ok ? "OK" : "ERR"'), false);
  });
});
