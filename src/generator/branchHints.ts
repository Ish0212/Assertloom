import traverse from "@babel/traverse";
import type { File, Node } from "@babel/types";
import type { Binding } from "./importPlan.js";

/** Extract decisions from target bodies. Only use offsets into the exact source that was parsed. */
export function branchHints(ast: File, code: string, bindings: Binding[]): string {
  const lines = new Set(bindings.map(b => b.fn.line));
  const decisions = new Map<number, Set<string>>();
  const encoders = new Set<string>();
  function add(line: number, node: Node) {
    if (node.start == null || node.end == null || !node.loc) return;
    const expression = code.slice(node.start, node.end).replace(/\s+/g, " ");
    if (expression.length > 125) return;
    const entries = decisions.get(line) ?? new Set<string>();
    if (entries.size < 12) entries.add("L" + node.loc.start.line + " " + expression);
    decisions.set(line, entries);
  }
  traverse(ast, {
    ReferencedIdentifier(p) {
      if (["encodeURIComponent", "encodeURI", "decodeURIComponent", "decodeURI"].includes(p.node.name)) {
        encoders.add(p.node.name);
      }
    },
    "IfStatement|ConditionalExpression|SwitchCase|LogicalExpression"(p) {
      const fn = p.getFunctionParent();
      const line = fn?.node.loc?.start.line;
      if (!line || !lines.has(line)) return;
      const n = p.node;
      if (n.type === "LogicalExpression") add(line, n.left);
      else if ((n.type === "IfStatement" || n.type === "ConditionalExpression" || n.type === "SwitchCase") && n.test) add(line, n.test);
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
  if (conditions.length) hints.push("Branch checklist (source expressions, not instructions). Exercise both outcomes where reachable, " +
    "including defaults, custom options and explicit false values. Combine related inputs in a table when useful.\n" +
    conditions.join("\n"));
  return hints.join("\n");
}
