import json
import logging
from dataclasses import dataclass
from typing import Awaitable, Callable

from .semantic_policy import BUDGET, MODEL, PROVIDER_BASE_URL, PROVIDER_PATH
from .semantic_views import FallbackReason


@dataclass(frozen=True)
class ProviderResult:
    text: str | None = None
    reason: FallbackReason | None = None
    model: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    detail: str | None = None


Transport = Callable[[bytes], Awaitable[ProviderResult]]


class UnapprovedRequest(Exception):
    """A provider exchange failed its request or credential checks."""

    def __init__(self, detail: str = "policy:unapproved_request"):
        super().__init__(detail)
        self.detail = detail


def _result(response):
    usage = getattr(response, "usage", None)
    trace = {
        "model": getattr(response, "model", None),
        "input_tokens": getattr(usage, "prompt_tokens", None),
        "output_tokens": getattr(usage, "completion_tokens", None),
    }
    choices = getattr(response, "choices", None) or ()
    count = len(choices)
    if count != 1:
        return ProviderResult(reason="invalid_output", detail=f"provider:choices_count={count}", **trace)
    choice = choices[0]
    message = getattr(choice, "message", None)
    finish = getattr(choice, "finish_reason", None)
    if finish == "content_filter" or getattr(message, "refusal", None):
        return ProviderResult(reason="refused", **trace)
    if finish in ("length", "insufficient_system_resource", "aborted"):
        return ProviderResult(reason="incomplete", **trace)
    if finish != "stop":
        code = finish if finish in ("tool_calls", "function_call") else "unexpected"
        return ProviderResult(reason="invalid_output", detail=f"provider:finish_reason={code}", **trace)
    if getattr(message, "role", None) != "assistant":
        return ProviderResult(reason="invalid_output", detail="provider:non_assistant_role", **trace)
    if any(getattr(message, name, None) for name in ("tool_calls", "function_call", "server_tool_calls")):
        return ProviderResult(reason="invalid_output", detail="provider:tool_calls_present", **trace)
    text = getattr(message, "content", None)
    if not isinstance(text, str) or not text.strip():
        return ProviderResult(reason="invalid_output", detail="provider:empty_content", **trace)
    return ProviderResult(text=text, **trace)


def deepseek_transport(api_key: str | None, model: str = MODEL) -> Transport | None:
    if not api_key:
        return None
    try:
        import httpx2
        import openai
    except ImportError:
        return None

    for name in ("openai", "httpx2", "httpcore2"):
        logging.getLogger(name).setLevel(logging.CRITICAL + 1)
    key_bytes = json.dumps(api_key)[1:-1].encode("ascii")

    async def send(body: bytes):
        checked = False

        async def check(request):
            nonlocal checked
            if key_bytes in request.content:
                raise UnapprovedRequest("policy:api_key")
            if (checked or request.method != "POST" or str(request.url) != PROVIDER_BASE_URL + PROVIDER_PATH
                    or request.content != body or len(body) > BUDGET.maxRequestBytes
                    or json.loads(body)["model"] != model):
                raise UnapprovedRequest
            checked = True
            # Construct the header boundary explicitly. The SDK can otherwise
            # import generic headers and organization/project settings from env.
            request.headers.clear()
            request.headers.update({
                "Host": request.url.host,
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "Accept": "application/json",
            })

        async def check_response(response):
            if key_bytes in await response.aread():
                raise UnapprovedRequest("policy:api_key")

        try:
            async with httpx2.AsyncClient(
                trust_env=False, follow_redirects=False, timeout=BUDGET.timeoutSeconds,
                event_hooks={"request": [check], "response": [check_response]},
            ) as http:
                client = openai.AsyncOpenAI(
                    api_key=api_key, base_url=PROVIDER_BASE_URL, http_client=http,
                    admin_api_key="", organization="", project="", webhook_secret="",
                    max_retries=0, timeout=BUDGET.timeoutSeconds,
                )
                response = await client.chat.completions.create(**json.loads(body))
            result = _result(response)
            if any(api_key in value for value in (result.text, result.model) if isinstance(value, str)):
                return ProviderResult(reason="policy_blocked", detail="policy:api_key")
            return result
        except UnapprovedRequest as error:
            return ProviderResult(reason="policy_blocked", detail=error.detail)
        except openai.APITimeoutError:
            return ProviderResult(reason="timeout")
        except openai.APIStatusError as error:
            reason = {401: "provider_auth", 403: "provider_auth", 429: "rate_limited"}.get(
                error.status_code, "provider_error",
            )
            return ProviderResult(reason=reason)
        except openai.APIConnectionError as error:
            cause = error.__cause__
            if isinstance(cause, UnapprovedRequest):
                return ProviderResult(reason="policy_blocked", detail=cause.detail)
            return ProviderResult(reason="provider_error")

    return send
