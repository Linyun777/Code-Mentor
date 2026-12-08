import hashlib
import json
import os
import re
import stat
import subprocess
from bisect import bisect_right
from dataclasses import dataclass
from pathlib import Path

from .errors import MentorError
from .protocol import Range, check_relative

POLICY_PATH = Path(__file__).with_name("spec") / "policy-v1.json"
POLICY = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
EXCLUDED = set(POLICY["excludedDirectories"])
PRIVATE = tuple(re.compile(rule, re.I | re.ASCII) for rule in POLICY["privatePatterns"])
SECRET = {code: re.compile(rule, re.ASCII) for code, rule in POLICY["secretRules"].items()}
FILE_POLICY_VERSION = 1
ENGINEERING_SUFFIXES = frozenset({
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss", ".sass",
    ".less", ".html", ".svg", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".xml", ".md", ".mdx",
    ".py", ".sh", ".sql", ".prisma", ".graphql", ".gql", ".lock",
})
ENGINEERING_NAMES = frozenset({"Dockerfile", "Makefile", "LICENSE", ".gitignore", ".gitattributes", ".editorconfig"})
PRIVATE_PATH = re.compile(r"(?:^|[._-])(?:private|secrets?|credentials?)(?:[._-]|$)", re.I | re.ASCII)
PRIVATE_DIRECTORIES = {".ssh", ".aws", ".gnupg", ".kube"}

GIT_ENV = {
    "PATH": os.defpath,
    "GIT_OPTIONAL_LOCKS": "0",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_TERMINAL_PROMPT": "0",
    "LC_ALL": "C",
}


def private(part: str) -> bool:
    return any(rule.search(part) for rule in PRIVATE) or secret_rule(part) is not None


def is_business(path: str) -> bool:
    parts = path.split("/")
    return (
        path.endswith((".ts", ".tsx")) and not path.endswith(".d.ts")
        and not EXCLUDED.intersection(parts[:-1]) and not any(map(private, parts))
    )


def disclosed_path(relative: str) -> bool:
    parts = relative.split("/")
    return (
        not EXCLUDED.intersection(part.lower() for part in parts[:-1])
        and not any(private(part) or PRIVATE_PATH.search(part) or part.lower() in PRIVATE_DIRECTORIES for part in parts)
        and (parts[-1] in ENGINEERING_NAMES or Path(parts[-1]).suffix.lower() in ENGINEERING_SUFFIXES)
    )


def decode(raw: bytes) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise MentorError("CONFIG_ERROR", "An indexed file is not valid UTF-8") from None


def secret_rule(text: str) -> str | None:
    return next((code for code, rule in SECRET.items() if rule.search(text)), None)


class SourceRanges:
    def __init__(self, text: str):
        self.length = len(text.encode("utf-16-le")) // 2
        # Count astral code points once while walking through line breaks.
        self.starts = [0]
        extra = 0
        previous = 0
        for match in re.finditer(r"\r\n|\r|\n", text):
            extra += sum(ord(char) > 0xFFFF for char in text[previous:match.end()])
            self.starts.append(match.end() + extra)
            previous = match.end()

    def position(self, offset: int) -> tuple[int, int]:
        line = bisect_right(self.starts, offset)
        return line, offset - self.starts[line - 1] + 1

    def valid(self, span: Range) -> bool:
        return (
            span.endOffset <= self.length
            and self.position(span.startOffset) == (span.startLineNumber, span.startColumn)
            and self.position(span.endOffset) == (span.endLineNumber, span.endColumn)
        )


@dataclass(frozen=True)
class Blob:
    mode: str
    oid: str

    def matches(self, raw: bytes) -> bool:
        digest = hashlib.sha1(usedforsecurity=False) if len(self.oid) == 40 else hashlib.sha256()
        digest.update(f"blob {len(raw)}\0".encode("ascii"))
        digest.update(raw)
        return digest.hexdigest() == self.oid


