"""Проверка локального снимка настроек для автономных Python-команд."""

import hashlib
import json
from pathlib import Path
import re

if __package__:
    from .reader import parse_configuration, resolve_configuration
else:
    from reader import parse_configuration, resolve_configuration


def _project_path(root, relative):
    parts = relative.split("/")
    if any(not re.fullmatch(r"[a-zA-Z0-9._-]+", part) or part in (".", "..") for part in parts):
        raise ValueError(f"Недопустимый путь конфигурации: {relative}")
    path = root
    for index, part in enumerate(parts):
        path /= part
        if path.is_symlink():
            raise ValueError(f"Конфигурация не использует символические ссылки: {path}")
        if path.exists() and not (path.is_dir() if index < len(parts) - 1 else path.is_file()):
            raise ValueError(f"Путь конфигурации занят другим типом файла: {path}")
    return path


def read_project_manifest(project):
    root = Path(project).resolve()
    path = _project_path(root, ".muagba/manifest.json")
    if not path.exists():
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path}: неверная структура манифеста")
    installed = value.get("muagbaVersion")
    if not isinstance(installed, str) or not installed.strip() or not all(
        isinstance(value.get(key), dict) for key in ("schemaVersions", "managedFiles")
    ):
        raise ValueError(f"{path}: неверная структура манифеста")
    for filename, version in value["schemaVersions"].items():
        if type(version) is not int or not 1 <= version <= 2**53 - 1 or f"defaults/{filename}" not in value["managedFiles"]:
            raise ValueError(f"{path}: неверная версия схемы {filename}")
    for filename, checksum in value["managedFiles"].items():
        if not filename.startswith("defaults/") or not isinstance(checksum, str) or not re.fullmatch(
            r"[a-f0-9]{64}", checksum
        ):
            raise ValueError(f"{path}: недопустимая запись {filename}")
        file = _project_path(root, f".muagba/{filename}")
        if hashlib.sha256(file.read_bytes()).hexdigest() != checksum:
            raise ValueError(f"{file}: базовые настройки изменены, восстановите их из Git")
    return value


def require_configuration_schema(manifest, file, installed_version, supported_versions):
    def parse_version(value):
        return tuple(map(int, value.split("."))) if re.fullmatch(r"\d+\.\d+\.\d+", value) else None

    version = manifest["muagbaVersion"]
    if installed_version != version:
        current, configured = parse_version(installed_version), parse_version(version)
        compatible = False
        if current and configured and current[:2] != configured[:2]:
            matrix = json.loads(Path(__file__).with_name("compatibility.json").read_text(encoding="utf-8"))
            target, source = (".".join(map(str, v[:2])) for v in (current, configured))
            supported = matrix.get(target, {}).get(source, {}).get(file)
            compatible = supported is not None and supported == manifest["schemaVersions"].get(file)
        if (not current or not configured or current[0] != configured[0] or current < configured
                or (current[0] == 0 and current[1] != configured[1] and not compatible)):
            raise ValueError(f"{file}: MUAGBA {installed_version} несовместима с конфигурацией {version}")
    schema_version = manifest["schemaVersions"].get(file)
    if schema_version not in supported_versions:
        raise ValueError(f"{file}: версия схемы {schema_version} не поддерживается")


def read_project_configuration(project, file, installed_version, supported_versions, schema, *, manifest=None):
    root = Path(project).resolve()
    if manifest is None:
        manifest = read_project_manifest(root)
    if manifest is None:
        return None
    require_configuration_schema(manifest, file, installed_version, supported_versions)

    def layer(name, optional=False):
        path = _project_path(root, f".muagba/{name}")
        values = {} if optional and not path.exists() else parse_configuration(path.read_text(encoding="utf-8"), path)
        return {"file": str(path), "values": values}

    return resolve_configuration(schema, layer(f"defaults/{file}"), layer(file, optional=True))
