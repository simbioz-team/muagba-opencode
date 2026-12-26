import {
  cpSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function diagnosticPackageFixture(directory) {
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  const root = join(directory, "package");
  const files = ["src", "template"];
  mkdirSync(root);
  for (const file of files)
    cpSync(join(checkout, file), join(root, file), { recursive: true });
  const { name, version, type } = JSON.parse(
    readFileSync(join(checkout, "package.json"), "utf8"),
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, version, type, files }),
  );
  symlinkSync(
    join(checkout, "node_modules"),
    join(root, "node_modules"),
    "dir",
  );
  // Hash an isolated package, not the live checkout into which concurrent
  // setup tests may write Python caches under the published scripts/ path.
  return {
    diagnostics: await import(
      pathToFileURL(join(root, "src/diagnostics/index.ts")).href
    ),
    updates: await import(
      pathToFileURL(join(root, "src/updates/index.ts")).href
    ),
  };
}
