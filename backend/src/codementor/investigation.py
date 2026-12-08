import asyncio
import json
import re
import time
from contextlib import ExitStack
from datetime import timedelta
from threading import Lock
from uuid import uuid4

from fastapi import APIRouter, Header, Response
from fastapi.responses import StreamingResponse

from .errors import MentorError
from .investigation_candidates import project
from .investigation_policy import (
    FROZEN_CONTRACT,
    HISTORICAL_REPORT_POLICIES,
    POLICY_HASH,
    POLICY_VERSION,
    REPORT_VERSION,
    SCHEMA_HASH,
    TEMPLATE_HASH,
    TEMPLATE_VERSION,
    TOOL_REFERENCES,
    TOOLS,
    WIRE_SCHEMA_HASH,
    WIRE_VERSION,
    Empty,
    Preview,
    ResponseError,
    Start,
    decode,
    encode,
    limits_for,
)
from .investigation_provider import ProviderError, live_provider, local_provider
from .investigation_store import allocate_scope_tag, current, event, finish
from .investigation_tools import Gateway, disclosure_for, scope_for
from .query import missing
from .resources import graph_memory_high
from .semantic import _iso, _now, quota_remaining
from .semantic_policy import MODEL, AISettings, EffectiveSettings, Withheld
from .semantic_provider import UnapprovedRequest
from .store import dump, key


def check_graph_memory():
    if graph_memory_high():
        raise MentorError("INVESTIGATION_MEMORY_LIMIT", "Current memory limits further graph work", 429)


def fit_request(context, history, limits, usage, *, final, correction=None, model=MODEL):
    """Fit a serialized request, reserving a no-history final when exploring."""
    reserve = 0 if final else len(encode(context, [], True, limits, model=model))
    if reserve > limits["maxRequestBytes"]:
        return None
    outputs = limits["finalMaxOutputTokens"] if final else (
        limits["exploreMaxOutputTokens"] + limits["finalMaxOutputTokens"]
    )
    used = usage["inputTokens"] + usage["outputTokens"]
    for skip in range(len(history) + 1):
        tail = history[skip:]
        body = encode(
            context, [m for exchange, _ in tail for m in exchange], final, limits, correction=correction, model=model,
        )
        if (
            len(body) <= limits["maxRequestBytes"]
            and usage["requestBytes"] + len(body) + reserve <= limits["maxTotalBytes"]
            and used + (len(body) + 2) // 3 + outputs + (reserve + 2) // 3 <= limits["tokenStop"]
        ):
            return body, tail
    return None


def evaluation_day(now, expected):
    if expected is not None and now.date() != expected:
        raise MentorError("INVESTIGATION_EVALUATION_DAY", "Evaluation must stay within one UTC day")


