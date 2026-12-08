import ts from "typescript";
import { key, type IndexedSymbol, type SymbolFeatures } from "./protocol.js";

type Owner = (node: ts.Node) => IndexedSymbol | undefined;
type Syntax = [number, string | number | null, Syntax[]] | ["declaration", string];

function jsxText(text: string): string {
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/u);
  if (lines.length === 1) return text;
  return lines.map((line, index) => index === 0 ? line.trimEnd() :
    index === lines.length - 1 ? line.trimStart() : line.trim()).filter(Boolean).join(" ");
}

function atom(node: ts.Node, shape: boolean): string | number | null {
  if (ts.isJsxText(node)) return shape ? null : jsxText(node.text);
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isLiteralExpression(node) ||
      ts.isTemplateLiteralToken(node)) {
    if (shape) return null;
    if (ts.isTemplateLiteralToken(node)) return node.rawText ?? node.text;
    return node.text;
  }
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) return node.operator;
  if (ts.isMetaProperty(node)) return node.keywordToken;
  if (ts.isVariableDeclarationList(node)) return node.flags & ts.NodeFlags.BlockScoped;
  if (ts.isModuleDeclaration(node)) return node.flags & (ts.NodeFlags.Namespace | ts.NodeFlags.GlobalAugmentation);
  if (ts.isImportClause(node)) return node.phaseModifier ?? null;
  if (ts.isImportEqualsDeclaration(node) || ts.isImportSpecifier(node) || ts.isExportSpecifier(node) ||
      ts.isExportDeclaration(node)) return Number(node.isTypeOnly);
  if (ts.isExportAssignment(node)) return Number(!!node.isExportEquals);
  return null;
}

function syntax(node: ts.Node, shape: boolean, nested?: Owner, skip?: ts.Node): Syntax {
  const declaration = nested?.(node);
  if (declaration) return ["declaration", declaration.kind];
  const children: Syntax[] = [];
  ts.forEachChild(node, (child) => {
    if (child !== skip && !(ts.isJsxText(child) && !jsxText(child.text)) &&
        !(ts.isJsxExpression(child) && !child.expression)) children.push(syntax(child, shape, nested));
  });
  return [node.kind, atom(node, shape), children];
}

function childRole(parent: ts.Node, child: ts.Node): string {
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    return parent.expression === child ? "callee" : "argument";
  }
  if (ts.isIfStatement(parent)) {
    return parent.expression === child ? "condition" : parent.thenStatement === child ? "then" : "else";
  }
  if (ts.isConditionalExpression(parent)) {
    return parent.condition === child ? "condition" : parent.whenTrue === child ? "then" : "else";
  }
  if (ts.isBinaryExpression(parent)) return parent.left === child ? "left" : "right";
  return "child";
}

export function syntaxRole(node: ts.Node, owner: Owner, anchor: string | null): string {
  const roles: [number, string][] = [];
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    roles.push([parent.kind, childRole(parent, child)]);
    if (owner(parent)?.symbolId === anchor) break;
  }
  return key("syntax-role", JSON.stringify(roles));
}

export function expressionHash(node: ts.Node): string {
  return key("site", JSON.stringify(syntax(node, false)));
}

function modifiers(node: ts.Node): number[] {
  return ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []).map((item) => item.kind).sort((a, b) => a - b) : [];
}

function ownName(node: ts.Node): string | null {
  const name = (node as ts.NamedDeclaration).name;
  if (!name) return ts.isConstructorDeclaration(node) ? "constructor" : null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
  return null;
}

export function exportAliases(source: ts.SourceFile): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  const add = (local: string, role: string) => {
    if (!aliases.has(local)) aliases.set(local, []);
    aliases.get(local)!.push(role);
  };
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier &&
        statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        add((element.propertyName ?? element.name).text, JSON.stringify([
          statement.isTypeOnly || element.isTypeOnly, element.propertyName ? element.name.text : null,
        ]));
      }
    } else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
      add(statement.expression.text, statement.isExportEquals ? "export_equals" : "default");
    }
  }
  return aliases;
}

