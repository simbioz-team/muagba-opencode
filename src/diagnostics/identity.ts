import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectGit } from "./git.ts";

export const runningPackageRoot = realpathSync(
  fileURLToPath(new URL("../../", import.meta.url)),
);
type Options = { packageRoot?: string; profile?: string };
const nativeNames = ["opencode.json", "opencode.jsonc"];
const privateDirectories = new Set([
  ".git",
  "node_modules",
  "runtime",
  "logs",
  "__pycache__",
  ".venv",
]);
const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function jsonc(text: string) {
  const clean = text.replace(
    /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith('"') ? token : " "),
  );
  try {
    return object(
      JSON.parse(
        clean
          .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (token) =>
            token === "," ? "" : token,
          )
          .replace(/^\uFEFF/, ""),
      ),
    );
  } catch {
    throw new Error("Cannot identify a malformed configuration source.");
  }
}

function digest() {
  const hash = createHash("sha256");
  return {
    add(name: string, bytes: Buffer | string) {
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      hash.update(JSON.stringify([name, data.length]) + "\0").update(data);
    },
    done: () => hash.digest("hex"),
  };
}

function tree(
  path: string,
  visit: (file: string, body: Buffer) => void,
  skip = privateDirectories,
) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    for (const name of readdirSync(path).sort())
      if (!skip.has(name)) tree(join(path, name), visit, skip);
  } else {
    if (
      !stat.isFile() ||
      realpathSync(path) !== path ||
      stat.size > 64 * 1024 * 1024
    )
      throw new Error(
        "Identity inputs must be ordinary files within the selected sources.",
      );
    visit(path, readFileSync(path));
  }
}

export function identifyPackage(packageRoot: string) {
  const root = realpathSync(packageRoot);
  const manifest = join(root, "package.json");
  let version = "";
  let files: string[] = [];
  const hash = digest();
  tree(manifest, (_, body) => {
    let pkg;
    try {
      pkg = object(JSON.parse(body.toString()));
    } catch {
      throw new Error("Cannot identify a malformed package.json.");
    }
    if (
      pkg.name !== "muagba-opencode" ||
      typeof pkg.version !== "string" ||
      !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(pkg.version) ||
      !Array.isArray(pkg.files)
    )
      throw new Error("Expected an unpacked MUAGBA package.");
    version = pkg.version;
    files = pkg.files as string[];
    hash.add("package.json", body);
  });
  if (!version) throw new Error("MUAGBA package.json is missing.");
  for (const name of [...new Set(files)].sort()) {
    if (
      typeof name !== "string" ||
      !name
        .split("/")
        .every(
          (part) => /^[\w.-]+$/.test(part) && part !== "." && part !== "..",
        )
    )
      throw new Error("Unsupported package file declaration.");
    tree(
      join(root, name),
      (file, body) => hash.add(relative(root, file), body),
      new Set(),
    );
  }
  return { root, version, digest: hash.done() };
}

function localSource(value: unknown, file: string) {
  if (typeof value !== "string") return;
  const path = value.startsWith("file:")
    ? fileURLToPath(value)
    : isAbsolute(value) || value.startsWith("./") || value.startsWith("../")
      ? resolve(dirname(file), value)
      : undefined;
  if (path && lstatSync(path, { throwIfNoEntry: false }))
    return realpathSync(path);
}

function configInputs(root: string, profile?: string) {
  const directories: string[] = [];
  for (let dir = root; ; dir = dirname(dir)) {
    directories.unshift(dir);
    if (dir === dirname(dir)) break;
  }
  return [
    ...(profile ? nativeNames.map((name) => join(profile, name)) : []),
    ...directories.flatMap((dir) => nativeNames.map((name) => join(dir, name))),
    ...directories.flatMap((dir) =>
      nativeNames.map((name) => join(dir, ".opencode", name)),
    ),
    join(root, ".mcp.json"),
    ...nativeNames.map((name) => join("/etc/opencode", name)),
  ];
}

