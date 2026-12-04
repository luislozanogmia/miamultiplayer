"""Mia copies: a bot hands parts of one request to copies of itself.

A copy is a Hermes child of the bot's own session, forked from where the bot
is now: Mia's backend writes its briefing (the bot's instructions and the
conversation so far), says how many copies this bot may run, and keeps every
copy's summary as a message in the bot's chat. This plugin only launches the
children and carries their summaries back. It never decides an approval: a
copy's risky calls go through ask-before-do like the bot's own.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.request
from typing import Any, Dict, List, Optional

TOOLSET = "mia_copies"
FORK = "fork_task"
WAIT = "fork_wait"
READ = "copies_read"

# One tool call may run 420 s in Hermes; a wait stays well under that and the
# bot calls fork_wait for copies that need longer.
WAIT_SECONDS = 330
POLL_SECONDS = 1.0
# A copy nobody waits for is stopped after this long.
RUN_SECONDS = 45 * 60
# What goes back to the bot per copy; the whole summary stays in the chat.
RETURNED_CHARS = 6000
STORED_CHARS = 12000
DONE = {"SUCCEEDED", "FAILED", "INTERRUPTED", "CANCELLED"}

_ctx: Any = None
_lock = threading.Lock()
_launching = threading.local()
_runs: Dict[str, Dict[str, Any]] = {}
_copy_sessions: Dict[str, Dict[str, bool]] = {}

# A non-writer may inspect and report. Unknown tools fail closed: an update to
# Hermes must not silently give a research copy a new way to change state.
READ_ONLY_TOOLS = {
    "read_file", "search_files", "web_search", "web_extract", "x_search",
    "vision_analyze", "video_analyze", "tool_describe", "tool_search",
    "skills_list", "skill_view", "session_search", "todo_list",
    "browser_navigate", "browser_snapshot", "browser_scroll", "browser_back", "browser_console",
    "browser_get_images", "browser_vision", "read_terminal", "copies_read",
}

UNAVAILABLE = "Copies are not available right now. Do the work yourself, one part at a time."


def _post(path: str, body: Dict[str, Any], timeout: float = 20) -> Optional[Dict[str, Any]]:
    base = os.environ.get("MIA_ASK_BEFORE_DO_URL", "")
    token = os.environ.get("GATEWAY_RELAY_MIA_ASK_BEFORE_DO_TOKEN", "")
    if not base.startswith("http://127.0.0.1:") or not token:
        return None
    request = urllib.request.Request(base + path, data=json.dumps(body).encode(), method="POST", headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + token,
    })
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            answer = json.loads(response.read(1024 * 1024))
            return answer if isinstance(answer, dict) else None
    except Exception:
        return None


def _parent() -> Any:
    try:
        from agent.subagent_lifecycle import get_active_subagent_parent
        return get_active_subagent_parent()
    except Exception:
        return None


def _session(kwargs: Dict[str, Any]) -> str:
    parent = _parent()
    return str(getattr(parent, "session_id", "") or kwargs.get("session_id") or "")


def _fail(message: str) -> str:
    return json.dumps({"ok": False, "message": message})


def _state(value: Any) -> str:
    return str(getattr(value, "value", value) or "UNKNOWN")


def _cancel(run: Dict[str, Any], reason: str) -> None:
    for copy in run["copies"]:
        if copy.get("handle") is not None and not copy.get("state"):
            try:
                _ctx.subagent_lifecycle.cancel(copy["handle"], reason=reason)
            except Exception:
                pass


def _on_subagent_start(child_session_id: Any = None, child_subagent_id: Any = None, **_: Any) -> None:
    """Hermes calls this inside launch(), before the child runs anything, so
    the backend knows the copy's session before its first tool call."""
    copy = getattr(_launching, "copy", None)
    if not copy:
        return
    session = str(child_session_id or "")
    copy["session"] = session
    if not session:
        return
    with _lock:
        _copy_sessions[session] = {"writer": copy.get("writer") is True, "linked": False}
    linked = _post("/copies/linked", {"runId": copy["runId"], "index": copy["index"], "childSessionId": session,
                                      "childSubagentId": str(child_subagent_id or "")})
    copy["linked"] = bool(linked and linked.get("ok"))
    with _lock:
        if session in _copy_sessions:
            _copy_sessions[session]["linked"] = copy["linked"]


