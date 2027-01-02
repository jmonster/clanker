import { hashContent } from "gt-i18n/internal";

import { clankerName, clankerNames } from "./clankerName.ts";

const keyOf = (text: string) => hashContent(text, { $format: "MESSAGE_TREE" });

/**
 * A catalog with the product's name changed. The build hashes most messages before their English is
 * changed. It leaves `msg("…")` strings to the running app, which looks them up by the new English.
 */
export function clankerCatalog(
  catalog: object,
  english: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const named: Record<string, unknown> = { ...clankerNames(catalog) };
  for (const text of Object.values(english)) {
    if (typeof text !== "string" || clankerName(text) === text) continue;
    const translation = named[keyOf(text)];
    if (translation !== undefined) named[keyOf(clankerName(text))] = translation;
  }
  return named;
}
