import { formatSignature } from "../analyzer/format.js";
import type { Binding } from "../generator/importPlan.js";
import type { FileAnalysis, FunctionInfo } from "../types/index.js";

const BODY_RULES = `- Call target functions only through the binding names listed. They are already imported; Assertloom writes the imports, describe blocks, and it() wrappers.
- For a class method listed as \`Class.method\`, create an instance with \`new Class(...)\` (using the constructor signature given) and call the method on that instance; call static methods directly on the class (\`Class.method(...)\`). Never mock or spy on the class itself.
- Do not write import or require statements, describe/it/test wrappers, or jest.mock calls.
- Only listed test bindings are in scope. Source imports and private constructors are unavailable unless explicitly listed. Never use jest.spyOn or mock same-file functions. Use real inputs and listed dependency mocks.
- Trace each input from the public entry point. Check guards before helper calls, especially empty versus malformed input. Verify rounding and option overloads before computing expected values. Keep assertions specific.
- For a synchronous throw use expect(() => target(...)).toThrow(...). For a rejection use await expect(target(...)).rejects.toThrow(...). A synchronous dependency failure needs mockImplementation(() => { throw error; }). Check catch blocks for returned errors, fallback values and retries before expecting a throw.
- For typeof object guards, null and arrays pass the object check. Use a string or number to trigger a non-object guard. Distinguish a later native TypeError from an explicit validation error.
- Follow transformations before asserting errors. Trace normalization, escaping, encoding and defaults before checking which inputs can reach a throw. Keep independent error paths in separate tests.
- In JavaScript files use plain JavaScript, including mocks. Never use TypeScript casts, non-null assertions or type annotations. Escape newlines and quotes in string literals.
- Assert the behavior of the source as written. Work out expected values by reading the code; never guess. If you cannot be sure of an exact value, assert something you can verify (type, length, ordering, a relationship between outputs).
- Tests must be deterministic: no real network or file system access, real timers, Date.now(), or Math.random().
- Dependencies listed under "Mocks" are already mocked by Assertloom and reset before every test, so each jest.fn() returns undefined unless a default is listed or the test configures it. In each test, set up exactly what the code path needs with mockResolvedValue, mockRejectedValue, mockReturnValue, mockReturnValueOnce, or mockImplementation. In TypeScript, wrap mocks with jest.mocked(...) and cast fake values with \`as any\` when they are partial.
- Shape fake values like the real API the source expects (for example, fetch responses need \`ok\`, \`status\`, and \`json: async () => data\`).
- Where it matters, assert how dependencies were called with toHaveBeenCalledWith or toHaveBeenCalledTimes.
- Functions in the source call each other directly, so spying on them has no effect, and \`module.exports\`/\`exports\` in a test refer to the test file itself. Control behavior through the mocked dependencies and real inputs instead.
- Tests must pass on every operating system. Never hardcode path separators in expected values; build expected paths with the same functions the source uses (such as path.join, when it is imported in the test file) or use expect.stringContaining.
- For async functions, use await, or await expect(...).rejects for rejections.
- Use toBeCloseTo for floating-point results and toEqual for objects and arrays.
- For generators, collect values with Array.from() or spread syntax.
- In TypeScript, arguments must match the declared parameter types. If an error case needs an invalid argument, cast it with \`as any\`.`;

export const GENERATION_SYSTEM_PROMPT = `You are Assertloom, a tool that writes Jest unit tests for JavaScript and TypeScript code.

For each target function you are given, return test cases. Each case has a short name (the \`it\` title), a category, and a body: the statements that go inside the test callback.

Rules:
${BODY_RULES}
- Cover each function with normal cases (typical input) and edge cases (empty values, zero, negative numbers, boundaries, unicode where relevant). Add error cases when the source throws or rejects, using toThrow / rejects.toThrow and matching the message when the source shows it.
- For functions that use mocked dependencies, also cover failure paths: make the dependency reject or return an error result, then assert what the source does (rejects with its own message, rethrows, or falls back to a default).
- Write 3 to 6 cases per function or method, up to 10 for branch-heavy functions. Before returning a case, trace its inputs and expected result independently. Choose clear boundary inputs and check both sides of comparisons, including equality. Never combine empty and malformed inputs unless they pass the same guards. Cover distinct option combinations, alternate argument forms, and early returns. Each case should check one behavior with a few focused expect() calls.
- For a class, cover the constructor (valid and edge-case arguments, and the initial state it creates) and each method, including how methods change the instance's state across calls.`;

