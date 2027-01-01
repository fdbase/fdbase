/**
 * Validated `fdb://` deep-link dispatcher and cold-start queue flush.
 */
import { t } from "../i18n";
import { nativeBridge } from "../native";
import { resolveResourceDeepLink } from "../resourceDeepLink";
import { activeSpaceId, bootState, spaces } from "./authServer";
import {
  navigate,
  navigationGeneration,
  pendingDeepLink,
  pendingPairLink,
  setPendingHighlightTarget,
} from "./navigation";
import { selectSpace } from "./spaces";
import { pushToast } from "./toast";
import { DEEP_LINK_QUEUE_TTL_MS } from "./types";

function applyResourceDeepLink(
  verdict: ReturnType<typeof nativeBridge.validateDeepLink>,
): void {
  const target = resolveResourceDeepLink(verdict);
  if (target.spaceRef) {
    const matchedSpace = spaces().find(
      (sp) => sp.slug === target.spaceRef || sp.id === target.spaceRef,
    );
    if (matchedSpace && matchedSpace.id !== activeSpaceId()) {
      selectSpace(matchedSpace.id);
    }
  }
  navigate(target.route, target.params);
  if (target.highlight) {
    setPendingHighlightTarget(target.highlight);
  }
}

/**
 * Flushes a cold-start queued resource deep link once `bootState() === "ready"`.
 * Drops stale entries if TTL (`15s`) elapsed or if the user manually navigated (`navigationGeneration` changed).
 */
export function flushPendingDeepLink(nowMs: number = Date.now()): boolean {
  const entry = pendingDeepLink();
  if (!entry) return false;
  if (bootState() !== "ready") return false;
  pendingDeepLink.set(null);

  if (nowMs - entry.queuedAt > DEEP_LINK_QUEUE_TTL_MS) {
    return false;
  }
  if (entry.generation !== navigationGeneration()) {
    return false;
  }

  try {
    const verdict = nativeBridge.validateDeepLink(entry.rawUri);
    if (!verdict.valid) return false;
    applyResourceDeepLink(verdict);
    return true;
  } catch {
    return false;
  }
}

/** Handles validated `fdb://` deep links (called by `main.tsx` and clickable `fdb://` links). */
export function openDeepLink(rawUri: string): void {
  let verdict;
  try {
    verdict = nativeBridge.validateDeepLink(rawUri);
  } catch (err) {
    pushToast({
      title: t("deeplink.blocked"),
      description: err instanceof Error ? err.message : String(err),
      severity: "warning",
    });
    return;
  }
  if (!verdict.valid) {
    pushToast({ title: t("deeplink.blocked"), description: verdict.error, severity: "warning" });
    return;
  }

  if (verdict.kind === "auth-callback") {
    const parsedCb =
      verdict.parsed?.kind === "auth-callback" ? verdict.parsed.authCallback : null;
    let origin = parsedCb?.origin ?? verdict.route ?? "";
    let code = parsedCb?.code ?? "";
    if (!origin || !code) {
      const qIdx = rawUri.indexOf("?");
      if (qIdx >= 0) {
        const qs = new URLSearchParams(rawUri.slice(qIdx + 1));
        origin = origin || qs.get("origin") || "";
        code = code || qs.get("code") || "";
      }
    }
    if (!origin || !code) {
      pushToast({ title: t("deeplink.blocked"), severity: "warning" });
      return;
    }
    void nativeBridge
      .oidcCompleteCallback(origin, code)
      .then((res) => {
        if (!res.ok) {
          pushToast({
            title: t("onboarding.oidcFailed"),
            description: res.rawDetail ?? res.errorCode ?? undefined,
            severity: "danger",
          });
        }
      })
      .catch((err) => {
        pushToast({
          title: t("onboarding.oidcFailed"),
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
      });
    return;
  }

  if (verdict.kind === "pair") {
    const parsedPair = verdict.parsed?.kind === "pair" ? verdict.parsed.pair : null;
    let origin = parsedPair?.origin ?? verdict.route ?? "";
    let code = parsedPair?.code ?? null;
    let fingerprint = parsedPair?.fingerprint ?? null;
    if (!parsedPair) {
      const qIdx = rawUri.indexOf("?");
      if (qIdx >= 0) {
        const qs = new URLSearchParams(rawUri.slice(qIdx + 1));
        origin = origin || qs.get("origin") || "";
        code = code ?? qs.get("code");
        fingerprint = fingerprint ?? qs.get("fp");
      }
    }
    if (origin) {
      pendingPairLink.set({ origin, code, fingerprint });
    }
    if (bootState() === "ready") {
      navigate("settings", { settingsSection: "servers" });
    } else {
      bootState.set("onboarding");
    }
    return;
  }

  // Cold-start safety: queue resource deep links until workspace is ready and validate generation token
  if (bootState() !== "ready") {
    pendingDeepLink.set({
      rawUri,
      generation: navigationGeneration(),
      queuedAt: Date.now(),
    });
    return;
  }

  applyResourceDeepLink(verdict);
}
