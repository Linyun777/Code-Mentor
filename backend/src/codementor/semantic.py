import asyncio
import json
import logging
import time
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from threading import Lock
from typing import get_args
from uuid import uuid4

from pydantic import TypeAdapter

from .errors import MentorError
from .knowledge import _repository
from .query import missing
from .semantic_context import Prepared, SemanticContext
from .semantic_policy import (
    API_KEY_ENV, BUDGET, POLICY_HASH, POLICY_VERSION, PREVIEW_SECONDS, PROVIDER, SCHEMA_HASH, SCHEMA_VERSION,
    SELECTION_VERSION, TEMPLATE_HASH, TEMPLATE_VERSION, AISettings, EffectiveSettings, InvalidCard, Withheld,
)
from .semantic_provider import ProviderResult, Transport, deepseek_transport
from .semantic_views import MODEL_NAME, ClaimSubject, FallbackReason, Subject
from .store import dump

SUBJECT = TypeAdapter(Subject)
LOCAL_MESSAGES = {
    "disabled": "语义复核已关闭。可继续使用本机证据。",
    "not_configured": f"请先在「AI 配置」中填写 API Key（或配置 {API_KEY_ENV}），并确认已安装 llm 依赖。",
    "no_change": "本机召回未发现需要重读的变化。",
    "not_in_baseline": "所选基线没有该主张的绑定。",
    "insufficient_evidence": "本机没有足够的可读证据。",
    "policy_blocked": "部分必要内容受外发规则限制。",
    "insufficient_context": "必要证据无法装入外发预算。",
}
FALLBACK_REASONS = frozenset(get_args(FallbackReason))


@dataclass(frozen=True)
class Ticket:
    repo: str
    subject: Subject
    digest: str
    expires: datetime


def _now():
    return datetime.now(UTC)


