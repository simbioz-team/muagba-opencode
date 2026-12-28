"""Предпросмотр, применение, восстановление и откат профиля проверок."""

import argparse
from contextlib import ExitStack, contextmanager
import errno
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import uuid4

from src.checks.plan import decisions
from src.checks.update_lock import PENDING, checks_reader, git_directories, lock_directory, require_complete_configuration
from src.checks.workflow import PROFILE_FILES, ROOT, configuration_layers
from src.configuration.file_transaction import DIR_FLAGS, FileImage, parent_directory, remove_draft, replace, snapshot
from src.configuration.manifest import (
    GENERAL_CONFIGURATION as GENERAL, read_general_configuration, read_project_manifest, require_compatible_version,
)
from src.configuration.reader import write_override_value


MANIFEST = ".muagba/manifest.json"
IGNORE = ".muagba/.gitignore"
LAUNCHER = ".opencode/check.sh"
RESOLVER = ".opencode/plugin-root"
OLD_LAUNCHER = ".claude/check.sh"
BACKUP = ".opencode/check-legacy.sh"
RUNTIME_INPUTS = (
    ".opencode/muagba-root", ".claude/muagba-root", "opencode.jsonc", "opencode.json",
    ".opencode/opencode.jsonc", ".opencode/opencode.json",
)
LAST = "muagba-checks-last.json"
FILES = [f"checks/{name}.yaml" for name in PROFILE_FILES]
TARGETS = {
    LAUNCHER, RESOLVER, BACKUP, MANIFEST, IGNORE,
    *(f".muagba/{prefix}{name}" for prefix in ("", "defaults/") for name in [GENERAL, *FILES]),
}
DIRECTORIES = {str(parent) for name in TARGETS for parent in Path(name).parents if parent != Path(".")}
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=True, indent=2) + "\n").encode()


def content(image):
    return None if image is None else image.data


def digest(image):
    return None if image is None else {"sha256": sha256(image.data).hexdigest(), "mode": oct(image.mode)}


def profile_enabled(manifest):
    return manifest is not None and (
        any(name.startswith("checks/") for name in manifest["schemaVersions"])
        or any(name.startswith("defaults/checks/") for name in manifest["managedFiles"])
    )


def text_override(definition, reference):
    lines = [
        definition["description"], "", "Укажите только изменения относительно базовых настроек MUAGBA.",
        f"Базовые настройки: {reference}", "", "Пример:", *definition["example"].splitlines(), "",
    ]
    return "".join(f"# {line}\n" if line else "#\n" for line in lines).encode()


def check_entry_point(path, image):
    if image is None or not image.mode & 0o100:
        raise ValueError(f"{path}: нужна исполняемая точка входа")


def profile_summary(root, read, sample_paths):
    configuration, sources = configuration_layers(root, read_file=read, preview=True)
    scenarios = [("вся группа", None), ("без изменений", [])]
    if sample_paths:
        scenarios.append(("выбранные пути", sample_paths))
    routes = {}
    for section, level in (("workflow", False), ("readiness", True)):
        for route in configuration[section]:
            runs = {}
            for label, paths in scenarios if not level else scenarios[:1]:
                group, scope, entries = decisions(
                    configuration, None if level else route, route if level else None, paths, root,
                )
                runs[label] = {"group": group, "scope": scope, "checks": entries}
            routes[f"{section}/{route}"] = runs
    checks = {
        key: {**value, "reuse": value.get("reuse", True)} for key, value in configuration["checks"].items()
    }
    return {"checks": checks, "routes": routes, "groups": configuration["groups"], "sources": sources}


