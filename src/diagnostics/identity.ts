import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, userInfo } from "node:os";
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
    const parsed: unknown = JSON.parse(
      clean
        .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (token) =>
          token === "," ? "" : token,
        )
        .replace(/^\uFEFF/, ""),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("Expected an object.");
    return object(parsed);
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
  const home = absolute(process.env.HOME || homedir());
  const configHome = absolute(
    process.env.XDG_CONFIG_HOME || join(home, ".config"),
  );
  // OpenCode's `debug paths config` selects CONFIG_DIR instead of the XDG directory.
  const user = process.env.OPENCODE_CONFIG_DIR
    ? configurationDirectory(process.env.OPENCODE_CONFIG_DIR)
    : join(configHome, "opencode");
  if (profile && configurationDirectory(user) !== profile)
    throw new Error(
      "Requested profile does not match the effective OpenCode config directory.",
    );
  const workspace = directories.map((dir) => join(dir, ".opencode"));
  const explicit = process.env.OPENCODE_CONFIG
    ? absolute(process.env.OPENCODE_CONFIG)
    : undefined;
  if (explicit && !lstatSync(explicit).isFile())
    throw new Error("Custom config must be an ordinary file.");
  if (
    [
      "OPENCODE_DISABLE_PROJECT_CONFIG",
      "OPENCODE_DISABLE_MANAGED_CONFIG",
      "OPENCODE_MANAGED_CONFIG_DIR",
      "OPENCODE_TEST_HOME",
    ].some((key) => process.env[key])
  )
    throw new Error(
      "Unable to identify sources changed by an unsupported OpenCode override.",
    );
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin")
    throw new Error("Unknown managed config location.");
  const managed =
    platform === "linux"
      ? "/etc/opencode"
      : "/Library/Application Support/opencode";
  if (
    platform === "darwin" &&
    [
      "/Library/Managed Preferences",
      join("/Library/Managed Preferences", userInfo().username),
    ].some((dir) =>
      lstatSync(join(dir, "ai.opencode.managed.plist"), {
        throwIfNoEntry: false,
      }),
    )
  )
    throw new Error("Unable to identify OpenCode MDM settings.");
  return {
    directories: [user, ...workspace, managed],
    files: [
      ...new Set([
        ...nativeNames.map((name) => join(user, name)),
        ...(explicit ? [explicit] : []),
        ...[...directories, ...workspace, managed].flatMap((dir) =>
          nativeNames.map((name) => join(dir, name)),
        ),
        join(root, ".mcp.json"),
      ]),
    ],
  };
}

function absolute(path: string) {
  if (!isAbsolute(path))
    throw new Error("Configuration source is not an absolute path.");
  return resolve(path);
}

function configurationDirectory(path: string) {
  const dir = realpathSync(absolute(path));
  if (!lstatSync(dir).isDirectory())
    throw new Error("Configuration source is not a directory.");
  return dir;
}

const nativeDirectories = [
  "agent",
  "agents",
  "command",
  "commands",
  "plugin",
  "plugins",
  "skill",
  "skills",
  "policies",
];

export function identify(project: string, options: Options = {}) {
  const root = realpathSync(project);
  const profile = options.profile
    ? configurationDirectory(options.profile)
    : undefined;
  const pkg = identifyPackage(options.packageRoot ?? runningPackageRoot);
  const git = inspectGit(root);
  if (git.top !== root)
    throw new Error("Identity requires the Git project root.");
  const hash = digest();
  const pluginSources = new Set<string>();
  const mcp = new Set<string>();
  const inputs = configInputs(root, profile);
  function collect(file: string, bytes: Buffer, inline = false) {
    hash.add(file, bytes);
    const text = bytes.toString();
    const config = jsonc(text);
    if (/\{file:[^}]+\}/.test(text))
      throw new Error("Unbound external OpenCode file substitution.");
    for (const [, name] of text.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g))
      hash.add(`env:${name}`, process.env[name] ?? "");
    for (const plugin of Array.isArray(config.plugins) ? config.plugins : []) {
      const declaration =
        typeof plugin === "string" ? plugin : object(plugin).package;
      if (
        inline &&
        typeof declaration === "string" &&
        /^(?:\.{1,2}\/|file:[^/])/.test(declaration)
      )
        throw new Error("Unbound relative plugin in inline config.");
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
        pluginSources.add("unresolved");
      }
    }
    const nativeMcp = object(config.mcp);
    const declarations =
      config.mcpServers ??
      (Object.hasOwn(nativeMcp, "servers") ? nativeMcp.servers : nativeMcp);
    for (const name of Object.keys(object(declarations))) mcp.add(name);
  }
  for (const path of inputs.files) {
    hash.add(path, "");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile())
      throw new Error("Native config is not an ordinary file.");
    tree(path, collect);
  }
  if (process.env.OPENCODE_CONFIG_CONTENT)
    collect(
      join(root, "<OPENCODE_CONFIG_CONTENT>"),
      Buffer.from(process.env.OPENCODE_CONFIG_CONTENT),
      true,
    );
  const policyRoot = dirname(git.common);
  const settings = new Set([
    ...[".opencode", ".claude", ".muagba"].map((name) => join(root, name)),
    join(policyRoot, ".opencode"),
  ]);
  for (const dir of inputs.directories) {
    if (settings.has(dir)) continue;
    for (const name of nativeDirectories) settings.add(join(dir, name));
  }
  for (const dir of settings) tree(dir, (file, bytes) => hash.add(file, bytes));
  tree(join(git.directory, "muagba-guards-off"), (file, bytes) => hash.add(file, bytes));
  tree(join(git.common, "config"), (file, bytes) => hash.add(file, bytes));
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

export function identityReport(project: string, options: Options = {}) {
  try {
    return identify(project, options);
  } catch {
    return {
      status: "unavailable" as const,
      reason:
        "Не удалось связать ревизию, пакет и источники конфигурации с выбранным окружением OpenCode.",
      remedy:
        "Проверьте HOME, XDG_CONFIG_HOME и явные оверлеи; повторите в той же изолированной Location.",
    };
  }
}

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
