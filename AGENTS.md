# pi-contract — project map

Contract is a Pi extension: plan in the current conversation, freeze a spec
(`contract.md`), build in a fresh session from the spec alone, and let a
programmatic gate decide "done" (`ct_done`).

- `extensions/contract/index.ts` — composition root: registers plan/build/try/
  commit/status and the footer status line.
- `plan.ts` — planning mode (per-session toggle): planner prompt section,
  write-block + sandboxed/asked shell, changed-file naming, context watchdog,
  `ct_spec` freeze, `/contract:build` dispatch (fresh session via
  `ctx.newSession`, or `--here` in-session).
- `build.ts` — the builder session: file guard (no writes land in a repo's
  `.git`/`.pi` — hooks, config and Contract's state — judged where bytes
  land, roots canonicalised; same segment rule as `risk.ts`'s shell
  verdict), `ct_done` (gate + progress-based stall attempts),
  `/contract:check`.
- `gate.ts` — per contract repository: format in the real tree, then
  build/test/lint in a private copy with linked installs; hygiene,
  weakened-test detection, and fail-before proof (new tests must fail on the
  base tree extracted from that repo's frozen base, current tests overlaid;
  proofs cached per test-content hash in `gate.json`; a base run that dies
  loading a file this change adds — `missingAddedFile` — is unproved, never
  cached as proof).
- `try.ts` + `research.ts` — `ct_try`: a fresh in-process SDK session in a
  scratch copy (declared/config siblings beside it as `../sibling-<name>`);
  an inline guard extension refuses `commandRisk` hits and wraps bash in the
  OS sandbox. Known gap: no env scrub (shared process).
- `explore.ts` — `ct_explore`: read-only SDK session in the real project
  (tools `read/grep/find/ls` only, reads guarded to the contract's repos,
  usage recorded with `pi.appendUsage`).
- Multi-repo: `ct_spec`'s `repos` declares siblings; state keeps `baseShas`
  per repo; the builder may edit exactly the contract's repos.
- `risk.ts` — the one command-risk rule; `sandbox.ts` — proven OS sandbox
  (seatbelt/bwrap probe); `git.ts` — git listing/copying and bounded shell
  (scrubs `NODE_TEST_CONTEXT` so nested `node --test` runs actually run).
- `state.ts` — `.pi/contract/` state; change names validated before paths.
- `prompts.ts` — every prompt Contract sends.

Tests: `npm run check` (strict typecheck + `node --test`). `test/fake-sdk.mjs`
stands in for Pi's SDK in the `ct_try` test (`CONTRACT_SDK_MODULE`).
