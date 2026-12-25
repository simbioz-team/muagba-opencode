import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { configurationSetupTool } from "../../src/configuration/setup.ts";

const script = fileURLToPath(new URL("../setup_state.py", import.meta.url));
const stateFile = ".opencode/setup.json";
const run = (cwd, ...args) =>
  execFileSync("python3", [script, ...args], { cwd, encoding: "utf8" });
const plan = (cwd, ...args) => JSON.parse(run(cwd, "interview", ...args));
const stage = (cwd) =>
  JSON.parse(run(cwd, "--json", "--stage", "Э0")).stages[0];
const probe = (cwd, id) => stage(cwd).probes.find((p) => p.id === id);

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), "muagba-setup-presets-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  return cwd;
}

test("обычная установка показывает весь пресет, но не выбирает вопросы детализации", async (t) => {
  const cwd = project(t);
  const result = plan(cwd);
  assert.equal(result.accepted, false);
  assert.deepEqual(Object.keys(result.topics), [
    "git",
    "checks",
    "permissions",
    "modes",
    "roles",
    "logging",
  ]);
  assert.ok(
    Object.values(result.topics).every((questions) => questions.length > 0),
  );
  assert.deepEqual(result.detail_questions, []);
  assert.equal(existsSync(join(cwd, stateFile)), false);
  run(
    cwd,
    "confirm",
    "setup.presets",
    "--note",
    "Владелец принял рекомендации",
  );
  assert.equal(
    plan(cwd).accepted,
    true,
    "согласие переживает паузу до установки",
  );
  assert.equal(existsSync(join(cwd, ".muagba/manifest.json")), false);
  await configurationSetupTool(cwd).execute();
  assert.equal(probe(cwd, "setup.presets").verdict, "ok");
  assert.match(
    readFileSync(join(cwd, ".muagba/config.yaml"), "utf8"),
    /defaults\/config.yaml/,
  );
});

test("ручная настройка выбирает только названные темы и не меняет остальной пресет", (t) => {
  const cwd = project(t);
  const initial = plan(cwd);
  const result = plan(cwd, "logging,git");
  assert.deepEqual(result.detail_questions, [
    ...initial.topics.git,
    ...initial.topics.logging,
  ]);
  assert.deepEqual(result.topics, initial.topics);
  assert.ok(!result.detail_questions.includes("В0.1"));
  assert.ok(!result.detail_questions.includes("В6.8"));
  assert.equal(
    spawnSync("python3", [script, "interview", "unknown"], { cwd }).status,
    2,
  );
  assert.equal(existsSync(join(cwd, stateFile)), false);
});

test("повтор установки и детализация сохраняют согласие, файлы и подтверждённые факты", async (t) => {
  const cwd = project(t);
  const setup = configurationSetupTool(cwd);
  const initial = await setup.execute();
  run(cwd, "trait", "remote=true");
  run(cwd, "confirm", "git.protected", "--note", "Сервер отклонил прямой пуш");
  assert.equal(probe(cwd, "setup.presets").verdict, "fail");
  assert.equal(
    spawnSync("python3", [script, "confirm", "setup.presets"], { cwd }).status,
    2,
  );
  run(
    cwd,
    "confirm",
    "setup.presets",
    "--note",
    "Рекомендации и изменение названной темы приняты",
  );
  const branchRules = join(cwd, ".opencode/branch-rules.json");
  const branchDefaults = new URL(
    "../../template/.opencode/branch-rules.json",
    import.meta.url,
  );
  const customized = JSON.parse(readFileSync(branchDefaults, "utf8"));
  assert.ok(plan(cwd, "git").detail_questions.includes("В9.5"));
  customized.delivery.pushEveryTasks = 3;
  writeFileSync(branchRules, JSON.stringify(customized, null, 2) + "\n");
  const beforeBranchRules = readFileSync(branchRules, "utf8");
  const beforeConfig =
    readFileSync(join(cwd, ".muagba/config.yaml"), "utf8") +
    "# комментарий владельца\n";
  writeFileSync(join(cwd, ".muagba/config.yaml"), beforeConfig);
  const before = readFileSync(join(cwd, stateFile), "utf8");
  assert.deepEqual(await setup.execute(), initial);
  assert.equal(plan(cwd).accepted, true);
  assert.equal(plan(cwd, "roles").accepted, true);
  assert.equal(probe(cwd, "setup.presets").verdict, "ok");
  assert.equal(probe(cwd, "git.protected").verdict, "ok");
  assert.equal(
    probe(cwd, "git.repo").verdict,
    "fail",
    "согласие не заменяет машинную проверку",
  );
  assert.equal(readFileSync(join(cwd, stateFile), "utf8"), before);
  assert.equal(
    readFileSync(join(cwd, ".muagba/config.yaml"), "utf8"),
    beforeConfig,
  );
  assert.equal(readFileSync(branchRules, "utf8"), beforeBranchRules);
});

test("проект без манифеста не обязан принимать пресет и может явно открыть детализацию", (t) => {
  const cwd = project(t);
  const config = join(cwd, "opencode.jsonc");
  const legacy =
    '{ /* настройки старого проекта */ "plugins": ["muagba-opencode"] }\n';
  writeFileSync(config, legacy);
  assert.equal(probe(cwd, "setup.presets").verdict, "skip");
  assert.deepEqual(
    plan(cwd, "checks").detail_questions,
    plan(cwd).topics.checks,
  );
  assert.equal(readFileSync(config, "utf8"), legacy);
  assert.equal(existsSync(join(cwd, ".muagba")), false);
  assert.equal(existsSync(join(cwd, stateFile)), false);
});
