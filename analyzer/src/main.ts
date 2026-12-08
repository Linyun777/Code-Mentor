import { stdin, stdout } from "node:process";
import { Configs, makeProgram, workspace } from "./config.js";
import { Extractor } from "./extract.js";
import { ControlledFiles, trackedFiles } from "./files.js";
import { AnalysisError, featuresVersion, isRelative, toolVersions, validate, type ErrorCode, type Request } from "./protocol.js";

const exitCodes: Record<ErrorCode, number> = {
  PROTOCOL_ERROR: 2, CONFIG_ERROR: 3, INPUT_BOUNDARY: 3, INPUT_CHANGED: 3, ANALYZER_INTERNAL: 4,
};

async function request(): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stdin) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error("Request too large");
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (validate("Request")(value) && isRelative((value as Request).programId)) return value as Request;
  } catch {
    // Input and parse errors may contain sensitive bytes.
  }
  throw new AnalysisError("PROTOCOL_ERROR");
}

const errorIdentity = {
  schemaVersion: 2, featuresVersion, policyVersion: 1, programId: "tsconfig.json",
  runId: "0".repeat(32), commit: "0".repeat(40),
};
let identity = errorIdentity;
let result: unknown;
try {
  const value = await request();
  identity = {
    schemaVersion: value.schemaVersion, featuresVersion: value.featuresVersion,
    runId: value.runId, programId: value.programId,
    commit: value.commit, policyVersion: value.policyVersion,
  };
  const tracked = trackedFiles(value.repoRoot, value.commit);
  const files = new ControlledFiles(value.repoRoot);
  const packages = workspace(files, tracked);
  const planning = process.argv[2] === "--plan";
  const configs = new Configs(files, planning);
  if (planning) {
    result = { ...identity, ok: true, toolVersions, diagnostics: [],
      programs: configs.plan(tracked, packages), packages, inputs: files.manifest() };
  } else {
    if (!tracked.has(value.programId)) throw new AnalysisError("CONFIG_ERROR");
    const program = makeProgram(files, configs, value.programId);
    const facts = new Extractor(files, program, value.programId, packages, tracked).extract();
    result = { ...identity, ok: true, toolVersions, ...facts, inputs: files.manifest() };
  }
  if (!validate(planning ? "PlanSuccess" : "Success")(result)) throw new AnalysisError("ANALYZER_INTERNAL");
} catch (error) {
  const problem = error instanceof AnalysisError ? error : new AnalysisError("ANALYZER_INTERNAL");
  result = {
    ...identity, toolVersions, ok: false, errorCode: problem.code, diagnostics: problem.diagnostics,
  };
  process.exitCode = exitCodes[problem.code];
}
stdout.write(JSON.stringify(result) + "\n");
