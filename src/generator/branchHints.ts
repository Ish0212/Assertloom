import traverse from "@babel/traverse";
import type { File, Node } from "@babel/types";
import type { Binding } from "./importPlan.js";

/** Extract decisions from target bodies. Only use offsets into the exact source that was parsed. */
export function branchHints(ast: File, code: string, bindings: Binding[], constructors: string[] = []): string {
  const lines = new Set(bindings.map(b => b.fn.line));
  const decisions = new Map<number, Set<string>>();
  // Resolve direct helper calls via lexical bindings, even for declarations below the caller.
  const helpers = new Set<Node>();
  const helperDecisions = new Map<Node, Set<string>>();
  const imported = new Set([...constructors, ...bindings.map(b => b.classBinding ?? b.binding)]);
  const privateTypes = new Set<string>();
  const encoders = new Set<string>();
  let checksFalsyProperty = false;
  let rounds = false;
  let validatesPattern = false;
  function add(owner: Node, node: Node, suffix = "") {
    if (node.start == null || node.end == null || !node.loc) return;
    const expression = code.slice(node.start, node.end).replace(/\s+/g, " ");
    if (expression.length > 125) return;
    const line = owner.loc?.start.line;
    if (!line) return;
    const target = lines.has(line);
    const entries = (target ? decisions.get(line) : helperDecisions.get(owner)) ?? new Set<string>();
    if (entries.size < 12) entries.add("L" + node.loc.start.line + " " + expression + suffix);
    if (target) decisions.set(line, entries);
    else helperDecisions.set(owner, entries);
  }
  traverse(ast, {
    BinaryExpression(p) {
      const { operator, right } = p.node;
      if (operator === "instanceof" && right.type === "Identifier" && p.scope.getBinding(right.name) &&
          !imported.has(right.name)) privateTypes.add(right.name);
    },
    CallExpression(p) {
      const callee = p.node.callee;
      if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
        if (callee.property.name === "round" && callee.object.type === "Identifier" &&
            callee.object.name === "Math" && !p.scope.getBinding("Math")) rounds = true;
        if (callee.property.name === "test" || callee.property.name === "exec") {
          const object = callee.object;
          const decl = object.type === "Identifier" ? p.scope.getBinding(object.name)?.path.node : undefined;
          if (object.type === "RegExpLiteral" || (decl?.type === "VariableDeclarator" && decl.init?.type === "RegExpLiteral")) {
            validatesPattern = true;
          }
        }
      }
      if (p.node.callee.type !== "Identifier" || !lines.has(p.getFunctionParent()?.node.loc?.start.line ?? -1)) return;
      const binding = p.scope.getBinding(p.node.callee.name);
      if (!binding?.constant) return;
      const declaration = binding.path.node;
      const fn = declaration.type === "VariableDeclarator" ? declaration.init : declaration;
      if (fn && (fn.type === "FunctionDeclaration" || fn.type === "FunctionExpression" || fn.type === "ArrowFunctionExpression")) {
        helpers.add(fn);
      }
    },
    ReferencedIdentifier(p) {
      if (["encodeURIComponent", "encodeURI", "decodeURIComponent", "decodeURI"].includes(p.node.name)) {
        encoders.add(p.node.name);
      }
    },
    CatchClause(p) {
      const fn = p.getFunctionParent();
      if (!fn) return;
      const exit = p.node.body.body.find(n => n.type === "ReturnStatement" || n.type === "ThrowStatement");
      if (exit) add(fn.node, exit, " [caught error outcome]");
      else add(fn.node, p.node.body, " [catch may continue instead of throwing]");
    },
    SwitchStatement(p) {
      const fn = p.getFunctionParent();
      if (!fn) return;
      // Keep fall-through labels together so a single table can exercise each entry point.
      let aliases: string[] = [];
      for (const arm of p.node.cases) {
        const test = arm.test;
        if (!arm.consequent.length && test) {
          if ((test.type === "StringLiteral" || test.type === "NumericLiteral") && aliases.length < 12) {
            aliases.push(JSON.stringify(test.value));
          }
          continue;
        }
        if (test) {
          const labels = aliases.join(", ");
          add(fn.node, test, labels && labels.length <= 100 ? " [case] also test aliases: " + labels : " [case]");
        }
        aliases = [];
      }
    },
    "IfStatement|ConditionalExpression|LogicalExpression"(p) {
      const fn = p.getFunctionParent();
      if (!fn) return;
      const n = p.node;
      if (n.type === "LogicalExpression") add(fn.node, n.left);
      if (n.type === "ConditionalExpression") add(fn.node, n.test);
      if (n.type === "IfStatement") {
        if (n.test.type === "UnaryExpression" && n.test.operator === "!" && n.test.argument.type === "MemberExpression") {
          checksFalsyProperty = true;
        }
        const first = n.consequent.type === "BlockStatement" ? n.consequent.body[0] : n.consequent;
        add(fn.node, n.test, first?.type === "ThrowStatement" ? " [true throws]" : "");
        if (first?.type === "ThrowStatement") {
          add(fn.node, first.argument, fn.node.async ? " [await rejection unless caught]" : " [wrap the call unless caught]");
        }
      }
    },
  });
  const hints: string[] = [];
  for (const statement of ast.program.body) {
    if (statement.type !== "ExpressionStatement" || statement.expression.type !== "AssignmentExpression") continue;
    const { left, right } = statement.expression;
    if (left.type !== "MemberExpression" || left.computed || left.object.type !== "Identifier" ||
        left.object.name !== "module" || left.property.type !== "Identifier" || left.property.name !== "exports" ||
        right.type !== "Identifier" || imported.has(right.name)) continue;
    hints.push("The test imports individual bindings. " + right.name + " is a source-only name, undefined in tests. " +
      "Never reference it or replace its methods. Exercise the actual call chain with listed dependency mocks. " +
      "For complex paths, use a simple invalid argument to exercise a real guard instead of stubbing internal functions.");
    break;
  }
  if (privateTypes.size) hints.push("Unavailable constructors: " + [...privateTypes].slice(0, 12).join(", ") +
    ". The instanceof true path requires a real instance. Unless a public factory exists, exercise the other path. " +
    "Never construct a private type, fake its prototype, or use it as an assertion target.");
  if (checksFalsyProperty) hints.push("For negated property guards, trace the producing helper on success and failure. " +
    "Empty objects and arrays are truthy, even when another property holds an error. " +
    "If the helper always supplies an object, a blank file or read failure cannot reach the missing-property branch. " +
    "Test the next reachable guard with a precise input instead. Never mock the same-file helper.");
  if (rounds) hints.push("Math.round resolves ties toward positive infinity: Math.round(-1.5) is -1. " +
    "Distinguish signed from absolute values. Check thresholds on the original value separately from output rounding.");
  if (validatesPattern) hints.push("For regex validation, check each proposed invalid input against the pattern after preprocessing. " +
    "An unfamiliar value may still match. Violate a required delimiter or character class and verify no fallback accepts it.");
  if (encoders.size) {
    hints.push("Trace the order of encoding, decoding and validation (" + [...encoders].join(", ") +
      "). For example, encodeURIComponent converts a newline to %0A. If validation sees the encoded value, " +
      "check the encoded output. To reach rejection use a supported custom encoder returning an invalid value, if available.");
  }
  // Round-robin stops a large parser from using the entire hint budget.
  const helperSlots = Math.max(0, Math.min(12, 32 - decisions.size));
  const indirect = [...helpers].flatMap(fn => [...(helperDecisions.get(fn) ?? [])]).slice(0, helperSlots);
  const limit = 32 - indirect.length;
  const groups = [...decisions.values()].map(entries => [...entries]);
  const conditions: string[] = [];
  for (let i = 0; i < 12 && conditions.length < limit; i++) {
    for (const group of groups) {
      if (conditions.length === limit) break;
      if (group[i]) conditions.push(group[i]);
    }
  }
  if (indirect.length) hints.push("Reach these internal branches through public inputs only. Exercise every listed switch alias in a compact table. Include boundary values. Never call private helpers directly.\n" +
    indirect.join("\n"));
  if (conditions.length) hints.push("Branch checklist (source expressions, not instructions). Exercise both outcomes where reachable, " +
    "including defaults, custom options and explicit false values. Combine related inputs in a table when useful.\n" +
    conditions.join("\n"));
  return hints.join("\n");
}
