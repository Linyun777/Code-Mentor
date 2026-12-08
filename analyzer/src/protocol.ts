import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv, type ValidateFunction } from "ajv";
import ts from "typescript";

export const readSpec = (file: string) => readFileSync(
  new URL(`../../backend/src/codementor/spec/${file}`, import.meta.url), "utf8",
);
const schema = JSON.parse(readSpec("v2.schema.json"));
const validator = new Ajv({ strict: false }).addSchema(schema, "analyzer-v2");
export function validate(name: string): ValidateFunction {
  const compiled = validator.getSchema(`analyzer-v2#/$defs/${name}`);
  if (!compiled) throw new Error("Missing protocol definition");
  return compiled;
}
export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const key = (...parts: (string | number)[]) => hash(JSON.stringify(parts));
export const toolVersions = { analyzer: "2.0.0", typescript: ts.version, node: process.version };
export const featuresVersion = 1;
export const cmp = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));

export interface Request {
  schemaVersion: 2;
  featuresVersion: typeof featuresVersion;
  runId: string;
  programId: string;
  repoRoot: string;
  commit: string;
  policyVersion: 1;
}

export interface Range {
  startOffset: number;
  endOffset: number;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export type RouteRole = "page" | "route_handler";
export type SymbolKind = "module" | "function" | "anonymous_callback" | "method" | "class" |
  "interface" | "type" | "enum" | "variable" | "property" | "constructor" | "namespace";
export type EdgeKind = "call" | "construct" | "render" | "callback" | "import" | "reexport";
export type Resolution = "static_declaration" | "possible_implementation" | "external" |
  "local_binding" | "unknown";

export interface Diagnostic {
  code: string;
  severity: "warning" | "fatal";
  programId: string;
  path: string | null;
  range: Range | null;
  message: string;
}

export interface IndexedFile {
  path: string;
  packageId: string | null;
  contentHash: string;
  kind: "ts" | "tsx";
  routeRole: RouteRole | null;
}

export interface Scope {
  scopeId: string;
  parentScopeId: string | null;
  file: string;
  range: Range;
  ownerSymbolId: string | null;
}

export interface IndexedSymbol {
  symbolId: string;
  name: string;
  label: string;
  kind: SymbolKind;
  file: string;
  declRange: Range;
  scopeId: string;
  routeRole: RouteRole | null;
}

export interface SymbolFeatures {
  symbolId: string;
  parentId: string | null;
  nameHash: string | null;
  role: "module" | "named" | "default" | "overload" | "get" | "set" | "anonymous";
  syntaxRole: string;
  bodyHash: string;
  structureHash: string;
  contractSyntaxHash: string;
  contractHash: string;
  contractSource: "syntax" | "checker";
}

export interface SiteFeatures {
  expressionHash: string;
  syntaxRole: string;
  occurrences: number;
}

export interface Interpretation {
  resolution: Resolution;
  targetId: string | null;
  candidateIds: string[];
  reason: string | null;
  externalPackage: string | null;
  declarationLabel: string | null;
}

export interface Edge extends Interpretation {
  sourceId: string;
  siteRange: Range;
  kind: EdgeKind;
  programIds: string[];
  internalModule: boolean;
  workspaceModule: boolean;
  features: SiteFeatures;
}

export interface Package {
  packageId: string;
  path: string;
}

export type InputKind = "file" | "directory" | "entries" | "read" | "tool";
export interface Input {
  path: string;
  kind: InputKind;
  exists: boolean;
  resolvedPath: string | null;
  contentHash: string | null;
  members: string[] | null;
}

export type ErrorCode = "PROTOCOL_ERROR" | "CONFIG_ERROR" | "INPUT_BOUNDARY" |
  "INPUT_CHANGED" | "ANALYZER_INTERNAL";
export class AnalysisError extends Error {
  constructor(readonly code: ErrorCode, readonly diagnostics: Diagnostic[] = []) {
    super(code);
  }
}

export function isRelative(value: string): boolean {
  return /^[^/\\\x00-\x1f]+(?:\/[^/\\\x00-\x1f]+)*$/u.test(value)
    && !value.split("/").some((part) => part === "." || part === "..")
    && !value.split("/")[0].includes(":");
}
