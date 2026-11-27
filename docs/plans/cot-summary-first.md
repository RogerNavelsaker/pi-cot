# COT actionable output and faithful recovery

> Supersedes the earlier handle-first / 500-character draft. That proposal was unapproved drift, not a product decision. The Codemode inline threshold remains at its existing 2000-character default.

## Direction

COT should keep the first response compact and actionable while preserving native Pi tool semantics. Show outcome, relevant details, explicit omissions, and a usable raw-recovery path. Do not force a follow-up call when useful evidence can be shown safely. Keep source reads, instructions, and anchor-bearing output faithful; use explicit line paging/recovery rather than character slicing through lines. Unknown output stays conservative. No universal diagnostic-keyword summary and no global threshold reduction. When adaptive learning is enabled, use model generation to propose deterministic declarative filters/compressions from examples; validate candidates locally, then apply saved specs without a per-result model call.

## Current evidence

- Pi's after-tool hook can replace visible text and structured result fields; if a replacement omits `structuredContent`, Pi 1.3.0 deletes the original field. COT therefore returns unsupported structured values unchanged by identity.
- Codemode nested calls pass through Pi's tool pipeline. Bash declares structured output; if the hook omits structuredContent, Codemode may fall back to transformed text. The outer Codemode result can be filtered again.
- `cot_get` already supports line paging with offset/limit. A retrieved page may itself be passed through the outer result hook.
- Learned Bash profiles use command-family selectors. Other learned profiles require exact `path`, `pattern`, `glob`, or `query` inputs; `read` is excluded from automatic learning, and existing unscoped generated profiles stay dormant.
- Importing workspace `BUILTIN_FILTERS` with Bun yields 154 unique selector names and 5 unique specs: 113 default, 29 diagnostic, 3 log, 8 listing, 1 git diff. Aliases are not semantic compressor count.

## Implementation status

The source changes are in `extensions/cot.ts` and `extensions/profiles.ts`, with regression coverage in `tests/cot.test.ts` and `tests/profile.test.ts` and user-facing behavior in `README.md`. This includes scoped generated profiles: source reads are excluded from automatic generation; other non-Bash targets require exact identity inputs; legacy unscoped generated profiles remain dormant. The tests model Pi 1.3.0's hook-merge behavior and verify unsupported `structuredContent` survives by identity. Latest checks: `bun test` 41 passed / 265 assertions, temporary-output Bun build succeeded, and `git diff --check` is clean. No install or reload was performed; deployed runtime behavior is not verified.

## Approved implementation contract

For supported Bash structured results, COT replaces only `structuredContent.output` with the bounded visible text, retains sibling fields plus error/details metadata, and stores raw text under a recovery handle. String-shaped `read` results remain strings and use complete-line previews with explicit `cot_get` paging. Unsupported structured values are returned unchanged by identity: COT bounds visible text but does not parse or rewrite the value, so nested structured consumers may still receive the full original. Generated Bash profiles are scoped to command families; other generated profiles require exact `path`, `pattern`, `glob`, or `query` inputs. `read` is excluded from automatic profile generation, and old unscoped generated profiles are not applied. Previews preserve line endings and ANSI; lines are omitted whole and counted.

## Bun test fixture result

A synthetic 40K-character failing `bun test` result exposed that head/tail previews could miss middle failure evidence. The narrow built-in `bun-test-summary` now puts recognized test outcome and failure lines first, counts omitted lines, and includes raw `cot_get` recovery in the first response. Passing and failing regression fixtures exercise both cases. Real Bun 1.4.2 fixture output exposed an additional `(fail) test-name` reporter line, now retained; a read-only hook reprobe preserved the label, expected/received values, failure count, omissions, recovery, exit code, and error status in 402 characters from 3,317 raw characters. The initial integration used a temporary HOME and invoked the COT hook directly. A subsequent disposable Pi 1.3.0 run passed the actual Bash → COT → afterToolCall path for pass/fail fixtures (244/382-character first results); its first harness attempt exceeded the intended turn bound before a corrected one-turn probe passed. The later conservative fallback for unrecognized failed-run evidence is unit-tested but was added after that live probe. This is not a universal diagnostic summary; unknown formats and failed runs without a failure count or failure marker fall back to the existing preview.

## Deliberately not proposed

- No handle-only-first default for all Codemode output.
- No blanket 500-character threshold.
- No universal keyword-based summary or forced summary retrieval.
- No 154 per-command formatters.
- No Herdr-specific exception or global middleware disable.

## Verification

- Full tests: `bun test` — 41 passed, 265 assertions.
- Build: `bun build ./extensions/cot.ts --target=bun --external @earendil-works/pi-ai --outfile <temporary-path>/cot.js` — succeeded without overwriting ignored `dist/cot.js`.
- `git diff --check` — clean.
- No install or reload; the deployed extension was not verified. The Codemode default remains 2000 characters.

## Independent review follow-up

Three reviewed regressions are covered: incidental `Expected:` output no longer masks unknown Bun errors, automatically generated filters cannot override failed Bun results, and replaced Pi tool results retain `usage` metadata. A disposable live Pi probe verified the earlier unknown-failure fallback and recognized-failure paths; the follow-up review fixes are unit-tested but have not been re-probed live.
