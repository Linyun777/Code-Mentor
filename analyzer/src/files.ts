import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { AnalysisError, cmp, hash, isRelative, readSpec, type Input, type InputKind } from "./protocol.js";

interface Policy {
  version: number;
  excludedDirectories: string[];
  privatePatterns: string[];
  secretRules: Record<string, string>;
}
const policy: Policy = JSON.parse(readSpec("policy-v1.json"));
const privatePatterns = policy.privatePatterns.map((rule) => new RegExp(rule, "iu"));
const secretPatterns = Object.values(policy.secretRules).map((rule) => new RegExp(rule, "gu"));
const secretNames = Object.values(policy.secretRules).map((rule) => new RegExp(rule, "u"));
const excluded = new Set(policy.excludedDirectories);
const libRoot = fs.realpathSync(path.dirname(ts.getDefaultLibFilePath({})));
const toolNames = new Set(fs.readdirSync(libRoot).filter((name) => /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/u.test(name)));
const utf8 = new TextDecoder("utf-8", { fatal: true });
const decode = (bytes: Uint8Array) => utf8.decode(bytes);

export const privateName = (part: string) =>
  privatePatterns.some((rule) => rule.test(part)) || secretNames.some((rule) => rule.test(part));
export const excludedDirectory = (part: string) => excluded.has(part) || privateName(part);
export function isBusiness(file: string): boolean {
  const parts = file.split("/");
  return /\.tsx?$/u.test(file) && !file.endsWith(".d.ts") &&
    !parts.slice(0, -1).some((part) => excluded.has(part)) && !parts.some(privateName);
}

export function safeLabel(value: string, fallback = "[redacted]"): string {
  const clean = secretPatterns.reduce((text, rule) => text.replace(rule, "[redacted]"), value)
    .replace(/[\x00-\x1f\x7f]/gu, " ").trim();
  return Array.from(clean).slice(0, 512).join("") || fallback;
}

function git(root: string, ...args: string[]): Buffer {
  const env = {
    PATH: "/usr/bin:/bin",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  try {
    return execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", ...args], {
      env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    throw new AnalysisError("INPUT_CHANGED");
  }
}

export function trackedFiles(root: string, commit: string): Map<string, string> {
  let canonical: string;
  try {
    canonical = fs.realpathSync(root);
  } catch {
    throw new AnalysisError("INPUT_BOUNDARY");
  }
  if (canonical !== root || decode(git(root, "rev-parse", "--show-toplevel")).replace(/\n$/u, "") !== root) {
    throw new AnalysisError("INPUT_BOUNDARY");
  }
  if (decode(git(root, "rev-parse", "--verify", "HEAD")).trim() !== commit) {
    throw new AnalysisError("INPUT_CHANGED");
  }
  const tracked = new Map<string, string>();
  for (const line of decode(git(root, "ls-tree", "-rz", "--full-tree", commit)).split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    const [mode] = line.slice(0, tab).split(" ");
    const file = line.slice(tab + 1);
    if (!isRelative(file)) throw new AnalysisError("INPUT_BOUNDARY");
    if (mode === "100644" || mode === "100755") tracked.set(file, mode);
  }
  return tracked;
}

type Entry = { absolute: string; directory: boolean; file: boolean };
type Read = { text: string; contentHash: string };
type Listing = { files: string[]; directories: string[]; members: string[] };

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT" ||
    (error as NodeJS.ErrnoException).code === "ENOTDIR";
}

/** All CompilerHost I/O, including unsuccessful lookups, passes through this cache. */
export class ControlledFiles {
  readonly inputs = new Map<string, Input>();
  private readonly hiddenPaths = new Map<string, boolean>();
  private readonly lookups = new Map<string, Entry | undefined>();
  private readonly reads = new Map<string, Read>();
  private readonly listings = new Map<string, Listing>();

  constructor(readonly root: string) {}

  relative(absolute: string): string | undefined {
    const normalized = path.resolve(this.root, absolute);
    if (normalized === this.root) return ".";
    if (!normalized.startsWith(this.root + "/")) return undefined;
    const relative = normalized.slice(this.root.length + 1);
    if (!isRelative(relative)) throw new AnalysisError("INPUT_BOUNDARY");
    return relative;
  }

  private hidden(relative: string): boolean {
    if (relative === ".") return false;
    const cached = this.hiddenPaths.get(relative);
    if (cached !== undefined) return cached;
    const separator = relative.lastIndexOf("/");
    const name = relative.slice(separator + 1);
    const hidden = name === ".git" || privateName(name) ||
      (separator >= 0 && this.hidden(relative.slice(0, separator)));
    this.hiddenPaths.set(relative, hidden);
    return hidden;
  }

