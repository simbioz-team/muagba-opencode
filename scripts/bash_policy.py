"""Validated distribution policy. Never resolve it relative to the guarded cwd."""
from __future__ import annotations

import ast
import json
import os
import re
import subprocess
import sys
from fnmatch import fnmatchcase
from pathlib import Path

DEFAULTS = Path(__file__).resolve().parents[1] / "src/permissions/defaults"
UPDATE_MARKER = DEFAULTS.parents[1] / "configuration/update-marker.json"


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate policy key")
    return result


def validate(value, schema, where="bash-policy"):
    if isinstance(schema, dict):
        if not isinstance(value, dict) or value.keys() != schema.keys():
            raise ValueError(where)
        for key, spec in schema.items():
            validate(value[key], spec, f"{where}.{key}")
    elif isinstance(schema, list):
        if not isinstance(value, list) or not value:
            raise ValueError(where)
        for item in value:
            validate(item, schema[0], where)
    elif isinstance(schema, tuple):
        if value not in schema:
            raise ValueError(where)
    elif schema is re.compile:
        validate(value, str, where)
        re.compile(value)
    elif type(value) is not schema or (schema is int and value < 0) or (
        schema is str and (not value.strip() or "\0" in value or "\n" in value)
    ):
        raise ValueError(where)


def load():
    policy = json.loads((DEFAULTS / "bash-policy.json").read_text(encoding="utf8"), object_pairs_hook=unique)
    channels = [("shell", "file", "computed")]
    # Автономным хукам недоступен jsonschema: проверяем входные типы и
    # семантику Python regex здесь, схему поставки — в test_distribution_schema.
    validate(policy, {
        "version": int,
        "skipWhenOff": [("file", "write", "delete", "worktree", "commands", "frame", "branch")],
        "source": {"template": str, "package": str, "packageName": str, "scripts": str, "legacyPlugin": str},
        "owner": {"directory": str, "entry": str, "file": str},
        "locks": {name: [re.compile] for name in ("frame-unlock", "guards-off", "guards-marker")},
        "machine": {"executables": [str], "options": [str], "prefixes": [str], "patterns": [re.compile]},
        "commands": [dict],
        "recursive": {"executables": [str], "short": str, "long": [str], "exact": [str],
                      "literal": [str], "maxDepth": int},
        "worktree": {"remove": [str], "force": [str], "branch": [str], "delete": [[str]],
                     "denyRemove": [("dirty", "clean", "unknown")],
                     "denyBranch": [("unique", "merged", "unknown")],
                     "denyRecursive": [("registered", "other")]},
        "heavy": {"readers": [str], "shells": [str], "slots": [str], "maxDepth": int},
        "artifacts": {"directories": [str], "files": [str],
                      "askWhen": [("exists", "worktree", "ignored", "notArtifact")]},
        "paths": {"fallback": channels, "exclude": str, "once": str,
                  "linkCounts": [("file", "shell")], "allowUnknownOnce": bool, "word": re.compile},
    })
    if policy["version"] != 1:
        raise ValueError("unsupported bash-policy version")
    for section in ("owner", "source"):
        for key, path in policy[section].items():
            if key == "packageName":
                continue
            if "\\" in path or any(part in ("", ".", "..") for part in path.split("/")) or (
                key == "template" and "/" in path
            ):
                raise ValueError(f"{section}.{key}")
    for rule in policy["commands"]:
        spec = {"argv": [str], "all": [[str]], "message": [str]}
        for key, kind in (("unlessPrefix", [str]), ("orShortFlags", str)):
            if key in rule:
                spec[key] = kind
        validate(rule, spec, "commands")
        if len(rule["message"]) != 2:
            raise ValueError("commands.message")
    paths = policy["paths"]
    markers = paths["exclude"] + paths["once"]
    if len(set(markers)) != 2 or len(markers) != 2:
        raise ValueError("paths markers")
    return policy


POLICY = load()


def is_base_repo(root: Path) -> bool:
    cfg = POLICY["source"]
    if not (root / cfg["template"]).is_dir() or not (root / cfg["scripts"]).is_dir():
        return False
    package = root / cfg["package"]
    if not package.is_file() or package.is_symlink():
        return False
    try:
        data = json.loads(package.read_text(encoding="utf8"), object_pairs_hook=unique)
    except (OSError, ValueError, RecursionError):
        return False
    return isinstance(data, dict) and data.get("name") == cfg["packageName"]


def owner_dir(directory: Path):
    source, owner = POLICY["source"], POLICY["owner"]
    while directory != directory.parent:
        if directory.name == source["template"] and (
            is_base_repo(directory.parent) or (directory.parent / source["legacyPlugin"]).is_dir()
        ):
            directory = directory.parent
            continue
        if ((directory / owner["directory"]).is_dir() or (directory / owner["entry"]).exists()
                or (directory / owner["file"]).is_file()):
            return directory
        directory = directory.parent


def matches(patterns, text):
    return all(re.search(pattern, text) for pattern in patterns)


def mentions(text, pattern, word):
    if not pattern:
        return False
    for match in re.finditer(re.escape(pattern), text):
        start, end = match.span()
        if start and re.fullmatch(word, text[start - 1]):
            continue
        if end < len(text) and re.fullmatch(word, pattern[-1]) and re.fullmatch(word, text[end]):
            continue
        return True
    return False


