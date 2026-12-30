import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerPipeline } from "../../src/diagnostics/pipeline-command.ts";
import { githubRules } from "../../src/diagnostics/pipeline-git.ts";
import {
  renderPipeline,
  workflowPath,
} from "../../src/diagnostics/pipeline.ts";

const source = fileURLToPath(new URL("../../", import.meta.url));
test("GitHub: only matching branch, empty active rules and explicit classic protection absence confirm a gap", async () => {
  const check = (rules, message, name = "main") =>
    githubRules("org/demo", "main", async (path) => {
      if (path === "branches/main") return { name, protected: false };
      if (path === "rules/branches/main") return rules;
      assert.equal(path, "branches/main/protection");
      throw { stdout: JSON.stringify({ status: "404", message }) };
    });
  assert.equal(await check([], "Branch not protected"), "нет защиты");
  assert.notEqual(await check([], "Not Found"), "нет защиты");
  assert.notEqual(
    await check([{ type: "pull_request" }], "Branch not protected"),
    "нет защиты",
  );
  assert.notEqual(await check(null, "Branch not protected"), "нет защиты");
  await assert.rejects(check([], "Branch not protected", "other"));
});

test("tag delivery, unknown access, affected scope and distinct readiness are not confirmed defects", async (t) => {
  const { root } = fixture(t);
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(root, ".github/workflows/deploy.yml"),
    "on: {push: {tags: ['v*.*.*']}}\njobs: {deploy: {environment: production, steps: []}}\n",
  );
  const audit = await renderPipeline(root, root, "audit");
  assert.match(audit, /Нет подтверждённых проблем/);
  assert.match(audit, /Фактический пропуск не установлен/);
  assert.doesNotMatch(audit, /не распознаны|Деплой не распознан/);
});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pipeline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of [
    "checks",
    "defaults/checks",
    "defaults/config.yaml",
    "manifest.json",
    "config.yaml",
  ])
    cpSync(join(source, ".muagba", dir), join(root, ".muagba", dir), {
      recursive: true,
    });
  const file = join(root, workflowPath);
  const initial = "# keep\nmerge_to_main: { group: quick, scope: affected }\n";
  writeFileSync(file, initial);
  mkdirSync(join(root, ".opencode"));
  writeFileSync(
    join(root, ".opencode/check.sh"),
    "exec python -m src.checks.entry\n",
  );
  return { root, file, initial, read: () => readFileSync(file, "utf8") };
}
async function command(root, answers, session = {}) {
  let handler;
  const messages = [];
  const ctx = {
    command: {
      transform: (cb) =>
        cb({
          add: (c) => {
            handler = c;
          },
        }),
    },
    session: {
      synthetic: async (x) => {
        assert.equal(x.resume, false);
        assert.deepEqual(
          x.description.trim().split("\n"),
          x.text
            .trim()
            .split("\n")
            .filter((line) => !/^```(text|diff)?$/.test(line)),
        );
        messages.push(x.text);
      },
      get: async () => ({ location: { directory: root }, ...session }),
      form: {
        create: async () => ({ id: "form" }),
        get: async () => {
          const a = answers.shift();
          return {
            state: {
              status: "answered",
              answer: typeof a === "function" ? a() : a,
            },
          };
        },
      },
    },
  };
  await registerPipeline(
    ctx,
    root,
    root,
    () => false,
    new AbortController().signal,
  );
  assert.equal(handler.name, "muagba-pipeline");
  return async (text, id = "owner") => {
    messages.length = 0;
    await handler.execute({ sessionID: id, prompt: { text } });
    return messages.join("\n");
  };
}

test("chat: effective settings, modes, fresh reads and no write on inspection", async (t) => {
  const { root, file, initial, read } = fixture(t);
  const run = await command(root, []);
  const view = await run("");
  assert.match(view, /После ответа агента · agent_turn_completed/);
  assert.match(view, /merge_to_main\n  quick/);
  assert.match(view, /reviewer-deep/);
  assert.match(view, /CI\/CD/);
  assert.match(
    await run("details"),
    /\/merge_to_main\/group ← .muagba\/checks\/workflow.yaml/,
  );
  assert.doesNotMatch(await run("audit"), /```text/);
  assert.equal(read(), initial);
  writeFileSync(file, initial.replace("quick", "release"));
  assert.match(await run(""), /merge_to_main\n  release/);
});
test("select one fix, confirm exact preview, audit again and undo in same session", async (t) => {
  const { root, initial, read } = fixture(t);
  const run = await command(root, [
    { fix1: "yes" },
    { decision: "apply" },
    { decision: "apply" },
  ]);
  const result = await run("fix");
  assert.match(result, /```diff/);
  assert.match(result, /Исправление применено/);
  assert.match(result, /Проблемы и рекомендации/);
  assert.match(read(), /scope: all/);
  assert.match(read(), /group: quick/);
  assert.match(read(), /# keep/);
  assert.match(await run("fix rollback", "other"), /нет исправления/);
  assert.match(await run("fix rollback"), /Изменение отменено/);
  assert.equal(read(), initial);
});
test("cancel, stale context, child session and symlink cannot write", async (t) => {
  const { root, file, initial, read } = fixture(t);
  const run = await command(root, [
    { fix0: "yes" },
    { decision: "cancel" },
    { fix0: "yes" },
    () => {
      writeFileSync(join(root, ".muagba/checks/groups.yaml"), "# concurrent\n");
      return { decision: "apply" };
    },
  ]);
  assert.match(await run("fix"), /Отменено/);
  assert.match(await run("fix"), /изменились/);
  assert.equal(read(), initial);
  const child = await command(root, [], { parentID: "parent" });
  assert.match(await child("fix"), /основной сессии/);
  const other = join(root, "original");
  writeFileSync(other, initial);
  rmSync(file);
  symlinkSync(other, file);
  await run("fix");
  assert.equal(read(), initial);
});
test("legacy check labels are qualified, no auto-fix for an unlinked launcher", async (t) => {
  const { root, initial, read } = fixture(t);
  writeFileSync(
    join(root, ".opencode/check.sh"),
    "# exec python -m src.checks.entry\nrun_in backend uv run ruff check .\nrun_in web pnpm exec eslint .\n",
  );
  const run = await command(root, []);
  const view = await run("");
  assert.match(view, /backend: ruff check/);
  assert.match(view, /web: eslint/);
  assert.match(await run("fix"), /Автоматических исправлений нет/);
  assert.equal(read(), initial);
});

test("no change can drop a check", async (t) => {
  const { root, file, read } = fixture(t);
  const text = "merge_to_main: { group: release, scope: all }\n";
  writeFileSync(file, text);
  writeFileSync(
    join(root, ".muagba/checks/readiness.yaml"),
    "release: { group: quick }\n",
  );
  const run = await command(root, []);
  assert.match(await run("fix"), /Автоматических исправлений нет/);
  assert.equal(read(), text);
});

test("branch filters, jobs, release and unavailable protection without reading run secrets", async (t) => {
  const { root } = fixture(t);
  execFileSync("git", ["init", "-q", root]);
  execFileSync(
    "git",
    ["remote", "add", "origin", "git@github.com:org/demo.git"],
    { cwd: root },
  );
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    `on:
  pull_request: {branches: [trunk]}
  release: {types: [published]}
jobs:
  lint: {steps: [{run: 'echo SECRET_STRING'}]}
  deploy: {needs: lint, environment: production, steps: []}
`,
  );
  const report = await renderPipeline(root, root, "details", async () => {
    throw new Error();
  });
  assert.match(report, /trunk: нет данных/);
  assert.match(report, /release published/);
  assert.match(report, /lint → deploy → production/);
  assert.doesNotMatch(report, /SECRET_STRING|нет защиты/);
});
test("unknown group and malformed profile are diagnosed; legacy scripts never execute", async (t) => {
  const { root, file } = fixture(t);
  writeFileSync(file, "task_completed: {group: ghost}\n");
  assert.match(
    await renderPipeline(root, root, "audit"),
    /Подтверждённые проблемы\n1\. .*ghost отсутствует в groups.yaml/,
  );
  writeFileSync(file, "invalid: [");
  writeFileSync(join(root, ".opencode/check.sh"), "make lint\nexit 1");
  const report = await renderPipeline(root, root, "");
  assert.match(report, /Возможные проверки по тексту скрипта:\n  lint/);
  assert.match(report, /не удалось загрузить проверки/i);
});
