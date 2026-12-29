import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { diagnose } from "../../src/diagnostics/index.ts";
import {
  assess,
  inventory,
  readiness,
  readinessNotice,
  renderFindings,
} from "../../src/diagnostics/readiness.ts";
import { trial } from "../../src/diagnostics/trial.ts";
import { githubRules } from "../../src/diagnostics/pipeline-git.ts";
import { renderPipeline } from "../../src/diagnostics/pipeline.ts";
import { registerPipeline } from "../../src/diagnostics/pipeline-command.ts";

const source = resolve(import.meta.dirname, "../..");
function project(t) {
  const root = mkdtempSync(join(tmpdir(), "ready-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(resolve(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const wizard = (...args) =>
    execFileSync("python3", [join(source, "scripts/setup_state.py"), ...args], {
      cwd: root,
      encoding: "utf8",
    });
  return { root, put, git, wizard };
}
test("Без Git можно работать, повторное уведомление только после возврата проблемы", async (t) => {
  const { root, git } = project(t);
  const facts = readiness(root);
  assert.equal(
    assess(facts.filter((f) => f.operation === "Обычная работа")),
    "Есть рекомендации",
  );
  assert.equal(
    assess(facts.filter((f) => f.operation === "Публикация")),
    "Недостаточно данных",
  );
  assert.equal(assess([]), "Недостаточно данных");
  const notice = readinessNotice(root);
  const send = async () => {};
  assert.match(await notice(send), /подключить Git/);
  assert.equal(await notice(send), "");
  const cache = project(t).root;
  const failed = readinessNotice(root, root, cache);
  await assert.rejects(
    failed(async () => {
      throw new Error("offline");
    }),
    /offline/,
  );
  assert.match(
    await readinessNotice(root, root, cache)(send),
    /подключить Git/,
  );
  assert.equal(await readinessNotice(root, root, cache)(send), "");
  git("init", "-q");
  await assert.rejects(
    notice(async () => {
      throw new Error("offline");
    }),
    /offline/,
  );
  assert.match(await notice(send), /delivery/);
  assert.match(renderFindings(readiness(root)), /Добавьте целевой remote/);
});
test("Параллельные открытия не дублируют сообщения и не возвращают старую историю", async (t) => {
  const { root, git } = project(t);
  const cache = project(t).root;
  const notice = readinessNotice(root, root, cache);
  const seen = [];
  const send = async (text) => {
    seen.push(text);
  };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = notice(async (text) => {
    await send(text);
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const second = notice(send);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(seen.length, 1);
  git("init", "-q");
  const retry = await Promise.allSettled([
    notice(async () => {
      throw new Error("offline");
    }),
    notice(send),
  ]);
  assert.equal(retry[0].status, "rejected");
  assert.equal(retry[1].status, "fulfilled");
  assert.equal(seen.length, 2);
  assert.match(seen[1], /delivery/);
  assert.equal(await readinessNotice(root, root, cache)(send), "");
  renameSync(join(root, ".git"), join(root, "saved"));
  const slow = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const returning = notice(async () => {
    entered.resolve();
    await slow.promise;
  });
  await entered.promise;
  renameSync(join(root, "saved"), join(root, ".git"));
  const updated = notice(send);
  slow.resolve();
  await Promise.all([returning, updated]);
  renameSync(join(root, ".git"), join(root, "saved"));
  assert.match(
    await readinessNotice(root, root, cache)(send),
    /подключить Git/,
  );
});
test("Два экземпляра с общим кешем сверяют доставку, включая отказ получателя", async (t) => {
  const { root, git } = project(t);
  const cache = project(t).root;
  const a = readinessNotice(root, root, cache);
  const b = readinessNotice(root, root, cache);
  const seen = [];
  const send = async (text) => { seen.push(text); };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = a(async (text) => {
    await send(text);
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const second = b(send);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(seen.length, 1);
  git("init", "-q");
  const entered = Promise.withResolvers();
  const failed = b(async () => {
    entered.resolve();
    // Outlast the former five-second lock timeout.
    await new Promise((resolve) => setTimeout(resolve, 5300));
    throw Error("offline");
  });
  await entered.promise;
  const retry = a(send);
  await assert.rejects(failed, /offline/);
  assert.match(await retry, /delivery/);
  assert.equal(await b(send), "");
  assert.equal(seen.length, 2);
});
test("Wizard: отложенный Git, автономная работа и явное включение интеграций", (t) => {
  const { wizard, git, put } = project(t);
  const stage = (id) => JSON.parse(wizard("--json", "--stage", id)).stages[0];
  wizard("trait", "git=false");
  wizard("trait", "narta=false");
  assert.equal(stage("Э0").closed, true);
  const selected = () =>
    stage("Э8").probes.filter((p) => p.id.startsWith("selected."));
  assert.ok(selected().every((p) => p.verdict === "skip"));
  wizard("trait", "narta=true");
  wizard("trait", "managed=true");
  assert.equal(selected().filter((p) => p.verdict === "fail").length, 2);
  for (const id of ["managed", "costs", "narta"])
    assert.throws(() => wizard("confirm", "selected." + id, "--note", "  "));
  for (const file of [
    ".muagba/permissions/mcp/narta-agent.yaml",
    ".opencode/mcp-permissions/narta-agent/opencode.jsonc",
  ]) {
    put(file, "{}");
    for (const id of ["managed", "narta"])
      wizard("confirm", "selected." + id, "--note", "Проверено");
    assert.ok(selected().every((p) => p.verdict === "ok"));
    put(file, "{ }");
    assert.equal(selected().filter((p) => p.verdict === "fail").length, 2);
  }
  for (const file of [
    ".muagba/local/permissions.yaml",
    ".muagba/permissions/roles/implementer.yaml",
    ".muagba/permissions/night.yaml",
  ]) {
    put(file, "deny: []");
    wizard("confirm", "selected.managed", "--note", "Проверены запреты");
    assert.equal(
      selected().find((p) => p.id === "selected.managed").verdict,
      "ok",
    );
    put(file, "allow: []");
    assert.equal(
      selected().find((p) => p.id === "selected.managed").verdict,
      "fail",
    );
  }
  git("init", "-q");
  assert.equal(stage("Э0").closed, false);
});
test("Настройки: переопределение, отсутствие секретов, YAML и недоступная модель", async (t) => {
  const { root, put } = project(t);
  for (const path of [
    "defaults/checks",
    "defaults/config.yaml",
    "manifest.json",
    "config.yaml",
    "checks",
  ])
    cpSync(join(source, ".muagba", path), join(root, ".muagba", path), {
      recursive: true,
    });
  put(
    ".muagba/checks/checks.yaml",
    "repository:\n  timeout: 77\n  command: [echo, TOP_SECRET]\n",
  );
  put(
    ".muagba/orchestration/routing.yaml",
    "active: test\npresets:\n  test:\n    profiles:\n      standard:\n        normal: [p/m]\n",
  );
  const text = inventory(root);
  assert.match(text, /repository\/timeout = 77 ← .muagba\/checks/);
  assert.doesNotMatch(text, /TOP_SECRET/);
  assert.match(text, /Маршрут: yaml/);
  assert.equal(
    (await diagnose(root, { subsystem: "orchestration" })).results[0].status,
    "unavailable",
  );
  assert.ok(
    readiness(root, root, []).some(
      (f) => f.source === "yaml" && f.state === "defect",
    ),
  );
  put(".muagba/manifest.json", "{}");
  assert.match(inventory(root), /проверьте схему/);
});
test("Пробная задача: запреты, повторы, отмена, сбой и отсутствие записей", async (t) => {
  const { root, put } = project(t);
  assert.match(trial(root), /нужен маршрут/);
  assert.match(trial(root), /Пройдено · После изменения кода зачёт утрачен/);
  assert.match(trial(root), /Пройдено · Самопроверка/);
  put(
    ".opencode/routing.json",
    JSON.stringify({
      version: 1,
      profiles: { standard: { normal: ["p/m"] } },
      limits: { attempts: 2 },
    }),
  );
  put(".opencode/check.sh", "touch SHOULD_NOT_RUN");
  const before = () => readdirSync(root, { recursive: true }).sort();
  const files = before();
  let command, result;
  await registerPipeline(
    {
      command: { transform: (fn) => fn({ add: (c) => (command = c) }) },
      session: {
        synthetic: ({ text }) => {
          result = text;
        },
      },
    },
    root,
    root,
    () => false,
    new AbortController().signal,
    async () => [{ id: "m", providerID: "p", capabilities: { tools: true } }],
  );
  for (const [text, pattern] of [
    ["ready", /Готовность проекта/],
    ["settings", /Маршрут: legacy/],
    ["trial", /Устаревший запрос/],
  ]) {
    await command.execute({ sessionID: "test", prompt: { text } });
    assert.match(result, pattern);
  }
  for (const name of [
    "Превышение бюджета",
    "Возврат",
    "Повтор",
    "Сбой",
    "Лимит",
    "Нет ответа",
    "Активный исполнитель",
    "После прерывания",
  ])
    assert.ok(result.includes(name));
  assert.doesNotMatch(result, /Ошибка|прервана/);
  assert.deepEqual(before(), files);
  const models = [{ id: "m", providerID: "p", capabilities: { tools: true } }];
  assert.match(renderFindings(readiness(root, root, models)), /Активные роли/);
  assert.match(
    renderFindings(readiness(root, root, models, false, [])),
    /проверьте наличие роли/,
  );
  put(
    ".opencode/routing.json",
    JSON.stringify({ version: 1, profiles: { standard: { normal: ["p/m"] } } }),
  );
  const standard = trial(root, root, models);
  assert.match(standard, /Пройдено · Без подтверждённых входов Ready/);
  assert.match(standard, /остановил повтор после 3/);
  assert.doesNotMatch(standard, /Ошибка|прервана/);
  put(
    ".muagba/permissions/base.yaml",
    "version: 1\ndeny: [{shell: './.opencode/check.sh --ready'}]\n",
  );
  assert.ok(
    readiness(root, root, models).some(
      (f) => f.state === "defect" && f.detail.includes("Ready: deny"),
    ),
  );
});
test("Доступ к защите, контекст CI и подготовка копии", async (t) => {
  const { root, put, git } = project(t);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  put("Makefile", "setup:\n\tnpm ci\n");
  git("add", "Makefile");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
  );
  const rules = JSON.parse(
    readFileSync(join(source, "template/.opencode/branch-rules.json")),
  );
  rules.delivery.merge = { method: "merge", requiredChecks: ["tests"] };
  put(".opencode/branch-rules.json", JSON.stringify(rules));
  put(".github/workflows/ci.yml", "on: push\njobs: {lint: {steps: []}}");
  put("opencode.jsonc", "// PRIVATE");
  const report = await renderPipeline(root, root, "audit", async () => {
    throw { status: 403 };
  });
  assert.match(report, /отказ доступа/);
  assert.match(report, /«tests»/);
  const partial = await githubRules("org/demo", "develop", async (path) => {
    if (path.startsWith("rules/")) throw { status: 403 };
    return {
      name: "develop",
      protected: true,
      protection: { required_status_checks: { contexts: ["basic"] } },
    };
  });
  assert.match(partial, /basic.*неполные данные.*отказ доступа/);
  for (const denied of [
    "rules/branches/develop",
    "branches/develop/protection",
  ]) {
    const state = await githubRules("org/demo", "develop", async (path) => {
      if (path === denied) throw { status: 403 };
      if (path === "branches/develop")
        return { name: "develop", protected: false };
      if (path.startsWith("rules/")) return [];
      throw {
        stdout: JSON.stringify({
          status: 404,
          message: "Branch not protected",
        }),
      };
    });
    assert.match(state, /отказ доступа/);
  }
  put(
    ".github/workflows/ci.yml",
    "on: pull_request\njobs: {tests: {if: false, steps: []}}",
  );
  assert.match(
    await renderPipeline(root, root, "audit", async () => partial),
    /«tests»/,
  );
  for (const target of [
    "push",
    "{pull_request: {branches: [main]}}",
    "{pull_request: {branches: [develop]}}",
  ]) {
    put(
      ".github/workflows/ci.yml",
      `on: ${target}\njobs: {tests: {steps: []}}`,
    );
    const audit = await renderPipeline(
      root,
      root,
      "audit",
      async () => partial,
    );
    assert.equal(audit.includes("«tests»"), !target.includes("develop"));
  }
  const summary = renderFindings(readiness(root));
  assert.match(summary, /make setup/);
  assert.match(summary, /Права: Файлы отличаются/);
  assert.doesNotMatch(summary, /PRIVATE/);
});
