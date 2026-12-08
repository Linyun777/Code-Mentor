import asyncio
import logging
import os
import subprocess
import sys
from pathlib import Path
from threading import Event, Thread

RSS_INTERVAL = 0.250
IMPORT_SOFT_KIB = 3584 * 1024
IMPORT_HARD_KIB = 4608 * 1024
GRAPH_LIMIT_KIB = 2400 * 1024


def process_table():
    output = subprocess.check_output(
        ["/bin/ps", "-axo", "pid=,ppid=,rss=", "-o", "comm="],
        text=True, env={"LC_ALL": "C"}, timeout=1,
    )
    rows = {}
    for line in output.splitlines():
        pid, parent, rss, *command = line.split(None, 3)
        rows[int(pid)] = int(parent), int(rss), bool(command and Path(command[0]).name == "node")
    return rows


def descendants(rows, root):
    children = {}
    for pid, (parent, _, _) in rows.items():
        children.setdefault(parent, []).append(pid)
    pending = [root]
    seen = set()
    while pending:
        pid = pending.pop()
        if pid not in seen:
            seen.add(pid)
            pending.extend(children.get(pid, []))
    return seen & rows.keys()


def tree_rss_kib(root):
    rows = process_table()
    if root not in rows:
        raise ValueError("The Core process is missing from the RSS sample")
    return sum(rows[pid][1] for pid in descendants(rows, root))


def graph_memory_high():
    if sys.platform != "darwin":
        return False
    rss = subprocess.check_output(["/bin/ps", "-o", "rss=", "-p", str(os.getpid())], timeout=1)
    return int(rss) >= GRAPH_LIMIT_KIB


class ImportMemory:
    def __init__(self, jobs: int):
        self._jobs = jobs
        self.serial = Event()
        self.exceeded = Event()
        self._stop = Event()
        self._loop = asyncio.get_running_loop()
        self.wakeup = self._loop.create_future()
        self._thread = Thread(target=self._sample, name="codementor-import-rss")

    @property
    def jobs(self) -> int:
        return 1 if self.serial.is_set() else self._jobs

    def _sample(self):
        root = os.getpid()
        while not self._stop.is_set():
            try:
                rss = tree_rss_kib(root)
            except (OSError, subprocess.SubprocessError, ValueError):
                self.serial.set()
                logging.getLogger(__name__).warning("Import RSS sampling is unavailable. Continuing with one analyzer job")
                return
            if rss >= IMPORT_HARD_KIB:
                self.exceeded.set()
                self._loop.call_soon_threadsafe(self.wakeup.set_result, None)
                return
            if rss >= IMPORT_SOFT_KIB:
                self.serial.set()
            self._stop.wait(RSS_INTERVAL)

    def __enter__(self):
        if sys.platform == "darwin":
            self._thread.start()
        else:
            self.serial.set()
            if self._jobs == 2:
                logging.getLogger(__name__).warning("Two analyzer jobs are unavailable on this platform. Using one job")
        return self

    def __exit__(self, *_):
        self._stop.set()
        if self._thread.ident is not None:
            self._thread.join()
