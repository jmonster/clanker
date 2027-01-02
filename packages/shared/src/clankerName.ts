/** Puts Clanker's name in place of T3 Code's, in text that the user reads. */
export const clankerName = (text: string): string =>
  text.replace(/T3[ \u00a0-]Code/g, "Clanker").replace(/T3[ \u00a0-]Connect/g, "Connect");

/** The same in every text of a translation catalog or a configuration. */
export const clankerNames = <T>(value: T): T => JSON.parse(clankerName(JSON.stringify(value)));