class Investigations:
    def __init__(self, context, *, enabled=False, allowlist=None, transport=None,
                 ai_settings: AISettings | None = None, daily_limit: int | None = None):
        self.context, self.store = context, context.store
        self.public = None
        if allowlist is not None:
            rows = json.loads(allowlist.read_text(encoding="utf-8"))
            self.public = frozenset((r["repoId"], r["snapshotId"], r["fingerprint"]) for r in rows)
        self.ai_settings = ai_settings or AISettings(self.store, enable_investigations=enabled)
        self.daily_limit = daily_limit
        self.uses_stub = transport is not None
        self.local = transport or local_provider
        self.tickets, self.tasks, self.inflight = {}, {}, {}
        self.heavy = Lock()

    def recover(self):
        with self.store.connect() as db:
            runs = db.execute("SELECT id FROM investigation_runs WHERE state='running'").fetchall()
        for (run,) in runs:
            with self.store.lock(run, remove=False) as abandoned:
                if abandoned:
                    with self.store.connect(write=True) as db:
                        finish(db, run, "interrupted", "interrupted", diagnostic="interrupted")

    async def close(self):
        for run in list(self.tasks):
            with self.store.connect(write=True) as db:
                finish(db, run, "interrupted", "interrupted", diagnostic="interrupted")
            if task := self.inflight.get(run):
                task.cancel()
        await asyncio.gather(*list(self.tasks.values()), return_exceptions=True)

    def _route(self, settings: EffectiveSettings, repo, scope):
        if (
            not self.uses_stub and settings.investigations_enabled and settings.can_send
            and (self.public is None or all((repo, s, f) in self.public for s, f in scope["fingerprints"].items()))
        ):
            return "deepseek", settings.model
        return "local", "local"

    def preview(self, repo, body):
        settings = self.ai_settings.read()
        with self.heavy:
            if body.mode != "explore":
                check_graph_memory()
            scope, roots, facts, reason, disclosure = scope_for(self.context, repo, body, api_key=settings.api_key)
        provider, model = self._route(settings, repo, scope)
        scope.update(
            provider=provider,
            tools=list(TOOLS),
            limits=limits_for(body.maxTurns, daily_limit=self.daily_limit),
            templateVersion=TEMPLATE_VERSION,
            reportVersion=REPORT_VERSION,
            policyVersion=POLICY_VERSION,
            wireVersion=WIRE_VERSION,
            templateHash=TEMPLATE_HASH,
            schemaHash=SCHEMA_HASH,
            wireSchemaHash=WIRE_SCHEMA_HASH,
            model=model,
            categories=["question", "symbol_labels", "bounded_excerpts", "tool_history"],
        )
        ident, digest, now = uuid4().hex, key(scope), _now()
        expires = now + timedelta(minutes=10)
        # Run in the API thread pool. Each ticket is independent and expires before use.
        for old, ticket in list(self.tickets.items()):
            if ticket[0] <= now:
                self.tickets.pop(old, None)
        self.tickets[ident] = (expires, repo, digest, scope, roots, facts, reason, disclosure, body.question)
        return {
            **scope,
            "question": body.question,
            "previewId": ident,
            "scopeDigest": digest,
            "expiresAt": _iso(expires),
            "localOnlyReason": reason or ("local_only" if provider == "local" else None),
            "historyMetered": True,
        }

    def start(self, repo, body, *, baseline=False, quota_day=None):
        with ExitStack() as lease:
            with self.store.connect(write=True) as db:
                row = db.execute(
                    """SELECT * FROM investigation_runs WHERE repo_id=? AND
                    (request_id=? OR preview_id=?)""",
                    (repo, body.requestId, body.previewId),
                ).fetchone()
                if row:
                    if (row["request_id"], row["preview_id"], row["scope_digest"]) != (
                        body.requestId,
                        body.previewId,
                        body.scopeDigest,
                    ):
                        raise MentorError("INVESTIGATION_CONFLICT", "Confirmation was already bound")
                    return row["id"], row["state"], 200
                ticket = self.tickets.get(body.previewId)
                if not ticket or ticket[0] <= _now() or ticket[1:3] != (repo, body.scopeDigest):
                    raise MentorError("INVESTIGATION_PREVIEW_EXPIRED", "Preview again")
                scope = ticket[3]
                if not current(db, repo, scope):
                    raise MentorError("SUPERSEDED", "The subject changed")
                settings = self.ai_settings.read()
                provider, model = self._route(settings, repo, scope)
                if (provider, model) != (scope["provider"], scope["model"]):
                    raise MentorError("CONTEXT_CHANGED", "The AI settings changed. Preview again")
                transport = live_provider(settings.api_key, model) if provider == "deepseek" else self.local
                if transport is None:
                    raise MentorError("INVESTIGATION_UNAVAILABLE", "The configured provider is unavailable", 503)
                disclosure = ticket[7]
                if disclosure.api_key != settings.api_key:
                    disclosure = disclosure_for(db, repo, scope["base"], scope["head"], api_key=settings.api_key)
                    if disclosure.blocked(ticket[8]):
                        raise MentorError("CONTEXT_CHANGED", "The AI settings changed. Preview again")
                if not lease.enter_context(self.store.semantic_lock()):
                    raise MentorError(
                        "INVESTIGATION_BUSY", "Another investigation or semantic request is active", 429
                    )
                now = _now()
                evaluation_day(now, quota_day)
                remaining = quota_remaining(db, now, 1 if baseline else 2, limit=self.daily_limit)
                turns = 1 if baseline else scope["limits"]["maxTurns"]
                if remaining is not None:
                    turns = min(turns, remaining)
                scope_tag, tag_digest = allocate_scope_tag(db, disclosure)
                run = uuid4().hex
                if not lease.enter_context(self.store.lock(run, remove=False)):
                    raise MentorError("INVESTIGATION_BUSY", "Could not reserve the run", 429)
                db.execute(
                    """INSERT INTO investigation_runs(id,repo_id,base,head,request_id,preview_id,
                    scope_digest,scope,policy_hash,started_at,state) VALUES(?,?,?,?,?,?,?,?,?,?,'running')""",
                    (
                        run,
                        repo,
                        scope["base"],
                        scope["head"],
                        body.requestId,
                        body.previewId,
                        body.scopeDigest,
                        dump({**scope, "contract": FROZEN_CONTRACT, "scopeTagDigest": tag_digest}),
                        POLICY_HASH,
                        _iso(now),
                    ),
                )
                event(db, run, "started")
            self.tickets.pop(body.previewId, None)
            self.tasks[run] = asyncio.create_task(
                self.work(run, ticket, scope_tag, turns, lease.pop_all(), transport, disclosure, baseline, quota_day)
            )
            return run, "running", 202

    def detail(self, repo, run):
        with self.store.connect() as db:
            db.execute("BEGIN")
            row = db.execute("SELECT * FROM investigation_runs WHERE repo_id=? AND id=?", (repo, run)).fetchone()
            if not row:
                raise missing("Investigation")
            scope = json.loads(row["scope"])
            scope.pop("contract", None)
            scope.pop("scopeTagDigest", None)
            status = row["state"] if current(db, repo, scope) else "superseded"
            historical = (
                row["policy_hash"] == scope["policyHash"]
                and row["policy_hash"] in HISTORICAL_REPORT_POLICIES
                and row["state"] == "ready"
            )
            citations = {}
            anchors = scope.get("anchors", [])

            def cite(ref, fact, delivered=None):
                citation = citations.setdefault(
                    fact,
                    {
                        "factId": fact,
                        "factText": "源码证据",
                        "base": row["base"],
                        "head": row["head"],
                        "changeId": scope.get("changeId"),
                        "impactAvailable": scope.get("impactAvailable", False),
                        "old": None,
                        "new": None,
                    },
                )
                citation[ref["side"]] = {**ref, "deliveredTurn": delivered}

            for e in db.execute("SELECT * FROM investigation_evidence WHERE run_id=? ORDER BY alias", (run,)):
                ref = json.loads(e["ref"])
                fact = next(
                    (
                        a["factId"]
                        for a in anchors
                        if (a["side"], a["evidenceId"]) == (ref["side"], ref["evidenceId"])
                    ),
                    e["alias"],
                )
                cite(ref, fact, e["delivered_turn"])
            for a in anchors:
                if a["availability"] == "blocked" or (
                    row["reason"] == "insufficient_evidence" and not citations.get(a["factId"], {}).get(a["side"])
                ):
                    cite({**a, "evidenceKey": None, "excerptRange": None, "availability": "blocked"}, a["factId"])
            evidence = list(citations.values())
            seq = db.execute("SELECT max(seq) FROM investigation_events WHERE run_id=?", (run,)).fetchone()[0]
            terminal = db.execute(
                "SELECT data FROM investigation_events WHERE run_id=? AND event='terminal'", (run,)
            ).fetchone()
            return dict(
                runId=run,
                status=status,
                reason=row["reason"],
                diagnosticCode=json.loads(terminal["data"]).get("diagnosticCode") if terminal else None,
                scope=scope,
                usage=json.loads(row["usage"]),
                eventCursor=seq,
                evidence=evidence,
                report=json.loads(row["report"]) if row["report"] and (status != "superseded" or historical) else None,
            )

    def cancel(self, repo, run):
        with self.store.connect(write=True) as db:
            if not db.execute("SELECT 1 FROM investigation_runs WHERE id=? AND repo_id=?", (run, repo)).fetchone():
                raise missing("Investigation")
            finish(db, run, "cancelled", "cancelled", diagnostic="cancelled")
        if task := self.inflight.get(run):
            task.cancel()
        return self.detail(repo, run)

    async def dispatch(self, gw, transport, turn, phase, body, usage, remaining, correction_step, active, quota_day):
        run, final = gw.run, phase == "final"
        provider = gw.scope["provider"]
        admitted = False

        def admit():
            nonlocal admitted
            if admitted or self.inflight.get(run) is not task or gw.step != turn:
                raise Withheld("policy_blocked", "policy:dispatch_state")
            counts = {"calls": usage["calls"] + 1, "requestBytes": usage["requestBytes"] + len(body)}
            with self.store.connect(write=True) as db:
                active(db)
                now = _now()
                evaluation_day(now, quota_day)
                if provider == "deepseek":
                    settings = self.ai_settings.read()
                    if (not settings.investigations_enabled or not settings.can_send
                            or (settings.api_key, settings.model) != (gw.disclosure.api_key, gw.scope["model"])):
                        raise Withheld("policy_blocked", "policy:provider_settings")
                    quota_remaining(db, now, 1 if final else 2, limit=self.daily_limit)
                correction = {"correctionUsed": True, "correctionStep": correction_step} if correction_step else {}
                event(
                    db, run, "model_sent", step=turn, phase=phase, provider=provider, now=now,
                    usage={"requestBytes": len(body)}, **correction,
                )
                pending = {**counts, "inputTokens": None, "outputTokens": None}
                db.execute("UPDATE investigation_runs SET usage=? WHERE id=?", (dump(pending), run))
            usage.update(counts)
            admitted = True

        async def send():
            try:
                return await transport(body, admit)
            except (TimeoutError, ResponseError, Withheld, MentorError, UnapprovedRequest):
                raise
            except Exception:
                raise ProviderError from None

        task = asyncio.create_task(send())
        self.inflight[run] = task
        # A transport that suppresses cancellation cannot turn a late reply into a successful timeout.
        result = await asyncio.wait_for(asyncio.shield(task), timeout=remaining)
        if self.inflight.get(run) is not task or gw.step != turn or not admitted:
            raise Withheld("policy_blocked", "policy:dispatch_state")
        self.inflight.pop(run, None)
        return result

    async def work(self, run, ticket, scope_tag, turns, lease, transport, disclosure, baseline=False, quota_day=None):
        _, repo, _, scope, roots, facts, reason, _, question = ticket
        limits = scope["limits"]
        model = scope["model"] if scope["provider"] == "deepseek" else MODEL
        gw = Gateway(self.context, repo, run, scope, disclosure, scope_tag)
        deadline = time.monotonic() + limits["runSeconds"]
        explore_turns = min(limits["maxTools"], turns - 1)
        seen, history, last = set(), [], None
        usage = dict(calls=0, requestBytes=0, inputTokens=0, outputTokens=0)
        state, report, diagnostic = "partial", None, None
        turn, phase = 0, None

        def expire():
            with self.store.connect(write=True) as db:
                finish(db, run, "partial", "timeout", diagnostic="timeout", step=turn, phase=phase)
            if pending := self.inflight.get(run):
                pending.cancel()

        watchdog = asyncio.get_running_loop().call_later(limits["runSeconds"], expire)

        def active(db):
            gw.require_running(db)
            if time.monotonic() >= deadline:
                raise Withheld("timeout")
            if not current(db, repo, scope):
                raise Withheld("superseded")

        def read_initial():
            with self.heavy:
                gw.seeds = []
                gw.claim = facts
                for side, kind, ident, role, _ in roots:
                    name = gw.handle("sym" if kind == "symbol" else "site", side, ident, role, 0)
                    reading = gw.read(name, side)
                    gw.seeds.append(dict(
                        anchor=name, side=side, evidenceKey=reading["evidenceKey"], readState="already_read",
                    ))
                check_graph_memory()
                navigation = gw.seed_neighbors()
                seed_symbols = {(side, ident) for side, kind, ident, _, _ in roots if kind == "symbol"}
                if baseline:
                    gw.read_one_hop()
                return navigation, seed_symbols

        def tool(name, args):
            with self.heavy:
                if name in ("search_symbols", "traverse_graph", "inspect_change", "inspect_symbol"):
                    check_graph_memory()
                return gw.execute(name, args)

        def authorize(name, args, handles):
            with self.heavy:
                if name == "inspect_change" and args.get("view") == "impact":
                    check_graph_memory()
                gw.preflight(name, args, handles)

        try:
            if reason:
                raise Withheld(reason)
            navigation, seed_symbols = await asyncio.to_thread(read_initial)
            if not gw.entries:
                raise Withheld("insufficient_evidence")

            final, correction, correction_step, correction_used = False, None, None, False
            for turn in range(1, turns + 1):
                gw.step = turn
                final = final or turn > explore_turns
                read_symbols = seed_symbols if turn == 1 else {
                    (ref["side"], ref["anchorId"])
                    for ref, _, _ in gw.entries.values() if ref["anchorKind"] == "symbol"
                }
                context = dict(
                    scopeTag=scope_tag,
                    question=question,
                    mode=scope["mode"],
                    anchors=gw.seeds,
                    neighbors=[
                        dict(row, readState="already_read" if gw.handles[row["symbol"]][1:3] in read_symbols else "unread")
                        for row in navigation
                    ],
                    excerpts=[
                        dict(evidenceKey=alias, text=text, side=ref["side"], role=ref["role"])
                        for alias, (ref, text, _) in gw.entries.items()
                    ],
                )
                sub = scope["modeSubject"]
                if sub.get("claimId"):
                    context.update(claim=gw.handle("claim", "new", sub["claimId"], "", 0), **facts)
                if scope.get("changeId"):
                    context["change"] = gw.handle("chg", "new", scope["changeId"], "", 0)

                planned = None if final else fit_request(
                    context, history, limits, usage, final=False, correction=correction, model=model,
                )
                if planned is None:
                    final = True
                    planned = fit_request(context, history, limits, usage, final=True, model=model)
                phase = "final" if final else "explore"
                if planned is None:
                    raise Withheld("budget_exhausted")
                body, history = planned
                handles = gw.exposed_handles(context).union(*(exposed for _, exposed in history))
                delivered = {item["evidenceKey"]: item["side"] for item in context["excerpts"]}
                await asyncio.to_thread(gw.verify_excerpts)

                result = await self.dispatch(
                    gw, transport, turn, phase, body, usage,
                    max(0, min(limits["turnSeconds"], deadline - time.monotonic())),
                    correction_step if not final else None, active, quota_day,
                )
                if not final and correction_step is not None:
                    correction_used = True
                correction, correction_step = None, None

                stats = result.get("usage") if isinstance(result, dict) else None
                stats = stats if isinstance(stats, dict) else {}
                completion = stats.get("completion_tokens")
                with self.store.connect(write=True) as db:
                    active(db)
                    for alias in delivered:
                        ref, _, _ = gw.entries[alias]
                        ref.setdefault("deliveredTurns", []).append(turn)
                        db.execute(
                            "UPDATE investigation_evidence SET delivered_turn=?,ref=? WHERE run_id=? AND alias=?",
                            (turn, dump(ref), run, alias),
                        )
                    for field, source in (("inputTokens", "prompt_tokens"), ("outputTokens", "completion_tokens")):
                        previous, value = usage[field], stats.get(source)
                        usage[field] = (
                            previous + value if type(previous) is int and previous >= 0
                            and type(value) is int and value >= 0 else None
                        )
                    db.execute("UPDATE investigation_runs SET usage=? WHERE id=?", (dump(usage), run))

                output_limit = limits["finalMaxOutputTokens" if final else "exploreMaxOutputTokens"]
                known = usage["inputTokens"] is not None and usage["outputTokens"] is not None
                if (
                    type(completion) is int and completion > output_limit
                    or known and usage["inputTokens"] + usage["outputTokens"] > limits["tokenStop"]
                ):
                    raise Withheld("budget_exhausted")

                try:
                    reply = await asyncio.to_thread(
                        decode, result, final, seen, scope_tag, disclosure.block_reason,
                        lambda n, a: authorize(n, a, handles),
                    )
                except ResponseError as error:
                    if final or not error.correction:
                        raise
                    with self.store.connect(write=True) as db:
                        active(db)
                        rejected = {"tool": error.tool} if error.tool else {}
                        event(
                            db, run, "tool_finished", step=turn, phase=phase, executed=False, correctionUsed=False,
                            diagnosticCode=error.code, **rejected,
                        )
                    if not known:
                        raise Withheld("usage_unknown") from None
                    if correction_used:
                        raise
                    correction, correction_step = error.correction, turn
                    continue

                if final:
                    report = await asyncio.to_thread(gw.validate_report, reply, delivered)
                    state = "ready"
                    break
                if not known:
                    raise Withheld("usage_unknown")
                if reply is None:
                    final = True
                    continue
                ident, name, args = reply
                answer = await asyncio.to_thread(tool, name, args)
                values = args.model_dump()
                signature = key(name, values, answer)
                if signature == last:
                    raise Withheld("no_progress")
                last = signature
                # Replay validated arguments and the original call ID, discarding assistant prose.
                exchange = [
                    {
                        "role": "assistant",
                        "tool_calls": [dict(
                            id=ident, type="function", function={"name": name, "arguments": dump(values)},
                        )],
                    },
                    {"role": "tool", "tool_call_id": ident, "content": dump(answer)},
                ]
                exposed = gw.exposed_handles(answer)
                if reference := TOOL_REFERENCES.get(name):
                    exposed.add(values[reference[0]])
                history.append((exchange, exposed))
                with self.store.connect(write=True) as db:
                    active(db)
                    event(db, run, "tool_finished", step=turn, phase=phase, tool=name, executed=True)
        except ResponseError as error:
            reason, diagnostic = error.reason, error.detail or error.code
        except Withheld as error:
            reason = str(error)
            if reason in {
                "budget_exhausted", "insufficient_context", "insufficient_evidence", "invalid_citation",
                "no_change", "no_progress", "out_of_scope", "policy_blocked", "usage_unknown", "timeout",
                "superseded", "cancelled",
            }:
                diagnostic = error.detail or reason
            else:
                state, reason, diagnostic = "failed", "internal_error", "internal_error"
        except TimeoutError:
            reason = diagnostic = "timeout"
        except asyncio.CancelledError:
            with self.store.connect() as db:
                terminal = db.execute(
                    "SELECT state,reason FROM investigation_runs WHERE id=?", (run,),
                ).fetchone()
            state, reason = ("interrupted", "interrupted") if terminal["state"] == "running" else tuple(terminal)
            diagnostic = reason
        except UnapprovedRequest as error:
            reason, diagnostic = "policy_blocked", error.detail
        except ProviderError:
            state, reason, diagnostic = "failed", "provider_error", "provider_error"
        except MentorError as error:
            if error.code == "SEMANTIC_QUOTA_EXCEEDED":
                reason, diagnostic = "budget_exhausted", "daily_limit"
            elif error.code == "INVESTIGATION_EVALUATION_DAY":
                reason, diagnostic = "budget_exhausted", "evaluation_day"
            elif error.code in ("INVESTIGATION_MEMORY_LIMIT", "RESOURCE_BUSY"):
                reason, diagnostic = "insufficient_context", "resource_limit"
            else:
                state, reason, diagnostic = "failed", "internal_error", "internal_error"
        except Exception:
            state, reason, diagnostic = "failed", "internal_error", "internal_error"
        finally:
            try:
                with self.store.connect(write=True) as db:
                    if report and time.monotonic() >= deadline:
                        state, reason, report, diagnostic = "partial", "timeout", None, "timeout"
                    elif report and not gw.valid_ledger(db, turn):
                        state, reason, report, diagnostic = "partial", "invalid_citation", None, "invalid_citation"
                    if not current(db, repo, scope):
                        state, reason, report, diagnostic = "superseded", "superseded", None, "superseded"
                    finish(db, run, state, reason, report, diagnostic=diagnostic, step=turn, phase=phase)
            finally:
                watchdog.cancel()
                try:
                    if pending := self.inflight.pop(run, None):
                        if not pending.done() and not pending.cancelling():
                            pending.cancel()
                        await asyncio.gather(pending, return_exceptions=True)
                finally:
                    self.tasks.pop(run, None)
                    lease.close()

    def events(self, repo, run, cursor):
        with self.store.connect() as db:
            last = db.execute(
                """SELECT e.seq,e.event FROM investigation_events e JOIN investigation_runs r ON r.id=e.run_id
                WHERE r.repo_id=? AND r.id=? ORDER BY e.seq DESC LIMIT 1""",
                (repo, run),
            ).fetchone()
        if not last:
            raise missing("Investigation")
        if cursor is None:
            cursor = "0"
        if not re.fullmatch(r"[0-9]{1,18}", cursor) or int(cursor) > last["seq"]:
            raise MentorError("RESYNC_REQUIRED", "Read the investigation for its current cursor")
        after = int(cursor)
        if after == last["seq"] and last["event"] == "terminal":
            return Response(status_code=204)

        async def stream():
            seq = after
            beat = time.monotonic()
            while True:
                with self.store.connect() as db:
                    rows = db.execute(
                        "SELECT * FROM investigation_events WHERE run_id=? AND seq>? ORDER BY seq", (run, seq)
                    ).fetchall()
                for row in rows:
                    seq = row["seq"]
                    yield f"id: {seq}\nevent: {row['event']}\ndata: {row['data']}\n\n"
                    beat = time.monotonic()
                    if row["event"] == "terminal":
                        return
                if time.monotonic() - beat >= 12:
                    yield ": heartbeat\n\n"
                    beat = time.monotonic()
                await asyncio.sleep(0.15)

        return StreamingResponse(stream(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})

    def router(self):
        api = APIRouter(prefix="/api/v1/repos/{repoId}/investigations")

        @api.post("/preview")
        def preview(repoId: str, body: Preview):
            return self.preview(repoId, body)

        @api.post("", status_code=202)
        async def start(repoId: str, body: Start, response: Response):
            run, state, response.status_code = self.start(repoId, body)
            return dict(runId=run, status=state, eventsUrl=f"/api/v1/repos/{repoId}/investigations/{run}/events")

        @api.get("/{runId}")
        def show(repoId: str, runId: str):
            return self.detail(repoId, runId)

        @api.get("/{runId}/candidates/{candidateId}")
        def candidate(repoId: str, runId: str, candidateId: str):
            with self.heavy:
                return project(self.context, repoId, runId, candidateId, api_key=self.ai_settings.read().api_key)

        @api.post("/{runId}/cancel")
        async def cancel(repoId: str, runId: str, body: Empty):
            return self.cancel(repoId, runId)

        @api.get("/{runId}/events")
        async def events(repoId: str, runId: str, last_event_id: str | None = Header(None)):
            return self.events(repoId, runId, last_event_id)

        return api