export function symbolFeatures(
  node: ts.Node, value: ts.Node, symbol: IndexedSymbol, owner: Owner, checker: ts.TypeChecker,
  aliases: Map<string, string[]>,
): SymbolFeatures {
  let parentId: string | null = null;
  for (let parent = node.parent; parent; parent = parent.parent) {
    const enclosing = owner(parent);
    if (enclosing && enclosing !== symbol) {
      parentId = enclosing.symbolId;
      break;
    }
  }
  const isModule = ts.isSourceFile(node);
  const explicitName = ownName(node);
  const name = explicitName ?? (modifiers(node).includes(ts.SyntaxKind.DefaultKeyword) ? "default" : null);
  const fn = ts.isFunctionLike(value) ? value as ts.FunctionLikeDeclaration : undefined;
  const role = isModule ? "module" : ts.isGetAccessor(value) ? "get" : ts.isSetAccessor(value) ? "set" :
    fn && !fn.body ? "overload" : name === null ? "anonymous" : explicitName === null ? "default" : "named";
  const nested: Owner = (child) => {
    const declared = owner(child);
    return declared === symbol ? undefined : declared;
  };
  const print = (part: ts.Node | undefined) => part ? syntax(part, false) : null;
  const inferred: string[] = [];
  function infer(type: ts.Type) {
    inferred.push(checker.typeToString(type, value,
      ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope | ts.TypeFormatFlags.NoTruncation));
  }

  // Variable statements carry export and const/let modifiers outside the declared binding.
  const variableList = ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) ? node.parent : null;
  const holder = variableList && ts.isVariableStatement(variableList.parent) ? variableList.parent : node;
  const binding = ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)
    ? node : undefined;
  let body: ts.Node | undefined = value;
  const contract: unknown[] = [
    role, modifiers(holder), value === holder ? [] : modifiers(value),
    variableList && (variableList.flags & ts.NodeFlags.BlockScoped), symbol.routeRole,
    holder.parent && ts.isSourceFile(holder.parent) && explicitName ? [...(aliases.get(explicitName) ?? [])].sort() : [],
  ];
  if (fn) {
    body = fn.body;
    if (!fn.type) {
      const signature = checker.getSignatureFromDeclaration(fn);
      if (signature) infer(checker.getReturnTypeOfSignature(signature));
    }
    const parameters = fn.parameters.map((parameter) => {
      if (!parameter.type) infer(checker.getTypeAtLocation(parameter));
      return [modifiers(parameter), !!parameter.questionToken, !!parameter.dotDotDotToken,
        ts.isIdentifier(parameter.name) ? null : print(parameter.name), print(parameter.type), print(parameter.initializer)];
    });
    contract.push(parameters, fn.typeParameters?.map(print) ?? [], print(fn.type), print(binding?.type),
      !!(fn as ts.FunctionDeclaration).asteriskToken);
  } else if (ts.isClassLike(value) || ts.isInterfaceDeclaration(value)) {
    contract.push(value.typeParameters?.map(print) ?? [], value.heritageClauses?.map(print) ?? [], print(binding?.type));
    if (ts.isInterfaceDeclaration(value)) body = undefined;
  } else if (ts.isTypeAliasDeclaration(value)) {
    body = undefined;
    contract.push(value.typeParameters?.map(print) ?? [], print(value.type));
  } else if (binding || ts.isBindingElement(node) || ts.isPropertyAssignment(node)) {
    if (!binding?.type) infer(checker.getTypeAtLocation(node));
    body = "initializer" in node ? node.initializer as ts.Expression | undefined : undefined;
    contract.push(print(binding?.type), !!(binding && "questionToken" in binding && binding.questionToken));
  }
  const nameNode = (body as ts.NamedDeclaration | undefined)?.name;
  const decorators = fn && ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
  const implementation = (shape: boolean) => [
    value.kind, body ? syntax(body, shape, nested, nameNode) : null,
    decorators.map((decorator) => syntax(decorator, shape, nested)),
  ];
  const contractSyntaxHash = key("contract", JSON.stringify(contract));
  return {
    symbolId: symbol.symbolId, parentId, nameHash: name === null ? null : key(name), role,
    syntaxRole: syntaxRole(node, owner, parentId),
    bodyHash: key("body", JSON.stringify(implementation(false))),
    structureHash: key("structure", JSON.stringify(implementation(true))),
    contractSyntaxHash, contractHash: inferred.length ? key(contractSyntaxHash, ...inferred) : contractSyntaxHash,
    contractSource: inferred.length ? "checker" : "syntax",
  };
}
