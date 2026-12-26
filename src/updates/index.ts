import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inspectGit, readGeneralConfiguration } from "../diagnostics/index.ts";
import { diagnosticGit } from "../diagnostics/git.ts";
import {
  identify,
  identifyPackage,
  identityMatches,
  runningPackageRoot,
  type Identity,
} from "../diagnostics/identity.ts";
import type { ConfigurationValue } from "../configuration/index.ts";

const critical = ["permissions", "costs", "checks"] as const;
type Effective = Record<string, ConfigurationValue>;
export type UpdateState = {
  root: string;
  version?: string;
  identity?: Identity;
  effective: Effective;
  sources?: Record<string, string>;
};
type Change = {
  path: string;
  before?: ConfigurationValue;
  after?: ConfigurationValue;
  beforeSource?: string;
  afterSource?: string;
};

const record = (value: unknown): value is Effective =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const valueAt = (object: Effective, key: string) =>
  Object.hasOwn(object, key) ? object[key] : undefined;
const pointer = (path: string, key: string) =>
  `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;

function source(state: UpdateState, path: string) {
  while (path) {
    if (state.sources && Object.hasOwn(state.sources, path))
      return state.sources[path];
    path = path.slice(0, path.lastIndexOf("/"));
  }
}

function changed(
  before: UpdateState,
  after: UpdateState,
  unknown: Set<string>,
) {
  const changes: Change[] = [];
  function walk(
    left: ConfigurationValue | undefined,
    right: ConfigurationValue | undefined,
    path: string,
  ) {
    if (isDeepStrictEqual(left, right)) return;
    if (record(left) && record(right)) {
      for (const key of [
        ...new Set([...Object.keys(left), ...Object.keys(right)]),
      ].sort())
        walk(valueAt(left, key), valueAt(right, key), pointer(path, key));
      return;
    }
    changes.push({
      path,
      ...(left !== undefined && {
        before: left,
        beforeSource: source(before, path),
      }),
      ...(right !== undefined && {
        after: right,
        afterSource: source(after, path),
      }),
    });
  }
  for (const key of [
    ...new Set([
      ...Object.keys(before.effective),
      ...Object.keys(after.effective),
    ]),
  ].sort()) {
    if (!unknown.has(key))
      walk(
        valueAt(before.effective, key),
        valueAt(after.effective, key),
        pointer("", key),
      );
  }
  return changes;
}

function checkout(state: UpdateState) {
  if (
    !record(state.effective) ||
    (state.sources !== undefined &&
      (!record(state.sources) ||
        Object.entries(state.sources).some(
          ([path, value]) => !path.startsWith("/") || typeof value !== "string",
        )))
  )
    throw new Error(
      "Expected an effective settings object and optional source pointers.",
    );
  const root = realpathSync(state.root);
  const git = inspectGit(root);
  if (git.top !== root) throw new Error(`Not a Git project root: ${root}`);
  return { root, ...git };
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return (
    !path ||
    (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
  );
}

function withGeneralConfiguration(
  state: UpdateState,
  root: string,
  installedVersion: string,
): UpdateState {
  const configuration = readGeneralConfiguration(root, installedVersion);
  if (
    !configuration &&
    (existsSync(join(root, ".muagba/config.yaml")) ||
      existsSync(join(root, ".muagba/defaults")))
  )
    throw new Error("Missing configuration manifest.");
  // The installed-package loader, not user-supplied evidence, owns these values.
  return {
    ...state,
    effective: {
      ...state.effective,
      configuration: configuration?.value ?? {},
    },
    sources: {
      ...state.sources,
      ...Object.fromEntries(
        Object.entries(configuration?.sources ?? {}).map(([path, source]) => [
          `/configuration${path}`,
          source,
        ]),
      ),
    },
  };
}

/** Report only; no templates, Git revisions, project settings or external data are modified. */
export function previewUpdate(before: UpdateState, after: UpdateState) {
  const baseline = checkout(before);
  const proposal = checkout(after);
  if (
    contains(baseline.root, proposal.root) ||
    contains(proposal.root, baseline.root) ||
    proposal.directory !== proposal.common ||
    proposal.common !== join(proposal.root, ".git") ||
    !lstatSync(proposal.common).isDirectory() ||
    baseline.common === proposal.common ||
    existsSync(join(proposal.common, "objects/info/alternates"))
  )
    throw new Error("Use a separate, independent Git copy for the proposal.");
  try {
    diagnosticGit(
      proposal.root,
      "merge-base",
      "--is-ancestor",
      baseline.revision,
      proposal.revision,
    );
  } catch {
    throw new Error(
      "The comparison copy must be based on the recorded baseline revision.",
    );
  }

  const missingEvidence: string[] = [];
  const unknown = new Set<string>();
  const verified = [];
  const candidate = identifyPackage(runningPackageRoot);
  for (const [label, state, checkout] of [
    ["before", before, baseline],
    ["after", after, proposal],
  ] as const) {
    const identity = capture(state);
    if (checkout.dirty || identity?.dirty)
      missingEvidence.push(`${label}:uncommitted`);
    if (
      !identity ||
      !identityMatches(state.identity, identity) ||
      (state.version !== undefined &&
        state.version !== identity.package.version) ||
      (label === "after" && identity.package.digest !== candidate.digest)
    )
      missingEvidence.push(`${label}:identity`);
    let resolved;
    if (identity) {
      try {
        resolved = withGeneralConfiguration(
          state,
          checkout.root,
          identity.package.version,
        );
      } catch {
        missingEvidence.push(`${label}:configuration`);
      }
    }
    verified.push({ identity, resolved });
    for (const field of critical) {
      // An empty object means verified not configured; null or omission means unknown.
      if (!record(valueAt(state.effective, field))) {
        missingEvidence.push(`${label}:${field}`);
        unknown.add(field);
      }
    }
  }
  const [baseState, targetState] = verified;
  for (const [label, state] of [
    ["before", before],
    ["after", after],
  ] as const) {
    if (!missingEvidence.includes(`${label}:identity`)) {
      const current = capture(state);
      if (!current || !identityMatches(state.identity, current))
        missingEvidence.push(`${label}:identity`);
    }
  }
  const comparisonBound = !missingEvidence.some((item) =>
    /:(uncommitted|identity|configuration)$/.test(item),
  );
  const changes =
    comparisonBound && baseState.resolved && targetState.resolved
      ? changed(baseState.resolved, targetState.resolved, unknown)
      : [];
  return {
    before: {
      version: baseState.identity?.package.version,
      packageDigest: baseState.identity?.package.digest,
      revision: baseline.revision,
      root: baseline.root,
      dataOutsideGit: "review_required" as const,
      localPathsPresent: [".muagba/local", ".muagba/runtime"].filter((path) =>
        existsSync(join(baseline.root, path)),
      ),
    },
    after: {
      version: targetState.identity?.package.version,
      packageDigest: targetState.identity?.package.digest,
      revision: proposal.revision,
      root: proposal.root,
      dirty: proposal.dirty,
    },
    missingEvidence,
    changes,
    requiresOwnerApproval: changes.length > 0 || missingEvidence.length > 0,
    readyForOwnerReview: missingEvidence.length === 0,
  };
}

function capture(state: UpdateState) {
  const packageRoot = state.identity?.package?.root;
  if (typeof packageRoot !== "string" || !isAbsolute(packageRoot)) return;
  try {
    return identify(state.root, {
      packageRoot,
      profile: state.identity?.profile,
    });
  } catch {
    // Absent/changed or unreadable local sources do not count as evidence.
  }
}
