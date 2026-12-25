import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import {
  inferProfileNavKeyFromExtension,
  isNavAllowedByDataProfile,
} from "../shell/profile-gating.ts";

describe("Profile Gating & Optional Backend Module Slugs (#200)", () => {
  it("maps channels, cloud-assets, kb-connectors, and git-kb in profile-gating SSOT", () => {
    assert.equal(inferProfileNavKeyFromExtension("ext-channels", ["channels"]), "channels");
    assert.equal(inferProfileNavKeyFromExtension("mod-channels"), "channels");
    assert.equal(inferProfileNavKeyFromExtension("channels"), "channels");
    assert.equal(
      inferProfileNavKeyFromExtension("mod-cloud-assets", ["cloud-assets"], "builtin:spaces"),
      "cloud_assets",
    );
    assert.equal(
      inferProfileNavKeyFromExtension("kb-connectors", ["ext-kb-connectors"], "builtin:spaces"),
      "kb_connectors",
    );
    assert.equal(
      inferProfileNavKeyFromExtension("mod-git-kb", ["ext-git"], "builtin:spaces"),
      "git_kb",
    );

    const empty = new Set<string>();
    // base profile includes collab alongside core Data Foundation modules, and excludes channels, cloud_assets, kb_connectors, git_kb, workflows, hub
    assert.equal(isNavAllowedByDataProfile("base", "collab", empty), true);
    assert.equal(isNavAllowedByDataProfile("base", "channels", empty), false);
    assert.equal(isNavAllowedByDataProfile("base", "cloud_assets", empty), false);
    assert.equal(isNavAllowedByDataProfile("base", "kb_connectors", empty), false);
    assert.equal(isNavAllowedByDataProfile("base", "git_kb", empty), false);
    assert.equal(isNavAllowedByDataProfile("base", "hub", empty), false);

    // fde profile allows kb_connectors & git_kb & workflows, while excluding channels, cloud_assets, hub
    assert.equal(isNavAllowedByDataProfile("fde", "kb_connectors", empty), true);
    assert.equal(isNavAllowedByDataProfile("fde", "git_kb", empty), true);
    assert.equal(isNavAllowedByDataProfile("fde", "workflows", empty), true);
    assert.equal(isNavAllowedByDataProfile("fde", "channels", empty), false);
    assert.equal(isNavAllowedByDataProfile("fde", "cloud_assets", empty), false);
    assert.equal(isNavAllowedByDataProfile("fde", "hub", empty), false);
  });

  it("hides SettingsChannelsTab, SpacesCloudTab, SpacesConnectorsTab, and builtin:hub in base profile with zero 404 entries", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      // Base profile with realistic backend DefaultProfile(ProfileBase) extensions inventory
      registry.applyUIManifest({
        profile: "base",
        capabilities: {},
        extensions: [
          { slug: "ontology", enabled: true },
          { slug: "connectors", enabled: true },
          { slug: "kb", enabled: true },
          { slug: "tables", enabled: true },
          { slug: "collab", enabled: true },
          { slug: "dev-studio", enabled: true },
        ],
        slots: [],
      });
      const caps = registry.getCapabilitiesSnapshot();
      assert.equal(caps.defaultNav, "ontology");
      assert.equal(caps.isNavEnabled("hub"), false);
      assert.equal(caps.isNavEnabled("workflows"), false);
      assert.equal(caps.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]), false);
      assert.equal(
        caps.isExtensionEnabled("mod-cloud-assets", ["ext-cloud-assets", "cloud-assets"]),
        false,
      );
      assert.equal(
        caps.isExtensionEnabled("kb-connectors", ["ext-kb-connectors", "kbconnectors"]),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );

      // Even without an extensions array in ui-manifest, base profile must still hide channels/cloud/kb-connectors/hub
      registry.applyUIManifest({
        profile: "base",
        capabilities: {},
        slots: [],
      });
      const noListCaps = registry.getCapabilitiesSnapshot();
      assert.equal(noListCaps.isNavEnabled("hub"), false);
      assert.equal(
        noListCaps.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]),
        false,
      );
      assert.equal(
        noListCaps.isExtensionEnabled("mod-cloud-assets", ["ext-cloud-assets", "cloud-assets"]),
        false,
      );
      assert.equal(
        noListCaps.isExtensionEnabled("kb-connectors", ["ext-kb-connectors", "kbconnectors"]),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
    } finally {
      dispose();
    }
  });

  it("shows spaces.kb-connectors in fde profile when enabled while hiding channels, cloud-assets, and hub", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      // Realistic backend DefaultProfile(ProfileFDE) extensions inventory (includes kb-connectors)
      registry.applyUIManifest({
        profile: "fde",
        capabilities: {},
        extensions: [
          { slug: "ontology", enabled: true },
          { slug: "connectors", enabled: true },
          { slug: "kb", enabled: true },
          { slug: "tables", enabled: true },
          { slug: "collab", enabled: true },
          { slug: "dev-studio", enabled: true },
          { slug: "workflows", enabled: true },
          { slug: "git-kb", enabled: true },
          { slug: "kb-connectors", enabled: true },
        ],
        slots: [],
      });
      const fdeCaps = registry.getCapabilitiesSnapshot();
      assert.equal(fdeCaps.defaultNav, "ontology");
      assert.equal(fdeCaps.isNavEnabled("workflows"), true);
      assert.equal(fdeCaps.isNavEnabled("hub"), false);
      assert.equal(
        fdeCaps.isExtensionEnabled("kb-connectors", ["ext-kb-connectors", "kbconnectors"]),
        true,
      );
      assert.equal(fdeCaps.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]), false);
      assert.equal(
        fdeCaps.isExtensionEnabled("mod-cloud-assets", ["ext-cloud-assets", "cloud-assets"]),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        true,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );

      // FDE with kb-connectors disabled via patch (omitted from extensions) must hide spaces.kb-connectors via strictGate
      registry.applyUIManifest({
        profile: "fde",
        capabilities: {},
        extensions: [
          { slug: "ontology", enabled: true },
          { slug: "workflows", enabled: true },
        ],
        slots: [],
      });
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
      assert.equal(
        registry
          .getCapabilitiesSnapshot()
          .isExtensionEnabled("kb-connectors", ["ext-kb-connectors", "kbconnectors"]),
        false,
      );
    } finally {
      dispose();
    }
  });

  it("strictly gates builtin:hub, SettingsChannelsTab, and spaces.kb-connectors in enterprise profile when omitted from manifest.extensions", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      // Enterprise with conversations, channels, kb-connectors omitted (e.g., disabled via FDBASE_PATCH_FILE)
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: {},
        extensions: [
          { slug: "kb", enabled: true },
          { slug: "tables", enabled: true },
          { slug: "ontology", enabled: true },
        ],
        slots: [],
      });
      const disabledCaps = registry.getCapabilitiesSnapshot();
      assert.equal(disabledCaps.isNavEnabled("hub"), false);
      assert.equal(disabledCaps.defaultNav, "ontology");
      assert.equal(
        disabledCaps.isExtensionEnabled("ext-conversations", [
          "mod-conversations",
          "conversations",
        ]),
        false,
      );
      assert.equal(
        disabledCaps.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]),
        false,
      );
      assert.equal(
        disabledCaps.isExtensionEnabled("kb-connectors", ["ext-kb-connectors", "kbconnectors"]),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );

      // Enterprise with channels & kb-connectors enabled -> all retained slots visible; excised hub, meetings & cloud stay absent
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: {},
        extensions: [
          { slug: "kb", enabled: true },
          { slug: "ontology", enabled: true },
          { slug: "meetings", enabled: true },
          { slug: "channels", enabled: true },
          { slug: "kb-connectors", enabled: true },
        ],
        slots: [],
      });
      const enabledCaps = registry.getCapabilitiesSnapshot();
      assert.equal(enabledCaps.isNavEnabled("hub"), false);
      assert.equal(enabledCaps.isNavEnabled("meetings"), false);
      assert.equal(enabledCaps.defaultNav, "ontology");
      assert.equal(
        enabledCaps.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]),
        true,
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        true,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        true,
      );
    } finally {
      dispose();
    }
  });
});
