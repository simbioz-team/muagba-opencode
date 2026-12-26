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
const copyTemplate = fileURLToPath(
  new URL("../copy_template.py", import.meta.url),
);
const template = fileURLToPath(new URL("../../template/", import.meta.url));
const stateFile = ".opencode/setup.json";
const run = (cwd, ...args) =>
  execFileSync("python3", [script, ...args], { cwd, encoding: "utf8" });
const plan = (cwd, ...args) => JSON.parse(run(cwd, "interview", ...args));
const stage = (cwd) =>
  JSON.parse(run(cwd, "--json", "--stage", "Э0")).stages[0];
const probe = (cwd, id) => stage(cwd).probes.find((p) => p.id === id);
const nextStage = (cwd) => JSON.parse(run(cwd, "--json", "--fast")).next_stage;

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), "muagba-setup-presets-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  return cwd;
}

function existingProject(t) {
  const cwd = project(t);
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(cwd, "existing.txt"), "Existing project\n");
  git("add", "existing.txt");
  git(
    "-c",
    "user.name=Setup",
    "-c",
    "user.email=setup@example.test",
    "commit",
    "-qm",
    "Initial project",
  );
  execFileSync("python3", [copyTemplate, "--from", template], { cwd });
  run(cwd, "trait", "remote=false");
  assert.equal(nextStage(cwd), "Э1", JSON.stringify(stage(cwd).probes));
  return cwd;
}

test("пауза после согласия возвращает непустой проект на Э0 до штатной установки", async (t) => {
  const cwd = existingProject(t);
  run(
    cwd,
    "confirm",
    "setup.presets",
    "--note",
    "Владелец принял рекомендации",
  );
  assert.equal(nextStage(cwd), "Э0");
  assert.equal(probe(cwd, "setup.configuration").verdict, "fail");
  assert.equal(probe(cwd, "setup.presets").verdict, "ok");
  assert.equal(plan(cwd).accepted, true);
  await configurationSetupTool(cwd).execute();
  assert.equal(probe(cwd, "setup.configuration").verdict, "ok");
  assert.equal(nextStage(cwd), "Э1");
  const config = join(cwd, ".muagba/config.yaml");
  const initialConfig = readFileSync(config, "utf8");
  writeFileSync(config, "unexpected: true\n");
  assert.equal(plan(cwd).accepted, true);
  await assert.rejects(configurationSetupTool(cwd).execute(), /\/unexpected/);
  writeFileSync(config, initialConfig);
  rmSync(join(cwd, ".muagba/manifest.json"));
  assert.equal(nextStage(cwd), "Э0");
});

test("манифест прежней установки ни подтверждает пресет, ни открывает Э0", async (t) => {
  const cwd = existingProject(t);
  await configurationSetupTool(cwd).execute();
  assert.equal(nextStage(cwd), "Э1");
  assert.equal(probe(cwd, "setup.presets").verdict, "skip");
  assert.equal(probe(cwd, "setup.configuration").verdict, "skip");
  assert.equal(plan(cwd).accepted, false);
});

test("подтверждённое отклонение доступно после паузы раньше целевого этапа", (t) => {
  const cwd = existingProject(t);
  const detail = {
    question: "В10.2",
    decision: "Владелец разбирает журнал в конце каждой итерации",
    source: "Ответ владельца: «В конце каждой итерации проверяю журнал»",
    target: "docs/lessons.md → Разбор",
  };
  const second = {
    question: "В8.3",
    decision: "Оставить одного исполнителя",
    source: "Ответ владельца: «Без параллельной разработки»",
    target: "docs/workflow.md → Где живут задачи",
  };
  const statusBefore = nextStage(cwd);
  run(cwd, "detail-save", JSON.stringify([detail, second]));
  run(cwd, "trait", "ui=false");
  assert.deepEqual(plan(cwd).pending_details, [detail, second]);
  assert.deepEqual(plan(cwd, "git").pending_details, [detail, second]);
  assert.equal(nextStage(cwd), statusBefore);
  assert.equal(plan(cwd).accepted, false);
  const stateBefore = readFileSync(join(cwd, stateFile), "utf8");
  for (const invalid of [
    { ...detail, source: "" },
    { ...detail, question: "В0.1" },
    [
      { ...detail, decision: "Неутверждённое изменение" },
      { ...second, source: "" },
    ],
  ]) {
    assert.equal(
      spawnSync("python3", [script, "detail-save", JSON.stringify(invalid)], {
        cwd,
      }).status,
      2,
    );
    assert.equal(readFileSync(join(cwd, stateFile), "utf8"), stateBefore);
  }
  writeFileSync(
    join(cwd, "docs/lessons.md"),
    `## Разбор\n\n${detail.decision}\n`,
  );
  run(cwd, "detail-clear", detail.question);
  assert.deepEqual(plan(cwd).pending_details, [second]);
  assert.equal(nextStage(cwd), statusBefore);
});

