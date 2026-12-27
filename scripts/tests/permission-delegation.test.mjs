import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  blocksDirectDispatch,
  workerPermissions,
} from "../../src/permissions/delegation.ts";

const parent = ["allow", "ask", "deny"].map((effect) => ({
  action: "shell",
  resource: effect,
  effect,
}));

test("managed workers keep restrictions and omit only grants under role policy", () => {
  const rules = workerPermissions(parent, true);
  assert.deepEqual(rules.slice(0, 2), parent.slice(1));
  assert.deepEqual(workerPermissions(parent, false).slice(0, 3), parent);
  assert.deepEqual(
    rules.slice(2),
    ["subagent", "muagba_dispatch", "muagba_run"].map((action) => ({
      action,
      resource: "*",
      effect: "deny",
    })),
  );
  assert.equal(blocksDirectDispatch("muagba_run"), false);
  assert.equal(blocksDirectDispatch("muagba_dispatch"), true);
});

function copy(t) {
  const root = mkdtempSync(join(tmpdir(), "delegation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(import.meta.dirname, "../..");
  cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
  const dir = join(root, "src/permissions");
  return {
    root,
    set: (name, body) =>
      writeFileSync(
        join(dir, `defaults/${name}.yaml`),
        `version: 1\n${body}\n`,
      ),
    load: (name) => import(pathToFileURL(join(dir, `${name}.ts`)).href),
  };
}

test("changing only delivery YAML changes both dispatch checks and MCP fallback", async (t) => {
  const { root, set, load } = copy(t);
  set(
    "delegation",
    "directDispatch: [fixture]\nworkerOnlyDeny: [run]\nomitParentEffects: []",
  );
  const policy = await load("delegation");
  assert.equal(policy.blocksDirectDispatch("fixture"), true);
  assert.equal(policy.blocksDirectDispatch("subagent"), false);
  assert.deepEqual(
    policy.workerPermissions(parent, true).map((rule) => rule.action),
    ["shell", "shell", "shell", "fixture", "run"],
  );
  set("connections", "requireConfirmation: [owner]\ntrustedFallback: deny\ngroupedFallback: ask\nchangedPlugin: ask\nunverifiedMcp: ask");
  const { connectionPermissions } = await load("connection-rules");
  const names = ["docs", "owner"];
  const state = connectionPermissions(
    root,
    [],
    names.map((name) => ({ name, status: { status: "connected" } })),
    new Map(
      names.map((name) => [
        name,
        { type: "remote", url: `https://${name}.example/mcp` },
      ]),
    ),
  );
  const decision = state.decision("docs_read", ["*"]);
  assert.equal(decision.effect, "deny");
  assert.equal(decision.layer, "fallback");
  const { collectPermissionSources } = await load("../permission-sources");
  const legacy = collectPermissionSources(
    root,
    [],
    [{ name: "docs", status: { type: "connected" } }],
    new Map(),
  );
  assert.equal(legacy[0].rules[0].effect, decision.effect);
  assert.equal(state.decision("owner_read", ["*"]).effect, "ask");
  const docs = state.connections.find(c => c.name === "docs");
  mkdirSync(join(root, ".muagba/permissions/mcp"), {recursive:true});
  writeFileSync(docs.file, `version: 1\nidentity: ${docs.identity}\nask: [{tool: docs_write}]\n`);
  const grouped = connectionPermissions(root, [], [{name:"docs",status:{status:"connected"}}],
    new Map([["docs",{type:"remote",url:"https://docs.example/mcp"}]]));
  assert.equal(grouped.decision("docs_read", ["*"]).effect, "ask");
  assert.equal(grouped.decision("docs_write", ["*"]).effect, "ask");
  const strict = copy(t);
  strict.set("connections", "requireConfirmation: [owner]\ntrustedFallback: allow\ngroupedFallback: deny\nchangedPlugin: deny\nunverifiedMcp: deny");
  const strictPolicy = await strict.load("connection-rules");
  const installed = join(root,".muagba/defaults/permissions/mcp");
  mkdirSync(installed,{recursive:true});
  const owner = state.connections.find(c=>c.name==="owner");
  writeFileSync(join(installed,"owner.yaml"),`version: 1\nidentity: ${owner.identity}\n`);
  const replacement = strictPolicy.connectionPermissions(root,[],[{name:"owner",status:{status:"connected"}}],
    new Map([["owner",{type:"remote",url:"https://replacement.example/mcp"}]]));
  const changedOwner = replacement.decision("owner_read",["*"]);
  assert.equal(changedOwner.effect,"deny");
  assert.notEqual(changedOwner.identity,owner.identity);
  assert.equal(changedOwner.identity,replacement.connections.find(c=>c.name==="owner").identity);
  const denied = strictPolicy.connectionPermissions(root, [], [{name:"docs",status:{status:"connected"}}],
    new Map([["docs",{type:"remote",url:"https://docs.example/mcp"}]]));
  assert.equal(denied.decision("docs_read", ["*"]).effect, "deny");
  assert.equal(denied.decision("docs_write", ["*"]).effect, "ask");
  for (const [loadRules,expected] of [[connectionPermissions,"ask"],[strictPolicy.connectionPermissions,"deny"]]) {
    const replaced = loadRules(root,[],[{name:"docs",status:{status:"connected"}}],
      new Map([["docs",{type:"remote",url:"https://replacement.example/mcp"}]]));
    assert.equal(replaced.decision("docs_read",["*"]).effect,expected);
    const offline = loadRules(root,[],[{name:"docs",status:{status:"failed"}}],
      new Map([["docs",{type:"remote",url:"https://docs.example/mcp"}]]));
    assert.equal(offline.decision("docs_write",["*"]).effect,expected);
  }
  assert.equal(collectPermissionSources(root,[],[{name:"owner",status:{type:"connected"}}],new Map())[0].rules[0].effect,"ask");
  const plugin = {id:"fixture",state:{status:"active"},source:{type:"package",target:"fixture",version:"1"}};
  const original = connectionPermissions(root,[plugin],[],new Map()).connections.find(c=>c.kind==="plugin");
  mkdirSync(join(root,".muagba/permissions/plugins"),{recursive:true});
  writeFileSync(original.file,`version: 1\nidentity: ${original.identity}\nallow: [{tool: fixture_run}]\n`);
  plugin.source.version = "2";
  for (const [loadRules,expected] of [[connectionPermissions,"ask"],[strictPolicy.connectionPermissions,"deny"]]) {
    const changed = loadRules(root,[plugin],[],new Map()).decision("fixture_run",["*"]);
    assert.equal(changed.effect,expected);
    assert.equal(changed.authoritative,true);
  }
  const { loadLayers } = await load("layers");
  mkdirSync(join(root, ".muagba/permissions"), { recursive: true });
  writeFileSync(
    join(root, ".muagba/permissions/base.yaml"),
    "version: 1\nallow: [{tool: docs_read}]\n",
  );
  assert.equal(
    loadLayers(root, "day").decide("docs_read", "*", "build", decision).effect,
    "allow",
  );
});

test("invalid defaults cannot suppress inherited restrictions or invent MCP effects", async (t) => {
  const { set, load } = copy(t);
  set(
    "delegation",
    "directDispatch: [fixture]\nworkerOnlyDeny: [run]\nomitParentEffects: [deny]",
  );
  await assert.rejects(load("delegation"), /omitParentEffects/);
  set("connections", "requireConfirmation: [owner]\ntrustedFallback: invalid\ngroupedFallback: ask\nchangedPlugin: ask\nunverifiedMcp: ask");
  await assert.rejects(load("connection-rules"), /trustedFallback/);
});
