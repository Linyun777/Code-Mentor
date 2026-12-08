import asyncio
import logging
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Event, Lock, Thread
from uuid import uuid4

from .analyzer import Analyzer
from .errors import MentorError
from .ingest import Manifest, Stager, validate_plan
from .protocol import FEATURES_VERSION, POLICY_VERSION, SCHEMA_VERSION, Request
from .repository import Repo
from .resources import ImportMemory
from .store import Store

DEFAULT_ANALYZER_JOBS = 2


def import_failed() -> MentorError:
    return MentorError("IMPORT_FAILED", "The snapshot could not be prepared or published")


async def _cancel_analyzers(tasks):
    for task in tasks:
        if not task.done():
            task.cancel()
    cleanup = asyncio.gather(*tasks, return_exceptions=True)
    try:
        await asyncio.shield(cleanup)
    except asyncio.CancelledError:
        # Shutdown can arrive while another error is already being handled.
        await cleanup


@dataclass(frozen=True)
class ImportRun:
    store: Store
    location: tuple[Path, Path, Path]
    repo_id: str
    run_id: str

    async def execute(self, *, analyzer_factory=Analyzer, stopping: Event | None = None,
                      analyzer_jobs: int = DEFAULT_ANALYZER_JOBS):
        try:
            with ImportMemory(analyzer_jobs) as memory:
                return await self._execute(analyzer_factory, stopping, memory)
        except MentorError as error:
            self.store.fail(self.run_id, error)
            raise
        except asyncio.CancelledError:
            self.store.fail(self.run_id, MentorError("IMPORT_INTERRUPTED", "The import was interrupted"))
            raise
        except Exception:
            error = import_failed()
            self.store.fail(self.run_id, error)
            raise error from None

    async def _execute(self, analyzer_factory, stopping: Event | None, memory: ImportMemory):
        store, run_id = self.store, self.run_id
        root = self.location[0]
        snapshot_id = uuid4().hex
        owner = asyncio.current_task()
        window = {}

        def checkpoint():
            if memory.exceeded.is_set():
                raise MentorError("IMPORT_MEMORY_LIMIT", "The import reached the process tree memory limit")
            if owner.cancelling() or (stopping is not None and stopping.is_set()):
                raise asyncio.CancelledError

        def check_window():
            checkpoint()
            # Insertion order is plan order, including when several tasks fail together.
            for task in window.values():
                if task.done() and not task.cancelled() and (error := task.exception()) is not None:
                    raise error

        async def ready(index):
            while True:
                check_window()
                if window[index].done():
                    return window[index].result()
                await asyncio.wait(
                    [memory.wakeup, *(task for task in window.values() if not task.done())],
                    return_when=asyncio.FIRST_COMPLETED,
                )

        checkpoint()
        repo = Repo.capture(self.location)
        checkpoint()
        store.phase(run_id, "planning")
        analyzer = analyzer_factory(root)

        def request(program_id: str) -> Request:
            return Request(
                schemaVersion=SCHEMA_VERSION, featuresVersion=FEATURES_VERSION,
                policyVersion=POLICY_VERSION, runId=run_id,
                repoRoot=str(root), commit=repo.commit, programId=program_id,
            )

        manifest = Manifest(repo, checkpoint)
        checkpoint()
        window[-1] = asyncio.create_task(analyzer.invoke(request("tsconfig.json"), planning=True))
        try:
            plan = await ready(-1)
            del window[-1]
            checkpoint()
            validate_plan(plan, repo)
            manifest.merge(plan)
            checkpoint()
            store.stage(repo, run_id, snapshot_id, plan)
            stager = Stager(store, snapshot_id, repo, plan, checkpoint)
            next_program = 0
            for index in range(len(plan.programs)):
                check_window()
                while next_program < len(plan.programs) and len(window) < memory.jobs:
                    window[next_program] = asyncio.create_task(analyzer.invoke(request(plan.programs[next_program])))
                    next_program += 1
                result = await ready(index)
                manifest.merge(result)
                stager.add(result, manifest)
                del result, window[index]
        except BaseException:
            if window:
                await _cancel_analyzers(window.values())
            raise

        checkpoint()
        store.phase(run_id, "verifying")
        coverage = stager.coverage()
        manifest.verify(analyzer.lib)
        if analyzer.artifact_hash() != analyzer.artifact:
            raise MentorError("INPUT_CHANGED", "The analyzer changed during import")
        fingerprint = manifest.fingerprint(plan, analyzer.artifact)
        resolution_fingerprint = manifest.resolution_fingerprint(analyzer.artifact)
        checkpoint()
        repo.verify_state()
        checkpoint()
        store.phase(run_id, "publishing")
        published, state = store.publish(
            repo, run_id, snapshot_id, fingerprint, coverage,
            resolution_fingerprint=resolution_fingerprint, checkpoint=checkpoint,
        )
        return {
            "repoId": repo.id, "commit": repo.commit, "snapshotId": published, "runId": run_id,
            "state": state, "environmentFingerprint": fingerprint, "coverage": coverage,
        }


