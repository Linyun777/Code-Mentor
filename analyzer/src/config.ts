import * as path from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { ControlledFiles, excludedDirectory, safeLabel } from "./files.js";
import { AnalysisError, cmp, isRelative, type Diagnostic, type Package } from "./protocol.js";

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): ObjectValue | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((part): part is string => typeof part === "string") : [];

function manifest(files: ControlledFiles, relative: string): ObjectValue {
  const content = files.readFile(relative);
  if (content === undefined) throw new AnalysisError("INPUT_CHANGED");
  try {
    const value = record(JSON.parse(content));
    if (value) return value;
  } catch {
    // Target text must not appear in diagnostics.
  }
  throw new AnalysisError("CONFIG_ERROR");
}

export function workspace(files: ControlledFiles, tracked: Map<string, string>): Package[] {
  const rootManifest = tracked.has("package.json") ? manifest(files, "package.json") : {};
  let patterns: string[] | undefined;
  if (tracked.has("pnpm-workspace.yaml")) {
    const content = files.readFile("pnpm-workspace.yaml");
    if (content === undefined) throw new AnalysisError("INPUT_CHANGED");
    let value: ObjectValue | undefined;
    try {
      value = record(parseYaml(content));
    } catch {
      throw new AnalysisError("CONFIG_ERROR");
    }
    if (value?.packages !== undefined) patterns = strings(value.packages);
  } else if (rootManifest.workspaces !== undefined) {
    patterns = strings(record(rootManifest.workspaces)?.packages ?? rootManifest.workspaces);
  }
  for (const pattern of patterns ?? []) {
    files.explicit(files.root, pattern.replace(/^!/u, ""));
  }
  for (const lock of ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "npm-shrinkwrap.json"]) {
    if (tracked.has(lock) && files.readFile(lock) === undefined) throw new AnalysisError("INPUT_CHANGED");
  }

  const packages: Package[] = [];
  const names = new Set<string>();
  for (const location of tracked.keys()) {
    if (path.basename(location) !== "package.json") continue;
    const folder = path.dirname(location);
    if (folder.split("/").some(excludedDirectory)) continue;
    if (folder !== "." && patterns !== undefined) {
      const matches = patterns.reduce((included, pattern) => {
        const negative = pattern.startsWith("!");
        const glob = pattern.replace(/^!|^\.\//gu, "").replace(/\/$/u, "");
        return path.posix.matchesGlob(folder, glob) ? !negative : included;
      }, false);
      if (!matches) continue;
    }
    const { name } = folder === "." ? rootManifest : manifest(files, location);
    if (typeof name !== "string" || !name) continue;
    const packageId = safeLabel(name);
    if (names.has(packageId)) throw new AnalysisError("CONFIG_ERROR");
    names.add(packageId);
    packages.push({ packageId, path: folder });
  }
  return packages.sort((a, b) => cmp(a.path, b.path));
}

function validateRaw(files: ControlledFiles, name: string, raw: ObjectValue) {
  const root = path.dirname(name);
  for (const field of ["include", "exclude", "files"]) {
    for (const part of strings(raw[field])) files.explicit(root, part);
  }
  for (const reference of Array.isArray(raw.references) ? raw.references : []) {
    const target = record(reference)?.path;
    if (typeof target === "string") files.explicit(root, target);
  }
  const extensions = typeof raw.extends === "string" ? [raw.extends] : strings(raw.extends);
  for (const extension of extensions) {
    if (extension.startsWith(".") || path.isAbsolute(extension) || extension.includes("\\") ||
        /^[A-Za-z]:/u.test(extension) || extension.split("/").includes("..")) {
      files.explicit(root, extension);
    }
  }
  const options = record(raw.compilerOptions);
  if (!options) return;
  if (typeof options.baseUrl === "string") files.explicit(root, options.baseUrl);
  for (const part of strings(options.typeRoots)) files.explicit(root, part);
}

export class Configs {
  private readonly raw = new Map<string, ObjectValue>();
  private readonly parsed = new Map<string, ts.ParsedCommandLine>();

  constructor(private readonly files: ControlledFiles, private readonly selecting: boolean) {}

  private read = (name: string): string | undefined => {
    const text = this.files.readFile(name);
    if (text !== undefined && path.basename(name) !== "package.json" && !this.raw.has(name)) {
      const result = ts.parseConfigFileTextToJson(name, text);
      const raw = record(result.config);
      if (raw) {
        validateRaw(this.files, name, raw);
        this.raw.set(name, raw);
      }
    }
    return text;
  };