def legacy_summary(path, image):
    if image is None:
        return {"launcher": None, "status": "not_configured"}
    # Reconnaissance only: dynamic Bash, sourced files and Make targets can
    # change the commands and the route. None are evaluated during preview.
    commands, branches, dependencies, groups = [], [], set(), {}
    for index, line in enumerate(image.data.decode("utf-8", "replace").splitlines(), 1):
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        if re.search(r"\b(if|elif|case|source|eval|function)\b|\$\(|&&|\|\||^\.", text):
            branches.append({"line": index, "text": text})
        if match := re.match(r"(?:run|run_target|heavy_target|exec|make|just|npm|npx|uv|python3?|pytest|bash)\b", text):
            commands.append({"line": index, "text": text})
            dependencies.add(match[0])
        labels = re.findall(r"(?<![\w.-])check(?:-docs|-quick|-ready)?(?![\w.-])", text)
        if "MUAGBA_GATE_EVENT" in text:
            labels.append("gate")
        if "--ready" in text:
            labels.append("ready")
        for label in dict.fromkeys(labels):
            groups.setdefault(label, []).append(index)
    return {
        "launcher": path, "commands": commands, "dependencies": sorted(dependencies - {"run", "exec", "run_target",
                                                                                  "heavy_target"}),
        "groups": groups,
        "routes": "Группы — найденные цели и развилки; точное соответствие событиям нужно сверить вручную",
        "unresolved": branches, "warning": "Статический обзор неполон; Bash не импортируется и не выполняется",
    }


def read_overrides(directory):
    if directory is None:
        return {}
    fd = os.open(directory, DIR_FLAGS)
    try:
        names = set(os.listdir(fd))
        permitted = {f"{name}.yaml" for name in PROFILE_FILES}
        if not names or names - permitted:
            raise ValueError(f"{directory}: ожидаются только проектные YAML профиля: {', '.join(sorted(permitted))}")
        return {f"checks/{name}": snapshot(fd, name).data for name in sorted(names)}
    finally:
        os.close(fd)


def prepare_profile(root, before, stage, overrides):
    def read(name):
        return content(before(name))

    manifest = read_project_manifest(root, read_file=read)
    if manifest:
        require_compatible_version(manifest, MANIFEST, VERSION)
    installed = profile_enabled(manifest)
    if installed and overrides:
        raise ValueError("Установленный профиль обновляется с текущими переопределениями; --overrides только для перехода")

    target_manifest = manifest or {"muagbaVersion": VERSION, "schemaVersions": {}, "managedFiles": {}}
    # Unrelated sections retain their versions; no compatibility change is
    # made on behalf of other subsystems.
    target_manifest = {
        **target_manifest, "schemaVersions": dict(target_manifest["schemaVersions"]),
        "managedFiles": dict(target_manifest["managedFiles"]),
    }
    bundled = ROOT / "src/checks"
    definitions = {
        filename: (
            (bundled / "defaults" / Path(filename).name).read_bytes(),
            PROFILE_FILES[Path(filename).stem],
        ) for filename in FILES
    }
    if manifest is None:
        definitions[GENERAL] = ((ROOT / "src/configuration/defaults/config.yaml").read_bytes(), {
            "schemaVersion": 1, "description": "Общие настройки MUAGBA.", "example": "{}",
        })
    for file, (base, definition) in definitions.items():
        base_name = f"defaults/{file}"
        base_path, user_path = f".muagba/{base_name}", f".muagba/{file}"
        current_base = before(base_path)
        if (current_base and base_name not in target_manifest["managedFiles"] and current_base.data != base):
            raise ValueError(f"{base_path}: незарегистрированная база отличается; сохраните её как переопределение")
        stage(base_path, base)
        target_manifest["schemaVersions"][file] = definition["schemaVersion"]
        target_manifest["managedFiles"][base_name] = sha256(base).hexdigest()
        current_user = before(user_path)
        if file in overrides and current_user is not None and current_user.data != overrides[file]:
            raise ValueError(
                f"{user_path}: черновик отличается от существующего файла; объедините их вручную\n"
                f"Существующий файл:\n{current_user.data.decode('utf-8', 'replace')}\n"
                f"Черновик:\n{overrides[file].decode('utf-8', 'replace')}"
            )
        if current_user is None:
            reference = f"../defaults/{file}" if "/" in file else f"./defaults/{file}"
            stage(user_path, overrides.get(file, text_override(definition, reference)))

    if (ignore := before(IGNORE)) is None:
        stage(IGNORE, b"/local/\n/runtime/\n")
    else:
        lines = ignore.data.decode("utf-8-sig").splitlines()
        last_negation = max((index for index, line in enumerate(lines) if line.startswith("!")), default=-1)
        if not {"/local/", "/runtime/"} <= {line.rstrip(" ") for line in lines[last_negation + 1:]}:
            raise ValueError(f"{IGNORE}: добавьте /local/ и /runtime/ после исключений; файл не будет переписан")

    if manifest != target_manifest:
        stage(MANIFEST, json_bytes(target_manifest))
    general = read_general_configuration(root, VERSION, manifest=manifest, read_file=read)
    if general.get("mechanisms", {}).get("checks") == "legacy":
        path = f".muagba/{GENERAL}"
        old = read(path)
        stage(path, write_override_value(
            old.decode("utf-8") if old else "", ["mechanisms", "checks"], "planner", path,
        ).encode())
    return installed


