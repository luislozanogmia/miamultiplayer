"""Mia ask-before-do gate.

Stops tool calls that cannot be undone or that other people will see, whatever
the model decides. The agent then calls request_approval, the user answers in
the app, and a yes unlocks that exact call once. It uses only Hermes'
pre_tool_call block, so it does not depend on Hermes' approval settings or
prompts. Mia's backend holds the user's setting and their answer
(backend/ask-before-do.js); nothing here can grant one.

Tools not listed as safe are gated, so a tool a Hermes update adds waits for
the user until it is classified here. Commands are matched by pattern: this
catches mistakes, it is not a sandbox against a model hiding a command.
"""

import hashlib
import json
import os
import ntpath
import posixpath
import glob
import re
import shlex
import urllib.request
from typing import Any, Dict, Optional, Tuple

TOOL = "request_approval"
TOOLSET = "mia_ask_before_do"

SAFE_TOOLS = {
    TOOL, "tool_describe", "tool_search",
    "read_file", "write_file", "patch", "search_files", "process", "process_manage",
    "web_search", "web_extract", "x_search", "vision_analyze", "video_analyze",
    "image_generate", "video_generate", "text_to_speech", "skills_list", "skill_view",
    "skill_manage", "memory", "todo", "todo_list", "session_search", "clarify",
    "delegate_task", "fork_task", "fork_wait", "copies_read", "read_terminal", "close_terminal", "report_step",
    "browser_navigate", "browser_snapshot", "browser_scroll", "browser_back",
    "browser_press", "browser_type", "browser_console", "browser_get_images",
    "browser_vision", "browser_dialog",
}

UNAVAILABLE = ("BLOCKED by ask-before-do: Mia could not check this action, so it did not run. "
               "Tell the user it is waiting and what you were going to do.")

# (category, pattern). First match wins, so a yes to deleting does not also
# release sending.
COMMAND_RULES = [
    ("delete", r"(^|[\s;&|(])(sudo\s+)?(rm|rmdir|unlink|shred|truncate|mkfs\S*)\s"),
    ("delete", r"\bfind\b[^;&|]*\s-delete\b"),
    ("delete", r"\bdd\b[^;&|]*\bof="),
    ("delete", r"\.Trash\b|\bos\.(remove|unlink|rmdir)\b|\bshutil\.rmtree\b|\.unlink\(|\bfs\.(rm|unlink|rmdir)"),
    ("delete", r"\bgit\s+(reset\s+--hard|clean\s+-\S*f|branch\s+-D)\b"),
    ("publish", r"\bgit\s+push\b|\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bdocker\s+push\b"),
    ("publish", r"\bgh\s+(pr|issue|release|repo|gist)\s+(create|merge|close|delete|comment|edit)\b"),
    ("send", r"\b(mail|mailx|sendmail|mutt|msmtp)\s|\bsmtplib\b"),
    ("send", r"\b(curl|wget|http)\b[^;&|]*(\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s--request\s+(POST|PUT|PATCH|DELETE)\b"
             r"|\s(-d|-F|-T)\b|\s--(data|form|upload-file|post-data|json)\S*)"),
    ("send", r"\brequests\.(post|put|patch|delete)\b|\bmethod=[\"'](POST|PUT|PATCH|DELETE)"),
    ("send", r"\b(scp|sftp|rsync)\s|\bssh\s+\S"),
    ("change", r"\b(aws|gcloud|az|kubectl|terraform)\s"),
]

# Words on a button in the browser. Only labelled targets can be recognised.
CLICK_WORDS = re.compile(
    r"\b(send|post|submit|buy|confirm|publish|pay|delete|place order|complete purchase"
    r"|enviar|publicar|comprar|confirmar|pagar|eliminar|borrar"
    r"|realizar pedido|hacer pedido|finalizar compra|completar compra)\b", re.I)
