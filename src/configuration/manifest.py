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


def read_configuration_file(project, relative):
    path = _project_path(Path(project).resolve(), relative)
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def read_project_manifest(project, *, read_file=None):
    root = Path(project).resolve()
    read = read_file or (lambda path: read_configuration_file(root, path))
    name = ".muagba/manifest.json"
    content = read(name)
    if content is None:
        return None
    path = root / name
    value = json.loads(content.decode("utf-8"))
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
        name = f".muagba/{filename}"
        data = read(name)
        if data is None or hashlib.sha256(data).hexdigest() != checksum:
            raise ValueError(f"{root / name}: базовые настройки изменены или отсутствуют, восстановите их из Git")
    return value


def require_compatible_version(manifest, file, installed_version):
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


def require_configuration_schema(manifest, file, installed_version, supported_versions):
    require_compatible_version(manifest, file, installed_version)
    schema_version = manifest["schemaVersions"].get(file)
    if schema_version not in supported_versions:
        raise ValueError(f"{file}: версия схемы {schema_version} не поддерживается")


def read_project_configuration(
    project, file, installed_version, supported_versions, schema, *, manifest=None, read_file=None,
):
    root = Path(project).resolve()
    read = read_file or (lambda path: read_configuration_file(root, path))
    if manifest is None:
        manifest = read_project_manifest(root, read_file=read)
    if manifest is None:
        return None
    require_configuration_schema(manifest, file, installed_version, supported_versions)

    def layer(name, optional=False):
        relative = f".muagba/{name}"
        path = root / relative
        data = read(relative)
        if data is None and not optional:
            raise FileNotFoundError(f"{path}: базовые настройки отсутствуют")
        values = {} if data is None else parse_configuration(data.decode("utf-8"), path)
        return {"file": str(path), "values": values}

    return resolve_configuration(schema, layer(f"defaults/{file}"), layer(file, optional=True))


GENERAL_CONFIGURATION = "config.yaml"


def read_general_configuration(project, installed_version, *, manifest, read_file=None):
    if not manifest or GENERAL_CONFIGURATION not in manifest["schemaVersions"]:
        return {}
    schema = json.loads(Path(__file__).with_name("schemas").joinpath("config.schema.json").read_bytes())
    return read_project_configuration(
        project, GENERAL_CONFIGURATION, installed_version, [1], schema,
        manifest=manifest, read_file=read_file,
    )["value"]