  get = (name: string): ts.ParsedCommandLine => {
    const absolute = this.files.explicit(this.files.root, name);
    const cached = this.parsed.get(absolute);
    if (cached) return cached;
    const text = this.read(absolute);
    if (text === undefined) throw new AnalysisError("CONFIG_ERROR");
    const source: ts.TsConfigSourceFile = ts.parseJsonText(absolute, text);
    let errorFromHost: unknown;
    let parsed: ts.ParsedCommandLine;
    try {
      parsed = ts.parseJsonSourceFileConfigFileContent(source, {
        useCaseSensitiveFileNames: true,
        fileExists: this.files.fileExists,
        readFile: (file) => {
          try {
            return this.read(file);
          } catch (error) {
            errorFromHost ??= error;
            throw error;
          }
        },
        readDirectory: this.selecting ? () => [] : this.files.readDirectory,
      }, path.dirname(absolute), {}, absolute);
    } finally {
      if (errorFromHost) throw errorFromHost;
    }

    // These are the bases TypeScript uses for inherited paths and baseUrl.
    const options = parsed.options as ts.CompilerOptions & { pathsBasePath?: string };
    const pathsBase = options.baseUrl ?? options.pathsBasePath ?? path.dirname(absolute);
    for (const targets of Object.values(options.paths ?? {})) {
      for (const target of targets) this.files.explicit(pathsBase, target);
    }

    const relative = this.files.relative(absolute)!;
    const errors = parsed.errors.filter((error) => error.code !== 18003 &&
      !(error.code === 18002 && (parsed.projectReferences?.length ?? 0) > 0));
    if (errors.length) throw new AnalysisError("CONFIG_ERROR", errors.map((error): Diagnostic => ({
      code: `TS${error.code}`, severity: "fatal", path: relative, range: null, programId: relative,
      message: "TypeScript rejected this configuration",
    })));
    this.parsed.set(absolute, parsed);
    // A later config can override an inherited paths map. Validate the inherited map at its own base too.
    for (const base of source.extendedSourceFiles ?? []) {
      if (record(this.raw.get(base)?.compilerOptions)?.paths !== undefined) this.get(base);
    }
    return parsed;
  };

  references(parsed: ts.ParsedCommandLine): string[] {
    return (parsed.projectReferences ?? []).map((reference) => {
      const absolute = this.files.explicit(this.files.root, ts.resolveProjectReferencePath(reference));
      const canonical = this.files.relative(this.files.realpath(absolute));
      if (!canonical || !isRelative(canonical)) throw new AnalysisError("INPUT_BOUNDARY");
      return canonical;
    }).sort(cmp);
  }

  plan(tracked: Map<string, string>, packages: Package[]): string[] {
    const packageFolders = new Set(packages.map((item) => item.path));
    const seeds = [...tracked.keys()].filter((name) => !name.split("/").slice(0, -1).some(excludedDirectory) &&
      path.basename(name) === "tsconfig.json" &&
      (path.dirname(name) === "." || packageFolders.has(path.dirname(name)) ||
        tracked.has(path.join(path.dirname(name), "package.json"))));
    const programs = new Set<string>();
    const visiting = new Set<string>();
    const inherited = new Set<string>();
    const referenced = new Set<string>();
    const visit = (name: string) => {
      if (visiting.has(name) || !tracked.has(name)) throw new AnalysisError("CONFIG_ERROR");
      if (programs.has(name)) return;
      visiting.add(name);
      const parsed = this.get(name);
      const configFile = parsed.options.configFile as ts.TsConfigSourceFile | undefined;
      for (const base of configFile?.extendedSourceFiles ?? []) {
        const relative = this.files.relative(base);
        if (relative !== undefined) inherited.add(relative);
      }
      for (const child of this.references(parsed)) {
        referenced.add(child);
        visit(child);
      }
      visiting.delete(name);
      programs.add(name);
    };
    seeds.sort(cmp).forEach(visit);
    for (const name of inherited) {
      if (!programs.has(name) || referenced.has(name)) continue;
      const raw = this.raw.get(path.join(this.files.root, name));
      if (raw && !["files", "include", "exclude", "references"].some((field) => field in raw)) programs.delete(name);
    }
    if (!programs.size) throw new AnalysisError("CONFIG_ERROR");
    return [...programs].sort(cmp);
  }
}

export function makeProgram(files: ControlledFiles, configs: Configs, programId: string): ts.Program {
  const root = configs.get(programId);
  if (!root.fileNames.length && !root.projectReferences?.length) throw new AnalysisError("CONFIG_ERROR");
  const options = {
    ...root.options,
    noEmit: true,
    incremental: false,
    tsBuildInfoFile: undefined,
    plugins: undefined,
  };
  const sourceFiles = new Map<string, ts.SourceFile>();
  const host: ts.CompilerHost & { useSourceOfProjectReferenceRedirect(): boolean } = {
    getSourceFile(name, languageVersion) {
      const cached = sourceFiles.get(name);
      if (cached) return cached;
      const content = files.readFile(name);
      if (content === undefined) return undefined;
      const source = ts.createSourceFile(name, content, languageVersion, true);
      sourceFiles.set(name, source);
      return source;
    },
    getCurrentDirectory: () => files.root,
    getCanonicalFileName: (name) => name,
    getNewLine: () => "\n",
    useCaseSensitiveFileNames: () => true,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getDefaultLibLocation: files.getDefaultLibLocation,
    fileExists: files.fileExists,
    directoryExists: files.directoryExists,
    readFile: files.readFile,
    getDirectories: files.getDirectories,
    realpath: files.realpath,
    getParsedCommandLine: (name) => configs.get(name),
    useSourceOfProjectReferenceRedirect: () => true,
    writeFile: () => { throw new AnalysisError("ANALYZER_INTERNAL"); },
  };
  return ts.createProgram({
    rootNames: root.fileNames, options, projectReferences: root.projectReferences, host,
  });
}
