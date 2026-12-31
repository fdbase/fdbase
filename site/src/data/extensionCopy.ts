import type { Locale } from "../content";
import type { RegistryEntry } from "./registry";

export function getExtensionTitle(entry: RegistryEntry, locale: Locale): string {
  if (locale === "zh") {
    return entry.name["zh-CN"] || entry.name.en || entry.slug;
  }
  return entry.name.en || entry.name["zh-CN"] || entry.slug;
}

export function getExtensionSummary(entry: RegistryEntry, locale: Locale): string {
  if (locale === "zh") {
    return entry.description["zh-CN"] || entry.description.en || "";
  }
  return entry.description.en || entry.description["zh-CN"] || "";
}
