# Assertloom benchmark

- Date: 2027-01-01
- Assertloom: 0.8.0
- Model: gpt-5.4-mini (openai)
- Prices: standard API rates checked 2026-10-31
- Node: v24.11.1
- OS: win32 x64
- Spending limit: $0.5 per file
- Coverage before: 0% for every file (published npm packages ship without their tests)

| Target | Functions tested | Valid cases | First run | Final | Repair rounds | Lines | Branches | Time | Cost | Mocked |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ms@2.1.3` index.js | 1/1 | 7/7 | 6/7 | 7/7 passing | 1 | 91.97% | 54.54% | 22.1s | $0.0062 | – |
| `bytes@3.1.2` index.js | 3/3 | 14/14 | 12/14 | 14/14 passing | 2 | 98.23% | 93.47% | 34.2s | $0.01 | – |
| `escape-html@1.0.3` index.js | 1/1 | 5/5 | 5/5 | 5/5 passing | 0 | 100% | 100% | 12.1s | $0.0023 | – |
| `content-type@1.0.5` index.js | 2/2 | 11/11 | 10/11 | 11/11 passing | 1 | 98.22% | 95% | 23.8s | $0.0094 | – |
| `cookie@0.7.2` index.js | 2/2 | 11/11 | 11/11 | 11/11 passing | 0 | 95.82% | 88% | 13.6s | $0.0078 | – |
| `camelcase@8.0.0` index.js | 1/1 | 6/6 | 5/6 | 6/6 passing | 1 | 98.18% | 95.83% | 12.1s | $0.0059 | – |
| `slugify@1.6.6` slugify.js | 1/1 | 6/6 | 4/6 | 6/6 passing | 1 | 85.5% | 87.5% | 16.7s | $0.0094 | – |
| `semver@7.6.3` functions/inc.js | 1/1 | 5/6 | 4/5 | 5/5 passing | 1 | 100% | 75% | 18.7s | $0.0040 | – |
| `dotenv@16.4.7` lib/main.js | 3/7 | 13/27 | 11/13 | 13/13 passing | 1 | 35.73% | 75% | 29.2s | $0.02 | fs, os, crypto |

| Metric | Result |
| --- | --- |
| Test generation (files with valid tests) | 9/9 (100%) |
| Test generation (cases passing validation) | 78/93 (83.9%) |
| Execution (files whose tests ran) | 9/9 (100%) |
| Execution (tests passing on first run) | 68/78 (87.2%) |
| Repair (initially failing tests fixed) | 10/10 (100%) |
| Repair (flagged as source bugs / set aside) | 0 / 0 |
| Final (tests passing) | 78/78 (100%) |
| Files with every test passing (none skipped) | 9/9 |
| Line coverage, before → after (mean) | 0% → 89.3% |
| Branch coverage after (mean) | 84.9% |
| Runtime (total / median per file) | 182.4s / 18.7s |
| Model cost (total / mean per file) | $0.08 / $0.0086 |
| Tokens (in / out) | 47,331 / 9,296 |
