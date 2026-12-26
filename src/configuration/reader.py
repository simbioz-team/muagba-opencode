"""Автономное чтение YAML и проверка конфигурации MUAGBA."""

import argparse
import json
import math
import os
import re
import sys
from io import StringIO
from pathlib import Path

from jsonschema import Draft202012Validator, SchemaError
from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap
from ruamel.yaml.error import YAMLError
from ruamel.yaml.resolver import VersionedResolver
from ruamel.yaml.tokens import AliasToken, DirectiveToken

class ConfigurationError(ValueError):
    """Некорректное содержимое конфигурационного файла."""


class CoreResolver(VersionedResolver):
    def resolve(self, kind, value, implicit):
        tag = super().resolve(kind, value, implicit)
        if tag in ("tag:yaml.org,2002:timestamp", "tag:yaml.org,2002:merge"):
            return self.DEFAULT_SCALAR_TAG
        if tag in ("tag:yaml.org,2002:int", "tag:yaml.org,2002:float"):
            if "_" in value or value.lstrip("+-").startswith("0b") or re.match(r"[+-]0[xo]", value):
                return self.DEFAULT_SCALAR_TAG
        return tag


def _error(file, field, message):
    return ConfigurationError(f"{file}: {field or '/'}: {message}")


def _pointer(field, key):
    return f"{field}/{str(key).replace('~', '~0').replace('/', '~1')}"


def _normalize(value, file, field=""):
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, int):
        if abs(value) <= 2**53 - 1:
            return value
        raise _error(file, field, "число выходит за допустимые пределы")
    if isinstance(value, float):
        if math.isfinite(value) and (not value.is_integer() or abs(value) <= 2**53 - 1):
            return value
        raise _error(file, field, "число выходит за допустимые пределы")
    if isinstance(value, list):
        return [_normalize(item, file, _pointer(field, i)) for i, item in enumerate(value)]
    if isinstance(value, dict):
        for key in value:
            if not isinstance(key, str):
                raise _error(file, field, "ключ YAML должен быть строкой")
        return {key: _normalize(item, file, _pointer(field, key)) for key, item in value.items()}
    raise _error(file, field, "ожидается значение, представимое в JSON")


def parse_configuration(text, file):
    yaml = YAML(typ="safe", pure=True)
    yaml.Resolver = CoreResolver
    yaml.version = (1, 2)
    try:
        for token in yaml.scan(text):
            if isinstance(token, AliasToken):
                raise _error(file, "", "алиасы YAML не поддерживаются")
            if isinstance(token, DirectiveToken) and token.name == "YAML" and token.value != (1, 2):
                raise _error(file, "", "ожидается YAML 1.2")
        if yaml.compose(text) is None:
            return {}
        value = yaml.load(text)
    except YAMLError as exc:
        raise _error(file, "", str(exc)) from exc
    if not isinstance(value, dict):
        raise _error(file, "", "ожидается объект YAML")
    return _normalize(value, file)


def _source_file(sources, field, fallback):
    while True:
        if field in sources:
            return sources[field]
        if "/" not in field:
            return fallback
        field = field.rsplit("/", 1)[0]


# ECMAScript WhiteSpace + LineTerminator, and its complement for use inside [].
_SPACE = r"\x09-\x0d\x20\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_NONSPACE = (r"\x00-\x08\x0e-\x1f\x21-\x9f\xa1-\u167f\u1681-\u1fff\u200b-\u2027"
             r"\u202a-\u202e\u2030-\u205e\u2060-\u2fff\u3001-\ufefe\uff00-\U0010ffff")


def _portable_pattern(pattern):
    escapes = r"\\[\s\S]"
    fragments = rf"{escapes}|\[(?:{escapes}|[^\\\]])*\]|\$"
    whitespace = {r"\s": _SPACE, r"\S": _NONSPACE}

    def translate(match):
        token = match[0]
        if token.startswith("["):
            return re.sub(escapes, lambda escape: whitespace.get(escape[0], escape[0]), token)
        if token == r"\s":
            return f"[{_SPACE}]"
        if token == r"\S":
            return f"[^{_SPACE}]"
        return r"\Z" if token == "$" else token

    # Keep ASCII word/digit classes and a strict end-of-string anchor.
    return "(?a)" + re.sub(fragments, translate, pattern)


def _portable_patterns(schema):
    if not isinstance(schema, dict):
        return schema
    result = schema.copy()
    for key in ("$defs", "properties", "dependentSchemas"):
        if isinstance(schema.get(key), dict):
            result[key] = {name: _portable_patterns(value) for name, value in schema[key].items()}
    for key in ("allOf", "anyOf", "oneOf", "prefixItems"):
        if isinstance(schema.get(key), list):
            result[key] = [_portable_patterns(item) for item in schema[key]]
    for key in ("additionalProperties", "unevaluatedProperties", "propertyNames", "items", "contains",
                "unevaluatedItems", "if", "then", "else", "not"):
        if isinstance(schema.get(key), dict):
            result[key] = _portable_patterns(schema[key])
    if isinstance(schema.get("pattern"), str):
        result["pattern"] = _portable_pattern(schema["pattern"])
    if isinstance(schema.get("patternProperties"), dict):
        result["patternProperties"] = {
            _portable_pattern(pattern): _portable_patterns(value)
            for pattern, value in schema["patternProperties"].items()
        }
    return result


