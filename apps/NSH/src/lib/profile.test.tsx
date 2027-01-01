import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import { setLocalePreference } from "./i18n";
import { setNativeBridgeForTest } from "./native";
import {
  applyProfileOverride,
  hasCustomProfileOverride,
  loadUserProfileOverrides,
  MAX_AVATAR_DATA_URL_BYTES,
  PREF_USER_PROFILES,
  profileEditorOpen,
  profileOverrideKey,
  resetUserProfileOverride,
  sanitizeProfileOverride,
  saveUserProfileOverride,
  userProfileOverrides,
} from "./profile";
import {
  activeServerId,
  authToken,
  bootState,
  currentUser,
  disconnectRemoteServer,
  hasCustomCurrentProfile,
  resetCurrentUserProfile,
  servers,
  updateCurrentUserProfile,
  visibleToasts,
} from "./store";
import type { LocalUserProfileOverride, UserAvatarTone, UserProfile } from "./types";

const BASE_USER: UserProfile = {
  id: "local-owner",
  email: "local@fdbase.local",
  name: "Local Machine",
  avatar_url: "https://example.com/default.png",
  role: "owner",
};

test("sanitizeProfileOverride clips lengths, validates tone whitelist, and filters invalid or oversized data URLs", () => {
  const longName = "  " + "A".repeat(55) + "  ";
  const longNote = "  " + "你".repeat(75) + "  ";
  const validPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  const sanitized = sanitizeProfileOverride({
    displayName: longName,
    statusNote: longNote,
    avatarTone: "cobalt",
    avatarDataUrl: validPng,
  });

  expect(sanitized.displayName).toBe("A".repeat(40));
  expect(sanitized.statusNote).toBe("你".repeat(60));
  expect(sanitized.avatarTone).toBe("cobalt");
  expect(sanitized.avatarDataUrl).toBe(validPng);

  const invalidTone = sanitizeProfileOverride({
    avatarTone: "neon-pink" as unknown as UserAvatarTone,
    displayName: "   ",
    statusNote: "   ",
  });
  expect(invalidTone.avatarTone).toBeUndefined();
  expect(invalidTone.displayName).toBeUndefined();
  expect(invalidTone.statusNote).toBeUndefined();

  const nonImageUrl = sanitizeProfileOverride({
    avatarDataUrl: "https://cdn.example.com/avatar.png",
  });
  expect(nonImageUrl.avatarDataUrl).toBeUndefined();

  const nonImageDataUrl = sanitizeProfileOverride({
    avatarDataUrl: "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=",
  });
  expect(nonImageDataUrl.avatarDataUrl).toBeUndefined();

  const oversizedDataUrl = sanitizeProfileOverride({
    avatarDataUrl: "data:image/png;base64," + "A".repeat(MAX_AVATAR_DATA_URL_BYTES),
  });
  expect(oversizedDataUrl.avatarDataUrl).toBeUndefined();

  const clearedAvatar = sanitizeProfileOverride({
    avatarDataUrl: null,
  });
  expect(clearedAvatar.avatarDataUrl).toBeNull();
});

