#!/usr/bin/env python3
"""Единый машинный источник правил имён веток и рабочих деревьев.

Правила лежат в `.opencode/branch-rules.json` проекта. Проект может
переопределить их как угодно, но схема одна:

    {
      "protected": ["main", "develop"],
      "branches": {"feature": "feature/<key>", "short": "fix/<key>",
                   "release": "release-<version>"},
      "key": "[A-Za-z0-9][A-Za-z0-9._-]*",
      "worktrees": {"agent": ["agent-*", "muagba-*"],
                    "task": ["feature-*", "fix-*"],
                    "legacy": [".claude/worktrees/*"]}
    }

Поля, начинающиеся с `_`, — комментарии: JSON их не умеет, а объяснить
происхождение правил в самом файле полезно.

Ветка проверяется подстановкой в шаблон: `<key>` — выражение из `key`,
`<version>` — номер версии (`1`, `1.2`, `1.2.3`). Дерево проверяется
шаблонами `worktrees` (glob: `*`, `?`), отдельно по группам:

  agent  — деревья, заведённые плагином без фичи (`muagba-<роль>-<время>`);
  task   — деревья задач (`feature-<ключ>`, `fix-<ключ>`);
  legacy — старый каталог `.claude/worktrees/*` на время переноса.

Нет проектного файла — берётся дефолт каркаса
`template/.opencode/branch-rules.json`. guard-bash при этом молчит: on/off
правила решает проект, а не плагин.

Вызовы:
  branch_rules.py [--cwd DIR] validate
  branch_rules.py [--cwd DIR] check-branch <имя>
  branch_rules.py [--cwd DIR] worktree-match <имя>
  branch_rules.py [--cwd DIR] worktree-patterns
  branch_rules.py created-branches < команда   (для branch_guard.sh)

Коды: 0 — ок, 2 — неверное имя или битые правила, 1 — файла правил нет.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import stat
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

PLUGIN = HERE.parent
PUBLICATION = HERE / "git-publication.json"
PUBLICATION_SCHEMA = PUBLICATION.with_suffix(".schema.json")
HOOK_BRANCHES = HERE / "delivery-branches.json"
DEFAULT_REL = Path("template") / ".opencode" / "branch-rules.json"
PROJECT_REL = Path(".opencode") / "branch-rules.json"
# Номер версии в `release-1.2.3`: цифры и точки. `v` не допускается — тег
# `v1.2.3` ставится на ветку `release-1.2.3`, а не наоборот.
VERSION = r"[0-9]+(?:\.[0-9]+)*"
TASK = r"t(?:[0-9]{3,}|-[1-9][0-9]*)"
PLACEHOLDERS = ("<key>", "<version>", "<task>")
GROUPS = ("agent", "task", "legacy")


class RulesNotFound(Exception):
    """Файла правил нет ни в проекте, ни в каркасе."""


class RulesError(Exception):
    """Правила есть, но схема сломана: по ним нельзя ничего проверить."""


@dataclass(frozen=True)
class Rules:
    protected: tuple[str, ...]
    branches: dict[str, str]
    key: str
    worktrees: dict[str, tuple[str, ...]]
    source: str
    from_project: bool
    publication: dict
    delivery: dict | None = None


# --------------------------------------------------------------------------
# Загрузка и валидация
# --------------------------------------------------------------------------
def project_file(root: str | os.PathLike | None) -> Path:
    return Path(root or ".") / PROJECT_REL


def default_file() -> Path:
    return PLUGIN / DEFAULT_REL


def find_file(root: str | os.PathLike | None, fallback: bool = True) -> tuple[Path, bool]:
    """(файл, проектный ли он). Без fallback проектный файл обязателен."""
    if root is not None:
        p = project_file(root)
        try:
            p.lstat()
        except FileNotFoundError:
            pass
        except OSError as e:
            raise RulesError(f"{p}: не читается ({e})") from e
        else:
            try:
                if stat.S_ISREG(p.stat().st_mode):
                    return p, True
            except OSError as e:
                raise RulesError(f"{p}: не читается ({e})") from e
            raise RulesError(f"{p}: ожидается обычный файл")
    if not fallback:
        raise RulesNotFound(f"нет {project_file(root)}")
    p = default_file()
    if p.is_file():
        return p, False
    raise RulesNotFound(f"нет ни {project_file(root)}, ни {p}")


def _is_str_list(value) -> bool:
    return isinstance(value, list) and all(isinstance(x, str) and x.strip() for x in value)


def unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError(f"повтор ключа {key}")
        fields[key] = value
    return fields


def publication_contract(p: dict) -> None:
    """Ограничения поставки из схемы; хук работает без библиотеки jsonschema."""
    try:
        schema = json.loads(PUBLICATION_SCHEMA.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
        fields = schema["properties"]
        if not isinstance(p, dict) or set(p) != set(schema["required"]):
            raise RulesError(f"{PUBLICATION}: неверный набор полей")
        for key in ("schemaVersion", "mergeDraft"):
            expected = fields[key]["const"]
            if type(p[key]) is not type(expected) or p[key] != expected:
                raise RulesError(f"{PUBLICATION}: неверный {key}")
        scope = fields["prePush"]["properties"]
        if p["prePush"] != {key: rule["const"] for key, rule in scope.items()}:
            raise RulesError(f"{PUBLICATION}: неверный prePush")
        for key in ("mergeStates", "probeFlags", "worktreeAddModes", "worktreeAddFlags"):
            items = fields[key]["items"]
            choices = items["enum"] if "enum" in items else [items["const"]]
            values = p[key]
            if (not _is_str_list(values) or len(set(values)) != len(values)
                    or not set(values) <= set(choices)):
                raise RulesError(f"{PUBLICATION}: неверный {key}")
        effects = fields["effects"]["properties"]
        if not isinstance(p["effects"], dict) or set(p["effects"]) != set(effects):
            raise RulesError(f"{PUBLICATION}: неверный набор effects")
        for key, rule in effects.items():
            definition = schema["definitions"][rule["$ref"].removeprefix("#/definitions/")]
            choices = definition["enum"] if "enum" in definition else [definition["const"]]
            if p["effects"][key] not in choices:
                raise RulesError(f"{PUBLICATION}: недопустимый effects.{key}")
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        raise RulesError(f"{PUBLICATION_SCHEMA}: {e}") from e


def publication_policy() -> dict:
    """Политика поставки, не переопределяется данными рабочего дерева."""
    try:
        p = json.loads(PUBLICATION.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    except (OSError, ValueError) as e:
        raise RulesError(f"{PUBLICATION}: {e}") from e
    lists = {"landProtected", "additionalPushProtected", "targetKinds", "taskKinds",
             "blockedCommands", "probeFlags"}
    publication_contract(p)
    for key in lists:
        if not _is_str_list(p[key]) or not p[key] or len(set(p[key])) != len(p[key]):
            raise RulesError(f"{PUBLICATION}: {key}: нужен непустой список без повторов")
    if (type(p["allowHeadRead"]) is not bool or
            type(p["requireKnownRemoteHead"]) is not bool or
            p["guardWithoutProject"] not in ("skip", "template") or
            type(p["requireReviewApproval"]) is not bool or
            type(p["pushEveryTasks"]) is not int or p["pushEveryTasks"] < 1 or
            not isinstance(p["defaultRemote"], str) or not re.fullmatch(r"[a-zA-Z0-9][\w.-]*", p["defaultRemote"], re.ASCII) or
            not isinstance(p["taskPrefix"], str) or not re.fullmatch(r"[\w.-]+/", p["taskPrefix"], re.ASCII) or
            set(p["targetKinds"]) & set(p["taskKinds"]) or
            "protected" in p["targetKinds"] + p["taskKinds"]):
        raise RulesError(f"{PUBLICATION}: неверные параметры публикации")
    # Установленный хук хранит снимок той же схемы рядом со скриптами.
    schema = HOOK_BRANCHES if HOOK_BRANCHES.is_file() else default_file()
    try:
        branches = json.loads(schema.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)["branches"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise RulesError(f"{schema}: {e}") from e
    if not isinstance(branches, dict) or not _is_str_list(list(branches.values())):
        raise RulesError(f"{schema}: неверные branches")
    if not set(p["targetKinds"] + p["taskKinds"]) <= branches.keys():
        raise RulesError(f"{PUBLICATION}: неизвестный вид ветки в targetKinds или taskKinds")
    validate_task_routes(p, branches, distribution=True)
    return p


def validate_task_routes(policy: dict, branches: dict[str, str], *, distribution=False) -> None:
    """Проект может не использовать все виды, но задача не может стать обычной веткой."""
    parents = {policy["taskPrefix"] + branches[k] for k in policy["targetKinds"] if k in branches}
    for kind, template in branches.items():
        task = kind in policy["taskKinds"]
        parent, _, leaf = template.rpartition("/")
        if not task and ("<task>" in template or parent in parents):
            raise RulesError(f"{PUBLICATION}: taskKinds не согласованы с branches.{kind}")
        # У проекта шаблон может быть уже шаблона приёмника, а последний
        # сегмент — например unit-<key>. Реальное имя проверяет task_parent.
        if distribution and task and (parent not in parents or not leaf):
            raise RulesError(f"{PUBLICATION}: нет приёмника для branches.{kind}")


def targets_branch(targets, branch: str) -> bool:
    # A configured push refspec may map an entire namespace, including HEAD.
    return any(target == branch or ("*" in target and
               re.fullmatch(re.escape(target).replace(r"\*", ".*"), branch)) for target in targets)


def check_remote_head(rules: Rules, remote: str, *branches: str, cwd: str | None = None) -> None:
    prefix = f"refs/remotes/{remote}/"
    default = subprocess.run(["git", "symbolic-ref", "-q", prefix + "HEAD"],
                             cwd=cwd, text=True, capture_output=True)
    ref = default.stdout.strip()
    if rules.publication["requireKnownRemoteHead"] and (default.returncode or not ref.startswith(prefix)):
        raise RulesError(f"не определена основная ветка {remote}")
    if ref.startswith(prefix) and targets_branch(branches, ref[len(prefix):]):
        raise RulesError(f"push-branch: {ref[len(prefix):]} — основная ветка {remote}")


def push_protected(rules: Rules) -> set[str]:
    p = rules.publication
    return set(rules.protected) | set(p["landProtected"]) | set(p["additionalPushProtected"])


def explicit_destinations(args: list[str]) -> set[str]:
    positional = [a for a in args if not a.startswith("-")]
    refspecs = positional if any(a.startswith("--repo=") for a in args) else positional[1:]
    return {spec.lstrip("+").rsplit(":", 1)[-1].removeprefix("refs/heads/") for spec in refspecs}


def protected_destinations(rules: Rules, targets: set[str]) -> set[str]:
    protected = push_protected(rules) if (rules.delivery or {}).get("allowUnprotected") else rules.protected
    return {name for name in protected if targets_branch(targets, name)}


def delivery_target(rules: Rules, name: str) -> bool:
    return (name not in rules.publication["landProtected"]
            and match_branch(rules, name)[1] in rules.publication["targetKinds"])


def task_parent(rules: Rules, name: str) -> str | None:
    if match_branch(rules, name)[1] not in rules.publication["taskKinds"]:
        return None
    prefix = rules.publication["taskPrefix"]
    parent = name.rpartition("/")[0]
    if not parent.startswith(prefix) or not delivery_target(rules, parent[len(prefix):]):
        raise RulesError(f"не удалось определить приёмник задачи: {name}")
    return parent[len(prefix):]


def validate(data) -> list[str]:
    """Вернуть список причин, по которым схема не годится. Пусто — годится."""
    if not isinstance(data, dict):
        return ["правила должны быть объектом JSON"]
    errors: list[str] = []
    # `_note` и прочие `_`-поля — комментарии, а не правила.
    unknown = sorted(k for k in data if not k.startswith("_")
                     and k not in ("protected", "branches", "key", "worktrees", "delivery"))
    if unknown:
        errors.append("неизвестные поля: " + ", ".join(unknown))

    protected = data.get("protected")
    if "delivery" in data:
        d = data["delivery"]
        if not isinstance(d, dict) or set(d) - {"base", "remote", "pushEveryTasks", "merge", "allowUnprotected"}:
            errors.append("delivery: допустимы base, remote, pushEveryTasks, merge и allowUnprotected")
        else:
            if not isinstance(d.get("allowUnprotected", False), bool):
                errors.append("delivery.allowUnprotected: требуется true или false")
            n = d.get("pushEveryTasks")
            if "pushEveryTasks" in d and (type(n) is not int or n < 1):
                errors.append("delivery.pushEveryTasks: нужно положительное целое")
            if not isinstance(protected, list) or d.get("base") not in protected:
                errors.append("delivery.base: нужна защищённая ветка")
            remote = d.get("remote")
            if remote is not None and (not isinstance(remote, str) or not re.fullmatch(r"[a-zA-Z0-9][\w.-]*", remote)):
                errors.append("delivery.remote: нужно имя remote или null")
            if "merge" in d:
                merge = d["merge"]
                if (not isinstance(merge, dict) or set(merge) - {"method", "requiredChecks", "workflow"}
                    or merge.get("method") not in ("merge", "squash", "rebase")
                    or not _is_str_list(merge.get("requiredChecks"))
                    or ("workflow" in merge and (not isinstance(merge["workflow"], str) or not merge["workflow"].strip()))):
                    errors.append("delivery.merge: нужны method и requiredChecks, workflow — имя файла или workflow")
    if not _is_str_list(protected) or not protected:
        errors.append("protected: нужен непустой список имён защищённых веток")

    key = data.get("key")
    if not isinstance(key, str) or not key.strip():
        errors.append("key: нужно регулярное выражение для ключа задачи")
    else:
        try:
            re.compile(key)
        except re.error as e:
            errors.append(f"key: битое регулярное выражение ({e})")

    branches = data.get("branches")
    if not isinstance(branches, dict) or not branches:
        errors.append("branches: нужен непустой объект «вид → шаблон ветки»")
    else:
        for name, template in branches.items():
            if not isinstance(template, str) or not template.strip():
                errors.append(f"branches.{name}: шаблон ветки должен быть непустой строкой")
                continue
            found = re.findall(r"<[^>]*>", template)
            bad = [p for p in found if p not in PLACEHOLDERS]
            if bad:
                errors.append(
                    f"branches.{name}: неизвестная подстановка {', '.join(bad)}; "
                    "допустимы <key>, <task> и <version>")
            elif not found:
                errors.append(
                    f"branches.{name}: в шаблоне «{template}» нет <key> или <version> — "
                    "имя ветки нечем проверить")

    worktrees = data.get("worktrees")
    if not isinstance(worktrees, dict):
        errors.append("worktrees: нужен объект с группами " + ", ".join(GROUPS))
    else:
        unknown_groups = sorted(k for k in worktrees if k not in GROUPS)
        if unknown_groups:
            errors.append("worktrees: неизвестные группы " + ", ".join(unknown_groups))
        for group in GROUPS:
            value = worktrees.get(group)
            # Пустая группа допустима (у проекта нет таких деревьев), но само
            # поле должно быть списком строк: иначе шаблон не отличить от опечатки.
            if not isinstance(value, list) or not all(isinstance(x, str) and x.strip() for x in value):
                errors.append(f"worktrees.{group}: нужен список непустых glob-шаблонов")
                continue
            for pattern in value:
                if re.search(r"[<>]", pattern):
                    errors.append(
                        f"worktrees.{group}: «{pattern}» — подстановки <key> не поддерживаются, "
                        "нужен glob (*, ?)")
    return errors


def build(data, source: str, from_project: bool) -> Rules:
    errors = validate(data)
    if errors:
        raise RulesError(f"{source}: " + "; ".join(errors))
    worktrees = {group: tuple(data.get("worktrees", {}).get(group) or ())
                 for group in GROUPS}
    publication = publication_policy()
    if from_project and "delivery" in data:
        validate_task_routes(publication, data["branches"])
    return Rules(
        protected=tuple(data["protected"]),
        branches=dict(data["branches"]),
        key=str(data["key"]),
        worktrees=worktrees,
        source=source,
        from_project=from_project,
        publication=publication,
        delivery=data.get("delivery") if from_project else None,
    )


def load(root: str | os.PathLike | None = None,
         fallback: bool = True) -> Rules:
    path, from_project = find_file(root, fallback)
    try:
        data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    except OSError as e:
        raise RulesError(f"{path}: не читается ({e})") from e
    except ValueError as e:
        raise RulesError(f"{path}: битый JSON ({e})") from e
    return build(data, str(path), from_project)


# --------------------------------------------------------------------------
# Сопоставление
# --------------------------------------------------------------------------
def _branch_regex(template: str, key: str) -> re.Pattern:
    parts = re.split(r"(<key>|<version>|<task>)", template)
    out = []
    for part in parts:
        if part == "<key>":
            out.append(f"(?:{key})")
        elif part == "<task>":
            out.append(TASK)
        elif part == "<version>":
            out.append(f"(?:{VERSION})")
        elif part:
            out.append(re.escape(part))
    return re.compile("".join(out))


def branch_templates(rules: Rules) -> dict[str, str]:
    """Вид ветки → шаблон, как написано в правилах."""
    return dict(rules.branches)


def match_branch(rules: Rules, name: str) -> tuple[bool, str, str]:
    """(подходит, вид ветки или protected, причина).

    Защищённые ветки считаются допустимыми по имени: `main` и `develop` не
    обязаны подходить под шаблон задачи. Создавать их локально можно — guard
    запрещает только имена вне схемы.
    """
    name = str(name or "")
    if not name:
        return False, "", "пустое имя ветки"
    if name in rules.protected:
        return True, "protected", f"защищённая ветка {name}"
    for kind, template in rules.branches.items():
        if _branch_regex(template, rules.key).fullmatch(name):
            return True, kind, template
    return False, "", ""


def expected_branches(rules: Rules) -> list[str]:
    return list(rules.branches.values())


def worktree_patterns(rules: Rules) -> list[str]:
    """Все шаблоны деревьев: агентские, задачи, старый каталог."""
    out: list[str] = []
    for group in GROUPS:
        for pattern in rules.worktrees.get(group, ()):
            if pattern not in out:
                out.append(pattern)
    return out


def match_worktree(rules: Rules, name: str) -> tuple[bool, str, str]:
    """(подходит, группа, шаблон).

    Сверяется и полное имя, и последний сегмент: дерево зовётся `agent-x`
    в `.opencode/worktrees/`, а правило легаси написано путём
    `.claude/worktrees/*`.
    """
    value = str(name or "").strip().rstrip("/")
    if not value:
        return False, "", ""
    candidates = [value]
    base = value.rsplit("/", 1)[-1]
    if base and base != value:
        candidates.append(base)
    for group in GROUPS:
        for pattern in rules.worktrees.get(group, ()):
            if any(fnmatch.fnmatchcase(c, pattern) for c in candidates):
                return True, group, pattern
    return False, "", ""


def matches_patterns(patterns, name: str) -> bool:
    """Шаблоны без объекта правил — для worktree_clean.py и тестов."""
    value = str(name or "").strip().rstrip("/")
    if not value:
        return False
    candidates = [value]
    base = value.rsplit("/", 1)[-1]
    if base and base != value:
        candidates.append(base)
    return any(fnmatch.fnmatchcase(c, p) for p in patterns for c in candidates)


def consistency_errors(rules: Rules) -> list[str]:
    """Шаблоны веток и деревьев должны говорить об одном и том же.

    Проба `git.branch-rules` краснеет, если ветка `feature/<key>` даёт дерево,
    которое не узнает ни один шаблон `worktrees.task`: cleaner молча перестал
    бы убирать слитые деревья задач. Ветки без `<key>` (release) в рабочих
    деревьях не живут — их режут в основном checkout.
    """
    errors: list[str] = []
    task = rules.worktrees.get("task", ())
    if not any(rules.worktrees.get(g) for g in GROUPS):
        errors.append("worktrees: нет ни одного шаблона — cleaner не узнает деревьев")
    for kind, template in rules.branches.items():
        if "<key>" not in template:
            continue
        sample = template.replace("<key>", "x").replace("/", "-")
        if not any(fnmatch.fnmatchcase(sample, p) for p in task):
            errors.append(
                f"ветка {kind} «{template}» даёт дерево {sample.replace('-x', '-*')}, "
                f"а worktrees.task его не ловит: {list(task) or '(пусто)'}")
    for group in ("agent", "task", "legacy"):
        if not rules.worktrees.get(group) and group != "legacy":
            errors.append(f"worktrees.{group}: пусто — такие деревья не узнаются")
    return errors


# --------------------------------------------------------------------------
# Создание ветки по команде оболочки
# --------------------------------------------------------------------------
WRAPPERS = {"env", "command", "exec", "nohup", "time", "sudo", "doas"}
GIT_VALUE_OPTS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace",
                  "--config-env", "--super-prefix", "--exec-path"}


def _strip_prefix(argv: list[str]) -> list[str]:
    """Снять присваивания и обёртки: `A=1 sudo -u x git …` → `git …`."""
    i = 0
    while i < len(argv):
        token = argv[i]
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", token):
            i += 1
            continue
        if os.path.basename(token) in WRAPPERS:
            i += 1
            while i < len(argv) and argv[i].startswith("-"):
                i += 1
            continue
        break
    return argv[i:]


def _values(args: list[str], flags: tuple[str, ...]) -> list[str]:
    """Значения флагов; поддерживается и `-b name`, и `-bname`, `--create=name`."""
    out: list[str] = []
    i = 0
    while i < len(args):
        token = args[i]
        for flag in flags:
            if token == flag:
                if i + 1 < len(args):
                    out.append(args[i + 1])
                break
            if token.startswith(flag + "=") and len(token) > len(flag) + 1:
                out.append(token[len(flag) + 1:])
                break
            if (len(flag) == 2 and token.startswith(flag)
                    and not token.startswith("--") and len(token) > 2):
                out.append(token[2:])
                break
        i += 1
    return out


def worktree_add(args: list[str], policy: dict) -> list[str]:
    # Не считать значение --reason или путь после -- режимом создания.
    modes = policy["worktreeAddModes"]
    allowed = policy["worktreeAddFlags"]
    names = []
    detached = False
    tokens = iter(args)
    for token in tokens:
        if token == "--":
            break
        if token.startswith("--"):
            flag = "--reason" if token.startswith("--reason=") else token
            if flag != "--detach" and flag not in allowed:
                raise RulesError(f"worktree add: недопустимый флаг {flag}")
            if token == "--reason":
                next(tokens, None)
            elif token in ("--detach", "--no-detach"):
                detached = token == "--detach"
        elif token.startswith("-"):
            # В группе коротких флагов -b/-B забирает остаток или следующий аргумент.
            for index, option in enumerate(token[1:], 1):
                if option in ("b", "B"):
                    names.append(token[index + 1:] or next(tokens, ""))
                    break
                if option == "d":
                    detached = True
                elif "-" + option not in allowed:
                    raise RulesError(f"worktree add: недопустимый флаг -{option}")
    if detached and not names and "detach" in modes:
        return []
    if not detached and len(names) == 1 and names[0] and not names[0].startswith("-") and "branch" in modes:
        return names
    raise RulesError("worktree add: требуется разрешённый явный режим (-b <ветка> или --detach)")


def created_branches(command: str, strict=False, *, rules: Rules | None = None) -> list[str]:
    """Имена веток, которые команда создаёт.

    Составная команда разбирается общим лексером `shell_split.py`, а не
    поиском подстроки: `echo "git switch -c x"` — не создание ветки, а
    `git status && git checkout -b x` — создание.
    """
    from shell_split import segments

    try:
        simple = segments(command)
    except Exception:
        if strict:
            raise RulesError("не удалось разобрать команду Git")
        return []
    policy = publication_policy() if strict else None
    out: list[str] = []
    for seg in simple:
        argv = _strip_prefix(seg)
        if not argv or os.path.basename(argv[0]) != "git":
            continue
        i = 1
        # Глобальные флаги git: `-C путь`, `-c key=value` и т. п.
        while i < len(argv) and argv[i].startswith("-"):
            if argv[i] in GIT_VALUE_OPTS and i + 1 < len(argv):
                i += 2
            else:
                i += 1
        if i >= len(argv):
            continue
        sub, args = argv[i], argv[i + 1:]
        if policy and sub in policy["blockedCommands"]:
            # branch_policy verifies the actual destinations with Git, and
            # pre-push checks the final refs. Keep the explicit veto here too.
            if sub == "push" and rules and (rules.delivery or {}).get("allowUnprotected"):
                if blocked := protected_destinations(rules, explicit_destinations(args)):
                    raise RulesError("пуш в защищённую ветку: " + ", ".join(sorted(blocked)))
                continue
            flags = args[:-2] if args[-2:-1] == ["--"] else args[:-1]
            read_head = (sub == "symbolic-ref" and policy["allowHeadRead"] and args[-1:] == ["HEAD"]
                         and set(flags) <= {"-q", "--quiet", "--short", "--recurse", "--no-recurse"})
            if not read_head:
                raise RulesError("Публикация только через ./.opencode/push-branch; прямое изменение refs запрещено")
        names: list[str] = []
        if sub == "switch":
            names = _values(args, ("-c", "-C", "--create", "--force-create", "--orphan"))
        elif sub == "checkout":
            names = _values(args, ("-b", "-B", "--orphan"))
        elif sub == "branch":
            # Переименование и копирование обходят reference-transaction.
            if any(x in ("--move", "--copy") or re.fullmatch("-[f]*[mMcC]f*", x) for x in args):
                names = args[-1:]
            elif args and not args[0].startswith("-"):
                names = [args[0]]
            elif args and args[0] in ("-f", "--force", "--", "--track", "--no-track"):
                names = args[1:2]
        elif sub == "worktree":
            if args[:1] == ["add"]:
                names = (worktree_add(args[1:], policy) if policy
                         else _values(args[1:], ("-b", "-B")))
        for name in names:
            if strict and (name != name.strip() or "\n" in name):
                raise RulesError("пробелы в имени ветки")
            if name and name not in out:
                out.append(name)
    return out


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def _reason_branch(rules: Rules, name: str) -> str:
    expected = ", ".join(expected_branches(rules))
    return (
        f"ветка '{name}' не соответствует правилам имён ({rules.source}).\n"
        f"Ожидается один из шаблонов: {expected}\n"
        f"где <key> — {rules.key}, <version> — {VERSION}.\n"
        "Создание ветки с другим именем запрещено: имя ветки — это адрес, "
        "по которому работу найдут ревьюер и слияние.")


def _reason_worktree(rules: Rules, name: str) -> str:
    patterns = worktree_patterns(rules) or ["(нет шаблонов)"]
    return (
        f"имя дерева '{name}' не соответствует правилам ({rules.source}).\n"
        "Ожидается один из шаблонов: " + ", ".join(patterns))


def main(argv: list[str] | None = None) -> int:
    args = list(argv if argv is not None else sys.argv[1:])
    cwd = Path.cwd()
    while args and args[0] in ("--cwd",):
        if len(args) < 2:
            print("--cwd: нужен путь", file=sys.stderr)
            return 2
        cwd = Path(args[1])
        args = args[2:]
    if args and args[0].startswith("--cwd="):
        cwd = Path(args[0].split("=", 1)[1])
        args = args[1:]
    if not args:
        print(__doc__, file=sys.stderr)
        return 2
    command, rest = args[0], args[1:]

    if command == "created-branches":
        for name in created_branches(sys.stdin.read()):
            print(name)
        return 0

    try:
        rules = load(cwd)
    except RulesNotFound as e:
        print(f"правила веток не найдены: {e}", file=sys.stderr)
        return 1
    except RulesError as e:
        print(f"правила веток битые: {e}", file=sys.stderr)
        return 2

    if command == "dispatch-parent":
        if len(rest) != 1 or not rules.delivery:
            return 2
        try:
            parent = task_parent(rules, rest[0])
            if not parent and not delivery_target(rules, rest[0]):
                raise RulesError("Ожидается приёмник или локальная ветка задачи")
        except RulesError as e:
            print(e, file=sys.stderr)
            return 2
        print(json.dumps({"taskParent": parent, "base": rules.delivery["base"]}))
        return 0
    if command in ("guard", "project-guard"):
        if command == "project-guard" and not rules.from_project and rules.publication["guardWithoutProject"] == "skip":
            return 0
        try:
            for name in created_branches(sys.stdin.read(), rules.delivery is not None, rules=rules):
                if not match_branch(rules, name)[0]:
                    raise RulesError(_reason_branch(rules, name))
        except RulesError as e:
            print(e, file=sys.stderr)
            return 2
        return 0
    if command == "validate":
        problems = consistency_errors(rules)
        if problems:
            print("правила веток не согласованы: " + "; ".join(problems), file=sys.stderr)
            return 2
        origin = "проект" if rules.from_project else "дефолт каркаса"
        print(f"правила веток в порядке ({origin}): {rules.source}; "
              f"веток {len(rules.branches)}, шаблонов деревьев "
              f"{len(worktree_patterns(rules))}")
        return 0

    if command == "check-branch":
        if not rest:
            print("check-branch: нужно имя ветки", file=sys.stderr)
            return 2
        ok, kind, template = match_branch(rules, rest[0])
        if not ok:
            print(_reason_branch(rules, rest[0]), file=sys.stderr)
            return 2
        print(f"ветка '{rest[0]}' подходит: {template if kind != 'protected' else 'protected'}")
        return 0

    if command == "worktree-match":
        if not rest:
            print("worktree-match: нужно имя дерева", file=sys.stderr)
            return 2
        ok, group, pattern = match_worktree(rules, rest[0])
        if not ok:
            print(_reason_worktree(rules, rest[0]), file=sys.stderr)
            return 2
        print(f"дерево '{rest[0]}' подходит: {group} / {pattern}")
        return 0

    if command == "worktree-patterns":
        for pattern in worktree_patterns(rules):
            print(pattern)
        return 0

    print(f"неизвестная команда: {command}", file=sys.stderr)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