def _iso(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def quota_remaining(db, now, required, *, limit=None):
    if limit is None:
        return None
    start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    reset = start + timedelta(days=1)
    (used,) = db.execute("""SELECT (SELECT count(*) FROM semantic_runs WHERE started_at>=? AND started_at<?) +
             (SELECT count(*) FROM investigation_events WHERE event='model_sent' AND provider='deepseek'
              AND created_at>=? AND created_at<?)""",
                         (_iso(start), _iso(reset), _iso(start), _iso(reset))).fetchone()
    if limit - used < required:
        raise MentorError("SEMANTIC_QUOTA_EXCEEDED", "The daily semantic request limit has been reached",
                          429, details={"used": used, "limit": limit, "resetsAt": _iso(reset)})
    return limit - used


def _expired():
    return MentorError("PREVIEW_EXPIRED", "The preview expired. Preview again before sending")


def _changed():
    return MentorError("CONTEXT_CHANGED", "The displayed evidence changed. Preview again")


def _conflict():
    return MentorError("REQUEST_ID_CONFLICT", "This preview was issued for a different context")


def _engaged():
    return MentorError("SEMANTIC_IN_PROGRESS", "Another semantic request is in progress", 429,
                       details={"used": 1, "limit": BUDGET.maxConcurrent, "resetsAt": None})


def _count_tokens(value):
    return value if type(value) is int and 0 <= value <= 2**63 - 1 else None


def _trace(prepared, budget):
    return {
        "provider": PROVIDER, "model": prepared.model, "responseModel": None,
        "templateVersion": TEMPLATE_VERSION, "templateHash": TEMPLATE_HASH,
        "policyVersion": POLICY_VERSION, "policyHash": POLICY_HASH, "selectionVersion": SELECTION_VERSION,
        "schemaVersion": SCHEMA_VERSION, "schemaHash": SCHEMA_HASH,
        "budget": budget.model_dump(), "requestBytes": len(prepared.body), "durationMs": None,
        "usage": {"inputTokens": None, "outputTokens": None}, "validationDetail": None,
    }


def _accepted(row, status):
    return {"runId": row["id"], "status": status}


def _replay(db, repo, consent):
    row = db.execute("SELECT * FROM semantic_runs WHERE repo_id=? AND preview_id=?",
                     (repo, consent.previewId)).fetchone()
    if row is None:
        row = db.execute("""
            SELECT * FROM semantic_runs WHERE repo_id=? AND replayed_previews <> '[]'
              AND EXISTS (SELECT 1 FROM json_each(replayed_previews) WHERE value=?)
        """, (repo, consent.previewId)).fetchone()
    if row and row["context_digest"] != consent.contextDigest:
        raise _conflict()
    return row


def _same_context(db, repo, digest):
    return db.execute("""
        SELECT * FROM semantic_runs WHERE repo_id=? AND context_digest=? AND state IN ('running', 'ready')
        ORDER BY seq DESC LIMIT 1
    """, (repo, digest)).fetchone()


def _interrupt(db, now):
    db.execute("""
        UPDATE semantic_runs SET state='fallback', fallback_reason='interrupted', finished_at=?
        WHERE state='running'
    """, (_iso(now),))


def _status(row, head, requested_base, base, digest, item):
    if (row["policy_hash"], row["head"], row["requested_base"], row["base"], row["display_digest"]) != (
        POLICY_HASH, head, requested_base, base, digest,
    ):
        return "superseded"
    if item is not None and (row["claim_id"], row["claim_version_id"], row["current_version_id"]) != (
        item["claimId"], item["claimVersionId"], item["currentVersionId"],
    ):
        return "superseded"
    return row["state"]


def _display_status(row, display):
    if display is None:
        return "superseded"
    requested_base = display.subject.base if isinstance(display.subject, ClaimSubject) else None
    return _status(row, display.head, requested_base, display.base, display.digest, display.item)


class Semantics:
    def __init__(self, store, knowledge, comparisons, *, enabled=False, transport: Transport | None = None,
                 ai_settings: AISettings | None = None, daily_limit: int | None = None):
        self.store = store
        self.context = SemanticContext(store, knowledge, comparisons)
        self.transport = transport
        self.ai_settings = ai_settings or AISettings(store, enable_semantic=enabled)
        self.budget = BUDGET.model_copy(update={"dailyLimit": daily_limit})
        self._tickets: dict[str, Ticket] = {}
        self._ticket_lock = Lock()
        self._stopping = False
        self._tasks: set[asyncio.Task] = set()
        self._outbound: asyncio.Task | None = None

    def recover(self):
        with self.store.semantic_lock() as acquired:
            if acquired:
                with self.store.connect(write=True) as db:
                    _interrupt(db, _now())

    def stop(self):
        self._stopping = True
        if self._outbound is not None:
            self._outbound.cancel()

    async def close(self):
        self.stop()
        if self._tasks:
            await asyncio.gather(*self._tasks)

    def _current(self, repo, subject):
        try:
            return self.context.display(repo, subject)
        except Withheld:
            return None
        except MentorError as error:
            if error.status == 404:
                return None
            raise

    def _row_status(self, row, subject=None):
        if row["state"] == "superseded" or row["policy_hash"] != POLICY_HASH:
            return "superseded"
        subject = subject or SUBJECT.validate_json(row["subject"])
        return _display_status(row, self._current(row["repo_id"], subject))

    def _prepare(self, repo, subject, settings: EffectiveSettings) -> Prepared:
        display = self.context.display(repo, subject)
        if isinstance(subject, ClaimSubject) and (
            display.digest != subject.displayDigest or display.item["claimVersionId"] != subject.claimVersionId
        ):
            raise _changed()
        return self.context.prepare(repo, display, model=settings.model, api_key=settings.api_key)

    def preview(self, repo, subject):
        with self.store.connect() as db:
            _repository(db, repo)
        settings = self.ai_settings.read()
        result = {
            "subject": subject, "disposition": "local_only", "reason": None, "message": None,
            "previewId": None, "expiresAt": None, "contextDigest": None, "outbound": None,
            "citations": [], "omittedCount": 0, "provider": PROVIDER, "model": settings.model,
            "budget": self.budget, "existingRunId": None, "validationDetail": None,
        }
        try:
            if not settings.semantic_enabled:
                raise Withheld("disabled")
            if self.transport is None and not settings.can_send:
                raise Withheld("not_configured")
            prepared = self._prepare(repo, subject, settings)
        except Withheld as error:
            reason = str(error)
            return {**result, "reason": reason, "message": LOCAL_MESSAGES[reason], "validationDetail": error.detail}
        now = _now()
        expires = now + timedelta(seconds=PREVIEW_SECONDS)
        ident = uuid4().hex
        with self._ticket_lock:
            self._tickets = {key: ticket for key, ticket in self._tickets.items() if ticket.expires > now}
            self._tickets[ident] = Ticket(repo, subject, prepared.digest, expires)
        with self.store.connect() as db:
            existing = _same_context(db, repo, prepared.digest)
        active = existing and _display_status(existing, prepared.display) in ("ready", "running")
        return {**result, "disposition": "ready", "previewId": ident, "expiresAt": _iso(expires),
                "contextDigest": prepared.digest, "outbound": {"bodyText": prepared.body.decode(),
                                                             "byteLength": len(prepared.body)},
                "citations": prepared.citations, "omittedCount": prepared.omitted,
                "existingRunId": existing["id"] if active else None}

    def _check_consent(self, repo, consent):
        with self.store.connect() as db:
            previous = _replay(db, repo, consent)
        if previous:
            return _accepted(previous, self._row_status(previous)), None, None, None
        with self._ticket_lock:
            ticket = self._tickets.get(consent.previewId)
        if ticket is None or ticket.repo != repo:
            raise _expired()
        if ticket.digest != consent.contextDigest:
            raise _conflict()
        if ticket.expires <= _now():
            raise _expired()
        settings = self.ai_settings.read()
        if not settings.semantic_enabled or (self.transport is None and not settings.can_send):
            raise _changed()
        try:
            prepared = self._prepare(repo, ticket.subject, settings)
        except Withheld:
            raise _changed() from None
        except MentorError as error:
            if error.status == 404:
                raise _changed() from None
            raise
        if prepared.digest != ticket.digest:
            raise _changed()
        transport = self.transport or deepseek_transport(settings.api_key, settings.model)
        return None, ticket, prepared, transport

    def _reserve(self, repo, consent, ticket, prepared):
        display = prepared.display
        with ExitStack() as lease:
            with self.store.connect(write=True) as db:
                if previous := _replay(db, repo, consent):
                    status = (_display_status(previous, display) if self.context.unchanged(db, repo, display)
                              else "superseded")
                    return _accepted(previous, status), None
                now = _now()
                if ticket.expires <= now:
                    raise _expired()
                if not self.context.unchanged(db, repo, display):
                    raise _changed()
                existing = _same_context(db, repo, ticket.digest)
                if existing and _display_status(existing, display) in ("running", "ready"):
                    db.execute("""
                        UPDATE semantic_runs SET replayed_previews=json_insert(replayed_previews, '$[#]', ?)
                        WHERE id=?
                    """, (consent.previewId, existing["id"]))
                    return _accepted(existing, existing["state"]), None
                if not lease.enter_context(self.store.semantic_lock()):
                    raise _engaged()
                quota_remaining(db, now, 1, limit=self.budget.dailyLimit)
                _interrupt(db, now)
                subject, item = display.subject, display.item
                ident = uuid4().hex
                db.execute("""
                    INSERT INTO semantic_runs
                      (id, repo_id, preview_id, subject, claim_id, claim_version_id, current_version_id,
                       requested_base, base, head, display_digest, context_digest, policy_hash, started_at, state, trace)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
                """, (ident, repo, consent.previewId, subject.model_dump_json(),
                      subject.claimId if item is not None else None,
                      subject.claimVersionId if item is not None else None,
                      item["currentVersionId"] if item is not None else None,
                      subject.base if item is not None else None, display.base, display.head,
                      display.digest, ticket.digest, POLICY_HASH, _iso(now), dump(_trace(prepared, self.budget))))
            return {"runId": ident, "status": "running"}, lease.pop_all()

    async def confirm(self, repo, consent):
        previous, ticket, prepared, transport = await asyncio.to_thread(self._check_consent, repo, consent)
        if previous is not None:
            return 200, previous
        if self._stopping or transport is None:
            raise MentorError("SEMANTIC_UNAVAILABLE", "The semantic service is unavailable", 503)
        result, lease = self._reserve(repo, consent, ticket, prepared)
        if lease is None:
            return 200, result
        task = asyncio.create_task(self._run(repo, result["runId"], prepared, lease, transport))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return 202, result

    async def _receive(self, body, transport):
        try:
            async with asyncio.timeout(BUDGET.timeoutSeconds):
                return await transport(body)
        except TimeoutError:
            return ProviderResult(reason="timeout")

    async def _run(self, repo, run_id, prepared, lease, transport):
        start = time.monotonic()
        with lease:
            try:
                result = ProviderResult(reason="interrupted")
                if not self._stopping:
                    self._outbound = asyncio.create_task(self._receive(prepared.body, transport))
                    try:
                        result = await self._outbound
                    except asyncio.CancelledError:
                        if not self._stopping:
                            raise
                    finally:
                        self._outbound = None
                card, citations = None, None
                reason, detail = result.reason, result.detail
                if reason is not None and reason not in FALLBACK_REASONS:
                    reason, detail = "provider_error", None
                if reason is None:
                    try:
                        if type(result.output_tokens) is int and result.output_tokens > BUDGET.maxOutputTokens:
                            raise InvalidCard("invalid_output", "budget:output_tokens_exceeded")
                        card, citations = prepared.card(result.text)
                    except InvalidCard as error:
                        reason, detail = error.reason, error.detail
            except Exception:
                result = ProviderResult(reason="provider_error")
                card, citations, reason, detail = None, None, result.reason, None
            duration = round((time.monotonic() - start) * 1000)
            try:
                await asyncio.to_thread(
                    self._finish, repo, run_id, prepared, result, card, citations, reason, duration, detail,
                )
            except Exception:
                logging.getLogger(__name__).error("A semantic run could not be finalized")

    def _finish(self, repo, run_id, prepared, result, card, citations, reason, duration, detail):
        with self.store.connect() as db:
            row = db.execute("SELECT * FROM semantic_runs WHERE id=? AND state='running'", (run_id,)).fetchone()
        if row is None:
            return
        current = self._current(repo, prepared.display.subject)
        secret = prepared.disclosure.api_key
        response_model = result.model if (
            isinstance(result.model, str) and MODEL_NAME.fullmatch(result.model) and (not secret or secret not in result.model)
        ) else None
        trace = json.loads(row["trace"])
        trace.update(responseModel=response_model, durationMs=duration,
                     usage={"inputTokens": _count_tokens(result.input_tokens),
                            "outputTokens": _count_tokens(result.output_tokens)})
        state = "fallback" if reason else "ready"
        with self.store.connect(write=True) as db:
            if _display_status(row, current) == "superseded" or not self.context.unchanged(db, repo, current):
                state, card, citations, reason = "superseded", None, None, None
            trace["validationDetail"] = detail if state == "fallback" else None
            db.execute("""
                UPDATE semantic_runs SET state=?, card=?, citations=?, fallback_reason=?, trace=?, finished_at=?
                WHERE id=? AND state='running'
            """, (state, dump(card) if card is not None else None, dump(citations) if citations is not None else None,
                  reason, dump(trace), _iso(_now()), run_id))

    def detail(self, repo, ident):
        with self.store.connect() as db:
            row = db.execute("SELECT * FROM semantic_runs WHERE repo_id=? AND id=?", (repo, ident)).fetchone()
        if row is None:
            raise missing("Semantic run")
        subject = SUBJECT.validate_json(row["subject"])
        status = self._row_status(row, subject)
        return {**_accepted(row, status), "subject": subject, "contextDigest": row["context_digest"],
                "card": json.loads(row["card"]) if status == "ready" else None,
                "citations": json.loads(row["citations"]) if status == "ready" else [],
                "fallbackReason": row["fallback_reason"] if status == "fallback" else None,
                "trace": {**json.loads(row["trace"]), "startedAt": row["started_at"], "finishedAt": row["finished_at"]}}

    def add_to_recall(self, repo, head, base, recall):
        items = {item["claimId"]: item for item in recall["items"]}
        if not items:
            return recall
        for item in items.values():
            item["semantic"] = None
        with self.store.connect() as db:
            rows = db.execute("""
                SELECT id, claim_id, claim_version_id, current_version_id, requested_base, base, head, display_digest,
                       context_digest, policy_hash, state, fallback_reason,
                       json_extract(card, '$.suggestedPriority') AS suggested,
                       json_extract(card, '$.effectivePriority') AS effective
                FROM semantic_runs WHERE repo_id=? AND head=? AND requested_base IS ?
                    AND claim_id IN (SELECT value FROM json_each(?))
                ORDER BY seq DESC
            """, (repo, head, base, dump(list(items))))
            for row in rows:
                item = items[row["claim_id"]]
                existing = item["semantic"]
                if existing and existing["status"] != "superseded":
                    continue
                status = _status(row, head, base, item["baselineSnapshotId"], item["displayDigest"], item)
                if existing and status == "superseded":
                    continue
                item["semantic"] = {
                    **_accepted(row, status), "contextDigest": row["context_digest"],
                    "suggestedPriority": row["suggested"] if status == "ready" else None,
                    "effectivePriority": row["effective"] if status == "ready" else None,
                    "fallbackReason": row["fallback_reason"] if status == "fallback" else None,
                }
        return recall