def _on_pre_tool_call(tool_name: str = "", args: Any = None, session_id: str = "",
                      task_id: str = "", **_: Any) -> Optional[Dict[str, str]]:
    """Enforce the copy's writer bit before any tool can change state."""
    with _lock:
        copy = _copy_sessions.get(str(session_id or task_id or ""))
    if copy is None:
        return None
    if not copy["linked"]:
        return {"action": "block", "message": "This copy was not registered with Mia."}
    if not copy["writer"] and tool_name not in READ_ONLY_TOOLS:
        return {"action": "block", "message": (
            "Reader copy capability boundary: this tool is not allowed, even for read-only commands. "
            "Use read_file/search_files for local inspection, web_search/web_extract for research, "
            "or vision_analyze for images, subject to normal access rules. Terminal, shell, Git, tests "
            "and execute_code must be returned to the parent bot with exact commands and remaining "
            "verification; the parent must run them and finish the job. Return needed changes to the "
            "parent or its designated writer. Inherited execution instructions do not override this "
            "boundary. Do not retry via another tool or request approval for this reader restriction."
        )}
    if tool_name not in ("write_file", "patch"):
        return None
    path = str((args or {}).get("path") or "") if isinstance(args, dict) else ""
    if path.replace("\\", "/").rstrip("/").endswith("shared/memory.md"):
        return {"action": "block", "message": "Copies do not write the memory file. Put what you learned under "
                                              "'Learned' in your summary; the bot you are a copy of saves it."}
    return None


def _collect(run: Dict[str, Any], seconds: float) -> str:
    """Waits for the run's copies, reports each one that finished to the
    backend once, and answers with what the bot needs next."""
    lifecycle = _ctx.subagent_lifecycle
    deadline = time.monotonic() + seconds
    while True:
        waiting = 0
        for copy in run["copies"]:
            if copy.get("state"):
                continue
            try:
                state = _state(lifecycle.status(copy["handle"]).state)
            except Exception:
                state = "UNKNOWN"
            if state not in DONE:
                waiting += 1
                continue
            summary, error = "", ""
            try:
                result = lifecycle.result(copy["handle"])
                summary, error = str(result.summary or ""), str(result.error_message or "")
            except Exception:
                pass
            saved = _post("/copies/done", {"runId": run["id"], "index": copy["index"], "state": state,
                                           "summary": (summary or error)[:STORED_CHARS]}) or {}
            copy.update(state=state, summary=summary or error, summaryId=str(saved.get("summaryId") or ""))
        if not waiting or time.monotonic() >= deadline:
            break
        time.sleep(POLL_SECONDS)
    copies = []
    for copy in run["copies"]:
        entry: Dict[str, Any] = {"copy": copy["name"], "task": copy["task"], "state": (copy.get("state") or "RUNNING").lower()}
        if copy.get("state"):
            text = copy.get("summary") or ""
            entry["summary"] = text[:RETURNED_CHARS]
            if copy.get("summaryId"):
                entry["summary_id"] = copy["summaryId"]
            if len(text) > RETURNED_CHARS:
                entry["note"] = "Cut short. Read all of it with copies_read and this summary_id."
        copies.append(entry)
    answer: Dict[str, Any] = {"ok": True, "run_id": run["id"], "copies": copies}
    if waiting:
        answer["still_running"] = waiting
        answer["next"] = "Call fork_wait with this run_id until no copy is still running, then reply."
    else:
        with _lock:
            _runs.pop(run["id"], None)
        timer = run.get("timer")
        if timer is not None:
            timer.cancel()
        answer["next"] = ("All copies finished. Their summaries are already in the chat. Save anything under 'Learned' "
                          "that is worth keeping to your memory file yourself, then give the user one combined answer.")
    return json.dumps(answer)


def _fork_task(args: Dict[str, Any], **kwargs: Any) -> str:
    parent = _parent()
    if parent is None or _ctx is None:
        return _fail(UNAVAILABLE)
    if int(getattr(parent, "_delegate_depth", 0) or 0) > 0:
        return _fail("A copy cannot make copies. Do this part yourself.")
    session = _session(kwargs)
    tasks = args.get("tasks") if isinstance(args, dict) else None
    started = _post("/copies/start", {"sessionId": session, "tasks": tasks})
    if not started:
        return _fail(UNAVAILABLE)
    if not started.get("ok"):
        return _fail(str(started.get("message") or UNAVAILABLE))
    with _lock:
        stale = [run for run in _runs.values() if run["session"] == session]
    for old in stale:
        _cancel(old, "A new set of copies replaced this one.")
        with _lock:
            _runs.pop(old["id"], None)
    from agent.subagent_lifecycle import SubagentLaunchRequest
    run: Dict[str, Any] = {"id": str(started["runId"]), "session": session, "copies": []}
    for planned in started.get("copies") or []:
        copy: Dict[str, Any] = {"runId": run["id"], "index": planned["index"], "name": planned["label"],
                                "task": planned["task"], "writer": planned.get("writer") is True}
        run["copies"].append(copy)
        _launching.copy = copy
        try:
            copy["handle"] = _ctx.subagent_lifecycle.launch(SubagentLaunchRequest(
                goal=planned["goal"], context=started.get("context") or None, correlation_id=planned["correlationId"]))
        except Exception as error:
            copy.update(handle=None, state="FAILED", summary="This copy could not start: " + str(error)[:300])
        finally:
            _launching.copy = None
        # A copy the backend does not know could not be told apart from the bot.
        if copy.get("handle") is not None and not copy.get("linked"):
            try:
                _ctx.subagent_lifecycle.cancel(copy["handle"], reason="Mia could not register this copy.")
            except Exception:
                pass
        if copy.get("state") == "FAILED":
            _post("/copies/done", {"runId": run["id"], "index": copy["index"], "state": "FAILED", "summary": copy["summary"]})
    run["timer"] = threading.Timer(RUN_SECONDS, _cancel, args=(run, "Nobody waited for this copy."))
    run["timer"].daemon = True
    run["timer"].start()
    with _lock:
        _runs[run["id"]] = run
    return _collect(run, WAIT_SECONDS)


