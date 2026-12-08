import * as path from "node:path";
import ts from "typescript";
import { exportAliases, expressionHash, symbolFeatures, syntaxRole } from "./features.js";
import { ControlledFiles, isBusiness, safeLabel } from "./files.js";
import { TextRanges } from "./ranges.js";
import {
  AnalysisError, cmp, key, type Diagnostic, type Edge, type EdgeKind, type IndexedFile,
  type IndexedSymbol, type Interpretation, type Package, type Range, type Resolution, type RouteRole,
  type Scope, type SymbolKind,
} from "./protocol.js";

type FileContext = {
  source: ts.SourceFile;
  file: IndexedFile;
  ranges: TextRanges;
  module: IndexedSymbol;
};
type ResolutionProgram = ts.Program & {
  getResolvedModuleFromModuleSpecifier(
    specifier: ts.StringLiteralLike, sourceFile: ts.SourceFile,
  ): { resolvedModule?: ts.ResolvedModuleFull } | undefined;
};
const callable = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const functionKinds = new Set<SymbolKind>(["function", "method", "constructor", "anonymous_callback"]);
const httpMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const assetSpecifier = /\.(?:css|scss|sass|less|styl|json|svg|png|jpe?g|gif|webp|ico|woff2?)$/iu;

function routeRole(name: string): RouteRole | null {
  const parts = name.split("/");
  if (!parts.slice(0, -1).includes("app")) return null;
  if (/^page\.tsx?$/u.test(parts.at(-1)!)) return "page";
  return /^route\.tsx?$/u.test(parts.at(-1)!) ? "route_handler" : null;
}

function expressionValue(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression) ||
      ts.isNonNullExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

function interpretation(
  resolution: Resolution, reason: string | null, values: Partial<Interpretation> = {},
): Interpretation {
  return {
    resolution, targetId: null, candidateIds: [], reason, externalPackage: null,
    declarationLabel: null, ...values,
  };
}

function named(node: ts.Node, source: ts.SourceFile): string | undefined {
  const name = (node as ts.NamedDeclaration).name;
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) ||
      ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    if (ts.isStringLiteralLike(name.expression)) return name.expression.text;
    return "[computed]";
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) return undefined;
  return name.getText(source);
}

const declarationKinds = new Map<ts.SyntaxKind, [SymbolKind, string?]>([
  [ts.SyntaxKind.FunctionDeclaration, ["function", "default"]],
  [ts.SyntaxKind.FunctionExpression, ["anonymous_callback", "anonymous_callback"]],
  [ts.SyntaxKind.ArrowFunction, ["anonymous_callback", "anonymous_callback"]],
  [ts.SyntaxKind.MethodDeclaration, ["method", "[computed]"]],
  [ts.SyntaxKind.MethodSignature, ["method", "[computed]"]],
  [ts.SyntaxKind.GetAccessor, ["method", "[computed]"]],
  [ts.SyntaxKind.SetAccessor, ["method", "[computed]"]],
  [ts.SyntaxKind.Constructor, ["constructor", "constructor"]],
  [ts.SyntaxKind.ClassDeclaration, ["class", "default"]],
  [ts.SyntaxKind.ClassExpression, ["class", "default"]],
  [ts.SyntaxKind.InterfaceDeclaration, ["interface"]],
  [ts.SyntaxKind.TypeAliasDeclaration, ["type"]],
  [ts.SyntaxKind.EnumDeclaration, ["enum"]],
  [ts.SyntaxKind.ModuleDeclaration, ["namespace"]],
  [ts.SyntaxKind.VariableDeclaration, ["variable"]],
  [ts.SyntaxKind.BindingElement, ["variable"]],
  [ts.SyntaxKind.PropertyDeclaration, ["property"]],
  [ts.SyntaxKind.PropertySignature, ["property"]],
  [ts.SyntaxKind.PropertyAssignment, ["property"]],
]);