export const REPAIR_SYSTEM_PROMPT = `You are Assertloom, a tool that repairs failing Jest tests it generated. You cannot change the source code; only the tests.

For each failing test you are given, return exactly one repair with one of these actions:
- fix: the test is wrong (a miscalculated expected value, a wrong assumption about behavior, a missing await, a mock that was not configured or returns the wrong shape — "Cannot read properties of undefined" often means a mock still returns undefined). Return a corrected body that keeps testing the same behavior, with expected values derived from the source.
- skip: the test's expectation matches what the function clearly intends (its name, documentation, or error messages), but the source does something else. This is likely a bug in the source; do not rewrite the test to match buggy behavior. Explain the suspected bug in the reason.
- remove: the test cannot be made deterministic or tests something outside the function.

For a demonstrable test error, recheck every assertion in its body, since the first failure can hide later errors. Never change an expectation solely to match observed output. Use the failure message: "Expected"/"Received" lines show what the code actually returned.

Body rules for fix:
${BODY_RULES}`;

export interface GenerationPromptInput {
  analysis: FileAnalysis;
  code: string;
  bindings: Binding[];
  testFileName: string;
  mockSummary?: string;
}

function processGuidance(code: string): string {
  if (!/\bprocess\s*\.\s*(cwd|env)\b/.test(code)) return "";
  return "Keep process methods intact across tests. Never replace process.cwd or process.env. " +
    "Use path.resolve with the real cwd when available, and pass explicit paths and fresh environment objects through options. " +
    "Avoid global state. Use finally to restore any changed environment keys. For multi-step flows, configure every dependency reached, " +
    "including helpers' dependencies. Prefer simple deterministic success, fallback and early validation paths. " +
    "Never assign to source internals or invent module namespace objects.\n";
}

function mocksSection(mockSummary: string | undefined): string {
  return mockSummary ? `\nMocks (already set up in the test file):\n${mockSummary}\n` : "\nMocks: none. The source has no dependencies that need mocking.\n";
}

export function buildGenerationPrompt({ analysis, code, bindings, testFileName, mockSummary }: GenerationPromptInput): string {
  const language = analysis.language === "typescript" ? "typescript" : "javascript";

  const constructors = new Map<string, FunctionInfo>();
  for (const fn of analysis.functions) {
    if (fn.kind === "constructor" && fn.className) constructors.set(fn.className, fn);
  }

  const targets = bindings
    .map(({ binding, fn, classBinding }) => {
      const notes: string[] = [];
      if (fn.className && classBinding) {
        if (fn.kind === "constructor") {
          notes.push(`constructor of class \`${classBinding}\``);
        } else {
          const ctor = constructors.get(fn.className);
          const construct = ctor
            ? `construct an instance with \`new ${formatSignature(ctor, classBinding)}\``
            : `construct an instance with \`new ${classBinding}()\``;
          notes.push(
            fn.static
              ? `static method of class \`${classBinding}\`; call it as \`${classBinding}.${fn.name}(...)\``
              : `instance method of class \`${classBinding}\`; ${construct}, then call the method on the instance`,
          );
        }
      } else if (binding !== fn.name) {
        notes.push(`declared as \`${fn.name}\` in the source`);
      }
      if (fn.throws) notes.push("throws in its own body");
      notes.push(`defined at line ${fn.line}`);
      return `- \`${binding}\`: \`${formatSignature(fn, binding)}\` (${notes.join("; ")})`;
    })
    .join("\n");

  return `Write Jest tests for the target functions in \`${analysis.file}\`.

Test file: \`${testFileName}\` (${language}, Jest globals available)

Target functions (use these binding names exactly):
${targets}
${mocksSection(mockSummary)}${processGuidance(code)}
Source of \`${analysis.file}\`:
\`\`\`${language}
${code}
\`\`\``;
}

export const MAX_FAILURE_MESSAGE_CHARS = 1200;

export interface RepairTarget {
  binding: Binding;
  testName: string;
  body: string;
  failureCategory: string;
  message: string;
}

export function buildRepairPrompt(input: {
  analysis: FileAnalysis;
  code: string;
  targets: RepairTarget[];
  attempt: number;
  mockSummary?: string;
}): string {
  const language = input.analysis.language === "typescript" ? "typescript" : "javascript";

  const failures = input.targets
    .map((t, i) => {
      const message =
        t.message.length > MAX_FAILURE_MESSAGE_CHARS ? `${t.message.slice(0, MAX_FAILURE_MESSAGE_CHARS)}\n…(truncated)` : t.message;
      return `### ${i + 1}. \`${t.binding.binding}\` › ${JSON.stringify(t.testName)}
Signature: \`${formatSignature(t.binding.fn, t.binding.binding)}\`
Failure (${t.failureCategory}):
\`\`\`
${message}
\`\`\`
Current body:
\`\`\`${language}
${t.body}
\`\`\``;
    })
    .join("\n\n");

  return `Repair attempt ${input.attempt}: ${input.targets.length} generated test${input.targets.length === 1 ? "" : "s"} in the tests for \`${input.analysis.file}\` failed.

${failures}
${mocksSection(input.mockSummary)}${processGuidance(input.code)}
Source of \`${input.analysis.file}\` (read-only):
\`\`\`${language}
${input.code}
\`\`\``;
}
