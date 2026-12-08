import argparse
import asyncio
import errno
import http.client
import ipaddress
import json
import logging
import os
import socket
import sys
from pathlib import Path
from typing import get_args
from urllib.parse import quote

import uvicorn
from pydantic import ValidationError

from . import knowledge_views
from .api import DEFAULT_HOST, DEFAULT_PORT, DEV_ORIGIN, create_app, http_authority, parse_kinds
from .comparison import CHANGES, Comparisons
from .errors import MentorError
from .importer import DEFAULT_ANALYZER_JOBS, import_repo
from .knowledge import FILTERS, Knowledge
from .protocol import SymbolKind
from .query import Queries, invalid
from .store import Store


def parser() -> argparse.ArgumentParser:
    entry = argparse.ArgumentParser(prog="codementor", description="Inspect local snapshots of committed TypeScript.")
    entry.add_argument("--data-dir", type=Path, help="Directory for the snapshot database and import locks")
    entry.add_argument("--json", action="store_true", help="Emit one compact JSON object")
    commands = entry.add_subparsers(dest="command", required=True)
    load = commands.add_parser("import", help="Import a clean, committed repository")
    load.add_argument("repo", type=Path)
    commands.add_parser("repos", help="List known repositories")
    commands.add_parser("status", help="Show the current snapshot and latest import").add_argument("repo")
    commands.add_parser("snapshot", help="Show metadata and coverage").add_argument("snapshot")
    search = commands.add_parser("search", help="Find symbols by name")
    search.add_argument("snapshot")
    search.add_argument("q", nargs="?", default="")
    search.add_argument("--package-id")
    search.add_argument("--kind", choices=get_args(SymbolKind))
    search.add_argument("--limit", type=int, default=50)
    search.add_argument("--cursor")
    diagnostics = commands.add_parser("diagnostics", help="Page through snapshot diagnostics")
    diagnostics.add_argument("snapshot")
    diagnostics.add_argument("--limit", type=int, default=50)
    diagnostics.add_argument("--cursor")
    graph = commands.add_parser("graph", help="Show relationships around a symbol")
    graph.add_argument("snapshot")
    graph.add_argument("root")
    graph.add_argument("--direction", choices=("in", "out", "both"), default="both")
    graph.add_argument("--depth", type=int, default=1)
    graph.add_argument("--kinds", action="append", help="One comma-separated list of relationship kinds")
    graph.add_argument("--cross-package", action="store_true")
    graph.add_argument("--include-unresolved", action="store_true")
    source = commands.add_parser("source", help="Read the saved source and its exact range")
    source.add_argument("snapshot")
    source.add_argument("evidence")
    history = commands.add_parser("history", help="Page through published snapshots in release order")
    history.add_argument("repo")
    history.add_argument("--limit", type=int, default=50)
    history.add_argument("--cursor")
    compare = commands.add_parser("compare", help="Compare two published snapshots of a repository")
    impact = commands.add_parser("impact", help="Trace callers of a determined symbol or edge change")
    for command in (compare, impact):
        command.add_argument("repo")
        command.add_argument("base")
        command.add_argument("head")
    selection = compare.add_mutually_exclusive_group()
    selection.add_argument("--list", choices=CHANGES, dest="group")
    selection.add_argument("--sites", metavar="CHANGE")
    compare.add_argument("--change")
    compare.add_argument("--q", default="")
    compare.add_argument("--ignore-case", action="store_true")
    compare.add_argument("--package-id")
    compare.add_argument("--symbol-change-id")
    compare.add_argument("--limit", type=int, default=50)
    compare.add_argument("--cursor")
    impact.add_argument("change")
    impact.add_argument("--depth", type=int, default=2)
    knowledge = commands.add_parser("knowledge", help="Manage evidence-bound knowledge and review saved snapshots")
    _knowledge_commands(knowledge)
    investigation = commands.add_parser("investigation", help="Investigate an authorized snapshot scope")
    actions = investigation.add_subparsers(dest="action", required=True)
    for action in ("preview", "start", "show", "events", "cancel"):
        cmd = actions.add_parser(action)
        cmd.add_argument("repo")
        cmd.add_argument("--host", default=DEFAULT_HOST)
        cmd.add_argument("--port", type=int, default=DEFAULT_PORT)
        if action in ("preview", "start"):
            cmd.add_argument("--body", required=True, type=Path)
        else:
            cmd.add_argument("run_id")
        if action == "events":
            cmd.add_argument("--last-event-id")
    serve = commands.add_parser("serve", help="Start the local HTTP API and workbench")
    serve.add_argument("--host", default=DEFAULT_HOST)
    serve.add_argument("--port", type=int, default=DEFAULT_PORT)
    serve.add_argument("--dev-origin", choices=(DEV_ORIGIN,), help="Allow the local Vite proxy's origin")
    serve.add_argument("--enable-semantic", action="store_true", help="Enable per-preview semantic confirmation")
    serve.add_argument("--enable-investigations", action="store_true")
    serve.add_argument("--investigation-allowlist", type=Path, help="Startup JSON array of public synthetic snapshot fingerprints")
    for command in (load, serve):
        command.add_argument("--analyzer-jobs", type=int, choices=(1, 2), default=DEFAULT_ANALYZER_JOBS,
                             help="Maximum parallel analyzer jobs on macOS (default %(default)s)")
    return entry