def resolve_runtime(root, read, resolver_template):
    for path in RUNTIME_INPUTS:
        read(path)
    # Run the packaged resolver, not the project's script. No shell startup
    # files, project commands or user Python modules participate in preview.
    result = subprocess.run(
        ["/bin/bash", "-s", "--", "--project", str(root)], input=resolver_template,
        env={"PATH": os.defpath}, capture_output=True, check=True, timeout=5,
    )
    location = os.fsdecode(result.stdout).removesuffix("\n")
    hint = os.environ.get("MUAGBA_PLUGIN_ROOT")
    explicit = Path(hint).resolve() if hint and (Path(hint) / "src/checks/entry.py").is_file() else None
    if explicit and explicit != ROOT:
        raise ValueError(f"MUAGBA_PLUGIN_ROOT выбирает другой пакет: {explicit}; ожидался {ROOT}")
    selected = Path(location).resolve() if location else explicit
    if selected != ROOT:
        raise ValueError(
            f"Лаунчер проекта выбирает пакет {selected or 'не найден'} вместо {ROOT}; "
            "сначала подключите этот пакет и обновите запись о его корне"
        )
    return {"package": str(selected), "source": "plugin-root" if location else "MUAGBA_PLUGIN_ROOT"}


def prepare_launcher(root, before, stage, installed, replace_launcher):
    launcher = (ROOT / "src/checks/check.sh").read_bytes()
    resolver_template = (ROOT / "template/.opencode/plugin-root").read_bytes()
    current = before(LAUNCHER)
    old = before(OLD_LAUNCHER)
    before(BACKUP)
    resolver = before(RESOLVER)
    if resolver is None:
        stage(RESOLVER, resolver_template, 0o755)
    elif (not resolver.mode & 0o100 or sha256(resolver.data).hexdigest() not in
          json.loads((ROOT / "sync/history.json").read_bytes())[RESOLVER]):
        raise ValueError(f"{RESOLVER}: отличается от штатного; согласуйте совместимый резолвер до перехода")
    elif resolver.data != resolver_template:
        stage(RESOLVER, resolver_template)
    runtime = resolve_runtime(root, before, resolver_template)
    if current and current.data != launcher:
        if installed and not replace_launcher:
            raise ValueError(f"{LAUNCHER}: проектная точка входа; замена требует --replace-launcher")
        if (backup := before(BACKUP)) is not None and backup != current:
            raise ValueError(f"{BACKUP}: путь занят; исходный скрипт нельзя сохранить")
        stage(BACKUP, current.data, current.mode)
    stage(LAUNCHER, launcher, 0o755 if current is None or current.data != launcher else current.mode | 0o100)
    return (LAUNCHER, current, runtime) if current else (OLD_LAUNCHER, old, runtime)


