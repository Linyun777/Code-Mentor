import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BeforeValidator
from starlette.exceptions import HTTPException
from starlette.staticfiles import StaticFiles

from . import comparison_views, knowledge_views, semantic_views, views
from .comparison import Comparisons
from .errors import MentorError
from .investigation import Investigations
from .importer import DEFAULT_ANALYZER_JOBS, BackgroundImports
from .knowledge import Knowledge
from .protocol import SymbolKind
from .query import ALL_KINDS, DEFAULT_KINDS, Queries, invalid
from .semantic import Semantics
from .semantic_policy import AISettings
from .semantic_provider import Transport
from .store import Store

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
DEV_ORIGIN = "http://127.0.0.1:5173"
AI_SETTINGS_PATH = "/api/v1/settings/ai"
WEB_DIST = Path(__file__).resolve().parents[3] / "web/dist"
Size = Annotated[int, Query(ge=1, le=200)]
Cursor = Annotated[str | None, Query(max_length=16384)]
COMMON_ERRORS = {404: {"model": views.ErrorResponse}, 422: {"model": views.ErrorResponse},
                 503: {"model": views.ErrorResponse}}
RESOURCE_ERROR = {429: {"model": views.ErrorResponse}}
HEAVY_ERRORS = COMMON_ERRORS | RESOURCE_ERROR
KNOWLEDGE_WRITE_ERRORS = {**COMMON_ERRORS, 403: {"model": views.ErrorResponse},
                          409: {"model": views.ErrorResponse}, 415: {"model": views.ErrorResponse}}


def _depth(value):
    if isinstance(value, str) and value not in ("1", "2", "3"):
        raise ValueError("Depth must be an integer from 1 through 3")
    return value


ComparisonDepth = Annotated[int, Query(ge=1, le=3), BeforeValidator(_depth)]


def parse_kinds(values: list[str] | None, default=DEFAULT_KINDS):
    return tuple(part for value in values for part in value.split(",")) if values is not None else default


def http_authority(host: str, port: int) -> str:
    name = f"[{host}]" if ":" in host else host
    return f"{name}:{port}"


def _local_origins(host: str, port: int):
    origins = {}
    for name in {DEFAULT_HOST, "localhost", host.lower()}:
        authority = http_authority(name, port)
        origins[authority] = {f"http://{authority}"}
        if port == 80:
            implicit = authority.removesuffix(":80")
            origins[authority].add(f"http://{implicit}")
            origins[implicit] = origins[authority]
    return origins


def _problem(error: MentorError, headers=None):
    return JSONResponse(error.response(), status_code=error.status, headers=headers)


