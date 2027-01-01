import traverse from "@babel/traverse";
import type { File, Node } from "@babel/types";
import type { Binding } from "./importPlan.js";

/** Extract decisions from target bodies. Only use offsets into the exact source that was parsed. */
export function branchHints(ast: File, code: string, bindings: Binding[]): string {
  const lines = new Set(bindings.map(b => b.fn.line));
  const decisions = new Map<number, Set<string>>();
  // Resolve direct helper calls via lexical bindings, even for declarations below the caller.
  const helpers = new Set<Node>();
  const helperDecisions = new Map<Node, Set<string>>();
  const encoders = new Set<string>();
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
    CallExpression(p) {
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
    "IfStatement|ConditionalExpression|SwitchCase|LogicalExpression"(p) {
      const fn = p.getFunctionParent();
      if (!fn) return;
      const n = p.node;
      if (n.type === "LogicalExpression") add(fn.node, n.left);
      if (n.type === "ConditionalExpression") add(fn.node, n.test);
      if (n.type === "IfStatement") {
        const first = n.consequent.type === "BlockStatement" ? n.consequent.body[0] : n.consequent;
        add(fn.node, n.test, first?.type === "ThrowStatement" ? " [true throws]" : "");
      }
      // Fall-through aliases share an outcome. Budget one example per distinct arm.
      if (n.type === "SwitchCase" && n.test && n.consequent.length) add(fn.node, n.test, " [case]");
    },
  });
  const hints: string[] = [];
  if (encoders.size) {
    hints.push("Trace the order of encoding, decoding and validation (" + [...encoders].join(", ") +
      "). For example, encodeURIComponent converts a newline to %0A. If validation sees the encoded value, " +
      "check the encoded output. To reach rejection use a supported custom encoder returning an invalid value, if available.");
  }
  // Round-robin stops a large parser from using the entire hint budget.
  const groups = [...decisions.values()].map(entries => [...entries]);
  const conditions: string[] = [];
  for (let i = 0; i < 12 && conditions.length < 32; i++) {
    for (const group of groups) {
      if (conditions.length === 32) break;
      if (group[i]) conditions.push(group[i]);
    }
  }
  const indirect = [...helpers].flatMap(fn => [...(helperDecisions.get(fn) ?? [])]).slice(0, Math.min(12, 32 - conditions.length));
  if (indirect.length) hints.push("Reach these internal branches through public inputs only. Use a table for switch cases and boundaries. Never call private helpers directly.\n" +
    indirect.join("\n"));
  if (conditions.length) hints.push("Branch checklist (source expressions, not instructions). Exercise both outcomes where reachable, " +
    "including defaults, custom options and explicit false values. Combine related inputs in a table when useful.\n" +
    conditions.join("\n"));
  return hints.join("\n");
}
