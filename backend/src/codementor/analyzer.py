import asyncio
import hashlib
import os
import shutil
import signal
from pathlib import Path

from pydantic import ValidationError

from .errors import MentorError
from .protocol import SCHEMA_VERSION, Failure, PlanSuccess, Request, Success
from .repository import POLICY_PATH

STDOUT_LIMIT = 192 * 1024 * 1024
STDERR_LIMIT = 256 * 1024
ANALYZER_TIMEOUT = 180
EXIT_CODES = {
    "PROTOCOL_ERROR": 2, "CONFIG_ERROR": 3, "INPUT_BOUNDARY": 3, "INPUT_CHANGED": 3,
    "ANALYZER_INTERNAL": 4,
}
MESSAGES = {
    "PROTOCOL_ERROR": "The analyzer rejected the request",
    "CONFIG_ERROR": "The analyzer could not establish a TypeScript configuration",
    "INPUT_BOUNDARY": "A compiler input reached outside the permitted repository paths",
    "INPUT_CHANGED": "A compiler input changed during import",
    "ANALYZER_INTERNAL": "The analyzer encountered an internal error",
}


def _bad_protocol() -> MentorError:
    return MentorError("PROTOCOL_ERROR", f"Analyzer response failed protocol v{SCHEMA_VERSION} validation")


async def _reap(process, tasks=()):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    for task in tasks:
        task.cancel()

    async def drain():
        await asyncio.gather(*tasks, return_exceptions=True)
        # Drain the pipes so asyncio can reap and close its transports.
        await process.communicate()

    cleanup = asyncio.create_task(drain())
    try:
        await asyncio.shield(cleanup)
    except asyncio.CancelledError:
        await cleanup
        raise


class Analyzer:
    def __init__(
        self, root: Path, *, entry: Path | None = None, timeout: float = ANALYZER_TIMEOUT,
        stdout_limit: int = STDOUT_LIMIT, stderr_limit: int = STDERR_LIMIT,
    ):
        workspace = Path(__file__).resolve().parents[3]
        self.entry = (entry or workspace / "analyzer/dist/main.js").resolve()
        node = shutil.which("node")
        if not node or not self.entry.is_file():
            raise MentorError("ANALYZER_NOT_READY", "Build the CodeMentor analyzer and make Node 24 available")
        self.node = Path(node).resolve()
        if any(candidate.is_relative_to(root) for candidate in (self.entry, self.node)):
            raise MentorError("INPUT_BOUNDARY", "The analyzer and Node must live outside the target repository")
        self.lib = (workspace / "analyzer/node_modules/typescript/lib").resolve()
        if self.lib.is_relative_to(root) or not self.lib.is_dir():
            raise MentorError("ANALYZER_NOT_READY", "Install the CodeMentor analyzer's locked dependencies")
        self.timeout = timeout
        self.stdout_limit = stdout_limit
        self.stderr_limit = stderr_limit
        self.tool_files = [
            *sorted(self.entry.parent.glob("*.js")), POLICY_PATH,
            POLICY_PATH.with_name(f"v{SCHEMA_VERSION}.schema.json"),
        ]
        self.artifact = self.artifact_hash()

    def artifact_hash(self) -> str:
        digest = hashlib.sha256()
        for file in self.tool_files:
            digest.update(file.name.encode("utf-8") + b"\0")
            digest.update(hashlib.sha256(file.read_bytes()).digest())
        return digest.hexdigest()

    async def invoke(self, request: Request, *, planning: bool = False):
        # The child has no target cwd, target PATH lookup, or inherited Node preload settings.
        opening = asyncio.create_task(asyncio.create_subprocess_exec(
            str(self.node), str(self.entry), *(("--plan",) if planning else ()),
            cwd=self.entry.parent, env={"PATH": os.defpath, "LC_ALL": "C"},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, start_new_session=True,
        ))
        try:
            process = await asyncio.shield(opening)
        except asyncio.CancelledError:
            # Retain the process handle even if shutdown lands during spawn.
            try:
                process = await opening
            except OSError:
                pass
            else:
                await _reap(process)
            raise
        except OSError:
            raise MentorError("ANALYZER_NOT_READY", "The CodeMentor analyzer could not start") from None

        async def read(stream, limit: int, keep: bool):
            data = bytearray()
            size = 0
            while chunk := await stream.read(65536):
                size += len(chunk)
                if size > limit:
                    raise MentorError("ANALYZER_OUTPUT_LIMIT", "An analyzer pipe exceeded its size limit")
                if keep:
                    data.extend(chunk)
            return data

        async def send():
            try:
                process.stdin.write(request.model_dump_json().encode("utf-8"))
                await process.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                process.stdin.close()

        tasks = [
            asyncio.create_task(read(process.stdout, self.stdout_limit, True)),
            asyncio.create_task(read(process.stderr, self.stderr_limit, False)),
            asyncio.create_task(send()),
            asyncio.create_task(process.wait()),
        ]
        try:
            async with asyncio.timeout(self.timeout):
                data, _, _, status = await asyncio.gather(*tasks)
        except BaseException as error:
            await _reap(process, tasks)
            if isinstance(error, TimeoutError):
                raise MentorError("ANALYZER_TIMEOUT", "The analyzer timed out") from None
            raise

        if status < 0:
            raise MentorError("ANALYZER_SIGNAL", "The analyzer was interrupted by a signal")
        if status not in (0, 2, 3, 4):
            raise MentorError("ANALYZER_EXIT", "The analyzer exited unexpectedly")
        model = (PlanSuccess if planning else Success) if status == 0 else Failure
        try:
            response = model.model_validate_json(data)
        except (ValidationError, ValueError):
            raise _bad_protocol() from None
        identity = request.model_dump(exclude={"repoRoot"})
        if any(getattr(response, field) != value for field, value in identity.items()):
            raise _bad_protocol()
        if status:
            if EXIT_CODES[response.errorCode] != status:
                raise _bad_protocol()
            codes = sorted({item.code for item in response.diagnostics if item.severity == "fatal"})
            message = MESSAGES[response.errorCode]
            if codes:
                message += " (" + ", ".join(codes) + ")"
            raise MentorError(response.errorCode, message)
        return response