function declaration(node: ts.Node, source: ts.SourceFile): [SymbolKind, string] | undefined {
  const description = declarationKinds.get(node.kind);
  if (!description) return undefined;
  const [kind, fallback] = description;
  const name = named(node, source);
  if (kind === "anonymous_callback" && name) return ["function", name];
  if (name && (kind === "variable" || kind === "property")) {
    const initializer = (node as ts.VariableDeclaration | ts.PropertyDeclaration).initializer;
    if (initializer) {
      const value = expressionValue(initializer);
      if (callable(value)) return ["function", name];
      if (ts.isClassExpression(value)) return ["class", name];
    }
  }
  const label = name || fallback;
  return label ? [kind, label] : undefined;
}

function hasOwnScope(node: ts.Node): boolean {
  return ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleBlock(node) ||
    ts.isBlock(node) || ts.isCatchClause(node) || ts.isCaseBlock(node) ||
    ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) ||
    ts.isClassStaticBlockDeclaration(node);
}

const packageSpecifier = (specifier: string): string | undefined => {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) return undefined;
  const parts = specifier.split("/");
  return parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

export class Extractor {
  private readonly checker: ts.TypeChecker;
  private readonly contexts = new Map<string, FileContext>();
  private readonly sourcePaths = new Map<ts.SourceFile, string | undefined>();
  private readonly externalPackages = new Map<string, string | undefined>();
  private readonly declarations = new Map<ts.Node, IndexedSymbol>();
  private readonly symbolNodes = new Map<IndexedSymbol, { node: ts.Node; value: ts.Node }>();
  private readonly owner = (node: ts.Node) => this.declarations.get(node);
  private readonly scopes: Scope[] = [];
  private readonly symbols: IndexedSymbol[] = [];
  private readonly edges = new Map<string, Edge>();
  private readonly diagnostics: Diagnostic[] = [];
  private readonly packagesByPath: Map<string, string>;
  private readonly workspaceNames: Set<string>;

  constructor(
    private readonly files: ControlledFiles,
    private readonly program: ts.Program,
    private readonly programId: string,
    packages: Package[],
    private readonly tracked: Map<string, string>,
  ) {
    this.checker = program.getTypeChecker();
    this.packagesByPath = new Map(packages.map(({ path, packageId }) => [path, packageId]));
    this.workspaceNames = new Set(packages.map(({ packageId }) => packageId));
  }

  private packageAt(relative: string): string | null {
    let folder = path.dirname(relative);
    while (!this.packagesByPath.has(folder) && folder !== ".") folder = path.dirname(folder);
    return this.packagesByPath.get(folder) ?? null;
  }

  private addFile(source: ts.SourceFile): FileContext | undefined {
    const relative = this.sourcePath(source);
    if (!relative || !this.tracked.has(relative) || !isBusiness(relative)) return undefined;
    if (this.contexts.has(relative)) return undefined;
    const ranges = new TextRanges(source.text);
    const role = routeRole(relative);
    const file: IndexedFile = {
      path: relative, packageId: this.packageAt(relative), contentHash: this.files.digest(relative),
      kind: relative.endsWith(".tsx") ? "tsx" : "ts", routeRole: role,
    };
    const module: IndexedSymbol = {
      name: safeLabel(path.basename(relative)), label: safeLabel(path.basename(relative)),
      kind: "module", file: relative, symbolId: key(relative, 0, "module"),
      declRange: ranges.range(0, 0), scopeId: key(relative, "module_scope"),
      routeRole: role,
    };
    const context = { source, file, ranges, module };
    this.scopes.push({
      scopeId: module.scopeId, parentScopeId: null, range: ranges.range(0, source.text.length),
      ownerSymbolId: module.symbolId, file: relative,
    });
    this.declarations.set(source, module);
    this.symbolNodes.set(module, { node: source, value: source });
    this.symbols.push(module);
    this.contexts.set(relative, context);
    return context;
  }

  private nodeRange(node: ts.Node, context: FileContext): Range {
    return context.ranges.range(node.getStart(context.source), node.end);
  }

