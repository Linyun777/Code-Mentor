import fcntl
import hashlib
import json
import os
import re
import sqlite3
import stat
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

from .errors import MentorError
from .protocol import POLICY_VERSION, SCHEMA_VERSION
from .repository import FILE_POLICY_VERSION, Repo, disclosed_path

DB_VERSION = 6
ALGORITHM_VERSION = 1
V1_DDL = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
V3_DDL = Path(__file__).with_name("evolution.sql").read_text(encoding="utf-8")
V4_DDL = Path(__file__).with_name("knowledge.sql").read_text(encoding="utf-8")
V5_DDL = Path(__file__).with_name("semantic.sql").read_text(encoding="utf-8")
V6_DDL = Path(__file__).with_name("investigation.sql").read_text(encoding="utf-8")
V2_RUN_COLUMNS = (
    "phase TEXT NOT NULL DEFAULT 'checking'",
    "programs_planned INTEGER",
    "programs_completed INTEGER",
    "error_details TEXT",
)
DIRTY_COUNTS = ("staged", "unstaged", "untracked", "renamed", "conflicted", "submodule")


def dump(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def key(*parts) -> str:
    return hashlib.sha256(dump(parts).encode("utf-8")).hexdigest()


def _safe_file(path: Path):
    try:
        info = path.lstat()
        # APFS can report zero links when a WAL sidecar or run lock is being unlinked.
        if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
            raise MentorError("DATA_DIR_ERROR", "Use a dedicated local data directory", 422)
    except FileNotFoundError:
        pass


def _error_details(error: MentorError) -> str | None:
    changes = error.details.get("changes")
    if error.code != "DIRTY_TREE" or not isinstance(changes, dict):
        return None
    counts = {kind: changes[kind] for kind in DIRTY_COUNTS
              if type(changes.get(kind)) is int and changes[kind] >= 0}
    return dump({"changes": counts}) if counts else None


def _apply_ddl(db, script: str):
    statement = ""
    for line in script.splitlines(keepends=True):
        statement += line
        if sqlite3.complete_statement(statement):
            db.execute(statement)
            statement = ""
    if statement.strip():
        raise sqlite3.OperationalError("Incomplete migration statement")


class Store:
    def __init__(self, directory: Path):
        self.directory = directory.resolve()
        self.path = self.directory / "snapshots.sqlite3"
        self.locks = self.directory / "locks"
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.locks.is_symlink():
            raise MentorError("DATA_DIR_ERROR", "Use a dedicated local data directory", 422)
        self.locks.mkdir(mode=0o700, exist_ok=True)
        try:
            descriptor = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(descriptor)
        # SQLite changes journal mode outside a transaction. Serialize that first
        # open so concurrent CLI and server starts see the same initialized store.
        with self._file_lock("schema", blocking=True), self.connect() as db:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version == 0:
                db.execute("PRAGMA journal_mode = WAL")
            if version != DB_VERSION:
                db.execute("BEGIN IMMEDIATE")
                version = db.execute("PRAGMA user_version").fetchone()[0]
                if version == 0:
                    _apply_ddl(db, V1_DDL)
                    version = 1
                if version == 1:
                    for column in V2_RUN_COLUMNS:
                        db.execute(f"ALTER TABLE runs ADD COLUMN {column}")
                    version = 2
                if version == 2:
                    _apply_ddl(db, V3_DDL)
                    version = 3
                if version == 3:
                    _apply_ddl(db, V4_DDL)
                    for table in ("claim_versions", "claim_evidence", "review_batches", "reviews", "review_evidence"):
                        for operation in ("UPDATE", "DELETE"):
                            db.execute(f"""
                                CREATE TRIGGER {table}_no_{operation.lower()} BEFORE {operation} ON {table}
                                BEGIN SELECT RAISE(ABORT, 'Knowledge history is append-only'); END
                            """)
                    version = 4
                if version == 4:
                    _apply_ddl(db, V5_DDL)
                    version = 5
                if version == 5:
                    _apply_ddl(db, V6_DDL)
                    version = 6
                if version != DB_VERSION:
                    raise MentorError("DB_VERSION", "This data directory uses an unsupported schema")
                db.execute(f"PRAGMA user_version = {version}")
                db.commit()
        self.recover()

    @contextmanager
    def connect(self, write: bool = False):
        for suffix in ("", "-wal", "-shm", "-journal"):
            _safe_file(self.path.with_name(self.path.name + suffix))
        db = None
        try:
            db = sqlite3.connect(self.path, isolation_level=None)
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA busy_timeout = 5000")
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("PRAGMA temp_store = MEMORY")
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db
            if write:
                db.commit()
        except sqlite3.OperationalError as error:
            if getattr(error, "sqlite_errorcode", 0) & 0xFF in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise MentorError("DB_BUSY", "The snapshot database is busy. Retry this operation", 503) from None
            raise
        finally:
            if db is not None:
                db.close()

    def lock(self, run_id: str, remove: bool = True):
        if not re.fullmatch(r"[a-f0-9]{32}", run_id):
            raise MentorError("DATA_DIR_ERROR", "The import lock path is invalid", 422)
        return self._file_lock(run_id, remove=remove)

    def semantic_lock(self):
        return self._file_lock("semantic")

    def ai_settings_lock(self):
        return self._file_lock("ai-settings", blocking=True)

    @contextmanager
    def heavy(self):
        with self._file_lock("heavy") as acquired:
            if not acquired:
                raise MentorError("RESOURCE_BUSY", "An import or comparison is already running. Retry this operation", 429)
            yield

    @contextmanager
    def _file_lock(self, name: str, *, remove: bool = False, blocking: bool = False):
        if self.locks.is_symlink():
            raise MentorError("DATA_DIR_ERROR", "The import lock path is invalid", 422)
        lock_path = self.locks / (name + ".lock")
        _safe_file(lock_path)
        descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
                return
            try:
                yield True
            finally:
                if remove:
                    lock_path.unlink(missing_ok=True)
        finally:
            os.close(descriptor)

    def _require_no_active_import(self, repo_id: str):
        with self.connect() as db:
            active = db.execute(
                "SELECT id FROM runs WHERE repo_id=? AND state='running' ORDER BY seq DESC LIMIT 1",
                (repo_id,),
            ).fetchone()
        if active:
            raise MentorError(
                "IMPORT_IN_PROGRESS", "An import for this repository is already running",
                repoId=repo_id, runId=active["id"],
            )

    @contextmanager
    def reserve_import(self, repo_id: str, run_id: str, name: str):
        if not re.fullmatch(r"[a-f0-9]{64}", repo_id):
            raise MentorError("DATA_DIR_ERROR", "The repository lock path is invalid", 422)
        deadline = time.monotonic() + 5
        with ExitStack() as held:
            while True:
                # Keep the lock inodes stable. The short registration lock protects the
                # gap between taking the repository lock and making the run visible.
                with self._file_lock(f"repo-{repo_id}.register") as ready:
                    if ready:
                        with ExitStack() as attempt:
                            if attempt.enter_context(self._file_lock(f"repo-{repo_id}")):
                                attempt.enter_context(self.heavy())
                                if not attempt.enter_context(self.lock(run_id)):
                                    raise MentorError("DB_BUSY", "Could not lock the import attempt", 503)
                                self.recover(repo_id)
                                try:
                                    self.register(run_id, repo_id, name)
                                except Exception as cause:
                                    error = cause if isinstance(cause, MentorError) else MentorError(
                                        "IMPORT_FAILED", "The import could not be registered",
                                    )
                                    with self.connect() as db:
                                        registered = db.execute(
                                            "SELECT 1 FROM runs WHERE id=? AND state='running'", (run_id,),
                                        ).fetchone()
                                    if registered:
                                        self.fail(run_id, error)
                                    raise error from None
                                held.enter_context(attempt.pop_all())
                                break
                        self._require_no_active_import(repo_id)
                if time.monotonic() >= deadline:
                    raise MentorError("DB_BUSY", "The import could not be registered. Retry this operation", 503)
                time.sleep(0.01)
            yield

    @contextmanager
    def reserve_review(self, repo_id: str):
        # Share the import lock and its registration handshake so a rejected
        # review can report the run that holds it.
        if not re.fullmatch(r"[a-f0-9]{64}", repo_id):
            raise MentorError("NOT_FOUND", "Repository was not found", 404)
        deadline = time.monotonic() + 5
        with ExitStack() as held:
            while True:
                with self._file_lock(f"repo-{repo_id}.register") as ready:
                    if ready:
                        with ExitStack() as attempt:
                            if attempt.enter_context(self._file_lock(f"repo-{repo_id}")):
                                held.enter_context(attempt.pop_all())
                                break
                        self._require_no_active_import(repo_id)
                if time.monotonic() >= deadline:
                    raise MentorError("DB_BUSY", "The repository is busy. Retry this operation", 503)
                time.sleep(0.01)
            yield

    def register(self, run_id: str, repo_id: str, name: str):
        with self.connect(write=True) as db:
            db.execute("INSERT OR IGNORE INTO repos (id, name) VALUES (?, ?)", (repo_id, name))
            db.execute(
                """INSERT INTO runs (id, repo_id, generation, state, programs_completed)
                   SELECT ?, id, generation, 'running', 0 FROM repos WHERE id = ?""",
                (run_id, repo_id),
            )

    def phase(self, run_id: str, phase: str):
        with self.connect(write=True) as db:
            db.execute("UPDATE runs SET phase=? WHERE id=? AND state='running'", (phase, run_id))

    def stage(self, repo: Repo, run_id: str, snapshot: str, plan):
        with self.connect() as db:
            previous = db.execute(
                """SELECT s.commit_id FROM repos r JOIN snapshots s ON s.id=r.current_snapshot
                   WHERE r.id=? AND s.state='published'""", (repo.id,),
            ).fetchone()
        previous_commit = previous[0] if previous else None
        rename_status, hints = repo.renames_from(previous_commit)
        with self.connect(write=True) as db:
            db.execute(
                """INSERT INTO snapshots (id, repo_id, run_id, commit_id, schema_version, policy_version, state,
                                          features_version, algorithm_version, file_policy_version, toolchain,
                                          rename_base_commit, rename_status)
                   VALUES (?, ?, ?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?)""",
                (snapshot, repo.id, run_id, repo.commit, SCHEMA_VERSION, POLICY_VERSION, plan.featuresVersion,
                 ALGORITHM_VERSION, FILE_POLICY_VERSION, dump(plan.toolVersions.model_dump()),
                 previous_commit, rename_status),
            )
            db.executemany(
                "INSERT INTO tracked_files VALUES (?, ?, ?, ?)",
                ((snapshot, name, blob.mode, blob.oid) for name, blob in repo.tree.items() if disclosed_path(name)),
            )
            db.executemany("INSERT INTO rename_hints VALUES (?, ?, ?, ?)",
                           ((snapshot, before, after, score) for before, after, score in hints))
            db.executemany("INSERT INTO programs (snapshot_id, id) VALUES (?, ?)",
                           ((snapshot, program) for program in plan.programs))
            db.executemany("INSERT INTO packages (snapshot_id, id, path) VALUES (?, ?, ?)",
                           ((snapshot, package.packageId, package.path) for package in plan.packages))
            db.execute(
                "UPDATE runs SET phase='analyzing', programs_planned=? WHERE id=?",
                (len(plan.programs), run_id),
            )

    @staticmethod
    def complete_program(db, snapshot: str):
        db.execute(
            """UPDATE runs SET programs_completed=programs_completed+1
               WHERE id=(SELECT run_id FROM snapshots WHERE id=?) AND state='running'""",
            (snapshot,),
        )

    @staticmethod
    def _delete_stage(db, run_id: str):
        snapshot = db.execute("SELECT id FROM snapshots WHERE run_id=? AND state='staging'",
                              (run_id,)).fetchone()
        if snapshot is None:
            return
        hashes = [row[0] for row in db.execute(
            "SELECT DISTINCT blob_hash FROM evidence WHERE snapshot_id=? AND blob_hash IS NOT NULL",
            (snapshot[0],),
        )]
        db.execute("DELETE FROM snapshots WHERE id=?", (snapshot[0],))
        db.executemany(
            "DELETE FROM blobs WHERE hash=? AND NOT EXISTS (SELECT 1 FROM evidence WHERE blob_hash=?)",
            ((value, value) for value in hashes),
        )

    def fail(self, run_id: str, error: MentorError):
        with self.connect(write=True) as db:
            updated = db.execute(
                """UPDATE runs SET state='failed', phase='done', error_code=?, error_message=?, error_details=?
                   WHERE id=? AND state='running'""",
                (error.code, str(error), _error_details(error), run_id),
            )
            if updated.rowcount:
                self._delete_stage(db, run_id)

    def recover(self, repo_id: str | None = None):
        sql = "SELECT id FROM runs WHERE state='running'"
        with self.connect() as db:
            running = db.execute(sql if repo_id is None else sql + " AND repo_id=?",
                                 () if repo_id is None else (repo_id,)).fetchall()
        for (run_id,) in running:
            with self.lock(run_id) as acquired:
                if acquired:
                    self.fail(run_id, MentorError("IMPORT_INTERRUPTED", "An interrupted import was recovered"))

    def _advance(self, db, repo: Repo, snapshot: str, generation: int):
        result = db.execute(
            "UPDATE repos SET current_snapshot=?, generation=generation+1 WHERE id=? AND generation=?",
            (snapshot, repo.id, generation),
        )
        if result.rowcount != 1:
            raise MentorError("SUPERSEDED", "A newer snapshot superseded this import")

    def publish(self, repo: Repo, run_id: str, snapshot: str, fingerprint: str, coverage: dict, *,
                resolution_fingerprint: str | None = None, checkpoint=None):
        with self.connect(write=True) as db:
            if checkpoint is not None:
                checkpoint()
            run = db.execute(
                """SELECT r.generation AS start, p.generation AS present, p.current_snapshot
                   FROM runs r JOIN repos p ON p.id = r.repo_id WHERE r.id=? AND r.state='running'""",
                (run_id,),
            ).fetchone()
            if run is None:
                raise MentorError("IMPORT_INTERRUPTED", "This import is no longer running")
            existing = db.execute(
                "SELECT id FROM snapshots WHERE repo_id=? AND commit_id=? AND fingerprint=? AND state='published'",
                (repo.id, repo.commit, fingerprint),
            ).fetchone()
            current_identity = existing and existing["id"] == run["current_snapshot"]
            if not current_identity and run["start"] != run["present"]:
                raise MentorError("SUPERSEDED", "A newer snapshot superseded this import")
            if existing:
                published = existing["id"]
                self._delete_stage(db, run_id)
                state = "reused"
            else:
                published = snapshot
                changed = db.execute(
                    """UPDATE snapshots SET state='published', fingerprint=?, coverage=?, resolution_fingerprint=?
                       WHERE id=? AND run_id=? AND state='staging'""",
                    (fingerprint, dump(coverage), resolution_fingerprint, snapshot, run_id),
                )
                if changed.rowcount != 1:
                    raise MentorError("IMPORT_INTERRUPTED", "The staged snapshot could not be published")
                state = "published"
            if not current_identity:
                self._advance(db, repo, published, run["start"])
            db.execute("UPDATE runs SET state=?, phase='done', snapshot_id=? WHERE id=?", (state, published, run_id))
            if checkpoint is not None:
                checkpoint()
        return published, state
