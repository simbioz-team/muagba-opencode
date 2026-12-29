// Smoke-test read-only modes on explicitly supplied project roots. Do not load project code.
import { resolve, basename } from "node:path";
import assert from "node:assert/strict";
import { registerPipeline } from "../../src/diagnostics/pipeline-command.ts";

assert.ok(process.argv.length > 2, "Pass one or more MUAGBA project roots");
for (const path of process.argv.slice(2)) {
  const root = resolve(path);
  let handler, message;
  await registerPipeline(
    {
      command: {
        transform: (cb) =>
          cb({
            add: (c) => {
              handler = c;
            },
          }),
      },
      session: {
        synthetic: async ({ text }) => {
          message = text;
        },
      },
    },
    root,
    root,
    () => true,
    new AbortController().signal,
  );
  const run = async (text) => {
    message = "";
    await handler.execute({ sessionID: "readonly", prompt: { text } });
    assert.match(message, /Проблемы и рекомендации/);
    return message;
  };
  const view = await run("");
  assert.match(view, /ЛОКАЛЬНО/);
  assert.match(view, /CI\/CD/);
  assert.match(await run("details"), /Источники и условия/);
  assert.doesNotMatch(await run("audit"), /```text/);
  console.log(
    basename(root),
    "PASS · 3 modes ·",
    view.includes("Не удалось загрузить проверки")
      ? "invalid profile"
      : view.includes("merge_to_main\n")
        ? "YAML"
        : view.includes("проектный скрипт") ||
            view.includes("обработчик событий")
          ? "legacy"
          : "no profile",
    "· checkpoints:",
    view.split("\n").filter((l) => l.startsWith("◆")).length,
  );
  if (view.includes("Не удалось загрузить проверки")) process.exitCode = 1;
}