  private accessPath(absolute: string): string | undefined {
    const relative = this.relative(absolute);
    return relative !== undefined && !this.hidden(relative) ? relative : undefined;
  }

  explicit(base: string, name: string): string {
    if (name.includes("\\") || /^[A-Za-z]:/u.test(name) || name.startsWith("//")) {
      throw new AnalysisError("INPUT_BOUNDARY");
    }
    const absolute = path.resolve(base, name);
    if (this.relative(absolute) === undefined) throw new AnalysisError("INPUT_BOUNDARY");
    const parts = name.split("/");
    if (parts.some((part, index) => /[*?]/u.test(part) && parts.slice(index + 1).includes(".."))) {
      throw new AnalysisError("INPUT_BOUNDARY");
    }
    // Check literal prefixes before TypeScript expands globs or substitutes path aliases.
    const wildcard = name.search(/[*?]/u);
    const prefix = wildcard < 0 ? name : name.slice(0, wildcard).replace(/[^/]*$/u, "");
    let prefixPath = base;
    let segments = prefix;
    if (path.isAbsolute(name)) {
      if (name !== this.root && !name.startsWith(this.root + "/")) throw new AnalysisError("INPUT_BOUNDARY");
      prefixPath = this.root;
      segments = prefix.slice(this.root.length);
    }
    for (const part of segments.split("/")) {
      if (!part || part === ".") continue;
      prefixPath = path.resolve(prefixPath, part);
      if (this.relative(prefixPath) === undefined) throw new AnalysisError("INPUT_BOUNDARY");
      this.directoryExists(prefixPath);
      this.fileExists(prefixPath);
    }
    return absolute;
  }

  private lookup(relative: string): Entry | undefined {
    if (this.lookups.has(relative)) return this.lookups.get(relative);
    let entry: Entry | undefined;
    if (relative === ".") {
      entry = { absolute: this.root, directory: true, file: false };
    } else {
      const separator = relative.lastIndexOf("/");
      const parent = separator < 0 ? "." : relative.slice(0, separator);
      const name = relative.slice(separator + 1);
      const parentEntry = this.lookup(parent);
      if (parentEntry?.directory) {
        entry = this.follow(path.join(parentEntry.absolute, name), new Set());
      }
    }
    this.lookups.set(relative, entry);
    return entry;
  }

