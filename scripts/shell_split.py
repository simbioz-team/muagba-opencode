"""Разбиение команды оболочки на простые команды.

Общий для хуков: раньше одна и та же функция жила в четырёх файлах, и дыра в
ней была дырой четырежды.

Режем не только по `;`, `&&`, `||`, `|`, но и по скобкам группировки и
подстановки, и снимаем ключевые слова в начале. Без этого команда внутри
`if … then cp … fi`, цикла, `{ … }`, `( … )`, `$( … )` или ветки `case`
начиналась словом `then`, `do`, `{` — и разбор не узнавал в ней `cp`.
Защищённый `.env` так и записали: `if [ ! -f .env ]; then cp .env.example
.env; fi` проходил, а та же команда через `||` блокировалась. Нашёл проект
narta на Э5.
"""
from __future__ import annotations

import re
import shlex

# Разделители простых команд. `(`/`)` покрывают подоболочку, `$( … )` и
# шаблон ветки `case`; `;;` закрывает ветку `case`.
SEPARATORS = {";", ";;", "&&", "||", "|", "|&", "&", "(", ")", "{", "}"}
SEP_CHARS = set(";|&()\n")

# Слова, которые стоят перед командой, но командой не являются.
LEADING = {"if", "then", "else", "elif", "do", "while", "until", "!", "time"}

# Слова, которые закрывают конструкцию и сами по себе ничего не делают.
CLOSING = {"fi", "done", "esac"}


HEREDOC = re.compile(r"""<<(?!<)-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1""")


def _unquoted(line: str, pos: int) -> bool:
    """Стоит ли позиция вне кавычек. Грубо, но без этого `echo "<<X"`
    объявлял бы heredoc и проглатывал следующие строки — вместе с командами."""
    single = double = False
    i = 0
    while i < pos:
        ch = line[i]
        if ch == "\\" and not single:
            i += 2
            continue
        if ch == "'" and not double:
            single = not single
        elif ch == '"' and not single:
            double = not double
        i += 1
    return not single and not double


def _cut_heredocs(command: str) -> tuple[str, dict[str, str]]:
    """Тела heredoc'ов — отдельно от команды.

    Тело — не команды оболочки, а данные: код Python, текст файла. Разобранное
    вместе с командой, оно резалось по скобкам своего же кода, и запись из
    `python3 - <<PY` терялась. Метка заменяется заглушкой, заглушка потом —
    телом целиком, одним токеном той простой команды, которой тело досталось.
    """
    lines = command.split("\n")
    out: list[str] = []
    bodies: dict[str, str] = {}
    i = 0
    while i < len(lines):
        line = lines[i]
        pending = []
        pieces, last = [], 0
        for m in HEREDOC.finditer(line):
            if not _unquoted(line, m.start()):
                continue
            key = f"__MUAGBA_HEREDOC_{len(bodies) + len(pending)}__"
            pieces.append(line[last:m.start()] + " " + key + " ")
            last = m.end()
            pending.append((key, m.group(2), m.group(0).startswith("<<-")))
        pieces.append(line[last:])
        out.append("".join(pieces))
        i += 1
        for key, delim, strip_tabs in pending:
            body = []
            while i < len(lines):
                cand = lines[i].lstrip("\t") if strip_tabs else lines[i]
                i += 1
                if cand == delim:
                    break
                body.append(lines[i - 1])
            bodies[key] = "\n".join(body)
    return "\n".join(out), bodies


def segments(command: str) -> list[list[str]]:
    """Команда разбивается на простые; каждая — список токенов."""
    text, bodies = _cut_heredocs(command)
    try:
        # Перевод строки — такой же разделитель, как `;`. Без этого вторая
        # строка многострочной команды считалась аргументами первой, и
        # `echo hi` + `rm -rf /` проходили как безобидный echo.
        lexer = shlex.shlex(text, posix=True, punctuation_chars="();<>|&\n")
        lexer.whitespace = " \t\r"
        lexer.whitespace_split = True
        tokens = [bodies.get(t, t) for t in lexer]
    except ValueError:
        return []
    out: list[list[str]] = []
    cur: list[str] = []
    for t in tokens:
        # shlex склеивает соседние знаки: `;` и перевод строки дают токен
        # `;\n`, `)` и `;` — `);`. Разделитель — любой такой токен без `<`/`>`
        # (с ними это перенаправление).
        if t in SEPARATORS or (t and set(t) <= SEP_CHARS):
            if cur:
                out.append(cur)
            cur = []
        else:
            cur.append(t)
    if cur:
        out.append(cur)

    result = []
    for seg in out:
        while seg and seg[0] in LEADING:
            seg = seg[1:]
        # A duration limits execution, not the effects of the wrapped command.
        while seg and seg[0].rsplit("/", 1)[-1] == "timeout":
            i = 1
            while i < len(seg) and seg[i].startswith("-"):
                i += 2 if seg[i] in ("-k", "--kill-after", "-s", "--signal") else 1
            if i + 1 >= len(seg):
                break
            seg = seg[i + 1:]
        if not seg or seg[0] in CLOSING:
            continue
        # `for x in a b` и `case x in` — заголовки, не команды.
        if seg[0] in ("for", "case", "select"):
            continue
        result.append(seg)
    return result


# Инструменты с подкомандами: у них второе слово — класс действия (`git push`).
# У остальных второе слово — аргумент, часто имя файла или текст, и в журнал
# оно не идёт: `rm SECRETTEXT` давало класс «rm SECRETTEXT» (нашёл тест ночного
# режима 0.20.0).
SUBCOMMAND_TOOLS = {"git", "gh", "uv", "npm", "pnpm", "yarn", "npx", "corepack", "docker",
                    "kubectl", "cargo", "go", "pip", "pip3", "poetry", "make", "just",
                    "systemctl", "claude", "brew", "apt", "apt-get", "terraform", "helm",
                    "dotnet", "mvn", "gradle", "bundle", "rails", "composer"}


def command_class(command: str) -> str:
    """Класс команды без её текста: программа и подкоманда каждой простой
    команды, через «+». `git push && gh pr create --title …` → `git push+gh pr`.

    Для журнала: видно, что за команда и была ли она составной, но ни
    аргументов, ни путей, ни секретов в журнал не попадает.
    """
    out: list[str] = []
    for seg in segments(command):
        argv = [t for t in seg if "=" not in t or t.startswith("-")]
        if not argv:
            continue
        head = argv[0].rsplit("/", 1)[-1]
        sub = next((t for t in argv[1:2] if not t.startswith("-")), "") if head in SUBCOMMAND_TOOLS else ""
        # Подкоманда — короткое слово, а не путь или текст.
        if sub and not (sub.isascii() and sub.replace("-", "").isalpha() and len(sub) <= 20):
            sub = ""
        cls = f"{head} {sub}".strip()
        if cls not in out:
            out.append(cls)
    return "+".join(out)[:200]


if __name__ == "__main__":
    import sys
    print(command_class(sys.stdin.read()))