def _knowledge_commands(parser):
    commands = parser.add_subparsers(dest="knowledge_command", required=True)
    listing = commands.add_parser("list-units", help="List a repository's knowledge units")
    listing.add_argument("repo")
    listing.add_argument("--snapshot-id")
    listing.add_argument("--anchor-symbol-id")
    for name, identifier, help_text in (
        ("show-unit", "unit", "Show a unit and its current claim versions"),
        ("history", "claim", "Show saved versions and reviews for a claim"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("repo")
        command.add_argument(identifier)
    recall = commands.add_parser("recall", help="Preview the claims and evidence for a saved snapshot")
    recall.add_argument("repo")
    recall.add_argument("head")
    recall.add_argument("--base")
    recall.add_argument("--unit-id")
    recall.add_argument("--status", choices=FILTERS, default="attention")
    for name, identifier, help_text in (
        ("create-unit", None, "Create a unit from a JSON file"),
        ("edit-unit", "unit", "Rename a unit from a JSON file"),
        ("create-claim", "unit", "Create a claim from a JSON file"),
        ("edit-claim", "claim", "Append a claim version from a JSON file"),
        ("review-batch", None, "Submit a JSON file of explicitly selected preview items"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("repo")
        if identifier:
            command.add_argument(identifier)
        command.add_argument("body", type=Path, help="JSON file containing the HTTP request body")
    preview = commands.add_parser("semantic-preview", help="Preview an outbound request from a subject JSON file")
    run = commands.add_parser("semantic-run", help="Confirm and send one preview through the local server")
    show = commands.add_parser("semantic-show", help="Read a semantic run from the local server")
    for semantic in (preview, run, show):
        semantic.add_argument("repo")
        semantic.add_argument("--host", default=DEFAULT_HOST)
        semantic.add_argument("--port", type=int, default=DEFAULT_PORT)
    preview.add_argument("body", type=Path, help="JSON file specifying a claim or entry subject")
    run.add_argument("preview_id")
    run.add_argument("context_digest")
    run.add_argument("--consent", action="store_true", required=True, help="Confirm sending the exact previewed body")
    show.add_argument("run_id")


def _knowledge_body(path, model):
    try:
        return model.model_validate_json(path.read_bytes())
    except (OSError, ValidationError):
        raise invalid("Provide a valid JSON request file") from None


def _knowledge(args, service: Knowledge):
    match args.knowledge_command:
        case "list-units":
            return service.list_units(args.repo, snapshot=args.snapshot_id, anchor=args.anchor_symbol_id)
        case "show-unit":
            return service.show_unit(args.repo, args.unit)
        case "history":
            return service.history(args.repo, args.claim)
        case "recall":
            return service.recall(args.repo, args.head, base=args.base, unit=args.unit_id, status=args.status)
        case "create-unit":
            return service.create_unit(args.repo, _knowledge_body(args.body, knowledge_views.CreateUnit))
        case "edit-unit":
            return service.edit_unit(args.repo, args.unit, _knowledge_body(args.body, knowledge_views.EditUnit))
        case "create-claim":
            return service.create_claim(args.repo, args.unit, _knowledge_body(args.body, knowledge_views.CreateClaim))
        case "edit-claim":
            return service.edit_claim(args.repo, args.claim, _knowledge_body(args.body, knowledge_views.EditClaim))
        case "review-batch":
            return service.review_batch(args.repo, _knowledge_body(args.body, knowledge_views.ReviewBatch))


def _loopback_http(args):
    host = DEFAULT_HOST if args.host == "localhost" else args.host
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        raise invalid("Choose a loopback host and a valid port") from None
    if not address.is_loopback or not 1 <= args.port <= 65535:
        raise invalid("Choose a loopback host and a valid port")
    prefix = f"/api/v1/repos/{quote(args.repo, safe='')}/knowledge/semantic"
    body = None
    headers = {}
    if args.command == "investigation":
        prefix = f"/api/v1/repos/{quote(args.repo, safe='')}/investigations"
        path = prefix
        if args.action in ("preview", "start"):
            path += "/preview" if args.action == "preview" else ""
            body = args.body.read_bytes()
        else:
            path += "/" + quote(args.run_id, safe="")
            if args.action == "events":
                path += "/events"
                if args.last_event_id is not None:
                    headers["Last-Event-ID"] = args.last_event_id
            elif args.action == "cancel":
                path += "/cancel"
                body = b"{}"
    match getattr(args, "knowledge_command", None):
        case "semantic-preview":
            path = prefix + "/preview"
            try:
                body = args.body.read_bytes()
            except OSError:
                raise invalid("Provide a readable JSON request file") from None
        case "semantic-run":
            path = prefix + "/runs"
            body = json.dumps({"previewId": args.preview_id, "contextDigest": args.context_digest,
                               "consent": args.consent}).encode()
        case "semantic-show":
            path = prefix + "/runs/" + quote(args.run_id, safe="")
    if body is not None:
        headers = {"Origin": f"http://{http_authority(str(address), args.port)}", "Content-Type": "application/json"}
    connection = http.client.HTTPConnection(str(address), args.port, timeout=45)
    try:
        connection.request("GET" if body is None else "POST", path, body, headers)
        response = connection.getresponse()
        if args.command == "investigation" and args.action == "events" and response.status in (200, 204):
            for line in response:
                print(line.decode().rstrip("\r\n"), flush=True)
            return None
        status, result = response.status, json.load(response)
    except (OSError, http.client.HTTPException, ValueError):
        raise MentorError("SERVER_UNAVAILABLE", "The loopback CodeMentor server did not return JSON", 503) from None
    finally:
        connection.close()
    if status not in (200, 202):
        if isinstance(result, dict) and {"code", "message", "requestId"} <= result.keys():
            details = {"details": result["details"]} if "details" in result else {}
            raise MentorError(result["code"], result["message"], status, requestId=result["requestId"], **details)
        raise MentorError("SERVER_UNAVAILABLE", "The loopback CodeMentor server returned an unexpected response", 503)
    return result


class LocalServer(uvicorn.Server):
    async def serve(self, sockets=None):
        self.loop = asyncio.get_running_loop()
        await super().serve(sockets)

    def handle_exit(self, sig, frame):
        self.loop.call_soon_threadsafe(self.config.app.state.imports.stop)
        self.loop.call_soon_threadsafe(self.config.app.state.semantic.stop)
        super().handle_exit(sig, frame)

    async def shutdown(self, sockets=None):
        await super().shutdown(sockets)
        if self.force_exit:
            # Uvicorn skips ASGI lifespan shutdown on a second interrupt.
            await asyncio.gather(self.config.app.state.semantic.close(),
                                 asyncio.to_thread(self.config.app.state.imports.close))


def _serve(args, directory: Path):
    host = DEFAULT_HOST if args.host == "localhost" else args.host
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        raise invalid("Choose a loopback host and a valid port") from None
    if not address.is_loopback or not 0 <= args.port <= 65535:
        raise invalid("Choose a loopback host and a valid port")
    family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
    try:
        listener = socket.create_server((str(address), args.port), family=family)
    except OSError as error:
        message = "Could not bind the chosen loopback host and port"
        if error.errno == errno.EADDRINUSE:
            message = "端口已占用，可用 ./scripts/start --port 0 重试，并沿用原 --data-dir 和 --analyzer-jobs"
        raise MentorError("SERVER_BIND_FAILED", message, 503) from None
    with listener:
        host, port = listener.getsockname()[:2]
        app = create_app(directory, host=host, port=port, dev_origin=args.dev_origin,
                         enable_semantic=args.enable_semantic, enable_investigations=args.enable_investigations,
                         investigation_allowlist=args.investigation_allowlist, analyzer_jobs=args.analyzer_jobs)
        config = uvicorn.Config(app, host=host, port=port, access_log=False, proxy_headers=False, ws="none", workers=1)
        logging.getLogger("uvicorn.error").info("CodeMentor running on http://%s", http_authority(host, port))
        logging.getLogger("uvicorn.error").info("Data directory: %s", directory.resolve())
        LocalServer(config).run(sockets=[listener])


def _query(args, service: Queries):
    match args.command:
        case "repos":
            return service.repos()
        case "status":
            return service.status(args.repo)
        case "snapshot":
            return service.snapshot(args.snapshot)
        case "search":
            return service.symbols(args.snapshot, args.q, args.package_id, args.kind, args.limit, args.cursor)
        case "diagnostics":
            return service.diagnostics(args.snapshot, args.limit, args.cursor)
        case "graph":
            return service.graph(
                args.snapshot, args.root, direction=args.direction, depth=args.depth,
                kinds=parse_kinds(args.kinds), cross_package=args.cross_package,
                include_unresolved=args.include_unresolved,
            )
        case "source":
            return service.evidence(args.snapshot, args.evidence)


def _compare(args, service: Comparisons):
    if args.command == "history":
        return service.history(args.repo, limit=args.limit, cursor=args.cursor)
    pair = args.repo, args.base, args.head
    if args.command == "impact":
        return service.impact(*pair, args.change, depth=args.depth)
    if args.group:
        return service.page(*pair, args.group, change=args.change, q=args.q, ignore_case=args.ignore_case,
                            package_id=args.package_id, symbol_change_id=args.symbol_change_id,
                            limit=args.limit, cursor=args.cursor)
    if args.change is not None or args.q or args.ignore_case or args.package_id is not None or args.symbol_change_id is not None:
        raise invalid("Choose a comparison list before applying filters")
    if args.sites is not None:
        return service.sites(*pair, args.sites, limit=args.limit, cursor=args.cursor)
    if args.cursor is not None or args.limit != 50:
        raise invalid("Choose a comparison list before paging")
    return service.summary(*pair)


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    directory = args.data_dir or Path(os.getenv("CODEMENTOR_DATA_DIR") or Path.home() / ".codementor")
    options = {"ensure_ascii": False, **({"separators": (",", ":")} if args.json else {"indent": 2})}
    try:
        if args.command == "serve":
            _serve(args, directory)
            return 0
        if args.command == "import":
            result = asyncio.run(import_repo(args.repo, directory, analyzer_jobs=args.analyzer_jobs))
        elif args.command in ("history", "compare", "impact"):
            result = _compare(args, Comparisons(Store(directory)))
        elif args.command == "investigation":
            result = _loopback_http(args)
            if result is None:
                return 0
        elif args.command == "knowledge":
            if args.knowledge_command.startswith("semantic-"):
                result = _loopback_http(args)
            else:
                result = _knowledge(args, Knowledge(Store(directory)))
        else:
            result = _query(args, Queries(Store(directory)))
    except MentorError as error:
        print(json.dumps(error.response(), **options), file=sys.stdout if args.json else sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    except (OSError, RuntimeError):
        error = MentorError("DATA_DIR_ERROR", "The local data directory could not be opened")
        print(json.dumps(error.response(), **options), file=sys.stdout if args.json else sys.stderr)
        return 1
    print(json.dumps(result, **options))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