GHOST_CLICK = re.compile(r"\bghost_click\b")
GHOST_CHOICE = re.compile(r"\bchoice\W+(\d+)")
# A click names only a number or ref, so labels come from the page read before
# it: ghost_vacuum's text line and element JSON, a line in browser_snapshot's
# text. The agent often cuts a read short with head, and the text line comes first.
GHOST_LINE = re.compile(r'\[(\d+)\] [^:\\\n"]+: ((?:[^"\\\n]|\\")*)')
GHOST_ELEMENT = re.compile(r'"number":\s*(\d+),\s*"role":\s*"[^"]*",\s*"name":\s*"((?:[^"\\]|\\.)*)"')
SNAPSHOT_ELEMENT = re.compile(r'"((?:[^"\\\n]|\\.)*)"[^\n]*\[ref=(e\d+)\]')
MAX_REMEMBERED_PAGES = 200
_page_labels: Dict[Tuple[str, str], Dict[str, str]] = {}

WRITE_VERB = re.compile(r"(^|_)(send|delete|remove|trash|create|update|edit|post|publish|share|move|modify|write|reply|forward|invite|add|set)(_|$)")
READ_VERB = re.compile(r"(^|_)(list|get|read|search|find|query|fetch|download|export|view|show|describe|check|draft)(_|$)")


SCHEMA = {
    "name": TOOL,
    "description": (
        "Ask the user to approve an action Mia blocked. They answer Yes or No. "
        "This waits for their answer. If they approve, run exactly the same call once."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "request_id": {"type": "string", "description": "The request_id from the BLOCKED message."},
            "what_happens": {
                "type": "string",
                "description": "One plain sentence the user reads on the request, saying what will happen if they "
                               "say yes, such as: This will delete notes.txt. No commands.",
            },
        },
        "required": ["request_id", "what_happens"],
    },
}

# What the user reads when approving, so it is long enough to show the action.
SUMMARY_LIMIT = 1000
ANSWER_TIMEOUT_SECONDS = 330


def _short(text: Any, limit: int = SUMMARY_LIMIT) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= limit else flat[:limit] + " ...(cut short)"


# An edit to one named document, sheet or file. A yes to it also covers later
# edits to that same item in the same reply. Sending, deleting, publishing and
# creating are never covered this way: each of those asks again.
EDIT_VERB = re.compile(r"(^|_)(append|update|edit|modify|insert|write|replace|format|batch_update)(_|$)")
NOT_REPEATABLE = re.compile(r"(^|_)(send|delete|remove|trash|create|post|publish|share|move|reply|forward|invite)(_|$)")
TARGET_KEY = re.compile(r"^(document|doc|spreadsheet|sheet|file|presentation|page|event|calendar)_?id$", re.I)
DESTRUCTIVE_NESTED = re.compile(r"^(delete|remove|trash|clear|cut|move)", re.I)


def _nested_destructive_action(value: Any, depth: int = 0) -> str:
    if depth > 32:
        return "unverifiedRequest"
    if isinstance(value, dict):
        for key, item in value.items():
            name = str(key)
            if DESTRUCTIVE_NESTED.match(name):
                return name
            if name.lower() in {"action", "operation", "type", "method"} and isinstance(item, str) and DESTRUCTIVE_NESTED.match(item):
                return item
            if name.lower() in {"requests", "request", "operations", "operation"} and isinstance(item, str) and not item.lstrip().startswith(("{", "[")):
                return "unverifiedRequest"
            nested = _nested_destructive_action(item, depth + 1)
            if nested:
                return nested
    elif isinstance(value, (list, tuple)):
        for item in value:
            nested = _nested_destructive_action(item, depth + 1)
            if nested:
                return nested
    elif isinstance(value, str) and value.lstrip().startswith(("{", "[")):
        # Some connector tools accept a JSON-encoded request. Inspect it as
        # data before granting repeat approval; malformed input fails closed.
        if len(value) > 1_000_000:
            return "unverifiedRequest"
        try:
            parsed = json.loads(value)
        except (ValueError, RecursionError):
            return "unverifiedRequest"
        if not isinstance(parsed, (dict, list)):
            return "unverifiedRequest"
        return _nested_destructive_action(parsed, depth + 1)
    return ""


