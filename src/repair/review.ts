import type { RunResult } from "../runner/index.js";
import { classifyTestFailure } from "./classifyFailure.js";

export const REPAIR_WARNING = "Automatic repair can lock in buggy behavior. Check the expected result against a specification or a trusted example before accepting changes.";

/** The failure category describes the symptom. Only a reviewer can decide which behavior is intended. */
export function reviewFailures(initial: RunResult, final = initial) {
  return initial.tests.filter(t => t.status === "failed").map(test => {
    const { category } = classifyTestFailure(test);
    const outcome = final.tests.find(t => t.suite === test.suite && t.name === test.name);
    const check = category === "assertion"
      ? "Compare the expected and actual results with a documented example, including boundary inputs."
      : category === "timeout"
        ? "Check timers, pending promises and slow or blocked dependencies."
        : category === "mock"
          ? "Check dependency mocks and blocked network requests."
          : "Check imports, mocks and async setup, then reproduce the failure outside the generated test.";
    return { suite: test.suite, name: test.name, category, finalStatus: outcome?.status ?? "missing", check };
  });
}
