"""One approved byte string per SDK call. The local provider needs no SDK or socket."""

import json
import logging

from .errors import MentorError
from .investigation_policy import LIMITS, MAX_RESPONSE_BYTES, ResponseError
from .semantic_policy import MODEL, PROVIDER_BASE_URL, PROVIDER_PATH, Withheld, _unique_object
from .semantic_provider import UnapprovedRequest
from .store import dump


class ProviderError(Exception):
    """The configured transport failed before a usable response."""


def live_provider(secret: str | None, model: str = MODEL):
    if not secret:
        return None
    try:
        import httpx2
        import openai
    except ImportError:
        return None
    for name in ("openai", "httpx2", "httpcore2"):
        logging.getLogger(name).setLevel(logging.CRITICAL + 1)
    key_bytes = json.dumps(secret)[1:-1].encode("ascii")

    async def send(body, admit):
        checked = False

        async def check(request):
            nonlocal checked
            if key_bytes in request.content:
                raise UnapprovedRequest("policy:api_key")
            if (
                checked
                or str(request.url) != PROVIDER_BASE_URL + PROVIDER_PATH
                or request.method != "POST"
                or request.content != body
                or len(body) > LIMITS["maxRequestBytes"]
                or json.loads(body)["model"] != model
            ):
                raise UnapprovedRequest
            checked = True
            request.headers.clear()
            request.headers.update(
                {
                    "Host": request.url.host,
                    "Authorization": "Bearer " + secret,
                    "Content-Type": "application/json",
                    "Content-Length": str(len(body)),
                    "Accept": "application/json",
                }
            )
            admit()

        async with httpx2.AsyncClient(
            trust_env=False, follow_redirects=False, timeout=LIMITS["turnSeconds"], event_hooks={"request": [check]}
        ) as http:
            client = openai.AsyncOpenAI(
                api_key=secret,
                base_url=PROVIDER_BASE_URL,
                http_client=http,
                admin_api_key="",
                organization="",
                project="",
                webhook_secret="",
                max_retries=0,
                timeout=LIMITS["turnSeconds"],
            )
            try:
                response = await client.post(PROVIDER_PATH, cast_to=httpx2.Response, content=body)
            except openai.APITimeoutError:
                raise TimeoutError from None
            except openai.APIConnectionError as error:
                if isinstance(error.__cause__, (MentorError, Withheld, UnapprovedRequest)):
                    raise error.__cause__ from None
                raise ProviderError from None
            except openai.APIError:
                raise ProviderError from None
            # Keep JSON types intact for Core's strict envelope and per-field usage checks.
            if key_bytes in response.content:
                raise Withheld("policy_blocked", "policy:api_key")
            try:
                if len(response.content) > MAX_RESPONSE_BYTES:
                    raise ValueError
                return json.loads(response.content, object_pairs_hook=_unique_object)
            except (ValueError, RecursionError):
                raise ResponseError("invalid_envelope") from None

    return send


async def local_provider(body, admit):
    admit()
    request = json.loads(body)
    data = json.loads(request["messages"][1]["content"])
    readings = data["excerpts"]
    refs = [{k: r[k] for k in ("evidenceKey", "side")} for r in readings]
    message = {"role": "assistant"}
    finish = "stop"
    if "tools" in request:
        tools = [json.loads(m["content"]) for m in request["messages"] if m["role"] == "tool"]
        root = next((r for r in data["anchors"] if r["anchor"].startswith("sym_") and r["side"] == "new"), None)
        last = tools[-1] if tools else {}
        neighbors = last.get("neighbors", [])

        def target(rows):
            return next((n for n in rows if n["label"].casefold() in data["question"].casefold()), rows[0])

        call = None
        if not tools and data.get("change"):
            call = "inspect_change", dict(change=data["change"], view="sites")
        elif not tools and root or "sites" in last and not last["sites"] and root:
            call = "traverse_graph", dict(symbol=root["anchor"], kind="call", direction="out")
        elif neighbors:
            call = "inspect_symbol", dict(symbol=target(neighbors)["symbol"], purpose="definition")
        elif sites := last.get("sites"):
            edge = next((site["new"] for site in sites if "new" in site), sites[0].get("old"))
            call = "inspect_symbol", dict(symbol=edge["target"], purpose="definition")
        elif len(tools) > 1 and last.get("anchors") and (prior := tools[-2].get("neighbors")):
            node = target(prior)
            call = "read_evidence", dict(anchor=node["site"], side=node["side"])
        if call:
            name, args = call
            finish = "tool_calls"
            message["tool_calls"] = [
                dict(
                    id="local" + str(len(tools)), type="function",
                    function=dict(name=name, arguments=dump(dict(scopeTag=data["scopeTag"], **args))),
                )
            ]
        else:
            message["content"] = "finish"
    else:
        facts = [
            dict(
                text="已读取该侧的调用位置。" if r["role"] == "boundary" else "已读取该侧的声明。",
                side=r["side"],
                references=[ref],
            )
            for r, ref in zip(readings, refs)
        ]
        binding = dict(refs[-1], role=readings[-1]["role"])
        message["content"] = dump(
            dict(
                scopeTag=data["scopeTag"],
                facts=facts,
                interpretations=[],
                unknowns=["运行时行为待核实。"],
                candidates=[dict(text=facts[-1]["text"], bindings=[binding])],
            )
        )
    return {
        "model": "local",
        "choices": [{"message": message, "finish_reason": finish}],
        "usage": {"prompt_tokens": len(body) // 4, "completion_tokens": 40},
    }