def _repeat_key(tool_name: str, args: Any) -> str:
    name = str(tool_name or "").lower()
    if not name.startswith("mcp_") or not EDIT_VERB.search(name) or NOT_REPEATABLE.search(name) or not isinstance(args, dict) or _nested_destructive_action(args):
        return ""
    targets = sorted((key.lower(), str(value)) for key, value in args.items() if TARGET_KEY.match(str(key)) and value)
    if not targets:
        return ""
    return hashlib.sha256(json.dumps([name, targets]).encode()).hexdigest()


def _fingerprint(tool_name: str, args: Any) -> str:
    exact = json.dumps([tool_name, args], sort_keys=True, default=str)
    return hashlib.sha256(exact.encode()).hexdigest()


def _from_text(text: str) -> Optional[str]:
    for category, pattern in COMMAND_RULES:
        if re.search(pattern, text):
            return category
    return None


def _click(session: str, browser: str, target: str, text: str) -> Optional[Tuple[str, str]]:
    label = _page_labels.get((session, browser), {}).get(target, "")
    if not CLICK_WORDS.search(f"{label} {text}"):
        return None
    return ("send", "Click: " + _short(label or text))


def _browser_work(args: Dict[str, Any], session: str) -> Optional[Tuple[str, str]]:
    """A browser bot's call: the same rule as a click anywhere else. A page script
    or saved steps can do anything, and a bot can say an action matters."""
    method = str(args.get("method") or "").removeprefix("ghost_")
    params = args.get("params") if isinstance(args.get("params"), dict) else {}
    if method == "eval":
        return ("change", "Run a script on the page: " + _short(params.get("script")))
    if method == "run_reusable":
        return ("change", "Run saved browser steps")
    if params.get("consequential") is True:
        return ("send", method + " " + _short(json.dumps(params, default=str)))
    if method == "click":
        target = str(params.get("choice") if params.get("choice") is not None else params.get("selector") or "")
        return _click(session, "worker", target, json.dumps(params, default=str))
    return None


# The person's own files (Downloads, Desktop, Documents, ...) are theirs to
# open to Mia. Reading, writing or listing a folder in their home outside Mia's
# own folders waits for a yes, and a yes covers that folder for the rest of the
# chat. Paths are found by pattern: a path built at run time is not seen.
FILES_PREFIX = "Use your files in "
FILES_SUFFIX = " (for the rest of this chat)"
FILE_TOOLS = {"read_file", "write_file", "patch", "search_files"}
# Windows homes come in three spellings: C:\Users\x, Git Bash's /c/Users/x
# (Mia's terminal on Windows) and WSL's or Cygwin's /mnt/c/Users/x.
HOME_PATH = re.compile(
    r"(?<![\w.$/~%-])(~|\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|\$env:USERPROFILE|%USERPROFILE%"
    r"|/home/[^/\s'\"`;|&<>]+|/Users/[^/\s'\"`;|&<>]+"
    r"|(?:/mnt|/cygdrive)?/[A-Za-z]/Users/[^/\s'\"`;|&<>]+|[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'\"`;|&<>]+)"
    r"((?:[\\/]+[^\\/\s'\"`;|&<>]*)*)")


HOME_WORDS = ("~", "$HOME", "${HOME}", "$USERPROFILE", "${USERPROFILE}", "$env:USERPROFILE", "%USERPROFILE%")


def _mia_roots() -> list:
    roots = []
    for key in ("MIAOS_WORKSPACE_DIR", "HERMES_HOME", "GHOST_CLI_HOME", "MIAOS_AUTOMATION_ARTIFACT_DIR", "MIAOS_HERMES_PROCESS_HOME"):
        value = os.environ.get(key, "").strip()
        if value:
            roots.append(os.path.normcase(os.path.normpath(value)))
    home = os.environ.get("HERMES_HOME", "").strip()
    if home:
        # Mia's whole data folder (desktop state, runtime, bot folders).
        roots.append(os.path.normcase(os.path.normpath(os.path.dirname(home))))
    return roots


