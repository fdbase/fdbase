/**
 * electron-builder `afterPack` hook:
 * 1. Standard macOS Inside-Out signing for bundled native binaries:
 *    - `Contents/Helpers/fdbase-edge` (minimal `build/entitlements.edge.plist`)
 *    - `Contents/Helpers/fdbase` (local server binary)
 *    - `Contents/Resources/pg17/` (shared libs `.dylib`/`.so` first, then `bin/*` executables)
 *    across BOTH `developer-id-explicit` and `developer-id-auto` (`CSC_LINK`), awaiting
 *    `packager.codeSigningInfo.value` first so electron-builder's temporary keychain is
 *    created and passed via `--keychain` before `codesign` runs.
 * 2. Local / unsigned ad-hoc macOS build safety: when no Developer ID certificate or
 *    `CSC_LINK` is configured (or `identity === "-"`), disable Hardened Runtime on the
 *    ad-hoc bundle signature so macOS arm64 library validation does not reject loading
 *    `Electron Framework.framework` (`TeamIdentifier=not set`).
 *
 * NEVER uses recursive deep signing flags and NEVER mutates Mach-O binary headers.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const EDGE_HELPER_SIGN_IGNORE = "Contents/Helpers/fdbase-edge$";
export const LOCAL_HELPER_SIGN_IGNORE = "Contents/Helpers/fdbase$";
export const PG17_SIGN_IGNORE = "Contents/Resources/pg17/";

export function appendSignIgnore(macOpts, pattern) {
  if (!macOpts || typeof macOpts !== "object") return;
  const existing = macOpts.signIgnore;
  if (Array.isArray(existing)) {
    if (!existing.includes(pattern)) existing.push(pattern);
  } else if (typeof existing === "string" && existing.length > 0) {
    macOpts.signIgnore = existing === pattern ? [existing] : [existing, pattern];
  } else {
    macOpts.signIgnore = [pattern];
  }
}

export function discoverKeychainIdentity(keychainFile, execFn = execFileSync) {
  try {
    const args = ["find-identity", "-v", "-p", "codesigning", ...(keychainFile ? [keychainFile] : [])];
    const out = String(execFn("/usr/bin/security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    const devIdMatch = out.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(Developer ID Application:[^"]+)"/m);
    if (devIdMatch) return devIdMatch[2] || devIdMatch[1];
    const anyMatch = out.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/m);
    return anyMatch ? (anyMatch[2] || anyMatch[1]) : "";
  } catch {
    return "";
  }
}

export function hasKeychainSigningIdentity(env = process.env, execFn = execFileSync) {
  const autoDiscover = (env.CSC_IDENTITY_AUTO_DISCOVERY ?? "").trim().toLowerCase();
  if (autoDiscover === "false" || autoDiscover === "0") {
    return false;
  }
  return Boolean(discoverKeychainIdentity(undefined, execFn));
}

export function resolveMacSigningPlan(context, env = process.env, execFn = execFileSync) {
  const macOpts = context?.packager?.platformSpecificBuildOptions;
  const explicitNull = macOpts?.identity === null;
  const identity =
    env.APPLE_SIGNING_IDENTITY?.trim() ||
    env.CSC_NAME?.trim() ||
    (typeof macOpts?.identity === "string" ? macOpts.identity.trim() : "") ||
    "";

  if (identity && identity !== "-") {
    return { mode: "developer-id-explicit", identity };
  }
  if (identity === "-") {
    return { mode: "ad-hoc", identity: "-" };
  }
  if (explicitNull) {
    return { mode: "disabled-null", identity: "" };
  }
  const hasCscLink = Boolean(env.CSC_LINK?.trim());
  if (hasCscLink || hasKeychainSigningIdentity(env, execFn)) {
    return { mode: "developer-id-auto", identity: "" };
  }
  if (context?.packager?.forceCodeSigning) {
    return { mode: "force-sign-missing", identity: "" };
  }
  return { mode: "ad-hoc", identity: "-" };
}

function collectPg17SignTargets(pg17Dir) {
  const sharedLibs = [];
  const executables = [];
  if (!fs.existsSync(pg17Dir)) return { sharedLibs, executables };

  const walkLibs = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "bin") walkLibs(full);
      } else if (entry.isFile() && /\.(?:dylib|so)(?:\.\d+)*$/i.test(entry.name)) {
        sharedLibs.push(full);
      }
    }
  };
  walkLibs(pg17Dir);

  const binDir = path.join(pg17Dir, "bin");
  if (fs.existsSync(binDir)) {
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const full = path.join(binDir, entry.name);
      fs.chmodSync(full, 0o755);
      executables.push(full);
    }
  }
  sharedLibs.sort();
  executables.sort();
  return { sharedLibs, executables };
}

function signTarget(execFn, targetPath, { identity, hardened, entitlements, keychainFile, stdio }) {
  const args = ["--force", "--sign", identity];
  if (hardened) {
    args.push("--options", "runtime", "--timestamp");
  }
  if (entitlements) {
    args.push("--entitlements", entitlements);
  }
  if (keychainFile) {
    args.push("--keychain", keychainFile);
  }
  args.push(targetPath);
  execFn("codesign", args, { stdio });
}

export default async function afterPack(context) {
  const targetPlatform = context?.electronPlatformName;
  const hostPlatform = context?.hostPlatform ?? process.platform;
  if (targetPlatform !== "darwin" || hostPlatform !== "darwin") {
    return;
  }

  const execFn = context?.execFn ?? execFileSync;
  const env = context?.env ?? process.env;
  const appName = context.packager.appInfo.productFilename;
  const appBundle = path.join(context.appOutDir, `${appName}.app`);
  const edgeHelperPath = path.join(appBundle, "Contents", "Helpers", "fdbase-edge");
  const localHelperPath = path.join(appBundle, "Contents", "Helpers", "fdbase");
  const pg17Dir = path.join(appBundle, "Contents", "Resources", "pg17");
  const edgeEntitlements = path.resolve(context.packager.projectDir, "build", "entitlements.edge.plist");
  const macOpts = context.packager.platformSpecificBuildOptions;
  const plan = resolveMacSigningPlan(context, env, execFn);
  const hasEdgeHelper = fs.existsSync(edgeHelperPath);
  const hasLocalHelper = fs.existsSync(localHelperPath);
  const pg17Targets = collectPg17SignTargets(pg17Dir);
  const hasPg17 = pg17Targets.sharedLibs.length > 0 || pg17Targets.executables.length > 0;

  if (hasEdgeHelper) {
    fs.chmodSync(edgeHelperPath, 0o755);
  } else {
    console.warn(`afterPack: fdbase-edge helper not found at ${edgeHelperPath}; skipping helper sign`);
  }
  if (hasLocalHelper) {
    fs.chmodSync(localHelperPath, 0o755);
  }

  if (plan.mode === "developer-id-explicit" || plan.mode === "developer-id-auto") {
    if (hasEdgeHelper || hasLocalHelper || hasPg17) {
      // Force electron-builder's lazy temporary keychain creation before running codesign.
      const csi = await context.packager?.codeSigningInfo?.value;
      const keychainFile = typeof csi?.keychainFile === "string" && csi.keychainFile.trim()
        ? csi.keychainFile.trim()
        : undefined;
      const resolvedIdentity = plan.identity || discoverKeychainIdentity(keychainFile, execFn);
      if (!resolvedIdentity) {
        throw new Error(
          `afterPack: Developer ID signing active (${plan.mode}) but no valid codesigning identity found` +
          (keychainFile ? ` in keychain ${keychainFile}` : ""),
        );
      }
      if (hasEdgeHelper) {
        signTarget(execFn, edgeHelperPath, {
          identity: resolvedIdentity,
          hardened: true,
          entitlements: edgeEntitlements,
          keychainFile,
          stdio: "inherit",
        });
        appendSignIgnore(macOpts, EDGE_HELPER_SIGN_IGNORE);
        console.log(`afterPack: Inside-Out signed ${edgeHelperPath} with ${resolvedIdentity}`);
      }
      if (hasLocalHelper) {
        signTarget(execFn, localHelperPath, {
          identity: resolvedIdentity,
          hardened: true,
          keychainFile,
          stdio: "inherit",
        });
        appendSignIgnore(macOpts, LOCAL_HELPER_SIGN_IGNORE);
        console.log(`afterPack: Inside-Out signed ${localHelperPath} with ${resolvedIdentity}`);
      }
      if (hasPg17) {
        for (const libPath of pg17Targets.sharedLibs) {
          signTarget(execFn, libPath, { identity: resolvedIdentity, hardened: true, keychainFile, stdio: "inherit" });
        }
        for (const binPath of pg17Targets.executables) {
          signTarget(execFn, binPath, { identity: resolvedIdentity, hardened: true, keychainFile, stdio: "inherit" });
        }
        appendSignIgnore(macOpts, PG17_SIGN_IGNORE);
        console.log(`afterPack: Inside-Out signed pg17 runtime (${pg17Targets.sharedLibs.length} libs, ${pg17Targets.executables.length} bins)`);
      }
    }
    return;
  }

  if (plan.mode === "force-sign-missing") {
    return;
  }

  const adHocSign = (targetPath, entitlements) => {
    try {
      signTarget(execFn, targetPath, { identity: "-", hardened: false, entitlements, stdio: "pipe" });
    } catch (err) {
      console.warn(`afterPack: ad-hoc codesign warning (${path.basename(targetPath)}): ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (hasEdgeHelper) {
    adHocSign(edgeHelperPath, edgeEntitlements);
    console.log(`afterPack: ad-hoc signed ${edgeHelperPath} (no Developer ID configured)`);
  }
  if (hasLocalHelper) {
    adHocSign(localHelperPath, undefined);
    console.log(`afterPack: ad-hoc signed ${localHelperPath} (no Developer ID configured)`);
  }
  if (hasPg17) {
    for (const libPath of pg17Targets.sharedLibs) adHocSign(libPath, undefined);
    for (const binPath of pg17Targets.executables) adHocSign(binPath, undefined);
    console.log(`afterPack: ad-hoc signed pg17 runtime (${pg17Targets.sharedLibs.length} libs, ${pg17Targets.executables.length} bins)`);
  }

  if (plan.mode === "ad-hoc" && macOpts && typeof macOpts === "object") {
    macOpts.identity = "-";
    macOpts.hardenedRuntime = false;
    macOpts.timestamp = "none";
    macOpts.notarize = false;
    if (hasEdgeHelper) appendSignIgnore(macOpts, EDGE_HELPER_SIGN_IGNORE);
    if (hasLocalHelper) appendSignIgnore(macOpts, LOCAL_HELPER_SIGN_IGNORE);
    if (hasPg17) appendSignIgnore(macOpts, PG17_SIGN_IGNORE);
    console.log("afterPack: configured ad-hoc macOS signing without Hardened Runtime (no Developer ID configured)");
  }
}
