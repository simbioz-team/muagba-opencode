"""Reconnaissance for tools that must not load a project's YAML or run its scripts."""

import json


def has_checks_profile(root):
    settings = root / ".muagba"
    if any(path.exists() or path.is_symlink() for path in (settings / "checks", settings / "defaults/checks")):
        return True
    path = settings / "manifest.json"
    if path.is_symlink() or not path.is_file():
        return False
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(manifest, dict) and any(
        isinstance(manifest.get(section), dict) and any(key.startswith(prefix) for key in manifest[section])
        for section, prefix in (("schemaVersions", "checks/"), ("managedFiles", "defaults/checks/"))
    )
