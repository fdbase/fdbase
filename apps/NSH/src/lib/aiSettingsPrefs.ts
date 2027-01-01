/**
 * Cross-view AI default preferences and reactive config revision counter.
 * Persists non-secret defaults (`defaultReasoningEffort`, `preferredDefaultModelId`) via NSH `Storage`.
 */
import { signal, Storage } from "nsh";
import type { ReasoningEffortLevel } from "./types";

export const DEFAULT_REASONING_EFFORT_STORAGE_KEY = "fdbase.ai.defaultReasoningEffort.v1";
export const PREFERRED_MODEL_STORAGE_KEY = "fdbase.ai.preferredDefaultModel.v1";

const VALID_REASONING_EFFORTS: ReadonlySet<ReasoningEffortLevel> = new Set<ReasoningEffortLevel>([
  "off",
  "low",
  "medium",
  "high",
  "auto",
]);

function isValidReasoningEffort(value: string | null | undefined): value is ReasoningEffortLevel {
  return typeof value === "string" && VALID_REASONING_EFFORTS.has(value as ReasoningEffortLevel);
}

export const defaultReasoningEffort = signal<ReasoningEffortLevel>("medium");
export const preferredDefaultModelId = signal<string | null>(null);
export const aiConfigRevision = signal<number>(0);

let hydratePromise: Promise<void> | null = null;
let effortMutated = false;
let modelMutated = false;

export async function hydrateAiSettingsPrefs(): Promise<void> {
  if (hydratePromise) {
    return hydratePromise;
  }

  hydratePromise = (async () => {
    const [rawEffort, rawModelId] = await Promise.all([
      Storage.getItem(DEFAULT_REASONING_EFFORT_STORAGE_KEY).catch(() => null),
      Storage.getItem(PREFERRED_MODEL_STORAGE_KEY).catch(() => null),
    ]);

    if (!effortMutated && isValidReasoningEffort(rawEffort)) {
      defaultReasoningEffort.set(rawEffort);
    }

    if (!modelMutated && typeof rawModelId === "string") {
      const trimmed = rawModelId.trim();
      preferredDefaultModelId.set(trimmed.length > 0 ? trimmed : null);
    }
  })();

  return hydratePromise;
}

export function setDefaultReasoningEffort(effort: ReasoningEffortLevel): void {
  if (!isValidReasoningEffort(effort)) {
    return;
  }
  effortMutated = true;
  defaultReasoningEffort.set(effort);
  void Storage.setItem(DEFAULT_REASONING_EFFORT_STORAGE_KEY, effort).catch(() => undefined);
}

export function setPreferredDefaultModelId(modelId: string | null): void {
  modelMutated = true;
  const normalized = typeof modelId === "string" ? modelId.trim() : "";
  const next = normalized.length > 0 ? normalized : null;
  preferredDefaultModelId.set(next);
  if (next) {
    void Storage.setItem(PREFERRED_MODEL_STORAGE_KEY, next).catch(() => undefined);
  } else {
    void Storage.setItem(PREFERRED_MODEL_STORAGE_KEY, "").catch(() => undefined);
  }
}

export function bumpAiConfigRevision(): void {
  aiConfigRevision.set(aiConfigRevision() + 1);
}