def create_app(
    data_dir: Path, *, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, dev_origin: str | None = None,
    enable_semantic: bool = False, semantic_transport: Transport | None = None,
    enable_investigations: bool = False, investigation_allowlist: Path | None = None, investigation_transport=None,
    analyzer_jobs: int = DEFAULT_ANALYZER_JOBS, daily_limit: int | None = None,
) -> FastAPI:
    if dev_origin not in (None, DEV_ORIGIN):
        raise invalid(f"Use {DEV_ORIGIN} as the dev origin")
    store = Store(data_dir)
    service = Queries(store)
    comparisons = Comparisons(store)
    knowledge = Knowledge(store, comparisons)
    ai_settings = AISettings(store, enable_semantic=enable_semantic or semantic_transport is not None,
                             enable_investigations=enable_investigations)
    semantic = Semantics(store, knowledge, comparisons, ai_settings=ai_settings,
                         transport=semantic_transport, daily_limit=daily_limit)
    investigations = Investigations(semantic.context, ai_settings=ai_settings, allowlist=investigation_allowlist,
                                    transport=investigation_transport, daily_limit=daily_limit)
    imports = BackgroundImports(store, analyzer_jobs)
    origins = _local_origins(host, port)
    dist = WEB_DIST
    static = StaticFiles(directory=dist, check_dir=False)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await asyncio.to_thread(semantic.recover)
        await asyncio.to_thread(investigations.recover)
        imports.start()
        try:
            yield
        finally:
            imports.stop()
            await asyncio.gather(investigations.close(), semantic.close(), asyncio.to_thread(imports.close))

    app = FastAPI(title="CodeMentor local snapshots", version="1.0.0", lifespan=lifespan)
    app.include_router(investigations.router())
    app.state.investigations = investigations
    app.state.imports = imports
    app.state.semantic = semantic

    @app.middleware("http")
    async def local_requests(request: Request, call_next):
        path = request.url.path
        private = path == AI_SETTINGS_PATH or "/knowledge/semantic/" in path or "investigations" in path.split("/")
        headers = {"Cache-Control": "no-store"} if private else {}
        hosts = request.headers.getlist("host")
        trusted = origins.get(hosts[0].lower()) if len(hosts) == 1 else None
        if trusted is None:
            return _problem(MentorError("UNTRUSTED_HOST", "Use a trusted loopback host and port", 403), headers)
        if request.method in ("POST", "PUT"):
            sources = request.headers.getlist("origin")
            source = sources[0].lower() if len(sources) == 1 else ""
            if source not in trusted and source != dev_origin:
                return _problem(MentorError("UNTRUSTED_ORIGIN", "Use the same origin as the local server", 403), headers)
            content_types = request.headers.getlist("content-type")
            if len(content_types) != 1 or content_types[0].split(";", 1)[0].strip().lower() != "application/json":
                return _problem(MentorError("UNSUPPORTED_MEDIA_TYPE", "Use application/json for this request", 415), headers)
        try:
            response = await call_next(request)
            response.headers.update(headers)
            return response
        except Exception:
            logging.getLogger(__name__).error("A local HTTP request failed")
            return _problem(MentorError("INTERNAL_ERROR", "The request could not be completed", 500), headers)

    @app.exception_handler(MentorError)
    async def mentor_error(request: Request, error: MentorError):
        return _problem(error)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, error: RequestValidationError):
        if request.url.path == AI_SETTINGS_PATH:
            return _problem(MentorError("INVALID_ARGUMENT", "The AI settings are invalid", 400))
        return _problem(invalid())

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, error: HTTPException):
        if error.status_code == 404:
            path = request.scope["path"]
            asset = static.get_path(request.scope)
            if (
                request.method in {"GET", "HEAD"} and path != "/api" and not path.startswith("/api/")
                and asset != "api" and not asset.startswith("api/")
            ):
                if dist.is_dir() and dist.resolve() == dist:
                    try:
                        return await static.get_response("index.html" if path == "/" else asset, request.scope)
                    except HTTPException:
                        pass
                elif path == "/":
                    return HTMLResponse(
                        "<h1>CodeMentor</h1><p>Build the web workbench with "
                        "<code>pnpm --dir web run build</code>.</p>"
                    )
            return _problem(MentorError("NOT_FOUND", "Resource was not found", 404))
        return _problem(MentorError("METHOD_NOT_ALLOWED", "This method is unavailable", error.status_code),
                        headers=error.headers)

    @app.get(AI_SETTINGS_PATH, response_model=semantic_views.SettingsView)
    def get_ai_settings():
        return ai_settings.read().view(daily_limit=daily_limit)

    @app.put(AI_SETTINGS_PATH, response_model=semantic_views.SettingsView,
             responses={status: {"model": views.ErrorResponse} for status in (400, 403, 415)})
    def update_ai_settings(body: semantic_views.SettingsUpdate):
        return ai_settings.update(body).view(daily_limit=daily_limit)

    @app.post(
        "/api/v1/imports", response_model=views.ImportAccepted, status_code=202,
        responses={
            **HEAVY_ERRORS,
            202: {"headers": {"Location": {"schema": {"type": "string"}}}},
            403: {"model": views.ErrorResponse},
            409: {"model": views.ImportInProgress | views.ErrorResponse},
            415: {"model": views.ErrorResponse},
        },
    )
    def start_import(body: views.ImportRequest, response: Response):
        result = imports.submit(Path(body.path))
        response.headers["Location"] = f"/api/v1/imports/{result['runId']}"
        return result

    @app.get("/api/v1/imports/{runId}", response_model=views.ImportStatus, responses=COMMON_ERRORS)
    def import_status(runId: str):
        return service.import_status(runId)

    @app.get("/api/v1/repos", response_model=views.Repositories, responses=COMMON_ERRORS)
    def repos():
        return service.repos()

    @app.get("/api/v1/repos/{repoId}/status", response_model=views.Status, responses=COMMON_ERRORS)
    def status(repoId: str):
        return service.status(repoId)

    repo = "/api/v1/repos/{repoId}"
    comparison = repo + "/comparisons/{base}/{head}"
    knowledge_path = repo + "/knowledge"

    @app.get(knowledge_path + "/units", response_model=knowledge_views.Units, responses=COMMON_ERRORS)
    def list_units(repoId: str, snapshotId: str | None = None, anchorSymbolId: str | None = None):
        return knowledge.list_units(repoId, snapshot=snapshotId, anchor=anchorSymbolId)

    @app.post(knowledge_path + "/units", response_model=knowledge_views.Unit, responses=KNOWLEDGE_WRITE_ERRORS)
    def create_unit(repoId: str, body: knowledge_views.CreateUnit):
        return knowledge.create_unit(repoId, body)

    @app.get(knowledge_path + "/units/{id}", response_model=knowledge_views.UnitDetails, responses=COMMON_ERRORS)
    def show_unit(repoId: str, id: str):
        return knowledge.show_unit(repoId, id)

    @app.post(knowledge_path + "/units/{id}/edit",
              response_model=knowledge_views.Unit, responses=KNOWLEDGE_WRITE_ERRORS)
    def edit_unit(repoId: str, id: str, body: knowledge_views.EditUnit):
        return knowledge.edit_unit(repoId, id, body)

    @app.post(knowledge_path + "/units/{id}/claims",
              response_model=knowledge_views.Claim, responses=KNOWLEDGE_WRITE_ERRORS)
    def create_claim(repoId: str, id: str, body: knowledge_views.CreateClaim):
        return knowledge.create_claim(repoId, id, body)

    @app.post(knowledge_path + "/claims/{id}/versions",
              response_model=knowledge_views.Claim, responses=KNOWLEDGE_WRITE_ERRORS)
    def edit_claim(repoId: str, id: str, body: knowledge_views.EditClaim):
        return knowledge.edit_claim(repoId, id, body)

    @app.get(knowledge_path + "/claims/{id}/versions",
             response_model=knowledge_views.ClaimHistory, responses=COMMON_ERRORS)
    def claim_history(repoId: str, id: str):
        return knowledge.history(repoId, id)

    @app.get(knowledge_path + "/recall",
             response_model=semantic_views.SemanticRecall | knowledge_views.Recall, responses=HEAVY_ERRORS)
    async def recall(repoId: str, head: str, base: str | None = None, unitId: str | None = None,
                     status: knowledge_views.RecallFilter = "attention", includeSemantic: bool = False):
        def read():
            result = knowledge.recall(repoId, head, base=base, unit=unitId, status=status)
            return semantic.add_to_recall(repoId, head, base, result) if includeSemantic else result

        return await asyncio.to_thread(read)

    @app.post(knowledge_path + "/semantic/preview", response_model=semantic_views.Preview,
              responses=KNOWLEDGE_WRITE_ERRORS | RESOURCE_ERROR)
    def semantic_preview(repoId: str, body: semantic_views.Subject):
        return semantic.preview(repoId, body)

    @app.post(knowledge_path + "/semantic/runs", response_model=semantic_views.RunAccepted, status_code=202,
              responses={**KNOWLEDGE_WRITE_ERRORS, 200: {"model": semantic_views.RunAccepted},
                         429: {"model": semantic_views.LimitError | views.ErrorResponse}})
    async def semantic_run(repoId: str, body: semantic_views.Consent, response: Response):
        response.status_code, result = await semantic.confirm(repoId, body)
        return result

    @app.get(knowledge_path + "/semantic/runs/{runId}", response_model=semantic_views.RunDetail,
             responses=COMMON_ERRORS)
    def semantic_show(repoId: str, runId: str):
        return semantic.detail(repoId, runId)

    @app.post(knowledge_path + "/reviews", response_model=knowledge_views.ReviewResult, responses={
        **KNOWLEDGE_WRITE_ERRORS, **RESOURCE_ERROR,
        409: {"model": knowledge_views.ReviewConflict | views.ImportInProgress | views.ErrorResponse},
    })
    async def review_batch(repoId: str, body: knowledge_views.ReviewBatch):
        return await asyncio.to_thread(knowledge.review_batch, repoId, body)

    @app.get(repo + "/snapshots", response_model=comparison_views.History, responses=COMMON_ERRORS)
    def history(repoId: str, limit: Size = 50, cursor: Cursor = None):
        return comparisons.history(repoId, limit=limit, cursor=cursor)

    @app.get(comparison, response_model=comparison_views.ComparisonSummary, responses=HEAVY_ERRORS)
    def compare(repoId: str, base: str, head: str):
        return comparisons.summary(repoId, base, head)

    @app.get(comparison + "/files", response_model=comparison_views.Files, responses=HEAVY_ERRORS)
    def comparison_files(
        repoId: str, base: str, head: str, change: comparison_views.FileChange | None = None,
        q: str = "", ignoreCase: bool = False, limit: Size = 50, cursor: Cursor = None,
    ):
        return comparisons.page(repoId, base, head, "files", change=change, q=q,
                                ignore_case=ignoreCase, limit=limit, cursor=cursor)

    @app.get(comparison + "/symbols", response_model=comparison_views.Symbols, responses=HEAVY_ERRORS)
    def comparison_symbols(
        repoId: str, base: str, head: str, change: comparison_views.SymbolChange | None = None,
        q: str = "", packageId: str | None = None, ignoreCase: bool = False, limit: Size = 50, cursor: Cursor = None,
    ):
        return comparisons.page(repoId, base, head, "symbols", change=change, q=q, package_id=packageId,
                                ignore_case=ignoreCase, limit=limit, cursor=cursor)

    @app.get(comparison + "/edges", response_model=comparison_views.Edges, responses=HEAVY_ERRORS)
    def comparison_edges(
        repoId: str, base: str, head: str, change: comparison_views.EdgeChange | None = None,
        q: str = "", packageId: str | None = None, ignoreCase: bool = False, limit: Size = 50, cursor: Cursor = None,
    ):
        return comparisons.page(repoId, base, head, "edges", change=change, q=q, package_id=packageId,
                                ignore_case=ignoreCase, limit=limit, cursor=cursor)

    @app.get(comparison + "/edges/{changeId}/sites", response_model=comparison_views.Sites, responses=HEAVY_ERRORS)
    def comparison_sites(repoId: str, base: str, head: str, changeId: str, limit: Size = 50, cursor: Cursor = None):
        return comparisons.sites(repoId, base, head, changeId, limit=limit, cursor=cursor)

    @app.get(comparison + "/observations", response_model=comparison_views.Observations, responses=HEAVY_ERRORS)
    def comparison_observations(
        repoId: str, base: str, head: str, symbolChangeId: str | None = None,
        change: comparison_views.ObservationChange | None = None, limit: Size = 50, cursor: Cursor = None,
    ):
        return comparisons.page(repoId, base, head, "observations", change=change,
                                symbol_change_id=symbolChangeId, limit=limit, cursor=cursor)

    @app.get(comparison + "/impact", response_model=comparison_views.Impact, responses=HEAVY_ERRORS)
    def comparison_impact(repoId: str, base: str, head: str, changeId: Annotated[str, Query(min_length=1)],
                          depth: ComparisonDepth = 2):
        return comparisons.impact(repoId, base, head, changeId, depth=depth)

    snapshots = "/api/v1/snapshots/{snapshotId}"
    repo_snapshots = repo + "/snapshots/{snapshotId}"

    @app.get(snapshots, response_model=views.Snapshot, responses=COMMON_ERRORS)
    def snapshot(snapshotId: str):
        return service.snapshot(snapshotId)

    @app.get(snapshots + "/diagnostics", response_model=views.SnapshotDiagnostics, responses=COMMON_ERRORS)
    def diagnostics(snapshotId: str, limit: Size = 50, cursor: Cursor = None):
        return service.diagnostics(snapshotId, limit, cursor)

    @app.get(snapshots + "/symbols", response_model=views.Symbols, responses=COMMON_ERRORS)
    def symbols(
        snapshotId: str, q: str = "", packageId: str | None = None, kind: SymbolKind | None = None,
        limit: Size = 50, cursor: Cursor = None, ignoreCase: bool = False, includeTests: bool = True,
    ):
        return service.symbols(
            snapshotId, q, packageId, kind, limit, cursor, ignore_case=ignoreCase, include_tests=includeTests,
        )

    @app.get(repo_snapshots + "/symbols", response_model=views.Symbols, responses=COMMON_ERRORS)
    def repo_symbols(
        repoId: str, snapshotId: str, q: str = "", packageId: str | None = None, kind: SymbolKind | None = None,
        limit: Size = 50, cursor: Cursor = None, ignoreCase: bool = False, includeTests: bool = True,
    ):
        return service.symbols(
            snapshotId, q, packageId, kind, limit, cursor, ignore_case=ignoreCase, include_tests=includeTests, repo=repoId,
        )

    @app.get(snapshots + "/symbols/{symbolId}/observations",
             response_model=views.SymbolObservations, responses=COMMON_ERRORS)
    def observations(
        snapshotId: str, symbolId: str, kinds: Annotated[list[str] | None, Query()] = None,
        limit: Size = 50, cursor: Cursor = None,
    ):
        return service.observations(snapshotId, symbolId, kinds=parse_kinds(kinds, ALL_KINDS),
                                    limit=limit, cursor=cursor)

    @app.get(snapshots + "/graph", response_model=views.Graph, responses=COMMON_ERRORS)
    def graph(
        snapshotId: str, root: Annotated[str, Query(min_length=1)],
        direction: Literal["in", "out", "both"] = "both",
        depth: Annotated[int, Query(ge=1, le=3)] = 1,
        kinds: Annotated[list[str] | None, Query()] = None,
        crossPackage: bool = False, includeUnresolved: bool = False, includeTests: bool = True,
    ):
        return service.graph(
            snapshotId, root, direction=direction, depth=depth, kinds=parse_kinds(kinds),
            cross_package=crossPackage, include_unresolved=includeUnresolved, include_tests=includeTests,
        )

    @app.get(repo_snapshots + "/graph", response_model=views.Graph, responses=COMMON_ERRORS)
    def repo_graph(
        repoId: str, snapshotId: str, root: Annotated[str, Query(min_length=1)],
        direction: Literal["in", "out", "both"] = "both",
        depth: Annotated[int, Query(ge=1, le=3)] = 1,
        kinds: Annotated[list[str] | None, Query()] = None,
        crossPackage: bool = False, includeUnresolved: bool = False, includeTests: bool = True,
    ):
        return service.graph(
            snapshotId, root, direction=direction, depth=depth, kinds=parse_kinds(kinds),
            cross_package=crossPackage, include_unresolved=includeUnresolved, include_tests=includeTests, repo=repoId,
        )

    @app.get(snapshots + "/evidence/{id}", response_model=views.Evidence,
             responses={**COMMON_ERRORS, 409: {"model": views.UnavailableEvidence}})
    def evidence(snapshotId: str, id: str):
        return service.evidence(snapshotId, id)

    return app
