// Имена деревьев и веток — те же, что в skills/hq и в docs/workflow.md
// проекта: ветка `feature/<ключ>`, дерево `.opencode/worktrees/feature-<ключ>`.
// До этого `muagba_dispatch` звал дерево `muagba-<роль>-<время>` и оставлял
// detached HEAD: коммит исполнителя было некуда вливать, а имя не совпадало
// с правилом проекта.

// Ключ фичи: «feature/001-max-flesch», «001-max-flesch» и «001 max flesch»
// дают один и тот же `001-max-flesch`.
export function slug(value: string): string {
  return String(value ?? "")
    .trim()
    .replace(/^feature\//, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function branchName(feature?: string, branch?: string): string | undefined {
  const given = String(branch ?? "").trim()
  if (given) return given
  const key = slug(feature ?? "")
  return key ? `feature/${key}` : undefined
}

export function worktreeName(
  feature: string | undefined,
  branch: string | undefined,
  agent: string,
  now: number,
): string {
  const named = branchName(feature, branch)
  if (named) return named.replace(/[^A-Za-z0-9._-]+/g, "-")
  const who = slug(agent) || "agent"
  return `muagba-${who}-${now}`
}
