/**
 * Benchmark targets: one source file from each of several independent open-source packages,
 * pinned to an exact published version so every run sees the same code.
 */
export interface Target {
  /** Exact npm version, e.g. `ms@2.1.3`. */
  package: string;
  /** File inside the package to generate tests for. */
  file: string;
  /** What makes this file a useful test case. */
  why: string;
}

export const BASELINE_TARGETS: Target[] = [
  { package: "ms@2.1.3", file: "index.js", why: "CommonJS, string parsing with many branches" },
  { package: "bytes@3.1.2", file: "index.js", why: "CommonJS, formatting and parsing with options" },
  { package: "escape-html@1.0.3", file: "index.js", why: "CommonJS, single function with a fast path" },
  { package: "content-type@1.0.5", file: "index.js", why: "CommonJS, parser that throws TypeErrors" },
  { package: "cookie@0.7.2", file: "index.js", why: "CommonJS, parse/serialize with validation errors" },
  { package: "camelcase@8.0.0", file: "index.js", why: "native ESM package (type: module)" },
  { package: "slugify@1.6.6", file: "slugify.js", why: "UMD wrapper instead of plain exports" },
  { package: "semver@7.6.3", file: "functions/inc.js", why: "imports local modules from the same package" },
  { package: "dotenv@16.4.7", file: "lib/main.js", why: "file system, os, and crypto side effects to mock" },
];

export const TARGETS: Target[] = [
  ...BASELINE_TARGETS,
  { package: "is-number@7.0.0", file: "index.js", why: "numeric strings, coercion and nonfinite numbers" },
  { package: "escape-string-regexp@5.0.0", file: "index.js", why: "ESM escaping and type guards" },
  { package: "strip-bom@5.0.0", file: "index.js", why: "Unicode prefix and invalid argument handling" },
  { package: "normalize-path@3.0.0", file: "index.js", why: "Windows paths and trailing separators" },
  { package: "balanced-match@1.0.2", file: "index.js", why: "nested matching and regex delimiters" },
  { package: "fast-deep-equal@3.1.3", file: "index.js", why: "recursive object and array comparison" },
  { package: "yocto-queue@1.2.1", file: "index.js", why: "ESM class with mutable state and iteration" },
  { package: "ini@5.0.0", file: "lib/ini.js", why: "configuration parsing and serialization" },
  { package: "is-stream@3.0.0", file: "index.js", why: "duck typing and stream state checks" },
  { package: "merge-descriptors@2.0.0", file: "index.js", why: "property descriptors and overwrite options" },
  { package: "path-key@4.0.0", file: "index.js", why: "environment defaults and platform-specific lookups" },
  { package: "find-up-simple@1.0.1", file: "index.js", why: "sync and async filesystem search" },
  { package: "strip-json-comments@5.0.3", file: "index.js", why: "quoted strings and stateful comment scanning" },
  { package: "p-reduce@3.0.0", file: "index.js", why: "promise sequencing and rejection propagation" },
  { package: "path-exists@5.0.0", file: "index.js", why: "sync and async filesystem access errors" },
  { package: "indent-string@5.0.0", file: "index.js", why: "argument validation and empty-line options" },
];