@contextmanager
def reserve_import(target: Path, data: Path | Store):
    location = Repo.locate(target)
    directory = data.directory if isinstance(data, Store) else data.resolve()
    if any(directory.is_relative_to(forbidden) for forbidden in location):
        raise MentorError("INPUT_BOUNDARY", "The data directory must be outside the target repository")
    store = data if isinstance(data, Store) else Store(directory)
    root = location[0]
    run = ImportRun(store, location, Repo.id_for(root), uuid4().hex)
    with store.reserve_import(run.repo_id, run.run_id, root.name):
        yield run


async def import_repo(target: Path, data_dir: Path, *, analyzer_factory=Analyzer,
                      analyzer_jobs: int = DEFAULT_ANALYZER_JOBS):
    with reserve_import(target, data_dir) as run:
        return await run.execute(analyzer_factory=analyzer_factory, analyzer_jobs=analyzer_jobs)


class BackgroundImports:
    """Run imports on an event loop separate from HTTP, including synchronous staging."""

    def __init__(self, store: Store, analyzer_jobs: int = DEFAULT_ANALYZER_JOBS):
        self.store = store
        self.analyzer_jobs = analyzer_jobs
        self._stopping = Event()
        self._gate = Lock()
        self._loop = None
        self._thread = None
        self._active = set()

    def start(self):
        if self._loop is not None and self._loop.is_closed():
            self._stopping.clear()
        self._loop = asyncio.new_event_loop()
        self._thread = Thread(target=self._loop.run_forever, name="codementor-imports")
        self._thread.start()

    def _require_running(self):
        if self._stopping.is_set() or self._loop is None:
            raise MentorError("IMPORT_INTERRUPTED", "The import service is unavailable", 503)

    def submit(self, target: Path):
        self._require_running()
        with ExitStack() as pending:
            run = pending.enter_context(reserve_import(target, self.store))
            held = pending.pop_all()
        try:
            with self._gate:
                self._require_running()
                operation = self._run(run, held)
                try:
                    asyncio.run_coroutine_threadsafe(operation, self._loop)
                except Exception:
                    operation.close()
                    raise
        except Exception as cause:
            with held:
                error = cause if isinstance(cause, MentorError) else import_failed()
                self.store.fail(run.run_id, error)
            raise error from None
        return {"runId": run.run_id, "repoId": run.repo_id}

    async def _run(self, run: ImportRun, held: ExitStack):
        task = asyncio.current_task()
        self._active.add(task)
        try:
            with held:
                await run.execute(stopping=self._stopping, analyzer_jobs=self.analyzer_jobs)
        except (MentorError, asyncio.CancelledError):
            pass
        except Exception:
            logging.getLogger(__name__).error("Could not finalize import %s", run.run_id)
        finally:
            self._active.remove(task)

    def stop(self):
        with self._gate:
            if not self._stopping.is_set():
                self._stopping.set()
                if self._loop is not None:
                    self._loop.call_soon_threadsafe(self._cancel_active)

    def _cancel_active(self):
        # A queued run acquires cleanup ownership inside _run and sees the stop
        # flag before any work. Cancelling it earlier would bypass that cleanup.
        for task in self._active:
            task.cancel()

    async def _drain(self):
        await asyncio.gather(*(asyncio.all_tasks() - {asyncio.current_task()}), return_exceptions=True)

    def close(self):
        self.stop()
        if self._loop is not None and not self._loop.is_closed():
            asyncio.run_coroutine_threadsafe(self._drain(), self._loop).result()
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._thread.join()
            self._loop.close()