def collect_plan(root, root_fd, overrides, sample_paths, replace_launcher):
    inputs, outputs = {}, {}

    def before(path):
        if path not in inputs:
            inputs[path] = snapshot(root_fd, path)
        return inputs[path]

    def stage(path, data, mode=None):
        original = before(path)
        after = FileImage(data, mode if mode is not None else original.mode if original else 0o644)
        if original != after:
            outputs[path] = after

    # The first project write blocks the legacy launcher; by the time it is
    # restored (on rollback or recovery), the old profile has been restored.
    installed = prepare_profile(root, before, stage, overrides)
    legacy_path, legacy_image, runtime = prepare_launcher(root, before, stage, installed, replace_launcher)

    def after(path):
        return content(outputs.get(path, before(path)))

    old_plan = (profile_summary(root, lambda path: content(before(path)), sample_paths) if installed
                else legacy_summary(legacy_path, legacy_image))
    new_plan = profile_summary(root, after, sample_paths)
    changes = {name: (inputs[name], outputs[name]) for name in [LAUNCHER, RESOLVER, *outputs] if name in outputs}
    report = {
        "project": str(root), "operation": "update" if installed else "transition",
        "pluginVersion": VERSION, "runtime": runtime, "scenarios": sample_paths,
        "before": old_plan, "after": new_plan,
        "files": [
            {"path": name, "before": digest(old), "after": digest(new),
             "oldText": None if old is None else old.data.decode("utf-8", "replace"),
             "newText": new.data.decode("utf-8", "replace")}
            for name, (old, new) in changes.items()
        ],
    }
    approval = sha256(json_bytes([report, {key: digest(inputs[key]) for key in sorted(inputs)}])).hexdigest()
    return {**report, "approval": approval}, changes, inputs


@contextmanager
def locked_project(root, *, exclusive):
    directories = git_directories(root)
    if not directories:
        raise ValueError(f"{root}: укажите корень рабочего дерева Git")
    tree, common = directories
    with ExitStack() as stack:
        if exclusive and tree != common:
            stack.enter_context(lock_directory(common, exclusive=True))
        admin = stack.enter_context(lock_directory(tree, exclusive=exclusive))
        require_complete_configuration(root)
        fd = os.open(root, DIR_FLAGS)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o002:
            raise ValueError(f"{root}: небезопасный корень проекта")
        yield fd, admin, [str(root), info.st_dev, info.st_ino]


def validate_tree(root, fd):
    validate_view(root, lambda path: snapshot(fd, path))


def validate_view(root, view):
    def read(path):
        return content(view(path))

    manifest = read_project_manifest(root, read_file=read)
    if manifest:
        require_compatible_version(manifest, MANIFEST, VERSION)
    if profile_enabled(manifest):
        configuration_layers(root, read_file=read, preview=True)
        launcher = view(LAUNCHER)
        check_entry_point(LAUNCHER, launcher)
        if launcher.data == (ROOT / "src/checks/check.sh").read_bytes():
            check_entry_point(RESOLVER, view(RESOLVER))


def guard_files(fd, expected):
    for path, current in expected.items():
        if snapshot(fd, path) != current:
            raise ValueError(f"{path}: файл изменился после проверки")


def guard_hashes(fd, expected):
    for path, state in expected.items():
        if digest(snapshot(fd, path)) != state:
            raise ValueError(f"{path}: исходный файл изменился после проверки")


def encode(image):
    return None if image is None else image.encode()


def decode(value):
    return None if value is None else FileImage.decode(value)


def load_journal(admin, name, identity):
    image = snapshot(admin, name)
    if image is None:
        return None
    if image.mode != 0o600:
        raise ValueError(f"{name}: журнал должен иметь режим 0600")
    data = json.loads(image.data)
    if (data["format"] != 1 or data["project"] != identity or not re.fullmatch(r"[a-f0-9]{32}", data["id"])
            or data["operation"] not in ("apply", "rollback")):
        raise ValueError(f"{name}: журнал не относится к этому рабочему дереву")
    if data["pluginVersions"] != [VERSION, VERSION]:
        configured = "/".join(data["pluginVersions"])
        raise ValueError(f"{name}: для восстановления нужен пакет MUAGBA {configured}")
    changes = {path: (decode(old), decode(new)) for path, old, new in data["changes"]}
    if (len(changes) != len(data["changes"]) or not changes or changes.keys() - TARGETS
            or set(data["createdDirectories"]) - DIRECTORIES or not isinstance(data["inputs"], dict)
            or changes.keys() & data["inputs"].keys()
            or any(path not in (*RUNTIME_INPUTS, OLD_LAUNCHER) and path not in TARGETS
                   and not path.startswith(".muagba/defaults/")
                   for path in data["inputs"])):
        raise ValueError(f"{name}: недопустимые пути в журнале")
    data["changes"] = changes
    return data