test("applyProfileOverride preserves base when empty and merges custom fields when present", () => {
  expect(applyProfileOverride(BASE_USER, null)).toBe(BASE_USER);
  expect(applyProfileOverride(BASE_USER, undefined)).toBe(BASE_USER);
  expect(applyProfileOverride(BASE_USER, {})).toBe(BASE_USER);
  expect(applyProfileOverride(BASE_USER, { displayName: "   ", avatarTone: "auto" })).toBe(
    BASE_USER,
  );

  const validDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const merged = applyProfileOverride(BASE_USER, {
    displayName: "Ada Lovelace",
    avatarDataUrl: validDataUrl,
    avatarTone: "plum",
    statusNote: "Shipping Stage 1",
  });

  expect(merged).not.toBe(BASE_USER);
  expect(merged.name).toBe("Ada Lovelace");
  expect(merged.avatar_url).toBe(validDataUrl);
  expect(merged.avatar_tone).toBe("plum");
  expect(merged.status_note).toBe("Shipping Stage 1");
  expect(merged.email).toBe(BASE_USER.email);

  const statusOnly = applyProfileOverride(BASE_USER, {
    statusNote: "Deep work",
  });
  expect(statusOnly.name).toBe(BASE_USER.name);
  expect(statusOnly.avatar_url).toBe(BASE_USER.avatar_url);
  expect(statusOnly.status_note).toBe("Deep work");

  const clearedAvatar = applyProfileOverride(BASE_USER, {
    avatarDataUrl: null,
  });
  expect(clearedAvatar.name).toBe(BASE_USER.name);
  expect(clearedAvatar.avatar_url).toBeNull();
});

test("saveUserProfileOverride, loadUserProfileOverrides, and resetUserProfileOverride round-trip via Storage and clean up empty entries", async () => {
  await Storage.removeItem(PREF_USER_PROFILES);
  userProfileOverrides.set({});
  expect(profileEditorOpen()).toBe(false);

  const key = profileOverrideKey("local", "local-owner");
  expect(key).toBe("local:local-owner");
  expect(hasCustomProfileOverride("local", "local-owner")).toBe(false);

  const saved = await saveUserProfileOverride("local", "local-owner", {
    displayName: "Grace Hopper",
    avatarTone: "sage",
    statusNote: "Debugging",
  });

  expect(saved.displayName).toBe("Grace Hopper");
  expect(saved.avatarTone).toBe("sage");
  expect(saved.statusNote).toBe("Debugging");
  expect(typeof saved.updatedAt).toBe("string");
  expect(hasCustomProfileOverride("local", "local-owner")).toBe(true);

  const persistedRaw = await Storage.getItem(PREF_USER_PROFILES);
  expect(persistedRaw).not.toBeNull();
  const parsed = JSON.parse(persistedRaw!) as Record<string, LocalUserProfileOverride>;
  expect(parsed[key]?.displayName).toBe("Grace Hopper");

  // Simulate cold restart by clearing in-memory signal and reloading from Storage
  userProfileOverrides.set({});
  expect(hasCustomProfileOverride("local", "local-owner")).toBe(false);
  await loadUserProfileOverrides();
  expect(hasCustomProfileOverride("local", "local-owner")).toBe(true);
  expect(userProfileOverrides()[key]?.displayName).toBe("Grace Hopper");
  expect(userProfileOverrides()[key]?.avatarTone).toBe("sage");

  // Patching all fields back to empty/default removes the key from state & Storage
  const emptied = await saveUserProfileOverride("local", "local-owner", {
    displayName: "   ",
    avatarTone: "auto",
    statusNote: "",
    avatarDataUrl: null,
  });
  expect(emptied).toEqual({});
  expect(hasCustomProfileOverride("local", "local-owner")).toBe(false);
  expect(userProfileOverrides()[key]).toBeUndefined();
  const afterCleanRaw = await Storage.getItem(PREF_USER_PROFILES);
  expect(JSON.parse(afterCleanRaw ?? "{}")).toEqual({});

  // Save again and test explicit reset
  await saveUserProfileOverride("srv-2", "user-9", {
    displayName: "Linus",
  });
  expect(hasCustomProfileOverride("srv-2", "user-9")).toBe(true);
  await resetUserProfileOverride("srv-2", "user-9");
  expect(hasCustomProfileOverride("srv-2", "user-9")).toBe(false);
  expect(userProfileOverrides()["srv-2:user-9"]).toBeUndefined();

  // Corrupt JSON in Storage degrades silently to empty map
  await Storage.setItem(PREF_USER_PROFILES, "{not-valid-json");
  await loadUserProfileOverrides();
  expect(userProfileOverrides()).toEqual({});

  await Storage.removeItem(PREF_USER_PROFILES);
});