  private structure(node: ts.Node, enclosing: string, context: FileContext) {
    let symbol = this.declarations.get(node);
    const ownScope = hasOwnScope(node);
    const symbolDescriptor = symbol ? undefined : declaration(node, context.source);
    if (!ownScope && !symbolDescriptor) {
      ts.forEachChild(node, (child) => this.structure(child, enclosing, context));
      return;
    }
    let scopeId = enclosing;
    const range = this.nodeRange(node, context);
    if (ownScope) {
      scopeId = key(context.file.path, range.startOffset, range.endOffset, node.kind, "scope");
      this.scopes.push({ scopeId, parentScopeId: enclosing, file: context.file.path, range, ownerSymbolId: null });
    }
    if (!symbol && symbolDescriptor && range.endOffset > range.startOffset) {
      const [kind, rawName] = symbolDescriptor;
      const name = kind === "anonymous_callback"
        ? `匿名回调 L${range.startLineNumber}:${range.startColumn}` : safeLabel(rawName);
      symbol = {
        kind, name, label: name, file: context.file.path, declRange: range, scopeId,
        symbolId: key(context.file.path, range.startOffset, kind), routeRole: null,
      };
      this.declarations.set(node, symbol);
      this.symbols.push(symbol);
      let value = node;
      if ("initializer" in node && node.initializer && (kind === "function" || kind === "class")) {
        value = expressionValue(node.initializer as ts.Expression);
        this.declarations.set(value, symbol);
      }
      this.symbolNodes.set(symbol, { node, value });
    }
    if (symbol && scopeId !== enclosing) {
      this.scopes.at(-1)!.ownerSymbolId = symbol.symbolId;
    }
    ts.forEachChild(node, (child) => this.structure(child, scopeId, context));
  }

  private alias(symbol: ts.Symbol | undefined): ts.Symbol | undefined {
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol;
  }

  private tsSymbol(node: ts.Node): ts.Symbol | undefined {
    return this.alias(this.checker.getSymbolAtLocation(node));
  }

  private sourcePath(source: ts.SourceFile): string | undefined {
    if (!this.sourcePaths.has(source)) {
      this.sourcePaths.set(source, this.files.relative(this.files.realpath(source.fileName)));
    }
    return this.sourcePaths.get(source);
  }

  private indexed(decl: ts.Declaration | undefined): IndexedSymbol | undefined {
    if (!decl) return undefined;
    const direct = this.declarations.get(decl);
    if (direct) return direct;
    // TypeScript may create another SourceFile object under a workspace link alias.
    const source = decl.getSourceFile();
    const relative = this.sourcePath(source);
    const indexed = relative && this.contexts.get(relative);
    if (!indexed || indexed.source === source) return undefined;
    const descriptor = declaration(decl, source);
    return descriptor ? this.symbolById.get(key(relative, decl.getStart(source), descriptor[0])) : undefined;
  }

  private readonly symbolById = new Map<string, IndexedSymbol>();

  private exportRoles(context: FileContext) {
    if (!context.file.routeRole) return;
    const module = this.checker.getSymbolAtLocation(context.source);
    if (!module) return;
    for (const exported of this.checker.getExportsOfModule(module)) {
      if (context.file.routeRole === "page" ? exported.name !== "default" : !httpMethods.has(exported.name)) continue;
      const symbol = this.alias(exported);
      const instances = [...(symbol?.declarations ?? [])];
      for (const instance of instances) {
        const expression = ts.isExportAssignment(instance) ? expressionValue(instance.expression) : undefined;
        const target = this.indexed(instance) ?? (expression &&
          (this.declarations.get(expression) ?? this.indexed(this.tsSymbol(expression)?.valueDeclaration)));
        if (target?.file === context.file.path) target.routeRole = context.file.routeRole;
      }
    }
  }

  private externalPackage(file: string): string | undefined {
    if (this.externalPackages.has(file)) return this.externalPackages.get(file);
    const canonical = this.files.realpath(file);
    const found = canonical.lastIndexOf("/node_modules/");
    const name = path.dirname(canonical) === this.files.getDefaultLibLocation() ? "typescript" :
      found >= 0 ? packageSpecifier(canonical.slice(found + "/node_modules/".length)) : undefined;
    this.externalPackages.set(file, name);
    return name;
  }