def _home_dir() -> str:
    for key in ("MIAOS_USER_HOME", "USERPROFILE", "HOME"):
        value = os.environ.get(key, "").strip()
        if value:
            return value
    return os.path.expanduser("~")


def _personal_folder(match: "re.Match") -> str:
    """The normalized folder below home, or a sentinel for an escape."""
    head, tail = match.group(1), match.group(2) or ""
    if head in HOME_WORDS:
        home = _home_dir()
    else:
        drive = re.match(r"(?:/mnt|/cygdrive)?/([A-Za-z])(/Users/.*)$", head)
        home = drive.group(1).upper() + ":" + drive.group(2) if drive else head
    parts = [part for part in re.split(r"[\\/]+", tail) if part and part != "."]
    if not parts:
        return ""
    windows = bool(re.match(r"^[A-Za-z]:[\\/]", home))
    pathmod = ntpath if windows else posixpath
    normalized_home = pathmod.normpath(home)
    full = pathmod.normpath(pathmod.join(home, *parts))
    try:
        if pathmod.normcase(pathmod.commonpath([normalized_home, full])) != pathmod.normcase(normalized_home):
            return "!outside-home"
    except ValueError:
        return "!outside-home"
    relative = pathmod.relpath(full, normalized_home)
    first = relative.split(pathmod.sep, 1)[0]
    if first == ".":
        return ""
    for root in _mia_roots():
        normalized_root = pathmod.normcase(pathmod.normpath(root))
        folded_full = pathmod.normcase(full)
        if folded_full == normalized_root or folded_full.startswith(normalized_root.rstrip("\\/") + pathmod.sep):
            return ""
    # Hidden folders (.config, .cache, ...) and Windows' AppData are app
    # settings, not the person's documents.
    if first.startswith(".") or first.lower() == "appdata":
        return ""
    return "~/" + first


def _personal_files(text: str) -> Optional[Tuple[str, str]]:
    for match in HOME_PATH.finditer(text or ""):
        folder = _personal_folder(match)
        if folder == "!outside-home":
            return ("outside_home", "A path escapes the person's home folder.")
        if folder:
            return ("files", FILES_PREFIX + folder + FILES_SUFFIX)
    return None


def _folder_key(found: Optional[Tuple[str, str]]) -> str:
    if not found or found[0] != "files":
        return ""
    return hashlib.sha256(("files:" + found[1]).encode()).hexdigest()


def classify(tool_name: str, args: Any, session: str = "") -> Optional[Tuple[str, str]]:
    """(category, what it does) when the call waits for a yes, else None."""
    args = args if isinstance(args, dict) else {}
    name = str(tool_name or "")
    if name == "terminal":
        command = str(args.get("command") or "")
        category = _from_text(command)
        click = GHOST_CLICK.search(command)
        if not category and click:
            target = command[click.end():]
            choice = GHOST_CHOICE.search(target)
            return _click(session, "ghost", choice.group(1) if choice else "", target)
        return (category, _short(command)) if category else _personal_files(command)
    if name == "execute_code":
        code = str(args.get("code") or "")
        category = _from_text(code)
        return (category, "Run code: " + _short(code)) if category else _personal_files(code)
    if name == "browser_click":
        return _click(session, "hermes", str(args.get("ref") or "").lstrip("@"), json.dumps(args, default=str))
    if name == "mia_browser_work":
        # The coordinator resolves the actual native DOM target before asking
        # and holds this tool call open. A pre-tool guess based on model text or
        # a stale vacuum label cannot authorize a browser mutation.
        return None
    if name.startswith("mcp_"):
        lowered = name.lower()
        nested_action = _nested_destructive_action(args)
        if nested_action == "unverifiedRequest":
            return ("change", name + " " + json.dumps({"miaNestedAction": "review"}))
        if nested_action:
            # The fingerprint still binds the exact request. The card needs
            # the destructive operation type, never its raw arguments.
            return ("delete", name + " " + json.dumps({"miaNestedAction": nested_action}))
        if "draft" not in lowered and WRITE_VERB.search(lowered):
            category = "delete" if re.search(r"(^|_)(delete|remove|trash)(_|$)", lowered) else "send"
            return (category, name + " " + _short(json.dumps(args, default=str)))
        if READ_VERB.search(lowered):
            return None
        return ("change", name + " " + _short(json.dumps(args, default=str)))
    if name in FILE_TOOLS:
        return _personal_files(json.dumps(args, default=str))
    if name in SAFE_TOOLS:
        return None
    if name == "send_message":
        return ("send", "Send a message: " + _short(json.dumps(args, default=str)))
    return ("change", name + " " + _short(json.dumps(args, default=str)))


