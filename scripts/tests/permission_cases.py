"""Opt-in T-2665 replay. Only previously reviewed command lines can run."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys


def cases(report: Path, database: Path, source: Path):
    rows = {}
    for folder in (".opencode/logs", ".muagba/runtime/logs"):
        with (source / folder / "agents.jsonl").open() as stream:
            for line in stream:
                row = json.loads(line)
                if row.get("event") == "wait" and row.get("request_id"):
                    rows[row["request_id"]] = row
    result = {}
    scripts = {}
    remaining = {}
    mcp = {}
    db = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        for number, request in re.findall(r"^\| (\d+) \|.*\| (per_\w+) \|$", report.read_text(), re.M):
            event = rows[request]
            if event["action"].startswith("narta-agent_"):
                mcp[int(number)] = event["action"]
                continue
            row = db.execute(
                "SELECT json_extract(data,'$.state.input.command'), json_extract(data,'$.state.input.code') FROM session_part "
                "WHERE session_id=? AND call_id=? AND type='tool'",
                (event["session_id"], event["call_id"]),
            ).fetchone()
            if row and row[0] and row[0].startswith((
                "rg ", "wc ", "cat ", "sed ", "tail ", "git grep", "node --test",
                "git show", "git ls-files", "date -Is", "opencode --version", ".venv/bin/python --version",
            )):
                result[int(number)] = row[0]
            elif row and row[0] and (row[0].startswith(("node --input", "python3 - <<", "bash -o"))
                                    or "python3 -c" in row[0]):
                scripts[int(number)] = row[0]
            else:
                remaining[int(number)] = row[0] or row[1]
    finally:
        db.close()
    digest = hashlib.sha256(json.dumps(result, sort_keys=True).encode()).hexdigest()
    if digest != "fb5071f4dea4276c86a3be8f1ef7dbe31c177829036578e3634929b98e6933b1":
        raise ValueError("Unreviewed sample. No commands were executed.")
    digest = hashlib.sha256(json.dumps(remaining, sort_keys=True).encode()).hexdigest()
    if digest != "531e826e497baf780cacc8859722be56ac24245bfa154c1c00c8554b3b5c6b14":
        raise ValueError("Unreviewed additional commands")
    for number in (1, 85, 113, 119, 127, 128, 129):
        result[number] = remaining.pop(number)
    if len(set(result) | set(scripts) | set(remaining) | set(mcp)) != 137:
        raise ValueError("Incomplete audit")
    if hashlib.sha256(json.dumps(scripts, sort_keys=True).encode()).hexdigest() != (
            "cca89e6526edee4b43abb79fe9aa556e4ac605468211461cb6535a070191fd9a"):
        raise ValueError("Unreviewed inline program")
    if set(exceptions) != (set(scripts) | set(remaining)) - {86, 174}:
        raise ValueError("Missing or unexpected protective prompt")
    return result, scripts, remaining, mcp


exceptions = {number: reason for reason, numbers in json.loads(
    Path(__file__).with_name("permission-exceptions.json").read_text()).items() for number in numbers}


def prepare(repo: Path, project: Path, root: Path):
    # This fixture tests shell admission, not the contents of historical builds.
    for directory in ("src", "docs", "template", "scripts/tests"):
        shutil.copytree(repo / directory, project / directory, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("*.test.mjs", "__pycache__", "node_modules"))
    for name in ("permission-update", "pipeline", "orchestration", "server"):
        (project / f"scripts/tests/{name}.test.mjs").write_text(
            "// registration manifest first registration managed mode function fixture\n"
            "import test from 'node:test'; test('sample',()=>{})\n")
    (project / "scripts/tests/permission-history.mjs").write_text("// permission_asked\n")
    for name in ("AGENTS.md", ".opencode/invariants.md"):
        (project / name).parent.mkdir(exist_ok=True)
        shutil.copyfile(repo / name, project / name)
    (project / ".venv/bin").mkdir(parents=True)
    (project / ".venv/bin/python").symlink_to(sys.executable)
    # Do not use the operator's GitHub account or change the real index.
    gh = project / "gh"
    gh.write_text("""#!/bin/sh
case "$*" in
  'api user --jq .login') echo fixture ;;
  'api rate_limit --jq .rate.remaining') echo 42 ;;
  'repo list '*) echo fixture ;;
  *) exit 1 ;;
esac
echo "$2" >> gh-calls
""")
    gh.chmod(0o700)
    shutil.copyfile(project / "src/checks/check.sh", project / ".opencode/check.sh")
    for key, value in (("user.name", "test"), ("user.email", "test@example.org")):
        subprocess.run(["git", "config", "--local", key, value], cwd=project, check=True)
    (project / "README.md").write_text("fixture\n")
    (project / "scripts/tests/run.sh").write_text("exit 0\n")
    subprocess.run(["git", "add", "scripts/tests/run.sh", "docs/journal/T-2651.md", "docs/journal/T-2655.md"],
                   cwd=project, check=True)
    for name in (".opencode/logs", ".muagba/runtime/logs"):
        (root / name).mkdir(parents=True)
        (root / name / "sample.jsonl").write_text('{"event":"permissions_update"}\n')
    workflow = project / ".muagba/runtime/pipeline-smoke-2sez1xis/demo-main/.github/workflows"
    workflow.mkdir(parents=True)
    (workflow / "sample.yml").write_text("branches: [main]\n")
    (project / ".opencode/opencode.jsonc").write_text("{}")
    subprocess.run(["git", "add", "src", "opencode.jsonc"], cwd=project, check=True)
    subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org",
                    "commit", "-qm", "permission fixture"], cwd=project, check=True)
    subprocess.run(["git", "update-ref", "refs/remotes/origin/develop", "HEAD"], cwd=project, check=True)
    for name in ("T-2651", "T-2655"):
        with (project / f"docs/journal/{name}.md").open("a") as out:
            out.write("\nfixture\n")