  private external(packageName: string, label: string): Interpretation {
    return interpretation("external", "external_declaration", {
      externalPackage: safeLabel(packageName), declarationLabel: safeLabel(label),
    });
  }

  private inspectInvocation(
    expression: ts.Expression | ts.JsxTagNameExpression, signature?: ts.SignatureDeclaration | ts.JSDocSignature,
    constructing = false,
  ): Interpretation {
    const value = ts.isJsxNamespacedName(expression) ? expression : expressionValue(expression);
    const symbol = this.tsSymbol(value);
    const binding = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    const attached = this.indexed(binding) ?? this.declarations.get(value);
    // Declared parameter and non-function variable bindings don't prove a callable declaration.
    if (binding && (ts.isParameter(binding) || ts.isBindingElement(binding) ||
        (ts.isVariableDeclaration(binding) && attached?.kind !== "function" && attached?.kind !== "class"))) {
      const external = this.externalPackage(binding.getSourceFile().fileName);
      if (external) return this.external(external, symbol?.name ?? "declaration");
      return interpretation("local_binding", "local_value_binding");
    }
    if (ts.isConditionalExpression(value)) {
      const candidates = [value.whenTrue, value.whenFalse].map((part) =>
        this.inspectInvocation(part, undefined, constructing));
      const ids = [...new Set(candidates.flatMap((result) => result.targetId ? [result.targetId] : []))].sort(cmp);
      return ids.length
        ? interpretation("possible_implementation", "conditional_callee", { candidateIds: ids })
        : interpretation("unknown", "conditional_callee");
    }
    const fixed = this.indexed(signature);
    let target = attached ?? fixed;
    if (constructing && fixed?.kind === "constructor") target = fixed;
    if (target && (functionKinds.has(target.kind) || (constructing && target.kind === "class"))) {
      return interpretation("static_declaration", null, { targetId: target.symbolId });
    }
    const externalDecl = binding ?? signature;
    const external = externalDecl && this.externalPackage(externalDecl.getSourceFile().fileName);
    if (external) return this.external(external, symbol?.name ?? (signature && named(signature, signature.getSourceFile())) ?? "declaration");
    if (attached?.kind === "property" || attached?.kind === "variable") {
      return interpretation("local_binding", "local_value_binding");
    }
    return interpretation("unknown", "no_static_declaration");
  }

  private internalDeclarationTarget(resolved: string): IndexedSymbol | undefined {
    if (!resolved.endsWith(".d.ts")) return undefined;
    const map = this.files.readFile(resolved + ".map");
    if (map === undefined) return undefined;
    try {
      const data = JSON.parse(map);
      if (data.version !== 3 || !Array.isArray(data.sources) || data.sources.length !== 1 ||
          typeof data.sources[0] !== "string" || !data.mappings || (data.sourceRoot && typeof data.sourceRoot !== "string")) {
        return undefined;
      }
      const absolute = path.resolve(path.dirname(resolved), data.sourceRoot || "", data.sources[0]);
      if (this.files.relative(absolute) === undefined) return undefined;
      const relative = this.files.relative(this.files.realpath(absolute));
      return relative ? this.contexts.get(relative)?.module : undefined;
    } catch (error) {
      if (error instanceof AnalysisError) throw error;
      return undefined;
    }
  }