test("store currentUser preserves locale switching when uncustomized and reacts to update/reset", async () => {
  await Storage.removeItem(PREF_USER_PROFILES);
  userProfileOverrides.set({});
  activeServerId.set("local");
  currentUser.set({ id: "local-owner", email: "local@fdbase.local", name: "" });

  setLocalePreference("zh-CN", false);
  expect(currentUser().name).toBe("我的本机");
  expect(hasCustomCurrentProfile()).toBe(false);

  setLocalePreference("en", false);
  expect(currentUser().name).toBe("This Mac");
  expect(hasCustomCurrentProfile()).toBe(false);

  await updateCurrentUserProfile({
    displayName: "Dahuang",
    avatarTone: "amber",
    statusNote: "In flow",
  });
  expect(hasCustomCurrentProfile()).toBe(true);
  expect(currentUser().name).toBe("Dahuang");
  expect(currentUser().avatar_tone).toBe("amber");
  expect(currentUser().status_note).toBe("In flow");

  await resetCurrentUserProfile();
  expect(hasCustomCurrentProfile()).toBe(false);
  expect(currentUser().name).toBe("This Mac");
  expect(currentUser().status_note).toBeUndefined();

  setLocalePreference("zh-CN", false);
  expect(currentUser().name).toBe("我的本机");
  await Storage.removeItem(PREF_USER_PROFILES);
});

test("disconnectRemoteServer clears vault secret, switches to local or onboarding, and pushes toast", async () => {
  const deletedKeys: string[] = [];
  setNativeBridgeForTest({
    vaultDeleteSecret: async (key) => {
      deletedKeys.push(key);
      return true;
    },
    appStatePatch: async (patch) => patch,
    localServerEnsureReady: async () => ({
      phase: "running",
      url: "http://127.0.0.1:8787",
      dataDir: "/tmp/fdbase",
      bundledAvailable: true,
      token: null,
    }),
    localServerExchangeSession: async () => ({
      token: "",
      user: {},
    }),
  });

  try {
    setLocalePreference("en", false);

    // No-op when active server is local
    servers.set([
      {
        id: "local",
        name: "",
        origin: "http://127.0.0.1:8787",
        isLocal: true,
        hasToken: true,
      },
      {
        id: "remote-1",
        name: "Team Cloud",
        origin: "https://team.fdbase.example",
        isLocal: false,
        hasToken: true,
      },
    ]);
    activeServerId.set("local");
    await disconnectRemoteServer();
    expect(deletedKeys).toEqual([]);

    // Remote server disconnects and switches back to local when local server exists
    activeServerId.set("remote-1");
    authToken.set("remote-token-1");
    bootState.set("ready");
    await disconnectRemoteServer();
    expect(deletedKeys).toEqual(["server:remote-1:token"]);
    expect(activeServerId()).toBe("local");
    expect(servers().find((s) => s.id === "remote-1")?.hasToken).toBe(false);
    expect(visibleToasts().some((item) => item.record.title === "Signed out of remote account")).toBe(
      true,
    );

    // Remote server disconnects cleanly when no local server exists -> onboarding
    deletedKeys.length = 0;
    servers.set([
      {
        id: "remote-only",
        name: "Remote Only",
        origin: "https://remote.fdbase.example",
        isLocal: false,
        hasToken: true,
      },
    ]);
    activeServerId.set("remote-only");
    authToken.set("secret-token");
    bootState.set("ready");

    await disconnectRemoteServer();
    expect(deletedKeys).toEqual(["server:remote-only:token"]);
    expect(authToken()).toBeNull();
    expect(bootState()).toBe("onboarding");
    expect(servers()[0]?.hasToken).toBe(false);
  } finally {
    setNativeBridgeForTest(null);
    activeServerId.set("local");
    bootState.set("ready");
    setLocalePreference("zh-CN", false);
  }
});
