// Use the same (lockfile-pinned) TypeScript 7 parser and types as npm run lint.
// In particular, throw importedSentinel and throw error are not interchangeable.
import { resolve } from "node:path";
import { API, TypeFlags } from "typescript/unstable/sync";
import * as ts from "typescript/unstable/ast";

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertion(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  return node;
}

function stringType(type) {
  return !!type && ((type.flags & TypeFlags.StringLike) !== 0
    || ((type.flags & TypeFlags.UnionOrIntersection) !== 0 && type.getTypes().some(stringType)));
}

function anyBranch(node, predicate) {
  node = unwrap(node);
  if (!node) return false;
  if (ts.isConditionalExpression(node)) {
    return anyBranch(node.whenTrue, predicate) || anyBranch(node.whenFalse, predicate);
  }
  return predicate(node);
}

function codedMessage(node, checker) {
  return anyBranch(node, part => {
    if (ts.isBinaryExpression(part) && part.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return codedMessage(part.left, checker);
    }
    const head = ts.isTemplateExpression(part) ? part.head : part;
    const text = ts.isStringLiteral(head) || ts.isTemplateLiteralToken(head) ? head.text
      : ts.isIdentifier(part) || ts.isPropertyAccessExpression(part) ? checker.getTypeAtLocation(part)?.value : undefined;
    return typeof text === "string" && /^\s*[A-Z][A-Z0-9_]{1,39}\s*[:：]/.test(text);
  });
}

function silentHandler(body) {
  if (ts.isBlock(body)) {
    const statements = body.statements.filter(statement => !ts.isEmptyStatement(statement));
    if (!statements.length) return true;
    if (statements.length !== 1 || !ts.isReturnStatement(statements[0])) return false;
    body = statements[0].expression;
  }
  const value = unwrap(body);
  return !value || ts.isNullLiteral(value) || (ts.isIdentifier(value) && value.text === "undefined")
    || (ts.isVoidExpression(value) && ts.isNumericLiteral(value.expression))
    || ts.isLiteralExpression(value) || ts.isBooleanLiteral(value)
    || (ts.isArrayLiteralExpression(value) && !value.elements.length)
    || (ts.isObjectLiteralExpression(value) && !value.properties.length);
}

function rejectionCallback(node) {
  const callee = unwrap(node.expression);
  const method = ts.isPropertyAccessExpression(callee) ? callee.name.text
    : ts.isElementAccessExpression(callee) ? callee.argumentExpression?.text : undefined;
  if (method !== "catch" && method !== "then") return;
  const callback = unwrap(node.arguments[method === "catch" ? 0 : 1]);
  if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return callback;
}

function owner(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isFunctionLikeDeclaration(parent)) continue;
    if (parent.name) return parent.name.getText();
    if (ts.isVariableDeclaration(parent.parent)) return parent.parent.name.getText();
  }
  return "<module>";
}

function scanFile(file, source, checker, stats, report) {
  const test = /\.(?:test|spec)\.[cm]?tsx?$/.test(file) || file.includes("/__tests__/");
  const counts = test ? stats.tests : file.startsWith("src/core/") ? stats.core : stats.ui;
  counts.files++;
  function flag(rule, node, site) {
    counts[rule]++;
    if (!test) report(file, source.text, node.getStart(), owner(node), rule, site.getText());
  }
  function visit(node) {
    if (ts.isThrowStatement(node)) {
      counts.throws++;
      const value = unwrap(node.expression);
      if (ts.isNewExpression(value)) {
        if (value.expression.getText() === "Error") counts.error++;
        if (value.expression.getText() === "RangeError") counts.rangeError++;
      }
      if (anyBranch(value, arg => ts.isStringLiteral(arg) || ts.isTemplateLiteral(arg)
        || (!ts.isNewExpression(arg) && stringType(checker.getTypeAtLocation(arg))))) {
        flag("rawString", node, ts.isIfStatement(node.parent) ? node.parent : node);
      } else if (anyBranch(value, arg => (ts.isNewExpression(arg) || ts.isCallExpression(arg))
        && codedMessage(arg.arguments?.[0], checker))) {
        flag("codedThrow", node, node);
      }
    } else if (ts.isCatchClause(node) && silentHandler(node.block)) {
      flag("emptyCatch", node, node.parent);
    } else if (ts.isCallExpression(node)) {
      const callback = rejectionCallback(node);
      if (callback && silentHandler(callback.body)) flag("emptyRejection", callback, node);
    }
    node.forEachChild(visit);
  }
  visit(source);
}

export function scanTypescript(root, files, report) {
  const counters = () => ({ files: 0, throws: 0, error: 0, rangeError: 0,
    rawString: 0, codedThrow: 0, emptyCatch: 0, emptyRejection: 0 });
  const stats = { ui: counters(), core: counters(), tests: counters() };
  const api = new API();
  try {
    const config = resolve(root, "tsconfig.json");
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const { program, checker } = snapshot.getProject(config);
    if (program.getSyntacticDiagnostics().length) throw new Error("Invalid TypeScript syntax. Run npm run lint for locations.");
    for (const file of files) {
      const source = program.getSourceFile(resolve(root, file));
      if (!source) throw new Error(file + " is outside tsconfig.json");
      scanFile(file, source, checker, stats, report);
    }
    return stats;
  } finally {
    api.close();
  }
}
