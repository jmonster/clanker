import { loadRepoEnv } from "./public-config.ts";

const env = loadRepoEnv();

export const clankerAccount = {
  CLANKER_TEAM: env.CLANKER_TEAM ?? "",
  CLANKER_ID: env.CLANKER_ID ?? "com.example.clanker",
  CLANKER_DEVICE: env.CLANKER_DEVICE ?? "",
  CLANKER_CACHE: env.CLANKER_CACHE ?? `${env.HOME}/Library/Caches/Clanker`,
};