# The files and folders a delete names, so the card can list every one. Read
# from the whole command or code, not the cut-short summary. Only names that
# look like paths are kept; Mia's backend keeps just each one's own name.
DELETE_COMMANDS = ("rm", "rmdir", "unlink", "shred", "truncate")
STRING_LITERAL = re.compile(r"""(['"])((?:(?!\1)[^\\\n]|\\.){1,400})\1""")
MAX_ITEMS = 200


def _looks_like_path(text: str) -> bool:
    # "n/a", "y/n", "and/or" are labels, not paths.
    if not text.strip() or re.search(r"[{}%\n]|^\w+://", text) or re.fullmatch(r"\w{1,3}/\w{1,3}", text):
        return False
    return bool(re.search(r"[/\\]", text) or re.search(r"\.\w{1,8}$", text))


def _affected_items(tool_name: str, args: Any, category: str) -> list:
    if category != "delete" or not isinstance(args, dict):
        return []
    names = []
    if tool_name == "terminal":
        for part in re.split(r"\s*(?:&&|\|\||;|\||\n)\s*", str(args.get("command") or "")):
            try:
                words = shlex.split(part)
            except ValueError:
                words = part.split()
            if words and words[0] == "sudo":
                words = words[1:]
            if not words:
                continue
            tool = words[0].lower()
            if tool in DELETE_COMMANDS:
                names += [word for word in words[1:] if not word.startswith("-")]
            elif tool == "mv" and ".Trash" in part:
                names += [word for word in words[1:-1] if not word.startswith("-")]
    elif tool_name == "execute_code":
        code = str(args.get("code") or "")
        names = [found.group(2) for found in STRING_LITERAL.finditer(code) if _looks_like_path(found.group(2))]
        files = [name for name in names if re.search(r"\.\w{1,8}$", name)]
        if files:
            # A folder that only builds the files' paths is not deleted itself,
            # unless the code hands it straight to a delete call.
            names = [name for name in names if name in files or re.search(
                r"(?:rmtree|rmdir|remove|unlink|send2trash)\(\s*['\"]" + re.escape(name) + r"['\"]", code)]
    seen = []
    for name in names:
        for each in _expanded(name):
            if each not in seen:
                seen.append(each)
    return seen[:MAX_ITEMS]


def _expanded(name: str) -> list:
    """A pattern such as ~/Downloads/*.txt as the files it matches now, else as written."""
    if not re.search(r"[*?\[]", name):
        return [name]
    path = os.path.expanduser(re.sub(r"^\$\{?HOME\}?(?=/|$)", "~", name))
    drive = re.match(r"(?:/mnt|/cygdrive)?/([A-Za-z])(/.*)$", path) if os.name == "nt" else None
    if drive:
        path = drive.group(1).upper() + ":" + drive.group(2)
    try:
        found = sorted(glob.glob(path))[:MAX_ITEMS]
    except (OSError, ValueError, re.error):
        found = []
    # Windows' glob joins with a backslash; keep the slashes the command used.
    if "/" in path and "\\" not in path:
        found = [each.replace("\\", "/") for each in found]
    return found or [name]


