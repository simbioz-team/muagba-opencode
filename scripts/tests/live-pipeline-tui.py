"""Verify the rendered terminal, including history, without a model request."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]


def check(home, plugin=ROOT, criteria=False):
    project = home / "project"
    env = dict(
        HOME=str(home),
        PATH=os.environ["PATH"],
        LANG="C.UTF-8",
        TERM="xterm-256color",
        OPENCODE_DISABLE_AUTOUPDATE="1",
        OPENCODE_DISABLE_MODELS_FETCH="1",
    )
    shutil.copytree(
        ROOT / ".muagba",
        project / ".muagba",
        ignore=shutil.ignore_patterns("runtime", "local"),
    )
    (project / ".opencode").mkdir()
    shutil.copy(ROOT / ".opencode/check.sh", project / ".opencode/check.sh")
    (project / "opencode.jsonc").write_text(json.dumps({"plugins": [str(plugin)]}))
    workflow = project / ".muagba/checks/workflow.yaml"
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)
    if criteria:
        probe = project / "probe"
        probe.mkdir()
        (probe / "package.json").write_text(
            '{"name":"criteria-probe","type":"module","exports":"./server.mjs"}'
        )
        (probe / "server.mjs").write_text("""
export default {id:"criteria.probe",async setup(ctx) {
  await ctx.command.transform(editor=>editor.add({
    name:"probe-results",description:"Check criteria in chat",
    async execute({sessionID}) {
      try {
      const tool=(await ctx.tool.list()).find(t=>t.id==="muagba_criteria")
      const local=["Схема","История","Защита"].map((statement,i)=>({
        id:String(i),statement,verification_method:"TUI"}))
      const call=async input=>JSON.parse((await tool.execute(
        {task:"local",independent:false,local,...input},{sessionID,agent:"build"})).content)
      const {revision}=await call({})
      await call({results:["pass","fail","unknown"].map((result,i)=>({
        id:String(i),method:"TUI",result,revision,
        evidence:["Есть связи","Нет записи","Нет прав"][i]}))})
      } catch(e) {await ctx.session.synthetic({sessionID,text:String(e),description:String(e),resume:false})}
    }
  }))
}}
""")
        (project / "opencode.jsonc").write_text(
            json.dumps({"plugins": [str(plugin), str(probe)]})
        )
        (project / ".gitignore").write_text(".opencode/\n.muagba/\n")
        subprocess.run(["git", "add", "."], cwd=project, check=True)
        subprocess.run(
            ["git", "-c", "user.name=test", "-c", "user.email=t@t", "commit", "-qm", "test"],
            cwd=project,
            check=True,
        )

    def tm(*args):
        return subprocess.check_output(
            ["tmux", "-S", str(home / "socket"), *args],
            cwd=project,
            env=env,
            text=True,
            timeout=15,
        )

    def wait(*markers):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            screen = tm("capture-pane", "-p")
            if all(marker in screen for marker in markers):
                return screen
            time.sleep(0.1)
        raise AssertionError(
            (
                markers,
                "\n".join(
                    line.rstrip() for line in screen.splitlines() if line.strip()
                )[-1800:],
            )
        )

    def command(mode):
        text = "/probe-results " if criteria else "/muagba-pipeline " + mode
        tm("send-keys", "-l", text)
        wait(text.strip())
        time.sleep(0.6)
        tm("send-keys", "Enter")

    def exit_chat():
        tm("send-keys", "C-d")
        wait("CHAT_EXITED")

    tm(
        "new-session",
        "-d",
        "-x",
        "140",
        "-y",
        "115",
        "sh",
        "-c",
        "opencode --standalone; echo CHAT_EXITED; read next; opencode --standalone --continue; echo CHAT_EXITED; read next",
    )
    try:
        wait("ctrl+p")
        time.sleep(3)
        command("")
        wait("Отмена без записи")
        tm("send-keys", "Escape")
        wait("обновление отменено")
        if criteria:
            markers = [
                "№ | Критерий | Метод | Результат | Доказательство | Проверяющий",
                "1 | Схема | TUI | Выполнено | Есть связи | координатор",
                "2 | История | TUI | Не выполнено | Нет записи | координатор",
                "3 | Защита | TUI | Не проверено | Нет прав | координатор",
                "Всего 3 · выполнено 1 · не выполнено 1 · не проверено 1",
                "Готовность: нет",
            ]
            wait(*markers)
            exit_chat()
            tm("send-keys", "Enter")
            wait(*markers)
            print("PASS criteria table and reopened transcript")
            return
        screen = wait(
            "agent_turn_completed", "merge_to_main", "Подтверждённые проблемы"
        )
        print("\n".join(line.rstrip() for line in screen.splitlines() if "◆" in line))
        exit_chat()
        tm("send-keys", "Enter")
        wait("agent_turn_completed", "merge_to_main", "Подтверждённые проблемы")
        print("PASS reopened transcript")
        wait("Отмена без записи")
        tm("send-keys", "Escape")
        time.sleep(0.5)
        command("details")
        wait("Источники и условия", "База сравнения")
        workflow.write_text("task_completed: {group: ghost}\n")
        command("audit")
        wait("ghost отсутствует в groups.yaml")
        print("PASS details and fresh audit")
        original = "merge_to_main: {group: release, scope: affected}\n"
        workflow.write_text(original)
        command("fix")
        wait("Включить в предпросмотр")
        tm("send-keys", "Down", "Enter", "Enter")
        screen = wait(
            "Применить", "-merge_to_main:", "+merge_to_main:", "workflow.yaml"
        )
        print(
            "\n".join(
                line.rstrip() for line in screen.splitlines() if "scope:" in line
            )[-500:]
        )
        assert workflow.read_text() == original
        tm("send-keys", "Enter", "Enter")
        wait("Отменено. Без записи.")
        assert workflow.read_text() == original
        print("PASS preview before confirmation and cancel")
        exit_chat()
    finally:
        tm("kill-server")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory), criteria=True)
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