def protected(root, channel, text):
    cfg = POLICY["paths"]
    patterns = (DEFAULTS / "policy-paths.txt").read_text(encoding="utf8").splitlines()
    if UPDATE_MARKER.is_file():
        patterns.append(json.loads(UPDATE_MARKER.read_bytes())["path"])
    project = root / ".opencode/protected-paths.txt"
    if project.is_file() or channel in cfg["fallback"]:
        source = project if project.is_file() else DEFAULTS / "protected-paths.txt"
        patterns.extend(line.partition("#")[0].replace(" ", "")
                        for line in source.read_text(encoding="utf8").splitlines())
    computed = channel == "computed"
    if computed:
        text = text.replace('"', "").replace("'", "")
    for pat in patterns:
        if pat.startswith(cfg["exclude"]):
            if computed:
                text = text.replace(pat[1:], "")
            elif mentions(text, pat[1:], cfg["word"]):
                return
    for pat in patterns:
        if pat.startswith(cfg["exclude"]):
            continue
        once = pat.startswith(cfg["once"])
        if once:
            pat = pat[1:]
            if computed:
                if cfg["allowUnknownOnce"]:
                    continue
            elif not (os.path.exists(text) or (channel in cfg["linkCounts"] and os.path.islink(text))):
                continue
        if mentions(text, pat, cfg["word"]):
            return ("+" if once and channel == "file" else "") + pat


def deletion(root, path):
    cfg = POLICY["artifacts"]

    def git(*args):
        return subprocess.run(["git", "-C", root, *args], capture_output=True).returncode == 0

    facts = {
        "exists": lambda: path.exists(),
        "worktree": lambda: git("rev-parse", "--is-inside-work-tree"),
        "ignored": lambda: git("check-ignore", "-q", "--", path),
        "notArtifact": lambda: not (
            set(path.relative_to(root).parts).intersection(cfg["directories"])
            or any(fnmatchcase(path.name, pattern) for pattern in cfg["files"])
        ),
    }
    return all(facts[name]() for name in cfg["askWhen"])


def batch(mode, work):
    from guards_switch import is_off

    # NUL не встречается в путях. Прочитать весь пакет до первого решения:
    # закрытие канала раньше времени могло бы оборвать отправителя (pipefail).
    command, *fields = sys.stdin.read().split("\0")
    if fields.pop() != "":
        raise ValueError("incomplete guard batch")
    switches = {}

    def skipped(root):
        if root not in switches:
            switches[root] = is_off(root)
        return switches[root]

    for target in fields:
        if not target:
            print("allow")
            continue
        if mode == "write" and target == "?":
            pattern = None if skipped(Path(work)) else protected(Path(work), "computed", command)
            print("deny:" + pattern if pattern else "allow")
            continue
        # Сохраняем проверку исходного имени, даже если ссылка ведёт в
        # проект со снятой защитой. rm меняет саму ссылку, не её цель.
        path = Path(target)
        resolved = path.resolve() if mode == "write" else path.parent.resolve() / path.name
        decision = "allow"
        for candidate in dict.fromkeys((path, resolved)):
            owner = owner_dir(candidate.parent)
            root = owner or Path(work)
            if skipped(root):
                continue
            pattern = protected(root, "shell", target if candidate == path else str(candidate))
            if pattern:
                decision = "deny:" + pattern
                break
            if mode == "delete" and owner and deletion(owner, candidate):
                decision = "ask"
        print(decision)


def printed_membership(command, patterns):
    """Only exempt a single literal tested for membership in a printed report."""
    header, _, body = command.partition("\n")
    match = re.fullmatch(r"(?:STATIC=1 )?python3 - <<'([A-Za-z_][A-Za-z_0-9]*)'", header)
    if not match or "\r" in command:
        return False
    lines = body.removesuffix("\n").split("\n")
    if lines[-1] != match[1] or match[1] in lines[:-1]:
        return False
    source = "\n".join(lines[:-1])
    try:
        program = ast.parse(source)
    except (ValueError, SyntaxError, RecursionError):
        return False
    for node in ast.walk(program):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "print"):
            continue
        for arg in node.args:
            if not (isinstance(arg, ast.Compare) and len(arg.ops) == 1 and isinstance(arg.ops[0], ast.In)
                    and isinstance(arg.comparators[0], ast.Name) and isinstance(arg.left, ast.Constant)
                    and isinstance(arg.left.value, str) and matches(patterns, arg.left.value)):
                continue
            literal = ast.get_source_segment(source, arg.left)
            if (literal in (f"'{arg.left.value}'", f'"{arg.left.value}"')
                    and not matches(patterns, command.replace(literal, "", 1))):
                return True
    return False


if __name__ == "__main__":
    mode, *args = sys.argv[1:]
    if mode == "skip":
        print("file write delete worktree commands frame branch")
    elif mode == "owner":
        print(owner_dir(Path(args[0])) or "")
    elif mode == "locks":
        command = sys.stdin.read()
        for name in ("frame-unlock", "guards-off", "guards-marker"):
            if matches(POLICY["locks"][name], command):
                if name == "guards-marker" and printed_membership(command, POLICY["locks"][name]):
                    continue
                print(name)
                break
    elif mode in ("delete", "write"):
        batch(mode, args[0])
    elif mode == "file":
        print(protected(Path(args[0]), mode, sys.stdin.read()) or "")
    else:
        raise ValueError(mode)