def validate_configuration(value, schema, file, sources=None):
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError as exc:
        raise _error(file, "", f"некорректная схема: {exc.message}") from exc
    error = next(Draft202012Validator(_portable_patterns(schema)).iter_errors(value), None)
    if error is None:
        return
    field = ""
    for key in error.absolute_path:
        field = _pointer(field, key)
    if error.validator == "required":
        missing = next(key for key in error.validator_value if key not in error.instance)
        field = _pointer(field, missing)
    elif error.validator == "additionalProperties":
        properties = error.schema.get("properties", {})
        patterns = error.schema.get("patternProperties", {})
        unexpected = next(key for key in error.instance if key not in properties
                          and not any(re.search(pattern, key) for pattern in patterns))
        field = _pointer(field, unexpected)
    raise _error(_source_file(sources or {}, field, file), field, error.message)


def read_configuration(file, schema):
    value = parse_configuration(Path(file).read_text(encoding="utf-8"), file)
    validate_configuration(value, schema, file)
    return value


def write_override_value(text, path, value, file):
    if not path:
        raise _error(file, "", "укажите поле переопределения")
    parse_configuration(text, file)
    yaml = YAML(typ="rt")
    yaml.Resolver = CoreResolver
    document = yaml.load(text)
    prefix = ""
    if document is None:
        document = CommentedMap()
        prefix = text if not text or text.endswith("\n") else text + "\n"
    node = document
    for key in path[:-1]:
        if key not in node:
            node[key] = CommentedMap()
        node = node[key]
        if not isinstance(node, dict):
            raise _error(file, _pointer("", key), "ожидается объект YAML")
    node[path[-1]] = value
    stream = StringIO()
    yaml.dump(document, stream)
    return prefix + stream.getvalue()


def _apply_layer(previous, current, file, sources, parent=""):
    result = previous.copy()
    for key, value in current.items():
        field = _pointer(parent, key)
        prior = result.get(key)
        if isinstance(prior, dict) and isinstance(value, dict):
            if value:
                sources.pop(field, None)
            result[key] = _apply_layer(prior, value, file, sources, field)
            continue

        for source in tuple(sources):
            if source.startswith(f"{field}/"):
                del sources[source]
        if isinstance(value, dict) and value:
            sources.pop(field, None)
            result[key] = _apply_layer({}, value, file, sources, field)
        else:
            sources[field] = file
            result[key] = value
    return result


def resolve_configuration(schema, base, project, local_layers=(), check_override=None):
    sources = {}
    baseline = _apply_layer({}, base["values"], base["file"], sources)
    baseline = _apply_layer(baseline, project["values"], project["file"], sources)
    validate_configuration(baseline, schema, project["file"], sources)
    value = baseline
    for layer in local_layers:
        if not layer["values"]:
            continue
        if check_override is None:
            raise _error(layer["file"], "", "подсистема не разрешает локальные переопределения")
        value = _apply_layer(value, layer["values"], layer["file"], sources)
        validate_configuration(value, schema, layer["file"], sources)
        problem = check_override(baseline, value)
        if problem:
            raise _error(layer["file"], problem["field"], problem["message"])
    return {"value": value, "sources": sources}


def main(argv=None):
    if __package__:
        from .manifest import read_project_configuration
    else:
        from manifest import read_project_configuration

    def defaults_directory(path):
        return next((parent for parent in path.parents
                     if parent.name == "defaults" and parent.parent.name == ".muagba"), None)

    parser = argparse.ArgumentParser(description="Проверка и просмотр YAML-настроек MUAGBA")
    parser.add_argument("schema", type=Path, help="Схема JSON Draft 2020-12")
    parser.add_argument("base", type=Path, help="Базовый YAML")
    parser.add_argument("project", nargs="?", type=Path, help="Проектные переопределения YAML")
    parser.add_argument("--schema-version", type=int, default=1)
    args = parser.parse_args(argv)
    try:
        schema = json.loads(args.schema.read_text(encoding="utf-8"))
        base_path = Path(os.path.abspath(args.base))
        resolved_base = args.base.resolve(strict=True)
        defaults = defaults_directory(base_path)
        if resolved_base != base_path and (defaults or defaults_directory(resolved_base)):
            raise _error(args.base, "", "конфигурация проекта не использует символические ссылки")
        if defaults:
            relative = base_path.relative_to(defaults)
            if args.project and Path(os.path.abspath(args.project)) != defaults.parent / relative:
                raise _error(args.project, "", f"ожидается переопределение проекта {defaults.parent / relative}")
            package = Path(__file__).resolve().parents[2] / "package.json"
            version = json.loads(package.read_text(encoding="utf-8"))["version"]
            result = read_project_configuration(
                defaults.parent.parent, relative.as_posix(), version, [args.schema_version], schema,
            )
            if result is None:
                raise _error(defaults.parent / "manifest.json", "", "отсутствует манифест проекта")
        else:
            base = {"file": str(args.base), "values": read_configuration(resolved_base, schema)}
            project = {
                "file": str(args.project or args.base),
                "values": parse_configuration(args.project.read_text(encoding="utf-8"), args.project)
                if args.project
                else {},
            }
            result = resolve_configuration(schema, base, project)
    except (OSError, ValueError) as exc:
        print(exc, file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
