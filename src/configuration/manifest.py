"""Проверка локального снимка настроек для автономных Python-команд."""

import hashlib
import json
from pathlib import Path
import re


def _project_path(root, relative):
    parts = relative.split("/")
    if any(not re.fullmatch(r"[a-zA-Z0-9._-]+", part) or part in (".", "..") for part in parts):
        raise ValueError(f"Недопустимый путь конфигурации: {relative}")
    path = root
    for part in parts:
        path /= part
        if path.is_symlink():
            raise ValueError(f"Конфигурация не использует символические ссылки: {path}")
    return path


def read_project_manifest(project):
    root = Path(project).resolve()
    path = _project_path(root, ".muagba/manifest.json")
    if not path.exists():
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or not isinstance(value.get("muagbaVersion"), str) or not all(
        isinstance(value.get(key), dict) for key in ("schemaVersions", "managedFiles")
    ):
        raise ValueError(f"{path}: неверная структура манифеста")
    for filename, version in value["schemaVersions"].items():
        if type(version) is not int or version < 1 or f"defaults/{filename}" not in value["managedFiles"]:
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
        if (not current or not configured or current[0] != configured[0] or current < configured
                or (current[0] == 0 and current[1] != configured[1])):
            raise ValueError(f"{file}: MUAGBA {installed_version} несовместима с конфигурацией {version}")
    schema_version = manifest["schemaVersions"].get(file)
    if schema_version not in supported_versions:
        raise ValueError(f"{file}: версия схемы {schema_version} не поддерживается")