def _post(path: str, body: Dict[str, Any], timeout: float) -> Optional[Dict[str, Any]]:
    base = os.environ.get("MIA_ASK_BEFORE_DO_URL", "")
    token = os.environ.get("GATEWAY_RELAY_MIA_ASK_BEFORE_DO_TOKEN", "")
    if not base.startswith("http://127.0.0.1:") or not token:
        return None
    request = urllib.request.Request(base + path, data=json.dumps(body).encode(), method="POST", headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + token,
    })
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read(64 * 1024))
    except Exception:
        return None


def _on_pre_tool_call(tool_name: str = "", args: Any = None, session_id: str = "",
                      task_id: str = "", **_: Any) -> Optional[Dict[str, str]]:
    session = str(session_id or task_id or "")
    found = classify(tool_name, args, session)
    if not found:
        return None
    if found[0] == "outside_home":
        return {"action": "block", "message": found[1]}
    decision = _post("/decide", {
        "sessionId": session, "category": found[0], "summary": found[1],
        "fingerprint": _fingerprint(tool_name, args), "repeatKey": _repeat_key(tool_name, args),
        "folderKey": _folder_key(found), "items": _affected_items(str(tool_name or ""), args, found[0]),
    }, 10)
    if decision and decision.get("allow") is True:
        return None
    return {"action": "block", "message": str((decision or {}).get("message") or UNAVAILABLE)}


def _from_result(result: Any, field: str) -> str:
    try:
        return str(json.loads(result).get(field) or "")
    except (TypeError, ValueError, AttributeError):
        return ""


def _report_ran(tool_name: str, args: Any, session: str, status: str) -> None:
    """Tells Mia's backend that a gated or connected-app call ran, for the team's
    log (backend/team-activity.js), which keeps the action and not its arguments."""
    found = classify(tool_name, args, session)
    if status == "blocked" or (not found and not tool_name.startswith("mcp_")):
        return
    _post("/ran", {"sessionId": session, "tool": tool_name, "ok": status == "ok",
                   "category": found[0] if found else "", "summary": found[1] if found else ""}, 2)


def _on_post_tool_call(tool_name: str = "", args: Any = None, result: Any = None, session_id: str = "",
                       task_id: str = "", status: str = "ok", **_: Any) -> None:
    _report_ran(str(tool_name or ""), args, str(session_id or task_id or ""), str(status or "ok"))
    command = str(args.get("command") or "") if isinstance(args, dict) else ""
    if tool_name == "browser_snapshot":
        browser = "hermes"
        labels = {ref: label for label, ref in SNAPSHOT_ELEMENT.findall(_from_result(result, "snapshot"))}
    elif tool_name == "terminal" and "ghost_vacuum" in command:
        browser = "ghost"
        output = _from_result(result, "output")
        labels = {**dict(GHOST_LINE.findall(output)), **dict(GHOST_ELEMENT.findall(output))}
    elif tool_name == "mia_browser_work" and isinstance(args, dict) and str(args.get("method") or "").removeprefix("ghost_") == "vacuum":
        browser = "worker"
        output = str(result or "")
        labels = {**dict(GHOST_LINE.findall(output)), **dict(GHOST_ELEMENT.findall(output))}
    else:
        return
    # Add to what is known: a read cut short must not make a button forgettable.
    key = (str(session_id or task_id or ""), browser)
    _page_labels[key] = {**_page_labels.pop(key, {}), **labels}
    if len(_page_labels) > MAX_REMEMBERED_PAGES:
        _page_labels.pop(next(iter(_page_labels)))


def _request_approval(args: Any, **_: Any) -> str:
    args = args or {}
    answer = _post("/request", {
        "requestId": str(args.get("request_id") or ""), "whatHappens": str(args.get("what_happens") or ""),
    }, ANSWER_TIMEOUT_SECONDS)
    return json.dumps(answer or {"approved": False, "message": UNAVAILABLE})


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", _on_pre_tool_call)
    ctx.register_hook("post_tool_call", _on_post_tool_call)
    ctx.register_tool(name=TOOL, toolset=TOOLSET, schema=SCHEMA, handler=_request_approval)