  private moduleTarget(
    literal: ts.StringLiteralLike, context: FileContext, range: Range,
  ): [Interpretation, boolean, boolean] {
    const resolution = (this.program as ResolutionProgram).getResolvedModuleFromModuleSpecifier(literal, context.source)?.resolvedModule;
    const declarations = this.tsSymbol(literal)?.declarations ?? [];
    const declarationFile = declarations.find(ts.isSourceFile);
    const resolved = declarationFile?.fileName ?? resolution?.resolvedFileName;
    const specifier = packageSpecifier(literal.text);
    const internalName = !!specifier && this.workspaceNames.has(specifier);
    const localSpecifier = literal.text.startsWith(".") || literal.text.startsWith("/") || literal.text.startsWith("#");
    if (resolved) {
      const canonical = this.files.realpath(resolved);
      const relative = this.files.relative(canonical);
      const module = relative && this.contexts.get(relative)?.module;
      if (module) return [interpretation("static_declaration", null, { targetId: module.symbolId }), true, internalName];
      const externalPackage = resolution?.packageId?.name ?? this.externalPackage(canonical);
      if (internalName || (relative && !externalPackage)) {
        const mapped = this.internalDeclarationTarget(canonical);
        if (mapped) return [interpretation("static_declaration", null, { targetId: mapped.symbolId }), true, internalName];
      } else if (externalPackage) {
        return [this.external(externalPackage, specifier ?? "module"), false, false];
      }
    }
    if (assetSpecifier.test(literal.text)) return [interpretation("unknown", "outside_ts_scope"), false, false];
    if (!resolved && !internalName && !localSpecifier) {
      const ambient = new Set(declarations.map((item) => this.externalPackage(item.getSourceFile().fileName)));
      if (ambient.size === 1) {
        const packageName = ambient.values().next().value;
        if (packageName) return [this.external(packageName, specifier ?? "module"), false, false];
      }
    }
    // A paths entry can identify an internal import even when its source is missing.
    const alias = !resolved && Object.keys(this.program.getCompilerOptions().paths ?? {}).some((pattern) => {
      const star = pattern.indexOf("*");
      return star < 0 ? literal.text === pattern :
        literal.text.startsWith(pattern.slice(0, star)) && literal.text.endsWith(pattern.slice(star + 1));
    });
    const internal = internalName || localSpecifier || alias;
    if (internal) this.diagnostics.push({
      code: "UNRESOLVED_INTERNAL_MODULE", severity: "warning", programId: this.programId,
      path: context.file.path, range, message: "No verified indexed source for internal module",
    });
    return [interpretation("unknown", internal ? "unverified_internal_source" : "module_not_resolved"), internal, internalName];
  }

  private addEdge(
    source: IndexedSymbol, node: ts.Node, range: Range, kind: EdgeKind, target: Interpretation,
    internalModule = false, workspaceModule = false,
  ) {
    const edge = {
      ...target, kind, siteRange: range, sourceId: source.symbolId, programIds: [this.programId],
      internalModule, workspaceModule,
      features: { expressionHash: expressionHash(node), syntaxRole: syntaxRole(node, this.owner, source.symbolId),
        occurrences: 1 },
    };
    this.edges.set(key(source.symbolId, range.startOffset, range.endOffset, kind), edge);
  }

