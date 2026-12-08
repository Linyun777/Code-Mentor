"""Prepare the current source checkout and hand the foreground to the local CLI."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "build" / "start"
CLI = ROOT / ".venv/bin/codementor"
PYTHON = CLI.with_name("python")
INPUTS = {
    "backend": (".python-version", "pyproject.toml", "uv.lock", "backend/src/**/*.py",
                "backend/src/**/*.sql", "backend/src/**/*.json"),
    "analyzer": ("analyzer/package.json", "analyzer/pnpm-lock.yaml", "analyzer/tsconfig.json",
                 "analyzer/src/**/*.ts", "backend/src/codementor/spec/*.json"),
    "web": ("web/package.json", "web/pnpm-lock.yaml", "web/pnpm-workspace.yaml", "web/tsconfig.json",
            "web/index.html", "web/vite.config.*", "web/src/**/*", "web/public/**/*"),
}


def output(args):
    result = subprocess.run(args, cwd=ROOT, capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else ""


def version(name):
    return output([name, "--version"]) if shutil.which(name) else ""


def supported_node(value):
    return bool(re.fullmatch(r"v24\.\d+\.\d+", value)) and tuple(map(int, value[1:].split("."))) >= (24, 22, 1)


def tool_checks():
    versions = {name: version(name) for name in ("git", "uv", "node", "pnpm")}
    interpreter = output(["uv", "python", "find", "3.12", "--offline", "--no-python-downloads"]) if versions["uv"] else shutil.which("python3.12")
    versions["python"] = output([interpreter, "--version"]) if interpreter else ""
    required = {"git": ("Git", ".+"), "uv": ("uv", ".+"), "python": ("Python 3.12", r"Python 3\.12\.\d+"),
                "node": ("Node >=24.22.1 <25", r"v24\.\d+\.\d+"), "pnpm": ("pnpm 12.10.1", r"12\.10\.1")}
    ok = True
    for name, (want, pattern) in required.items():
        value = versions[name]
        valid = re.fullmatch(pattern, value)
        if name == "node":
            valid = supported_node(value)
        if valid:
            print(value if name != "pnpm" else f"pnpm {value}")
        else:
            reason = f"版本不符（{value}）" if value else "缺少或无法运行"
            print(f"{name} {reason}，请安装 {want} 并确保可在本机使用。", file=sys.stderr)
            ok = False
    if not ok:
        raise SystemExit(1)
    return versions


def fingerprint(package):
    digest = hashlib.sha256()
    for pattern in (*INPUTS[package], "scripts/start.py"):
        for file in sorted(ROOT.glob(pattern)):
            if file.is_file() and not file.name.startswith(".env"):
                digest.update(str(file.relative_to(ROOT)).encode() + b"\0")
                digest.update(hashlib.sha256(file.read_bytes()).digest())
    return digest.hexdigest()


def tool_identity(path):
    file = Path(path)
    if file.is_file():
        stat = file.stat()
        return [str(file.resolve()), stat.st_size, stat.st_mtime_ns]


def outputs(package):
    if package == "backend":
        return [CLI, PYTHON]
    if package == "analyzer":
        base = ROOT / "analyzer"
        lib = base / "node_modules/typescript/lib"
        return [base / "dist/main.js", lib / "typescript.js", lib / "lib.d.ts",
                *sorted(lib.glob("lib.*.d.ts")), *sorted((base / "dist").glob("*.js"))]
    return [ROOT / "web/dist/index.html", *sorted((ROOT / "web/dist/assets").glob("*"))]


def stamp_file(package):
    return CACHE / (package + ".json")


def web_assets_ready():
    index = ROOT / "web/dist/index.html"
    urls = re.findall(r'(?:src|href)="([^"]+)"', index.read_text())
    return all((index.parent / url.lstrip("/")).is_file() for url in urls if not url.startswith("data:"))


def ready(package, digest, versions):
    try:
        stamp = json.loads(stamp_file(package).read_text())
    except (FileNotFoundError, ValueError):
        return False
    if stamp["inputs"] != digest or any(tool_identity(path) != identity for path, identity in stamp["tools"].items()):
        return False
    if any(val != stamp["versions"][key] for key, val in versions.items() if key in stamp["versions"]):
        return False
    if not all((ROOT / name).is_file() for name in stamp["outputs"]):
        return False
    if package == "backend":
        return os.access(CLI, os.X_OK) and output([str(PYTHON), "--version"]) == stamp["versions"]["python"]
    if package == "web":
        return web_assets_ready()
    return True


def run(step, args, cwd):
    print(f"准备 {step}", flush=True)
    result = subprocess.run(args, cwd=cwd)
    if result.returncode:
        raise SystemExit(f"{step} 失败（退出码 {result.returncode}）。请检查依赖缓存或网络，然后重试。")


def prepare(package, digest, versions):
    offline = ["--offline"] if os.environ.get("UV_OFFLINE", "").lower() in ("1", "true", "yes") else []
    stamp_file(package).unlink(missing_ok=True)
    if package == "backend":
        tools = ("uv",)
        keys = ("python", "uv")
        os.environ["UV_PROJECT_ENVIRONMENT"] = str(ROOT / ".venv")
        run("Python 环境", ["uv", "sync", "--locked", "--extra", "llm", "--python", "3.12",
                           "--no-python-downloads", *offline], ROOT)
    else:
        tools = keys = ("node", "pnpm")
        run(package + " 安装", ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", *offline], ROOT / package)
        if package == "web":
            # Inline config keeps Vite from loading project .env files.
            run("web 构建", ["node", "--input-type=module", "-e",
                            "import { build } from 'vite'; await build({envDir:false})"], ROOT / package)
        else:
            run("analyzer 构建", ["pnpm", "run", "build"], ROOT / package)
    files = outputs(package)
    if not all(file.is_file() for file in files):
        raise SystemExit(f"{package} 准备失败，缺少构建产物。")
    if package == "web" and not web_assets_ready():
        raise SystemExit("Web 入口引用的本地资源缺失，请重新构建。")
    stamp = {"inputs": digest, "versions": {key: versions[key] for key in keys},
             "tools": {shutil.which(tool): tool_identity(shutil.which(tool)) for tool in tools},
             "outputs": [str(file.relative_to(ROOT)) for file in files]}
    stamp_file(package).write_text(json.dumps(stamp))


def main():
    parser = argparse.ArgumentParser(prog="./scripts/start", allow_abbrev=False)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--analyzer-jobs", type=int, choices=(1, 2))
    parser.add_argument("--enable-semantic", action="store_true")
    parser.add_argument("--enable-investigations", action="store_true")
    args = parser.parse_args()
    if args.port is not None and not 0 <= args.port <= 65535:
        parser.error("--port 取值范围为 0–65535")
    if args.check and (args.enable_semantic or args.enable_investigations
                       or any(x is not None for x in (args.data_dir, args.port, args.analyzer_jobs))):
        parser.error("--check 请单独使用")
    os.environ.update(COREPACK_ENABLE_NETWORK="0", COREPACK_ENABLE_AUTO_PIN="0", UV_PYTHON_DOWNLOADS="never")
    if args.check:
        versions = tool_checks()
        for package in INPUTS:
            print(package, "就绪" if ready(package, fingerprint(package), versions) else "待准备，运行 ./scripts/start")
        return
    CACHE.mkdir(parents=True, exist_ok=True)
    with (CACHE / "prepare.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        versions = {"node": version("node")}
        checked = False
        for package in INPUTS:
            digest = fingerprint(package)
            if not ready(package, digest, versions):
                if not checked:
                    versions = tool_checks()
                    checked = True
                prepare(package, digest, versions)
    if not shutil.which("git") or not supported_node(version("node")):
        raise SystemExit("导入需要 Git 和 Node >=24.22.1 <25，请检查 PATH。")
    command = [str(CLI)]
    if args.data_dir is not None:
        command += ["--data-dir", str(args.data_dir)]
    command.append("serve")
    for key in ("port", "analyzer_jobs"):
        value = getattr(args, key)
        if value is not None:
            command += ["--" + key.replace("_", "-"), str(value)]
    for key in ("enable_semantic", "enable_investigations"):
        if getattr(args, key):
            command.append("--" + key.replace("_", "-"))
    sys.stdout.flush()
    os.execv(CLI, command)


if __name__ == "__main__":
    main()
