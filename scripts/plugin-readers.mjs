// Build the standalone setup probe's evidence with the same loader as the plugin.
import {createHash} from "node:crypto"
import {readFileSync, writeFileSync} from "node:fs"
import {join} from "node:path"

const dir = join(import.meta.dirname, "../src/permissions/legacy")
const policy = readFileSync(join(dir, "policy.yaml"))
const {readerDenials, readers} = await import("../src/permissions.ts")
const evidence = {
  sha256: createHash("sha256").update(policy).digest("hex"),
  readers: readerDenials.some(rule => rule.action === "edit" && rule.resource === "*")
    ? [...readers] : [],
}
const file = join(dir, "plugin-readers.generated.json")
const text = JSON.stringify(evidence, null, 2) + "\n"
if (process.argv[2] === "--build") writeFileSync(file, text)
else if (readFileSync(file, "utf8") !== text)
  throw new Error("Stale standalone probe: node scripts/plugin-readers.mjs --build")