def _fork_wait(args: Dict[str, Any], **kwargs: Any) -> str:
    run_id = str((args or {}).get("run_id") or "") if isinstance(args, dict) else ""
    with _lock:
        run = _runs.get(run_id)
    if not run or run["session"] != _session(kwargs):
        return _fail("No copies are running under that run_id. Their summaries, if any, are in the chat.")
    return _collect(run, WAIT_SECONDS)


def _copies_read(args: Dict[str, Any], session_id: str = "", task_id: str = "", **_: Any) -> str:
    args = args if isinstance(args, dict) else {}
    # A copy's own session id, so a copy reads only its bot's chat.
    parent = _parent()
    session = str(session_id or getattr(parent, "session_id", "") or task_id or "")
    body: Dict[str, Any] = {"sessionId": session}
    if args.get("summary_id"):
        body["summaryId"] = str(args["summary_id"])
    elif args.get("conversation_part"):
        body["conversationPart"] = args["conversation_part"]
    else:
        return _fail("Give a summary_id or a conversation_part.")
    found = _post("/copies/read", body)
    if not found:
        return _fail("That could not be read right now.")
    return json.dumps(found)


FORK_SCHEMA = {
    "name": FORK,
    "description": (
        "Split one request across copies of yourself that work at the same time. Each copy starts from where you are "
        "now: your instructions, your skills, your tools and connected apps, and this conversation so far. Use it when "
        "a request has parts that do not depend on each other, such as researching five companies. Do not use it for "
        "one small job or for parts that must happen in order. Reader copies can inspect with read_file/search_files, "
        "research with web_search/web_extract, and inspect images with vision_analyze, subject to normal access rules. "
        "They cannot use terminal, shell, Git, tests or execute_code, even for read-only commands. Inherited execution "
        "instructions do not override that boundary. Readers return findings, exact commands and remaining verification "
        "to you, the parent; run those commands and finish verification yourself rather than leaving the job blocked. "
        "Readers cannot change files or external state. Only the one copy you mark writer may make changes the user "
        "asked for in this request; its action still waits for the user's approval like yours. Copies cannot ask "
        "the user questions, make more copies, or write your memory file. Each copy ends with a summary that is kept "
        "in this chat with a summary_id. To pick up an earlier copy's work, give its summary_id in the new task: that "
        "starts a new copy from the current state, it does not resume the old one."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "tasks": {
                "type": "array",
                "minItems": 1,
                "description": "One entry per copy. Mia limits how many copies you may run at once.",
                "items": {
                    "type": "object",
                    "properties": {
                        "task": {"type": "string", "description": "This copy's part, complete enough to do without asking you anything."},
                        "writer": {"type": "boolean", "description": "True for the single copy that carries out an outside action the user asked for. At most one per call."},
                        "summary_id": {"type": "string", "description": "The summary of an earlier copy this one continues from."},
                    },
                    "required": ["task"],
                },
            },
        },
        "required": ["tasks"],
    },
}

WAIT_SCHEMA = {
    "name": WAIT,
    "description": "Wait for copies that were still running when fork_task answered. Call it until none is still running.",
    "parameters": {
        "type": "object",
        "properties": {"run_id": {"type": "string", "description": "The run_id fork_task gave."}},
        "required": ["run_id"],
    },
}

READ_SCHEMA = {
    "name": READ,
    "description": (
        "Read a copy's full summary by its summary_id, or an earlier part of this conversation that did not fit in a "
        "copy's briefing. Give exactly one of the two."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "summary_id": {"type": "string", "description": "The summary_id of a copy's summary in this chat."},
            "conversation_part": {"type": "integer", "minimum": 1, "description": "Which earlier part of the conversation, 1 being the oldest."},
        },
    },
}


def register(ctx):
    global _ctx
    _ctx = ctx
    ctx.register_tool(name=FORK, toolset=TOOLSET, schema=FORK_SCHEMA, handler=_fork_task)
    ctx.register_tool(name=WAIT, toolset=TOOLSET, schema=WAIT_SCHEMA, handler=_fork_wait)
    ctx.register_tool(name=READ, toolset=TOOLSET, schema=READ_SCHEMA, handler=_copies_read)
    ctx.register_hook("subagent_start", _on_subagent_start)
    ctx.register_hook("pre_tool_call", _on_pre_tool_call)
