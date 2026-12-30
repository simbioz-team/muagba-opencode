import importlib.util
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("configuration_reader", ROOT / "src/configuration/reader.py")
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)
FIXTURE = json.loads((ROOT / "tests/fixtures/configuration/read.json").read_text())
FILE = ".muagba/example.yaml"


def test_09_reads_only_declared_08_schemas():
    from src.configuration.manifest import require_configuration_schema
    for version in ("0.8.0", "0.8.1"):
        for file in ("config.yaml", "orchestration/routing.yaml", "checks/workflow.yaml"):
            manifest = {"muagbaVersion": version, "schemaVersions": {file: 1}}
            require_configuration_schema(manifest, file, "0.9.0", [1])
            manifest["schemaVersions"][file] = 2
            with pytest.raises(ValueError, match="несовместима"):
                require_configuration_schema(manifest, file, "0.9.0", [1, 2])


def test_08_reads_only_compatible_07_schemas():
    from src.configuration.manifest import require_configuration_schema
    for file in ("config.yaml", "orchestration/routing.yaml"):
        manifest = {"muagbaVersion": "0.7.2", "schemaVersions": {file: 1}}
        require_configuration_schema(manifest, file, "0.8.0", [1])
        with pytest.raises(ValueError, match="версия схемы"):
            require_configuration_schema(manifest, file, "0.8.0", [2])
        with pytest.raises(ValueError, match="несовместима"):
            require_configuration_schema(manifest, file, "0.9.0", [1])


@pytest.mark.parametrize("case", FIXTURE["valid"])
def test_valid_yaml(case):
    value = reader.parse_configuration(case["yaml"], FILE)
    assert value == case["value"]
    reader.validate_configuration(value, FIXTURE["schema"], FILE)


@pytest.mark.parametrize("case", FIXTURE["invalid"])
def test_invalid_yaml(case):
    with pytest.raises(reader.ConfigurationError) as error:
        value = reader.parse_configuration(case["yaml"], FILE)
        reader.validate_configuration(value, FIXTURE["schema"], FILE)
    assert str(error.value).startswith(f"{FILE}: {case['field']}:")


def test_layers_preserve_provenance_and_apply_project_limits():
    fixture = json.loads((ROOT / "tests/fixtures/configuration/merge.json").read_text())

    def check_override(baseline, candidate):
        if candidate["limit"] > baseline["limit"]:
            return {"field": "/limit", "message": "превышен лимит проекта"}
        return None

    args = fixture["schema"], fixture["base"], fixture["project"]
    actual = reader.resolve_configuration(*args, [fixture["local"]], check_override)
    assert actual == fixture["expected"]
    with pytest.raises(reader.ConfigurationError, match="launch: /limit"):
        reader.resolve_configuration(*args, [fixture["local"], fixture["launch"]], check_override)
    with pytest.raises(reader.ConfigurationError, match="local.yaml"):
        reader.resolve_configuration(*args, [fixture["local"]])


def test_overrides_retain_comments_and_neighboring_values():
    initial = "# Настройки проекта\nquick:\n  # Интервал\n  timeout: 30\n  enabled: true\n"
    actual = reader.write_override_value(initial, ["quick", "timeout"], 60, FILE)
    assert "# Настройки проекта" in actual
    assert "# Интервал" in actual
    assert reader.parse_configuration(actual, FILE) == {"quick": {"timeout": 60, "enabled": True}}


def test_configuration_errors_identify_the_inherited_layer():
    base = {"file": "defaults.yaml", "values": {"timeout": 0}}
    project = {"file": "project.yaml", "values": {}}
    with pytest.raises(reader.ConfigurationError, match="defaults.yaml: /timeout"):
        reader.resolve_configuration(FIXTURE["schema"], base, project)
    reader.validate_configuration({"contact": "label"}, {
        "type": "object", "properties": {"contact": {"type": "string", "format": "email"}},
    }, FILE)
    with pytest.raises(reader.ConfigurationError, match="/label"):
        reader.validate_configuration({"label": "é"}, {
            "type": "object", "properties": {"label": {"type": "string", "pattern": r"^\w+$"}},
        }, FILE)


def test_pattern_normalization_preserves_properties_and_literal_values():
    schema = {
        "type": "object",
        "properties": {
            "pattern": {"type": "string", "pattern": r"^\w+$"},
            "payload": {"const": {"pattern": "^literal$"}},
        },
        "required": ["pattern", "payload"],
        "additionalProperties": False,
    }
    reader.validate_configuration({"pattern": "valid", "payload": {"pattern": "^literal$"}}, schema, FILE)
    for rejected in ("é", "valid\n"):
        with pytest.raises(reader.ConfigurationError, match="/pattern"):
            reader.validate_configuration({"pattern": rejected, "payload": {"pattern": "^literal$"}}, schema, FILE)


