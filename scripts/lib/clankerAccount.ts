import { loadRepoEnv } from "./public-config.ts";

const env = loadRepoEnv();

/** Who Clanker is built and signed for. Someone else's own go in the root .env under these names. */
export const clankerAccount = {
  CLANKER_TEAM: env.CLANKER_TEAM ?? "88M7JPMLS6",
  CLANKER_ID: env.CLANKER_ID ?? "es.wabisabiwar.clanker",
  CLANKER_DEVICE: env.CLANKER_DEVICE ?? "00008160-000111222E20000A",
  CLANKER_CACHE: env.CLANKER_CACHE ?? "/Volumes/thunderware/cache/Clanker",
};
