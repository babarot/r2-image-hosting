// Each deployment keeps its own wrangler.jsonc (bucket, database id, hosts), so the repository
// only has wrangler.example.jsonc. Copy it when wrangler.jsonc is missing, so a fresh clone can
// run the dev server and the tests against local bindings.
import { copyFileSync, existsSync } from "node:fs";

if (!existsSync("wrangler.jsonc")) {
  copyFileSync("wrangler.example.jsonc", "wrangler.jsonc");
  console.log("Created wrangler.jsonc from wrangler.example.jsonc");
}