def cleanup_directories(fd, directories):
    for path in sorted(directories, key=lambda value: value.count("/"), reverse=True):
        try:
            with parent_directory(fd, path) as (parent, name):
                os.rmdir(name, dir_fd=parent)
                os.fsync(parent)
        except FileNotFoundError:
            pass
        except OSError as error:
            if error.errno != errno.ENOTEMPTY:
                raise


def guard_legacy_directory(fd, directories, removals, transaction_id=None):
    # OpenCode picks .opencode as a directory; leaving it behind would hide
    # the restored .claude/check.sh even after removing the new launcher.
    if ".opencode" not in directories or snapshot(fd, OLD_LAUNCHER) is None:
        return
    try:
        directory = os.open(".opencode", DIR_FLAGS, dir_fd=fd)
    except FileNotFoundError:
        return
    try:
        allowed = {Path(path).name for path in removals if Path(path).parent == Path(".opencode")}
        if transaction_id:
            allowed |= {f".{name}.{transaction_id}.tmp" for name in allowed}
        extra = set(os.listdir(directory)) - allowed
    finally:
        os.close(directory)
    if extra:
        raise ValueError(f".opencode/{min(extra)}: посторонний путь скрывает прежнюю точку входа .claude")


def execute_plan(root, fd, admin, identity, operation, changes, inputs, remove_directories=()):
    transaction = uuid4().hex
    created = sorted({
        str(parent) for path in changes for parent in Path(path).parents
        if parent != Path(".") and not os.path.lexists(root / parent)
    })
    data = FileImage(json_bytes({
        "format": 1, "id": transaction, "project": identity, "operation": operation,
        "pluginVersions": [VERSION, VERSION], "createdDirectories": created,
        "changes": [[path, encode(old), encode(new)] for path, (old, new) in changes.items()],
        "inputs": inputs,
    }), 0o600)
    expected = {path: before for path, (before, _) in changes.items()}
    removals = [path for path, (_, new) in changes.items() if new is None]

    def preflight():
        guard_hashes(fd, inputs)
        guard_files(fd, expected)
        guard_legacy_directory(fd, remove_directories, removals)

    preflight()
    replace(admin, PENDING, None, data, transaction)
    written = []
    try:
        preflight()
        for path, (old, new) in changes.items():
            replace(fd, path, old, new, transaction, lambda: written.append(path))
        guard_files(fd, {path: new for path, (_, new) in changes.items()})
        guard_hashes(fd, inputs)
        cleanup_directories(fd, remove_directories)
        validate_tree(root, fd)
    except (OSError, ValueError) as error:
        try:
            compensate(fd, written, changes, transaction)
            cleanup_directories(fd, created)
            if written:
                validate_tree(root, fd)
            finish_recovery(admin)
        except (OSError, ValueError) as recovery_error:
            raise ValueError(f"{error}; незавершённое обновление: {recovery_error}") from error
        raise
    os.replace(PENDING, LAST, src_dir_fd=admin, dst_dir_fd=admin)
    os.fsync(admin)


def compensate(fd, written, changes, transaction):
    conflicts = []
    for path in reversed(written):
        old, new = changes[path]
        try:
            replace(fd, path, new, old, transaction)
        except (OSError, ValueError) as error:
            conflicts.append(f"{path}: {error}")
    if conflicts:
        raise ValueError("; ".join(conflicts))


def finish_recovery(admin):
    os.unlink(PENDING, dir_fd=admin)
    os.fsync(admin)


