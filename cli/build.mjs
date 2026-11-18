import { build } from "esbuild";
import { chmodSync } from "node:fs";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  outfile: "dist/open-computer",
  banner: { js: "#!/usr/bin/env node" },
});

// The repo's ./open-computer symlink points here and the bundle runs directly,
// not through node. esbuild writes 0644, so a fresh clone built correctly and
// then failed with "Permission denied" on the command it was told to run.
chmodSync("dist/open-computer", 0o755);
