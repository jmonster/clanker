// oxlint-disable effecttsgo/node-builtin-import -- A Vite plugin runs outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { clankerCatalog } from "@t3tools/shared/clankerCatalog";
import { clankerName } from "@t3tools/shared/clankerName";
import type { Plugin } from "vite-plus";

import english from "../src/i18n/translations/en.json" with { type: "json" };

/** Changes the product's name in finished chunks, which hold the hash of each message by then. */
export function clankerNamePlugin(): Plugin {
  return {
    name: "clanker:name",
    apply: "build",
    enforce: "pre",
    transform: {
      filter: { id: /\/i18n\/translations\/[\w-]+\.json$/ },
      handler: (code) => ({
        code: JSON.stringify(clankerCatalog(JSON.parse(code), english)),
        map: null,
      }),
    },
    renderChunk: (code) => ({ code: clankerName(code), map: null }),
    transformIndexHtml: { order: "post", handler: clankerName },
    async writeBundle({ dir = "" }) {
      const manifest = NodePath.join(dir, "manifest.webmanifest");
      await NodeFSP.writeFile(manifest, clankerName(await NodeFSP.readFile(manifest, "utf8")));
    },
  };
}