def recover(root, fd, admin, identity):
    journal = load_journal(admin, PENDING, identity)
    if journal is None:
        return {"status": "nothing_to_recover"}
    changes = journal["changes"]
    guard_hashes(fd, journal["inputs"])
    current = {path: snapshot(fd, path) for path in changes}
    for path, images in changes.items():
        if current[path] not in images:
            raise ValueError(f"{path}: посторонняя правка; восстановление не записало ни одного файла")
    validate_view(root, lambda path: changes[path][0] if path in changes else snapshot(fd, path))
    transaction = journal["id"]
    guard_legacy_directory(fd, journal["createdDirectories"],
                           [path for path, (old, _) in changes.items() if old is None], transaction)
    for path, (old, _) in reversed(changes.items()):
        remove_draft(fd, path, transaction)
        if current[path] != old:
            replace(fd, path, current[path], old, transaction)
    guard_files(fd, {path: old for path, (old, _) in changes.items()})
    cleanup_directories(fd, journal["createdDirectories"])
    validate_tree(root, fd)
    finish_recovery(admin)
    return {"status": "recovered", "files": list(changes)}


def rollback_plan(root, fd, journal):
    if journal is None or journal["operation"] != "apply":
        raise ValueError("Нет завершённого обновления профиля для отката")
    changes = {path: (new, old) for path, (old, new) in reversed(journal["changes"].items())}
    guard_hashes(fd, journal["inputs"])
    guard_files(fd, {path: before for path, (before, _) in changes.items()})
    guard_legacy_directory(fd, journal["createdDirectories"],
                           [path for path, (_, new) in changes.items() if new is None])

    def view(path):
        return changes[path][1] if path in changes else snapshot(fd, path)

    def future(path):
        return content(view(path))

    validate_view(root, view)
    manifest = read_project_manifest(root, read_file=future)
    summary = profile_summary(root, future, []) if profile_enabled(manifest) else {"profile": "legacy"}
    report = {
        "project": str(root), "operation": "rollback", "pluginVersion": VERSION,
        "update": journal["id"], "expected": summary,
        "files": [{"path": path, "before": digest(before), "after": digest(after)}
                  for path, (before, after) in changes.items()],
    }
    return {**report, "approval": sha256(json_bytes(report)).hexdigest()}, changes


def run(args, root):
    if args.action == "preview":
        with checks_reader(root), locked_project(root, exclusive=False) as (fd, _, _):
            return collect_plan(root, fd, read_overrides(args.overrides), args.changed, args.replace_launcher)[0]
    with locked_project(root, exclusive=args.action != "preview-rollback") as (fd, admin, identity):
        if args.action == "recover":
            return recover(root, fd, admin, identity)
        if snapshot(admin, PENDING) is not None:
            raise ValueError("Незавершённое обновление; сначала выполните recover")
        if args.action in ("rollback", "preview-rollback"):
            journal = load_journal(admin, LAST, identity)
            report, changes = rollback_plan(root, fd, journal)
            if args.action == "preview-rollback":
                return report
            guards = journal["inputs"]
        else:
            report, changes, inputs = collect_plan(
                root, fd, read_overrides(args.overrides), args.changed, args.replace_launcher,
            )
            guards = {path: digest(image) for path, image in inputs.items() if path not in changes}
        if args.confirm != report["approval"]:
            raise ValueError("План изменился или не подтверждён; повторите предпросмотр")
        if not changes:
            return {"status": "unchanged"}
        rollback = args.action == "rollback"
        execute_plan(root, fd, admin, identity, args.action, changes, guards,
                     journal["createdDirectories"] if rollback else ())
        return {"status": "rolled_back" if rollback else "applied", "files": report["files"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, required=True, help="Согласованное рабочее дерево Git")
    actions = parser.add_subparsers(dest="action", required=True)
    for action in ("preview", "apply"):
        command = actions.add_parser(action)
        command.add_argument("--overrides", type=Path, help="Каталог с проектными YAML для явного перехода")
        command.add_argument("--changed", action="append", default=[], help="Путь для сравнения адресных планов")
        command.add_argument("--replace-launcher", action="store_true", help="Предложить замену проектной точки входа")
        if action == "apply":
            command.add_argument("--confirm", required=True, help="Отпечаток согласованного предпросмотра")
    actions.add_parser("preview-rollback")
    actions.add_parser("rollback").add_argument("--confirm", required=True)
    actions.add_parser("recover")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(run(args, args.project.resolve(strict=True)), ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"Профиль проверок: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