  private relation(node: ts.Node, enclosing: IndexedSymbol, context: FileContext) {
    const owner = this.declarations.get(node);
    const source = owner && functionKinds.has(owner.kind) &&
      (ts.isFunctionLike(node) || ts.isFunctionDeclaration(node)) ? owner : enclosing;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const construct = ts.isNewExpression(node);
      const signature = this.checker.getResolvedSignature(node)?.declaration;
      this.addEdge(source, node, this.nodeRange(node, context), construct ? "construct" : "call",
        this.inspectInvocation(node.expression, signature, construct));
      for (const argument of node.arguments ?? []) {
        const target = this.declarations.get(expressionValue(argument));
        if (!target && !this.checker.getTypeAtLocation(argument).getCallSignatures().length) continue;
        this.addEdge(source, argument, this.nodeRange(argument, context), "callback", target
          ? interpretation("possible_implementation", "callback_argument", { candidateIds: [target.symbolId] })
          : interpretation("local_binding", "callback_argument"));
      }
    } else if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tag = node.tagName;
      if (!ts.isJsxNamespacedName(tag) && !(ts.isIdentifier(tag) && /^[a-z]/u.test(tag.text))) {
        const signature = this.checker.getResolvedSignature(node)?.declaration;
        this.addEdge(source, node, this.nodeRange(node, context), "render", this.inspectInvocation(tag, signature));
      }
    } else if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      const reference = ts.isImportEqualsDeclaration(node)
        ? (ts.isExternalModuleReference(node.moduleReference) ? node.moduleReference.expression : undefined)
        : node.moduleSpecifier;
      if (reference && ts.isStringLiteralLike(reference)) {
        const range = this.nodeRange(node, context);
        const [target, internal, workspace] = this.moduleTarget(reference, context, range);
        this.addEdge(context.module, node, range, ts.isExportDeclaration(node) ? "reexport" : "import", target, internal, workspace);
      }
    }
    ts.forEachChild(node, (child) => this.relation(child, source, context));
  }

  private compilerDiagnostics() {
    const reports = [
      ...this.program.getOptionsDiagnostics(),
      ...this.program.getGlobalDiagnostics(),
      ...this.program.getSyntacticDiagnostics(),
    ];
    for (const diagnostic of reports) {
      const name = diagnostic.file && this.sourcePath(diagnostic.file);
      const context = name ? this.contexts.get(name) : undefined;
      const range = context && diagnostic.start !== undefined ? context.ranges.range(
        diagnostic.start, diagnostic.start + (diagnostic.length ?? 0),
      ) : null;
      this.diagnostics.push({
        code: `TS${diagnostic.code}`, severity: "warning", programId: this.programId,
        path: context?.file.path ?? null, range, message: "TypeScript compiler diagnostic",
      });
    }
  }

  extract() {
    for (const source of this.program.getSourceFiles()) {
      const context = this.addFile(source);
      if (context) ts.forEachChild(source, (child) => this.structure(child, context.module.scopeId, context));
    }
    for (const symbol of this.symbols) this.symbolById.set(symbol.symbolId, symbol);
    for (const context of this.contexts.values()) {
      this.exportRoles(context);
      ts.forEachChild(context.source, (child) => this.relation(child, context.module, context));
    }
    this.compilerDiagnostics();
    const aliases = new Map([...this.contexts].map(([file, context]) => [file, exportAliases(context.source)]));
    const features = [...this.symbolNodes].map(([symbol, { node, value }]) =>
      symbolFeatures(node, value, symbol, this.owner, this.checker, aliases.get(symbol.file)!));
    const edges = [...this.edges.values()];
    const occurrences = new Map<string, Edge[]>();
    for (const edge of edges) {
      const group = [edge.sourceId, edge.kind, edge.features.expressionHash, edge.features.syntaxRole].join(":");
      if (!occurrences.has(group)) occurrences.set(group, []);
      occurrences.get(group)!.push(edge);
    }
    for (const group of occurrences.values()) {
      for (const edge of group) edge.features.occurrences = group.length;
    }
    const siteCounts = new Map<string, { kind: EdgeKind; resolution: Resolution; count: number }>();
    let internalModuleTotal = 0;
    let internalModuleResolved = 0;
    let workspaceModuleTotal = 0;
    let workspaceModuleResolved = 0;
    for (const { kind, resolution, internalModule, workspaceModule } of edges) {
      const group = `${kind}:${resolution}`;
      if (!siteCounts.has(group)) siteCounts.set(group, { kind, resolution, count: 0 });
      siteCounts.get(group)!.count++;
      if (internalModule) {
        internalModuleTotal++;
        if (resolution === "static_declaration") internalModuleResolved++;
      }
      if (workspaceModule) {
        workspaceModuleTotal++;
        if (resolution === "static_declaration") workspaceModuleResolved++;
      }
    }
    return {
      files: [...this.contexts.values()].map((context) => context.file),
      scopes: this.scopes, symbols: this.symbols, symbolFeatures: features, edges, diagnostics: this.diagnostics,
      coverage: {
        rootFileCount: this.program.getRootFileNames().length, fileCount: this.contexts.size,
        siteCount: edges.length, siteCounts: [...siteCounts.values()],
        internalModuleResolved, internalModuleTotal, workspaceModuleResolved, workspaceModuleTotal,
      },
    };
  }
}