  private follow(absolute: string, links: ReadonlySet<string>): Entry | undefined {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (!stat) return undefined;
    } catch (error) {
      if (absent(error)) return undefined;
      throw new AnalysisError("INPUT_BOUNDARY");
    }
    if (!stat.isSymbolicLink()) {
      return { absolute, directory: stat.isDirectory(), file: stat.isFile() };
    }
    if (links.has(absolute) || links.size >= 40) throw new AnalysisError("INPUT_BOUNDARY");
    let destination: string;
    try {
      destination = fs.readlinkSync(absolute);
    } catch {
      throw new AnalysisError("INPUT_BOUNDARY");
    }
    const absoluteTarget = path.isAbsolute(destination);
    const lexical = path.resolve(path.dirname(absolute), destination);
    if (this.relative(lexical) === undefined || destination.includes("\\") || (absoluteTarget &&
      destination !== this.root && !destination.startsWith(this.root + "/"))) {
      throw new AnalysisError("INPUT_BOUNDARY");
    }
    const target = absoluteTarget ? destination.slice(this.root.length) : destination;
    const chain = new Set([...links, absolute]);
    let entry: Entry | undefined = {
      absolute: absoluteTarget ? this.root : path.dirname(absolute), directory: true, file: false,
    };
    for (const part of target.split("/")) {
      if (!part) continue;
      if (!entry?.directory) return undefined;
      if (part === ".") continue;
      if (part === "..") {
        if (entry.absolute === this.root) throw new AnalysisError("INPUT_BOUNDARY");
        entry = { absolute: path.dirname(entry.absolute), directory: true, file: false };
        continue;
      }
      if (!isRelative(part) || part === ".git" || privateName(part)) throw new AnalysisError("INPUT_BOUNDARY");
      entry = this.follow(path.join(entry.absolute, part), chain);
    }
    return entry;
  }

  private observe(kind: InputKind, relative: string, entry?: Entry, read?: Read, listing?: Listing) {
    const key = `${kind}:${relative}`;
    if (this.inputs.has(key)) return;
    this.inputs.set(key, {
      kind, path: relative, exists: entry !== undefined,
      resolvedPath: entry && (kind === "tool" ? relative : this.relative(entry.absolute)) || null,
      contentHash: read?.contentHash ?? null, members: listing?.members ?? null,
    });
  }

  private tool(absolute: string): boolean {
    return path.dirname(absolute) === libRoot && toolNames.has(path.basename(absolute));
  }

  private load(absolute: string): Read {
    const cached = this.reads.get(absolute);
    if (cached) return cached;
    let bytes: Buffer;
    try {
      const descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
        fs.constants.O_NONBLOCK);
      try {
        if (!fs.fstatSync(descriptor).isFile()) throw new AnalysisError("INPUT_CHANGED");
        bytes = fs.readFileSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    } catch {
      throw new AnalysisError("INPUT_CHANGED");
    }
    let text: string;
    try {
      text = decode(bytes);
    } catch {
      throw new AnalysisError("CONFIG_ERROR");
    }
    const read = { text, contentHash: hash(bytes) };
    this.reads.set(absolute, read);
    return read;
  }

  private entry(absolute: string, kind: "file" | "directory"): Entry | undefined {
    const relative = this.accessPath(absolute);
    if (relative === undefined) return undefined;
    const found = this.lookup(relative);
    const entry = found?.[kind] ? found : undefined;
    this.observe(kind, relative, entry);
    return entry;
  }

  fileExists = (name: string): boolean => this.tool(name)
    ? this.readFile(name) !== undefined
    : this.entry(name, "file") !== undefined;
  directoryExists = (name: string): boolean => name === libRoot || this.entry(name, "directory") !== undefined;

  readFile = (name: string): string | undefined => {
    if (this.tool(name)) {
      const read = this.load(name);
      this.observe("tool", path.basename(name), { absolute: name, file: true, directory: false }, read);
      return read.text;
    }
    const relative = this.accessPath(name);
    if (relative === undefined) return undefined;
    const found = this.lookup(relative);
    const entry = found?.file ? found : undefined;
    const read = entry ? this.load(entry.absolute) : undefined;
    this.observe("read", relative, entry, read);
    return read?.text;
  };

  digest(name: string): string {
    const relative = this.relative(name);
    if (relative === undefined) throw new AnalysisError("INPUT_BOUNDARY");
    this.readFile(name);
    const contentHash = this.inputs.get(`read:${relative}`)?.contentHash;
    if (contentHash === undefined || contentHash === null) throw new AnalysisError("INPUT_CHANGED");
    return contentHash;
  }

  realpath = (name: string): string => {
    const relative = this.accessPath(name);
    if (relative === undefined) return name;
    const entry = this.lookup(relative);
    const kind = entry?.directory ? "directory" : "file";
    this.observe(kind, relative, entry?.[kind] ? entry : undefined);
    return entry?.absolute ?? name;
  };

  list = (name: string): Listing => {
    const empty = { files: [], directories: [], members: [] };
    const relative = this.accessPath(name);
    if (relative === undefined) return empty;
    const entry = this.entry(name, "directory");
    if (!entry) {
      this.observe("entries", relative);
      return empty;
    }
    let listing = this.listings.get(entry.absolute);
    if (!listing) {
      listing = { files: [], directories: [], members: [] };
      let members: fs.Dirent[];
      try {
        members = fs.readdirSync(entry.absolute, { withFileTypes: true });
      } catch {
        throw new AnalysisError("INPUT_CHANGED");
      }
      for (const member of members) {
        if (member.name === ".git" || privateName(member.name)) continue;
        const type = member.isSymbolicLink() ? "l" : member.isDirectory() ? "d" : member.isFile() ? "f" : "x";
        listing.members.push(`${type}:${member.name}`);
        if (type === "l") {
          const target = path.join(entry.absolute, member.name);
          if (this.directoryExists(target)) listing.directories.push(member.name);
          else if (this.fileExists(target)) listing.files.push(member.name);
        } else if (type === "d") listing.directories.push(member.name);
        else if (type === "f") listing.files.push(member.name);
      }
      listing.members.sort(cmp);
      this.listings.set(entry.absolute, listing);
    }
    this.observe("entries", relative, entry, undefined, listing);
    return listing;
  };

  getDirectories = (name: string): string[] => this.list(name).directories.map((member) => path.join(name, member));

  readDirectory = (
    name: string, extensions: readonly string[], exclusions: readonly string[] | undefined,
    inclusions: readonly string[] | undefined, depth?: number,
  ): string[] => {
    // Pinned Compiler API runtime primitive also used by ts.sys.readDirectory.
    const compiler = ts as typeof ts & {
      matchFiles(
        root: string, extensions: readonly string[], excludes: readonly string[] | undefined,
        includes: readonly string[] | undefined, caseSensitive: boolean, currentDirectory: string,
        depth: number | undefined, entries: (name: string) => Listing, realpath: (name: string) => string,
      ): string[];
    };
    return compiler.matchFiles(name, extensions, exclusions, inclusions, true, this.root, depth, this.list, this.realpath);
  };

  manifest(): Input[] {
    return [...this.inputs.values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.kind, b.kind));
  }

  getDefaultLibLocation = () => libRoot;
}