def git(root: Path, *args: str, allow_absent: bool = False, code: str = "GIT_STATE_UNKNOWN") -> bytes:
    try:
        result = subprocess.run(
            [
                "git", "-C", str(root), "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
                "-c", "diff.external=", "-c", "core.hooksPath=" + os.devnull, *args,
            ],
            env=GIT_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=30, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        raise MentorError(code, "Git could not verify repository state") from None
    if allow_absent and result.returncode == 1:
        return b""
    if result.returncode:
        raise MentorError(code, "Git could not verify repository state")
    return result.stdout


def _path(raw: bytes) -> str:
    try:
        return check_relative(raw.decode("utf-8"))
    except (ValueError, UnicodeError):
        raise MentorError("INPUT_BOUNDARY", "Git contains a path outside the supported POSIX namespace") from None


def _safe_config(root: Path, visited: set[Path]):
    if root in visited:
        raise MentorError("GIT_STATE_UNKNOWN", "Git submodule roots could not be verified")
    visited.add(root)
    config = git(root, "config", "--null", "--list")
    for entry in config.split(b"\0"):
        name = entry.split(b"\n", 1)[0].lower()
        if name.startswith(b"filter.") and name.endswith((b".clean", b".process", b".smudge")):
            raise MentorError("GIT_STATE_UNKNOWN", "Git config declares an executable content filter")
    flags = git(root, "ls-files", "--stage", "-z").split(b"\0")
    reader = RepoReader(root)
    for entry in flags:
        if not entry.startswith(b"160000 "):
            continue
        relative = _path(entry.split(b"\t", 1)[1])
        located = reader.lookup(relative)
        if located is None or located[1] != "d":
            continue
        nested = root / located[0]
        if not (nested / ".git").exists():
            continue
        reported = git(nested, "rev-parse", "--show-toplevel").decode("utf-8").removesuffix("\n")
        if Path(reported) != nested:
            raise MentorError("GIT_STATE_UNKNOWN", "Git submodule roots could not be verified")
        if nested not in visited:
            _safe_config(nested, visited)


@dataclass(frozen=True)
class Repo:
    root: Path
    git_dir: Path
    common_dir: Path
    commit: str
    tree: dict[str, Blob]

    @property
    def id(self) -> str:
        return self.id_for(self.root)

    @staticmethod
    def id_for(root: Path) -> str:
        return hashlib.sha256(os.fsencode(root)).hexdigest()

    @classmethod
    def locate(cls, target: Path) -> tuple[Path, Path, Path]:
        try:
            root = target.resolve()
        except (OSError, RuntimeError, ValueError):
            raise MentorError("INVALID_REPO", "Choose an existing Git repository root", 422) from None
        if not root.is_dir() or root == root.parent:
            raise MentorError("INVALID_REPO", "Choose an existing Git repository root", 422)
        reported = git(root, "rev-parse", "--show-toplevel", code="INVALID_REPO")
        if Path(os.fsdecode(reported).removesuffix("\n")).resolve() != root:
            raise MentorError("INVALID_REPO", "Choose the Git top-level directory", 422)
        git_dir = Path(os.fsdecode(git(root, "rev-parse", "--absolute-git-dir")).removesuffix("\n")).resolve()
        common = Path(os.fsdecode(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"))
                      .removesuffix("\n")).resolve()
        return root, git_dir, common

    @classmethod
    def capture(cls, location: tuple[Path, Path, Path]) -> "Repo":
        root, git_dir, common = location
        commit = cls.check_state(root, git_dir)
        tree = {}
        for entry in git(root, "ls-tree", "-rz", "--full-tree", commit).split(b"\0"):
            if not entry:
                continue
            metadata, file = entry.split(b"\t", 1)
            mode, kind, oid = metadata.decode("ascii").split()
            if kind == "blob" and mode in ("100644", "100755"):
                tree[_path(file)] = Blob(mode, oid)
        return cls(root, git_dir, common, commit, tree)

    @staticmethod
    def check_state(root: Path, git_dir: Path) -> str:
        operations = (
            "MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD",
            "BISECT_START", "sequencer",
        )
        if any(os.path.lexists(git_dir / name) for name in operations):
            raise MentorError("GIT_OPERATION_ACTIVE", "A Git operation is in progress")
        head = git(root, "rev-parse", "--verify", "HEAD^{commit}", code="NO_COMMIT").strip()
        if not re.fullmatch(rb"[0-9a-f]{40}(?:[0-9a-f]{24})?", head):
            raise MentorError("GIT_STATE_UNKNOWN", "Git did not report a complete commit ID")
        _safe_config(root, set())
        sparse = git(root, "config", "--type=bool", "--get", "core.sparseCheckout", allow_absent=True)
        hidden = any(
            entry[:1] == b"S" or entry[:1].islower()
            for entry in git(root, "ls-files", "-v", "-z").split(b"\0")
        )
        if sparse.strip() == b"true" or hidden:
            raise MentorError("GIT_STATE_UNKNOWN", "Sparse or hidden index entries cannot be verified")
        changes = git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all",
                      "--ignore-submodules=none").split(b"\0")
        counts = dict(staged=0, unstaged=0, untracked=0, renamed=0, conflicted=0, submodule=0)
        gitlinks = {
            entry.split(b"\t", 1)[1] for entry in git(root, "ls-files", "--stage", "-z").split(b"\0")
            if entry.startswith(b"160000 ")
        } if any(changes) else set()
        rows = iter(changes)
        for entry in rows:
            if not entry:
                continue
            status = entry[:2]
            if status == b"??":
                counts["untracked"] += 1
                continue
            if status in {b"DD", b"AU", b"UD", b"UA", b"DU", b"AA", b"UU"}:
                counts["conflicted"] += 1
            if status[:1] != b" ":
                counts["staged"] += 1
            if status[1:2] != b" ":
                counts["unstaged"] += 1
            if entry[3:] in gitlinks:
                counts["submodule"] += 1
            if b"R" in status or b"C" in status:
                counts["renamed"] += 1
                next(rows, None)
        if any(counts.values()):
            raise MentorError("DIRTY_TREE", "Publish from a clean, committed HEAD", changes=counts)
        if git(root, "rev-parse", "--verify", "HEAD^{commit}").strip() != head:
            raise MentorError("INPUT_CHANGED", "HEAD changed while checking repository state")
        return head.decode("ascii")

    def verify_state(self):
        try:
            current = self.locate(self.root)
            commit = self.check_state(self.root, self.git_dir)
        except MentorError:
            raise MentorError("INPUT_CHANGED", "Repository state changed during import") from None
        if current != (self.root, self.git_dir, self.common_dir) or commit != self.commit:
            raise MentorError("INPUT_CHANGED", "Repository state changed during import")

    def renames_from(self, previous: str | None) -> tuple[str, list[tuple[str, str, int]]]:
        if previous is None or previous == self.commit:
            return "not_requested", []
        if not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", previous):
            return "hintsUnavailable", []
        try:
            raw = git(self.root, "diff", "--no-ext-diff", "--no-textconv", "--find-renames=50%",
                      "--name-status", "-z", previous, self.commit, "--")
            records = iter(raw.split(b"\0"))
            hints = []
            for status in records:
                if not status:
                    break
                before = next(records)
                after = next(records) if status[:1] in (b"R", b"C") else None
                if status[:1] != b"R":
                    continue
                try:
                    old_path, new_path = _path(before), _path(after)
                except MentorError:
                    continue
                if disclosed_path(old_path) and disclosed_path(new_path) and new_path in self.tree:
                    hints.append((old_path, new_path, int(status[1:])))
            return "available", hints
        except (MentorError, StopIteration, ValueError):
            return "hintsUnavailable", []


class RepoReader:
    """Reobserve the same POSIX paths as the TypeScript host without following unchecked links."""

    def __init__(self, root: Path):
        self.root = root
        self._lookups: dict[str, tuple[str, str] | None] = {".": (".", "d")}

    def lookup(self, relative: str) -> tuple[str, str] | None:
        if relative in self._lookups:
            return self._lookups[relative]
        parent, _, name = relative.rpartition("/")
        result = None
        if name != ".git" and not private(name):
            enclosing = self.lookup(parent or ".")
            if enclosing and enclosing[1] == "d":
                result = self._follow(Path(enclosing[0]) / name, frozenset())
        self._lookups[relative] = result
        return result

    def _follow(self, relative: Path, links: frozenset[Path]) -> tuple[str, str] | None:
        absolute = self.root / relative
        try:
            mode = absolute.lstat().st_mode
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError:
            raise MentorError("INPUT_BOUNDARY", "Cannot verify repository path ownership") from None
        if not stat.S_ISLNK(mode):
            kind = "d" if stat.S_ISDIR(mode) else "f" if stat.S_ISREG(mode) else "x"
            return relative.as_posix(), kind
        if relative in links or len(links) >= 40:
            raise MentorError("INPUT_BOUNDARY", "Cannot verify a symbolic link")
        try:
            destination = os.readlink(absolute)
            target = Path(os.path.normpath(absolute.parent / destination)).relative_to(self.root)
            absolute_target = destination.startswith("/")
            if "\\" in destination or (
                absolute_target and destination != str(self.root) and not destination.startswith(str(self.root) + "/")
            ):
                raise ValueError
            if target != Path("."):
                check_relative(target.as_posix())
        except (ValueError, OSError):
            raise MentorError("INPUT_BOUNDARY", "A symbolic link escapes the repository") from None
        suffix = destination[len(str(self.root)):] if absolute_target else destination
        resolved = Path(".") if absolute_target else relative.parent
        entry = (resolved.as_posix(), "d")
        for part in suffix.split("/"):
            if not part:
                continue
            if entry is None or entry[1] != "d":
                return None
            if part == ".":
                continue
            if part == "..":
                resolved = Path(entry[0])
                if resolved == Path("."):
                    raise MentorError("INPUT_BOUNDARY", "A symbolic link escapes the repository")
                entry = (resolved.parent.as_posix(), "d")
                continue
            try:
                check_relative(part)
            except ValueError:
                raise MentorError("INPUT_BOUNDARY", "Cannot verify a symbolic link") from None
            if part == ".git" or private(part):
                raise MentorError("INPUT_BOUNDARY", "A symbolic link reaches a protected path")
            entry = self._follow(Path(entry[0]) / part, links | {relative})
        return entry

    def _open(self, relative: str, directory: bool) -> int:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        descriptor = os.open(self.root, flags | os.O_DIRECTORY)
        try:
            parts = Path(relative).parts
            for index, component in enumerate(parts):
                needs_directory = directory or index < len(parts) - 1
                next_descriptor = os.open(
                    component, flags | (os.O_DIRECTORY if needs_directory else 0), dir_fd=descriptor,
                )
                os.close(descriptor)
                descriptor = next_descriptor
            return descriptor
        except BaseException:
            os.close(descriptor)
            raise

    def read(self, resolved: str) -> bytes:
        try:
            descriptor = self._open(resolved, directory=False)
            with os.fdopen(descriptor, "rb") as stream:
                if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                    raise OSError
                return stream.read()
        except OSError:
            raise MentorError("INPUT_CHANGED", "A captured input could not be read again") from None

    def listing(self, resolved: str) -> list[str]:
        try:
            descriptor = self._open(resolved, directory=True)
            try:
                with os.scandir(descriptor) as items:
                    return sorted(
                        ("l" if item.is_symlink() else "d" if item.is_dir(follow_symlinks=False)
                         else "f" if item.is_file(follow_symlinks=False) else "x") + ":" + item.name
                        for item in items if item.name != ".git" and not private(item.name)
                    )
            finally:
                os.close(descriptor)
        except OSError:
            raise MentorError("INPUT_CHANGED", "A captured directory could not be read again") from None
