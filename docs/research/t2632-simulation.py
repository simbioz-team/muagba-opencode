"""T-2632: воспроизведение и модель предложения. Из корня: python docs/research/t2632-simulation.py."""
import itertools
from pathlib import Path
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from src.checks.workflow import load_configuration, main, select_checks


def reproduce():
    with tempfile.TemporaryDirectory() as dest:
        root = Path(dest)
        config = root / ".muagba"
        config.mkdir()
        shutil.copy(ROOT / ".muagba/manifest.json", config)
        for layer in ("defaults", "checks"):
            shutil.copytree(ROOT / ".muagba" / layer, config / layer)
        original = load_configuration(root)
        for path in ("src/checks/schema.json", "src/checks/defaults/checks.yaml"):
            plan = select_checks(original, "merge_to_develop", [path])
            print(path, plan)
            assert "python-tests" not in plan
        args = ["--project", dest, "--event", "agent_turn_completed"]
        checks = config / "checks/checks.yaml"
        groups = config / "checks/groups.yaml"
        previous = groups.read_text()
        groups.write_text(previous + "\nquick: [typescript]\n")
        # Команда заменяется на безвредную: ничего из проекта-потребителя не запускаем.
        checks.write_text(checks.read_text() + "\ntypescript:\n  timeout: 91\n  command: [python3, -c, 'raise SystemExit(7)']\n")
        loaded = load_configuration(root)
        assert loaded["checks"]["typescript"]["severity"] == "blocking"
        assert loaded["checks"]["typescript"]["timeout"] == 91
        assert loaded["groups"]["quick"] == ["typescript"]
        assert main(args) == 1
        checks.write_text(checks.read_text() + "  severity: warning\n")
        assert main(args) == 0
        groups.write_text(previous + "\nquick: [missing]\n")
        assert main(args) == 2
        print("override, blocking, warning, unknown reference: OK")


def simulate():
    # Модель: реальные группы и селектор, дополнительные входы в памяти.
    config = load_configuration(ROOT)
    config["checks"]["python-tests"]["paths"].append("src/checks/**")
    cases = {
        "docs/example.md": {"repository", "documentation"},
        "src/server.ts": {"repository", "typescript", "lint", "node-tests"},
        "src/checks/schema.json": {"repository", "typescript", "lint", "node-tests", "python-tests"},
        "src/checks/defaults/checks.yaml": {"repository", "typescript", "lint", "node-tests", "python-tests"},
        "other.xyz": set(config["groups"]["full"]),
    }
    count = 0
    for event, mask in itertools.product(config["workflow"], range(1 << len(cases))):
        paths = [p for i, p in enumerate(cases) if mask & (1 << i)]
        expected = {"repository"}.union(*(cases[p] for p in paths))
        if event == "agent_turn_completed":
            expected &= {"repository", "documentation", "question-bank", "typescript", "lint"}
        elif event in ("scheduled", "merge_to_main"):
            expected = set(config["groups"]["full"])
            if event == "merge_to_main":
                expected.add("release-package")
        actual = select_checks(config, event, paths)
        assert set(actual) == expected and len(actual) == len(expected), (event, paths, actual)
        count += 1
    print("selection:", count)
    # Предлагаемое отображение точек входа. Уровень готовности всегда берётся целиком.
    routes = {
        "Stop": "agent_turn_completed", "SubagentStop": "agent_turn_completed",
        "--ready": "task_completed", "manual": "scheduled",
        "PR develop": "merge_to_develop", "PR main": "merge_to_main",
    }
    for path in cases:
        plans = {entry: select_checks(config, event, [path]) for entry, event in routes.items()}
        assert plans["Stop"] == plans["SubagentStop"]
        assert plans["--ready"] == plans["PR develop"]
        assert plans["manual"] == config["groups"]["full"]
        assert plans["PR main"] == config["groups"][config["readiness"]["release"]["group"]]
    print("entry points:", len(routes) * len(cases))


if __name__ == "__main__":
    reproduce()
    simulate()
