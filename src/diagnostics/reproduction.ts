import { existsSync } from "node:fs";
import { join } from "node:path";
import { diagnosticGit } from "./git.ts";
import { textFile } from "./pipeline-git.ts";
import type { Finding } from "./readiness.ts";

// Compare bytes privately. Only category names leave this function.
export function reproduction(root: string, main = root) {
  const rows: Finding[] = [];
  const add = (source: string, state: Finding["state"], detail: string) =>
    rows.push({
      operation: "Подготовка чистого дерева",
      source,
      state,
      detail,
      required: true,
    });
  const groups = {
    Версии: [
      ".muagba/manifest.json",
      "package.json",
      "package-lock.json",
      "uv.lock",
    ],
    Роли: [
      ".opencode/routing.json",
      ".muagba/orchestration/routing.yaml",
      ".muagba/orchestration/review.yaml",
    ],
    Права: [
      "opencode.jsonc",
      "opencode.json",
      ".opencode/permissions.json",
      ".muagba/local/permissions.yaml",
      ".muagba/permissions/base.yaml",
      ".muagba/permissions/day.yaml",
    ],
    Команды: [
      "Makefile",
      ".opencode/worktree-setup",
      ".opencode/check.sh",
      ".muagba/checks/checks.yaml",
      ".muagba/defaults/checks/checks.yaml",
    ],
  };
  for (const [name, files] of Object.entries(groups)) {
    try {
      const tracked = new Set(
        diagnosticGit(
          main,
          "ls-tree",
          "-r",
          "--name-only",
          "HEAD",
          "--",
          ...files,
        ).split("\n"),
      );
      const different = files.some((file) => {
        const content = textFile(main, file);
        if (main !== root && textFile(root, file) !== content) return true;
        if (!tracked.has(file)) return content !== undefined;
        return (
          content === undefined ||
          diagnosticGit(main, "rev-parse", "--verify", `HEAD:${file}`) !==
            diagnosticGit(main, "hash-object", "--no-filters", "--", file)
        );
      });
      add(
        name,
        different ? "defect" : "ok",
        different
          ? "Файлы отличаются от HEAD или между деревьями. Проверьте локальные изменения и подготовку копии; секреты не переносите."
          : "Среди проверенных файлов расхождений с HEAD нет.",
      );
    } catch {
      add(
        name,
        "unavailable",
        "Для сравнения нужны доступ к файлам и базовый коммит.",
      );
    }
  }
  try {
    const make = textFile(root, "Makefile") ?? "";
    if (
      /^setup\s*:/m.test(make) &&
      ((!existsSync(join(root, "node_modules")) && /\bnpm ci\b/.test(make)) ||
        (!existsSync(join(root, ".venv")) && /\buv sync\b/.test(make)))
    )
      add(
        "make setup",
        "unavailable",
        "В дереве нет локальных зависимостей. Проверьте цель make setup перед запуском.",
      );
  } catch {
    add("Makefile", "unavailable", "Проверьте доступ к сценарию подготовки.");
  }
  add(
    "Окружение",
    "unavailable",
    "Сравнение файлов не проверяет работоспособность команд в чистой копии.",
  );
  return rows;
}
