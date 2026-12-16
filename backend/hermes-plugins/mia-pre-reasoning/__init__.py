"""Mia pre-reasoning: the `pre_reasoning` tool and the reminder to use it.

The pre-reasoning engine reads a short structured form (what depends on what,
what conflicts, which limits apply) and returns a trace: root blockers, the
order to unlock them, conflicts and derived assumptions. Only a model can
write that form from a person's message, so the agent writes it and calls the
tool; the trace comes back as the tool result, which Mia never shows in chat.

The engine is the `pre_reasoning` Python package with its own small weights,
run in this process on the CPU. Nothing is sent anywhere and nothing is
written to disk. When the package, torch or safetensors is not installed in
Hermes' Python, the tool's own check fails, so Hermes never offers it to the
model, and there is no reminder: chats work exactly as before. The tool is
still registered then, so the toolset Mia's profiles name always exists.
"""
import importlib.util
import json
import threading

TOOL = "pre_reasoning"
TOOLSET = "mia_pre_reasoning"
REQUIRED_MODULES = ("pre_reasoning", "torch", "safetensors")
MAX_FORM = 8000
MAX_DRAFT = 20000
MAX_TRACE = 12000
MAX_GAPS = 40

FORM_RULES = (
    "One statement per line, at least 5, each name spelled the same way every time:\n"
    "<dependent> depends on <prerequisite>.\n"
    "<entity> conflicts with <entity>.\n"
    "<entity> must be at least <number>.\n"
    "<entity> must be at most <number>.\n"
    "<entity> must be exactly <number>.\n"
    "If <condition> passes, then <consequence> can proceed, otherwise <alternative> must proceed."
)

REMINDER = (
    "Before you answer a request that has steps, dependencies, limits or trade-offs, call the "
    "pre_reasoning tool once with a form that restates only what the request supports. Use the "
    "trace it returns to order your answer: root blockers first, then the unlock sequence, and "
    "name any conflict. Skip it for greetings, small talk and one-step questions. Never show the "
    "form or the trace, and never mention this check, in your reply."
)

SCHEMA = {
    "name": TOOL,
    "description": (
        "Check the structure of a request before answering it. Pass a form that restates only "
        "what the request supports and get back a trace: root blockers, the order to resolve "
        "them, conflicts, requirements and derived assumptions. " + FORM_RULES + " Pass your "
        "draft answer as well to learn which of those items it still leaves out. The result is "
        "for you only: never show it to the user."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "form": {"type": "string", "maxLength": MAX_FORM, "description": "The structured form."},
            "draft": {
                "type": "string",
                "maxLength": MAX_DRAFT,
                "description": "Optional. Your draft answer, to check it against the form.",
            },
        },
        "required": ["form"],
        "additionalProperties": False,
    },
}

_lock = threading.Lock()
# Set when the engine is installed but cannot be loaded (for example a torch
# build for another Python). The reminder stops, so no turn asks for a tool
# that cannot answer.
_broken = False


class _Refused(Exception):
    pass


def engine_available():
    """True when the engine and what it needs can be imported. Looks the
    modules up without importing them, so a chat never pays for torch until
    the tool is actually called."""
    try:
        return all(importlib.util.find_spec(name) is not None for name in REQUIRED_MODULES)
    except Exception:
        return False


def _text(args, key, limit, required):
    value = args.get(key)
    if value is None and not required:
        return ""
    if not isinstance(value, str):
        raise _Refused("%s must be text" % key)
    value = value.strip()
    if required and not value:
        raise _Refused("%s is empty" % key)
    if len(value) > limit:
        raise _Refused("%s is longer than %d characters" % (key, limit))
    return value


def _validate(args):
    if not isinstance(args, dict):
        raise _Refused("expected a form")
    extra = set(args) - {"form", "draft"}
    if extra:
        raise _Refused("only form and draft are accepted")
    return _text(args, "form", MAX_FORM, True), _text(args, "draft", MAX_DRAFT, False)


def _run(form, draft):
    global _broken
    try:
        import pre_reasoning
    except Exception:
        _broken = True
        raise
    with _lock:
        analysis = pre_reasoning.analyze_form(form, device="cpu")
        if not isinstance(analysis, dict) or analysis.get("alarm") or not analysis.get("trace"):
            raise _Refused("the form needs at least 5 valid statements. " + FORM_RULES)
        result = {"ok": True, "trace": str(analysis["trace"])[:MAX_TRACE]}
        if draft:
            check = pre_reasoning.pulse(form, draft, device="cpu")
            gaps = check.get("gaps") if isinstance(check, dict) else None
            result["status"] = "CONTINUE" if gaps else "COMPLETE"
            result["gaps"] = [str(gap)[:300] for gap in (gaps or [])][:MAX_GAPS]
    return result


def _pre_reasoning(args, **_):
    try:
        form, draft = _validate(args)
        return json.dumps(_run(form, draft))
    except _Refused as refusal:
        return json.dumps({"error": str(refusal)})
    except Exception:
        return json.dumps({"error": "pre-reasoning is unavailable; answer without it"})


def _usable():
    return not _broken and engine_available()


def _on_pre_llm_call(**_):
    return {"context": REMINDER} if _usable() else None


def register(ctx):
    ctx.register_tool(name=TOOL, toolset=TOOLSET, schema=SCHEMA, handler=_pre_reasoning, check_fn=_usable)
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