const implementerDetail = {
  question: "В8.1",
  decision: "Исполнитель возвращает результат проверки",
  source: "Решение владельца об исполнителе",
  target: ".opencode/agents/implementer.md",
};
const reviewerDetail = {
  question: "В8.1",
  decision: "Ревьюер возвращает список замечаний",
  source: "Решение владельца о ревьюере",
  target: ".opencode/agents/reviewer.md",
};

test("один пакет сохраняет два решения В8.1 и снимает только выбранное", (t) => {
  const cwd = project(t);
  run(cwd, "detail-save", JSON.stringify([implementerDetail, reviewerDetail]));
  assert.deepEqual(plan(cwd).pending_details, [
    implementerDetail,
    reviewerDetail,
  ]);
  assert.equal(
    spawnSync("python3", [script, "detail-clear", "В8.1"], { cwd }).status,
    2,
  );
  assert.deepEqual(plan(cwd).pending_details, [
    implementerDetail,
    reviewerDetail,
  ]);
  run(cwd, "detail-clear", "В8.1", "--target", implementerDetail.target);
  run(cwd, "detail-clear", "В8.1", "--target", implementerDetail.target);
  assert.deepEqual(plan(cwd).pending_details, [reviewerDetail]);
});

test("отдельные вызовы сохраняют оба файла, последнее решение меняет только свою цель", (t) => {
  const cwd = project(t);
  run(cwd, "detail-save", JSON.stringify(implementerDetail));
  run(cwd, "detail-save", JSON.stringify(reviewerDetail));
  assert.deepEqual(plan(cwd).pending_details, [
    implementerDetail,
    reviewerDetail,
  ]);
  const updated = {
    ...implementerDetail,
    decision: "Исполнитель возвращает лог проверки",
  };
  assert.equal(
    spawnSync(
      "python3",
      [script, "detail-save", JSON.stringify([implementerDetail, updated])],
      { cwd },
    ).status,
    2,
  );
  assert.deepEqual(plan(cwd).pending_details, [
    implementerDetail,
    reviewerDetail,
  ]);
  run(cwd, "detail-save", JSON.stringify(updated));
  assert.deepEqual(plan(cwd).pending_details, [updated, reviewerDetail]);
});

test("старый индекс по вопросу читается и переносится без потери решения", (t) => {
  const cwd = project(t);
  run(cwd, "trait", "remote=false");
  const path = join(cwd, stateFile);
  const legacy = JSON.stringify({
    ...JSON.parse(readFileSync(path, "utf8")),
    pending_details: { "В8.1": implementerDetail },
  });
  writeFileSync(path, legacy);
  assert.deepEqual(plan(cwd).pending_details, [implementerDetail]);
  assert.equal(readFileSync(path, "utf8"), legacy);
  run(cwd, "detail-save", JSON.stringify(reviewerDetail));
  assert.deepEqual(plan(cwd).pending_details, [
    implementerDetail,
    reviewerDetail,
  ]);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).traits.remote, false);
  run(cwd, "detail-clear", "В8.1", "--target", reviewerDetail.target);
  assert.deepEqual(plan(cwd).pending_details, [implementerDetail]);
});

test("В9.11 ссылается на действующий вход OpenCode", () => {
  const questions = readFileSync(
    new URL("../../questions/09-cycle.md", import.meta.url),
    "utf8",
  );
  const night = questions.split("### В9.11")[1].split("### В9.12")[0];
  assert.match(night, /\.opencode\/opencode-night/);
  assert.match(night, /--approved/);
  assert.doesNotMatch(night, /claude-night|bypassPermissions/);
});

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
  assert.equal(probe(cwd, "setup.presets").verdict, "skip");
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
