/**
 * Local user profile customization state, sanitization, persistence, and avatar picking.
 * Keeps per-(serverId, userId) display name, avatar data URL, tone, and status note in NSH Storage
 * without mutating default localized user profiles when no custom override is set.
 */
import { Picker, signal, Storage } from "nsh";
import type { LocalUserProfileOverride, UserAvatarTone, UserProfile } from "./types";

export const PREF_USER_PROFILES = "fdbase.pref.userProfiles";
export const MAX_AVATAR_DATA_URL_BYTES = 262_144;

const MAX_DISPLAY_NAME_CHARS = 40;
const MAX_STATUS_NOTE_CHARS = 60;
const MAX_AVATAR_RAW_BYTES = Math.floor(((MAX_AVATAR_DATA_URL_BYTES - 64) * 3) / 4);

const VALID_AVATAR_TONES = new Set<UserAvatarTone>([
  "auto",
  "ink",
  "slate",
  "cobalt",
  "sage",
  "amber",
  "plum",
]);

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export const profileEditorOpen = signal<boolean>(false);
export const userProfileOverrides = signal<Record<string, LocalUserProfileOverride>>({});

export function profileOverrideKey(serverId: string, userId: string): string {
  return `${serverId}:${userId}`;
}

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const chars = Array.from(trimmed);
  return chars.length <= maxChars ? trimmed : chars.slice(0, maxChars).join("");
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const parts: string[] = [];
  let i = 0;
  while (i + 2 < len) {
    const triple = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(
      BASE64_ALPHABET[(triple >> 18) & 0x3f],
      BASE64_ALPHABET[(triple >> 12) & 0x3f],
      BASE64_ALPHABET[(triple >> 6) & 0x3f],
      BASE64_ALPHABET[triple & 0x3f],
    );
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = bytes[i];
    parts.push(
      BASE64_ALPHABET[(b0 >> 2) & 0x3f],
      BASE64_ALPHABET[(b0 << 4) & 0x3f],
      "==",
    );
  } else if (rem === 2) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    parts.push(
      BASE64_ALPHABET[(b0 >> 2) & 0x3f],
      BASE64_ALPHABET[((b0 << 4) | (b1 >> 4)) & 0x3f],
      BASE64_ALPHABET[(b1 << 2) & 0x3f],
      "=",
    );
  }
  return parts.join("");
}

function isValidAvatarDataUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith("data:image/")) return false;
  return utf8ByteLength(trimmed) <= MAX_AVATAR_DATA_URL_BYTES;
}

function isOverrideEmpty(override?: LocalUserProfileOverride | null): boolean {
  if (!override) return true;
  const hasName = typeof override.displayName === "string" && override.displayName.length > 0;
  const hasStatus = typeof override.statusNote === "string" && override.statusNote.length > 0;
  const hasTone = override.avatarTone !== undefined && override.avatarTone !== "auto";
  const hasAvatar = typeof override.avatarDataUrl === "string" && override.avatarDataUrl.length > 0;
  return !hasName && !hasStatus && !hasTone && !hasAvatar;
}

export function sanitizeProfileOverride(
  input: Partial<LocalUserProfileOverride>,
): LocalUserProfileOverride {
  if (!input || typeof input !== "object") {
    return {};
  }
  const out: LocalUserProfileOverride = {};

  if (typeof input.displayName === "string") {
    const clipped = clipText(input.displayName, MAX_DISPLAY_NAME_CHARS);
    if (clipped) {
      out.displayName = clipped;
    }
  }

  if (typeof input.statusNote === "string") {
    const clipped = clipText(input.statusNote, MAX_STATUS_NOTE_CHARS);
    if (clipped) {
      out.statusNote = clipped;
    }
  }

  if (
    typeof input.avatarTone === "string" &&
    VALID_AVATAR_TONES.has(input.avatarTone as UserAvatarTone)
  ) {
    out.avatarTone = input.avatarTone as UserAvatarTone;
  }

  if (input.avatarDataUrl === null) {
    out.avatarDataUrl = null;
  } else if (typeof input.avatarDataUrl === "string") {
    const trimmed = input.avatarDataUrl.trim();
    if (isValidAvatarDataUrl(trimmed)) {
      out.avatarDataUrl = trimmed;
    }
  }

  if (typeof input.updatedAt === "string") {
    const trimmed = input.updatedAt.trim();
    if (trimmed) {
      out.updatedAt = trimmed;
    }
  }

  return out;
}