export function identify(project: string, options: Options = {}) {
  const root = realpathSync(project);
  const profile = options.profile ? realpathSync(options.profile) : undefined;
  const pkg = identifyPackage(options.packageRoot ?? runningPackageRoot);
  const git = inspectGit(root);
  if (git.top !== root)
    throw new Error("Identity requires the Git project root.");
  // Explicit alternate/global/inline OpenCode sources are not inferred. Runtime collection
  // must use the selected isolated profile and the ordinary native files.
  if (
    process.env.OPENCODE_CONFIG ||
    process.env.OPENCODE_CONFIG_CONTENT ||
    process.env.OPENCODE_CONFIG_DIR
  )
    throw new Error(
      "Identity does not support implicit OpenCode configuration overrides.",
    );
  const hash = digest();
  const pluginSources = new Set<string>();
  const mcp = new Set<string>();
  const inputs = configInputs(root, profile);
  for (const path of inputs) {
    hash.add(path, "");
    tree(path, (file, bytes) => {
      hash.add(file, bytes);
      const text = bytes.toString();
      const config = jsonc(text);
      // Secret substitutions are not copied into evidence. Bind env values to the digest,
      // and reject arbitrary referenced files rather than reading unrelated user data.
      if (/\{file:[^}]+\}/.test(text))
        throw new Error("Unbound external OpenCode file substitution.");
      for (const [, name] of text.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g))
        hash.add(`env:${name}`, process.env[name] ?? "");
      for (const plugin of Array.isArray(config.plugins)
        ? config.plugins
        : []) {
        const declaration =
          typeof plugin === "string" ? plugin : object(plugin).package;
        const source = localSource(declaration, file);
        if (source === pkg.root) pluginSources.add(source);
        else if (source) {
          tree(join(source, "package.json"), (_, bytes) => {
            if (jsonc(bytes.toString()).name === "muagba-opencode")
              pluginSources.add(source);
          });
        } else if (
          typeof declaration === "string" &&
          /muagba-opencode|\{env:/.test(declaration)
        ) {
          // A second unresolved MUAGBA source prevents claiming the local package is active.
          pluginSources.add("unresolved");
        }
      }
      const nativeMcp = object(config.mcp);
      const declarations =
        config.mcpServers ??
        (Object.hasOwn(nativeMcp, "servers") ? nativeMcp.servers : nativeMcp);
      for (const name of Object.keys(object(declarations))) mcp.add(name);
    });
  }
  const policyRoot = dirname(git.common);
  for (const dir of new Set([
    ...[".opencode", ".claude", ".muagba"].map((name) => join(root, name)),
    join(policyRoot, ".opencode"),
    ...(profile ? [profile] : []),
  ]))
    tree(dir, (file, bytes) => hash.add(file, bytes));
  for (const name of ["muagba-guards-off", "config"])
    tree(join(git.common, name), (file, bytes) => hash.add(file, bytes));
  for (const key of [
    "MUAGBA_MODE",
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_DISABLE_MANAGED_CONFIG",
  ])
    hash.add(`env:${key}`, process.env[key] ?? "");
  return {
    root,
    revision: git.revision,
    branch: git.branch,
    dirty: git.dirty,
    package: pkg,
    ...(profile ? { profile } : {}),
    settingsDigest: hash.done(),
    packagePinned: pluginSources.size === 1 && pluginSources.has(pkg.root),
    mcp: [...mcp].sort(),
  };
}

export type Identity = ReturnType<typeof identify>;

export function identityMatches(
  expected: Identity | undefined,
  current: Identity,
) {
  if (!expected || current.dirty || !current.packagePinned) return false;
  return (
    expected.root === current.root &&
    expected.revision === current.revision &&
    expected.branch === current.branch &&
    expected.dirty === current.dirty &&
    expected.profile === current.profile &&
    expected.settingsDigest === current.settingsDigest &&
    expected.package?.root === current.package.root &&
    expected.package?.version === current.package.version &&
    expected.package?.digest === current.package.digest
  );
}