@pytest.mark.parametrize("case", json.loads((ROOT / "tests/fixtures/configuration/patterns.json").read_text()))
def test_ecmascript_pattern_whitespace_escapes_and_classes(case):
    schema = {"type": "object", "properties": {"label": {"type": "string", "pattern": case["pattern"]}}}
    for label in case["valid"]:
        reader.validate_configuration({"label": label}, schema, FILE)
    for label in case["invalid"]:
        with pytest.raises(reader.ConfigurationError, match="/label:"):
            reader.validate_configuration({"label": label}, schema, FILE)


def test_autonomous_reader_does_not_need_node_or_opencode(tmp_path):
    schema = tmp_path / "schema.json"
    base = tmp_path / "defaults.yaml"
    project = tmp_path / "project.yaml"
    schema.write_text(json.dumps(FIXTURE["schema"]))
    base.write_text("timeout: 30\nchecks: [lint]\n")
    project.write_text("timeout: 60\n")
    result = subprocess.run(
        [sys.executable, str(ROOT / "src/configuration/reader.py"), schema, base, project],
        capture_output=True,
        check=True,
        env={**os.environ, "PATH": str(tmp_path)},
        text=True,
    )
    assert json.loads(result.stdout) == {
        "value": {"timeout": 60, "checks": ["lint"]},
        "sources": {"/timeout": str(project), "/checks": str(base)},
    }


def test_autonomous_reader_refuses_incompatible_project_manifest(tmp_path):
    schema = tmp_path / "schema.json"
    schema.write_text(json.dumps(FIXTURE["schema"]))
    base = tmp_path / ".muagba/defaults/config.yaml"
    base.parent.mkdir(parents=True)
    base.write_text("timeout: 30\n")
    manifest = base.parent.parent / "manifest.json"
    manifest.write_text(json.dumps({
        "muagbaVersion": "99.0.0",
        "schemaVersions": {"config.yaml": 1},
        "managedFiles": {"defaults/config.yaml": hashlib.sha256(base.read_bytes()).hexdigest()},
    }))
    result = subprocess.run(
        [sys.executable, str(ROOT / "src/configuration/reader.py"), schema, base],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 2
    assert "несовместима" in result.stderr

    alias = tmp_path / "alias.yaml"
    alias.symlink_to(base)
    result = subprocess.run(
        [sys.executable, str(ROOT / "src/configuration/reader.py"), schema, alias],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 2
    assert "символические ссылки" in result.stderr

    nested = base.parent / "nested"
    nested.mkdir()
    junction = tmp_path / "junction"
    junction.symlink_to(nested, target_is_directory=True)
    result = subprocess.run(
        [sys.executable, str(ROOT / "src/configuration/reader.py"), schema, junction / "../config.yaml"],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 2
    assert "символические ссылки" in result.stderr

    # Verifying the lexical project path must also catch a managed default
    # replaced by a symlink outside .muagba/defaults.
    external = tmp_path / "external.yaml"
    base.rename(external)
    base.symlink_to(external)
    result = subprocess.run(
        [sys.executable, str(ROOT / "src/configuration/reader.py"), schema, base],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 2
    assert "символические ссылки" in result.stderr


def test_project_reader_inherits_default_without_override(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from src.configuration.manifest import read_project_configuration

    base = tmp_path / ".muagba/defaults/config.yaml"
    base.parent.mkdir(parents=True)
    base.write_text("timeout: 30\n")
    (base.parent.parent / "manifest.json").write_text(json.dumps({
        "muagbaVersion": "0.6.1",
        "schemaVersions": {"config.yaml": 1},
        "managedFiles": {"defaults/config.yaml": hashlib.sha256(base.read_bytes()).hexdigest()},
    }))
    assert read_project_configuration(tmp_path, "config.yaml", "0.6.1", [1], FIXTURE["schema"]) == {
        "value": {"timeout": 30},
        "sources": {"/timeout": str(base)},
    }


def test_autonomous_reader_uses_managed_override_without_following_symlinks(tmp_path):
    schema = tmp_path / "schema.json"
    schema.write_text(json.dumps(FIXTURE["schema"]))
    base = tmp_path / ".muagba/defaults/config.yaml"
    base.parent.mkdir(parents=True)
    base.write_text("timeout: 30\n")
    (base.parent.parent / "manifest.json").write_text(json.dumps({
        "muagbaVersion": json.loads((ROOT / "package.json").read_text())["version"],
        "schemaVersions": {"config.yaml": 1},
        "managedFiles": {"defaults/config.yaml": hashlib.sha256(base.read_bytes()).hexdigest()},
    }))
    override = base.parent.parent / "config.yaml"
    override.write_text("timeout: 60\n")
    command = [sys.executable, str(ROOT / "src/configuration/reader.py"), schema, base]
    result = subprocess.run(command, capture_output=True, check=True, text=True)
    assert json.loads(result.stdout) == {"value": {"timeout": 60}, "sources": {"/timeout": str(override)}}

    external = tmp_path / "external.yaml"
    override.rename(external)
    override.symlink_to(external)
    result = subprocess.run([*command, override], capture_output=True, check=False, text=True)
    assert result.returncode == 2
    assert "символические ссылки" in result.stderr