export function applyProfileOverride(
  base: UserProfile,
  override?: LocalUserProfileOverride | null,
): UserProfile {
  if (!override) return base;
  const sanitized = sanitizeProfileOverride(override);

  const hasName = typeof sanitized.displayName === "string" && sanitized.displayName.length > 0;
  const hasAvatar = sanitized.avatarDataUrl !== undefined;
  const hasTone = sanitized.avatarTone !== undefined && sanitized.avatarTone !== "auto";
  const hasStatus = typeof sanitized.statusNote === "string" && sanitized.statusNote.length > 0;

  if (!hasName && !hasAvatar && !hasTone && !hasStatus) {
    return base;
  }

  return {
    ...base,
    ...(hasName ? { name: sanitized.displayName! } : {}),
    ...(hasAvatar ? { avatar_url: sanitized.avatarDataUrl } : {}),
    ...(sanitized.avatarTone !== undefined ? { avatar_tone: sanitized.avatarTone } : {}),
    ...(hasStatus ? { status_note: sanitized.statusNote } : {}),
  };
}

export function hasCustomProfileOverride(serverId: string, userId: string): boolean {
  const entry = userProfileOverrides()[profileOverrideKey(serverId, userId)];
  return !isOverrideEmpty(entry);
}

export async function loadUserProfileOverrides(): Promise<void> {
  try {
    const raw = await Storage.getItem(PREF_USER_PROFILES);
    if (!raw) {
      userProfileOverrides.set({});
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      userProfileOverrides.set({});
      return;
    }
    const cleaned: Record<string, LocalUserProfileOverride> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const sanitized = sanitizeProfileOverride(value as Partial<LocalUserProfileOverride>);
      if (!isOverrideEmpty(sanitized)) {
        cleaned[key] = sanitized;
      }
    }
    userProfileOverrides.set(cleaned);
  } catch {
    userProfileOverrides.set({});
  }
}

export async function saveUserProfileOverride(
  serverId: string,
  userId: string,
  patch: Partial<LocalUserProfileOverride>,
): Promise<LocalUserProfileOverride> {
  const key = profileOverrideKey(serverId, userId);
  const current = userProfileOverrides();
  const prev = current[key] ?? {};
  const merged = sanitizeProfileOverride({ ...prev, ...patch });

  if (isOverrideEmpty(merged)) {
    const { [key]: _removed, ...rest } = current;
    userProfileOverrides.set(rest);
    try {
      await Storage.setItem(PREF_USER_PROFILES, JSON.stringify(rest));
    } catch {
      // ignore storage write errors
    }
    return {};
  }

  const record: LocalUserProfileOverride = {
    ...merged,
    updatedAt: new Date().toISOString(),
  };
  const next: Record<string, LocalUserProfileOverride> = {
    ...current,
    [key]: record,
  };
  userProfileOverrides.set(next);
  try {
    await Storage.setItem(PREF_USER_PROFILES, JSON.stringify(next));
  } catch {
    // ignore storage write errors
  }
  return record;
}

export async function resetUserProfileOverride(serverId: string, userId: string): Promise<void> {
  const key = profileOverrideKey(serverId, userId);
  const current = userProfileOverrides();
  const { [key]: _removed, ...rest } = current;
  userProfileOverrides.set(rest);
  try {
    await Storage.setItem(PREF_USER_PROFILES, JSON.stringify(rest));
  } catch {
    // ignore storage write errors
  }
}

export async function pickLocalAvatarDataUrl(): Promise<
  | { ok: true; dataUrl: string }
  | { ok: false; reason: "cancelled" | "too_large" | "unsupported" | "error"; message?: string }
> {
  try {
    const picked = await Picker.pickImages({
      multiple: false,
      maxDimension: 256,
      quality: 0.85,
      format: "compatible",
    });

    if (!Array.isArray(picked) || picked.length === 0) {
      return { ok: false, reason: "cancelled" };
    }

    const file = picked[0]?.file;
    if (!file) {
      return { ok: false, reason: "unsupported" };
    }

    const rawMime = typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
    const mime = rawMime || "image/jpeg";
    if (!mime.startsWith("image/")) {
      return { ok: false, reason: "unsupported" };
    }

    const arrayBuffer = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.byteLength === 0) {
      return { ok: false, reason: "unsupported" };
    }
    if (bytes.byteLength > MAX_AVATAR_RAW_BYTES) {
      return { ok: false, reason: "too_large" };
    }

    const b64 = uint8ArrayToBase64(bytes);
    const dataUrl = `data:${mime};base64,${b64}`;
    if (utf8ByteLength(dataUrl) > MAX_AVATAR_DATA_URL_BYTES) {
      return { ok: false, reason: "too_large" };
    }

    return { ok: true, dataUrl };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: "error", message };
  }
}
